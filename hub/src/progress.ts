// The `progress` notice kind (spec §18): "Lightweight task status, inferred
// automatically from edit counts and build signals — agents don't self-report.
// Routed to: Dashboard only, by default."
//
// Inference source: the claiming session's own lease (editCount, paths, grantedAt) and
// the hub's most recent build signal. Nothing is asked of the agent and nothing is sent
// to one — routing is toDashboard, so a progress notice can never enter an agent's
// 4,000-character push budget (§17, §19). Cadence is throttled per task: one notice
// every PROGRESS_EDIT_STRIDE edits at most, and never twice inside
// PROGRESS_MIN_INTERVAL_MS, with a changed build signal as the second trigger.

import type { HubState } from './types.ts'
import type { Store } from './state.ts'
import { ownLease } from './leases.ts'
import { taskProgress } from './messages.ts'
import { toDashboard } from './routing.ts'

/** Edits between two progress notices for one task — never one notice per edit. */
export const PROGRESS_EDIT_STRIDE = 5
/** Floor on the gap between two progress notices for one task. */
export const PROGRESS_MIN_INTERVAL_MS = 30_000

/**
 * `editCount` is a per-LEASE counter, so it is only comparable within one lease.
 * `leaseId` records which lease the recorded count belongs to: when a task changes
 * hands — returned to the pool by an operator force-release or cancel, by lease
 * expiry, by the gone-session sweep or by a revert, then re-claimed — the successor's
 * lease restarts at 1 while the map still holds the predecessor's total, and a
 * difference against a stranger's counter is not a stride.
 */
type Emitted = { at: number; editCount: number; buildStatus: HubState['buildStatus']; leaseId: string }

export type ProgressTracker = {
  /** Queue a dashboard-only progress notice if this session's task is due one. */
  observe: (store: Store, args: { sessionId: string; now: number; newId: () => string }) => boolean
}

/**
 * Per-hub throttle bookkeeping, keyed by task id and qualified by the lease the
 * recorded counts came from. Ephemeral by design (like the agent_error failure
 * streaks): it is a rate limiter, not state anyone can act on, so it stays out of
 * HubState and out of the WAL. A restart costs at most one extra notice. Entries for
 * tasks that leave in_progress are dropped, so the map tracks live work rather than
 * growing for the life of the process.
 */
export function createProgressTracker(): ProgressTracker {
  const lastEmitted = new Map<string, Emitted>()

  return {
    observe(store, { sessionId, now, newId }): boolean {
      const state = store.state
      // A task that left in_progress will never be compared against again under this
      // entry: the next holder arrives on a new lease. Dropping it here is what keeps
      // the map the size of the in-flight work rather than of the whole session.
      for (const taskId of lastEmitted.keys()) {
        if (state.tasks[taskId]?.status !== 'in_progress') lastEmitted.delete(taskId)
      }

      const session = state.sessions[sessionId]
      if (!session?.currentTaskId) return false
      const task = state.tasks[session.currentTaskId]
      if (!task || task.status !== 'in_progress') return false
      const lease = ownLease(state, sessionId, now)
      if (!lease || lease.editCount === 0) return false

      const buildStatus = state.buildStatus
      const current: Emitted = { at: now, editCount: lease.editCount, buildStatus, leaseId: lease.id }
      const previous = lastEmitted.get(task.id)
      if (!due(previous, current)) return false

      lastEmitted.set(task.id, current)
      toDashboard(
        store,
        {
          id: newId(),
          kind: 'progress',
          severity: 'info',
          message: taskProgress({
            task,
            session,
            editCount: lease.editCount,
            paths: lease.paths,
            buildStatus,
            since: lease.grantedAt,
          }),
          relatedSessionId: sessionId,
          relatedPaths: lease.paths,
          at: now,
        },
        now,
      )
      return true
    },
  }
}

export function due(previous: Emitted | undefined, current: Emitted): boolean {
  // A different lease is a different counter: the successor starts from scratch
  // rather than from its predecessor's total, which would otherwise be a debt it
  // pays off in silence.
  if (!previous || previous.leaseId !== current.leaseId) return current.editCount >= PROGRESS_EDIT_STRIDE
  if (current.at - previous.at < PROGRESS_MIN_INTERVAL_MS) return false
  if (current.buildStatus !== previous.buildStatus) return true
  return current.editCount - previous.editCount >= PROGRESS_EDIT_STRIDE
}
