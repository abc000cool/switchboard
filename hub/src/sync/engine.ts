// Task-boundary sync orchestrator (spec §5 steps 1–6, §6 gate wiring). One call =
// one sync attempt: fetch → candidate squash-merge in the hub clone → build gate →
// green publishes, flips the task done, releases the lease (draining deferred edits
// into sequencing notices), broadcasts, and queues the slow-path follow-ups; red
// holds everything with the author. Never throws; every failure path leaves the
// clone clean (HubRepo's contract) and hub state untouched except for the notices
// and activity that report the failure.

import type { DeferredEdit, HubState, Session, SyncEvent, Task } from '../types.ts'
import type { Store } from '../state.ts'
import { ownLease, releaseLease } from '../leases.ts'
import { toRoom, toSession } from '../routing.ts'
import { buildGateRed, buildGateTimeout, sequencingFreed, syncEventLine } from '../messages.ts'
import { branchHistoryRewritten, mergedSummary, reportedShaMissing } from './strings.ts'
import { NO_CHANGES, type HubRepo } from './git.ts'
import type { runGate } from './buildgate.ts'

export type SyncTrigger = 'task_done' | 'release' | 'resync' | 'claim_next'

export type SyncDeps = {
  store: Store
  repo: HubRepo
  gate: typeof runGate
  config: {
    buildCmd?: string
    testCmd?: string
    gateTimeoutMs: number
    /** Delay between tip-freshness re-fetches while an in-flight bg push lands (default 1s). */
    refetchDelayMs?: number
  }
  enqueue: (job: { kind: string; payload: unknown }) => void
  newId: () => string
  now: () => number
}

export type SyncResult =
  | { result: 'green'; sha: string }
  | { result: 'red' }
  | { result: 'noop' }
  | { result: 'error'; reason: string }

/** Names of registered contracts whose definer or any consumer path is in `files`. */
export function touchedContracts(state: HubState, files: string[]): string[] {
  const changed = new Set(files)
  const out: string[] = []
  for (const contract of Object.values(state.contracts)) {
    if (changed.has(contract.definedIn) || contract.consumedBy.some((p) => changed.has(p))) {
      out.push(contract.name)
    }
  }
  return out
}

/**
 * Turn a released lease's drained deferred edits into sequencing notices — one per
 * waiting session (grouped so §17 dedup cannot collapse distinct paths away).
 */
export function emitSequencingNotices(
  store: Store,
  newId: () => string,
  releasedBy: Session,
  task: Task | null,
  deferredEdits: DeferredEdit[],
  now: number,
): void {
  const bySession = new Map<string, string[]>()
  for (const edit of deferredEdits) {
    if (edit.sessionId === releasedBy.id) continue
    const paths = bySession.get(edit.sessionId) ?? []
    if (!paths.includes(edit.path)) paths.push(edit.path)
    bySession.set(edit.sessionId, paths)
  }
  for (const [sessionId, paths] of bySession) {
    toSession(
      store,
      sessionId,
      {
        id: newId(),
        kind: 'sequencing',
        severity: 'info',
        message: sequencingFreed({
          path: paths.join(', '),
          releasedBy,
          task,
          handoffPacket: task?.handoffPacket,
        }),
        relatedSessionId: releasedBy.id,
        relatedPaths: paths,
        at: now,
      },
      now,
    )
  }
}

export async function performSync(
  deps: SyncDeps,
  args: { sessionId: string; taskId: string | null; trigger: 'task_done' | 'release' | 'resync' | 'claim_next' },
): Promise<SyncResult> {
  const { store, repo } = deps
  const { sessionId, taskId, trigger } = args
  const session = store.state.sessions[sessionId]
  if (!session) return { result: 'error', reason: `no session ${sessionId}` }
  const task = taskId ? (store.state.tasks[taskId] ?? null) : null
  const gateLabel = taskId ?? 'the released scope'

  if (!(await repo.fetch())) {
    const at = deps.now()
    store.mutate(
      'activity.add',
      {
        entry: {
          at,
          text: `Sync for ${gateLabel} (${trigger}): fetch from origin failed; the sync was not attempted.`,
          sessionId,
          severity: 'warn',
        },
      },
      at,
    )
    return { result: 'error', reason: 'fetch failed' }
  }

  const branch = session.sync.workBranch
  let branchTip = await repo.tipOf(branch)
  if (!branchTip) return { result: 'error', reason: `origin/${branch} not found` }

  // Tip-freshness guard (§5 step 3): the session branch is pushed by a best-effort
  // detached bg-sync, so origin can lag the last micro-commit the hooks reported
  // (lease.commitRange.to). Merging a stale tip would flip the task done with
  // commits missing. Runs BEFORE the noop check so the gate-bypassing noop path is
  // covered too.
  const containsReported = async (tip: string, reported: string): Promise<boolean> =>
    reported === tip || (await repo.isAncestor(reported, tip))
  const reported = ownLease(store.state, sessionId, deps.now())?.commitRange?.to
  if (reported && !(await containsReported(branchTip, reported))) {
    // Two shapes reach here. (a) The reported commit is in the clone's object store
    // (an earlier fetch had it) yet the fetched ref no longer contains it: origin's
    // branch history was rewritten (amend + force-push) — re-fetching cannot help,
    // so the retry loop is skipped. (b) The commit is absent entirely: most often an
    // in-flight bg push, so bounded re-fetches (2 x 1s — shortened from 3 x 2s; this
    // loop runs inside the git lock and stalls every other session's sync) give it a
    // window to land.
    let rewritten = await repo.hasCommit(reported)
    if (!rewritten) {
      const delayMs = deps.config.refetchDelayMs ?? 1_000
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, delayMs))
        if (!(await repo.fetch())) break
        const tip = await repo.tipOf(branch)
        if (tip) branchTip = tip
        if (await containsReported(branchTip, reported)) break
      }
      // A retry fetch can reveal the rewrite: the object arrives yet stays outside the ref.
      rewritten = await repo.hasCommit(reported)
    }
    if (!(await containsReported(branchTip, reported))) {
      const at = deps.now()
      // The guard cannot clear itself by waiting (before this, a force-pushed branch
      // re-failed on every release until a NEW micro-commit report): the freshness
      // floor moves to the fetched tip so the next release attempt proceeds from what
      // origin actually has. A push landing later still merges in full — the merge
      // always takes origin's tip; the floor only protects against merging a stale ref.
      const lease = ownLease(store.state, sessionId, at)
      if (lease?.commitRange) {
        store.mutate(
          'lease.commitRange',
          { leaseId: lease.id, commitRange: { from: lease.commitRange.from, to: branchTip } },
          at,
        )
      }
      const reason = rewritten
        ? branchHistoryRewritten({ branch, reportedSha: reported, tipSha: branchTip })
        : reportedShaMissing({ branch, reportedSha: reported, tipSha: branchTip })
      store.mutate(
        'activity.add',
        {
          entry: {
            at,
            text: `Sync for ${gateLabel} (${trigger}) was not attempted: ${reason}.`,
            sessionId,
            severity: 'warn',
          },
        },
        at,
      )
      return { result: 'error', reason }
    }
  }

  const liveTipBefore = await repo.tipOf(repo.liveBranch)
  if (!liveTipBefore) return { result: 'error', reason: `${repo.liveBranch} not found` }
  if (branchTip === liveTipBefore || (await repo.isAncestor(branchTip, liveTipBefore))) {
    return { result: 'noop' }
  }

  const label = task ? `${task.id} ${task.title}` : 'scope release'
  const merge = await repo.squashMergeToLive({
    sessionBranch: branch,
    message: `[switchboard] session=${sessionId} task=${taskId ?? 'none'} ${label}`,
  })
  if (!merge.ok) {
    if (merge.reason === NO_CHANGES) return { result: 'noop' }
    const at = deps.now()
    store.mutate(
      'activity.add',
      {
        entry: {
          at,
          text: `Sync for ${gateLabel}: squash-merge of ${branch} onto ${repo.liveBranch} failed (${merge.reason}). The clone was reset clean.`,
          sessionId,
          severity: 'warn',
        },
      },
      at,
    )
    return { result: 'error', reason: merge.reason }
  }

  const gate = await deps.gate({
    cwd: repo.dir,
    buildCmd: deps.config.buildCmd,
    testCmd: deps.config.testCmd,
    timeoutMs: deps.config.gateTimeoutMs,
  })

  if (gate.result !== 'green') {
    // Red: hold everything with the author (§6). Candidate commit is discarded;
    // the task stays in_progress and the lease is retained.
    await repo.resetToRemote(repo.liveBranch)
    const at = deps.now()
    const message =
      gate.result === 'timeout'
        ? buildGateTimeout({ taskId: gateLabel })
        : buildGateRed({ taskId: gateLabel, output: gate.output.trim() })
    toSession(
      store,
      sessionId,
      { id: deps.newId(), kind: 'sync_event', severity: 'block', message, relatedPaths: merge.files, at },
      at,
    )
    store.mutate('session.health', { sessionId, state: 'erroring', lastError: gate.output.slice(-300) }, at)
    store.mutate('build.status', { status: 'failing' }, at)
    store.mutate(
      'activity.add',
      {
        entry: {
          at,
          text: `Build gate ${gate.result} for ${gateLabel}: the merge is held with ${session.humanName}'s session.`,
          sessionId,
          severity: 'block',
        },
      },
      at,
    )
    return { result: 'red' }
  }

  if (!(await repo.push(repo.liveBranch))) {
    await repo.resetToRemote(repo.liveBranch)
    const at = deps.now()
    store.mutate(
      'activity.add',
      {
        entry: {
          at,
          text: `Sync for ${gateLabel}: push of ${repo.liveBranch} to origin failed; the clone was reset clean.`,
          sessionId,
          severity: 'warn',
        },
      },
      at,
    )
    return { result: 'error', reason: 'push failed' }
  }

  const at = deps.now()
  const files = merge.files
  const contracts = touchedContracts(store.state, files)
  const event: SyncEvent = {
    id: deps.newId(),
    rev: store.state.rev,
    sessionId,
    taskId: taskId ?? '',
    files,
    contractsTouched: contracts,
    buildResult: gate.commandsRun > 0 ? 'green' : 'ungated',
    kind: 'merge',
    sha: merge.sha,
    at,
  }
  store.mutate('sync.record', { event }, at)

  if (task) {
    store.mutate(
      'task.update',
      {
        taskId: task.id,
        patch: {
          status: 'done',
          claimedBy: sessionId,
          commitRange: { from: liveTipBefore, to: branchTip },
          summary: mergedSummary({ fileCount: files.length, liveBranch: repo.liveBranch, sha: merge.sha }),
          liveSha: merge.sha,
        },
      },
      at,
    )
    if (session.currentTaskId === task.id) {
      store.mutate('session.task', { sessionId, taskId: null }, at)
    }
  }

  // The merged branch tip's content is on live now. The completing clone's next
  // safe-point pull must reset onto live instead of rebasing its already-squashed
  // micro-commits back on top (self-conflict); syncedTip rides its hook responses
  // until the clone reports a baseSha equal to the live tip (hooks.ts clears it).
  store.mutate('session.divergence', { sessionId, syncedTip: branchTip }, at)

  const lease = ownLease(store.state, sessionId, at)
  if (lease) {
    // Never move commitRange.to backwards: a micro-commit reported while the gate
    // ran can be newer than the fetched branchTip — keep the newer reported sha so
    // the next boundary's freshness guard still sees it.
    const reportedNow = lease.commitRange?.to
    const keepReported =
      reportedNow !== undefined &&
      reportedNow !== branchTip &&
      !(await repo.isAncestor(reportedNow, branchTip))
    store.mutate(
      'lease.commitRange',
      { leaseId: lease.id, commitRange: { from: liveTipBefore, to: keepReported ? reportedNow : branchTip } },
      at,
    )
    const { deferredEdits } = releaseLease(store, lease.id, at)
    emitSequencingNotices(store, deps.newId, session, task ? (store.state.tasks[task.id] ?? null) : null, deferredEdits, at)
  }

  const line = syncEventLine({ event, bySession: session, task: task ? (store.state.tasks[task.id] ?? null) : null })
  toRoom(
    store,
    { id: deps.newId(), kind: 'sync_event', severity: 'info', message: line, relatedSessionId: sessionId, relatedPaths: files, at },
    at,
    sessionId,
  )
  store.mutate('activity.add', { entry: { at, text: line, sessionId, severity: 'info' } }, at)

  // A gate that ran zero commands checked nothing (buildgate.ts): this hub was started
  // with neither --build nor --test. The merge still lands — a repo with no build is a
  // real configuration and refusing it would strand every task — but 'passing' would
  // state a verdict no command produced, and the board reads this field as the live
  // branch's build. 'unknown' and 'failing' are different facts: nothing checked versus
  // a check that ran and said no. It also clears a stale 'failing' left by a Bash exit
  // code, which described a tree the merge has now replaced.
  const verified = gate.commandsRun > 0
  store.mutate('build.status', { status: verified ? 'passing' : 'unknown' }, at)
  if (!verified) {
    store.mutate(
      'activity.add',
      {
        entry: {
          at,
          text: `${gateLabel} landed on ${repo.liveBranch} ungated: this hub was started with no --build and no --test, so nothing verified the merged tree and the build status reads unknown.`,
          sessionId,
          severity: 'warn',
        },
      },
      at,
    )
  }
  if (store.state.sessions[sessionId]?.health.state !== 'working') {
    store.mutate('session.health', { sessionId, state: 'working' }, at)
  }

  if (taskId) deps.enqueue({ kind: 'handoff', payload: { taskId } })
  deps.enqueue({ kind: 'integration_check', payload: { syncEventId: event.id } })
  deps.enqueue({ kind: 'stale_context', payload: { syncEventId: event.id } })

  return { result: 'green', sha: merge.sha }
}
