// Fast-path latency instrumentation. The spec's headline claim is a sub-50ms hub-side
// decision (ARCHITECTURE §2 "latency honesty"); this is what measures it. A fixed
// Float64Array ring holds the newest N samples, so recording costs one monotonic clock
// read plus one slot write — no allocation, no growth, no clock skew from wall time.
// Percentiles are computed on read (board snapshot / healthz), never on the hot path.

import type { FastPathLatency } from './types.ts'

export const LATENCY_WINDOW = 512

export type LatencyWindow = {
  /** Record one decision's hub-side duration in milliseconds. */
  record: (ms: number) => void
  /** Nearest-rank percentiles over the window, plus lifetime decision count. */
  stats: () => FastPathLatency
}

/** Nearest-rank percentile over an ascending array: p50 of 1..100 is 50, p95 is 95. */
export function percentile(sortedAscending: number[], fraction: number): number {
  if (sortedAscending.length === 0) return 0
  const rank = Math.ceil(fraction * sortedAscending.length)
  const index = Math.min(sortedAscending.length - 1, Math.max(0, rank - 1))
  return sortedAscending[index] as number
}

export function createLatencyWindow(size: number = LATENCY_WINDOW): LatencyWindow {
  const slots = new Float64Array(Math.max(1, size))
  let next = 0
  let total = 0

  return {
    record(ms: number): void {
      // A negative or non-finite sample would poison max and the percentiles; a
      // clock that misbehaves is not a measurement.
      if (!Number.isFinite(ms) || ms < 0) return
      slots[next] = ms
      next = (next + 1) % slots.length
      total += 1
    },
    stats(): FastPathLatency {
      const count = Math.min(total, slots.length)
      if (count === 0) return { count: 0, total, p50: 0, p95: 0, max: 0 }
      const sorted = Array.from(slots.subarray(0, count)).sort((a, b) => a - b)
      return {
        count,
        total,
        p50: round(percentile(sorted, 0.5)),
        p95: round(percentile(sorted, 0.95)),
        max: round(sorted[count - 1] as number),
      }
    },
  }
}

/** Microsecond resolution is the honest floor for a monotonic clock read either side. */
function round(ms: number): number {
  return Math.round(ms * 1000) / 1000
}
