// Force-directed layout, written here so the board ships zero extra dependencies.
// Velocity-Verlet integration over Coulomb-style node repulsion, Hooke spring edges,
// and a mild pull toward the origin, with velocity damping.
//
// Nothing in this module reads a clock or Math.random: initial positions come from a
// hash of the node id, so the same graph always lays out the same way — a demo that
// looks identical on the second run, and a step function a unit test can pin down.

export type Body = {
  id: string
  x: number
  y: number
  vx: number
  vy: number
  ax: number
  ay: number
  mass: number
  /** Dropped by a human drag: forces still compute around it, it just never moves. */
  pinned: boolean
}

export type Spring = { a: string; b: string; length: number; stiffness: number }

export type PhysicsConfig = {
  /** Coulomb constant: repulsion is repulsion / r², softened by minDistance. */
  repulsion: number
  /** Below this separation the repulsion stops growing, so coincident nodes cannot explode. */
  minDistance: number
  /** Velocity retained per second of simulated time. */
  damping: number
  /** Spring constant applied to (distance − rest length). */
  springK: number
  /** Pull toward the origin, per unit of distance. */
  gravity: number
  /** World units per second; keeps a settling burst from throwing nodes off screen. */
  maxSpeed: number
}

export const DEFAULT_PHYSICS: PhysicsConfig = {
  repulsion: 190_000,
  minDistance: 46,
  damping: 0.72,
  springK: 6.2,
  gravity: 1.6,
  maxSpeed: 900,
}

/** Kinetic energy per body under which the frame loop stops scheduling frames. */
export const SLEEP_ENERGY = 0.6

/** Longest step the integrator accepts, in seconds — a backgrounded tab resumes calmly. */
export const MAX_STEP_S = 1 / 30

/** FNV-1a, 32-bit. The only source of "randomness" in the layout. */
export function hash32(text: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

/** Deterministic starting point: the id's hash read as an angle plus a radius. */
export function seedPosition(id: string, spread: number): { x: number; y: number } {
  const h = hash32(id)
  const angle = ((h & 0xffff) / 0x10000) * Math.PI * 2
  const radius = spread * (0.28 + 0.72 * (((h >>> 16) & 0xffff) / 0x10000))
  return { x: Math.cos(angle) * radius, y: Math.sin(angle) * radius }
}

export function makeBody(id: string, spread: number, mass = 1): Body {
  const seed = seedPosition(id, spread)
  return { id, x: seed.x, y: seed.y, vx: 0, vy: 0, ax: 0, ay: 0, mass, pinned: false }
}

/**
 * One velocity-Verlet step. Advances positions with the accelerations from the previous
 * step, recomputes accelerations, then closes the velocity update with the average of the
 * two. Returns mean kinetic energy per body — the caller's sleep signal.
 */
export function stepLayout(bodies: Body[], springs: Spring[], cfg: PhysicsConfig, dt: number): number {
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
    const force = cfg.springK * s.stiffness * (d - s.length)
    const fx = (dx / d) * force
    const fy = (dy / d) * force
    nax[i] = (nax[i] as number) + fx / a.mass
    nay[i] = (nay[i] as number) + fy / a.mass
    nax[j] = (nax[j] as number) - fx / b.mass
    nay[j] = (nay[j] as number) - fy / b.mass
  }

  for (let i = 0; i < n; i += 1) {
    const b = bodies[i] as Body
    nax[i] = (nax[i] as number) - cfg.gravity * b.x
    nay[i] = (nay[i] as number) - cfg.gravity * b.y
  }

  const decay = Math.pow(cfg.damping, h)
  let energy = 0
  for (let i = 0; i < n; i += 1) {
    const b = bodies[i] as Body
    const ax = nax[i] as number
    const ay = nay[i] as number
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

export function boundsOf(bodies: Body[], pad: number): Bounds | null {
  if (bodies.length === 0) return null
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const b of bodies) {
    if (b.x < minX) minX = b.x
    if (b.y < minY) minY = b.y
    if (b.x > maxX) maxX = b.x
    if (b.y > maxY) maxY = b.y
  }
  return { minX: minX - pad, minY: minY - pad, maxX: maxX + pad, maxY: maxY + pad }
}
