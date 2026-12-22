// Per-session transcript rings (docs/MULTIPLAYER.md §2). The CLI's heartbeat daemon
// tails the session's own JSONL and POSTs PROJECTED turns — role, capped text, tool
// names and targets; thinking blocks and tool results never leave the machine. The hub
// keeps a bounded ring per session, deliberately OUTSIDE HubState: transcripts are in
// no board snapshot, no SSE snapshot frame, no WAL line and no MCP result. They are
// served only to the CONTROL tier, on demand, over their own SSE topic.
//
// Writes are authenticated by the clone token through the SAME binding a SessionStart
// registration proves (identity.ts + sessions.ts): a session's transcript can only be
// written by the clone that registered it. There is no second auth path.
//
// Authentication was the only bound this surface had, and possession of a credential is
// not a budget: one ordinary clone token filled 150 rings with 667 MB in 2.8 seconds and
// took the hub's RSS from 54 MB to 811 MB, because the ring was capped per SESSION and
// nothing was capped per REQUEST or per CLONE. Both of those bounds now exist below.

import type { ServerResponse } from 'node:http'
import type { Session } from './types.ts'
import { tokenFpMatchesSession } from './sessions.ts'
import { cleanLabel, cleanText, oneLine } from './sanitize.ts'

/** Wire shape, hub ⇄ cli and hub ⇄ board (docs/MULTIPLAYER.md §2). */
export type TranscriptTurn = {
  /** Monotonic per session; the ring accepts strictly increasing seq only. */
  seq: number
  at: number
  role: 'user' | 'assistant'
  /** Capped; may end with '…'. */
  text: string
  tools: { name: string; target?: string; excerpt?: string }[]
  truncated?: boolean
}

export const TRANSCRIPT_RING_TURNS = 200
/** Hub-side ceilings — the CLI caps first, but the hub is the boundary that holds. */
export const TRANSCRIPT_TEXT_CAP = 4000
const TOOLS_CAP = 24
const TOOL_NAME_CAP = 64
const TOOL_TARGET_CAP = 256
/** A tool_result excerpt, present only when the repo opted into verbose detail
 *  (MULTIPLAYER §2). The CLI caps first; this is the boundary that holds. */
const TOOL_EXCERPT_CAP = 400

/**
 * Distinct sessions one clone may hold rings for at once. A ring is freed when its
 * session is pruned (index.ts), which is minutes after the session ends, so a clone that
 * runs many short `claude -p` sessions legitimately accumulates several — hence a bound
 * comfortably above that rather than at it. It is a backstop on the map itself; the rate
 * below is what actually bounds retained memory.
 */
export const TRANSCRIPT_CLONE_RINGS_MAX = 32

/**
 * Bytes of turn payload one clone may post per minute. Worst-case retained memory is this
 * times the retention window (a session goes quiet, is pruned, its ring is dropped), which
 * is what turns "any enrolled teammate can OOM the hub in seconds" into a bounded, slow
 * ramp an operator can watch and revoke.
 *
 * The ceiling is roughly sixty times the rate a real session's projected turns arrive at —
 * a turn is a few hundred bytes to a few KB and a human-paced agent produces a handful a
 * minute — so it bounds the pathological case and not the ordinary one.
 */
export const TRANSCRIPT_CLONE_BYTES_PER_MIN = 4 * 1024 * 1024

const BUDGET_WINDOW_MS = 60_000

export type TranscriptStore = {
  /** Append sanitized turns with seq above the session's high-water mark; returns how many landed. */
  append(sessionId: string, turns: unknown): number
  ring(sessionId: string): TranscriptTurn[]
  lastSeq(sessionId: string): number
  subscribe(sessionId: string, fn: (turn: TranscriptTurn) => void): () => void
  /** Forget a session's ring (called when the session itself is pruned). */
  drop(sessionId: string): void
}

/**
 * Turns arrive off the network; anything that is not exactly the wire shape is dropped,
 * and every string that survives is cleaned (sanitize.ts).
 *
 * EVERY string, not only the excerpt. `excerpt` was cleaned because it is raw program
 * output, and `text`, `name` and `target` were not — but all four arrive in the same body
 * from the same untrusted place, and the ones that are always present are the ones the
 * drawer always renders. An audit walked raw ANSI and NUL bytes into the DOM through
 * `text` and a bidi override through a label; the class now also covers the invisible
 * characters that reorder or hide what follows them.
 */
function sanitizeTurn(raw: unknown): TranscriptTurn | null {
  if (typeof raw !== 'object' || raw === null) return null
  const t = raw as Record<string, unknown>
  if (typeof t.seq !== 'number' || !Number.isFinite(t.seq)) return null
  if (typeof t.at !== 'number' || !Number.isFinite(t.at)) return null
  if (t.role !== 'user' && t.role !== 'assistant') return null
  if (typeof t.text !== 'string') return null
  // Cap first, then clean: the cap is what bounds the ring, and cleaning only shortens.
  const overCap = t.text.length > TRANSCRIPT_TEXT_CAP
  const text = cleanText(overCap ? t.text.slice(0, TRANSCRIPT_TEXT_CAP - 1) + '…' : t.text)
  const tools: { name: string; target?: string; excerpt?: string }[] = []
  if (Array.isArray(t.tools)) {
    for (const tool of t.tools.slice(0, TOOLS_CAP)) {
      if (typeof tool !== 'object' || tool === null) continue
      const { name, target, excerpt } = tool as Record<string, unknown>
      if (typeof name !== 'string' || name.length === 0) continue
      const cleanName = cleanLabel(name.slice(0, TOOL_NAME_CAP))
      if (cleanName.length === 0) continue
      const cleanTarget =
        typeof target === 'string' && target.length > 0 ? oneLine(target.slice(0, TOOL_TARGET_CAP)) : ''
      const cleanExcerpt =
        typeof excerpt === 'string' && excerpt.length > 0 ? cleanText(excerpt.slice(0, TOOL_EXCERPT_CAP)) : ''
      tools.push({
        name: cleanName,
        ...(cleanTarget.length > 0 ? { target: cleanTarget } : {}),
        ...(cleanExcerpt.length > 0 ? { excerpt: cleanExcerpt } : {}),
      })
    }
  }
  return {
    seq: t.seq,
    at: t.at,
    role: t.role,
    text,
    tools,
    ...(t.truncated === true || overCap ? { truncated: true } : {}),
  }
}

export function createTranscriptStore(): TranscriptStore {
  const rings = new Map<string, TranscriptTurn[]>()
  const highWater = new Map<string, number>()
  const subscribers = new Map<string, Set<(turn: TranscriptTurn) => void>>()

  return {
    append(sessionId, turns) {
      if (!Array.isArray(turns)) return 0
      // One POST can never churn more than one ring's worth. Without this the ring cap
      // bounded what was KEPT and nothing bounded the work: a single 1 MB body sanitized
      // thousands of turns, pushed them all, notified every subscriber for each, and then
      // threw all but the last 200 away. The turns are sorted after the slice on purpose —
      // taking the first 200 of what arrived is the same rule the wire already follows
      // (the daemon posts in seq order), and sorting first would let a body pick which of
      // its own turns survive by seq, which is not a decision the sender gets to make.
      const clean = turns
        .slice(0, TRANSCRIPT_RING_TURNS)
        .map(sanitizeTurn)
        .filter((t): t is TranscriptTurn => t !== null)
        .sort((a, b) => a.seq - b.seq)
      if (clean.length === 0) return 0
      const ring = rings.get(sessionId) ?? []
      let last = highWater.get(sessionId) ?? -Infinity
      let accepted = 0
      for (const turn of clean) {
        if (turn.seq <= last) continue // a re-send after a daemon restart is idempotent
        last = turn.seq
        ring.push(turn)
        accepted += 1
        for (const fn of subscribers.get(sessionId) ?? []) fn(turn)
      }
      if (accepted === 0) return 0
      if (ring.length > TRANSCRIPT_RING_TURNS) ring.splice(0, ring.length - TRANSCRIPT_RING_TURNS)
      rings.set(sessionId, ring)
      highWater.set(sessionId, last)
      return accepted
    },

    ring(sessionId) {
      return [...(rings.get(sessionId) ?? [])]
    },

    lastSeq(sessionId) {
      const last = highWater.get(sessionId)
      return last === undefined || !Number.isFinite(last) ? -1 : last
    },

    subscribe(sessionId, fn) {
      const set = subscribers.get(sessionId) ?? new Set()
      set.add(fn)
      subscribers.set(sessionId, set)
      return () => {
        set.delete(fn)
        if (set.size === 0) subscribers.delete(sessionId)
      }
    },

    drop(sessionId) {
      rings.delete(sessionId)
      highWater.delete(sessionId)
    },
  }
}

// ---- per-clone admission ----

export type TranscriptAdmission = { ok: true } | { ok: false; error: string }

/**
 * What one clone is allowed to cost this hub. It lives beside the store rather than in it
 * for the same reason the store lives outside HubState: it is liveness accounting, rebuilt
 * from nothing after a restart, and there is nothing in it anyone can act on later.
 *
 * Two bounds, because they answer different questions. The RING count bounds how many
 * sessions' worth of memory one checkout can be holding at once; the BYTE rate bounds how
 * fast it can fill them. Neither alone is enough — the count says nothing about a single
 * ring being refilled forever, and the rate says nothing about a slow spread across
 * thousands of session ids.
 *
 * Charging is by what the request asked the hub to take, not by what the ring kept: the
 * parse and the scan are work the caller caused either way, and a re-send that is
 * accepted zero times still cost them.
 */
export type TranscriptBudget = {
  admit(args: { cloneId: string; sessionId: string; bytes: number; at: number }): TranscriptAdmission
  /** A ring was dropped (its session pruned); the clone stops being charged for it. */
  release(sessionId: string): void
}

export function createTranscriptBudget(opts: { ringsMax?: number; bytesPerMin?: number } = {}): TranscriptBudget {
  const ringsMax = opts.ringsMax ?? TRANSCRIPT_CLONE_RINGS_MAX
  const bytesPerMin = opts.bytesPerMin ?? TRANSCRIPT_CLONE_BYTES_PER_MIN
  const clones = new Map<string, { rings: Set<string>; windowStart: number; bytes: number }>()
  /** sessionId → the clone charged for it, so release() finds the right account. */
  const owner = new Map<string, string>()

  return {
    admit({ cloneId, sessionId, bytes, at }) {
      const entry = clones.get(cloneId) ?? { rings: new Set<string>(), windowStart: at, bytes: 0 }
      if (at - entry.windowStart >= BUDGET_WINDOW_MS) {
        entry.windowStart = at
        entry.bytes = 0
      }
      const fresh = !entry.rings.has(sessionId)
      if (fresh && entry.rings.size >= ringsMax) {
        clones.set(cloneId, entry)
        return {
          ok: false,
          error: `This clone already holds transcript rings for ${entry.rings.size} sessions, which is the ceiling of ${ringsMax}. A ring is released when its session is pruned; turns for the sessions already held are still accepted.`,
        }
      }
      if (entry.bytes + bytes > bytesPerMin) {
        clones.set(cloneId, entry)
        const seconds = Math.max(1, Math.ceil((BUDGET_WINDOW_MS - (at - entry.windowStart)) / 1000))
        return {
          ok: false,
          error: `This clone has posted ${entry.bytes} bytes of transcript in the last minute, and this request of ${bytes} bytes would pass the ceiling of ${bytesPerMin}. The window resets in ${seconds}s; nothing was recorded for this request.`,
        }
      }
      entry.bytes += bytes
      entry.rings.add(sessionId)
      clones.set(cloneId, entry)
      owner.set(sessionId, cloneId)
      return { ok: true }
    },

    release(sessionId) {
      const cloneId = owner.get(sessionId)
      if (cloneId === undefined) return
      owner.delete(sessionId)
      const entry = clones.get(cloneId)
      if (!entry) return
      entry.rings.delete(sessionId)
      if (entry.rings.size === 0 && entry.bytes === 0) clones.delete(cloneId)
    },
  }
}

// ---- POST /v1/hooks/transcript ----

export type TranscriptWriteBody = {
  sessionId?: string
  cloneId?: string
  turns?: unknown
}

/** What the clone gate proved about the writer; a subset of CloneAuth by construction. */
export type TranscriptWriter = { cloneId: string; tokenFp: string }

export type TranscriptWriteDeps = {
  transcripts: TranscriptStore
  sessions: () => Record<string, Session>
  /** Per-clone admission. Required: an unbudgeted write path is what finding 5 was. */
  budget: TranscriptBudget
  now: () => number
}

/**
 * The write gate. The credential is the clone token the REQUEST authenticated with
 * (http/clone-gate.ts), checked against the SAME key binding SessionStart registration
 * proves (sessions.ts): naming a session is not being its clone, and a session with no
 * binding has no transcript writer at all. `cloneId` in the body is a claim and
 * authorises nothing; no credential is read out of the body at all, because a body
 * field is a second auth path and a second auth path is how this went wrong before.
 *
 * The gate ahead of this already refuses a foreign clone with a 403. This check is the
 * second lock on the same door: it is one function call, and the class of bug it covers
 * is a future endpoint wired past the gate.
 *
 * Then the budget, which is a separate question from the credential: a valid token says
 * who is writing, not how much of this hub's memory they may have. A refusal is 429 with
 * the numbers in it, and the CLI's pump treats a non-2xx as an un-acked tail — it retries
 * rather than dropping the turns, which is exactly right for a limit that lifts.
 */
export function handleTranscriptWrite(
  deps: TranscriptWriteDeps,
  body: TranscriptWriteBody,
  writer: TranscriptWriter | null,
): { status: number; payload: Record<string, unknown> } {
  const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
  const session = deps.sessions()[sessionId]
  if (!session) {
    // Same contract as the other hook endpoints: the daemon re-registers on this flag.
    return { status: 200, payload: { ok: false, unknownSession: true } }
  }
  if (!tokenFpMatchesSession(session, writer?.tokenFp ?? null)) {
    return {
      status: 403,
      payload: {
        ok: false,
        error:
          'The presented clone token does not match the one this session registered with; a transcript is written only by its own clone.',
      },
    }
  }
  if (writer) {
    const bytes = Array.isArray(body.turns) ? JSON.stringify(body.turns).length : 0
    const admitted = deps.budget.admit({ cloneId: writer.cloneId, sessionId, bytes, at: deps.now() })
    if (!admitted.ok) return { status: 429, payload: { ok: false, error: admitted.error } }
  }
  const accepted = deps.transcripts.append(sessionId, body.turns)
  return { status: 200, payload: { ok: true, accepted, seq: deps.transcripts.lastSeq(sessionId) } }
}

// ---- GET /v1/sessions/:id/stream (SSE; control tier, gated in http/server.ts) ----

const STREAM_HEARTBEAT_MS = 15_000

/**
 * SSE of new turns as `event: turn` frames. `after` replays ring turns above that mark
 * first, so a panel that fetched the ring and then connected misses nothing in between;
 * without it the stream is live-only.
 *
 * `allowed` is asked before every write, not once per connection: a conversation can stay
 * open for days, and an operator's token can be revoked while it is. A no ends the stream.
 */
export function streamTranscript(
  transcripts: TranscriptStore,
  sessionId: string,
  res: ServerResponse,
  opts: { allowed: () => boolean; after?: number | undefined },
): void {
  const { allowed, after } = opts
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })
  let cleaned = false
  let unsubscribe = (): void => {}
  let heartbeat: NodeJS.Timeout | undefined
  const cleanup = (): void => {
    if (cleaned) return
    cleaned = true
    unsubscribe()
    clearInterval(heartbeat)
  }
  const mayWrite = (): boolean => {
    if (cleaned || res.writableEnded || res.destroyed) return false
    if (allowed()) return true
    cleanup()
    // An ordinary end waits for a reader that has stopped reading.
    if (res.writableNeedDrain) res.destroy()
    else res.end()
    return false
  }
  // A reader that stops reading misses turns here rather than having them held for it in
  // memory; the ring has them when it drains.
  let missedFrom: number | null = null
  const send = (turn: TranscriptTurn): void => {
    if (!mayWrite()) return
    if (res.writableNeedDrain) missedFrom ??= turn.seq
    else res.write(`event: turn\ndata: ${JSON.stringify(turn)}\n\n`)
  }
  const replay = (wanted: (turn: TranscriptTurn) => boolean): void => {
    for (const turn of transcripts.ring(sessionId)) if (wanted(turn)) send(turn)
  }
  res.on('close', cleanup)
  res.on('error', cleanup)
  if (after !== undefined && Number.isFinite(after)) replay((turn) => turn.seq > after)
  if (cleaned) return
  res.on('drain', () => {
    const from = missedFrom
    missedFrom = null
    if (from !== null) replay((turn) => turn.seq >= from)
  })
  unsubscribe = transcripts.subscribe(sessionId, send)
  heartbeat = setInterval(() => {
    if (mayWrite() && !res.writableNeedDrain) res.write(`: hb\n\n`)
  }, STREAM_HEARTBEAT_MS)
}
