// False-denial instrumentation (spec Part VIII open problem 3: "File-level leases refuse
// some work that would have been safe. Instrumenting that rate is the first post-v2
// measurement, because it decides whether granularity is the next priority.").
//
// Every Tier-1 denial is WAL-logged with both sides' intents and tasks. The slow-path
// adjudicator already answers 'incompatible' | 'co_located' for the same pair; that
// verdict is attached to the record when it lands, so 'co_located' denials are the
// measured false-denial numerator. scripts/denial-report.mjs reads the WAL offline.

import type { AdjudicationVerdict, DenialRecord, ScopeLease, Session } from './types.ts'
import type { Store } from './state.ts'
import { ownLease } from './leases.ts'

/** A session's working intent: its held lease's intent, else its last recorded prompt. */
export function intentOf(store: Store, sessionId: string, now: number): string {
  const lease = ownLease(store.state, sessionId, now)
  const session = store.state.sessions[sessionId]
  return (lease?.intent || session?.lastPrompt || '').trim()
}

export function recordDenial(
  store: Store,
  args: {
    id: string
    at: number
    denied: Session
    holder: Session
    holderLease: ScopeLease
    path: string
  },
): DenialRecord {
  const { id, at, denied, holder, holderLease, path } = args
  const record: DenialRecord = {
    id,
    at,
    deniedSessionId: denied.id,
    holderSessionId: holder.id,
    path,
    deniedIntent: intentOf(store, denied.id, at),
    holderIntent: (holderLease.intent || holder.lastPrompt || '').trim(),
    taskIds: { denied: denied.currentTaskId, holder: holderLease.taskId },
  }
  store.mutate('denial.record', { record }, at)
  return record
}

/**
 * Attach an adjudication verdict to the denial it explains: the newest not-yet-judged
 * record for this exact (denied session, holder session, path) triple. Adjudication
 * also runs for defers, which are not denials — an unmatched verdict is a no-op, not
 * an error. Returns the record id it landed on.
 */
export function attachVerdict(
  store: Store,
  args: {
    deniedSessionId: string
    holderSessionId: string
    path: string
    verdict: AdjudicationVerdict
    at: number
  },
): string | null {
  const { deniedSessionId, holderSessionId, path, verdict, at } = args
  const denials = store.state.denials
  for (let i = denials.length - 1; i >= 0; i -= 1) {
    const record = denials[i] as DenialRecord
    if (record.adjudicationVerdict !== undefined) continue
    if (record.deniedSessionId !== deniedSessionId) continue
    if (record.holderSessionId !== holderSessionId) continue
    if (record.path !== path) continue
    store.mutate('denial.verdict', { id: record.id, verdict, at }, at)
    return record.id
  }
  return null
}

export type DenialSummary = {
  total: number
  adjudicated: number
  coLocated: number
  incompatible: number
  /** co_located / adjudicated — the measured false-denial rate; null with nothing judged. */
  falseDenialRate: number | null
  topPaths: { path: string; denials: number }[]
}

/** In-memory twin of the offline report (scripts/denial-report.mjs), for the board and tests. */
export function summarizeDenials(records: DenialRecord[], topN = 5): DenialSummary {
  const byPath = new Map<string, number>()
  let coLocated = 0
  let incompatible = 0
  for (const record of records) {
    byPath.set(record.path, (byPath.get(record.path) ?? 0) + 1)
    if (record.adjudicationVerdict === 'co_located') coLocated += 1
    if (record.adjudicationVerdict === 'incompatible') incompatible += 1
  }
  const adjudicated = coLocated + incompatible
  return {
    total: records.length,
    adjudicated,
    coLocated,
    incompatible,
    falseDenialRate: adjudicated === 0 ? null : coLocated / adjudicated,
    topPaths: [...byPath.entries()]
      .map(([path, denials]) => ({ path, denials }))
      .sort((a, b) => b.denials - a.denials || a.path.localeCompare(b.path))
      .slice(0, topN),
  }
}
