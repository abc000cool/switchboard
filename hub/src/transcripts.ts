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

import type { ServerResponse } from 'node:http'
import type { Session } from './types.ts'
import { tokenFpMatchesSession } from './sessions.ts'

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
 *  (MULTIPLAYER §2). The CLI caps first; this is the boundary that holds, and it
 *  strips control characters because the excerpt is raw program output. */
const TOOL_EXCERPT_CAP = 400

export type TranscriptStore = {
  /** Append sanitized turns with seq above the session's high-water mark; returns how many landed. */
  append(sessionId: string, turns: unknown): number
  ring(sessionId: string): TranscriptTurn[]
  lastSeq(sessionId: string): number
  subscribe(sessionId: string, fn: (turn: TranscriptTurn) => void): () => void
  /** Forget a session's ring (called when the session itself is pruned). */
  drop(sessionId: string): void
}

/** Turns arrive off the network; anything that is not exactly the wire shape is dropped. */
function sanitizeTurn(raw: unknown): TranscriptTurn | null {
  if (typeof raw !== 'object' || raw === null) return null
  const t = raw as Record<string, unknown>
  if (typeof t.seq !== 'number' || !Number.isFinite(t.seq)) return null
  if (typeof t.at !== 'number' || !Number.isFinite(t.at)) return null
  if (t.role !== 'user' && t.role !== 'assistant') return null
  if (typeof t.text !== 'string') return null
  const overCap = t.text.length > TRANSCRIPT_TEXT_CAP
  const tools: { name: string; target?: string; excerpt?: string }[] = []
  if (Array.isArray(t.tools)) {
    for (const tool of t.tools.slice(0, TOOLS_CAP)) {
      if (typeof tool !== 'object' || tool === null) continue
      const { name, target, excerpt } = tool as Record<string, unknown>
      if (typeof name !== 'string' || name.length === 0) continue
      const cleanExcerpt =
        typeof excerpt === 'string' && excerpt.length > 0
          ? excerpt.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').slice(0, TOOL_EXCERPT_CAP)
          : ''
      tools.push({
        name: name.slice(0, TOOL_NAME_CAP),
        ...(typeof target === 'string' && target.length > 0 ? { target: target.slice(0, TOOL_TARGET_CAP) } : {}),
        ...(cleanExcerpt.length > 0 ? { excerpt: cleanExcerpt } : {}),
      })
    }
  }
  return {
    seq: t.seq,
    at: t.at,
    role: t.role,
    text: overCap ? t.text.slice(0, TRANSCRIPT_TEXT_CAP - 1) + '…' : t.text,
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
      const clean = turns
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

// ---- POST /v1/hooks/transcript ----

export type TranscriptWriteBody = {
  sessionId?: string
  cloneId?: string
  turns?: unknown
}

export type TranscriptWriteDeps = {
  transcripts: TranscriptStore
  sessions: () => Record<string, Session>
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
 */
export function handleTranscriptWrite(
  deps: TranscriptWriteDeps,
  body: TranscriptWriteBody,
  tokenFp: string | null,
): { status: number; payload: Record<string, unknown> } {
  const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
  const session = deps.sessions()[sessionId]
  if (!session) {
    // Same contract as the other hook endpoints: the daemon re-registers on this flag.
    return { status: 200, payload: { ok: false, unknownSession: true } }
  }
  if (!tokenFpMatchesSession(session, tokenFp)) {
    return {
      status: 403,
      payload: {
        ok: false,
        error: 'The presented clone token does not match the one this session registered with; a transcript is written only by its own clone.',
      },
    }
  }
  const accepted = deps.transcripts.append(sessionId, body.turns)
  return { status: 200, payload: { ok: true, accepted, seq: deps.transcripts.lastSeq(sessionId) } }
}

// ---- GET /v1/sessions/:id/stream (SSE; control tier, gated in http/server.ts) ----

const STREAM_HEARTBEAT_MS = 15_000

/**
 * SSE of new turns as `event: turn` frames. `?after=<seq>` replays ring turns above
 * that mark first, so a panel that fetched the ring and then connected misses nothing
 * in between; without it the stream is live-only.
 */
export function streamTranscript(
  transcripts: TranscriptStore,
  sessionId: string,
  res: ServerResponse,
  after?: number,
): void {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })
  const send = (turn: TranscriptTurn): void => {
    if (!res.writableEnded) res.write(`event: turn\ndata: ${JSON.stringify(turn)}\n\n`)
  }
  if (after !== undefined && Number.isFinite(after)) {
    for (const turn of transcripts.ring(sessionId)) if (turn.seq > after) send(turn)
  }
  const unsubscribe = transcripts.subscribe(sessionId, send)
  const heartbeat = setInterval(() => {
    if (!res.writableEnded) res.write(`: hb\n\n`)
  }, STREAM_HEARTBEAT_MS)

  let cleaned = false
  const cleanup = (): void => {
    if (cleaned) return
    cleaned = true
    unsubscribe()
    clearInterval(heartbeat)
  }
  res.on('close', cleanup)
  res.on('error', cleanup)
}
