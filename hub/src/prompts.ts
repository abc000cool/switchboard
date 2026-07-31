// Operator prompt queue + delivery decision (docs/MULTIPLAYER.md §3). A prompt typed
// on the board becomes the agent's next instruction, using what the platform actually
// offers, decided HUB-side and returned to the CLI:
//
//  1. Turn boundary (primary): the Stop hook response carries `stopBlockReason` — the
//     CLI answers {"decision":"block","reason":<it>} and the session continues with
//     the operator's words. Respected: when the request says stop_hook_active, this
//     path is closed, so the hub can never walk toward the consecutive-block cap.
//  2. Mid-turn (fallback): the prompt rides the next hook response's `context` field.
//
// Both paths deliver the SAME attributed relay ("Operator <name> sent: …" —
// messages.ts): §16 forbids the hub itself from issuing imperatives, and the
// attribution is what makes relaying a human's instruction honest. Delivery is marked
// exactly once, through a Store mutation, so it is WAL-logged and survives a restart.
//
// Nothing here is silent: queueing states itself to the affected session as a notice
// and to the room as an activity entry, both naming the operator (§4).

import type { HubState, OperatorPrompt } from './types.ts'
import type { Store } from './state.ts'
import { toSession } from './routing.ts'
import { operatorPromptRecord, operatorPromptRelay } from './messages.ts'

/** Ceiling on one prompt's text; the queue cap is state.ts's PROMPT_CAP. */
export const PROMPT_TEXT_MAX = 2000

export type QueuePromptResult = { ok: true; prompt: OperatorPrompt } | { ok: false; error: string }

export function queuePrompt(
  store: Store,
  args: { sessionId: string; text: string; operator: string; at: number; newId: () => string },
): QueuePromptResult {
  const { sessionId, operator, at, newId } = args
  const session = store.state.sessions[sessionId]
  if (!session) {
    return { ok: false, error: `No session ${sessionId} is registered with this hub.` }
  }
  if (session.status === 'gone') {
    // Not faked (docs/MULTIPLAYER.md §3): an ended session fires no more hooks, so a
    // queued prompt would sit undeliverable while looking pending.
    return {
      ok: false,
      error: `${session.humanName}'s session on ${session.machine} has ended; it fires no more hooks, so a prompt for it has no delivery path. Resuming the session is the way to reach it.`,
    }
  }
  const text = args.text.trim()
  if (text.length === 0) {
    return { ok: false, error: 'A prompt carries non-empty text.' }
  }
  if (text.length > PROMPT_TEXT_MAX) {
    return { ok: false, error: `A prompt is at most ${PROMPT_TEXT_MAX} characters; this one is ${text.length}.` }
  }

  const prompt: OperatorPrompt = { id: newId(), sessionId, at, operator, text, delivered: false }
  store.mutate('prompt.queue', { prompt }, at)

  // The session hears that a human steered it (the text itself arrives via the relay),
  // and the room's activity feed records the action attributed to the operator.
  toSession(
    store,
    sessionId,
    {
      id: newId(),
      kind: 'info',
      severity: 'info',
      message: operatorPromptRecord({ operator, at }),
      at,
    },
    at,
  )
  store.mutate(
    'activity.add',
    {
      entry: {
        at,
        text: `Operator ${operator} sent a prompt to ${session.humanName}'s session: "${text.length > 120 ? `${text.slice(0, 120)}…` : text}"`,
        sessionId,
        severity: 'info',
      },
    },
    at,
  )
  return { ok: true, prompt }
}

export function pendingPrompts(state: HubState, sessionId: string): OperatorPrompt[] {
  return state.prompts.filter((p) => !p.delivered && p.sessionId === sessionId)
}

export type PromptDelivery = {
  /** Set only for a Stop with stop_hook_active false: the attributed relay, joined. */
  stopBlockReason?: string
  /** Every other case: attributed relay lines to ride the response's context field. */
  contextLines: string[]
}

/**
 * Take every pending prompt for this session and mark it delivered — exactly once,
 * WAL-logged. `hook: 'stop'` with `stopHookActive` unset/false routes via
 * stopBlockReason; everything else rides context.
 */
export function deliverPrompts(
  store: Store,
  args: { sessionId: string; hook: 'stop' | 'other'; stopHookActive?: boolean; at: number },
): PromptDelivery {
  const pending = pendingPrompts(store.state, args.sessionId)
  if (pending.length === 0) return { contextLines: [] }
  const viaStopBlock = args.hook === 'stop' && args.stopHookActive !== true
  const lines = pending.map((p) => operatorPromptRelay({ operator: p.operator, text: p.text }))
  store.mutate(
    'prompt.delivered',
    { ids: pending.map((p) => p.id), deliveredAt: args.at, via: viaStopBlock ? 'stop_block' : 'context' },
    args.at,
  )
  return viaStopBlock ? { stopBlockReason: lines.join('\n'), contextLines: [] } : { contextLines: lines }
}
