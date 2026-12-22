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
import type { PointerEvent as ReactPointerEvent, ReactElement } from 'react'
import { neighborhood, type EdgeKind, type Graph, type GraphNode, type NodeKind } from '../graph.ts'
import {
  LABEL_ASCENT,
  LABEL_LINE,
  LABEL_PAD_Y,
  placeLabels,
  type Disc,
  type LabelMeasure,
  type PlacedLabel,
} from '../labels.ts'
import {
  ALPHA_MIN,
  MAX_STEP_S,
  boundsOf,
  coolAlpha,
  layoutFor,
  makeBody,
  pinnedCount,
  releaseAllPins,
  stepLayout,
  type Body,
  type Layout,
  type Spring,
} from '../physics.ts'
import {
  HIT_RADIUS_K,
  NODE_ID_ATTR,
  RELEASE_SLOP_PX,
  nodeIdFromTarget,
  releaseTargetId,
  type NodePress,
} from '../pointer.ts'
import { fmtClock, laneColor, type BoardSnapshot } from '../model.ts'
import { latestActivity } from '../readouts.ts'
import { sessionNodeId } from '../graph.ts'
import type { OperatorTier } from '../session.ts'
import { FloatingCard } from './card.tsx'

const MIN_ZOOM = 0.25
const MAX_ZOOM = 3.2
const LABEL_ZOOM = 0.45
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

export type Insets = { left: number; right: number; top: number; bottom: number }

type Camera = { cx: number; cy: number; k: number }

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v
}

function graphSignature(graph: Graph): string {
  return `${graph.nodes.map((n) => n.id).join(',')}|${graph.edges.map((e) => e.id).join(',')}`
}

let measureCtx: CanvasRenderingContext2D | null = null
const textWidths = new Map<string, number>()

/** Real text widths — a label box guessed from character counts would still collide. */
const canvasMeasure: LabelMeasure = (text, font) => {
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

/** Past this many nodes the halos would merge into one cloud, so they stand down. */
const DENSE_NODE_COUNT = 26
/**
 * Gap between glyph edge and label box past which the label gets a leader line. The
 * label solver's nearest ring sits at 11px and reads as attached; only the rings it
 * falls back to when the neighbourhood is full need to say what they belong to.
 */
const LEADER_MIN_PX = 34

/**
 * When a crowd pushes a label off the slot under its node, the label stops obviously
 * belonging to anything. A hairline from the glyph to the nearest corner of the box puts
 * the ownership back without adding a second thing to read.
 */
function leaderLine(
  label: PlacedLabel,
  at: { x: number; y: number } | undefined,
  k: number,
): { x1: number; y1: number; x2: number; y2: number } | null {
  if (!at) return null
  const nx = clamp(at.x, label.box.x, label.box.x + label.box.w)
  const ny = clamp(at.y, label.box.y, label.box.y + label.box.h)
  const dx = nx - at.x
  const dy = ny - at.y
  const d = Math.hypot(dx, dy)
  // Measured from the glyph's edge: a big node and a small one are equally "next to"
  // their label at the same gap, and the line starts where it will actually be drawn.
  const start = label.node.radius * k + 2
  if (d - start < LEADER_MIN_PX) return null
  return { x1: at.x + (dx / d) * start, y1: at.y + (dy / d) * start, x2: nx, y2: ny }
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

/** Pointy-top hexagon path — the contract species' shape (web/tokens: node species). */
function hexPoints(d: number): string {
  const pts: string[] = []
  for (let i = 0; i < 6; i++) {
    const a = (-90 + i * 60) * (Math.PI / 180)
    pts.push(`${(Math.cos(a) * d).toFixed(2)},${(Math.sin(a) * d).toFixed(2)}`)
  }
  return pts.join(' ')
}

/** Overlap marker hue — the warn amber, matching --warm; shape (dash) carries it too. */
const OVERLAP_COLOR = '#f5b83d'

/**
 * Glyph geometry per node kind, drawn inside the camera transform (world units).
 * Species per the release contract: session = circle + outer ring, task = diamond,
 * contract = hexagon, leased path = small square. Ownership stays in the hue — a
 * session, its tasks and its held files share the human's lane color — because on a
 * many-person board "whose is that" is the question the map exists to answer.
 */
function NodeGlyph({ node }: { node: GraphNode }) {
  const r = node.radius
  const hollow = node.state === 'open' || node.state === 'proposed' || node.state === 'free' || node.ghost
  // Bodies are dark with a colored stroke (the release look: light is information);
  // hollow states drop the body entirely so open/free/gone stay obviously vacant.
  const fill = hollow ? 'transparent' : '#101010'
  const common = { stroke: node.color, fill, strokeWidth: 2.5, vectorEffect: 'non-scaling-stroke' as const }
  if (node.kind === 'session') {
    return (
      <>
        <Halo color={node.color} r={r} />
        <circle r={r} {...common} />
        {/* The center dot is the species mark: a session has a core, a hole does not. */}
        {!node.ghost && <circle r={r * 0.22} fill={node.color} />}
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
    const d = r * 1.3
    const orbitR = r + 10
    const orbitC = 2 * Math.PI * orbitR
    return (
      <>
        <Halo color={node.color} r={r} />
        <polygon points={`0,${-d} ${d},0 0,${d} ${-d},0`} {...common} />
        {node.state === 'in_progress' && (
          <polygon points={`${-r * 0.3},${-r * 0.45} ${r * 0.5},0 ${-r * 0.3},${r * 0.45}`} fill={node.color} />
        )}
        {node.state === 'blocked' && (
          <rect x={-r * 0.55} y={-r * 0.14} width={r * 1.1} height={r * 0.28} fill={node.color} />
        )}
        {node.state === 'done' && (
          <polyline
            points={`${-r * 0.45},0 ${-r * 0.1},${r * 0.35} ${r * 0.5},${-r * 0.4}`}
            fill="none"
            stroke={node.color}
            strokeWidth={4}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
        {/* The running task's mover: a 60° arc orbiting the diamond (~4s/rev, CSS) —
            the same one-motion budget the old pulsing ring spent, in the release
            contract's shape. */}
        {node.state === 'in_progress' && (
          <circle
            r={orbitR}
            fill="none"
            stroke={node.color}
            strokeWidth={2}
            vectorEffect="non-scaling-stroke"
            strokeDasharray={`${(orbitC / 6).toFixed(2)} ${((orbitC * 5) / 6).toFixed(2)}`}
            strokeLinecap="round"
            className="ring orbit"
          />
        )}
      </>
    )
  }
  if (node.kind === 'contract') {
    const d = r * 1.2
    return (
      <>
        <Halo color={node.color} r={r} />
        <polygon points={hexPoints(d)} {...common} />
        {node.state === 'implemented' && <circle r={r * 0.24} fill={node.color} />}
        {node.state === 'changed' && <polygon points={hexPoints(d * 0.42)} fill={node.color} />}
        {/* A proposal has no ring: contracts never pulse (graph.ts), because a state that
            can hold for a whole settling window is not an event. */}
      </>
    )
  }
  const w = r * 1.8
  return (
    <>
      <rect x={-w / 2} y={-w / 2} width={w} height={w} rx={3} {...common} />
      {node.state === 'held' && <rect x={-r * 0.4} y={-r * 0.14} width={r * 0.8} height={r * 0.28} fill={node.color} />}
      {/* A second session is editing under this path's lease (graph.ts coEdited): a
          dashed second outline in the warn amber — shape and color both, and static,
          because a recorded overlap is a state rather than an event. The card on this
          node carries the words. */}
      {node.coEdited === true && (
        <rect
          x={-w / 2 - 5}
          y={-w / 2 - 5}
          width={w + 10}
          height={w + 10}
          rx={5}
          fill="none"
          stroke={OVERLAP_COLOR}
          strokeWidth={1.6}
          vectorEffect="non-scaling-stroke"
          strokeDasharray="5 6"
        />
      )}
    </>
  )
}

/** The shape vocabulary, drawn once on the empty board so the full one needs no legend. */
const EMPTY_KEY: { label: string; glyph: ReactElement }[] = [
  { label: 'session', glyph: <circle r={10} /> },
  { label: 'task', glyph: <polygon points="0,-11 11,0 0,11 -11,0" /> },
  { label: 'contract', glyph: <polygon points={hexPoints(11)} /> },
  { label: 'leased path', glyph: <rect x={-8} y={-8} width={16} height={16} rx={3} /> },
]

/**
 * A node the board has been asked to bring into view — a palette pick, a feed row, a name
 * on the room line. The counter is what makes asking for the same node twice a second
 * request rather than the same object.
 */
export type Reveal = { nodeId: string; seq: number }

export function GraphSurface({
  graph,
  snapshot,
  clockOffset,
  frozenNow,
  focusId,
  reveal,
  insets,
  tier,
  showLatest,
  onFocus,
  onToggleKey,
}: {
  graph: Graph
  snapshot: BoardSnapshot
  /** Handed to the cards, which are the only thing on this surface that ages by itself. */
  clockOffset: number
  /**
   * Non-null while the board is in replay: the instant the whole surface is frozen at.
   * Handed to the cards so their per-second clock holds dead still — history must not
   * age (app.tsx's sleep-scheduler law, extended to the one leaf that ticks here).
   */
  frozenNow: number | null
  focusId: string | null
  /** Null until something off the map names a node; the camera then goes to it. */
  reveal: Reveal | null
  insets: Insets
  tier: OperatorTier
  /** False while the activity panel is open — the pill would repeat its top row. */
  showLatest: boolean
  onFocus: (nodeId: string | null) => void
  /** The mini-key pill opens the full "how to read the map" panel. */
  onToggleKey: () => void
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
  /** The last press, kept because pointer capture strips the node off the release click. */
  const pressRef = useRef<NodePress | null>(null)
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

  // Something named a node this map may not be showing — a palette pick, a row in the
  // feed, a name on the room line. Highlighting a glyph that is off-screen tells nobody
  // anything, so the camera goes to it. Pan only: the zoom is whatever the operator set,
  // and a jump that rescaled the map would cost them the frame they chose. It counts as a
  // camera move by hand, because it is one — the auto-fit stands down from here.
  useEffect(() => {
    if (reveal === null) return
    const body = bodiesRef.current.get(reveal.nodeId)
    if (!body) return
    userMovedRef.current = true
    const area = freeRef.current
    const vp = viewportRef.current
    setCam((c) => ({
      k: c.k,
      cx: body.x - (area.x + area.w / 2 - vp.w / 2) / c.k,
      cy: body.y - (area.y + area.h / 2 - vp.h / 2) / c.k,
    }))
  }, [reveal])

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

  /** Hands one node back to the force layout; a node that was not pinned is a no-op. */
  const releasePin = useCallback(
    (nodeId: string | null): void => {
      const body = nodeId === null ? undefined : bodiesRef.current.get(nodeId)
      if (!body || !body.pinned) return
      body.pinned = false
      wake()
    },
    [wake],
  )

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
    cam.k > LABEL_ZOOM
      ? placeLabels({
          nodes: graph.nodes,
          pos: screenPos,
          discs,
          k: cam.k,
          area: free,
          keepIds,
          measure: canvasMeasure,
        })
      : []

  const sessionCount = Object.keys(snapshot.sessions).length
  const pinned = pinnedCount(bodiesRef.current.values())

  // Edge geometry, resolved once per frame. Three things read it: the casing layer (a dark
  // stroke under the edges that carry meaning, so a crossing reads as over-and-under
  // instead of a junction), the edge layer, and the conflict layer above both — a denial
  // is the one edge that must never be the thing under something else.
  type DrawnEdge = {
    id: string
    kind: EdgeKind
    d: string
    cls: string
    marker: string | undefined
    title: string
    faded: boolean
  }
  const drawn: DrawnEdge[] = []
  for (const e of graph.edges) {
    const a = bodiesRef.current.get(e.source)
    const b = bodiesRef.current.get(e.target)
    const na = nodeById.get(e.source)
    const nb = nodeById.get(e.target)
    if (!a || !b || !na || !nb) continue
    const dx = b.x - a.x
    const dy = b.y - a.y
    const dist = Math.hypot(dx, dy) || 1
    const ux = dx / dist
    const uy = dy / dist
    const x1 = a.x + ux * (na.radius + 3)
    const y1 = a.y + uy * (na.radius + 3)
    const x2 = b.x - ux * (nb.radius + (e.directed ? 12 : 3))
    const y2 = b.y - uy * (nb.radius + (e.directed ? 12 : 3))
    const bow = e.kind === 'conflict' ? 46 : 0
    const faded = focusSet !== null && !(focusSet.has(e.source) && focusSet.has(e.target))
    drawn.push({
      id: e.id,
      kind: e.kind,
      d:
        bow === 0
          ? `M ${x1} ${y1} L ${x2} ${y2}`
          : `M ${x1} ${y1} Q ${(x1 + x2) / 2 - uy * bow} ${(y1 + y2) / 2 + ux * bow} ${x2} ${y2}`,
      cls: [
        'edge',
        `edge-${e.kind}`,
        e.flow ? 'flow' : '',
        faded ? 'faded' : '',
        hoverId === e.source || hoverId === e.target ? 'lit' : '',
      ]
        .filter(Boolean)
        .join(' '),
      marker:
        e.kind === 'depends'
          ? 'url(#arrow-dep)'
          : e.kind === 'defines' || e.kind === 'consumes'
            ? 'url(#arrow-contract)'
            : undefined,
      title: `${na.label} → ${nb.label} · ${e.label}`,
      faded,
    })
  }
  /** The two kinds a room traces by eye; the rest are context and stay hairlines. */
  const CASED: ReadonlySet<EdgeKind> = new Set<EdgeKind>(['claims', 'depends'])
  const conflicts = drawn.filter((d) => d.kind === 'conflict')

  // A focused session opens the session drawer (app.tsx) rather than a pinned card, so
  // only the other kinds pin here; hover cards still cover every kind.
  const cardNodes: { node: GraphNode; interactive: boolean }[] = []
  const focusNode = focusId !== null ? nodeById.get(focusId) : undefined
  // A frozen instant makes every card facts-only: the buttons POST to the LIVE hub,
  // and a revert aimed off a historical task under a REPLAY band is the exact
  // false-map action the band exists to prevent.
  if (focusNode && focusNode.kind !== 'session') cardNodes.push({ node: focusNode, interactive: frozenNow === null })
  if (hoverId !== null && hoverId !== focusId) {
    const hovered = nodeById.get(hoverId)
    if (hovered) cardNodes.push({ node: hovered, interactive: false })
  }
  const latest = showLatest ? latestActivity(snapshot) : null

  return (
    <div className="graph-wrap" ref={wrapRef}>
      <svg
        ref={svgRef}
        className={`graph-svg${graph.nodes.length >= DENSE_NODE_COUNT ? ' dense' : ''}`}
        width={viewport.w}
        height={viewport.h}
        onPointerDown={(e) => {
          if (e.button !== 0) return
          svgRef.current?.setPointerCapture(e.pointerId)
          // A press on open canvas is not a press on a node: the release fallback below
          // must not inherit whichever node was dragged before it.
          pressRef.current = null
          panRef.current = { pointerId: e.pointerId, x: e.clientX, y: e.clientY, moved: 0 }
        }}
        onPointerMove={onPointerMove}
        onPointerUp={endPointer}
        onPointerCancel={endPointer}
        onDoubleClick={(e) => {
          releasePin(
            releaseTargetId({
              targetNodeId: nodeIdFromTarget(e.target),
              press: pressRef.current,
              x: e.clientX,
              y: e.clientY,
              slop: RELEASE_SLOP_PX,
            }),
          )
        }}
      >
        <defs>
          <pattern id="dotgrid" width={34} height={34} patternUnits="userSpaceOnUse">
            <circle cx={1.5} cy={1.5} r={1.4} className="dot" />
          </pattern>
          <marker
            id="arrow-dep"
            viewBox="0 0 10 10"
            refX="9"
            refY="5"
            markerWidth="7"
            markerHeight="7"
            orient="auto-start-reverse"
          >
            <path d="M 0 0 L 10 5 L 0 10 z" className="arrow-dep" />
          </marker>
          <marker
            id="arrow-contract"
            viewBox="0 0 10 10"
            refX="9"
            refY="5"
            markerWidth="6"
            markerHeight="6"
            orient="auto-start-reverse"
          >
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

        {/* The camera transform — everything inside it is world space and zooms like a
            map. Named so the layout and the drawer tests can read the camera off the DOM
            rather than inferring it from node positions. */}
        <g
          className="camera"
          transform={`translate(${viewport.w / 2} ${viewport.h / 2}) scale(${cam.k}) translate(${-cam.cx} ${-cam.cy})`}
        >
          <g className="layer-casings">
            {drawn.map((e) =>
              CASED.has(e.kind) && !e.faded ? (
                <path key={`${e.id}~casing`} className="edge-casing" d={e.d} vectorEffect="non-scaling-stroke" />
              ) : null,
            )}
          </g>

          <g className="layer-edges">
            {drawn.map((e) =>
              e.kind === 'conflict' ? null : (
                <path key={e.id} className={e.cls} d={e.d} vectorEffect="non-scaling-stroke" markerEnd={e.marker}>
                  <title>{e.title}</title>
                </path>
              ),
            )}
          </g>

          {/* Above every other edge, and drawn twice: a wide breathing wash that says
              "here" from the back of the room, and the crisp marching dashes on top of it
              that say what it is. A refusal is the one thing on this map that has to win. */}
          <g className="layer-conflicts">
            {conflicts.map((e) => (
              <g key={e.id} className={e.faded ? 'conflict faded' : 'conflict'}>
                <path className="edge-conflict-wash" d={e.d} vectorEffect="non-scaling-stroke" />
                <path className={e.cls} d={e.d} vectorEffect="non-scaling-stroke">
                  <title>{e.title}</title>
                </path>
              </g>
            ))}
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
                  // The attribute the release resolver looks for, written from the
                  // constant it looks for so the two can never drift apart.
                  {...{ [NODE_ID_ATTR]: n.id }}
                  data-node-kind={n.kind}
                  transform={`translate(${b.x} ${b.y})`}
                  onPointerEnter={() => setHoverId(n.id)}
                  onPointerLeave={() => setHoverId((cur) => (cur === n.id ? null : cur))}
                  onPointerDown={(e) => {
                    if (e.button !== 0) return
                    e.stopPropagation()
                    svgRef.current?.setPointerCapture(e.pointerId)
                    pressRef.current = { nodeId: n.id, x: e.clientX, y: e.clientY }
                    const w = toWorld(e.clientX, e.clientY)
                    dragRef.current = { pointerId: e.pointerId, nodeId: n.id, ox: b.x - w.x, oy: b.y - w.y, moved: 0 }
                  }}
                >
                  <NodeGlyph node={n} />
                  <circle r={n.radius * HIT_RADIUS_K} fill="transparent" className="hit" />
                  {b.pinned && (
                    <circle
                      r={n.radius + 15}
                      fill="none"
                      stroke={n.color}
                      strokeWidth={1}
                      strokeDasharray="2 5"
                      vectorEffect="non-scaling-stroke"
                    />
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
            const leader = leaderLine(l, screenPos.get(l.node.id), cam.k)
            return (
              <g key={l.node.id} className={`label${faded ? ' faded' : ''}${l.node.ghost ? ' ghost' : ''}`}>
                {/* A label pushed off its default slot by a crowd has to say whose it is. */}
                {leader && (
                  <line className="label-leader" x1={leader.x1} y1={leader.y1} x2={leader.x2} y2={leader.y2} />
                )}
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

      {/* An empty hub is a state, not a failure: it says what it has and what would fill
          it, so a blank map is never mistaken for a broken board. */}
      {graph.nodes.length === 0 && (
        <div className="graph-empty">
          <div className="graph-empty-title">No sessions have registered with this hub.</div>
          <div className="graph-empty-sub">
            This board is a live map of the coding agents working in <b>{snapshot.repo.name}</b> — who is active, which
            files they hold, what is blocked, and what just changed. It fills in as sessions join.
          </div>
          <div className="graph-empty-next">
            A teammate joins by cloning the repo and starting <code className="mono">claude</code> in it — the session
            registers itself and appears here. (First time on a repo:{' '}
            <code className="mono">
              switchboard init --hub {typeof window === 'undefined' ? '<hub-url>' : window.location.origin}
            </code>{' '}
            once, committed, wires the whole team.)
          </div>
          {/* The wait is the one moment nothing is competing for the screen, so the empty
              board spends it teaching the four shapes the full one is made of. */}
          <div className="graph-empty-key">
            {EMPTY_KEY.map((k) => (
              <div className="empty-key-item" key={k.label}>
                <svg className="empty-key-glyph" viewBox="-16 -16 32 32" aria-hidden="true">
                  {k.glyph}
                </svg>
                <span>{k.label}</span>
              </div>
            ))}
          </div>
          <div className="graph-empty-meta mono">
            {snapshot.repo.name} · rev {snapshot.rev} · build {snapshot.buildStatus} · the snapshot stream is connected
          </div>
        </div>
      )}

      {/* Contracts parse at hub start, so a map with nodes but nobody on it is a real
          state too — one line rather than a placeholder covering a populated graph. */}
      {graph.nodes.length > 0 && sessionCount === 0 && (
        <div className="graph-note">
          No sessions have registered. The map shows the contracts parsed from {snapshot.repo.liveBranch}.
        </div>
      )}

      {/* The bottom rail: what the shapes mean (always on — a key nobody has to find),
          the pointer gestures, and the newest change. Hidden on an empty board, whose
          own state teaches the shapes with nothing competing for the screen. */}
      <div
        className="bottom-rail"
        style={{ left: insets.left + 12, right: insets.right + 12 }}
        hidden={graph.nodes.length === 0}
      >
        <button
          className="pill key-pill"
          onClick={onToggleKey}
          title="Shape = what it is · word = its state · colour = whose it is. Opens the full key."
        >
          {/* The words are spans so the rail's container query can drop them whole
              when a drawer squeezes the row — glyphs never clip mid-run. */}
          <span className="key-glyph">●</span> <span className="key-word">person</span>{' '}
          <span className="key-glyph">◆</span> <span className="key-word">task</span>{' '}
          <span className="key-glyph">⬢</span> <span className="key-word">contract</span>{' '}
          <span className="key-glyph">▪</span> <span className="key-word">file</span>
          <span className="key-more">key</span>
        </button>
        <div className="pill graph-hint">
          <span className="hint-text">drag a node to pin · double-click to release · wheel to zoom</span>
          {/* A double-click is a gesture with no affordance: if it misses, or the pointer
              never finds the glyph again, this is the way back out of a frozen layout. */}
          {pinned > 0 && (
            <button
              className="btn ghost"
              onClick={() => {
                if (releaseAllPins(bodiesRef.current.values()) > 0) wake()
              }}
            >
              release {pinned} pin{pinned === 1 ? '' : 's'}
            </button>
          )}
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
        {latest !== null ? (
          <button
            className="pill latest-pill"
            title={latest.text}
            onClick={() => {
              if (latest.sessionId !== undefined) onFocus(sessionNodeId(latest.sessionId))
            }}
          >
            <span className="latest-k">last</span>
            <span className="latest-t mono">{fmtClock(latest.at)}</span>
            {latest.sessionId !== undefined && snapshot.sessions[latest.sessionId] !== undefined && (
              <span className="latest-who" style={{ color: laneColor(snapshot, latest.sessionId) }}>
                {snapshot.sessions[latest.sessionId]?.humanName}
              </span>
            )}
            <span className="latest-text">{latest.text}</span>
          </button>
        ) : (
          // Keeps the flex row balanced so the gesture pill stays centred.
          <span className="pill-spacer" />
        )}
      </div>

      {cardNodes.map(({ node, interactive }) => {
        const p = screenPos.get(node.id)
        if (!p) return null
        return (
          <FloatingCard
            key={`${node.id}-${interactive ? 'pinned' : 'hover'}`}
            node={node}
            snapshot={snapshot}
            clockOffset={clockOffset}
            frozenNow={frozenNow}
            tier={tier}
            sx={p.x}
            sy={p.y}
            // The card clears the hit circle, not the glyph: covering the hit circle is
            // what took the node's own clicks away from it.
            sr={node.radius * HIT_RADIUS_K * cam.k}
            viewport={viewport}
            interactive={interactive}
            onClose={() => onFocus(null)}
          />
        )
      })}
    </div>
  )
}
