// Collision adjudication (spec §2 slow path). When two sessions collide, one model call
// reads both intents, held paths, and profiles (context pack §26) and decides whether the
// work is genuinely incompatible or merely co-located, optionally proposing a split.
// Cached by intent-pair hash. Fallback with no provider: skip — the Tier-1 denial string
// already carried every fact the denied agent needs.

import type { HubState, Session } from '../types.ts'
import { attachVerdict } from '../denials.ts'
import { isHeld } from '../leases.ts'
import { toSession } from '../routing.ts'
import { heldPathsOf, sessionIntent, sha256, type SlowPathDeps } from './queue.ts'
import { adjudicationVerdict } from './strings.ts'

export type AdjudicatePayload = { sessionA: string; sessionB: string; path: string }

type Verdict = { verdict: 'incompatible' | 'co_located'; splitProposal?: string }

const ADJUDICATE_SYSTEM =
  'Two coding agents collided on one file path. Using their recorded intents, held paths, and team profiles, ' +
  'decide whether the workstreams are genuinely incompatible or merely co-located in the same file. ' +
  'Respond with JSON only: {"verdict":"incompatible"|"co_located","splitProposal":"optional one-sentence factual description of how the paths could be divided"}'

export async function runAdjudication(deps: SlowPathDeps, payload: AdjudicatePayload): Promise<void> {
  const { store } = deps
  const state = store.state
  const a = state.sessions[payload.sessionA]
  const b = state.sessions[payload.sessionB]
  if (!a || !b) return

  const started = deps.now()
  const intentA = sessionIntent(state, a.id, started)
  const intentB = sessionIntent(state, b.id, started)
  const key = sha256([intentA, intentB].sort().join('\n\u0000'))

  const cached = state.caches.adjudication[key]
  if (cached !== undefined) {
    const verdict = parseVerdict(cached)
    if (verdict) emitVerdict(deps, payload, a, intentA, b, intentB, verdict)
    return
  }

  const result = await deps.askJson<Verdict>({
    system: ADJUDICATE_SYSTEM,
    prompt: JSON.stringify({
      path: payload.path,
      sessions: [describeSession(state, a, intentA, started), describeSession(state, b, intentB, started)],
    }),
  })
  if (!result || (result.verdict !== 'incompatible' && result.verdict !== 'co_located')) return

  const now = deps.now()
  store.mutate('cache.set', { cache: 'adjudication', key, value: JSON.stringify(result) }, now)
  store.mutate('hubHealth.adjudicationMs', { ms: Math.max(0, now - started) }, now)
  emitVerdict(deps, payload, a, intentA, b, intentB, result)
}

function describeSession(state: HubState, session: Session, intent: string, now: number) {
  const profile = state.profiles[session.humanId]
  return {
    id: session.id,
    human: session.humanName,
    intent,
    lastPrompt: session.lastPrompt,
    heldPaths: heldPathsOf(state, session.id, now),
    profile: profile ? { role: profile.role, strengths: profile.strengths, owns: profile.owns } : null,
  }
}

function parseVerdict(cached: string): Verdict | null {
  try {
    const parsed = JSON.parse(cached) as Verdict
    if (parsed.verdict === 'incompatible' || parsed.verdict === 'co_located') return parsed
  } catch {
    /* stale/corrupt cache entry: skip */
  }
  return null
}

function emitVerdict(
  deps: SlowPathDeps,
  payload: AdjudicatePayload,
  a: Session,
  intentA: string,
  b: Session,
  intentB: string,
  verdict: Verdict,
): void {
  const message = adjudicationVerdict({
    path: payload.path,
    a,
    intentA,
    b,
    intentB,
    verdict: verdict.verdict,
    splitProposal:
      typeof verdict.splitProposal === 'string' && verdict.splitProposal !== '' ? verdict.splitProposal : undefined,
  })
  const at = deps.now()
  // The verdict for this pair also judges the Tier-1 denial that triggered it:
  // 'co_located' means the fast path refused work that would have been safe
  // (Part VIII open problem 3). Defers reach here too and match no record.
  attachVerdict(deps.store, {
    deniedSessionId: a.id,
    holderSessionId: b.id,
    path: payload.path,
    verdict: verdict.verdict,
    at,
  })
  // The escalation ladder's other half: the verdict also lands on the holder's LIVE
  // lease, on the overlap entry for the judged session. 'incompatible' is what arms
  // an evidence-backed deny for that session's next edit to the path (fastpath.ts);
  // 'co_located' records that the pair was judged and blocks nothing. A lease that
  // released or lapsed since the collision is a silent no-op — the mutator itself
  // no-ops on an entry that does not exist, so a strict-mode denial (which records
  // no overlap) lands nothing here either.
  for (const lease of Object.values(deps.store.state.leases)) {
    if (lease.sessionId !== b.id || !isHeld(lease, at) || !lease.paths.includes(payload.path)) continue
    deps.store.mutate('lease.overlapVerdict', { leaseId: lease.id, sessionId: a.id, verdict: verdict.verdict }, at)
    break
  }
  toSession(
    deps.store,
    a.id,
    {
      id: deps.newId(),
      kind: 'info',
      severity: 'info',
      message,
      relatedSessionId: b.id,
      relatedPaths: [payload.path],
      at,
    },
    at,
  )
  toSession(
    deps.store,
    b.id,
    {
      id: deps.newId(),
      kind: 'info',
      severity: 'info',
      message,
      relatedSessionId: a.id,
      relatedPaths: [payload.path],
      at,
    },
    at,
  )
}
