// Operator prompt queue + delivery decision (docs/MULTIPLAYER.md §3). A prompt typed
// on the board becomes the agent's next instruction, using what the platform actually
// offers, decided HUB-side and returned to the CLI:
//
//  1. The end of a turn: the Stop hook response carries `stopBlockReason` — the CLI
//     answers {"decision":"block","reason":<it>} and the session continues with the
//     operator's words. When the request says stop_hook_active that path is closed, so
//     the hub can never walk toward the consecutive-block cap, and the prompt rides that
//     Stop response's `context` field instead.
//  2. An ended session: its clone's resident resumer collects the prompt and starts the
//     session again with it (takeResumeJob).
//
// Never mid-turn: a prompt for a busy agent waits for its Stop (deliverPrompts says why).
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
import { cleanText } from './sanitize.ts'
import { hasPromptChannel } from './sessions.ts'
import {
  noPromptChannelRefusal,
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

/**
 * Ceiling on how many prompts one session may hold UNDELIVERED. PROMPT_CAP bounds the
 * whole queue; this bounds one session's share of it, which is the number that decides
 * how much text a single hand-off has to carry (takeResumeJob) and how much of one
 * operator's backlog a single Stop hook relays.
 *
 * 20 is above any observed use — an operator types prompts one at a time and each is
 * answered — and far below the 120 an audit queued for one session before a hand-off was
 * built from them. It is a ceiling on the PENDING count, not on how many a session may
 * ever receive: every delivery clears room.
 */
export const PENDING_PROMPTS_PER_SESSION_MAX = 20

/**
 * Ceiling in BYTES on the joined text of ONE hand-off (takeResumeJob). The text becomes a
 * single `-p` argv element in the clone (`claude --resume <id> -p "<text>"`), and Linux
 * caps one argument at MAX_ARG_STRLEN = 128 KiB: past that the spawn fails at execve with
 * E2BIG, after the prompts were already marked delivered, so the operator's words would be
 * consumed and never spoken. 32 KiB leaves the platform's own limit a wide margin and is
 * still ~16 maximum-length prompts in one wake-up. The remainder stays pending and rides
 * the next poll, so nothing is consumed that is not delivered.
 */
export const RESUME_TEXT_MAX = 32 * 1024

/** Ceiling on a daemon's own `detail` about a run; the CLI caps at the same number. */
export const RESUME_DETAIL_MAX = 400

/**
 * Resume states that are answers rather than intentions. A cancel has nothing to add to
 * one (§8), and neither has a later report: an outcome is the end of a run, and a report
 * that arrives after it — a retry the daemon re-sent, or a forgery — must not walk the
 * record backwards.
 */
const TERMINAL_RESUME_STATES = new Set<ResumeState>(['finished', 'failed', 'cancelled'])

function isTerminal(prompt: OperatorPrompt): boolean {
  return prompt.resume !== undefined && TERMINAL_RESUME_STATES.has(prompt.resume.state)
}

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
    /** The task a conductor dispatch is about; its feed line names it. */
    taskId?: string
  },
): QueuePromptResult {
  const { sessionId, operator, at, newId } = args
  const session = store.state.sessions[sessionId]
  if (!session) {
    return { ok: false, error: `No session ${sessionId} is registered with this hub.` }
  }
  // A session without a prompt channel (a watcher, or a harness whose Stop responses
  // its adapter cannot render into the agent) never receives what Stop delivers — a
  // prompt queued here would sit pending forever, looking like steering that never
  // lands (and blocking the conductor's re-dispatch of that task). Refused with the
  // reason, like 'gone'. The capability is declared at registration (sessions.ts).
  if (!hasPromptChannel(session)) {
    return {
      ok: false,
      error: noPromptChannelRefusal(session),
    }
  }
  // An ended session fires no more hooks, so the turn-boundary path does not exist for
  // it. The other one does (docs/MULTIPLAYER.md §7): its clone's resident `switchboard serve` resumes it. Without one, the prompt would sit
  // undeliverable while looking pending, so it is refused with the reason.
  const viaResumer = session.status === 'gone' && args.resumable?.(session.cloneId) === true
  if (session.status === 'gone' && !viaResumer) {
    return { ok: false, error: promptToEndedSessionRefused({ session }) }
  }
  // The operator is a named human with a token, not an anonymous caller — but this text
  // is relayed into an agent's context and joined into a `-p` argv element on someone's
  // laptop, so it is cleaned like every other string that travels (sanitize.ts). A NUL in
  // an argv element is not a rendering question.
  const text = cleanText(args.text).trim()
  if (text.length === 0) {
    return { ok: false, error: 'A prompt carries non-empty text.' }
  }
  if (text.length > PROMPT_TEXT_MAX) {
    return { ok: false, error: `A prompt is at most ${PROMPT_TEXT_MAX} characters; this one is ${text.length}.` }
  }
  // One prompt was capped and the pile was not, so a session could accumulate an
  // unbounded backlog that every delivery path then had to carry at once.
  const pending = pendingPrompts(store.state, sessionId).length
  if (pending >= PENDING_PROMPTS_PER_SESSION_MAX) {
    return {
      ok: false,
      error: `That session already holds ${pending} undelivered prompts, which is the ceiling of ${PENDING_PROMPTS_PER_SESSION_MAX}; each delivery clears room for another.`,
    }
  }

  const prompt: OperatorPrompt = { id: newId(), sessionId, at, operator, text, delivered: false }
  store.mutate('prompt.queue', { prompt }, at)

  // The session hears that a human steered it (the text itself arrives via the relay),
  // and the room's activity feed records the action attributed to the operator. The feed
  // is the view tier's, so it says that a prompt was sent and never what it said.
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
        text: `${operator === 'conductor' ? `The conductor dispatched ${args.taskId ?? 'a task'} to` : `Operator ${operator} sent a prompt to`} ${session.humanName}'s session.${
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
  /** A Stop that was already continued once: the same lines, for the response's context field. */
  contextLines: string[]
}

/**
 * Take every pending prompt for this session and mark it delivered — exactly once,
 * WAL-logged. Called by the Stop hook and by nothing else.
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
  args: { sessionId: string; stopHookActive?: boolean; at: number },
): PromptDelivery {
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

// ---- The other path: hand-off to a clone's resident resumer (docs/MULTIPLAYER.md §7) ----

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
 *
 * That is also why the joined text is capped at RESUME_TEXT_MAX and the remainder is left
 * pending: the text becomes one argv element on the clone, an over-long one fails the
 * spawn outright, and prompts marked delivered for a run that never started are words an
 * operator typed and nobody will ever hear. Delivery and consumption stay the same act.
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

  // Fill up to RESUME_TEXT_MAX bytes, oldest first, and stop at the prompt that would
  // cross it. The first prompt always goes, whatever its size: refusing it would leave a
  // job that can never be handed out at all, and PROMPT_TEXT_MAX already bounds one.
  const lines: string[] = []
  const promptIds: string[] = []
  let bytes = 0
  for (const p of forSession) {
    const line = operatorPromptRelay({ operator: p.operator, text: p.text })
    const cost = Buffer.byteLength(line, 'utf8') + (lines.length > 0 ? 1 : 0) // +1: the join newline
    if (lines.length > 0 && bytes + cost > RESUME_TEXT_MAX) break
    lines.push(line)
    promptIds.push(p.id)
    bytes += cost
  }
  const text = lines.join('\n')
  const pending = forSession.length - promptIds.length

  store.mutate('prompt.delivered', { ids: promptIds, deliveredAt: at, via: 'resume' }, at)
  if (session) {
    store.mutate(
      'activity.add',
      {
        entry: {
          at,
          text: resumeHandedOff({ session, operator: oldest.operator, prompts: promptIds.length, pending }),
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
 * Whether a prompt is one this clone may report on: it names a session THIS clone
 * registered, and it was actually handed to a resumer. Both halves matter — the first is
 * the ownership check every other credentialed surface makes (http/clone-gate.ts), and
 * the second is what stops a clone reporting an outcome for one of its OWN sessions'
 * prompts that no resume ever ran with.
 */
function reportableBy(state: HubState, prompt: OperatorPrompt, cloneId: string): boolean {
  if (prompt.deliveredVia !== 'resume') return false
  const session = state.sessions[prompt.sessionId]
  return session !== undefined && session.cloneId === cloneId
}

/**
 * What the daemon reported about a job it was handed (§7 "Nothing sits pending"): every
 * path out of a resume reports, including the ones that never spawn anything, and each
 * report lands on the prompts it names plus one activity entry attributing the run to
 * the operator whose words ran (§4 — everything a human does from the board stays
 * visible). A report naming prompts this hub does not know records nothing: there is no
 * prompt to annotate and no operator to attribute it to.
 *
 * NOTHING in the report body is identity. `report.promptIds` and `report.sessionId` are
 * claims off the wire, and locating prompts by them alone let any enrolled clone write
 * the resume state of any prompt on the hub — the fourth vulnerability of one class in
 * this codebase, and the worst: a forged `cancelled` took a prompt out of `cancelling`,
 * so `pendingResumeCancel` stopped offering the operator's cancel, the owning daemon
 * never collected it, and the run kept going on a laptop the board said had stopped.
 * `sweepResumeCancels` did not fire either, because the state it sweeps was gone.
 *
 * So: `cloneId` is the id the clone gate resolved from the request's token, and a report
 * from a clone touches only prompts `reportableBy` that clone. The activity entry is
 * built from the PROMPT's own session — `report.sessionId` is read by nothing, since a
 * report that could name any session could attach its entry to any session. And a
 * terminal state is never overwritten: an outcome is an answer, and a later report
 * (a daemon's re-send, or a forgery) does not undo one.
 *
 * `cloneId` is absent for the hub's own sweep (sweepResumeCancels), which authors its
 * report rather than receiving it; there is no clone to check it against.
 */
export function recordResumeOutcome(
  store: Store,
  args: { report: ResumeReport; at: number; cloneId?: string },
): boolean {
  const { report, at, cloneId } = args
  // The daemon's own words about the run. The CLI caps and cleans first; this is the
  // boundary that holds, because the detail lands on the prompt record and rides an
  // operator's board snapshot. It can be the last thing the agent printed, so it stays off
  // the feed, which a view link reads; what the hub itself has to say (no `cloneId`) goes on.
  const detail =
    typeof report.detail === 'string' ? cleanText(report.detail.slice(0, RESUME_DETAIL_MAX)) : undefined
  const named = store.state.prompts.filter((p) => report.promptIds.includes(p.id))
  const eligible = named.filter(
    (p) => !isTerminal(p) && (cloneId === undefined || reportableBy(store.state, p, cloneId)),
  )
  // One report answers one job, and a job is one session's prompts (takeResumeJob), so
  // the session is the first accepted prompt's — not the body's, and not a mixture.
  const first = eligible[0]
  if (!first) return false
  const known = eligible.filter((p) => p.sessionId === first.sessionId)
  const sessionId = first.sessionId

  // Read before the mutation rewrites `resume`: a 'cancelled' report answers a cancel some
  // operator asked for, and the entry names them as well as the operator whose words ran.
  const cancelledBy = known.find((p) => p.resume?.cancelledBy !== undefined)?.resume?.cancelledBy

  store.mutate(
    'prompt.resumeOutcome',
    {
      promptIds: known.map((p) => p.id),
      state: report.outcome,
      ...(detail !== undefined && detail.length > 0 ? { detail } : {}),
      at,
    },
    at,
  )
  const session = store.state.sessions[sessionId] ?? null
  store.mutate(
    'activity.add',
    {
      entry: {
        at,
        text: resumeOutcomeLine({
          session,
          sessionId,
          operator: first.operator,
          outcome: report.outcome,
          ...(detail !== undefined && cloneId === undefined ? { detail } : {}),
          ...(report.exitCode !== undefined ? { exitCode: report.exitCode } : {}),
          ...(typeof report.resumedSessionId === 'string'
            ? { resumedSessionId: cleanText(report.resumedSessionId).slice(0, 100) }
            : {}),
          ...(cancelledBy !== undefined ? { cancelledBy } : {}),
        }),
        sessionId,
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
    (p) => p.sessionId === sessionId && p.deliveredVia === 'resume' && !isTerminal(p),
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
  // Same capability gate as queuePrompt: no prompt channel, no steering surface —
  // and resume-cancel is steering.
  if (!hasPromptChannel(session)) {
    return {
      ok: false,
      error: noPromptChannelRefusal(session),
    }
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
