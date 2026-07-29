// Client-side helpers. All rendering derives from the latest SSE snapshot; the
// only client state anywhere is UI filters and flash bookkeeping (spec §24).

import { useEffect, useState } from 'react'
import type { BoardSnapshot, SnapshotFrame } from '../../src/http/board.ts'
import type { Notice, Session } from '../../src/types.ts'

export type { BoardSnapshot, SnapshotFrame }

export const FALLBACK_LANE_COLOR = '#9aa3b4'

export function boardKey(): string {
  return new URLSearchParams(window.location.hash.replace(/^#/, '')).get('k') ?? ''
}

export async function postAction(body: Record<string, unknown>): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch(`/v1/board/actions?k=${encodeURIComponent(boardKey())}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    return (await res.json()) as { ok: boolean; error?: string }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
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

/** Wall clock advanced by requestAnimationFrame — drives TTL bars and ago-counters. */
export function useNow(): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    let raf = 0
    const tick = (): void => {
      setNow(Date.now())
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [])
  return now
}

/** Hub-clock estimate: frame timestamp plus client time elapsed since receipt. */
export function serverNow(frame: SnapshotFrame, receivedAt: number, clientNow: number): number {
  return frame.at + (clientNow - receivedAt)
}

export function sessionsSorted(snapshot: BoardSnapshot): Session[] {
  return Object.values(snapshot.sessions).sort(
    (a, b) => a.humanName.localeCompare(b.humanName) || a.id.localeCompare(b.id),
  )
}

export function laneColor(snapshot: BoardSnapshot, sessionId: string | undefined): string {
  if (!sessionId) return FALLBACK_LANE_COLOR
  return snapshot.sessions[sessionId]?.color ?? FALLBACK_LANE_COLOR
}

/** The session's currently held lease, if any. */
export function heldLease(snapshot: BoardSnapshot, sessionId: string, nowSrv: number) {
  return (
    Object.values(snapshot.leases).find(
      (l) => l.sessionId === sessionId && l.status === 'held' && l.expiresAt > nowSrv,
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
