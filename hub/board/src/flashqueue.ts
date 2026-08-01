// The flash queue (spec §24). Each flash dims the entire map behind it for three seconds
// so a refusal is unambiguously the only thing on the projector — which makes the queue's
// length a decision about how long the room cannot see the map.
//
// Unbounded, it was the wrong decision at the worst moment: six agents colliding on one
// file is both the most likely burst and the exact moment somebody wants to look at the
// graph, and it blacked the wall out for eighteen seconds. Bounded, the burst still has to
// be stated — a refusal that silently never appeared is worse than one summarised — so what
// does not fit is counted, and the count rides on the flashes that do.
//
// Pure and DOM-free on purpose: app.tsx holds this in one piece of state and does nothing
// to it that is not here, so the arithmetic is checkable without a browser.

import type { Notice } from '../../src/types.ts'

export type FlashQueue = {
  /** Flashes still to show, in arrival order; the head is on screen. */
  queue: readonly Notice[]
  /** Arrivals this burst that the cap turned away, and that the head therefore speaks for. */
  overflow: number
}

export const EMPTY_FLASH_QUEUE: FlashQueue = { queue: [], overflow: 0 }

/**
 * Admit as many of `fresh` as the cap leaves room for and count the rest.
 *
 * Callers pass every fresh notice rather than pre-trimming, because the count of what was
 * turned away is only correct if the same step decides both — computing the free room in one
 * place and the overflow in another races a second frame arriving mid-burst.
 */
export function admitFlashes(current: FlashQueue, fresh: readonly Notice[], max: number): FlashQueue {
  if (fresh.length === 0) return current
  const room = Math.max(0, max - current.queue.length)
  const taken = fresh.slice(0, room)
  return {
    queue: [...current.queue, ...taken],
    overflow: current.overflow + (fresh.length - taken.length),
  }
}

/**
 * Retire the flash now on screen. Emptying the queue ends the burst, and the overflow count
 * describes that burst alone — carrying it into the next one would attribute refusals to an
 * event they had nothing to do with.
 */
export function retireFlash(current: FlashQueue): FlashQueue {
  const queue = current.queue.slice(1)
  return { queue, overflow: queue.length === 0 ? 0 : current.overflow }
}
