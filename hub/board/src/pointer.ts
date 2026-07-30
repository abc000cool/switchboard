// Which node a pointer gesture on the graph surface is actually about.
//
// This exists because the honest answer is not `event.target`. Pressing a node captures
// the pointer on the `<svg>` so a drag survives the cursor leaving the glyph, and Chrome
// then retargets that pointer's compatibility mouse events — mousedown, mouseup, click and
// dblclick — at the capturing element. A double-click meant to release a pinned node
// therefore arrives labelled `svg.graph-svg` however precisely it landed, which is why the
// handler sits on the `<svg>` and why the press that opened the click is the fallback
// identity. Without that fallback a node dragged once stays frozen out of the force layout
// until the page is reloaded.
//
// Pure: the DOM arrives as a structural `closest`, so this is unit-testable off a browser.

/** The attribute every node group carries, and the selector that finds it from a child. */
export const NODE_ID_ATTR = 'data-node-id'
export const NODE_SELECTOR = `[${NODE_ID_ATTR}]`

/** How far the second click of a double-click may sit from its press and still count. */
export const RELEASE_SLOP_PX = 6

/**
 * The node's hit circle as a multiple of its glyph radius — a small glyph is still easy to
 * hit. This is the radius the floating card has to clear: the halo around a node is
 * `pointer-events: none` and can be drawn over harmlessly, but anything covering the hit
 * circle takes the node's clicks, which is how a card that flipped the wrong way ended up
 * making its own node unclickable.
 */
export const HIT_RADIUS_K = 1.5

/** The slice of Element this module needs — no DOM lib, and no DOM in the test. */
type ClosestTarget = {
  closest: (selector: string) => { getAttribute: (name: string) => string | null } | null
}

function hasClosest(target: unknown): target is ClosestTarget {
  return typeof target === 'object' && target !== null && typeof (target as ClosestTarget).closest === 'function'
}

/** The node id under an event target, or null when the event landed on open canvas. */
export function nodeIdFromTarget(target: unknown): string | null {
  if (!hasClosest(target)) return null
  return target.closest(NODE_SELECTOR)?.getAttribute(NODE_ID_ATTR) ?? null
}

/** The press that opened a click: which node it landed on, and where it happened. */
export type NodePress = { nodeId: string; x: number; y: number }

/**
 * Which node a double-click releases: the target when it names one, else the node pressed
 * to open the click — accepted only while the click landed within `slop` px of that press,
 * so a double-click on empty canvas after a drag releases nothing.
 */
export function releaseTargetId(input: {
  targetNodeId: string | null
  press: NodePress | null
  x: number
  y: number
  slop: number
}): string | null {
  if (input.targetNodeId !== null) return input.targetNodeId
  const press = input.press
  if (press === null) return null
  const near = Math.abs(input.x - press.x) <= input.slop && Math.abs(input.y - press.y) <= input.slop
  return near ? press.nodeId : null
}
