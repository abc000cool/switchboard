// Operator escape hatches. Before these, a wedged lease or a task claimed by a dead
// clone could only be cleared by waiting out a TTL or deleting the clone. Both actions
// are hub-state only — no git, no model, no build gate — and both are CONTROL-tier
// authenticated (http/server.ts POST /v1/ops, operator token — docs/MULTIPLAYER.md §5
// moved them off the board key). Deliberately NOT an MCP tool: an agent that can
// force-release a lease or cancel a task can take scope from a peer, which is the one
// thing the lease registry exists to prevent.
//
// Both actions require a reason, land in the activity feed attributed to the OPERATOR
// by name, and state themselves — operator named — to the affected session and to the
// room as facts (§16).

import type { ScopeLease, Session, Task } from './types.ts'
import type { Store } from './state.ts'
import { releaseLease, sequencingRecipients } from './leases.ts'
import { leaseForceReleasedToHolder, leaseForceReleasedToRoom, taskCancelled } from './messages.ts'
import { toRoom, toSession } from './routing.ts'
import { emitSequencingNotices } from './sync/engine.ts'
import { returnTaskToPool } from './tasks.ts'

export type OpsResult = { ok: true; detail: string } | { ok: false; error: string }

export type OpsArgs = { at: number; newId: () => string }

/**
 * Distinct sessions that had edits queued behind this lease. This is the DEFERRED
 * population only, and it is deliberately narrower than the notice count below: it
 * feeds leaseForceReleasedToHolder's "N sessions with edits queued behind the lease",
 * a sentence about deferred edits specifically. Sessions the lease merely denied also
 * get a sequencing notice, but they queued no edit and that sentence does not describe
 * them.
 */
function waitingSessions(lease: ScopeLease, holderId: string): number {
  const ids = new Set<string>()
  for (const edit of lease.deferredEdits) if (edit.sessionId !== holderId) ids.add(edit.sessionId)
  return ids.size
}

/**
 * Free everything a session holds: the paths become unleased, edits deferred behind the
 * lease drain into sequencing notices exactly as a voluntary release drains them, and an
 * in-progress task returns to the open pool with its micro-commits preserved.
 */
export function forceReleaseSession(
  store: Store,
  args: OpsArgs & { sessionId: string; reason: string; operator: string },
): OpsResult {
  const { sessionId, reason, operator, at, newId } = args
  const session = store.state.sessions[sessionId]
  if (!session) return { ok: false, error: `No session ${sessionId} is registered with this hub.` }

  const held = Object.values(store.state.leases).filter((l) => l.sessionId === sessionId && l.status === 'held')
  if (held.length === 0) {
    return { ok: false, error: `${session.humanName}'s session holds no lease to release.` }
  }

  const freedPaths: string[] = []
  const returnedTasks: string[] = []
  // Two different true claims about the same event: `deferredWaiters` is what the
  // holder's notice states, `sequencingNotices` is every notice the release queued.
  let deferredWaiters = 0
  let sequencingNotices = 0
  let noticeTask: Task | null = null

  for (const lease of held) {
    const task = lease.taskId ? (store.state.tasks[lease.taskId] ?? null) : null
    const { deferredEdits, freedSessionIds } = releaseLease(store, lease.id, at)
    for (const path of lease.paths) if (!freedPaths.includes(path)) freedPaths.push(path)
    deferredWaiters += waitingSessions(lease, sessionId)
    sequencingNotices += sequencingRecipients({ holderSessionId: sessionId, deferredEdits, freedSessionIds })
    emitSequencingNotices(store, newId, session, task, deferredEdits, at)
    if (task && task.status === 'in_progress') {
      returnTaskToPool(store, task.id, at, true)
      returnedTasks.push(task.id)
      noticeTask = store.state.tasks[task.id] ?? task
    }
  }

  store.mutate(
    'activity.add',
    {
      entry: {
        at,
        text: `Operator ${operator} force-released ${session.humanName}'s lease on ${freedPaths.join(', ')}. Reason given: ${reason}.${
          returnedTasks.length > 0 ? ` ${returnedTasks.join(', ')} returned to the open pool.` : ''
        }`,
        sessionId,
        severity: 'warn',
      },
    },
    at,
  )

  toSession(
    store,
    sessionId,
    {
      id: newId(),
      kind: 'info',
      severity: 'warn',
      message: leaseForceReleasedToHolder({
        paths: freedPaths,
        reason,
        operator,
        task: noticeTask,
        deferredWaiters,
      }),
      relatedPaths: freedPaths,
      at,
    },
    at,
  )
  toRoom(
    store,
    {
      id: newId(),
      kind: 'info',
      severity: 'info',
      message: leaseForceReleasedToRoom({ paths: freedPaths, holder: session, reason, operator, task: noticeTask }),
      relatedSessionId: sessionId,
      relatedPaths: freedPaths,
      at,
    },
    at,
    sessionId,
  )

  return {
    ok: true,
    detail: `Released ${freedPaths.length} path(s) from ${session.humanName}'s session; ${sequencingNotices} sequencing notice(s) queued${
      returnedTasks.length > 0 ? `; ${returnedTasks.join(', ')} returned to the open pool` : ''
    }.`,
  }
}

/**
 * Cancel a task: it returns to the open pool and any lease tagged with it frees. The
 * simpler correct semantic of the two on offer — "done-without-sync" would claim a merge
 * that never happened, and the sync log plus every dependent task read that claim as
 * landed code. A task whose work already landed is undone by the revert control, which
 * rebuilds and re-gates the commit; cancel touches no git at all.
 */
export function cancelTask(
  store: Store,
  args: OpsArgs & { taskId: string; reason: string; operator: string },
): OpsResult {
  const { taskId, reason, operator, at, newId } = args
  const task = store.state.tasks[taskId]
  if (!task) return { ok: false, error: `No task ${taskId} is on this board.` }
  if (task.status === 'done') {
    return {
      ok: false,
      error: `${task.id} is done: its work is on ${store.state.repo.liveBranch}. The revert control is what unmakes a landed task, because the revert commit goes through the build gate.`,
    }
  }

  const claimant: Session | null = task.claimedBy ? (store.state.sessions[task.claimedBy] ?? null) : null
  const freedPaths: string[] = []
  let sequencingNotices = 0

  for (const lease of Object.values(store.state.leases)) {
    if (lease.status !== 'held' || lease.taskId !== task.id) continue
    const holder = store.state.sessions[lease.sessionId] ?? null
    const { deferredEdits, freedSessionIds } = releaseLease(store, lease.id, at)
    for (const path of lease.paths) if (!freedPaths.includes(path)) freedPaths.push(path)
    // A lease whose holder row has already been pruned still owes its denied waiters the
    // freed-path notices releaseLease just queued; its deferred edits get none, because
    // emitSequencingNotices has no releasing session to name in them.
    sequencingNotices += holder
      ? sequencingRecipients({ holderSessionId: holder.id, deferredEdits, freedSessionIds })
      : freedSessionIds.length
    if (holder) emitSequencingNotices(store, newId, holder, task, deferredEdits, at)
  }

  returnTaskToPool(store, task.id, at, true)

  store.mutate(
    'activity.add',
    {
      entry: {
        at,
        text: `Operator ${operator} cancelled ${task.id} (${task.title}). Reason given: ${reason}.${
          claimant ? ` It was claimed by ${claimant.humanName}'s session.` : ''
        }`,
        ...(claimant ? { sessionId: claimant.id } : {}),
        severity: 'warn',
      },
    },
    at,
  )

  const message = taskCancelled({ task, reason, operator, claimant, freedPaths })
  if (claimant) {
    toSession(
      store,
      claimant.id,
      { id: newId(), kind: 'info', severity: 'warn', message, relatedPaths: freedPaths, at },
      at,
    )
  }
  toRoom(
    store,
    {
      id: newId(),
      kind: 'info',
      severity: 'info',
      message,
      ...(claimant ? { relatedSessionId: claimant.id } : {}),
      relatedPaths: freedPaths,
      at,
    },
    at,
    claimant?.id,
  )

  return {
    ok: true,
    detail: `${task.id} returned to the open pool; ${freedPaths.length} path(s) freed; ${sequencingNotices} sequencing notice(s) queued.`,
  }
}
