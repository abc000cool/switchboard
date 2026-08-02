// Client-side helpers. All rendering derives from the latest SSE snapshot; the only
// client state anywhere is the camera, node pins, hover/focus, panel toggles, filters,
// and flash bookkeeping (spec §24).

import { useEffect, useState } from 'react'
import type { BoardSnapshot, SnapshotFrame } from '../../src/http/board.ts'
import type { LeaseMode, Notice, ScopeLease, Session } from '../../src/types.ts'
import { readLeaseMode } from './readouts.ts'
import { parseHashParams, readOperatorName, readTurns, type TranscriptTurn } from './session.ts'

export type { BoardSnapshot, SnapshotFrame }

export const FALLBACK_LANE_COLOR = '#9aa3b4'

export function boardKey(): string {
  return parseHashParams(window.location.hash).k
}

/**
 * The operator token (MULTIPLAYER §1): read from the hash on demand, held nowhere else —
 * never localStorage, never a cookie, never a request the view tier makes. Only the
 * explicit control-tier calls below put it on the wire.
 */
export function opToken(): string | null {
  return parseHashParams(window.location.hash).op
}

export async function postAction(body: Record<string, unknown>): Promise<{ ok: boolean; error?: string }> {
  try {
    // Revert is the one board action that moved to the control tier (MULTIPLAYER §5);
    // resync and note stay on the view tier and never carry the op token.
    const op = body.kind === 'revert' ? opToken() : null
    const opQ = op !== null ? `&op=${encodeURIComponent(op)}` : ''
    const res = await fetch(`/v1/board/actions?k=${encodeURIComponent(boardKey())}${opQ}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    return (await res.json()) as { ok: boolean; error?: string }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * The operator escape hatches (hub/src/ops.ts) behind POST /v1/ops. Separate endpoint,
 * same capability key: force-release and cancel move scope between sessions, so they are
 * board-only — no agent surface has them — and each one carries a typed reason that the
 * activity feed and the affected session's notice quote verbatim.
 */
export type OpsRequest =
  | { kind: 'force_release'; sessionId: string; reason: string }
  | { kind: 'cancel_task'; taskId: string; reason: string }

export type OpsResult = { ok: boolean; detail?: string; error?: string }

export async function postOps(body: OpsRequest): Promise<OpsResult> {
  try {
    // The escape hatches moved from the board key to the operator token (MULTIPLAYER
    // §5), so control is one credential everywhere. The board key still rides along:
    // it is the view credential and safe on any request this page makes.
    const op = opToken()
    const opQ = op !== null ? `&op=${encodeURIComponent(op)}` : ''
    const res = await fetch(`/v1/ops?k=${encodeURIComponent(boardKey())}${opQ}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    return (await res.json()) as OpsResult
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

// ---- control tier (MULTIPLAYER §5): the op token is required, the board key is not ----

/** Resolve the operator token to its name, or null when the hub rejects it. */
export async function fetchWhoami(): Promise<string | null> {
  const op = opToken()
  if (op === null) return null
  try {
    const res = await fetch(`/v1/ops/whoami?op=${encodeURIComponent(op)}`)
    if (!res.ok) return null
    return readOperatorName(await res.json())
  } catch {
    return null
  }
}

/**
 * The lease enforcement mode, from /healthz — the one fact the board states that the
 * snapshot does not carry (it is config, not HubState; see readouts.ts readLeaseMode).
 * Same origin, view tier, no credential. Null when the hub is unreachable or predates
 * the ladder and does not state a mode; the caller shows nothing rather than a guess.
 */
export async function fetchLeaseMode(): Promise<LeaseMode | null> {
  try {
    const res = await fetch('/healthz')
    if (!res.ok) return null
    return readLeaseMode(await res.json())
  } catch {
    return null
  }
}

export type TranscriptFetch =
  | { ok: true; turns: TranscriptTurn[]; resumable: boolean }
  | { ok: false; error: string }

/** The session's held ring, for panel open (MULTIPLAYER §5). */
export async function fetchTranscript(sessionId: string): Promise<TranscriptFetch> {
  const op = opToken()
  if (op === null) return { ok: false, error: 'This link carries no operator token.' }
  try {
    const res = await fetch(`/v1/sessions/${encodeURIComponent(sessionId)}/transcript?op=${encodeURIComponent(op)}`)
    const body: unknown = await res.json().catch(() => null)
    if (!res.ok) {
      const msg =
        body !== null && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string'
          ? (body as { error: string }).error
          : `The hub answered ${res.status} for this session's transcript.`
      return { ok: false, error: msg }
    }
    // `resumable` says this clone runs a `switchboard serve` daemon, so an ENDED
    // session can still be steered (MULTIPLAYER §3.3). Absent on older hubs → false.
    const resumable =
      body !== null && typeof body === 'object' && (body as { resumable?: unknown }).resumable === true
    return { ok: true, turns: readTurns(body), resumable }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * SSE of new turns while a panel is open (transcripts.ts: one `event: turn` frame per
 * turn; `?after=<seq>` replays ring turns above that mark so nothing is missed between
 * the ring fetch and the stream opening). EventSource cannot set headers, so `?op=`.
 */
export function sessionStreamUrl(sessionId: string, after: number): string {
  const op = opToken()
  return `/v1/sessions/${encodeURIComponent(sessionId)}/stream?op=${encodeURIComponent(op ?? '')}&after=${after}`
}

export type PromptResult = { ok: boolean; id?: string; error?: string }

/** Queue a prompt for a session (MULTIPLAYER §3). */
export async function postPrompt(sessionId: string, text: string): Promise<PromptResult> {
  const op = opToken()
  if (op === null) return { ok: false, error: 'This link carries no operator token.' }
  try {
    const res = await fetch(`/v1/ops/prompt?op=${encodeURIComponent(op)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId, text }),
    })
    const body = (await res.json().catch(() => null)) as { ok?: boolean; promptId?: string; error?: string } | null
    if (!res.ok || body === null || body.ok !== true) {
      return { ok: false, error: body?.error ?? `The hub answered ${res.status} for the prompt.` }
    }
    return { ok: true, ...(typeof body.promptId === 'string' ? { id: body.promptId } : {}) }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export type ResumeCancelResult = { ok: boolean; detail?: string; error?: string }

/**
 * Stop a running resume (MULTIPLAYER §8). The hub marks the prompt `cancelling` and hands
 * the stop to the clone's daemon on its next poll, so an `ok` here means the hub took the
 * request — never that the process is already dead. The panel says exactly that.
 *
 * 404 is called by its name: this endpoint lands after the board half, and "your hub is
 * older than this board" is a different fact from "the hub refused", with a different
 * thing to do about it.
 */
export async function postResumeCancel(sessionId: string): Promise<ResumeCancelResult> {
  const op = opToken()
  if (op === null) return { ok: false, error: 'This link carries no operator token.' }
  try {
    const res = await fetch(`/v1/ops/resume/cancel?op=${encodeURIComponent(op)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId }),
    })
    if (res.status === 404) {
      return {
        ok: false,
        error: 'This hub has no resume-cancel endpoint yet. On that machine, switchboard serve --stop ends the run.',
      }
    }
    const body = (await res.json().catch(() => null)) as { ok?: boolean; detail?: string; error?: string } | null
    if (!res.ok || body === null || body.ok !== true) {
      return { ok: false, error: body?.error ?? `The hub answered ${res.status} for the cancel.` }
    }
    return { ok: true, ...(typeof body.detail === 'string' ? { detail: body.detail } : {}) }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * Whether a keystroke belongs to something someone is typing into. The board binds one
 * unmodified key globally (Escape, app.tsx), and it stands down whenever this is true:
 * the prompt composer, the note line and every reason box are a person mid-sentence, and
 * a key pressed there is theirs. `contentEditable` is included because a browser's own
 * widgets use it even where this board does not.
 */
export function isTextEntry(el: Element | null): boolean {
  if (el === null) return false
  const tag = el.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (el as HTMLElement).isContentEditable === true
}

/**
 * The modifier this machine's shortcuts are written with. The binding takes either key
 * everywhere (app.tsx); only the printed hint has to pick one, and printing ⌘ to someone
 * on ctrl is a hint that names a key they do not have.
 */
export function metaKeyLabel(): string {
  return /Mac|iPhone|iPad/.test(window.navigator.userAgent) ? '⌘' : 'ctrl+'
}

export function fmtClock(at: number): string {
  const d = new Date(at)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

export function fmtAgo(deltaMs: number): string {
  const s = Math.max(0, Math.round(deltaMs / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m${s % 60 ? ` ${s % 60}s` : ''}`
  return `${Math.floor(m / 60)}h ${m % 60}m`
}

export function fmtCountdown(remainingMs: number): string {
  const s = Math.max(0, Math.floor(remainingMs / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

export function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/**
 * Wall clock at one-second resolution. Everything it feeds (TTL countdowns, ago-counters)
 * reads in whole seconds, so a timer costs the projector laptop nothing — the graph's own
 * frame loop is the only thing allowed near requestAnimationFrame, and it sleeps.
 *
 * It belongs to the components that print an ageing number, and to nothing above them.
 * Held at the root it would re-render the whole board — graph rebuild, label solve and
 * all — once a second on a hub where nothing had happened for hours.
 */
export function useNow(): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(t)
  }, [])
  return now
}

/**
 * What separates this projector's clock from the hub's, per the newest frame. Passed down
 * in place of a hub timestamp: a component can then read the hub clock whenever it has a
 * reason to, instead of the root holding a ticking one and handing everybody a new number
 * every second whether they age or not.
 */
export function hubClockOffset(frame: SnapshotFrame, receivedAt: number): number {
  return frame.at - receivedAt
}

/** Hub-clock estimate at one-second resolution, for the countdowns and ago-counters. */
export function useServerNow(offset: number): number {
  return useNow() + offset
}

export function laneColor(snapshot: BoardSnapshot, sessionId: string | undefined): string {
  if (!sessionId) return FALLBACK_LANE_COLOR
  return snapshot.sessions[sessionId]?.color ?? FALLBACK_LANE_COLOR
}

/** Every live lease this session holds, newest expiry first. */
export function heldLeasesFor(snapshot: BoardSnapshot, sessionId: string, nowSrv: number): ScopeLease[] {
  return Object.values(snapshot.leases)
    .filter((l) => l.sessionId === sessionId && l.status === 'held' && l.expiresAt > nowSrv)
    .sort((a, b) => b.expiresAt - a.expiresAt)
}

/** The live lease covering `repoPath`, if any. */
export function leaseOnPath(snapshot: BoardSnapshot, repoPath: string, nowSrv: number): ScopeLease | null {
  return (
    Object.values(snapshot.leases).find(
      (l) => l.status === 'held' && l.expiresAt > nowSrv && l.paths.includes(repoPath),
    ) ?? null
  )
}

export function dashboardNotices(snapshot: BoardSnapshot): Notice[] {
  return snapshot.notices.filter((n) => n.toSessionId === 'dashboard').sort((a, b) => b.at - a.at)
}

/** Divergence ramp per spec §8: zero behind = calm, growing = warm, failed pull = alarm. */
export function divergenceLevel(session: Session): 'calm' | 'warm' | 'alarm' {
  if (!session.sync.lastPullOk) return 'alarm'
  return session.sync.behindLive === 0 ? 'calm' : 'warm'
}
