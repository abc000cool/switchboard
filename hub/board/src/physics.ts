// Force-directed layout, written here so the board ships zero extra dependencies.
// Velocity-Verlet integration over Coulomb-style node repulsion, Hooke spring edges, a
// weak pull toward the origin inside a soft rectangular box, and a positional overlap
// solver that keeps two node discs from ever resting on top of each other.
//
// Nothing in this module reads a clock or Math.random: initial positions come from a
// hash of the node id, so the same graph always lays out the same way — a demo that
// looks identical on the second run, and a step function a unit test can pin down.
//
// Scale is a parameter, not a constant. `layoutFor` sizes the whole force field to the
// area the graph is actually allowed to occupy and to how many nodes have to share it,
// so a fixed set of magic numbers can never collapse a 20-node graph into a blob in the
// middle of a 2560px canvas.

export type Body = {
  id: string
  x: number
  y: number
  vx: number
  vy: number
  ax: number
  ay: number
  mass: number
  /** Collision radius: no two bodies come to rest closer than r1 + r2 + collisionPadding. */
  radius: number
  /** Dropped by a human drag: forces still compute around it, it just never moves. */
  pinned: boolean
}

export type Spring = { a: string; b: string; length: number; stiffness: number }

export type PhysicsConfig = {
  /** Coulomb constant: repulsion is repulsion / r², softened by minDistance. */
  repulsion: number
  /** Below this separation the repulsion stops growing, so coincident nodes cannot explode. */
  minDistance: number
  /** Velocity retained per second of simulated time. Heavily overdamped on purpose: the
   *  layout is a relaxation, and an underdamped one rings for fifteen seconds. */
  damping: number
  /** Spring constant applied to (distance − rest length). */
  springK: number
  /** Weak pull toward the origin — it only decides where a graph too small to touch the
   *  walls ends up sitting. */
  gravity: number
  /** Half-width of the soft box the layout is confined to, in world units. */
  boundX: number
  /** Half-height of that box. */
  boundY: number
  /** Restoring acceleration per unit of wall penetration. */
  boundK: number
  /** World units per second; keeps a settling burst from throwing nodes off screen. */
  maxSpeed: number
  /** Clearance the positional solver keeps between two node discs, in world units. */
  collisionPadding: number
  /** Relaxation passes of that solver per step; overlap chains need more than one. */
  collisionPasses: number
  /** Mean kinetic energy per body under which the frame loop stops scheduling frames.
   *  It travels with the config because it is a *speed* judgement, and speed is only
   *  meaningful against the size of the world the config just built. */
  sleepEnergy: number
}

/** Collision radius assumed for a body whose caller did not supply one. */
export const DEFAULT_NODE_RADIUS = 30

/** Repulsion per unit of node spacing cubed: how firmly the packing resists compression. */
export const REPULSION_K = 0.55

/** Correction to the point-mass approximation behind the fitted centering gravity. */
export const GRAVITY_FIT = 0.55

/** Room left inside the target rectangle for the glyph and label of a node on the rim. */
export const BOUND_MARGIN = 76

/** A layout is asleep once the mean node speed drops under this fraction of its spacing. */
export const SLEEP_SPEED_FRACTION = 0.022

/** Spring rest lengths in graph.ts are quoted against this characteristic node spacing. */
export const BASE_SPACING = 150

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v
}

/** The rectangle the settled graph should fill, and how many nodes must share it. */
export type LayoutArea = { count: number; width: number; height: number }

export type Layout = {
  physics: PhysicsConfig
  /** Half-extents of the ellipse the hash-seeded starting positions are drawn on. */
  spreadX: number
  spreadY: number
  /** Characteristic distance between neighbouring nodes at rest. */
  spacing: number
  /** Multiplier applied to the graph's quoted spring rest lengths. */
  springScale: number
}

/**
 * Size the force field to the space it is allowed to use.
 *
 * The shape of the settled graph is decided by a soft box, not by a gravity well: nodes
 * push each other apart until the walls of the target rectangle stop them, so the cluster
 * takes the aspect of the viewport instead of collapsing into a circular blob in its
 * middle. Repulsion then only has to be strong enough to reach those walls, and it is
 * quoted against the spacing a rectangle of that area affords n nodes — which is what
 * makes the layout grow with the node count rather than pile up.
 */
export function layoutFor(area: LayoutArea): Layout {
  const n = Math.max(1, area.count)
  const boundX = clamp(area.width / 2 - BOUND_MARGIN, 150, 1600)
  const boundY = clamp(area.height / 2 - BOUND_MARGIN, 110, 1100)
  const spacing = Math.sqrt((4 * boundX * boundY) / n)
  const repulsion = REPULSION_K * spacing * spacing * spacing
  const sleepSpeed = SLEEP_SPEED_FRACTION * spacing
  return {
    physics: {
      repulsion,
      minDistance: clamp(spacing * 0.5, 46, 300),
      damping: 0.12,
      springK: 3.4,
      // Solved, not guessed: the cluster's free equilibrium radius is where the centering
      // pull matches the n neighbours pushing out, so pinning that radius to the box's own
      // half-width is what makes the graph reach the walls instead of hovering inside them.
      gravity: (GRAVITY_FIT * n * repulsion) / (boundX * boundX * boundX),
      boundX,
      boundY,
      boundK: 26,
      maxSpeed: spacing * 5,
      collisionPadding: 16,
      collisionPasses: 3,
      sleepEnergy: 0.5 * sleepSpeed * sleepSpeed,
    },
    spreadX: boundX * 0.96,
    spreadY: boundY * 0.96,
    spacing,
    springScale: clamp(spacing / BASE_SPACING, 0.7, 3),
  }
}

/** A 14-node graph on a 1280×720 projector: the shape every other size is measured against. */
export const DEFAULT_PHYSICS: PhysicsConfig = layoutFor({ count: 14, width: 1280, height: 600 }).physics

/** Longest step the integrator accepts, in seconds — a backgrounded tab resumes calmly. */
export const MAX_STEP_S = 1 / 30

/** Time constant of the annealing schedule below. */
export const ALPHA_TAU_S = 1.8

/** Alpha at which the layout is declared frozen. */
export const ALPHA_MIN = 0.02

/**
 * Annealing, the way every production force layout does it: forces are scaled by an alpha
 * that decays with wall time, so the simulation reaches sleep in bounded time however slow
 * its slowest mode is. Without it a 14-node graph creeps for twenty seconds at a speed
 * nobody can see and a laptop fan can — the honest CPU contract needs a clock, not luck.
 * A drag or a new node resets alpha to 1; ALPHA_TAU_S then gives roughly six seconds.
 */
export function coolAlpha(alpha: number, dt: number): number {
  return alpha * Math.exp(-Math.min(dt, MAX_STEP_S) / ALPHA_TAU_S)
}

/** FNV-1a, 32-bit. The only source of "randomness" in the layout. */
export function hash32(text: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

/**
 * Deterministic starting point: the id's hash read as an angle plus a radius, on an
 * ellipse the size of the box the layout will settle into. Seeding at the final scale is
 * not cosmetic — a graph that starts as a tight knot has to spend its first few seconds
 * exploding outward, and those are the seconds a demo is being watched.
 */
export function seedPosition(id: string, spreadX: number, spreadY = spreadX): { x: number; y: number } {
  const h = hash32(id)
  const angle = ((h & 0xffff) / 0x10000) * Math.PI * 2
  const unit = 0.36 + 0.64 * (((h >>> 16) & 0xffff) / 0x10000)
  return { x: Math.cos(angle) * spreadX * unit, y: Math.sin(angle) * spreadY * unit }
}

export function makeBody(
  id: string,
  spreadX: number,
  mass = 1,
  radius = DEFAULT_NODE_RADIUS,
  spreadY = spreadX,
): Body {
  const seed = seedPosition(id, spreadX, spreadY)
  return { id, x: seed.x, y: seed.y, vx: 0, vy: 0, ax: 0, ay: 0, mass, radius, pinned: false }
}

/**
 * How many bodies a human has dropped out of the simulation. A pin is invisible from the
 * physics' side — a pinned body simply stops moving — so the surface has to be able to
 * count them to say so and to offer a way back.
 */
export function pinnedCount(bodies: Iterable<Body>): number {
  let n = 0
  for (const b of bodies) if (b.pinned) n += 1
  return n
}

/** Hands every pinned body back to the force layout; returns how many were released. */
export function releaseAllPins(bodies: Iterable<Body>): number {
  let n = 0
  for (const b of bodies) {
    if (!b.pinned) continue
    b.pinned = false
    n += 1
  }
  return n
}

/**
 * Push overlapping pairs apart along the line between them, positionally — forces alone
 * only ever make overlap expensive, never impossible, and "unreadable pile of glyphs" is
 * exactly the failure a soft constraint permits. Displacement is shared by inverse mass,
 * a pinned body absorbs none of it, and pairs are visited in array order so two runs of
 * the same graph resolve identically. Velocities are untouched: this is a constraint, not
 * a collision impulse, so it cannot inject energy and cannot keep the frame loop awake.
 */
export function resolveOverlaps(bodies: Body[], cfg: PhysicsConfig): void {
  const n = bodies.length
  for (let pass = 0; pass < cfg.collisionPasses; pass += 1) {
    for (let i = 0; i < n; i += 1) {
      const a = bodies[i] as Body
      for (let j = i + 1; j < n; j += 1) {
        const b = bodies[j] as Body
        if (a.pinned && b.pinned) continue
        const need = a.radius + b.radius + cfg.collisionPadding
        let dx = b.x - a.x
        let dy = b.y - a.y
        let d = Math.hypot(dx, dy)
        if (d >= need) continue
        if (d === 0) {
          const bias = ((hash32(a.id + b.id) & 0xffff) / 0x10000) * Math.PI * 2
          dx = Math.cos(bias)
          dy = Math.sin(bias)
          d = 1
        }
        const overlap = need - d
        const ux = dx / d
        const uy = dy / d
        const shareA = a.pinned ? 0 : b.pinned ? 1 : b.mass / (a.mass + b.mass)
        const shareB = 1 - shareA
        a.x -= ux * overlap * shareA
        a.y -= uy * overlap * shareA
        b.x += ux * overlap * shareB
        b.y += uy * overlap * shareB
      }
    }
  }
}

/**
 * One velocity-Verlet step. Advances positions with the accelerations from the previous
 * step, resolves overlaps positionally, recomputes accelerations, then closes the velocity
 * update with the average of the two. Returns mean kinetic energy per body — the caller's
 * sleep signal, and unaffected by the overlap solver by construction.
 *
 * `alpha` is the caller's annealing level (see `coolAlpha`); it scales every force but not
 * the overlap solver, so a freezing layout still refuses to leave two glyphs stacked.
 */
export function stepLayout(
  bodies: Body[],
  springs: Spring[],
  cfg: PhysicsConfig,
  dt: number,
  alpha = 1,
): number {
  const n = bodies.length
  if (n === 0) return 0
  const h = Math.min(dt, MAX_STEP_S)

  for (const b of bodies) {
    if (b.pinned) {
      b.vx = 0
      b.vy = 0
      continue
    }
    b.x += b.vx * h + 0.5 * b.ax * h * h
    b.y += b.vy * h + 0.5 * b.ay * h * h
  }

  resolveOverlaps(bodies, cfg)

  const nax = new Float64Array(n)
  const nay = new Float64Array(n)
  const index = new Map<string, number>()
  for (let i = 0; i < n; i += 1) index.set((bodies[i] as Body).id, i)

  const minD2 = cfg.minDistance * cfg.minDistance
  for (let i = 0; i < n; i += 1) {
    const a = bodies[i] as Body
    for (let j = i + 1; j < n; j += 1) {
      const b = bodies[j] as Body
      let dx = a.x - b.x
      let dy = a.y - b.y
      let d2 = dx * dx + dy * dy
      if (d2 === 0) {
        // Coincident bodies: separate them along a direction fixed by their ids, never at random.
        const bias = ((hash32(a.id + b.id) & 0xffff) / 0x10000) * Math.PI * 2
        dx = Math.cos(bias) * 0.5
        dy = Math.sin(bias) * 0.5
        d2 = 0.25
      }
      if (d2 < minD2) d2 = minD2
      const d = Math.sqrt(dx * dx + dy * dy) || 1
      const force = cfg.repulsion / d2
      const fx = (dx / d) * force
      const fy = (dy / d) * force
      nax[i] = (nax[i] as number) + fx / a.mass
      nay[i] = (nay[i] as number) + fy / a.mass
      nax[j] = (nax[j] as number) - fx / b.mass
      nay[j] = (nay[j] as number) - fy / b.mass
    }
  }

  for (const s of springs) {
    const i = index.get(s.a)
    const j = index.get(s.b)
    if (i === undefined || j === undefined) continue
    const a = bodies[i] as Body
    const b = bodies[j] as Body
    const dx = b.x - a.x
    const dy = b.y - a.y
    const d = Math.sqrt(dx * dx + dy * dy) || 1
    // A spring shorter than the two discs put together would fight the overlap solver
    // forever; the rest length is floored at the separation the solver already enforces.
    const rest = Math.max(s.length, a.radius + b.radius + cfg.collisionPadding)
    const force = cfg.springK * s.stiffness * (d - rest)
    const fx = (dx / d) * force
    const fy = (dy / d) * force
    nax[i] = (nax[i] as number) + fx / a.mass
    nay[i] = (nay[i] as number) + fy / a.mass
    nax[j] = (nax[j] as number) - fx / b.mass
    nay[j] = (nay[j] as number) - fy / b.mass
  }

  // Centering, then the walls. Both are accelerations rather than forces: a heavy node
  // must not sag out of the box just because it is heavy.
  for (let i = 0; i < n; i += 1) {
    const b = bodies[i] as Body
    nax[i] = (nax[i] as number) - cfg.gravity * b.x
    nay[i] = (nay[i] as number) - cfg.gravity * b.y
    const overX = Math.abs(b.x) - cfg.boundX
    if (overX > 0) nax[i] = (nax[i] as number) - cfg.boundK * overX * Math.sign(b.x)
    const overY = Math.abs(b.y) - cfg.boundY
    if (overY > 0) nay[i] = (nay[i] as number) - cfg.boundK * overY * Math.sign(b.y)
  }

  const decay = Math.pow(cfg.damping, h)
  let energy = 0
  for (let i = 0; i < n; i += 1) {
    const b = bodies[i] as Body
    const ax = (nax[i] as number) * alpha
    const ay = (nay[i] as number) * alpha
    if (b.pinned) {
      b.ax = 0
      b.ay = 0
      b.vx = 0
      b.vy = 0
      continue
    }
    b.vx = (b.vx + 0.5 * (b.ax + ax) * h) * decay
    b.vy = (b.vy + 0.5 * (b.ay + ay) * h) * decay
    const speed = Math.hypot(b.vx, b.vy)
    if (speed > cfg.maxSpeed) {
      b.vx = (b.vx / speed) * cfg.maxSpeed
      b.vy = (b.vy / speed) * cfg.maxSpeed
    }
    b.ax = ax
    b.ay = ay
    energy += 0.5 * b.mass * (b.vx * b.vx + b.vy * b.vy)
  }
  return energy / n
}

export type Bounds = { minX: number; minY: number; maxX: number; maxY: number }

/** Bounds of the drawn glyphs, not just their centres: a fit must not clip a node in half. */
export function boundsOf(bodies: Body[], pad: number): Bounds | null {
  if (bodies.length === 0) return null
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const b of bodies) {
    if (b.x - b.radius < minX) minX = b.x - b.radius
    if (b.y - b.radius < minY) minY = b.y - b.radius
    if (b.x + b.radius > maxX) maxX = b.x + b.radius
    if (b.y + b.radius > maxY) maxY = b.y + b.radius
  }
  return { minX: minX - pad, minY: minY - pad, maxX: maxX + pad, maxY: maxY + pad }
}
