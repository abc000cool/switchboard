// Divergence meter (spec §8): per-session commits-behind-live, plus the L0/L1
// degraded list behind the board's badge (§24). Degraded means the hook tiers,
// not the sync layer: a non-gone session that fell to 'stale' has produced no
// hook or heartbeat traffic for STALE_AFTER_MS (90s), so the hub is not gating
// that clone's edits (L0 unreachable from it) and its local lease snapshot is
// past the L1 cache's own 90s trust window — both tiers fail open. A failed
// safe-point pull is the separate sync-failed signal (session.sync.lastPullOk),
// which the board reads directly. Pure bookkeeping over the hub clone's refs —
// the caller's timer owns fetching; this only reads.

import type { Store } from '../state.ts'
import type { HubRepo } from './git.ts'

export async function updateDivergence(store: Store, repo: HubRepo, now: number): Promise<void> {
  const degraded: string[] = []
  for (const session of Object.values(store.state.sessions)) {
    if (session.status === 'gone') continue
    if (session.status === 'stale') degraded.push(session.id)
    const behind = await repo.countBehind(session.sync.baseSha)
    if (behind !== null && behind !== session.sync.behindLive) {
      store.mutate('session.divergence', { sessionId: session.id, behindLive: behind }, now)
    }
  }
  degraded.sort()
  const current = [...store.state.hubHealth.degradedSessions].sort()
  const unchanged = current.length === degraded.length && current.every((id, i) => id === degraded[i])
  if (!unchanged) store.mutate('hubHealth.degraded', { sessionIds: degraded }, now)
}
