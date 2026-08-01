// Reconciling the locally-held prompt rows against the hub's own queue
// (board/src/session.ts). The rule the board sells is that a send is never shown as
// delivered unless the hub said so, and never silently disappears — these pin both ends.

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import { reconcilePending, type PendingPrompt } from '../board/src/session.ts'
import type { OperatorPrompt } from '../src/types.ts'

const T0 = 1_800_000_000_000

const row = (over: Partial<PendingPrompt> = {}): PendingPrompt => ({
  key: 'k1',
  sessionId: 's-maya',
  operator: 'ansh',
  text: 'hold the cart type until T-01 syncs',
  at: T0,
  phase: 'queued',
  ...over,
})

const queued = (over: Partial<OperatorPrompt> = {}) =>
  ({
    id: 'p1',
    sessionId: 's-maya',
    operator: 'ansh',
    text: 'hold the cart type until T-01 syncs',
    at: T0,
    state: 'pending',
    ...over,
  }) as OperatorPrompt

describe('pending prompts: a lost response is not a lost prompt', () => {
  test('a failed row whose words are in the hub queue stands down', () => {
    // The hub committed the queue mutation and the connection broke before it answered.
    // Keeping the row showed one prompt as both delivered and not sent, and the retry it
    // offered would have put the same instruction into the agent twice.
    const kept = reconcilePending([row({ phase: 'failed', error: 'Failed to fetch' })], [queued()])
    assert.deepEqual(kept, [], 'the queue proves it landed')
  })

  test('a failed row with nothing matching it in the queue stays', () => {
    const failed = row({ phase: 'failed', error: 'Failed to fetch' })
    const kept = reconcilePending([failed], [])
    assert.equal(kept.length, 1, 'a send that really did not land is never swallowed')
    assert.equal(kept[0]?.phase, 'failed')
  })

  test('a failed row is not cleared by another session holding the same words', () => {
    const failed = row({ phase: 'failed' })
    const kept = reconcilePending([failed], [queued({ sessionId: 's-dev' })])
    assert.equal(kept.length, 1, 'the match is per session, not per phrase')
  })

  test('a queued row stands down when its own id appears', () => {
    const kept = reconcilePending([row({ promptId: 'p1' })], [queued({ id: 'p1' })])
    assert.deepEqual(kept, [])
  })

  test('a queued row with an id waits for THAT id, not for similar words', () => {
    const kept = reconcilePending([row({ promptId: 'p1' })], [queued({ id: 'p2' })])
    assert.equal(kept.length, 1)
  })

  test('the same array is returned when nothing reconciled, so React does not re-render', () => {
    const pending = [row()]
    assert.equal(reconcilePending(pending, []), pending)
  })
})
