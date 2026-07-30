// The graph surface: an Obsidian-style force-directed map of the hub's live state.
//
// The frame loop is the CPU contract. requestAnimationFrame only runs while the layout
// still has kinetic energy or a pointer is dragging; below SLEEP_ENERGY it stops
// scheduling frames entirely and a settled board costs nothing. New snapshot data,
// a drag, or a pin release wakes it again. Pulses and edge flow are CSS animations, so
// they keep moving while the simulation sleeps.
//
// Two coordinate spaces: node glyphs and edges live inside the camera transform (they
// zoom like a map); labels are drawn in screen space at a fixed pixel size so they stay
// legible on a projector at any zoom.

import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent } from 'react'
import { neighborhood, type EdgeKind, type Graph, type GraphNode, type NodeKind } from '../graph.ts'
import {
  DEFAULT_PHYSICS,
  MAX_STEP_S,
  SLEEP_ENERGY,
  boundsOf,
  makeBody,
  stepLayout,
  type Body,
  type Spring,
} from '../physics.ts'
import type { BoardSnapshot } from '../model.ts'
import { FloatingCard } from './card.tsx'

const SPREAD = 260
const MIN_ZOOM = 0.25
const MAX_ZOOM = 3.2
const LABEL_ZOOM = 0.45
const CLICK_SLOP_PX = 4
const FIT_PAD = 90

const MASS: Record<NodeKind, number> = { session: 2.6, task: 1.5, contract: 1.3, path: 0.7 }
const STIFFNESS: Record<EdgeKind, number> = {
  claims: 1,
  depends: 0.8,
  holds: 1.25,
  defines: 0.9,
  consumes: 0.5,
  conflict: 0.25,
}

type Camera = { cx: number; cy: number; k: number }

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v
}

function graphSignature(graph: Graph): string {
  return `${graph.nodes.map((n) => n.id).join(',')}|${graph.edges.map((e) => e.id).join(',')}`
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
  onFocus,
}: {
  graph: Graph
  snapshot: BoardSnapshot
  nowSrv: number
  focusId: string | null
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
  const dragRef = useRef<{ pointerId: number; nodeId: string; ox: number; oy: number; moved: number } | null>(null)
  const panRef = useRef<{ pointerId: number; x: number; y: number; moved: number } | null>(null)
  const [, bump] = useReducer((n: number) => n + 1, 0)

  // The layout only needs rebuilding when the node/edge set changes; a status flip on an
  // existing node re-renders without disturbing a settled map.
  const signature = useMemo(() => graphSignature(graph), [graph])

  const toWorld = useCallback((clientX: number, clientY: number): { x: number; y: number } => {
    const rect = svgRef.current?.getBoundingClientRect()
    const c = camRef.current
    const vp = viewportRef.current
    const px = clientX - (rect?.left ?? 0)
    const py = clientY - (rect?.top ?? 0)
    return { x: (px - vp.w / 2) / c.k + c.cx, y: (py - vp.h / 2) / c.k + c.cy }
  }, [])

  const fit = useCallback(() => {
    const bounds = boundsOf([...bodiesRef.current.values()], FIT_PAD)
    const vp = viewportRef.current
    if (!bounds || vp.w === 0 || vp.h === 0) return
    const bw = Math.max(1, bounds.maxX - bounds.minX)
    const bh = Math.max(1, bounds.maxY - bounds.minY)
    const k = clamp(Math.min(vp.w / bw, vp.h / bh), MIN_ZOOM, 1.5)
    setCam((cur) => {
      const next = { cx: (bounds.minX + bounds.maxX) / 2, cy: (bounds.minY + bounds.maxY) / 2, k }
      const same = Math.abs(cur.cx - next.cx) < 1 && Math.abs(cur.cy - next.cy) < 1 && Math.abs(cur.k - next.k) < 0.01
      return same ? cur : next
    })
  }, [])

  const tick = useCallback(
    (t: number) => {
      const prev = lastTRef.current
      lastTRef.current = t
      const dt = prev === 0 ? MAX_STEP_S : (t - prev) / 1000
      const bodies = [...bodiesRef.current.values()]
      const energy = stepLayout(bodies, springsRef.current, DEFAULT_PHYSICS, dt)
      bump()
      if (energy < SLEEP_ENERGY && dragRef.current === null) {
        runningRef.current = false
        if (!userMovedRef.current) fit()
        return
      }
      rafRef.current = requestAnimationFrame(tick)
    },
    [fit],
  )

  const wake = useCallback(() => {
    if (runningRef.current) return
    runningRef.current = true
    lastTRef.current = 0
    rafRef.current = requestAnimationFrame(tick)
  }, [tick])

  useEffect(() => () => cancelAnimationFrame(rafRef.current), [])

  // Reconcile bodies and springs with the derived graph; new nodes enter at their
  // hash-seeded position, departed nodes leave, pins on surviving nodes are preserved.
  useEffect(() => {
    const bodies = bodiesRef.current
    const wanted = new Set(graph.nodes.map((n) => n.id))
    for (const id of [...bodies.keys()]) if (!wanted.has(id)) bodies.delete(id)
    for (const n of graph.nodes) {
      if (!bodies.has(n.id)) bodies.set(n.id, makeBody(n.id, SPREAD, MASS[n.kind]))
    }
    springsRef.current = graph.edges.map((e) => ({
      a: e.source,
      b: e.target,
      length: e.length,
      stiffness: STIFFNESS[e.kind],
    }))
    wake()
  }, [signature, wake])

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
  for (const n of graph.nodes) {
    const b = bodiesRef.current.get(n.id)
    if (!b) continue
    screenPos.set(n.id, { x: (b.x - cam.cx) * cam.k + viewport.w / 2, y: (b.y - cam.cy) * cam.k + viewport.h / 2 })
  }
  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]))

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

        {cam.k > LABEL_ZOOM && (
          <g className="layer-labels">
            {graph.nodes.map((n) => {
              const p = screenPos.get(n.id)
              const b = bodiesRef.current.get(n.id)
              if (!p || !b) return null
              const faded = focusSet !== null && !focusSet.has(n.id)
              const dy = n.radius * cam.k + 22
              return (
                <g key={n.id} className={`label${faded ? ' faded' : ''}${n.ghost ? ' ghost' : ''}`}>
                  <text
                    x={p.x}
                    y={p.y + dy}
                    textAnchor="middle"
                    className={n.kind === 'path' ? 'node-label mono' : 'node-label'}
                    style={{ fill: n.kind === 'session' ? n.color : undefined }}
                  >
                    {n.label}
                  </text>
                  <text x={p.x} y={p.y + dy + 19} textAnchor="middle" className="node-badge">
                    {n.badge}
                  </text>
                </g>
              )
            })}
          </g>
        )}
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
        drag a node to pin it · double-click a node to release · drag the background to pan · wheel to zoom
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
