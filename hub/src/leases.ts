// Scope-lease registry (spec §1). One active lease per (session, task): created
// implicitly on first edit, extended path-by-path, TTL-refreshed on every edit,
// expired by the sweep, released via hub_release_scope. The lease registry is the
// source of truth the fast path, sync engine, and board all read from.

import type { DeferredEdit, HubState, ScopeLease, Session, Task } from './types.ts'
import type { Store } from './state.ts'
import { toSession } from './routing.ts'
import { deniedPathFreed, leaseExpired, sequencingLeaseExpired } from './messages.ts'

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
 * Sessions this lease DENIED on paths it has just stopped holding, each mapped to its
 * own denied subset. A denial leaves no queue entry — only coupled work is deferred —
 * so the denial log is the hub's sole record of who is waiting on a refused path.
 *
 * Scoped to this lease's tenure: the same holder can take the same path again later,
 * and a denial recorded before `grantedAt` was answered by whichever lease raised it.
 * Paths a third session picked up in the meantime are dropped — "unleased now" has to
 * be true when it is read, and the lease's own status is already set when this runs.
 */
function deniedWaiters(state: HubState, lease: ScopeLease, now: number): Map<string, string[]> {
  const freed = new Set(lease.paths)
  const bySession = new Map<string, string[]>()
  for (const record of state.denials) {
    if (record.holderSessionId !== lease.sessionId) continue
    if (record.deniedSessionId === lease.sessionId) continue
    if (record.at < lease.grantedAt || record.at > now) continue
    if (!freed.has(record.path)) continue
    const denied = state.sessions[record.deniedSessionId]
    if (!denied || denied.status === 'gone') continue // a gone session drains no notices (§22)
    if (findBlockingLease(state, record.path, record.deniedSessionId, now)) continue
    const paths = bySession.get(record.deniedSessionId) ?? []
    if (!paths.includes(record.path)) paths.push(record.path)
    bySession.set(record.deniedSessionId, paths)
  }
  return bySession
}

/**
 * Tell every session this lease denied that its paths are free. Called from both ways a
 * lease can stop holding, so no release path can forget it: hub_release_scope, the
 * task-boundary sync, revert, operator force-release and the TTL sweep all reach it
 * through releaseLease/expireLeases.
 *
 * Ids are derived from (lease, recipient) rather than drawn from a generator: a lease
 * stops holding exactly once — both callers check `status === 'held'` first — so the
 * pair is unique, and releaseLease then needs no newId of its own to thread through
 * five call sites.
 *
 * Kind 'sequencing' shares §17's dedup key (kind, relatedSessionId) with the notice a
 * DEFERRED edit gets from the same lease, which callers queue just after this returns.
 * A session that was both denied and deferred by one lease therefore keeps only the
 * deferred notice — the same wording it received before this existed.
 */
function notifyDeniedWaiters(
  store: Store,
  lease: ScopeLease,
  ended: 'released' | 'expired',
  endedAt: number,
  now: number,
): string[] {
  const state = store.state
  // The sweep calls this for every lapsing lease; most boards never deny at all.
  if (state.denials.length === 0) return []
  const holder = state.sessions[lease.sessionId] ?? null
  const task = lease.taskId ? (state.tasks[lease.taskId] ?? null) : null
  // Recipients, not notice ids: the caller's job is to count how many sessions this
  // lease ending speaks to, and it must be able to union this population with the
  // deferred one without double-counting a session that is in both.
  const queued: string[] = []
  for (const [sessionId, paths] of deniedWaiters(state, lease, now)) {
    const id = `${lease.id}-freed-${sessionId}`
    toSession(
      store,
      sessionId,
      {
        id,
        kind: 'sequencing',
        severity: 'info',
        message: deniedPathFreed({ paths, holder, lease, task, ended, endedAt }),
        relatedSessionId: lease.sessionId,
        relatedPaths: paths,
        at: now,
      },
      now,
    )
    queued.push(sessionId)
  }
  return queued
}

/**
 * Release a lease (early + voluntary, or as part of sync/revert). Returns the drained
 * deferred edits so the caller can turn them into sequencing notices, and the sessions
 * this lease denied that were told here that their paths are free.
 */
export function releaseLease(store: Store, leaseId: string, now: number) {
  const lease = store.state.leases[leaseId]
  if (!lease || lease.status !== 'held') {
    return { deferredEdits: [] as ScopeLease['deferredEdits'], freedSessionIds: [] as string[] }
  }
  const deferredEdits = [...lease.deferredEdits]
  store.mutate('lease.status', { leaseId, status: 'released' }, now)
  // After the status flip: deniedWaiters re-checks each path against live leases, and
  // this one must not count itself as the thing still holding them.
  const freedSessionIds = notifyDeniedWaiters(store, lease, 'released', now, now)
  return { deferredEdits, freedSessionIds }
}

/**
 * How many sequencing notices one lease ending leaves queued: one per distinct recipient
 * SESSION across both populations it owes — the sessions whose edits it deferred and the
 * sessions it denied on a path it has now freed.
 *
 * Distinct sessions rather than a sum, because a session in both populations ends up
 * holding ONE notice: both carry kind 'sequencing' with the holder as relatedSessionId,
 * and §17 rule-3 dedup (notices.ts NEWEST_WINS) replaces the freed-path copy with the
 * deferred one. Summing the two lists would report a notice that is not in any queue.
 *
 * The holder is excluded: it is filtered out of the denial population already, and its
 * own deferred edits are never turned into a notice to itself.
 */
export function sequencingRecipients(args: {
  holderSessionId: string
  deferredEdits: DeferredEdit[]
  freedSessionIds: string[]
}): number {
  const ids = new Set(args.freedSessionIds)
  for (const edit of args.deferredEdits) {
    if (edit.sessionId !== args.holderSessionId) ids.add(edit.sessionId)
  }
  return ids.size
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
    // A denial the lapsed lease raised is answered the same way a released one is: the
    // path is unleased either way, and the denied session was told nothing else.
    notifyDeniedWaiters(store, lease, 'expired', lease.expiresAt, now)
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
