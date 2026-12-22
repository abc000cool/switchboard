// The command palette's model: what an operator can jump to on this board, and how a
// typed query ranks it. Pure — a graph plus a sanitized snapshot in, ranked rows out, no
// React, no DOM, no ambient clock — so the ranking is checkable the way graph.ts is.
//
// Rows are built from the GRAPH rather than from the snapshot directly. A row therefore
// exists exactly when the node it focuses exists, and picking one can never focus
// something the map is not drawing.
//
// Matching is substring, not fuzzy. A person typing three letters at a wall wants the
// session whose name starts with them, not the file whose path happens to contain them in
// order; subsequence matching would put the second above the first often enough to make
// the top row untrustworthy, and an untrustworthy top row costs more than a missed match.

import type { BoardSnapshot } from '../../src/http/board.ts'
import type { Graph, NodeKind } from './graph.ts'

export type PaletteRow = {
  /** The graph node this row focuses — the same id `onFocus` takes everywhere else. */
  nodeId: string
  kind: NodeKind
  /** The line read first: a person's name, a task id, a file's tail. */
  label: string
  sub: string
  /** The node's own state word, so a row says whether what it points at is live. */
  badge: string
  color: string
  /**
   * Whether picking this row can be followed by typing at the agent. False for everything
   * that is not a session still in contact, so a row never offers a composer that will not
   * be there when the panel opens.
   */
  promptable: boolean
  /** Lowercased haystack: every word about this row a person might reach for. */
  terms: string
}

/** How many rows the palette holds at once; the query is how you reach the rest. */
export const PALETTE_ROWS = 12

/** Sessions before tasks before contracts before files, when the score cannot separate them. */
const KIND_RANK: Record<NodeKind, number> = { session: 0, task: 1, contract: 2, path: 3 }

/** Live things first inside a kind: a settled board is mostly history, and history is not what an operator is looking for. */
const LIVE_STATES: ReadonlySet<string> = new Set(['active', 'in_progress', 'blocked', 'proposed', 'changed', 'held'])

function joinTerms(parts: (string | null | undefined)[]): string {
  return parts
    .filter((p): p is string => typeof p === 'string' && p !== '')
    .join(' ')
    .toLowerCase()
}

export function paletteRows(graph: Graph, snapshot: BoardSnapshot): PaletteRow[] {
  const rows: PaletteRow[] = []
  for (const node of graph.nodes) {
    let terms = joinTerms([node.label, node.sub, node.refId, node.badge])
    let promptable = false
    if (node.kind === 'session') {
      const s = snapshot.sessions[node.refId]
      const task = s?.currentTaskId != null ? snapshot.tasks[s.currentTaskId] : undefined
      terms = joinTerms([terms, s?.machine, s?.agentKind, task?.id, task?.title])
      promptable = s !== undefined && s.status !== 'gone'
    } else if (node.kind === 'task') {
      const t = snapshot.tasks[node.refId]
      const claimant = t?.claimedBy != null ? snapshot.sessions[t.claimedBy] : undefined
      terms = joinTerms([terms, t?.area, t?.suggestedPaths.join(' '), claimant?.humanName])
    } else if (node.kind === 'path') {
      // The holder's name, so "maya" also finds the files Maya is holding.
      const holder = Object.values(snapshot.leases).find((l) => l.status === 'held' && l.paths.includes(node.refId))
      terms = joinTerms([terms, holder === undefined ? null : snapshot.sessions[holder.sessionId]?.humanName])
    } else {
      const c = snapshot.contracts[node.refId]
      terms = joinTerms([terms, c?.definedIn, c?.consumedBy.join(' ')])
    }
    rows.push({
      nodeId: node.id,
      kind: node.kind,
      label: node.label,
      sub: node.sub,
      badge: node.badge,
      color: node.color,
      promptable,
      terms,
    })
  }
  return rows
}

/**
 * How well one term matches one row, or null when it does not. The three bands are the
 * three ways a person means a query: the name they are typing, a word inside the name,
 * and a fact about the thing that is not its name at all.
 */
function termScore(row: PaletteRow, term: string): number | null {
  const label = row.label.toLowerCase()
  if (label.startsWith(term)) return 100
  const inLabel = label.indexOf(term)
  if (inLabel >= 0) return 70 - Math.min(inLabel, 20)
  const inTerms = row.terms.indexOf(term)
  if (inTerms >= 0) return 40 - Math.min(inTerms, 20)
  return null
}

/**
 * The rows a query selects, best first. Every whitespace-separated term must match
 * something — `maya cart` means both, which is how a person narrows two hits to one —
 * and the row's score is the weakest of its terms, so a row that only just qualifies on
 * one word does not ride in on another word's perfect match.
 */
export function rankRows(rows: readonly PaletteRow[], query: string): PaletteRow[] {
  const terms = query
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t !== '')
  const scored: { row: PaletteRow; score: number }[] = []
  for (const row of rows) {
    let score = Number.POSITIVE_INFINITY
    if (terms.length > 0) {
      for (const term of terms) {
        const s = termScore(row, term)
        if (s === null) {
          score = Number.NEGATIVE_INFINITY
          break
        }
        score = Math.min(score, s)
      }
      if (score === Number.NEGATIVE_INFINITY) continue
    } else {
      score = 0
    }
    scored.push({ row, score })
  }
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      KIND_RANK[a.row.kind] - KIND_RANK[b.row.kind] ||
      Number(LIVE_STATES.has(b.row.badge)) - Number(LIVE_STATES.has(a.row.badge)) ||
      a.row.label.localeCompare(b.row.label),
  )
  return scored.slice(0, PALETTE_ROWS).map((s) => s.row)
}

/**
 * Where the arrow keys land. Wraps at both ends, because a list of twelve is short enough
 * that walking off the bottom to reach the top is the shorter journey often enough.
 */
export function stepIndex(current: number, delta: number, count: number): number {
  if (count === 0) return 0
  return (((current + delta) % count) + count) % count
}
