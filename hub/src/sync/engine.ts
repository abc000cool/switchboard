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

/**
 * 'reap' is the sync no agent asked for: a session went away without releasing and
 * the hub runs the boundary on its behalf (sync/reap.ts). Same fetch, same candidate
 * merge, same gate — what differs is that there is no author left to hold a red
 * result with, and no claim that the work is finished, so the reap branches below
 * suppress the author-directed reporting and the task bookkeeping.
 */
export type SyncTrigger = 'task_done' | 'release' | 'resync' | 'claim_next' | 'reap'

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
  /** `output` is the gate's tail; the reap path reports it itself, having no author to notify. */
  | { result: 'red'; output?: string }
  | { result: 'noop' }
  /**
   * The branch and the live branch disagree about these files. Split out from 'error'
   * because it is a fact about the WORK, not the plumbing: an agent can act on "live now
   * carries changes to items.ts that this branch also changed" — resync and re-release —
   * where a raw git dump reads as a hub failure and, in the trial, cost the agent its run
   * investigating one.
   */
  | { result: 'conflict'; files: string[] }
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

/**
 * Has this hub already published this exact branch tip's content to the live branch?
 *
 * Ancestry cannot answer it. squashMergeToLive runs `merge --squash`, so a landed branch
 * is an ancestor of nothing: `isAncestor(branchTip, liveTip)` never fires for work this
 * hub merged, and the only thing that made a repeat merge a no-op was CONTENT equality
 * (the tip-vs-live check above, and NO_CHANGES inside squashMergeToLive). Content
 * equality stops guarding the moment live moves away from that content — a human
 * reverting a landed reap on live is exactly that, and a reap on a hub that has since
 * restarted (the reaper's ledger is process-local) then merges the revert straight back
 * out. Undoing a decision someone made on the live branch is worse than the stranding
 * this whole path exists to repair.
 *
 * The sync log is the durable record and survives WAL replay, and every merge this hub
 * publishes now names the branch commit it squashed (`sourceTip`). That is exact and does
 * not care what live has done since: the same tip landing twice is a repeat, and live
 * having moved on from it is a decision rather than stranded work.
 *
 * The tree comparison below is only the fallback for events written before that field
 * existed. It asks whether the merge commit's whole live tree equals the branch tip's,
 * which holds ONLY if live carried nothing the branch lacked at merge time — on a shared
 * live branch with other sessions landing work, that is the exception. It therefore
 * misses, and a miss re-lands rather than strands.
 *
 * Both git calls fail closed — `changedFiles` reports an empty diff when git itself
 * fails, so a broken read here says "already landed" and holds the merge. That is the
 * conservative direction: the branch keeps its commits and the next attempt tries again.
 * The log is capped (SYNC_LOG_CAP), so a landing old enough to have aged out of it is
 * back to the content check alone.
 */
async function alreadyLandedByHub(deps: SyncDeps, sessionId: string, branchTip: string): Promise<boolean> {
  for (let i = deps.store.state.syncLog.length - 1; i >= 0; i -= 1) {
    const event = deps.store.state.syncLog[i]
    if (!event || event.kind !== 'merge' || event.sessionId !== sessionId || !event.sha) continue
    // The exact answer, when the event carries it: this hub squashed THIS branch commit onto
    // live once already, whatever live has done since.
    if (event.sourceTip !== undefined) {
      if (event.sourceTip === branchTip) return true
      continue
    }
    // Events written before sourceTip existed fall back to the tree comparison. It is only
    // sound while live carried nothing the branch lacked at merge time — on a shared live
    // branch that is the exception, not the rule — so it can miss, and missing means the
    // work lands again rather than being stranded.
    if (!(await deps.repo.hasCommit(event.sha))) continue
    if ((await deps.repo.changedFiles(event.sha, branchTip)).length === 0) return true
  }
  return false
}

export async function performSync(
  deps: SyncDeps,
  args: { sessionId: string; taskId: string | null; trigger: SyncTrigger },
): Promise<SyncResult> {
  const { store, repo } = deps
  const { sessionId, taskId, trigger } = args
  const session = store.state.sessions[sessionId]
  if (!session) return { result: 'error', reason: `no session ${sessionId}` }
  const task = taskId ? (store.state.tasks[taskId] ?? null) : null
  const branch = session.sync.workBranch
  const reaping = trigger === 'reap'
  const gateLabel = taskId ?? (reaping ? `the unreleased scope on ${branch}` : 'the released scope')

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

  let branchTip = await repo.tipOf(branch)
  if (!branchTip) {
    // For a reap this is not a failure to report: a departed session whose branch never
    // reached origin has nothing the hub could land, which is the same silent outcome as
    // a branch already contained in live. Reporting it as an error would put a warning on
    // the board for every session that ended before its first push.
    if (reaping) return { result: 'noop' }
    return {
      result: 'error',
      reason: branch === '' ? 'this session is registered without a working branch' : `origin/${branch} not found`,
    }
  }

  // Tip-freshness guard (§5 step 3): the session branch is pushed by a best-effort
  // detached bg-sync, so origin can lag the last micro-commit the hooks reported
  // (lease.commitRange.to). Merging a stale tip would flip the task done with
  // commits missing. Runs BEFORE the noop check so the gate-bypassing noop path is
  // covered too.
  const containsReported = async (tip: string, reported: string): Promise<boolean> =>
    reported === tip || (await repo.isAncestor(reported, tip))
  // A reap skips the guard entirely. Its purpose is to stop a boundary from flipping a
  // task done with commits missing — but a reap flips nothing done, and no further push
  // is coming from a session that is gone. Applied here it would invert into the very
  // defect this path exists to repair: one micro-commit that never reached origin would
  // block the merge of the nine that did, and the branch would sit unmerged forever.
  const reported = reaping ? undefined : ownLease(store.state, sessionId, deps.now())?.commitRange?.to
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
  // Only the reap needs this. Every other trigger is an author asking, in the present,
  // for their current work to be published; a reap is the hub deciding on its own to
  // republish a branch whose author is gone, which is the case where "live no longer has
  // this content" must not be read as "this content is missing from live".
  if (reaping && (await alreadyLandedByHub(deps, sessionId, branchTip))) return { result: 'noop' }

  const label = task ? `${task.id} ${task.title}` : 'scope release'
  const merge = await repo.squashMergeToLive({
    sessionBranch: branch,
    message: `[switchboard] session=${sessionId} task=${taskId ?? 'none'} ${label}`,
  })
  if (!merge.ok) {
    if (merge.reason === NO_CHANGES) return { result: 'noop' }
    const at = deps.now()
    if (merge.conflictFiles && merge.conflictFiles.length > 0) {
      // Path heat (the escalation ladder): a merge conflict is the one hard signal that
      // concurrent edits to a path did not stay divergence-safe, so the time is recorded
      // per file and the fast path denies the next advisory cross-clone overlap on these
      // paths while it is within HEAT_TTL_MS (fastpath.ts) — the evidence-backed deny.
      for (const file of merge.conflictFiles) {
        store.mutate('path.heat', { path: file, at }, at)
      }
      // A conflict is stated as what it is: two lines of history disagreeing about named
      // files. The raw sequencer text ("Auto-merging… CONFLICT (content)…") reads as a hub
      // failure, and stating it as one sent an agent chasing the hub instead of its own
      // branch.
      store.mutate(
        'activity.add',
        {
          entry: {
            at,
            text: `Sync for ${gateLabel}: ${branch} and ${repo.liveBranch} hold different changes to ${merge.conflictFiles.join(', ')}. Nothing landed; ${repo.liveBranch} is unchanged and the work remains on ${branch}.`,
            sessionId,
            severity: 'warn',
          },
        },
        at,
      )
      return { result: 'conflict', files: merge.conflictFiles }
    }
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
    if (reaping) {
      // Everything below this branch addresses the author: a block notice to a session
      // that stopped reading, an 'erroring' health state on a lane that is already gone,
      // and a team-wide 'failing' build status for a candidate that was discarded before
      // it touched live — the live branch is exactly what it was, and its last real gate
      // verdict still stands. The reaper states this outcome to the room instead, since
      // it is the only caller that knows the branch was abandoned rather than released.
      return { result: 'red', output: gate.output }
    }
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
    store.mutate('build.status', { status: 'failing', source: 'gate' }, at)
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
    return { result: 'red', output: gate.output }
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
    sourceTip: branchTip,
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
      reportedNow !== undefined && reportedNow !== branchTip && !(await repo.isAncestor(reportedNow, branchTip))
    store.mutate(
      'lease.commitRange',
      { leaseId: lease.id, commitRange: { from: liveTipBefore, to: keepReported ? reportedNow : branchTip } },
      at,
    )
    const { deferredEdits } = releaseLease(store, lease.id, at)
    emitSequencingNotices(
      store,
      deps.newId,
      session,
      task ? (store.state.tasks[task.id] ?? null) : null,
      deferredEdits,
      at,
    )
  }

  // syncEventLine narrates a task boundary ("T-01 from Ansh's session synced…"), which
  // is not what happened on a reap: there is no task and there was no boundary. The
  // reaper broadcasts the same files under wording that says so.
  if (!reaping) {
    const line = syncEventLine({ event, bySession: session, task: task ? (store.state.tasks[task.id] ?? null) : null })
    toRoom(
      store,
      {
        id: deps.newId(),
        kind: 'sync_event',
        severity: 'info',
        message: line,
        relatedSessionId: sessionId,
        relatedPaths: files,
        at,
      },
      at,
      sessionId,
    )
    store.mutate('activity.add', { entry: { at, text: line, sessionId, severity: 'info' } }, at)
  }

  // A gate that ran zero commands checked nothing (buildgate.ts): this hub was started
  // with neither --build nor --test. The merge still lands — a repo with no build is a
  // real configuration and refusing it would strand every task — but 'passing' would
  // state a verdict no command produced, and the board reads this field as the live
  // branch's build. 'unknown' and 'failing' are different facts: nothing checked versus
  // a check that ran and said no. It also clears a stale 'failing' left by a Bash exit
  // code, which described a tree the merge has now replaced.
  const verified = gate.commandsRun > 0
  store.mutate('build.status', { status: verified ? 'passing' : 'unknown', source: 'gate' }, at)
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
  // A reaped session is gone; 'working' would be a live-lane state for a lane that has
  // nobody in it, and the board reads health to colour exactly that.
  if (!reaping && store.state.sessions[sessionId]?.health.state !== 'working') {
    store.mutate('session.health', { sessionId, state: 'working' }, at)
  }

  if (taskId) deps.enqueue({ kind: 'handoff', payload: { taskId } })
  deps.enqueue({ kind: 'integration_check', payload: { syncEventId: event.id } })
  deps.enqueue({ kind: 'stale_context', payload: { syncEventId: event.id } })

  return { result: 'green', sha: merge.sha }
}
