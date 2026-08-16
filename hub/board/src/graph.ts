// The board's node map, derived. `buildGraph` is pure — a sanitized snapshot plus the
// hub-clock estimate in, {nodes, edges} out. No React, no DOM, no ambient clock: lease
// expiry and conflict recency are compared against the `nowSrv` parameter, so the same
// snapshot always yields the same graph and the whole model is unit-testable.

import type { BoardSnapshot } from '../../src/http/board.ts'
import type { Notice } from '../../src/types.ts'

export type NodeKind = 'session' | 'task' | 'contract' | 'path'

/** Shape carries kind, badge text carries state — state is never conveyed by color alone (§24). */
export type NodeShape = 'disc' | 'square' | 'diamond' | 'tag'

export type EdgeKind = 'claims' | 'depends' | 'holds' | 'defines' | 'consumes' | 'conflict'

/** A conflict edge is transient: it lives this long after the notice that named the pair. */
export const CONFLICT_WINDOW_MS = 25_000

export const FALLBACK_COLOR = '#8f8f8f'
export const CONTRACT_COLOR = '#3dc8f5'
export const PATH_COLOR = '#8fa8b8'
export const CONFLICT_COLOR = '#ff5c5c'
export const TASK_IDLE_COLOR = '#8f8f8f'

export type GraphNode = {
  /** Kind-prefixed and unique across the whole graph; also the layout body key. */
  id: string
  kind: NodeKind
  /** Domain id: session id, task id, contract id, or the repo-relative path itself. */
  refId: string
  label: string
  /** Second line under the label; empty when the kind has none. */
  sub: string
  color: string
  shape: NodeShape
  /** Layout + draw radius in world units. */
  radius: number
  /** Machine-readable state token: session status, task status, contract lifecycle, held/free. */
  state: string
  /** Short word drawn on the node so state survives a colorblind projector. */
  badge: string
  /**
   * Ring pulses. Exactly two things on this map move on their own: a session that is
   * live, and a task that is running. Motion is the board's scarcest signal — a room
   * reads three pulses and looks; it reads eleven and looks away — so every other state
   * (a proposal awaiting agreement, a done task, a free path) is carried by shape, badge
   * word and weight alone, and the only other thing in motion is a conflict edge.
   */
  pulse: boolean
  /** Quiet but present: idle/stale session, done task, implemented contract, free path. */
  dim: boolean
  /** Gone session: outline only. */
  ghost: boolean
  /**
   * Path nodes only: the holding lease carries overlap entries (the advisory ladder,
   * hub/src/fastpath.ts) — a second session has been editing under it. Drawn as a
   * dashed second outline, static: shape rather than color (§24), and no motion,
   * because a recorded overlap is a state, not an event. Absent means false.
   */
  coEdited?: boolean
}

export type GraphEdge = {
  id: string
  kind: EdgeKind
  source: string
  target: string
  /** Spring rest length in world units. */
  length: number
  /** Dashes march along the edge while true. */
  flow: boolean
  /** Arrowhead at the target end. */
  directed: boolean
  label: string
}

export type Graph = { nodes: GraphNode[]; edges: GraphEdge[] }

export function sessionNodeId(sessionId: string): string {
  return `s:${sessionId}`
}
export function taskNodeId(taskId: string): string {
  return `t:${taskId}`
}
export function contractNodeId(contractId: string): string {
  return `c:${contractId}`
}
export function pathNodeId(repoPath: string): string {
  return `p:${repoPath}`
}

function shortPath(repoPath: string): string {
  const parts = repoPath.split('/')
  const tail = parts.slice(-2).join('/')
  return tail.length > 0 ? tail : repoPath
}

function heldLeases(snapshot: BoardSnapshot, nowSrv: number) {
  return Object.keys(snapshot.leases)
    .sort()
    .map((id) => snapshot.leases[id])
    .filter((l): l is NonNullable<typeof l> => l !== undefined && l.status === 'held' && l.expiresAt > nowSrv)
}

/** Who currently holds `repoPath`, ignoring `exceptSessionId`. */
function holderOf(snapshot: BoardSnapshot, repoPath: string, nowSrv: number, exceptSessionId?: string): string | null {
  for (const lease of heldLeases(snapshot, nowSrv)) {
    if (lease.sessionId === exceptSessionId) continue
    if (lease.paths.includes(repoPath)) return lease.sessionId
  }
  return null
}

function knownSession(snapshot: BoardSnapshot, id: string | undefined): string | null {
  return id !== undefined && snapshot.sessions[id] !== undefined ? id : null
}

/**
 * The two sessions a conflict notice names. `semantic_conflict` addresses one session and
 * points at the other; `overlap_denied` is addressed to the dashboard and names only the
 * denied session, so the second party is resolved from whoever leases the denied path.
 */
export function conflictPair(
  snapshot: BoardSnapshot,
  notice: Notice,
  nowSrv: number,
): { a: string; b: string } | null {
  if (notice.kind !== 'semantic_conflict' && notice.kind !== 'overlap_denied') return null
  if (nowSrv - notice.at > CONFLICT_WINDOW_MS) return null
  const a = knownSession(snapshot, notice.relatedSessionId)
  if (a === null) return null
  let b = knownSession(snapshot, notice.toSessionId)
  if (b === null) {
    for (const p of notice.relatedPaths ?? []) {
      b = holderOf(snapshot, p, nowSrv, a)
      if (b !== null) break
    }
  }
  if (b === null || b === a) return null
  return a < b ? { a, b } : { a: b, b: a }
}

export function buildGraph(snapshot: BoardSnapshot, nowSrv: number): Graph {
  const nodes: GraphNode[] = []
  const edges: GraphEdge[] = []
  const pathNodes = new Map<string, GraphNode>()

  const sessionColor = (id: string | null | undefined): string =>
    (id !== null && id !== undefined ? snapshot.sessions[id]?.color : undefined) ?? FALLBACK_COLOR

  // ---- sessions ----
  for (const id of Object.keys(snapshot.sessions).sort()) {
    const s = snapshot.sessions[id]
    if (!s) continue
    nodes.push({
      id: sessionNodeId(id),
      kind: 'session',
      refId: id,
      label: s.humanName,
      sub: `${s.machine} · ${s.agentKind}`,
      color: s.color,
      shape: 'disc',
      radius: 34,
      state: s.status,
      badge: s.status,
      pulse: s.status === 'active',
      dim: s.status === 'idle' || s.status === 'stale',
      ghost: s.status === 'gone',
    })
  }

  // ---- tasks ----
  for (const id of Object.keys(snapshot.tasks).sort()) {
    const t = snapshot.tasks[id]
    if (!t) continue
    nodes.push({
      id: taskNodeId(id),
      kind: 'task',
      refId: id,
      label: t.id,
      sub: t.title,
      color: t.claimedBy !== null ? sessionColor(t.claimedBy) : TASK_IDLE_COLOR,
      shape: 'square',
      radius: 25,
      state: t.status,
      badge: t.status === 'in_progress' ? 'in progress' : t.status,
      pulse: t.status === 'in_progress',
      dim: t.status === 'done',
      ghost: false,
    })
    if (t.claimedBy !== null && snapshot.sessions[t.claimedBy] !== undefined) {
      edges.push({
        id: `claims:${t.claimedBy}:${id}`,
        kind: 'claims',
        source: sessionNodeId(t.claimedBy),
        target: taskNodeId(id),
        // Shorter than `depends`, so a person sits nearer the task in their hands than
        // two tasks sit to each other — but deliberately not down at the separation the
        // collision solver enforces (56 + 45 + 16). Pulling it that tight was tried and
        // reverted: on a twelve-session board it closed the gap the label solver needs,
        // and a human whose name is missing from the map costs more than a slightly
        // looser pairing. The claim reads by weight (its edge is the brightest on the
        // board and marches while the task runs), not by crushing the layout.
        length: 135,
        flow: t.status === 'in_progress',
        directed: false,
        label: 'claimed',
      })
    }
    for (const dep of t.dependsOn) {
      edges.push({
        id: `depends:${dep}:${id}`,
        kind: 'depends',
        source: taskNodeId(dep),
        target: taskNodeId(id),
        length: 165,
        flow: false,
        directed: true,
        label: 'depends on',
      })
    }
  }

  // ---- paths ----
  // A path node exists when a live lease holds it, and when a contract is defined in or
  // consumed from it — the second case is what gives the define/consume edges endpoints.
  const addPath = (repoPath: string, holderId: string | null): GraphNode => {
    const existing = pathNodes.get(repoPath)
    if (existing) {
      if (holderId !== null && existing.state !== 'held') {
        existing.state = 'held'
        existing.badge = 'held'
        existing.color = sessionColor(holderId)
        existing.dim = false
      }
      return existing
    }
    const node: GraphNode = {
      id: pathNodeId(repoPath),
      kind: 'path',
      refId: repoPath,
      label: shortPath(repoPath),
      sub: repoPath,
      color: holderId !== null ? sessionColor(holderId) : PATH_COLOR,
      shape: 'tag',
      radius: 14,
      state: holderId !== null ? 'held' : 'free',
      badge: holderId !== null ? 'held' : 'free',
      pulse: false,
      dim: holderId === null,
      ghost: false,
    }
    pathNodes.set(repoPath, node)
    nodes.push(node)
    return node
  }

  for (const lease of heldLeases(snapshot, nowSrv)) {
    if (snapshot.sessions[lease.sessionId] === undefined) continue
    // The ledger is per lease, so every path the lease holds carries the mark — the
    // record does not say which of them the overlapper touched, and the card on the
    // node says exactly that ("under the lease that holds this file").
    const coEdited = (lease.overlaps?.length ?? 0) > 0
    for (const p of lease.paths) {
      const pathNode = addPath(p, lease.sessionId)
      if (coEdited) pathNode.coEdited = true
      edges.push({
        id: `holds:${lease.id}:${p}`,
        kind: 'holds',
        source: sessionNodeId(lease.sessionId),
        target: pathNodeId(p),
        length: 95,
        flow: false,
        directed: false,
        label: 'holds lease',
      })
    }
  }

  // ---- contracts ----
  for (const id of Object.keys(snapshot.contracts).sort()) {
    const c = snapshot.contracts[id]
    if (!c) continue
    nodes.push({
      id: contractNodeId(id),
      kind: 'contract',
      refId: id,
      label: c.name,
      sub: `${c.kind} v${c.version}`,
      color: CONTRACT_COLOR,
      shape: 'diamond',
      radius: 23,
      state: c.lifecycle,
      badge: c.lifecycle,
      // A proposal is a state, not an event: it can sit open for its whole settling
      // window, and a diamond that pulses for ninety seconds is decoration competing
      // with the sessions and tasks that are actually moving. The hollow diamond, the
      // `proposed` badge and the flash when it opens carry it.
      pulse: false,
      dim: c.lifecycle === 'implemented',
      ghost: false,
    })
    addPath(c.definedIn, holderOf(snapshot, c.definedIn, nowSrv))
    edges.push({
      id: `defines:${id}`,
      kind: 'defines',
      source: contractNodeId(id),
      target: pathNodeId(c.definedIn),
      length: 115,
      flow: false,
      directed: true,
      label: 'defined in',
    })
    for (const consumer of c.consumedBy) {
      addPath(consumer, holderOf(snapshot, consumer, nowSrv))
      edges.push({
        id: `consumes:${id}:${consumer}`,
        kind: 'consumes',
        source: contractNodeId(id),
        target: pathNodeId(consumer),
        length: 140,
        flow: false,
        directed: true,
        label: 'consumed by',
      })
    }
  }

  // ---- transient conflicts ----
  const seenPairs = new Set<string>()
  for (const notice of snapshot.notices.slice().sort((x, y) => y.at - x.at)) {
    const pair = conflictPair(snapshot, notice, nowSrv)
    if (!pair) continue
    const key = `${pair.a}|${pair.b}`
    if (seenPairs.has(key)) continue
    seenPairs.add(key)
    edges.push({
      id: `conflict:${key}`,
      kind: 'conflict',
      source: sessionNodeId(pair.a),
      target: sessionNodeId(pair.b),
      length: 230,
      flow: true,
      directed: false,
      label: notice.kind.replace(/_/g, ' '),
    })
  }

  const ids = new Set(nodes.map((n) => n.id))
  return { nodes, edges: edges.filter((e) => ids.has(e.source) && ids.has(e.target)) }
}

/**
 * The next moment this snapshot's graph changes on the clock alone, or null when it never
 * does. Only two things here age: a held lease reaches its expiry, and a conflict edge
 * reaches the end of its window. Both are known in advance, so a caller can sleep until
 * exactly then rather than rebuilding once a second to find out that nothing moved.
 * Always strictly after `nowSrv`, which is what makes sleeping on it terminate.
 */
export function nextGraphChangeAt(snapshot: BoardSnapshot, nowSrv: number): number | null {
  let soonest: number | null = null
  const consider = (at: number): void => {
    if (at > nowSrv && (soonest === null || at < soonest)) soonest = at
  }
  for (const lease of Object.values(snapshot.leases)) if (lease.status === 'held') consider(lease.expiresAt)
  for (const notice of snapshot.notices) {
    if (notice.kind === 'semantic_conflict' || notice.kind === 'overlap_denied') {
      consider(notice.at + CONFLICT_WINDOW_MS)
    }
  }
  return soonest
}

/** Node ids one hop from `nodeId`, including itself — the focus dimming set. */
export function neighborhood(graph: Graph, nodeId: string): Set<string> {
  const out = new Set<string>([nodeId])
  for (const e of graph.edges) {
    if (e.source === nodeId) out.add(e.target)
    else if (e.target === nodeId) out.add(e.source)
  }
  return out
}
