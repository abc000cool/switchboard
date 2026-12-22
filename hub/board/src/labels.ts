// Screen-space placement for the graph surface: the node labels, and the floating card.
//
// One rule ties the two together — nothing is ever drawn on top of a node. A label that
// lands on a glyph is illegible; a *card* that lands on its own glyph is worse than
// illegible, because it swallows the clicks meant for the node underneath it.
//
// Positioning a label is easy; *placing* one is the job here. A force layout puts nodes
// wherever the physics leaves them, so a label anchored blindly under its node lands on a
// neighbour's glyph, on another label, or under a floating panel — which is exactly how a
// readable board turns into an illegible one. This module treats the label layer as a
// small packing problem: each node is tried in twelve directions at three distances, and a
// label is drawn only if some candidate is clear of every glyph, clear of every label
// already placed, and inside the area the panels leave. Nothing is ever drawn on top of
// something else. Node kinds are served in importance order, so when a neighbourhood is
// genuinely too crowded the thing that goes missing is a path tag, never a session.
//
// Pure: no DOM, no clock, no randomness. Text measurement arrives as a function so the
// browser can pass a canvas metric and a test can pass an exact one.

import type { GraphNode, NodeKind } from './graph.ts'

export type Rect = { x: number; y: number; w: number; h: number }

/** A node's footprint in screen space, as the label solver sees it. */
export type Disc = { id: string; x: number; y: number; r: number }

export type LabelMeasure = (text: string, font: string) => number

export type PlacedLabel = {
  node: GraphNode
  text: string
  /** The state word under the label; empty when the zoom cannot afford it. */
  badge: string
  box: Rect
  /** x of the text itself, consistent with `anchor`. */
  tx: number
  anchor: 'start' | 'middle' | 'end'
}

export const LABEL_FONT = '600 17px system-ui, -apple-system, "Segoe UI", sans-serif'
export const LABEL_MONO_FONT = '500 16px ui-monospace, "SF Mono", Menlo, Consolas, monospace'
export const BADGE_FONT = '16px system-ui, -apple-system, "Segoe UI", sans-serif'

export const LABEL_PAD_X = 9
export const LABEL_PAD_Y = 5
/** Baseline offset of the first line inside the box. */
export const LABEL_ASCENT = 16
/** Baseline-to-baseline distance between the label and its state word. */
export const LABEL_LINE = 20

/** Below this zoom a path node is a glyph only; its label would cost more than it says. */
export const PATH_LABEL_ZOOM = 0.82
/** Below this zoom the state word is dropped and the glyph alone carries state. */
export const BADGE_ZOOM = 0.7
/** Below this zoom path nodes lose their directory segment and their state word. */
export const PATH_DETAIL_ZOOM = 1.05

// Zoom is not the only way a board gets crowded: opening three panels on a 1280 projector
// leaves the graph a 430px column, and the fit answers by keeping the *zoom* near 1 while
// the pixels per node collapse. These two thresholds read that second kind of pressure —
// the screen area each node actually has — and spend it on names before state words, and
// on sessions and tasks before path tags.

/** Pixels of side length per node below which the state word under a label is dropped. */
export const BADGE_ROOM_PX = 168
/** ...and below which a path tag goes unlabelled unless it is held or pointed at. */
export const PATH_ROOM_PX = 148

/** Placement order: whoever goes first gets the clear ground. */
const KIND_RANK: Record<NodeKind, number> = { session: 0, task: 1, contract: 2, path: 3 }

/** Twelve directions ordered outward from straight-down: a label under its node reads as
 *  belonging to it, and each fallback is the smallest departure from that still available. */
const DIR_DEGREES = [0, 30, -30, 60, -60, 90, -90, 120, -120, 150, -150, 180]
const DIRS: { dx: number; dy: number }[] = DIR_DEGREES.map((deg) => {
  const r = (deg * Math.PI) / 180
  return { dx: Math.sin(r), dy: Math.cos(r) }
})
const GAPS = [11, 30, 56]
/**
 * One further ring, offered only to the kinds whose label the board promises never to
 * drop. Twelve sessions on a 1280 projector can box each other in so completely that
 * every one of the 36 near candidates lands on a glyph, and a human whose name is missing
 * from the map is a worse outcome than a name sitting further out — the graph surface
 * draws a leader line to anything placed past its nearest ring, so the ownership is still
 * unambiguous. Path tags take the drop instead; that is what a crowd is supposed to cost.
 */
const FAR_GAP = 96
/**
 * And one ring further still, for sessions alone. Twelve people on a 1280 projector can
 * box a disc in so completely that all sixty candidates inside FAR_GAP land on a glyph,
 * and the name that then goes missing is a person's. A session is the only kind whose
 * label is worth putting this far out, because it is the only kind whose absence a room
 * would notice; the leader line is what keeps it attached to its disc.
 */
const FURTHEST_GAP = 150
/**
 * Rings tried, nearest first: everything gets GAPS, sessions and tasks get FAR_GAP as
 * well, and a session alone gets FURTHEST_GAP after that. A path tag takes the drop
 * instead; that is what a crowd is supposed to cost.
 */
function gapsFor(kind: NodeKind): number[] {
  if (kind === 'session') return [...GAPS, FAR_GAP, FURTHEST_GAP]
  return KIND_RANK[kind] <= 1 ? [...GAPS, FAR_GAP] : GAPS
}

/** Any one of these three is fatal, so a candidate carrying one is never drawn: a label on
 *  a glyph, a label on another label, and a label under a panel are all illegible. */
const HARD_PENALTY = 1000
const DISC_PENALTY = 4000
const LABEL_PENALTY = 2000
const OUTSIDE_PENALTY = 1000

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v
}

/** Two label boxes this close read as one block of text, so they count as overlapping. */
const LABEL_GAP_PX = 3

export function rectsOverlap(a: Rect, b: Rect): boolean {
  return (
    a.x < b.x + b.w + LABEL_GAP_PX &&
    b.x < a.x + a.w + LABEL_GAP_PX &&
    a.y < b.y + b.h + LABEL_GAP_PX &&
    b.y < a.y + a.h + LABEL_GAP_PX
  )
}

export function rectHitsDisc(r: Rect, d: Disc): boolean {
  const cx = clamp(d.x, r.x, r.x + r.w)
  const cy = clamp(d.y, r.y, r.y + r.h)
  return Math.hypot(d.x - cx, d.y - cy) < d.r
}

/** Cell side of the broad phase below, in screen pixels — wider than a label box, so an
 *  ordinary query touches four cells. */
const GRID_CELL = 160
/** Cell coordinates fold into this range, so a node parked far off-screen by a pan costs
 *  one crowded edge cell rather than a walk across everything between here and there. */
const GRID_SPAN = 2048

function cellIndex(v: number): number {
  return clamp(Math.floor(v / GRID_CELL), -GRID_SPAN, GRID_SPAN - 1)
}

function cellKey(cx: number, cy: number): number {
  return (cx + GRID_SPAN) * (GRID_SPAN * 2) + (cy + GRID_SPAN)
}

/**
 * Broad phase over screen space, for the search below.
 *
 * A candidate box is the size of a label and sits within a couple of node radii of its own
 * node, so on a sixty-session board all but a handful of the glyphs and already-placed
 * labels are far too distant to touch it. Asking the exact tests about every one of them,
 * for every one of the sixty candidates a boxed-in node tries, is what made this module
 * the most expensive thing in a frame. The grid answers "which ones are even close"; the
 * exact tests are unchanged and still decide.
 */
function spatialIndex<T>() {
  const cells = new Map<number, T[]>()
  /** Every cell the rectangle touches, until `visit` says it has seen enough. */
  const walk = (x0: number, y0: number, x1: number, y1: number, visit: (key: number) => boolean): void => {
    const cxEnd = cellIndex(x1)
    const cyEnd = cellIndex(y1)
    for (let cx = cellIndex(x0); cx <= cxEnd; cx += 1) {
      for (let cy = cellIndex(y0); cy <= cyEnd; cy += 1) if (visit(cellKey(cx, cy))) return
    }
  }
  return {
    add(x0: number, y0: number, x1: number, y1: number, item: T): void {
      walk(x0, y0, x1, y1, (key) => {
        const bucket = cells.get(key)
        if (bucket === undefined) cells.set(key, [item])
        else bucket.push(item)
        return false
      })
    },
    /** True as soon as one item near this rectangle satisfies `hit`. */
    any(x0: number, y0: number, x1: number, y1: number, hit: (item: T) => boolean): boolean {
      let found = false
      walk(x0, y0, x1, y1, (key) => {
        const bucket = cells.get(key)
        if (bucket === undefined) return false
        for (const item of bucket) {
          if (!hit(item)) continue
          found = true
          return true
        }
        return false
      })
      return found
    },
  }
}

/** Gap between a node's edge and the card beside it. */
export const CARD_GAP = 20
/** Clearance the card keeps from the viewport edges. */
export const CARD_MARGIN = 10
/** The card floats over the graph but never over the rail — those toggles stay reachable. */
export const CARD_TOP_MARGIN = 60

export type CardPlacement = { left: number; top: number; side: 'left' | 'right' }

/**
 * Where the floating node card sits, in screen pixels.
 *
 * The card clears the node's *edges*, never its centre. Flipping against the centre put a
 * left-flipped card on top of the very glyph it described — so the card covered the node,
 * and every later click meant for that node landed on the card body instead. The side with
 * room wins; when the card fits on neither side (a card wider than the space beside it)
 * the roomier side is used and the clamp keeps it on screen, because half a card off the
 * edge of the projector is worse than an overlap.
 */
export function placeCard(input: {
  /** Node centre and node radius, all in screen pixels. */
  sx: number
  sy: number
  sr: number
  w: number
  h: number
  viewport: { w: number; h: number }
}): CardPlacement {
  const { sx, sy, sr, w, h, viewport } = input
  const roomRight = viewport.w - CARD_MARGIN - (sx + sr + CARD_GAP)
  const roomLeft = sx - sr - CARD_GAP - CARD_MARGIN
  const side: 'left' | 'right' = roomRight >= w || roomRight >= roomLeft ? 'right' : 'left'
  const raw = side === 'right' ? sx + sr + CARD_GAP : sx - sr - CARD_GAP - w
  const left = clamp(raw, CARD_MARGIN, Math.max(CARD_MARGIN, viewport.w - w - CARD_MARGIN))
  const top = clamp(sy - h / 2, CARD_TOP_MARGIN, Math.max(CARD_TOP_MARGIN, viewport.h - h - CARD_MARGIN))
  return { left, top, side }
}

function rectInside(r: Rect, area: Rect): boolean {
  return r.x >= area.x && r.y >= area.y && r.x + r.w <= area.x + area.w && r.y + r.h <= area.y + area.h
}

function ellipsize(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

/** The basename alone once a two-segment path would be more pixels than information. */
export function labelText(node: GraphNode, k: number): string {
  if (node.kind !== 'path') return ellipsize(node.label, 26)
  if (k >= PATH_DETAIL_ZOOM) return ellipsize(node.label, 24)
  const slash = node.label.lastIndexOf('/')
  return ellipsize(slash === -1 ? node.label : node.label.slice(slash + 1), 20)
}

/**
 * Lay out the label of every node that can have one, in screen space.
 *
 * Two thresholds decide *what* a label says (zoom, and screen area per node); the search
 * decides *where* it goes, and refuses to place it at all rather than place it illegibly.
 * Deterministic for a given input — the same board always labels itself the same way.
 */
export type PlaceLabelsInput = {
  nodes: GraphNode[]
  /** Screen position of each node centre, by node id. */
  pos: Map<string, { x: number; y: number }>
  discs: Disc[]
  /** Camera zoom; labels are screen-sized, so this only decides how much detail fits. */
  k: number
  /** The rectangle labels are allowed to occupy — the viewport minus the open panels. */
  area: Rect
  /** Nodes the human is pointing at or focused on: their labels are never dropped for zoom. */
  keepIds: ReadonlySet<string>
  measure: LabelMeasure
}

export function placeLabels(input: PlaceLabelsInput): PlacedLabel[] {
  const { nodes, pos, discs, k, area, keepIds, measure } = input
  const ordered = nodes
    .slice()
    .sort((a, b) => KIND_RANK[a.kind] - KIND_RANK[b.kind] || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const placed: PlacedLabel[] = []
  const discIndex = spatialIndex<Disc>()
  for (const d of discs) discIndex.add(d.x - d.r, d.y - d.r, d.x + d.r, d.y + d.r, d)
  const boxIndex = spatialIndex<Rect>()
  const room = Math.sqrt((area.w * area.h) / Math.max(1, nodes.length))
  const roomForBadges = room >= BADGE_ROOM_PX
  const roomForPaths = room >= PATH_ROOM_PX

  for (const node of ordered) {
    const p = pos.get(node.id)
    if (!p) continue
    const kept = keepIds.has(node.id)
    if (node.kind === 'path' && !kept && !roomForPaths && node.state !== 'held') continue
    if (node.kind === 'path' && !kept && k < PATH_LABEL_ZOOM && node.state !== 'held') continue

    const text = labelText(node, k)
    const quiet = node.kind === 'path' && k < PATH_DETAIL_ZOOM && !kept
    const badge = k < BADGE_ZOOM || quiet || !roomForBadges ? '' : node.badge
    const font = node.kind === 'path' ? LABEL_MONO_FONT : LABEL_FONT
    const w = Math.max(measure(text, font), badge === '' ? 0 : measure(badge, BADGE_FONT)) + LABEL_PAD_X * 2
    const h = LABEL_PAD_Y * 2 + (badge === '' ? LABEL_ASCENT + 4 : LABEL_ASCENT + 4 + LABEL_LINE)
    const rs = node.radius * k

    let best: { box: Rect; anchor: PlacedLabel['anchor']; tx: number; score: number } | null = null
    const gaps = gapsFor(node.kind)
    for (let gi = 0; gi < gaps.length; gi += 1) {
      const gap = gaps[gi] as number
      for (let i = 0; i < DIRS.length; i += 1) {
        const dir = DIRS[i] as { dx: number; dy: number }
        const ax = p.x + dir.dx * (rs + gap)
        const ay = p.y + dir.dy * (rs + gap)
        const box: Rect = {
          x: dir.dx > 0.3 ? ax : dir.dx < -0.3 ? ax - w : ax - w / 2,
          y: dir.dy > 0.3 ? ay : dir.dy < -0.3 ? ay - h : ay - h / 2,
          w,
          h,
        }
        const anchor: PlacedLabel['anchor'] = dir.dx > 0.3 ? 'start' : dir.dx < -0.3 ? 'end' : 'middle'
        let score = i + gi * 20
        if (!rectInside(box, area)) score += OUTSIDE_PENALTY
        // One of these is already fatal — a candidate carrying any of them scores past
        // HARD_PENALTY and is never drawn — so the search stops at the first rather than
        // totting up how badly a candidate lost. The query is the box plus the gap two
        // boxes are allowed to read across, so the broad phase can only ever hand back
        // more than the exact tests need, never less.
        const qx0 = box.x - LABEL_GAP_PX
        const qy0 = box.y - LABEL_GAP_PX
        const qx1 = box.x + w + LABEL_GAP_PX
        const qy1 = box.y + h + LABEL_GAP_PX
        if (score < HARD_PENALTY && boxIndex.any(qx0, qy0, qx1, qy1, (other) => rectsOverlap(box, other))) {
          score += LABEL_PENALTY
        }
        if (
          score < HARD_PENALTY &&
          discIndex.any(qx0, qy0, qx1, qy1, (d) => d.id !== node.id && rectHitsDisc(box, d))
        ) {
          score += DISC_PENALTY
        }
        if (best === null || score < best.score) {
          const tx =
            anchor === 'start' ? box.x + LABEL_PAD_X : anchor === 'end' ? box.x + w - LABEL_PAD_X : box.x + w / 2
          best = { box, anchor, tx, score }
        }
        if (score === 0) break
      }
      if (best !== null && best.score < HARD_PENALTY) break
    }
    // No direction was clear. Drawing it anyway is the defect this module exists to stop,
    // so the label is simply not drawn — the glyph, its colour and its hover card still
    // say everything, and the labels that remain stay readable.
    if (best === null || best.score >= HARD_PENALTY) continue
    placed.push({ node, text, badge, box: best.box, tx: best.tx, anchor: best.anchor })
    boxIndex.add(best.box.x, best.box.y, best.box.x + best.box.w, best.box.y + best.box.h, best.box)
  }
  return placed
}
