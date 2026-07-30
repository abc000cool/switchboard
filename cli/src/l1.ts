// Pure decision logic for the L1 cache guard and L2 pre-commit guard (spec §21).
// Both tiers only ever deny or stay silent — a grant can come only from the hub.

import type { L1Cache } from './files.ts'
import { l1LeaseDenied } from './strings.ts'

/** A snapshot older than this is untrustworthy and fails open by design (§21). */
export const CACHE_MAX_AGE_MS = 90_000

export type LeaseViolation = { path: string; holderName: string; expiresAt: number }

function cacheIsFresh(cache: L1Cache | null, now: number): cache is L1Cache {
  return cache !== null && typeof cache.fetchedAt === 'number' && now - cache.fetchedAt <= CACHE_MAX_AGE_MS
}

function heldByOther(
  cache: L1Cache,
  relPath: string,
  now: number,
  ownSessionIds: string[],
): LeaseViolation | null {
  const entry = cache.leases?.[relPath]
  if (!entry) return null
  // A malformed entry (hub-side shape bug, protocol skew) is untrustworthy cache
  // data and fails OPEN like every other corruption in this tier (§21) — never a
  // deny that reads "leased by undefined's session until NaN:NaN".
  if (
    typeof entry.humanName !== 'string' ||
    typeof entry.expiresAt !== 'number' ||
    !Number.isFinite(entry.expiresAt)
  ) {
    return null
  }
  // The hub states a session id only for THIS session's own leases; a peer's entry
  // carries the holder's human name and no id at all, which is exactly the case that
  // has to deny. A present-but-wrong-typed id is still corruption and fails open.
  if (entry.sessionId !== undefined && typeof entry.sessionId !== 'string') return null
  if (entry.expiresAt <= now) return null
  if (entry.sessionId !== undefined && ownSessionIds.includes(entry.sessionId)) return null
  return { path: relPath, holderName: entry.humanName, expiresAt: entry.expiresAt }
}

/** Returns the factual deny reason, or null for silence (allow is never granted here). */
export function decidePreL1(args: {
  relPath: string | null
  cache: L1Cache | null
  now: number
  ownSessionIds: string[]
}): string | null {
  const { relPath, cache, now, ownSessionIds } = args
  if (relPath === null) return null
  if (!cacheIsFresh(cache, now)) return null
  const violation = heldByOther(cache, relPath, now, ownSessionIds)
  if (violation === null) return null
  return l1LeaseDenied({ path: violation.path, holderName: violation.holderName, expiresAt: violation.expiresAt })
}

/** L2: staged paths leased to another session, evaluated against a fresh cache only. */
export function stagedLeaseViolations(args: {
  staged: string[]
  cache: L1Cache | null
  now: number
  ownSessionIds: string[]
}): LeaseViolation[] {
  const { staged, cache, now, ownSessionIds } = args
  if (!cacheIsFresh(cache, now)) return []
  const violations: LeaseViolation[] = []
  for (const relPath of staged) {
    const v = heldByOther(cache, relPath, now, ownSessionIds)
    if (v) violations.push(v)
  }
  return violations
}
