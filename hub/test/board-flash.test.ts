// The flash queue's arithmetic (board/src/flashqueue.ts), which decides how long a burst of
// refusals takes the projector's map away from the room.
//
// This is the first hub test to reach into board/src, and it can because that module is
// deliberately DOM-free — the board's other pure logic (graph.ts, palette.ts, readouts.ts)
// is reachable the same way. Everything else about the board is covered by the harnesses in
// board/test/, which need a browser engine and so cannot run in CI.

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import { admitFlashes, EMPTY_FLASH_QUEUE, retireFlash } from '../board/src/flashqueue.ts'
import type { Notice } from '../src/types.ts'

const MAX = 3

function denial(n: number): Notice {
  return {
    id: `notice-${n}`,
    toSessionId: 'dashboard',
    kind: 'overlap_denied',
    severity: 'block',
    message: `src/api/cart.ts is leased by Maya's session until 14:0${n}.`,
    at: 1_800_000_000_000 + n,
    delivered: false,
  } as Notice
}

const burst = (n: number): Notice[] => Array.from({ length: n }, (_, i) => denial(i))

describe('flash queue: a burst of refusals cannot black out the projector', () => {
  test('a burst inside the cap is shown in full and claims no overflow', () => {
    const q = admitFlashes(EMPTY_FLASH_QUEUE, burst(3), MAX)
    assert.equal(q.queue.length, 3)
    assert.equal(q.overflow, 0)
    assert.deepEqual(
      q.queue.map((n) => n.id),
      ['notice-0', 'notice-1', 'notice-2'],
      'arrival order is preserved',
    )
  })

  test('a burst past the cap admits the cap and counts the rest', () => {
    // The reported failure: six simultaneous denials held the scrim over the map for
    // 6 x 3s. Three are shown; the other three are stated as a count.
    const q = admitFlashes(EMPTY_FLASH_QUEUE, burst(6), MAX)
    assert.equal(q.queue.length, MAX, 'the scrim is bounded at three flashes')
    assert.equal(q.overflow, 3, 'and the three it turned away are not silently gone')
  })

  test('nothing is lost across two frames arriving mid-burst', () => {
    // Two SSE frames inside one burst: whatever the second cannot fit is added to what the
    // first already counted, so admitted + overflow always accounts for every arrival.
    const first = admitFlashes(EMPTY_FLASH_QUEUE, burst(2), MAX)
    const second = admitFlashes(first, burst(4), MAX)
    assert.equal(second.queue.length, MAX)
    assert.equal(second.queue.length + second.overflow, 6, 'every arrival is either shown or counted')
  })

  test('a full queue admits nothing more and counts all of it', () => {
    const full = admitFlashes(EMPTY_FLASH_QUEUE, burst(MAX), MAX)
    const after = admitFlashes(full, burst(5), MAX)
    assert.equal(after.queue.length, MAX)
    assert.equal(after.overflow, 5)
  })

  test('an empty arrival is not an event, and changes nothing', () => {
    const q = admitFlashes(EMPTY_FLASH_QUEUE, [], MAX)
    assert.equal(q, EMPTY_FLASH_QUEUE, 'the same object: a frame with no fresh notice is a no-op')
  })

  test('retiring works down the queue in order and ends the burst with its count', () => {
    let q = admitFlashes(EMPTY_FLASH_QUEUE, burst(6), MAX)
    assert.equal(q.overflow, 3)

    q = retireFlash(q)
    assert.deepEqual(
      q.queue.map((n) => n.id),
      ['notice-1', 'notice-2'],
    )
    assert.equal(q.overflow, 3, 'the count stands while the burst is still on screen')

    q = retireFlash(q)
    assert.equal(q.overflow, 3)

    q = retireFlash(q)
    assert.equal(q.queue.length, 0)
    assert.equal(q.overflow, 0, 'the burst is over, so its count does not follow the next one')
  })

  test('retiring an empty queue is a no-op rather than a negative length', () => {
    const q = retireFlash(EMPTY_FLASH_QUEUE)
    assert.equal(q.queue.length, 0)
    assert.equal(q.overflow, 0)
  })

  test('the total time the map is covered is bounded by the cap, not by the burst', () => {
    // The property the fix exists for, stated directly: 50 simultaneous refusals cover the
    // map for the same three flashes as three do.
    const FLASH_MS = 3000
    const huge = admitFlashes(EMPTY_FLASH_QUEUE, burst(50), MAX)
    assert.equal(huge.queue.length * FLASH_MS, MAX * FLASH_MS)
    assert.equal(huge.overflow, 47)
  })
})
