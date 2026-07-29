// Divergence meter (spec §8): per-session commits-behind-live plus the degraded
// list for sessions whose last pull failed. Pure bookkeeping over the hub clone's
// refs — the caller's timer owns fetching; this only reads.

import type { Store } from '../state.ts'
import type { HubRepo } from './git.ts'

export async function updateDivergence(store: Store, repo: HubRepo, now: number): Promise<void> {
  const degraded: string[] = []
  for (const session of Object.values(store.state.sessions)) {
    if (session.status === 'gone') continue
    if (!session.sync.lastPullOk) degraded.push(session.id)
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
