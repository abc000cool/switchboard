// Transcript projection (docs/MULTIPLAYER.md §2): transcript pump passes
// (hookmain.ts) tail the session's own JSONL from its last byte offset and
// project each complete line into a TranscriptTurn. Projection is the privacy
// boundary — the raw transcript carries file contents, command output and
// whatever secrets passed through the session, and NONE of that leaves the
// machine:
//
//   kept:    role, message text (capped), tool uses as name + target
//   dropped: thinking blocks (whole), tool_result contents (whole), attachment /
//            queue-operation / last-prompt records, everything unrecognized
//
// Everything here is defensive: a partial trailing line, a malformed record or
// an unreadable file yields fewer turns, never a throw.

import { closeSync, openSync, readSync, statSync } from 'node:fs'
import path from 'node:path'

import { repoRelative } from './git.ts'
import type { TranscriptTurn } from './wire.ts'

export const TRANSCRIPT_TEXT_CAP = 1200
export const TRANSCRIPT_TARGET_CAP = 120
/** Turns per POST to /v1/hooks/transcript. */
export const TRANSCRIPT_BATCH_MAX = 25
/**
 * Newest turns one pump pass sends. The hub's own per-session ring keeps 200
 * turns, so older ones would never be shown anyway; beyond this the oldest are
 * dropped and the seq gap states the drop.
 */
export const TRANSCRIPT_PENDING_MAX = 200
/** Per-poll read window; also the jump-in window on first sight of a long file. */
const TAIL_READ_MAX = 1024 * 1024

export type TailState = { offset: number; seq: number }

export type ProjectedTurn = Omit<TranscriptTurn, 'seq'>

function capTarget(s: string): string {
  return s.length > TRANSCRIPT_TARGET_CAP ? s.slice(0, TRANSCRIPT_TARGET_CAP) + '…' : s
}

function toolTarget(input: unknown, root: string): string | undefined {
  if (typeof input !== 'object' || input === null) return undefined
  const i = input as Record<string, unknown>
  const fp = i.file_path ?? i.notebook_path
  if (typeof fp === 'string' && fp.length > 0) {
    // Repo-relative; a path outside the repo is reduced to its basename so the
    // machine's directory layout stays on the machine.
    return capTarget(repoRelative(root, fp) ?? path.basename(fp))
  }
  if (typeof i.command === 'string' && i.command.length > 0) return capTarget(i.command)
  return undefined
}

/**
 * One JSONL line → one projected turn, or null for anything that produces no
 * turn: non-JSON fragments, record types other than user/assistant, and records
 * whose projection is empty (e.g. a tool_result-only user record).
 */
export function projectTranscriptLine(line: string, root: string, fallbackAt: number): ProjectedTurn | null {
  const trimmed = line.trim()
  if (trimmed === '') return null
  let record: unknown
  try {
    record = JSON.parse(trimmed)
  } catch {
    return null
  }
  if (typeof record === 'object' && record !== null) return projectRecord(record as Record<string, unknown>, root, fallbackAt)
  return null
}

function projectRecord(r: Record<string, unknown>, root: string, fallbackAt: number): ProjectedTurn | null {
  const role = r.type === 'user' ? ('user' as const) : r.type === 'assistant' ? ('assistant' as const) : null
  if (role === null) return null
  const message = r.message
  if (typeof message !== 'object' || message === null) return null
  const content = (message as Record<string, unknown>).content

  const textParts: string[] = []
  const tools: { name: string; target?: string }[] = []
  if (typeof content === 'string') {
    textParts.push(content)
  } else if (Array.isArray(content)) {
    for (const block of content) {
      if (typeof block !== 'object' || block === null) continue
      const b = block as Record<string, unknown>
      if (b.type === 'text' && typeof b.text === 'string') {
        textParts.push(b.text)
      } else if (b.type === 'tool_use') {
        const name = typeof b.name === 'string' && b.name.length > 0 ? b.name : 'unknown'
        const target = toolTarget(b.input, root)
        tools.push(target === undefined ? { name } : { name, target })
      }
      // Every other block type — thinking, redacted_thinking, tool_result,
      // images — is dropped whole here. This branch structure IS the privacy
      // guarantee; a new kept kind must be an explicit case above.
    }
  }

  let text = textParts.join('\n').trim()
  let truncated = false
  if (text.length > TRANSCRIPT_TEXT_CAP) {
    text = text.slice(0, TRANSCRIPT_TEXT_CAP) + '…'
    truncated = true
  }
  if (text === '' && tools.length === 0) return null

  const at = typeof r.timestamp === 'string' ? Date.parse(r.timestamp) : NaN
  return {
    at: Number.isFinite(at) ? at : fallbackAt,
    role,
    text,
    tools,
    ...(truncated ? { truncated: true } : {}),
  }
}

/**
 * Tail the transcript from `state.offset`, consuming only complete lines — a
 * partial trailing line stays unconsumed until a later poll sees its newline.
 * Seq assignment is monotonic and deterministic over (state, file bytes), so
 * re-tailing the same bytes regenerates the same turns with the same seqs.
 */
export function tailTranscriptFile(
  file: string,
  state: TailState,
  root: string,
  fallbackAt: number,
): { turns: TranscriptTurn[]; state: TailState } {
  let size: number
  try {
    size = statSync(file).size
  } catch {
    return { turns: [], state }
  }
  let offset = Number.isFinite(state.offset) && state.offset >= 0 ? Math.floor(state.offset) : 0
  let seq = Number.isFinite(state.seq) && state.seq >= 0 ? Math.floor(state.seq) : 0
  // The file shrank: it was replaced. Restart from the top; seq keeps rising so
  // the hub still sees one monotonic stream for the session.
  if (size < offset) offset = 0
  let discardFirstLine = false
  if (offset === 0 && size > TAIL_READ_MAX) {
    // First sight of an already-long transcript: live projection starts near the
    // end instead of replaying megabytes of history the hub's ring would drop.
    // The jump lands mid-line, so the first (fragment) line is discarded.
    offset = size - TAIL_READ_MAX
    discardFirstLine = true
  }
  if (size <= offset) return { turns: [], state: { offset, seq } }

  const buf = Buffer.alloc(Math.min(size - offset, TAIL_READ_MAX))
  let read = 0
  try {
    const fd = openSync(file, 'r')
    try {
      read = readSync(fd, buf, 0, buf.length, offset)
    } finally {
      closeSync(fd)
    }
  } catch {
    return { turns: [], state: { offset, seq } }
  }
  const window = read === buf.length ? buf : buf.subarray(0, read)

  // Newline search happens on bytes, not decoded text, so the consumed length
  // is exact even when a multi-byte character straddles the window edge.
  const lastNl = window.lastIndexOf(0x0a)
  if (lastNl < 0) {
    // No complete line in the window. A full window is one pathological line
    // longer than the window itself: skip it (its fragments fail the defensive
    // parse later). A partial window is a normal partial trailing line: leave
    // the offset so a later poll sees the completed line.
    if (window.length === TAIL_READ_MAX) return { turns: [], state: { offset: offset + window.length, seq } }
    return { turns: [], state: { offset, seq } }
  }
  const consumed = window.subarray(0, lastNl + 1)
  let lines = consumed.toString('utf8').split('\n')
  if (discardFirstLine) lines = lines.slice(1)

  const turns: TranscriptTurn[] = []
  for (const line of lines) {
    const projected = projectTranscriptLine(line, root, fallbackAt)
    if (projected !== null) turns.push({ seq: ++seq, ...projected })
  }
  return { turns, state: { offset: offset + consumed.length, seq } }
}
