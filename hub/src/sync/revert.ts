// Session-level revert (spec §7): one call undoes a task's landed squash commit on
// the live branch, through the SAME build gate as any sync — a revert that breaks
// the build is held exactly like a red merge. On green the task returns to the open
// pool, the claimant's lease frees, the room hears a finding, and stale-context
// detection is queued for dependents.

import type { SyncEvent } from '../types.ts'
import { releaseLease } from '../leases.ts'
import { returnTaskToPool } from '../tasks.ts'
import { toDashboard, toRoom, toSession } from '../routing.ts'
import { revertLanded } from '../messages.ts'
import {
  revertAlreadyUndone,
  revertConflictsWithLaterWork,
  revertedSummary,
  revertHeldRed,
  revertHeldTimeout,
} from './strings.ts'
import { emitSequencingNotices, touchedContracts, type SyncDeps, type SyncResult } from './engine.ts'

export async function performRevert(
  deps: SyncDeps,
  args: { taskId: string; invoker: string; reason: string },
): Promise<SyncResult> {
  const { store, repo } = deps
  const task = store.state.tasks[args.taskId]
  if (!task) return { result: 'error', reason: `no task ${args.taskId}` }
  // Only a green-synced (done) task has commits on live to revert. After a revert the
  // task is open again, so this guard also prevents double-reverting the same sync.
  if (task.status !== 'done' || !task.liveSha) {
    return { result: 'error', reason: `${task.id} has no synced commits on ${repo.liveBranch}` }
  }
  const claimant = task.claimedBy
  const claimantSession = claimant ? (store.state.sessions[claimant] ?? null) : null

  if (!(await repo.fetch())) {
    const at = deps.now()
    store.mutate(
      'activity.add',
      {
        entry: {
          at,
          text: `Revert of ${task.id}: fetch from origin failed; the revert was not attempted.`,
          severity: 'warn',
        },
      },
      at,
    )
    return { result: 'error', reason: 'fetch failed' }
  }

  const liveSha = task.liveSha
  const revert = await repo.revertShas({
    shas: [liveSha],
    message: `[switchboard] revert task=${task.id} by=${args.invoker}: ${args.reason}`,
  })
  if (!revert.ok) {
    const at = deps.now()
    // Raw git plumbing (sequencer advice, conflict hints) never reaches humans or
    // agents (§16). The two realistic failure shapes get factual reasons — and both
    // deliberately leave the task done, which the reason states; anything else keeps
    // a trimmed git tail for the operator.
    const raw = revert.reason
    const reason = /nothing to commit|working tree clean|is a no-op/i.test(raw)
      ? revertAlreadyUndone({ taskId: task.id, sha: liveSha, liveBranch: repo.liveBranch })
      : /could not revert|conflict/i.test(raw)
        ? revertConflictsWithLaterWork({ taskId: task.id, sha: liveSha, liveBranch: repo.liveBranch })
        : `git revert failed (${raw}); the clone was reset clean and ${repo.liveBranch} is unchanged`
    store.mutate(
      'activity.add',
      {
        entry: {
          at,
          text: `Revert of ${task.id} did not complete: ${reason}.`,
          severity: 'warn',
        },
      },
      at,
    )
    return { result: 'error', reason }
  }

  const gate = await deps.gate({
    cwd: repo.dir,
    buildCmd: deps.config.buildCmd,
    testCmd: deps.config.testCmd,
    timeoutMs: deps.config.gateTimeoutMs,
  })

  if (gate.result !== 'green') {
    await repo.resetToRemote(repo.liveBranch)
    const at = deps.now()
    const message =
      gate.result === 'timeout'
        ? revertHeldTimeout({ taskId: task.id, liveBranch: repo.liveBranch })
        : revertHeldRed({ taskId: task.id, liveBranch: repo.liveBranch, output: gate.output.trim() })
    const draft = {
      id: deps.newId(),
      kind: 'sync_event' as const,
      severity: 'block' as const,
      message,
      relatedSessionId: claimant ?? undefined,
      relatedPaths: revert.files,
      at,
    }
    if (claimantSession) toSession(store, claimantSession.id, draft, at)
    else toDashboard(store, draft, at)
    store.mutate('build.status', { status: 'failing', source: 'gate' }, at)
    store.mutate(
      'activity.add',
      {
        entry: {
          at,
          text: `Build gate ${gate.result} for the revert of ${task.id}: the revert is held.`,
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
          text: `Revert of ${task.id}: push of ${repo.liveBranch} to origin failed; the clone was reset clean and ${repo.liveBranch} is unchanged.`,
          severity: 'warn',
        },
      },
      at,
    )
    return { result: 'error', reason: 'push failed' }
  }

  const at = deps.now()
  const event: SyncEvent = {
    id: deps.newId(),
    rev: store.state.rev,
    sessionId: claimant ?? '',
    taskId: task.id,
    files: revert.files,
    contractsTouched: touchedContracts(store.state, revert.files),
    buildResult: gate.commandsRun > 0 ? 'green' : 'ungated',
    kind: 'revert',
    sha: revert.sha,
    at,
  }
  store.mutate('sync.record', { event }, at)

  // Free any lease still held for this task, draining deferred edits (mid-task
  // reverts; a lease released at sync time is already gone and this is a no-op).
  for (const lease of Object.values(store.state.leases)) {
    if (lease.taskId !== task.id || lease.status !== 'held') continue
    const { deferredEdits } = releaseLease(store, lease.id, at)
    if (claimantSession) {
      emitSequencingNotices(store, deps.newId, claimantSession, store.state.tasks[task.id] ?? null, deferredEdits, at)
    }
  }

  // The merge bookkeeping describes a branch state this revert just undid.
  // returnTaskToPool only patches status/claimedBy, so without this the card, the
  // MCP board and the next claimant's handoff packet all keep stating that the
  // reverted work is on the live branch at a sha that no longer carries it.
  store.mutate(
    'task.update',
    {
      taskId: task.id,
      patch: {
        summary: revertedSummary({ liveBranch: repo.liveBranch, revertedSha: liveSha, revertSha: revert.sha }),
      },
    },
    at,
  )
  store.mutate('task.clearSyncRecord', { taskId: task.id }, at)

  returnTaskToPool(store, task.id, at, true)

  toRoom(
    store,
    {
      id: deps.newId(),
      kind: 'finding',
      severity: 'warn',
      message: revertLanded({ task, by: args.invoker, reason: args.reason }),
      relatedSessionId: claimant ?? undefined,
      relatedPaths: revert.files,
      at,
    },
    at,
  )

  // Same rule as a merge (engine.ts): a gate that ran zero commands verified nothing, so
  // the revert lands but the status says unknown rather than claiming a verdict.
  store.mutate('build.status', { status: gate.commandsRun > 0 ? 'passing' : 'unknown', source: 'gate' }, at)
  deps.enqueue({ kind: 'stale_context', payload: { syncEventId: event.id } })

  return { result: 'green', sha: revert.sha }
}
