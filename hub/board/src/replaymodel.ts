// Replay-mode and conductor-chip helpers: parsers over hub answers and snapshot
// fields, plus the banner's timestamp format. No React, no DOM, no ambient clock —
// hub/test pins these without a browser, the same contract as graph.ts/readouts.ts.

import type { BoardSnapshot } from '../../src/http/board.ts'

export type ConductorRead = { configured: boolean; enabled: boolean }

/**
 * The snapshot's conductor field, read defensively: it lands with the conductor
 * feature, so a hub older than that simply does not carry it. Absent or misshapen
 * reads as null and the chip is not rendered — unstated, not guessed, the same
 * discipline as the lease-mode chip.
 */
export function readConductor(snapshot: unknown): ConductorRead | null {
  if (snapshot === null || typeof snapshot !== 'object') return null
  const field = (snapshot as { conductor?: unknown }).conductor
  if (field === null || field === undefined || typeof field !== 'object') return null
  const { configured, enabled } = field as { configured?: unknown; enabled?: unknown }
  if (typeof configured !== 'boolean' || typeof enabled !== 'boolean') return null
  return { configured, enabled }
}

export type ConductorState = 'off' | 'running' | 'paused'

/** `off` means started without --conductor; the enabled bit only speaks beside `configured`. */
export function conductorState(read: ConductorRead): ConductorState {
  if (!read.configured) return 'off'
  return read.enabled ? 'running' : 'paused'
}

export type ReplayBounds = { minAt: number; maxAt: number }

/** The bounds probe's answer (no `at` asked): the first and last recorded instants. */
export function readReplayBounds(body: unknown): ReplayBounds | null {
  if (body === null || typeof body !== 'object') return null
  const { minAt, maxAt } = body as { minAt?: unknown; maxAt?: unknown }
  if (typeof minAt !== 'number' || typeof maxAt !== 'number') return null
  return { minAt, maxAt }
}

export type ReplaySliceRead = { at: number; minAt: number; maxAt: number; snapshot: BoardSnapshot }

/**
 * A full slice: the room as of `at`. The snapshot is trusted the way the live SSE
 * frame is — same origin, same sanitizer on the hub side — so the shape check stops
 * at "an object is there" rather than re-validating every field.
 */
export function readReplaySlice(body: unknown): ReplaySliceRead | null {
  if (body === null || typeof body !== 'object') return null
  const { at, minAt, maxAt, snapshot } = body as {
    at?: unknown
    minAt?: unknown
    maxAt?: unknown
    snapshot?: unknown
  }
  if (typeof at !== 'number' || typeof minAt !== 'number' || typeof maxAt !== 'number') return null
  if (snapshot === null || snapshot === undefined || typeof snapshot !== 'object') return null
  return { at, minAt, maxAt, snapshot: snapshot as BoardSnapshot }
}

/**
 * Local date and time, to the second, for the REPLAY banner. fmtClock's HH:MM is
 * built for "now-ish" — a scrub can land days back, and a banner that omitted the
 * date would let yesterday's map read as this morning's.
 */
export function fmtReplayStamp(at: number): string {
  const d = new Date(at)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}
