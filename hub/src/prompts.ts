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

import type { HubState, OperatorPrompt, ResumeJob, ResumeReport } from './types.ts'
import type { Store } from './state.ts'
import { toSession } from './routing.ts'
import {
  operatorPromptRecord,
  operatorPromptRelay,
  promptQueuedForResume,
  promptToEndedSessionRefused,
  resumeHandedOff,
  resumeOutcomeLine,
} from './messages.ts'

/** Ceiling on one prompt's text; the queue cap is state.ts's PROMPT_CAP. */
export const PROMPT_TEXT_MAX = 2000

export type QueuePromptResult = { ok: true; prompt: OperatorPrompt } | { ok: false; error: string }

export function queuePrompt(
  store: Store,
  args: {
    sessionId: string
    text: string
    operator: string
    at: number
    newId: () => string
    /**
     * Whether that clone has a resident resumer right now (resumers.ts). Absent — every
     * caller that wires no resumer surface — leaves the ended-session branch refusing
     * exactly as it did before §7.
     */
    resumable?: (cloneId: string) => boolean
  },
): QueuePromptResult {
  const { sessionId, operator, at, newId } = args
  const session = store.state.sessions[sessionId]
  if (!session) {
    return { ok: false, error: `No session ${sessionId} is registered with this hub.` }
  }
  // An ended session fires no more hooks, so neither the turn-boundary nor the mid-turn
  // path exists for it. The third path does (docs/MULTIPLAYER.md §7): its clone's
  // resident `switchboard serve` resumes it. Without one, the prompt would sit
  // undeliverable while looking pending, so it is refused with the reason.
  const viaResumer = session.status === 'gone' && args.resumable?.(session.cloneId) === true
  if (session.status === 'gone' && !viaResumer) {
    return { ok: false, error: promptToEndedSessionRefused({ session }) }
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
      message: viaResumer ? promptQueuedForResume({ operator, at }) : operatorPromptRecord({ operator, at }),
      at,
    },
    at,
  )
  store.mutate(
    'activity.add',
    {
      entry: {
        at,
        text: `Operator ${operator} sent a prompt to ${session.humanName}'s session: "${text.length > 120 ? `${text.slice(0, 120)}…` : text}"${
          viaResumer ? ` That session has ended; the resident switchboard serve daemon on ${session.machine} resumes it with the prompt.` : ''
        }`,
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

// ---- The third path: hand-off to a clone's resident resumer (docs/MULTIPLAYER.md §7) ----

/**
 * The work one poll of `/v1/hooks/resumer` is answered with: every prompt still pending
 * for ONE of that clone's ended sessions, oldest first, joined by the same
 * `operatorPromptRelay` deliverPrompts uses — so the words that reach a resumed run and
 * the words that reach a live one are produced in one place and attributed identically.
 *
 * One session per response on purpose: the daemon runs one resume at a time and queues
 * the rest (8 deep), and a hub that shipped six jobs into a queue of eight would be
 * choosing which of them gets refused.
 *
 * `cloneId` is the id the clone gate resolved from the request's token, never the body's
 * claim — the whole point of the check.
 *
 * The prompts are marked delivered HERE, at hand-off. That is what stops the resumed
 * run's own SessionStart from delivering the same words a second time as context: the
 * resumed process is an ordinary Claude Code run and fires the ordinary hooks.
 */
export function takeResumeJob(
  store: Store,
  args: { cloneId: string; at: number },
): ResumeJob | null {
  const { cloneId, at } = args
  const state = store.state
  const eligible = state.prompts.filter((p) => {
    if (p.delivered) return false
    const session = state.sessions[p.sessionId]
    return session !== undefined && session.cloneId === cloneId && session.status === 'gone'
  })
  const oldest = eligible[0]
  if (!oldest) return null

  const session = state.sessions[oldest.sessionId]
  const forSession = eligible.filter((p) => p.sessionId === oldest.sessionId)
  const text = forSession.map((p) => operatorPromptRelay({ operator: p.operator, text: p.text })).join('\n')
  const promptIds = forSession.map((p) => p.id)

  store.mutate('prompt.delivered', { ids: promptIds, deliveredAt: at, via: 'resume' }, at)
  if (session) {
    store.mutate(
      'activity.add',
      {
        entry: {
          at,
          text: resumeHandedOff({ session, operator: oldest.operator, prompts: promptIds.length }),
          sessionId: session.id,
          severity: 'info',
        },
      },
      at,
    )
  }
  return { promptIds, sessionId: oldest.sessionId, text, operator: oldest.operator, at }
}

/**
 * What the daemon reported about a job it was handed (§7 "Nothing sits pending"): every
 * path out of a resume reports, including the ones that never spawn anything, and each
 * report lands on the prompts it names plus one activity entry attributing the run to
 * the operator whose words ran (§4 — everything a human does from the board stays
 * visible). A report naming prompts this hub does not know records nothing: there is no
 * prompt to annotate and no operator to attribute it to.
 */
export function recordResumeOutcome(store: Store, args: { report: ResumeReport; at: number }): boolean {
  const { report, at } = args
  const known = store.state.prompts.filter((p) => report.promptIds.includes(p.id))
  const first = known[0]
  if (!first) return false

  store.mutate(
    'prompt.resumeOutcome',
    {
      promptIds: known.map((p) => p.id),
      state: report.outcome,
      ...(report.detail !== undefined && report.detail.length > 0 ? { detail: report.detail } : {}),
      at,
    },
    at,
  )
  const session = store.state.sessions[report.sessionId] ?? null
  store.mutate(
    'activity.add',
    {
      entry: {
        at,
        text: resumeOutcomeLine({
          session,
          sessionId: report.sessionId,
          operator: first.operator,
          outcome: report.outcome,
          ...(report.detail !== undefined ? { detail: report.detail } : {}),
          ...(report.exitCode !== undefined ? { exitCode: report.exitCode } : {}),
          ...(report.resumedSessionId !== undefined ? { resumedSessionId: report.resumedSessionId } : {}),
        }),
        sessionId: report.sessionId,
        severity: report.outcome === 'failed' ? 'warn' : 'info',
      },
    },
    at,
  )
  return true
}
