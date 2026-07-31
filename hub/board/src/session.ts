// The session panel's data model (docs/MULTIPLAYER.md §§1–3), kept pure — no React, no
// DOM, no ambient clock — so board.test.ts pins the transcript window, the prompt view
// and the tier resolution the way it pins graph.ts.
//
// The wire is the hub's, not a guess: turns match hub/src/transcripts.ts (ring fetch on
// panel open, then `event: turn` SSE frames with `?after=<seq>` replay), and operator
// prompts arrive inside the ordinary board snapshot (`HubState.prompts`), so a pending
// prompt flips to delivered by the same frame that moves everything else.

import type { OperatorPrompt } from '../../src/types.ts'

/** One projected conversation turn (MULTIPLAYER §2 wire shape, hub ⇄ board). */
export type TranscriptTurn = {
  /** Monotonic per session. */
  seq: number
  at: number
  role: 'user' | 'assistant'
  /** Capped hub-side; may end with '…'. */
  text: string
  tools: { name: string; target?: string }[]
  truncated?: boolean
}

/**
 * What the credential in the URL resolved to. `invalid` is its own state rather than
 * folding into `view`, because "this link carries no operator token" and "this link
 * carries a token the hub rejected" are different facts and the top bar states which.
 */
export type OperatorTier =
  | { kind: 'view' }
  | { kind: 'checking' }
  | { kind: 'control'; operator: string }
  | { kind: 'invalid' }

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
export function promptsFor(prompts: OperatorPrompt[], sessionId: string): OperatorPrompt[] {
  return prompts.filter((p) => p.sessionId === sessionId).sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
}

/** What the panel states beside a prompt row: queue position or the delivery that happened. */
export function promptStatusText(p: OperatorPrompt): string {
  if (!p.delivered) return 'pending — delivers at the next hook'
  return p.deliveredVia === 'stop_block' ? 'delivered at a turn boundary' : 'delivered as context'
}

/**
 * A tool use as a compact chip: the tool's name plus just enough of its target to say
 * what it touched. Paths keep their tail (the informative end); commands truncate.
 */
export function toolChip(tool: { name: string; target?: string }): { label: string; title: string } {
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
              (x): x is { name: string; target?: string } =>
                x !== null && typeof x === 'object' && typeof (x as { name?: unknown }).name === 'string',
            )
            .map((x) => ({ name: x.name, ...(typeof x.target === 'string' ? { target: x.target } : {}) }))
        : [],
      ...(t.truncated === true ? { truncated: true } : {}),
    })
  }
  return out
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
      return 'This link is view-only: it carries the board key and no operator token. The conversation, the prompt composer and the session controls unlock with one — switchboard-hub operator add <name> on the hub machine prints it, and it rides the URL hash as &op=<token>.'
  }
}

/** The one-line form for controls on task and path cards; the drawer carries the long form (controlGate). */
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
