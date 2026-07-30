// Scope-lease registry (spec §1). One active lease per (session, task): created
// implicitly on first edit, extended path-by-path, TTL-refreshed on every edit,
// expired by the sweep, released via hub_release_scope. The lease registry is the
// source of truth the fast path, sync engine, and board all read from.

import type { HubState, ScopeLease, Session, Task } from './types.ts'
import type { Store } from './state.ts'
import { toSession } from './routing.ts'
import { leaseExpired, sequencingLeaseExpired } from './messages.ts'

export const LEASE_TTL_MS = 10 * 60_000

export function isHeld(lease: ScopeLease, now: number): boolean {
  return lease.status === 'held' && lease.expiresAt > now
}

export function activeLeases(state: HubState, now: number): ScopeLease[] {
  return Object.values(state.leases).filter((l) => isHeld(l, now))
}

/** The held lease of another session covering `path`, if any. */
export function findBlockingLease(
  state: HubState,
  path: string,
  sessionId: string,
  now: number,
): ScopeLease | null {
  for (const lease of Object.values(state.leases)) {
    if (!isHeld(lease, now)) continue
    if (lease.sessionId === sessionId) continue
    if (lease.paths.includes(path)) return lease
  }
  return null
}

/** The session's own current held lease (per session+task), if any. */
export function ownLease(state: HubState, sessionId: string, now: number): ScopeLease | null {
  for (const lease of Object.values(state.leases)) {
    if (lease.sessionId !== sessionId) continue
    if (!isHeld(lease, now)) continue
    return lease
  }
  return null
}

/**
 * Grant or extend the session's lease over `paths`. Returns the lease id.
 * Caller has already established that no other session holds any of these paths.
 */
export function ensureLease(
  store: Store,
  session: Session,
  paths: string[],
  intent: string,
  now: number,
  id: string,
): string {
  const existing = ownLease(store.state, session.id, now)
  if (existing) {
    const fresh = paths.filter((p) => !existing.paths.includes(p))
    if (fresh.length > 0) store.mutate('lease.addPaths', { leaseId: existing.id, paths: fresh }, now)
    store.mutate(
      'lease.refresh',
      { leaseId: existing.id, expiresAt: now + LEASE_TTL_MS, editCount: existing.editCount + 1 },
      now,
    )
    return existing.id
  }
  const lease: ScopeLease = {
    id,
    sessionId: session.id,
    humanId: session.humanId,
    taskId: session.currentTaskId,
    paths: [...new Set(paths)],
    status: 'held',
    grantedAt: now,
    expiresAt: now + LEASE_TTL_MS,
    intent: intent || session.lastPrompt || '',
    editCount: 1,
    deferredEdits: [],
  }
  store.mutate('lease.create', { lease }, now)
  return lease.id
}

/**
 * Release a lease (early + voluntary, or as part of sync/revert). Returns the
 * drained deferred edits so the caller can turn them into sequencing notices.
 */
export function releaseLease(store: Store, leaseId: string, now: number) {
  const lease = store.state.leases[leaseId]
  if (!lease || lease.status !== 'held') return { deferredEdits: [] as ScopeLease['deferredEdits'] }
  const deferredEdits = [...lease.deferredEdits]
  store.mutate('lease.status', { leaseId, status: 'released' }, now)
  return { deferredEdits }
}

/**
 * Involuntary lease end (TTL lapse, holder gone): the defer denial promised a
 * sequencing notice when the paths free, so the queued deferredEdits are drained
 * here too — one notice per waiting session, grouped like the release path in
 * sync/engine.ts emitSequencingNotices, with expiry-accurate wording.
 */
export function emitExpiredDeferredNotices(
  store: Store,
  newId: () => string,
  lease: ScopeLease,
  holder: Session | null,
  task: Task | null,
  expiredAt: number,
  now: number,
): void {
  const bySession = new Map<string, string[]>()
  for (const edit of lease.deferredEdits) {
    if (edit.sessionId === lease.sessionId) continue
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
        message: sequencingLeaseExpired({ paths, holder, lease, task, expiredAt }),
        relatedSessionId: lease.sessionId,
        relatedPaths: paths,
        at: now,
      },
      now,
    )
  }
}

/**
 * TTL sweep: expire lapsed leases. Frees paths, returns claimed tasks to the open
 * pool (spec §1 lifecycle), and drains deferred edits into sequencing notices
 * (the defer promise survives an expiry, not just a release). Returns what
 * expired so callers can emit their own notices.
 */
export function expireLeases(store: Store, now: number, newId: () => string): ScopeLease[] {
  const expired: ScopeLease[] = []
  for (const lease of Object.values(store.state.leases)) {
    if (lease.status !== 'held' || lease.expiresAt > now) continue
    store.mutate('lease.status', { leaseId: lease.id, status: 'expired' }, now)
    const task = lease.taskId ? (store.state.tasks[lease.taskId] ?? null) : null
    const holder = store.state.sessions[lease.sessionId] ?? null
    if (task && task.status === 'in_progress') {
      store.mutate('task.update', { taskId: task.id, patch: { status: 'open', claimedBy: null } }, now)
    }
    // The holder's task pointer clears with the lease (mirroring windDownSession):
    // a later fast-path grant must not tag a fresh lease with the returned task.
    if (holder && task && holder.currentTaskId === task.id) {
      store.mutate('session.task', { sessionId: lease.sessionId, taskId: null }, now)
    }
    // A still-live holder hears the expiry — its next edit gets a fresh lease and
    // the returned task needs a re-claim, neither of which is visible otherwise.
    // relatedSessionId keys the dashboard copy so the sweep's own dashboard line
    // (index.ts) collapses with it instead of doubling in the panel.
    if (holder && holder.status !== 'gone') {
      toSession(
        store,
        lease.sessionId,
        {
          id: newId(),
          kind: 'info',
          severity: 'warn',
          message: leaseExpired({ lease, holder, task }),
          relatedSessionId: lease.sessionId,
          relatedPaths: lease.paths,
          at: now,
        },
        now,
      )
    }
    if (lease.deferredEdits.length > 0) {
      emitExpiredDeferredNotices(store, newId, lease, holder, task, lease.expiresAt, now)
    }
    expired.push(lease)
  }
  return expired
}

/** How long an ended lease stays in state before the sweep drops it. */
export const LEASE_RETENTION_MS = 30 * 60_000

/**
 * Drop released/expired leases the board no longer shows. A lease carries no end
 * timestamp, so its TTL horizon (expiresAt, floored at grantedAt) is the reference
 * point: an early release is therefore kept longer than the retention window, never
 * shorter. Held and deferred leases are never touched. Returns the pruned ids.
 */
export function pruneLeases(store: Store, now: number): string[] {
  const ids: string[] = []
  for (const lease of Object.values(store.state.leases)) {
    if (lease.status !== 'released' && lease.status !== 'expired') continue
    if (now - Math.max(lease.expiresAt, lease.grantedAt) <= LEASE_RETENTION_MS) continue
    ids.push(lease.id)
  }
  if (ids.length > 0) store.mutate('lease.prune', { leaseIds: ids }, now)
  return ids
}

/** Paths in the same directory as `path` that exist in the repo and are not under any held lease. */
export function freeSiblings(state: HubState, repoTree: string[], path: string, now: number, cap = 3): string[] {
  const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
  const held = new Set(activeLeases(state, now).flatMap((l) => l.paths))
  const out: string[] = []
  for (const candidate of repoTree) {
    if (candidate === path) continue
    const cDir = candidate.includes('/') ? candidate.slice(0, candidate.lastIndexOf('/')) : ''
    if (cDir !== dir) continue
    if (held.has(candidate)) continue
    out.push(candidate)
    if (out.length >= cap) break
  }
  return out
}
