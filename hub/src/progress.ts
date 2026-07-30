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

type Emitted = { at: number; editCount: number; buildStatus: HubState['buildStatus'] }

export type ProgressTracker = {
  /** Queue a dashboard-only progress notice if this session's task is due one. */
  observe: (store: Store, args: { sessionId: string; now: number; newId: () => string }) => boolean
}

/**
 * Per-hub throttle bookkeeping, keyed by task id. Ephemeral by design (like the
 * agent_error failure streaks): it is a rate limiter, not state anyone can act on, so
 * it stays out of HubState and out of the WAL. A restart costs at most one extra notice.
 */
export function createProgressTracker(): ProgressTracker {
  const lastEmitted = new Map<string, Emitted>()

  return {
    observe(store, { sessionId, now, newId }): boolean {
      const state = store.state
      const session = state.sessions[sessionId]
      if (!session?.currentTaskId) return false
      const task = state.tasks[session.currentTaskId]
      if (!task || task.status !== 'in_progress') return false
      const lease = ownLease(state, sessionId, now)
      if (!lease || lease.editCount === 0) return false

      const buildStatus = state.buildStatus
      const previous = lastEmitted.get(task.id)
      if (!due(previous, { at: now, editCount: lease.editCount, buildStatus })) return false

      lastEmitted.set(task.id, { at: now, editCount: lease.editCount, buildStatus })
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
  if (!previous) return current.editCount >= PROGRESS_EDIT_STRIDE
  if (current.at - previous.at < PROGRESS_MIN_INTERVAL_MS) return false
  if (current.buildStatus !== previous.buildStatus) return true
  return current.editCount - previous.editCount >= PROGRESS_EDIT_STRIDE
}
