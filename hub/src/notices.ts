// Notice queue + push budget (spec §17). Push channel: hook responses, hard-capped at
// 4,000 characters, filled in priority order, whole-notice drops only, every drop logged.
// Undelivered notices stay pullable in full via hub_get_notices (the MCP overflow valve).

import type { HubState, Notice, NoticeKind } from './types.ts'
import type { Store } from './state.ts'
import { overflowPointer } from './messages.ts'

export const PUSH_BUDGET = 4000
/** Reserved tail so the overflow pointer line always fits (§17 rule 4). */
const POINTER_RESERVE = 120
/** 4+ pending for one session triggers slow-path compaction (§17 additional rules). */
export const COMPACTION_THRESHOLD = 4

// Lower number = higher priority. Order per §17 rule 2, with the kinds the spec's
// list omits slotted by their operational weight.
export const PRIORITY: Record<NoticeKind, number> = {
  overlap_denied: 0,
  semantic_conflict: 10,
  stale_context: 15,
  peer_disconnected: 20,
  contract_proposed: 25,
  contract_changed: 30,
  sequencing: 40,
  sync_event: 50,
  agent_error: 55,
  finding: 60,
  help_wanted: 70,
  peer_reconnected: 75,
  info: 80,
  progress: 90,
}

/**
 * State-warning kinds where §17 rule-3 newest-wins dedup applies on the bare
 * (kind, relatedSessionId, contractName) key: the facts in a newer notice
 * supersede an older one with the same key. Content-carrying kinds — 'info',
 * 'finding', 'help_wanted', fed by hub_send_note / hub_report_finding / board
 * notes — share a key WITHOUT sharing content, so for them the message text
 * joins the key: two distinct notes both queue; only a literal repeat collapses.
 */
const NEWEST_WINS = new Set<NoticeKind>([
  'overlap_denied',
  'semantic_conflict',
  'stale_context',
  'peer_disconnected',
  'peer_reconnected',
  'contract_proposed',
  'contract_changed',
  'sequencing',
  'sync_event',
  'agent_error',
  'progress',
])

/**
 * Queue a notice with §17 rule-3 dedup: an undelivered notice with the same
 * (kind, relatedSessionId, contractName) for the same recipient is replaced —
 * the same contract warning never ships twice; newest wins. For content-carrying
 * kinds (everything outside NEWEST_WINS) the key also includes the message text,
 * so distinct free-form messages are never destroyed by a later one.
 */
export function queueNotice(store: Store, notice: Notice, now: number): void {
  const contentKeyed = !NEWEST_WINS.has(notice.kind)
  const dup = store.state.notices.find(
    (n) =>
      !n.delivered &&
      n.toSessionId === notice.toSessionId &&
      n.kind === notice.kind &&
      n.relatedSessionId === notice.relatedSessionId &&
      n.contractName === notice.contractName &&
      (!contentKeyed || n.message === notice.message),
  )
  if (dup) {
    store.mutate('notice.replace', { removeIds: [dup.id], notice }, now)
  } else {
    store.mutate('notice.queue', { notice }, now)
  }
}

export function pendingFor(state: HubState, sessionId: string): Notice[] {
  return state.notices.filter((n) => !n.delivered && n.toSessionId === sessionId)
}

export function needsCompaction(state: HubState, sessionId: string): boolean {
  return pendingFor(state, sessionId).length > COMPACTION_THRESHOLD
}

/**
 * Drain this session's pending notices into one push-channel string within the
 * hard budget. Notices that don't fit are dropped whole from this push (they stay
 * queued for MCP pull and later pushes), the drop is logged, and the one-line
 * pointer is appended so a truncated push is always visible as truncated.
 */
export function drainForSession(
  store: Store,
  sessionId: string,
  now: number,
): { context?: string; deliveredIds: string[] } {
  const pending = pendingFor(store.state, sessionId).sort(
    (a, b) => (PRIORITY[a.kind] ?? 99) - (PRIORITY[b.kind] ?? 99) || a.at - b.at,
  )
  if (pending.length === 0) return { deliveredIds: [] }

  const lines: string[] = []
  const deliveredIds: string[] = []
  let spent = 0
  let skipped = 0
  for (const notice of pending) {
    const cost = notice.message.length + 1
    if (spent + cost > PUSH_BUDGET - POINTER_RESERVE) {
      skipped += 1
      continue
    }
    lines.push(notice.message)
    deliveredIds.push(notice.id)
    spent += cost
  }
  if (skipped > 0) {
    lines.push(overflowPointer(skipped))
    store.mutate(
      'activity.add',
      {
        entry: {
          at: now,
          text: `Push budget: ${skipped} notice(s) for session ${sessionId.slice(0, 8)} deferred to hub_get_notices.`,
          sessionId,
          severity: 'info',
        },
      },
      now,
    )
  }
  if (deliveredIds.length > 0) store.mutate('notice.delivered', { ids: deliveredIds }, now)
  return { context: lines.join('\n'), deliveredIds }
}
