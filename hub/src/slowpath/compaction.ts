// Notice compaction (spec §17 additional rules). More than four pending notices for one
// session → one small-model call collapses them into a single factual paragraph under
// 800 characters, installed atomically via 'notice.replace' with compactedFrom auditing
// the originals. Fallback with no provider: no-op — the drain's priority budget already
// copes with pile-ups (whole-notice drops + the MCP overflow pointer).

import type { NoticeSeverity } from '../types.ts'
import { COMPACTION_THRESHOLD, needsCompaction, pendingFor, PRIORITY } from '../notices.ts'
import { statement } from '../sanitize.ts'
import type { SlowPathDeps } from './queue.ts'

export type CompactPayload = { sessionId: string }

const COMPACT_SYSTEM =
  'Notices queued for one coding agent follow. Collapse them into one paragraph under 800 characters. ' +
  'Factual statements of state only — no imperatives, no second person. Every file path, task id, and ' +
  'contract name that affects current work is retained.'

const SEVERITY_RANK: Record<NoticeSeverity, number> = { block: 0, warn: 1, info: 2 }

export async function runCompaction(deps: SlowPathDeps, payload: CompactPayload): Promise<void> {
  const { store } = deps
  const state = store.state
  if (!needsCompaction(state, payload.sessionId)) return
  // Notices carrying a contractName stay out of the compaction set: the settling
  // sweep (settle-by-all-heard) and §17 dedup both key on contractName, and a
  // merged paragraph carries no key — compacting a contract_proposed notice would
  // make the open proposal invisible to both. Those notices ride the drain intact.
  const pending = pendingFor(state, payload.sessionId)
    .filter((n) => n.contractName === undefined)
    .sort((a, b) => (PRIORITY[a.kind] ?? 99) - (PRIORITY[b.kind] ?? 99) || a.at - b.at)
  // Below the threshold the collapse is not worth a model call; the push budget copes.
  if (pending.length <= COMPACTION_THRESHOLD) return
  const top = pending[0]
  if (!top) return

  const text = await deps.ask({
    small: true,
    system: COMPACT_SYSTEM,
    prompt: pending.map((n) => `- ${n.message}`).join('\n'),
    maxTokens: 400,
  })
  if (!text) return
  // The hook drain runs while the model call is in flight: any notice from the
  // snapshot it delivered is already in the agent's context. Replacing the set
  // would erase delivered originals from the log and queue their content again
  // as a new undelivered notice — so the whole job bails; the paragraph was
  // composed from the full snapshot and has no undelivered subset to stand for.
  // A later pile-up re-triggers compaction via needsCompaction.
  const undelivered = new Set(pendingFor(store.state, payload.sessionId).map((n) => n.id))
  if (!pending.every((n) => undelivered.has(n.id))) return
  const paragraph = clampParagraph(statement(text), 799)
  if (paragraph === '') return

  const severity = pending.reduce<NoticeSeverity>(
    (acc, n) => (SEVERITY_RANK[n.severity] < SEVERITY_RANK[acc] ? n.severity : acc),
    'info',
  )
  const at = deps.now()
  store.mutate(
    'notice.replace',
    {
      removeIds: pending.map((n) => n.id),
      notice: {
        id: deps.newId(),
        toSessionId: payload.sessionId,
        kind: top.kind,
        severity,
        message: paragraph,
        at,
        delivered: false,
        compactedFrom: pending.map((n) => n.id),
      },
    },
    at,
  )
}

/** Cut at a sentence boundary when over budget; §17 forbids mid-sentence truncation. */
function clampParagraph(text: string, max: number): string {
  if (text.length <= max) return text
  const cut = text.slice(0, max)
  const lastStop = cut.lastIndexOf('. ')
  return lastStop > max / 2 ? cut.slice(0, lastStop + 1) : cut
}
