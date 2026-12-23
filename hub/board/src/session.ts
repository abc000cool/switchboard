// The session panel's data model (docs/MULTIPLAYER.md §§1–3), kept pure — no React, no
// DOM, no ambient clock — so board.test.ts pins the transcript window, the prompt view
// and the tier resolution the way it pins graph.ts.
//
// The wire is the hub's, not a guess: turns match hub/src/transcripts.ts (ring fetch on
// panel open, then `event: turn` SSE frames with `?after=<seq>` replay), and operator
// prompts arrive inside the ordinary board snapshot (`HubState.prompts`), so a pending
// prompt flips to delivered by the same frame that moves everything else.

import type { OperatorPrompt } from '../../src/types.ts'

/**
 * One tool use inside a projected turn. `excerpt` exists only when the repo asked for it
 * (`"transcriptDetail": "verbose"` in .switchboard/config.json — MULTIPLAYER §2 addendum):
 * a capped, middle-elided slice of what the tool actually printed. In the default
 * `summary` detail the field is simply absent, and `thinking` blocks are dropped in both.
 */
export type ToolUse = {
  name: string
  target?: string
  excerpt?: string
}

/** One projected conversation turn (MULTIPLAYER §2 wire shape, hub ⇄ board). */
export type TranscriptTurn = {
  /** Monotonic per session. */
  seq: number
  at: number
  role: 'user' | 'assistant'
  /** Capped hub-side; may end with '…'. */
  text: string
  tools: ToolUse[]
  truncated?: boolean
}

/**
 * The board's own ceiling on a tool_result excerpt. The CLI caps first and the hub caps
 * after it, but the panel is the last boundary and holds it independently: a caller that
 * can reach `/v1/hooks/transcript` must not be able to push a megabyte of command output
 * into an operator's browser.
 */
export const TOOL_EXCERPT_CAP = 400

const ELISION = ' … '

/**
 * Cap an excerpt by eliding its MIDDLE — the head says what ran and the tail says how it
 * ended, and both are what an operator is reading for. Truncating the tail instead would
 * throw away the exit status of a long build every time.
 */
export function elideMiddle(text: string, cap: number = TOOL_EXCERPT_CAP): string {
  if (text.length <= cap) return text
  const room = Math.max(0, cap - ELISION.length)
  const head = Math.ceil(room / 2)
  return text.slice(0, head) + ELISION + (room - head > 0 ? text.slice(text.length - (room - head)) : '')
}

/**
 * An excerpt is raw program output, so it arrives with whatever bytes the command emitted.
 * React escapes the markup for us; this strips the control characters a terminal would
 * have consumed (ANSI colour runs, carriage returns, NULs) so the disclosure shows text
 * rather than mojibake, then holds the cap.
 */
export function excerptText(raw: string): string {
  const cleaned = raw
    // ANSI/VT escape runs first: they are markup a terminal would have eaten.
    .replace(/\u001b\[[0-9;?]*[ -\/]*[@-~]/g, '')
    .replace(/\u001b[@-Z\\-_]/g, '')
    .replace(/\r\n?/g, '\n')
    // Everything else in C0/C1 except tab and newline; a NUL or a bell is not text.
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '')
  return elideMiddle(cleaned)
}

/**
 * What the credential in the URL resolved to. `invalid` is its own state rather than
 * folding into `view`, because "this link carries no operator token" and "this link
 * carries a token the hub rejected" are different facts and the top bar states which.
 */
export type OperatorTier =
  { kind: 'view' } | { kind: 'checking' } | { kind: 'control'; operator: string } | { kind: 'invalid' }

/** The board holds the same bounded window the hub keeps per session (transcripts.ts). */
export const TRANSCRIPT_RING = 200

/**
 * Both credentials ride the URL hash — `#k=<board key>&op=<operator token>` — so neither
 * appears in the request line that fetches the bundle. Parsed here so the split is
 * testable; the op token then lives only in this parse result, never in storage.
 */
export function parseHashParams(hash: string): { k: string; op: string | null } {
  const params = new URLSearchParams(hash.replace(/^#/, ''))
  const op = params.get('op')
  return { k: params.get('k') ?? '', op: op !== null && op !== '' ? op : null }
}

/**
 * Merge freshly arrived turns into the held window: dedupe by seq (first write wins —
 * a replayed turn is the same turn), order by seq, keep the newest TRANSCRIPT_RING.
 */
export function mergeTurns(existing: TranscriptTurn[], incoming: TranscriptTurn[]): TranscriptTurn[] {
  const bySeq = new Map<number, TranscriptTurn>()
  for (const t of existing) bySeq.set(t.seq, t)
  for (const t of incoming) if (!bySeq.has(t.seq)) bySeq.set(t.seq, t)
  const merged = [...bySeq.values()].sort((a, b) => a.seq - b.seq)
  return merged.length > TRANSCRIPT_RING ? merged.slice(merged.length - TRANSCRIPT_RING) : merged
}

/** This session's slice of the hub's prompt queue, oldest first — the panel's order. */
export function promptsFor(prompts: readonly OperatorPrompt[], sessionId: string): OperatorPrompt[] {
  return prompts.filter((p) => p.sessionId === sessionId).sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
}

/** What the panel states beside a prompt row: queue position or the delivery that happened. */
export function promptStatusText(p: OperatorPrompt): string {
  if (!p.delivered) return 'pending: delivered when the agent finishes its turn'
  if (p.deliveredVia === 'stop_block') return 'delivered at a turn boundary'
  if (p.deliveredVia !== 'resume') return 'delivered as context'
  // Delivered via the resident resumer (§7). It is marked delivered at HAND-OFF, so
  // "delivered" here says the daemon has the words — not that the run has happened.
  const resume = p.resume
  if (resume === undefined) return 'handed to switchboard serve — no report yet'
  switch (resume.state) {
    case 'started':
      return 'running under claude --resume'
    case 'finished':
      return 'the resumed run finished'
    case 'failed':
      return 'the resumed run failed'
    case 'cancelling':
      return 'cancelling — the daemon has not reported the kill yet'
    case 'cancelled':
      return 'the resumed run was cancelled'
    default:
      // Unreachable by the type, kept for the wire: `resume.state` arrives as JSON from a
      // hub that may be newer than this bundle, and a blank status is worse than a plain one.
      return `the daemon reported ${String(resume.state)}`
  }
}

/**
 * The mark beside a prompt row. State is never carried by color alone on this board
 * (board.css), so each phase gets its own shape: queued, handed over/running, done,
 * and stopped-or-failed.
 */
export function promptMark(p: OperatorPrompt): string {
  if (!p.delivered) return '◌'
  if (p.deliveredVia !== 'resume') return '✓'
  const state = p.resume?.state
  if (state === undefined || state === 'started' || state === 'cancelling') return '⟳'
  return state === 'finished' ? '✓' : '✕'
}

/**
 * The daemon's own account of a resumed run. Cleaned and re-capped like any other string
 * that came off another machine — the panel is the last boundary before a browser.
 */
export function promptDetailText(p: OperatorPrompt): string | null {
  const detail = p.resume?.detail
  if (typeof detail !== 'string') return null
  const cleaned = excerptText(detail)
  return cleaned === '' ? null : cleaned
}

/**
 * Whether the drawer offers to stop a resume, and whether one is already being stopped
 * (MULTIPLAYER §8). `started` distinguishes a run the daemon has reported from one it has
 * only been handed: §7 keeps those apart, and so does the panel.
 *
 * A prompt handed over and never reported on stays cancellable rather than aging out —
 * a daemon that died mid-resume leaves exactly that, and nothing board-side can tell it
 * from a slow run. The hub refuses factually when that clone is not running the session,
 * which is the honest answer to the ambiguity rather than a guess dressed as one.
 */
export type ResumeControlState =
  | { kind: 'none' }
  | { kind: 'cancellable'; prompt: OperatorPrompt; started: boolean }
  | { kind: 'cancelling'; prompt: OperatorPrompt }

export function resumeControlState(prompts: readonly OperatorPrompt[]): ResumeControlState {
  // Newest first: one clone runs one resume at a time (§7), so the newest prompt still in
  // flight is the one a cancel would reach.
  const newestFirst = [...prompts].sort((a, b) => b.at - a.at || b.id.localeCompare(a.id))
  for (const p of newestFirst) {
    if (!p.delivered || p.deliveredVia !== 'resume') continue
    const state = p.resume?.state
    if (state === 'cancelling') return { kind: 'cancelling', prompt: p }
    if (state === undefined || state === 'started') {
      return { kind: 'cancellable', prompt: p, started: state === 'started' }
    }
  }
  return { kind: 'none' }
}

// ---- a prompt this browser has sent and the snapshot has not carried back yet ----
//
// The board stream is throttled hub-side (http/board.ts, 250ms trailing), so between the
// click that sends a prompt and the frame that proves the queue took it there is a gap an
// operator can see. Across that gap the panel holds the operator's own line rather than
// clearing the composer into silence.
//
// Nothing here is ever shown as delivered. `sending` is a request in flight, `queued` is
// the hub's own 200 for it and nothing more, and `failed` is a send that did not land —
// which stays on screen carrying the words and the hub's reason, because a prompt that
// vanished is indistinguishable from one that was accepted.

export type PendingPhase = 'sending' | 'queued' | 'failed'

export type PendingPrompt = {
  /** This browser's key for the row; the hub's own id lands in `promptId` if it answers with one. */
  key: string
  sessionId: string
  operator: string
  text: string
  /** Hub-clock estimate at send, so it compares with the `at` the queue comes back with. */
  at: number
  phase: PendingPhase
  promptId?: string
  error?: string
}

/**
 * How long a queued row waits for its frame before the row says so. Four throttle windows:
 * short enough that a stream which has stopped is named quickly, long enough that an
 * ordinary 250ms coalesce never gets accused.
 */
export const PENDING_SETTLE_MS = 4_000

/** Slack between this board's hub-clock estimate and the `at` the hub stamped. */
const MATCH_SLOP_MS = 5_000

/**
 * Drop the locally-held rows the snapshot has caught up with: the hub's queue carries the
 * id it answered with, or — on a hub that answered without one — a prompt with the same
 * words for the same session, stamped no earlier than the send. A failed row is never
 * reconciled away: nothing in the queue corresponds to it, and it is the only record the
 * operator has of what they typed.
 *
 * Returns the array it was given when nothing dropped, so a reconcile that changes
 * nothing cannot re-render the panel.
 */
export function reconcilePending(pending: PendingPrompt[], prompts: readonly OperatorPrompt[]): PendingPrompt[] {
  const kept = pending.filter((p) => {
    // A `failed` row is not exempt. It means the RESPONSE was lost, which is not the same
    // as the send being lost: the hub can commit the queue mutation and then have the
    // connection break before answering. If its queue carries these words for this session
    // the prompt did land, and keeping the row would show one prompt as both delivered and
    // not sent — with a retry button that would put the same instruction into the agent a
    // second time. A failure with nothing matching it in the queue still stays.
    if (p.promptId !== undefined) return !prompts.some((q) => q.id === p.promptId)
    return !prompts.some((q) => q.sessionId === p.sessionId && q.text === p.text && q.at >= p.at - MATCH_SLOP_MS)
  })
  return kept.length === pending.length ? pending : kept
}

/** The mark beside a locally-held row, in the same vocabulary the queue's rows use. */
export function pendingMark(p: PendingPrompt): string {
  return p.phase === 'failed' ? '✕' : '◌'
}

/**
 * What the row states. `queued` says what an `ok` from the hub actually means — the hub
 * holds the words — and, once the wait outlasts several throttle windows, says that the
 * frame proving it has not arrived rather than continuing to imply one is due.
 */
export function pendingStatusText(p: PendingPrompt, waitedMs: number): string {
  switch (p.phase) {
    case 'sending':
      return 'sending — the hub has not answered yet'
    case 'queued':
      return waitedMs >= PENDING_SETTLE_MS
        ? 'the hub took it; no board frame has carried it back yet'
        : 'the hub took it — waiting for the next board frame'
    case 'failed':
      return 'not sent'
  }
}

/**
 * A tool use as a compact chip: the tool's name plus just enough of its target to say
 * what it touched. Paths keep their tail (the informative end); commands truncate.
 */
export function toolChip(tool: ToolUse): { label: string; title: string } {
  const target = tool.target ?? ''
  if (target === '') return { label: tool.name, title: tool.name }
  const isPath = target.includes('/') && !target.includes(' ')
  const compact = isPath ? target.split('/').slice(-2).join('/') : target
  const capped = compact.length > 42 ? `${compact.slice(0, 41)}…` : compact
  return { label: `${tool.name} · ${capped}`, title: `${tool.name} · ${target}` }
}

/** Offered when the panel is open on an ended session (MULTIPLAYER §3: not faked). */
export function resumeCommand(sessionId: string): string {
  return `claude --resume ${sessionId}`
}

/**
 * Turns out of a control-plane payload: the documented shapes are a bare array, a
 * `{turns: [...]}` envelope (the ring fetch) and a single turn (one SSE frame).
 * Anything that is not exactly a turn is dropped, never guessed at.
 */
export function readTurns(data: unknown): TranscriptTurn[] {
  const arr = Array.isArray(data)
    ? data
    : data !== null && typeof data === 'object' && Array.isArray((data as { turns?: unknown[] }).turns)
      ? (data as { turns: unknown[] }).turns
      : data !== null && typeof data === 'object' && (data as { seq?: unknown }).seq !== undefined
        ? [data]
        : []
  const out: TranscriptTurn[] = []
  for (const raw of arr) {
    if (raw === null || typeof raw !== 'object') continue
    const t = raw as Partial<TranscriptTurn>
    if (typeof t.seq !== 'number' || (t.role !== 'user' && t.role !== 'assistant')) continue
    out.push({
      seq: t.seq,
      at: typeof t.at === 'number' ? t.at : 0,
      role: t.role,
      text: typeof t.text === 'string' ? t.text : '',
      tools: Array.isArray(t.tools)
        ? t.tools
            .filter(
              (x): x is ToolUse =>
                x !== null && typeof x === 'object' && typeof (x as { name?: unknown }).name === 'string',
            )
            .map((x) => {
              // Verbose detail only; absent in `summary`, and cleaned + capped again here
              // because this is the last boundary before an operator's browser.
              const excerpt = typeof x.excerpt === 'string' ? excerptText(x.excerpt) : ''
              return {
                name: x.name,
                ...(typeof x.target === 'string' ? { target: x.target } : {}),
                ...(excerpt !== '' ? { excerpt } : {}),
              }
            })
        : [],
      ...(t.truncated === true ? { truncated: true } : {}),
    })
  }
  return out
}

/** One entry in the interleaved conversation timeline. */
export type ConversationEntry =
  { kind: 'turn'; at: number; turn: TranscriptTurn } | { kind: 'prompt'; at: number; prompt: OperatorPrompt }

/**
 * Merge transcript turns (preserving `seq` order) with delivered prompts (ordered by
 * `deliveredAt`, falling back to `at`). On equal timestamps the prompt goes first.
 * Undelivered prompts stay at the bottom, after all turns (above browser-pending rows).
 */
export function orderConversation(turns: TranscriptTurn[], prompts: OperatorPrompt[]): ConversationEntry[] {
  const orderedTurns = [...turns].sort((a, b) => a.seq - b.seq)
  const delivered = prompts
    .filter((p) => p.delivered)
    .sort((a, b) => (a.deliveredAt ?? a.at) - (b.deliveredAt ?? b.at) || a.id.localeCompare(b.id))
  const undelivered = prompts.filter((p) => !p.delivered).sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))

  const entries: ConversationEntry[] = []
  let ti = 0
  let pi = 0
  while (ti < orderedTurns.length && pi < delivered.length) {
    const turn = orderedTurns[ti] as TranscriptTurn
    const prompt = delivered[pi] as OperatorPrompt
    const promptAt = prompt.deliveredAt ?? prompt.at
    if (promptAt <= turn.at) {
      entries.push({ kind: 'prompt', at: promptAt, prompt })
      pi += 1
    } else {
      entries.push({ kind: 'turn', at: turn.at, turn })
      ti += 1
    }
  }
  while (ti < orderedTurns.length) {
    const turn = orderedTurns[ti] as TranscriptTurn
    entries.push({ kind: 'turn', at: turn.at, turn })
    ti += 1
  }
  while (pi < delivered.length) {
    const prompt = delivered[pi] as OperatorPrompt
    entries.push({ kind: 'prompt', at: prompt.deliveredAt ?? prompt.at, prompt })
    pi += 1
  }
  for (const prompt of undelivered) {
    entries.push({ kind: 'prompt', at: prompt.at, prompt })
  }
  return entries
}

/** Save or remove a per-session prompt draft; empty text deletes the entry. */
export function setSessionDraft(drafts: Map<string, string>, sessionId: string, text: string): void {
  if (text === '') drafts.delete(sessionId)
  else drafts.set(sessionId, text)
}

/** Read a saved per-session prompt draft, defaulting to empty string. */
export function getSessionDraft(drafts: Map<string, string>, sessionId: string): string {
  return drafts.get(sessionId) ?? ''
}

/**
 * The factual statement of why the conversation pane and controls are absent at this
 * tier; null at the control tier, where nothing is absent. One source, so every place
 * that hides a control states the same reason.
 */
export function controlGate(tier: OperatorTier): string | null {
  switch (tier.kind) {
    case 'control':
      return null
    case 'checking':
      return 'The operator token in this link is being checked with the hub.'
    case 'invalid':
      return 'The operator token in this link is not one this hub recognises. On the hub machine, switchboard-hub operator list names the valid operators and operator add <name> mints a new token.'
    case 'view':
      return 'This link is view-only: it carries the board key and no operator token. The conversation, what the agent was asked, the prompt composer, notes and the session controls need one. switchboard-hub operator add <name> on the hub machine prints it, and it goes on the end of the link as &op=<token>.'
  }
}

/** Why the note box is absent, or null for an operator. The drawer's sentence is about a session; this is not. */
export function noteGate(tier: OperatorTier): string | null {
  if (tier.kind !== 'view') return controlGate(tier)
  return 'This link is view-only. A note reaches every agent, so sending one takes an operator token (&op= in the URL).'
}

/** The one-line form for task and path cards; the drawer carries the long form (controlGate). */
export const CONTROL_HINT =
  'This control takes an operator token (&op= in the URL); this link carries none that the hub accepts.'

/** The operator name out of a whoami payload, whichever documented spelling it uses. */
export function readOperatorName(data: unknown): string | null {
  if (data === null || typeof data === 'object') {
    const d = (data ?? {}) as { ok?: unknown; operator?: unknown; name?: unknown }
    if (d.ok === false) return null
    if (typeof d.operator === 'string' && d.operator !== '') return d.operator
    if (typeof d.name === 'string' && d.name !== '') return d.name
  }
  return null
}
