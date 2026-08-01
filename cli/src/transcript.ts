// Transcript projection (docs/MULTIPLAYER.md §2): transcript pump passes
// (hookmain.ts) tail the session's own JSONL from its last byte offset and
// project each complete line into a TranscriptTurn. Projection is the privacy
// boundary — the raw transcript carries file contents, command output and
// whatever secrets passed through the session:
//
//   kept:    role, message text (capped), tool uses as name + target
//   dropped: thinking blocks (whole), tool_result contents (whole), attachment /
//            queue-operation / last-prompt records, everything unrecognized
//
// What "kept" costs, stated rather than implied. A tool's `target` is a file path
// or a COMMAND LINE, and a command line is written by an agent that had no reason
// to keep secrets out of it: measured over 439 real transcripts, 71% of Bash
// targets carried an absolute `/Users/<name>/…` path and a few carried
// credential-shaped strings. Absolute paths are now scrubbed here the same way the
// file_path branch has always scrubbed them (repo-relative, else basename), so the
// machine's directory layout stays on the machine. The REST of a command is
// shipped verbatim and always was: `curl -H "Authorization: Bearer …"` typed by an
// agent reaches the operator tier, and no projection can tell that from an
// ordinary argument. It is a disclosure to the control tier (docs/MULTIPLAYER.md
// §1), not to the projector link, and `"transcripts": false` is what turns it off.
//
// `"transcriptDetail": "verbose"` in .switchboard/config.json (§2 addendum) adds
// exactly one thing to that list: a capped, middle-elided excerpt of each tool
// use's own result, so an operator watching `Bash · npm test` can see whether it
// passed. It is opt-in per repo and changes nothing else. `thinking` and
// `redacted_thinking` stay dropped whole in BOTH detail levels, always — that is
// not a setting and must not become one.
//
// Everything here is defensive: a partial trailing line, a malformed record or
// an unreadable file yields fewer turns, never a throw.

import { closeSync, openSync, readSync, statSync } from 'node:fs'
import path from 'node:path'

import { repoRelative } from './git.ts'
import type { ToolUse, TranscriptTurn } from './wire.ts'

/** How much of a tool_result leaves the machine in `verbose`, and nothing in `summary`. */
export type TranscriptDetail = 'summary' | 'verbose'

/**
 * An absent or unrecognised `transcriptDetail` IS `summary`: a typo in a
 * committed config file must never silently start shipping command output.
 */
export function readTranscriptDetail(value: unknown): TranscriptDetail {
  return value === 'verbose' ? 'verbose' : 'summary'
}

/**
 * The §2 opt-out, read with the same discipline as `readTranscriptDetail`: absent
 * is on, and the ONLY other value that keeps it on is `true`. `"false"`, `0`,
 * `"no"` and `null` all turn projection off, because `.switchboard/config.json` is
 * hand-edited committed JSON and the earlier `!== false` test read every one of
 * those as consent — a repo that believed it had opted out kept shipping full
 * projections. Both knobs now fail the same way: a value nobody recognises
 * discloses less than the author might have meant, never more.
 */
export function transcriptsEnabled(value: unknown): boolean {
  return value === undefined || value === true
}

export const TRANSCRIPT_TEXT_CAP = 1200
export const TRANSCRIPT_TARGET_CAP = 120
/**
 * The excerpt ceiling, the same 400 the hub and the board hold independently
 * (hub/src/transcripts.ts, hub/board/src/session.ts TOOL_EXCERPT_CAP). This one
 * is the first of the three and the only one on the machine that owns the data.
 */
export const TRANSCRIPT_EXCERPT_CAP = 400
/**
 * How many tool uses wait for their result at once. A `tool_result` block arrives
 * on the NEXT record (a `user` one), so the join is by `tool_use_id` across the
 * lines of one tail pass; parallel tool calls put several in flight at a time and
 * a bound keeps a malformed transcript from growing the map without limit.
 */
const EXCERPT_JOIN_MAX = 32

const ELISION = ' … '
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

/**
 * Cap an excerpt by eliding its MIDDLE — the head says what ran and the tail says
 * how it ended, and both are what an operator opened the panel for. Truncating the
 * tail instead would throw away the exit status of a long build every time.
 *
 * Copied from hub/board/src/session.ts rather than imported: the packages share no
 * code today and the CLI has zero runtime dependencies. The board re-caps whatever
 * arrives with its own copy, so the two agreeing is checked, not assumed.
 */
export function elideMiddle(text: string, cap: number = TRANSCRIPT_EXCERPT_CAP): string {
  if (text.length <= cap) return text
  const room = Math.max(0, cap - ELISION.length)
  const head = Math.ceil(room / 2)
  return text.slice(0, head) + ELISION + (room - head > 0 ? text.slice(text.length - (room - head)) : '')
}

/**
 * Invisible directional and formatting controls: the bidi embeddings, overrides
 * and isolates (U+202A–U+202E, U+2066–U+2069), the marks (U+200E, U+200F, U+061C),
 * the zero-width joiners and spaces (U+200B–U+200D, U+2060–U+2064) and the BOM.
 *
 * None of them is text anyone typed on purpose in this data, and every one changes
 * what a reader sees without changing what a comparison sees: a name ending
 * `safe.ts<U+202E>gnp.exe` renders as `safe.tsexe.png`. The board shows these
 * strings to a human deciding whether to let an agent keep going, and at view tier
 * that human may be reading a projector. Removed everywhere a borrowed string is
 * projected — text, target and excerpt alike — rather than only where a cleaner
 * already happened to exist.
 */
const FORMAT_CONTROLS = new RegExp('[\\u061C\\u200B-\\u200F\\u202A-\\u202E\\u2060-\\u2064\\u2066-\\u2069\\uFEFF]', 'g')

export function stripFormatControls(s: string): string {
  return s.replace(FORMAT_CONTROLS, '')
}

/** ANSI/VT escape runs: markup a terminal would have eaten, in output and in commands alike. */
const ANSI_RUNS = /\u001b\[[0-9;?]*[ -\/]*[@-~]|\u001b[@-Z\\-_]/g
/** Everything else in C0/C1 except tab and newline; a NUL or a bell is not text. */
const C0_C1_CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g

/**
 * A tool result is raw program output, so it arrives with whatever bytes the
 * command emitted. Strip the control characters a terminal would have consumed
 * (ANSI colour runs, carriage returns, NULs) before capping, so the panel shows
 * text rather than mojibake and the cap counts characters that will be displayed.
 */
export function excerptText(raw: string): string {
  const cleaned = stripFormatControls(raw)
    .replace(ANSI_RUNS, '')
    .replace(/\r\n?/g, '\n')
    .replace(C0_C1_CONTROLS, '')
  return elideMiddle(cleaned)
}

/**
 * A record's projection, plus what the verbose join needs and nothing more. In
 * `summary` the last two are always empty: no tool_result text is read, extracted
 * or held at all, so the privacy boundary is the same branch structure it was.
 */
export type ProjectedRecord = {
  turn: ProjectedTurn | null
  /** verbose only: the `tool_use_id` of each tool in `turn.tools`, same order. */
  toolUseIds: (string | undefined)[]
  /** verbose only: this record's tool_result payloads, already cleaned and capped. */
  results: { toolUseId: string; excerpt: string }[]
}

/**
 * A tool_result's `content` is either a string or an array of blocks (verified
 * against real transcripts, 2026-07-31: both shapes occur, alongside `image` and
 * `tool_reference` blocks). Only text blocks are read; every other kind — images
 * above all — is ignored entirely rather than described.
 */
function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue
    const b = block as Record<string, unknown>
    if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text)
  }
  return parts.join('\n')
}

/**
 * A target is one line of label on a board, so the controls a terminal would have
 * eaten are removed and a newline becomes a space: a command spanning several lines
 * must not be able to draw several lines in the panel, and the invisible
 * direction-changing controls must not be able to reorder the one it draws.
 */
function capTarget(s: string): string {
  const flat = stripFormatControls(s)
    .replace(ANSI_RUNS, '')
    // A label is one line: every whitespace run, newline included, becomes one space.
    .replace(/\s+/g, ' ')
    .replace(C0_C1_CONTROLS, '')
    .trim()
  return flat.length > TRANSCRIPT_TARGET_CAP ? flat.slice(0, TRANSCRIPT_TARGET_CAP) + '…' : flat
}

/**
 * Absolute paths inside a COMMAND, reduced exactly as a `file_path` is: repo-
 * relative when the path is in this clone, its basename when it is not. The file
 * branch has always done this and the command branch never did, which made the
 * stated boundary false — 71% of Bash targets in a 439-transcript sample carried a
 * `/Users/<name>/…` path, so the machine's directory layout was leaving the machine
 * on the majority of them.
 *
 * A URL is left whole: a path preceded by `:` or `/` is part of an authority or a
 * scheme, never a filesystem path, and mangling `https://host/a/b` would make the
 * command unreadable without protecting anything. `~/…` is left whole too — it
 * names no directory layout — and a bare `/` is not a path to scrub.
 */
export function scrubCommandPaths(command: string, root: string): string {
  return command.replace(/(?<![A-Za-z0-9._~:/-])\/[^\s'"`|;&<>()]+/g, (match) => {
    const rel = repoRelative(root, match)
    if (rel !== null) return rel
    const base = path.basename(match)
    return base.length > 0 ? base : match
  })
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
  // The same rule, applied to the paths inside a command line. What is left of the
  // command still ships verbatim (see the header): an argument that is a secret is
  // not distinguishable here from one that is not.
  if (typeof i.command === 'string' && i.command.length > 0) return capTarget(scrubCommandPaths(i.command, root))
  return undefined
}

const EMPTY_RECORD: ProjectedRecord = { turn: null, toolUseIds: [], results: [] }

/**
 * One JSONL line → one projected turn, or null for anything that produces no
 * turn: non-JSON fragments, record types other than user/assistant, and records
 * whose projection is empty (e.g. a tool_result-only user record).
 *
 * `detail` is `summary` unless a caller says otherwise, so every existing caller
 * keeps today's behaviour byte for byte. A verbose caller wanting the excerpts
 * uses projectTranscriptRecord (or tailTranscriptFile), because a tool_result
 * lands on a LATER line than the tool use it belongs to and one line alone can
 * never carry both.
 */
export function projectTranscriptLine(
  line: string,
  root: string,
  fallbackAt: number,
  detail: TranscriptDetail = 'summary',
): ProjectedTurn | null {
  return projectTranscriptRecord(line, root, fallbackAt, detail).turn
}

/** projectTranscriptLine plus the two things the verbose tool_use_id join needs. */
export function projectTranscriptRecord(
  line: string,
  root: string,
  fallbackAt: number,
  detail: TranscriptDetail = 'summary',
): ProjectedRecord {
  const trimmed = line.trim()
  if (trimmed === '') return EMPTY_RECORD
  let record: unknown
  try {
    record = JSON.parse(trimmed)
  } catch {
    return EMPTY_RECORD
  }
  if (typeof record === 'object' && record !== null) {
    return projectRecord(record as Record<string, unknown>, root, fallbackAt, detail)
  }
  return EMPTY_RECORD
}

function projectRecord(
  r: Record<string, unknown>,
  root: string,
  fallbackAt: number,
  detail: TranscriptDetail,
): ProjectedRecord {
  const role = r.type === 'user' ? ('user' as const) : r.type === 'assistant' ? ('assistant' as const) : null
  if (role === null) return EMPTY_RECORD
  const message = r.message
  if (typeof message !== 'object' || message === null) return EMPTY_RECORD
  const content = (message as Record<string, unknown>).content

  const textParts: string[] = []
  const tools: ToolUse[] = []
  const toolUseIds: (string | undefined)[] = []
  const results: { toolUseId: string; excerpt: string }[] = []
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
        // Positional, so the caller can pair a result with the tool it names.
        if (detail === 'verbose') toolUseIds.push(typeof b.id === 'string' ? b.id : undefined)
      } else if (detail === 'verbose' && b.type === 'tool_result' && typeof b.tool_use_id === 'string') {
        // The ONE thing verbose adds. Read, cleaned and capped here rather than
        // anywhere later: what the rest of this process can see of a tool result
        // is already ≤400 displayable characters.
        const excerpt = excerptText(toolResultText(b.content))
        // An empty disclosure would be a lie about there being output, so an
        // excerpt that is empty (or only whitespace) is no excerpt at all.
        if (excerpt.trim() !== '') results.push({ toolUseId: b.tool_use_id, excerpt })
      }
      // Every other block type — thinking, redacted_thinking, images, and
      // tool_result in summary — is dropped whole here. This branch structure IS
      // the privacy guarantee; a new kept kind must be an explicit case above.
    }
  }

  // Stripped before the cap, so the cap counts characters that will be displayed
  // and an invisible run cannot spend the budget of a turn's visible text.
  let text = stripFormatControls(textParts.join('\n')).trim()
  let truncated = false
  if (text.length > TRANSCRIPT_TEXT_CAP) {
    text = text.slice(0, TRANSCRIPT_TEXT_CAP) + '…'
    truncated = true
  }
  // A tool_result-only user record still produces no turn — the excerpt it
  // carries belongs to the assistant turn that used the tool, not to a turn of
  // its own — so its results ride out on a record with a null turn.
  if (text === '' && tools.length === 0) return { turn: null, toolUseIds: [], results }

  const at = typeof r.timestamp === 'string' ? Date.parse(r.timestamp) : NaN
  return {
    turn: {
      at: Number.isFinite(at) ? at : fallbackAt,
      role,
      text,
      tools,
      ...(truncated ? { truncated: true } : {}),
    },
    toolUseIds,
    results,
  }
}

/**
 * Tail the transcript from `state.offset`, consuming only complete lines — a
 * partial trailing line stays unconsumed until a later poll sees its newline.
 * Seq assignment is monotonic and deterministic over (state, file bytes), so
 * re-tailing the same bytes regenerates the same turns with the same seqs.
 *
 * In `verbose`, tool results are joined to their tool uses within this pass and
 * only within it. Nothing is held back to wait for a result: a turn withheld
 * until its result arrives is a turn that never arrives at all when the session
 * ends mid-tool, and no-loss beats a slightly fuller excerpt. In practice the
 * pump runs from PostToolUse, by which point the result is on disk, so the pass
 * that reads a tool use usually reads its result too.
 */
export function tailTranscriptFile(
  file: string,
  state: TailState,
  root: string,
  fallbackAt: number,
  detail: TranscriptDetail = 'summary',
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
  // verbose only: tool_use_id → the tool object already inside an emitted turn.
  // The turns of one pass are all still in hand when the pass ends, so attaching
  // an excerpt to an earlier turn is an ordinary mutation and needs no second
  // send. A result whose tool use was consumed by an EARLIER pass finds nothing
  // here and is dropped: that turn is already on the hub, and re-sending it under
  // its old seq would be ignored anyway (the hub keeps the first write).
  const awaitingResult = new Map<string, ToolUse>()
  for (const line of lines) {
    const projected = projectTranscriptRecord(line, root, fallbackAt, detail)
    if (projected.turn !== null) turns.push({ seq: ++seq, ...projected.turn })
    if (detail !== 'verbose') continue
    if (projected.turn !== null) {
      projected.turn.tools.forEach((tool, i) => {
        const id = projected.toolUseIds[i]
        if (id === undefined) return
        awaitingResult.set(id, tool)
        // Oldest out first: a transcript whose tool uses never get results must
        // not grow this map without bound.
        if (awaitingResult.size > EXCERPT_JOIN_MAX) {
          const oldest = awaitingResult.keys().next()
          if (!oldest.done) awaitingResult.delete(oldest.value)
        }
      })
    }
    for (const result of projected.results) {
      const tool = awaitingResult.get(result.toolUseId)
      if (tool === undefined) continue
      tool.excerpt = result.excerpt
      awaitingResult.delete(result.toolUseId)
    }
  }
  return { turns, state: { offset: offset + consumed.length, seq } }
}
