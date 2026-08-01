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

import type { HubState, OperatorPrompt, ResumeJob, ResumeReport, ResumeState } from './types.ts'
import type { Store } from './state.ts'
import type { ResumerView } from './resumers.ts'
import { RESUMER_MISSED_POLLS, RESUMER_POLL_MS } from './resumers.ts'
import { toSession } from './routing.ts'
import {
  operatorPromptRecord,
  operatorPromptRelay,
  promptQueuedForResume,
  promptToEndedSessionRefused,
  resumeCancelAccepted,
  resumeCancelActivity,
  resumeCancelAlreadyPending,
  resumeCancelNoResumer,
  resumeCancelNotRunning,
  resumeCancelNothingInFlight,
  resumeCancelPending,
  resumeCancelRequestedToSession,
  resumeCancelUnanswered,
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
 * WAL-logged.
 *
 * ONLY the Stop hook delivers to a live session, and that is deliberate. Stop is the
 * one hook whose `decision: block` makes the operator's words the agent's next
 * instruction; every other hook can merely mention them as context, which the agent is
 * free to read and carry on past. Draining on any hook looked harmless and was not: a
 * turn fires many tool hooks and only one Stop, so the weak path won the race almost
 * every time and "type a prompt and the agent does it" quietly degraded into "type a
 * prompt and the agent might notice". Measured: a real steered session took the words
 * as context 2.3s after queueing and ignored them.
 *
 * The one context case left is a Stop that was already blocked once
 * (`stopHookActive`), where blocking again is not available and the platform's
 * consecutive-block cap is the reason.
 *
 * The cost is honest: an agent in a long turn does not see the prompt until that turn
 * ends. That is the same boundary §8 gives for cancelling — a turn in flight is not
 * interrupted.
 */
export function deliverPrompts(
  store: Store,
  args: { sessionId: string; hook: 'stop' | 'other'; stopHookActive?: boolean; at: number },
): PromptDelivery {
  if (args.hook !== 'stop') return { contextLines: [] }
  const pending = pendingPrompts(store.state, args.sessionId)
  if (pending.length === 0) return { contextLines: [] }
  const viaStopBlock = args.stopHookActive !== true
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
  // A session with a cancel in flight is skipped whole (§8). The daemon is being told to
  // stop that session's run; handing it a fresh job for the same session in the same
  // breath would race the kill against a start nobody asked for.
  const cancelling = new Set(
    state.prompts.filter((p) => p.resume?.state === 'cancelling').map((p) => p.sessionId),
  )
  const eligible = state.prompts.filter((p) => {
    if (p.delivered || cancelling.has(p.sessionId)) return false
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

  // Read before the mutation rewrites `resume`: a 'cancelled' report answers a cancel some
  // operator asked for, and the entry names them as well as the operator whose words ran.
  const cancelledBy = known.find((p) => p.resume?.cancelledBy !== undefined)?.resume?.cancelledBy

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
          ...(cancelledBy !== undefined ? { cancelledBy } : {}),
        }),
        sessionId: report.sessionId,
        severity: report.outcome === 'failed' ? 'warn' : 'info',
      },
    },
    at,
  )
  return true
}

// ---- Cancelling a running resume (docs/MULTIPLAYER.md §8) ----
//
// An operator who can wake a session has to be able to stop it, and `switchboard serve
// --stop` is typed on the machine the operator is least likely to be at. The shape here
// is deliberately the smallest one that works: the hub marks the prompt `cancelling` and
// the daemon COLLECTS the cancel on the poll it was already going to make. No new
// endpoint on the clone, no inbound connection to a laptop, no second channel to keep
// alive — and a hub that cannot reach a clone was never able to reach it anyway.

/** Resume states that are answers rather than intentions; a cancel has nothing to add. */
const TERMINAL_RESUME_STATES = new Set<ResumeState>(['finished', 'failed', 'cancelled'])

/**
 * How long a prompt may sit `cancelling` with its clone silent before the sweep resolves
 * it. One liveness window (§7's 3 missed polls) — the same window that decides a resumer
 * is gone — and it is measured from the mark, so a hub restart, which empties the
 * in-memory registry, gets a full window for the daemon to beat again before its cancel
 * is written off.
 */
export const RESUME_CANCEL_GRACE_MS = RESUMER_POLL_MS * RESUMER_MISSED_POLLS

export type ResumeCancelResult = { ok: true; detail: string } | { ok: false; error: string }

/** The prompts a cancel would act on: handed to a resumer, and still without an answer. */
function inFlightResumePrompts(state: HubState, sessionId: string): OperatorPrompt[] {
  return state.prompts.filter(
    (p) =>
      p.sessionId === sessionId &&
      p.deliveredVia === 'resume' &&
      !(p.resume !== undefined && TERMINAL_RESUME_STATES.has(p.resume.state)),
  )
}

/**
 * POST /v1/ops/resume/cancel, hub-side. Refuses factually unless the named session's own
 * clone has a beating daemon that says it is resuming THAT session — the registry's
 * `busySessionId`, which is the only account of what is running anywhere, and which the
 * daemon restates on every poll.
 *
 * A clone that has gone quiet is refused HERE, before anything is marked, which is what
 * keeps the common wedge from existing at all: the daemon that would have taken the
 * cancel is the same daemon whose silence the refusal reports.
 */
export function requestResumeCancel(
  store: Store,
  args: {
    sessionId: string
    operator: string
    at: number
    newId: () => string
    /** That clone's resident daemon as the registry last saw it (resumers.ts), or null. */
    resumer: (cloneId: string) => ResumerView | null
  },
): ResumeCancelResult {
  const { sessionId, operator, at, newId } = args
  const session = store.state.sessions[sessionId]
  if (!session) {
    return { ok: false, error: `No session ${sessionId} is registered with this hub.` }
  }

  const view = args.resumer(session.cloneId)
  if (!view || !view.resident) {
    return { ok: false, error: resumeCancelNoResumer({ session }) }
  }
  if (view.busySessionId !== sessionId) {
    return { ok: false, error: resumeCancelNotRunning({ session, running: view.busySessionId ?? null }) }
  }

  const inFlight = inFlightResumePrompts(store.state, sessionId)
  if (inFlight.length === 0) {
    return { ok: false, error: resumeCancelNothingInFlight({ session }) }
  }
  // Already marked: accepted, and nothing written. Re-marking would put a second entry in
  // the feed and reset the sweep's clock for a cancel that is already on its way.
  if (inFlight.every((p) => p.resume?.state === 'cancelling')) {
    return { ok: true, detail: resumeCancelAlreadyPending({ session }) }
  }

  const promptIds = inFlight.map((p) => p.id)
  store.mutate(
    'prompt.resumeOutcome',
    { promptIds, state: 'cancelling', detail: resumeCancelPending({ operator }), at, cancelledBy: operator },
    at,
  )
  // §4: everything a human does from the board is visible to the session it was done to
  // and lands in the room's feed, operator named — a cancel no less than a prompt.
  toSession(
    store,
    sessionId,
    { id: newId(), kind: 'info', severity: 'info', message: resumeCancelRequestedToSession({ operator, at }), at },
    at,
  )
  store.mutate(
    'activity.add',
    { entry: { at, text: resumeCancelActivity({ session, operator }), sessionId, severity: 'info' } },
    at,
  )
  return { ok: true, detail: resumeCancelAccepted({ session, prompts: promptIds.length }) }
}

/**
 * The cancel this clone's next poll carries, if any. Derived from prompt state rather
 * than held in a queue: the mark is WAL-logged, so a hub restart mid-cancel still answers
 * the next poll with it, and there is exactly one place that says whether a cancel is
 * outstanding.
 *
 * It keeps answering until the daemon's report clears the state, so a response lost on
 * the wire costs one poll rather than the cancel.
 */
export function pendingResumeCancel(state: HubState, cloneId: string): { sessionId: string } | null {
  for (const prompt of state.prompts) {
    if (prompt.resume?.state !== 'cancelling') continue
    if (state.sessions[prompt.sessionId]?.cloneId === cloneId) return { sessionId: prompt.sessionId }
  }
  return null
}

/**
 * The way out of `cancelling` when the clone never polls again — a daemon killed, a
 * laptop closed, a machine off. Without this the prompt sits in an intention forever and
 * the panel shows a cancel that is neither in flight nor finished.
 *
 * What it records is what the hub actually knows: the run did not complete AS FAR AS THIS
 * HUB OBSERVED, with a detail saying the cancel was never collected and the run's fate is
 * unobserved. It deliberately does NOT record `cancelled` — that would assert something
 * about a process on a machine that stopped talking — and it goes through the same
 * `recordResumeOutcome` a real report does, so the feed entry and the prompt record are
 * built in one place.
 *
 * Returns the sessions it resolved.
 */
export function sweepResumeCancels(
  store: Store,
  args: {
    at: number
    /** resumers.ts `resident`: has this clone beaten inside the liveness window. */
    resident: (cloneId: string) => boolean
    /** Overridable for tests; defaults to one liveness window. */
    graceMs?: number
  },
): string[] {
  const { at, resident } = args
  const grace = args.graceMs ?? RESUME_CANCEL_GRACE_MS
  const stale = new Map<string, OperatorPrompt[]>()
  for (const prompt of store.state.prompts) {
    const resume = prompt.resume
    if (resume?.state !== 'cancelling' || at - resume.at < grace) continue
    const session = store.state.sessions[prompt.sessionId]
    if (session && resident(session.cloneId)) continue
    const bucket = stale.get(prompt.sessionId)
    if (bucket) bucket.push(prompt)
    else stale.set(prompt.sessionId, [prompt])
  }

  for (const [sessionId, prompts] of stale) {
    const session = store.state.sessions[sessionId] ?? null
    recordResumeOutcome(store, {
      report: {
        promptIds: prompts.map((p) => p.id),
        sessionId,
        outcome: 'failed',
        detail: resumeCancelUnanswered({
          session,
          machine: session?.machine ?? 'that machine',
          operator: prompts[0]?.resume?.cancelledBy ?? null,
        }),
        at,
      },
      at,
    })
  }
  return [...stale.keys()]
}
