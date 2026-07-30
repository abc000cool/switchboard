// The graph surface: an Obsidian-style force-directed map of the hub's live state.
//
// The frame loop is the CPU contract. requestAnimationFrame only runs while the layout is
// still moving or a pointer is dragging; once mean kinetic energy drops under the config's
// sleepEnergy — or the annealing alpha reaches ALPHA_MIN, whichever comes first — it stops
// scheduling frames entirely and a settled board costs nothing. New snapshot data, a drag,
// or a pin release wakes it again. Pulses and edge flow are CSS animations, so they keep
// moving while the simulation sleeps.
//
// Two coordinate spaces: node glyphs and edges live inside the camera transform (they
// zoom like a map); labels are placed in screen space at a fixed pixel size so they stay
// legible on a projector at any zoom. Labels are laid out, not just positioned — see
// `placeLabels`, which refuses to draw a label on top of a node.
//
// The panels float over this surface rather than beside it, so the graph's usable area is
// the viewport minus the `insets` the caller measured from the open panels; both the
// force field and the camera fit are sized to that rectangle.

import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent } from 'react'
import { neighborhood, type EdgeKind, type Graph, type GraphNode, type NodeKind } from '../graph.ts'
import {
  ALPHA_MIN,
  MAX_STEP_S,
  boundsOf,
  coolAlpha,
  layoutFor,
  makeBody,
  stepLayout,
  type Body,
  type Layout,
  type Spring,
} from '../physics.ts'
import type { BoardSnapshot } from '../model.ts'
import { FloatingCard } from './card.tsx'

const MIN_ZOOM = 0.25
const MAX_ZOOM = 3.2
const LABEL_ZOOM = 0.45
/** Below this zoom a path node is a glyph only; its label would cost more than it says. */
const PATH_LABEL_ZOOM = 0.82
/** Below this zoom the state word under a label is dropped and the glyph carries state. */
const BADGE_ZOOM = 0.7
const CLICK_SLOP_PX = 4
const FIT_PAD = 30
/** Resizing re-seeds the force field, so the target area is quantised to avoid churn. */
const AREA_QUANTUM = 48

const MASS: Record<NodeKind, number> = { session: 2.6, task: 1.5, contract: 1.3, path: 0.7 }
/** Collision radius = glyph radius + room for the label that hangs off it. */
const COLLIDE_PAD: Record<NodeKind, number> = { session: 22, task: 20, contract: 20, path: 16 }
const STIFFNESS: Record<EdgeKind, number> = {
  claims: 1,
  depends: 0.8,
  holds: 1.25,
  defines: 0.9,
  consumes: 0.5,
  conflict: 0.25,
}

/** Placement order: whoever goes first gets the clear ground. */
const KIND_RANK: Record<NodeKind, number> = { session: 0, task: 1, contract: 2, path: 3 }

export type Insets = { left: number; right: number; top: number; bottom: number }

type Camera = { cx: number; cy: number; k: number }
type Rect = { x: number; y: number; w: number; h: number }

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v
}

function graphSignature(graph: Graph): string {
  return `${graph.nodes.map((n) => n.id).join(',')}|${graph.edges.map((e) => e.id).join(',')}`
}

// ---- label typography and measurement ----

const LABEL_FONT = '600 17px system-ui, -apple-system, "Segoe UI", sans-serif'
const LABEL_MONO_FONT = '500 16px ui-monospace, "SF Mono", Menlo, Consolas, monospace'
const BADGE_FONT = '16px system-ui, -apple-system, "Segoe UI", sans-serif'
const LABEL_PAD_X = 9
const LABEL_PAD_Y = 5
const LABEL_ASCENT = 16
const LABEL_LINE = 20

let measureCtx: CanvasRenderingContext2D | null = null
const textWidths = new Map<string, number>()

/** Real text widths — a label box guessed from character counts would still collide. */
function textWidth(text: string, font: string): number {
  const key = `${font}|${text}`
  const cached = textWidths.get(key)
  if (cached !== undefined) return cached
  if (measureCtx === null) measureCtx = document.createElement('canvas').getContext('2d')
  let w = text.length * 8.6
  if (measureCtx) {
    measureCtx.font = font
    w = measureCtx.measureText(text).width
  }
  textWidths.set(key, w)
  return w
}

function ellipsize(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

/** The basename alone once a two-segment path would be more pixels than information. */
function shorten(node: GraphNode, k: number): string {
  if (node.kind !== 'path') return ellipsize(node.label, 26)
  if (k >= 1.05) return ellipsize(node.label, 24)
  const slash = node.label.lastIndexOf('/')
  return ellipsize(slash === -1 ? node.label : node.label.slice(slash + 1), 20)
}

type Disc = { id: string; x: number; y: number; r: number }

export type PlacedLabel = {
  node: GraphNode
  text: string
  badge: string
  box: Rect
  /** Where the text itself anchors inside the box. */
  tx: number
  anchor: 'start' | 'middle' | 'end'
}

/** Eight directions, nearest ring first: below reads best, so it is tried first. */
const DIRS: { dx: number; dy: number }[] = [
  { dx: 0, dy: 1 },
  { dx: 0, dy: -1 },
  { dx: 1, dy: 0 },
  { dx: -1, dy: 0 },
  { dx: 0.72, dy: 0.72 },
  { dx: -0.72, dy: 0.72 },
  { dx: 0.72, dy: -0.72 },
  { dx: -0.72, dy: -0.72 },
]
const GAPS = [11, 38]

function rectsOverlap(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.w + 3 && b.x < a.x + a.w + 3 && a.y < b.y + b.h + 3 && b.y < a.y + a.h + 3
}

function rectHitsDisc(r: Rect, d: Disc): boolean {
  const cx = clamp(d.x, r.x, r.x + r.w)
  const cy = clamp(d.y, r.y, r.y + r.h)
  return Math.hypot(d.x - cx, d.y - cy) < d.r
}

function rectInside(r: Rect, area: Rect): boolean {
  return r.x >= area.x && r.y >= area.y && r.x + r.w <= area.x + area.w && r.y + r.h <= area.y + area.h
}

/**
 * Screen-space label layout. Sessions and tasks are placed first and keep their slot;
 * everything after them takes the best remaining position out of eight directions at two
 * distances. A candidate that would sit on a node glyph is scored out of reach, so the
 * loser of a crowded neighbourhood is a *missing* label rather than an illegible one —
 * and the losers are the small nodes, never a session or a task.
 */
export function placeLabels(
  nodes: GraphNode[],
  pos: Map<string, { x: number; y: number }>,
  discs: Disc[],
  k: number,
  area: Rect,
  keepIds: ReadonlySet<string>,
): PlacedLabel[] {
  const ordered = nodes
    .slice()
    .sort((a, b) => KIND_RANK[a.kind] - KIND_RANK[b.kind] || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const placed: PlacedLabel[] = []
  const boxes: Rect[] = []

  for (const node of ordered) {
    const p = pos.get(node.id)
    if (!p) continue
    const kept = keepIds.has(node.id)
    if (node.kind === 'path' && !kept && k < PATH_LABEL_ZOOM && node.state !== 'held') continue

    const text = shorten(node, k)
    const badge = k < BADGE_ZOOM || (node.kind === 'path' && k < 1.05 && !kept) ? '' : node.badge
    const font = node.kind === 'path' ? LABEL_MONO_FONT : LABEL_FONT
    const w = Math.max(textWidth(text, font), badge === '' ? 0 : textWidth(badge, BADGE_FONT)) + LABEL_PAD_X * 2
    const h = LABEL_PAD_Y * 2 + (badge === '' ? LABEL_ASCENT + 4 : LABEL_ASCENT + 4 + LABEL_LINE)
    const rs = node.radius * k

    let best: { box: Rect; anchor: PlacedLabel['anchor']; tx: number; score: number } | null = null
    for (const gap of GAPS) {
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
        let score = i * 2 + (gap === GAPS[0] ? 0 : 26)
        if (!rectInside(box, area)) score += 400
        for (const other of boxes) if (rectsOverlap(box, other)) score += 900
        for (const d of discs) if (d.id !== node.id && rectHitsDisc(box, d)) score += 4000
        if (best === null || score < best.score) {
          best = { box, anchor, tx: anchor === 'start' ? box.x + LABEL_PAD_X : anchor === 'end' ? box.x + w - LABEL_PAD_X : box.x + w / 2, score }
        }
        if (score === 0) break
      }
      if (best !== null && best.score < 400) break
    }
    // Every direction sat on a glyph: drawing it anyway is the defect, so it is dropped.
    if (best === null || best.score >= 4000) continue
    placed.push({ node, text, badge, box: best.box, tx: best.tx, anchor: best.anchor })
    boxes.push(best.box)
  }
  return placed
}

/**
 * The soft outer glow, as two stacked translucent discs rather than a blur filter —
 * a per-element CSS/SVG filter would be re-rasterized for every node on every frame of
 * a settling layout, which is exactly the projector-laptop cost this board avoids.
 */
function Halo({ color, r }: { color: string; r: number }) {
  return (
    <>
      <circle r={r * 2.15} fill={color} className="halo halo-outer" />
      <circle r={r * 1.45} fill={color} className="halo halo-inner" />
    </>
  )
}

/** Glyph geometry per node kind, drawn inside the camera transform (world units). */
function NodeGlyph({ node }: { node: GraphNode }) {
  const r = node.radius
  const hollow = node.state === 'open' || node.state === 'proposed' || node.state === 'free' || node.ghost
  const fill = hollow ? 'transparent' : node.color
  const common = { stroke: node.color, fill, strokeWidth: 2.5, vectorEffect: 'non-scaling-stroke' as const }
  if (node.kind === 'session') {
    return (
      <>
        <Halo color={node.color} r={r} />
        <circle r={r} {...common} />
        <circle
          r={r + 9}
          fill="none"
          stroke={node.color}
          strokeWidth={2}
          vectorEffect="non-scaling-stroke"
          strokeDasharray={node.state === 'stale' || node.state === 'gone' ? '6 7' : undefined}
          className={node.pulse ? 'ring pulse' : 'ring'}
        />
      </>
    )
  }
  if (node.kind === 'task') {
    const s = r * 1.62
    return (
      <>
        <Halo color={node.color} r={r} />
        <rect x={-s / 2} y={-s / 2} width={s} height={s} rx={8} {...common} />
        {node.state === 'in_progress' && (
          <polygon points={`${-r * 0.3},${-r * 0.45} ${r * 0.5},0 ${-r * 0.3},${r * 0.45}`} fill="#0d0d11" />
        )}
        {node.state === 'blocked' && <rect x={-r * 0.55} y={-r * 0.14} width={r * 1.1} height={r * 0.28} fill="#0d0d11" />}
        {node.state === 'done' && (
          <polyline
            points={`${-r * 0.45},0 ${-r * 0.1},${r * 0.35} ${r * 0.5},${-r * 0.4}`}
            fill="none"
            stroke="#0d0d11"
            strokeWidth={4}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
        {node.state === 'in_progress' && (
          <rect
            x={-s / 2 - 7}
            y={-s / 2 - 7}
            width={s + 14}
            height={s + 14}
            rx={12}
            fill="none"
            stroke={node.color}
            strokeWidth={2}
            vectorEffect="non-scaling-stroke"
            className="ring pulse"
          />
        )}
      </>
    )
  }
  if (node.kind === 'contract') {
    const d = r * 1.25
    return (
      <>
        <Halo color={node.color} r={r} />
        <polygon points={`0,${-d} ${d},0 0,${d} ${-d},0`} {...common} />
        {node.state === 'implemented' && <circle r={r * 0.24} fill="#0d0d11" />}
        {node.state === 'changed' && (
          <polygon points={`0,${-d * 0.42} ${d * 0.42},0 0,${d * 0.42} ${-d * 0.42},0`} fill="#0d0d11" />
        )}
        {node.pulse && (
          <polygon
            points={`0,${-(d + 9)} ${d + 9},0 0,${d + 9} ${-(d + 9)},0`}
            fill="none"
            stroke={node.color}
            strokeWidth={2}
            vectorEffect="non-scaling-stroke"
            className="ring pulse"
          />
        )}
      </>
    )
  }
  const w = r * 2.6
  const h = r * 1.5
  return (
    <>
      <rect x={-w / 2} y={-h / 2} width={w} height={h} rx={5} {...common} />
      {node.state === 'held' && <rect x={-r * 0.5} y={-r * 0.18} width={r} height={r * 0.36} fill="#0d0d11" />}
    </>
  )
}

export function GraphSurface({
  graph,
  snapshot,
  nowSrv,
  focusId,
  insets,
  onFocus,
}: {
  graph: Graph
  snapshot: BoardSnapshot
  nowSrv: number
  focusId: string | null
  insets: Insets
  onFocus: (nodeId: string | null) => void
}) {
  const wrapRef = useRef<HTMLDivElement | null>(null)
  const svgRef = useRef<SVGSVGElement | null>(null)
  const [viewport, setViewport] = useState({ w: 1280, h: 720 })
  const viewportRef = useRef(viewport)
  viewportRef.current = viewport

  const [cam, setCam] = useState<Camera>({ cx: 0, cy: 0, k: 1 })
  const camRef = useRef(cam)
  camRef.current = cam
  const userMovedRef = useRef(false)

  const [hoverId, setHoverId] = useState<string | null>(null)
  const bodiesRef = useRef(new Map<string, Body>())
  const springsRef = useRef<Spring[]>([])
  const runningRef = useRef(false)
  const rafRef = useRef(0)
  const lastTRef = useRef(0)
  const alphaRef = useRef(1)
  const dragRef = useRef<{ pointerId: number; nodeId: string; ox: number; oy: number; moved: number } | null>(null)
  const panRef = useRef<{ pointerId: number; x: number; y: number; moved: number } | null>(null)
  const sigRef = useRef('')
  const layoutSigRef = useRef('')
  const needsWakeRef = useRef(false)
  const [, bump] = useReducer((n: number) => n + 1, 0)

  // The rectangle the graph may actually use: viewport minus the floating panels.
  const free = useMemo(
    () => ({
      x: insets.left,
      y: insets.top,
      w: Math.max(240, viewport.w - insets.left - insets.right),
      h: Math.max(200, viewport.h - insets.top - insets.bottom),
    }),
    [insets, viewport.w, viewport.h],
  )
  const freeRef = useRef(free)
  freeRef.current = free

  // The layout only needs rebuilding when the node/edge set changes; a status flip on an
  // existing node re-renders without disturbing a settled map.
  const signature = useMemo(() => graphSignature(graph), [graph])

  // The force field is sized to the free area and the population, quantised so that a
  // one-pixel resize does not restart the simulation.
  const layout: Layout = useMemo(
    () =>
      layoutFor({
        count: graph.nodes.length,
        width: Math.round(free.w / AREA_QUANTUM) * AREA_QUANTUM,
        height: Math.round(free.h / AREA_QUANTUM) * AREA_QUANTUM,
      }),
    [graph.nodes.length, free.w, free.h],
  )
  const layoutRef = useRef(layout)
  layoutRef.current = layout

  const toWorld = useCallback((clientX: number, clientY: number): { x: number; y: number } => {
    const rect = svgRef.current?.getBoundingClientRect()
    const c = camRef.current
    const vp = viewportRef.current
    const px = clientX - (rect?.left ?? 0)
    const py = clientY - (rect?.top ?? 0)
    return { x: (px - vp.w / 2) / c.k + c.cx, y: (py - vp.h / 2) / c.k + c.cy }
  }, [])

  // Fit centres the content on the *free* rectangle, not the viewport, so opening a panel
  // slides the graph out from under it instead of hiding half the map.
  const fit = useCallback(() => {
    const bounds = boundsOf([...bodiesRef.current.values()], FIT_PAD)
    const area = freeRef.current
    if (!bounds || area.w <= 0 || area.h <= 0) return
    const bw = Math.max(1, bounds.maxX - bounds.minX)
    const bh = Math.max(1, bounds.maxY - bounds.minY)
    const k = clamp(Math.min(area.w / bw, area.h / bh), MIN_ZOOM, 1.35)
    const vp = viewportRef.current
    setCam((cur) => {
      const next = {
        cx: (bounds.minX + bounds.maxX) / 2 - (area.x + area.w / 2 - vp.w / 2) / k,
        cy: (bounds.minY + bounds.maxY) / 2 - (area.y + area.h / 2 - vp.h / 2) / k,
        k,
      }
      const same = Math.abs(cur.cx - next.cx) < 1 && Math.abs(cur.cy - next.cy) < 1 && Math.abs(cur.k - next.k) < 0.005
      return same ? cur : next
    })
  }, [])

  const tick = useCallback(
    (t: number) => {
      const prev = lastTRef.current
      lastTRef.current = t
      const dt = prev === 0 ? MAX_STEP_S : (t - prev) / 1000
      const cfg = layoutRef.current.physics
      const dragging = dragRef.current !== null
      // A drag holds the layout hot so the neighbours keep getting out of the way.
      if (dragging) alphaRef.current = 1
      const alpha = alphaRef.current
      const bodies = [...bodiesRef.current.values()]
      const energy = stepLayout(bodies, springsRef.current, cfg, dt, alpha)
      alphaRef.current = coolAlpha(alpha, dt)
      bump()
      // The camera tracks the spread while it settles; setCam no-ops once it stops moving.
      if (!userMovedRef.current) fit()
      if ((energy < cfg.sleepEnergy || alpha < ALPHA_MIN) && !dragging) {
        runningRef.current = false
        return
      }
      rafRef.current = requestAnimationFrame(tick)
    },
    [fit],
  )

  const wake = useCallback(() => {
    alphaRef.current = 1
    if (runningRef.current) return
    runningRef.current = true
    lastTRef.current = 0
    rafRef.current = requestAnimationFrame(tick)
  }, [tick])

  useEffect(() => () => cancelAnimationFrame(rafRef.current), [])

  // Bodies and springs are derived from the graph during render, not in an effect: a node
  // must have a position the first time it is painted, otherwise the first frame of a
  // fresh board is blank. The reconcile is idempotent for a given signature — departed
  // nodes leave, new ones enter at their hash-seeded position, pins survive.
  const layoutSig = `${signature}|${layout.spreadX.toFixed(1)}|${layout.spreadY.toFixed(1)}|${layout.springScale.toFixed(3)}`
  if (sigRef.current !== signature || layoutSigRef.current !== layoutSig) {
    sigRef.current = signature
    layoutSigRef.current = layoutSig
    const bodies = bodiesRef.current
    const wanted = new Set(graph.nodes.map((n) => n.id))
    for (const id of [...bodies.keys()]) if (!wanted.has(id)) bodies.delete(id)
    for (const n of graph.nodes) {
      const existing = bodies.get(n.id)
      const radius = n.radius + COLLIDE_PAD[n.kind]
      if (existing) existing.radius = radius
      else bodies.set(n.id, makeBody(n.id, layout.spreadX, MASS[n.kind], radius, layout.spreadY))
    }
    springsRef.current = graph.edges.map((e) => ({
      a: e.source,
      b: e.target,
      length: e.length * layout.springScale,
      stiffness: STIFFNESS[e.kind],
    }))
    needsWakeRef.current = true
  }

  // Scheduling a frame is a side effect, so it waits for commit.
  useEffect(() => {
    if (!needsWakeRef.current) return
    needsWakeRef.current = false
    wake()
  })

  // A panel opening or closing changes the usable rectangle: re-fit unless the human has
  // taken the camera themselves.
  useEffect(() => {
    if (!userMovedRef.current) fit()
  }, [free.x, free.y, free.w, free.h, fit])

  useEffect(() => {
    const el = wrapRef.current
    if (!el) return
    const measure = (): void => {
      const r = el.getBoundingClientRect()
      setViewport((cur) => (cur.w === r.width && cur.h === r.height ? cur : { w: r.width, h: r.height }))
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // Wheel/pinch zoom around the cursor. Registered natively because React's wheel
  // listener is passive and preventDefault would be ignored — the page would scroll.
  useEffect(() => {
    const svg = svgRef.current
    if (!svg) return
    const onWheel = (e: WheelEvent): void => {
      e.preventDefault()
      userMovedRef.current = true
      const rect = svg.getBoundingClientRect()
      const px = e.clientX - rect.left
      const py = e.clientY - rect.top
      const scale = Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0018))
      setCam((c) => {
        const vp = viewportRef.current
        const k = clamp(c.k * scale, MIN_ZOOM, MAX_ZOOM)
        const wx = (px - vp.w / 2) / c.k + c.cx
        const wy = (py - vp.h / 2) / c.k + c.cy
        return { k, cx: wx - (px - vp.w / 2) / k, cy: wy - (py - vp.h / 2) / k }
      })
    }
    svg.addEventListener('wheel', onWheel, { passive: false })
    return () => svg.removeEventListener('wheel', onWheel)
  }, [])

  const onPointerMove = (e: ReactPointerEvent<SVGSVGElement>): void => {
    const drag = dragRef.current
    if (drag && drag.pointerId === e.pointerId) {
      const body = bodiesRef.current.get(drag.nodeId)
      if (body) {
        drag.moved += Math.abs(e.movementX) + Math.abs(e.movementY)
        // A press that never travels stays a click: only real travel pins the node,
        // so clicking a pinned node to read it does not silently release it.
        if (drag.moved >= CLICK_SLOP_PX) {
          const w = toWorld(e.clientX, e.clientY)
          body.x = w.x + drag.ox
          body.y = w.y + drag.oy
          body.vx = 0
          body.vy = 0
          body.pinned = true
          userMovedRef.current = true
          wake()
        }
      }
      return
    }
    const pan = panRef.current
    if (pan && pan.pointerId === e.pointerId) {
      const dx = e.clientX - pan.x
      const dy = e.clientY - pan.y
      pan.x = e.clientX
      pan.y = e.clientY
      pan.moved += Math.abs(dx) + Math.abs(dy)
      userMovedRef.current = true
      setCam((c) => ({ ...c, cx: c.cx - dx / c.k, cy: c.cy - dy / c.k }))
    }
  }

  const endPointer = (e: ReactPointerEvent<SVGSVGElement>): void => {
    const drag = dragRef.current
    if (drag && drag.pointerId === e.pointerId) {
      dragRef.current = null
      // Dropped where it was released: the pin set during the drag stays until a
      // double-click releases it. A press that never travelled is a focus click.
      if (drag.moved < CLICK_SLOP_PX) onFocus(focusId === drag.nodeId ? null : drag.nodeId)
      else wake()
      return
    }
    const pan = panRef.current
    if (pan && pan.pointerId === e.pointerId) {
      panRef.current = null
      if (pan.moved < CLICK_SLOP_PX) onFocus(null)
    }
  }

  const focusSet = focusId !== null && graph.nodes.some((n) => n.id === focusId) ? neighborhood(graph, focusId) : null
  const screenPos = new Map<string, { x: number; y: number }>()
  const discs: Disc[] = []
  for (const n of graph.nodes) {
    const b = bodiesRef.current.get(n.id)
    if (!b) continue
    const x = (b.x - cam.cx) * cam.k + viewport.w / 2
    const y = (b.y - cam.cy) * cam.k + viewport.h / 2
    screenPos.set(n.id, { x, y })
    discs.push({ id: n.id, x, y, r: n.radius * cam.k + 5 })
  }
  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]))

  const keepIds = new Set<string>()
  if (hoverId !== null) keepIds.add(hoverId)
  if (focusSet !== null) for (const id of focusSet) keepIds.add(id)
  const labels =
    cam.k > LABEL_ZOOM ? placeLabels(graph.nodes, screenPos, discs, cam.k, free, keepIds) : []

  const cardNodes: { node: GraphNode; interactive: boolean }[] = []
  const focusNode = focusId !== null ? nodeById.get(focusId) : undefined
  if (focusNode) cardNodes.push({ node: focusNode, interactive: true })
  if (hoverId !== null && hoverId !== focusId) {
    const hovered = nodeById.get(hoverId)
    if (hovered) cardNodes.push({ node: hovered, interactive: false })
  }

  return (
    <div className="graph-wrap" ref={wrapRef}>
      <svg
        ref={svgRef}
        className="graph-svg"
        width={viewport.w}
        height={viewport.h}
        onPointerDown={(e) => {
          if (e.button !== 0) return
          svgRef.current?.setPointerCapture(e.pointerId)
          panRef.current = { pointerId: e.pointerId, x: e.clientX, y: e.clientY, moved: 0 }
        }}
        onPointerMove={onPointerMove}
        onPointerUp={endPointer}
        onPointerCancel={endPointer}
      >
        <defs>
          <pattern id="dotgrid" width={34} height={34} patternUnits="userSpaceOnUse">
            <circle cx={1.5} cy={1.5} r={1.4} className="dot" />
          </pattern>
          <marker id="arrow-dep" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M 0 0 L 10 5 L 0 10 z" className="arrow-dep" />
          </marker>
          <marker id="arrow-contract" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M 0 0 L 10 5 L 0 10 z" className="arrow-contract" />
          </marker>
        </defs>

        {/* The texture pans with the camera by one grid cell at a time; oversized so the
            wrap-around offset never exposes an unpainted edge. */}
        <rect
          className="dotgrid"
          x={-34}
          y={-34}
          width={viewport.w + 68}
          height={viewport.h + 68}
          fill="url(#dotgrid)"
          style={{
            transform: `translate(${(-cam.cx * cam.k + viewport.w / 2) % 34}px, ${(-cam.cy * cam.k + viewport.h / 2) % 34}px)`,
          }}
        />

        <g transform={`translate(${viewport.w / 2} ${viewport.h / 2}) scale(${cam.k}) translate(${-cam.cx} ${-cam.cy})`}>
          <g className="layer-edges">
            {graph.edges.map((e) => {
              const a = bodiesRef.current.get(e.source)
              const b = bodiesRef.current.get(e.target)
              const na = nodeById.get(e.source)
              const nb = nodeById.get(e.target)
              if (!a || !b || !na || !nb) return null
              const dx = b.x - a.x
              const dy = b.y - a.y
              const d = Math.hypot(dx, dy) || 1
              const ux = dx / d
              const uy = dy / d
              const x1 = a.x + ux * (na.radius + 3)
              const y1 = a.y + uy * (na.radius + 3)
              const x2 = b.x - ux * (nb.radius + (e.directed ? 12 : 3))
              const y2 = b.y - uy * (nb.radius + (e.directed ? 12 : 3))
              const bow = e.kind === 'conflict' ? 46 : 0
              const path =
                bow === 0
                  ? `M ${x1} ${y1} L ${x2} ${y2}`
                  : `M ${x1} ${y1} Q ${(x1 + x2) / 2 - uy * bow} ${(y1 + y2) / 2 + ux * bow} ${x2} ${y2}`
              const faded = focusSet !== null && !(focusSet.has(e.source) && focusSet.has(e.target))
              const cls = [
                'edge',
                `edge-${e.kind}`,
                e.flow ? 'flow' : '',
                faded ? 'faded' : '',
                hoverId === e.source || hoverId === e.target ? 'lit' : '',
              ]
                .filter(Boolean)
                .join(' ')
              return (
                <path
                  key={e.id}
                  className={cls}
                  d={path}
                  vectorEffect="non-scaling-stroke"
                  markerEnd={
                    e.kind === 'depends'
                      ? 'url(#arrow-dep)'
                      : e.kind === 'defines' || e.kind === 'consumes'
                        ? 'url(#arrow-contract)'
                        : undefined
                  }
                >
                  <title>{`${na.label} → ${nb.label} · ${e.label}`}</title>
                </path>
              )
            })}
          </g>

          <g className="layer-nodes">
            {graph.nodes.map((n) => {
              const b = bodiesRef.current.get(n.id)
              if (!b) return null
              const faded = focusSet !== null && !focusSet.has(n.id)
              const cls = [
                'node',
                `node-${n.kind}`,
                n.dim ? 'dim' : '',
                n.ghost ? 'ghost' : '',
                faded ? 'faded' : '',
                focusId === n.id ? 'focused' : '',
                b.pinned ? 'pinned' : '',
              ]
                .filter(Boolean)
                .join(' ')
              return (
                <g
                  key={n.id}
                  className={cls}
                  data-node-id={n.id}
                  data-node-kind={n.kind}
                  transform={`translate(${b.x} ${b.y})`}
                  onPointerEnter={() => setHoverId(n.id)}
                  onPointerLeave={() => setHoverId((cur) => (cur === n.id ? null : cur))}
                  onPointerDown={(e) => {
                    if (e.button !== 0) return
                    e.stopPropagation()
                    svgRef.current?.setPointerCapture(e.pointerId)
                    const w = toWorld(e.clientX, e.clientY)
                    dragRef.current = { pointerId: e.pointerId, nodeId: n.id, ox: b.x - w.x, oy: b.y - w.y, moved: 0 }
                  }}
                  onDoubleClick={(e) => {
                    e.stopPropagation()
                    b.pinned = false
                    wake()
                  }}
                >
                  <NodeGlyph node={n} />
                  <circle r={n.radius * 1.5} fill="transparent" className="hit" />
                  {b.pinned && (
                    <circle r={n.radius + 15} fill="none" stroke={n.color} strokeWidth={1} strokeDasharray="2 5" vectorEffect="non-scaling-stroke" />
                  )}
                </g>
              )
            })}
          </g>
        </g>

        <g className="layer-labels">
          {labels.map((l) => {
            const faded = focusSet !== null && !focusSet.has(l.node.id)
            const y1 = l.box.y + LABEL_PAD_Y + LABEL_ASCENT
            return (
              <g key={l.node.id} className={`label${faded ? ' faded' : ''}${l.node.ghost ? ' ghost' : ''}`}>
                <rect className="label-bg" x={l.box.x} y={l.box.y} width={l.box.w} height={l.box.h} rx={7} />
                <text
                  x={l.tx}
                  y={y1}
                  textAnchor={l.anchor}
                  className={l.node.kind === 'path' ? 'node-label mono' : 'node-label'}
                  style={{ fill: l.node.kind === 'session' ? l.node.color : undefined }}
                >
                  {l.text}
                </text>
                {l.badge !== '' && (
                  <text x={l.tx} y={y1 + LABEL_LINE} textAnchor={l.anchor} className="node-badge">
                    {l.badge}
                  </text>
                )}
              </g>
            )
          })}
        </g>
      </svg>

      {graph.nodes.length === 0 && (
        <div className="graph-empty">
          <div className="graph-empty-title">No sessions have registered with this hub.</div>
          <div className="graph-empty-sub">
            Nodes appear here as sessions register, tasks are claimed, leases are taken, and contracts are parsed.
          </div>
        </div>
      )}

      <div className="graph-hint">
        <span className="hint-text">drag a node to pin it · double-click to release · drag the background to pan · wheel to zoom</span>
        <button
          className="btn ghost"
          onClick={() => {
            userMovedRef.current = false
            fit()
          }}
        >
          fit
        </button>
      </div>

      {cardNodes.map(({ node, interactive }) => {
        const p = screenPos.get(node.id)
        if (!p) return null
        return (
          <FloatingCard
            key={`${node.id}-${interactive ? 'pinned' : 'hover'}`}
            node={node}
            snapshot={snapshot}
            nowSrv={nowSrv}
            sx={p.x + node.radius * cam.k}
            sy={p.y}
            viewport={viewport}
            interactive={interactive}
            onClose={() => onFocus(null)}
          />
        )
      })}
    </div>
  )
}
