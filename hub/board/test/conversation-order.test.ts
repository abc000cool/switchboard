import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { OperatorPrompt } from '../../src/types.ts'
import { orderConversation, type TranscriptTurn } from '../src/session.ts'

function turn(seq: number, at: number, text = `turn-${seq}`): TranscriptTurn {
  return { seq, at, role: 'assistant', text, tools: [] }
}

function prompt(
  id: string,
  at: number,
  options: { delivered?: boolean; deliveredAt?: number; text?: string } = {},
): OperatorPrompt {
  return {
    id,
    sessionId: 'sess-1',
    operator: 'op',
    text: options.text ?? `prompt-${id}`,
    at,
    delivered: options.delivered ?? true,
    ...(options.deliveredAt !== undefined ? { deliveredAt: options.deliveredAt } : {}),
  }
}

test('orderConversation interleaves turns and delivered prompts by deliveredAt (falling back to at)', () => {
  const ordered = orderConversation(
    [turn(1, 1000), turn(2, 3000), turn(3, 5000)],
    [
      // Written at 500, delivered at 4000 -> appears between t2 (3000) and t3 (5000).
      prompt('p-delivered', 500, { deliveredAt: 4000 }),
      // Missing deliveredAt -> falls back to at (2000).
      prompt('p-fallback', 2000),
    ],
  )
  assert.deepEqual(
    ordered.map((e) => (e.kind === 'turn' ? `t${e.turn.seq}` : e.prompt.id)),
    ['t1', 'p-fallback', 't2', 'p-delivered', 't3'],
  )
})

test('orderConversation places prompt before turn on equal timestamps and preserves seq order', () => {
  const ordered = orderConversation(
    // seq 2 has an earlier clock than seq 1; seq order must still hold.
    [turn(2, 900), turn(1, 1000)],
    [prompt('p2', 1000), prompt('p1', 1000)],
  )
  assert.deepEqual(
    ordered.map((e) => (e.kind === 'turn' ? `t${e.turn.seq}` : e.prompt.id)),
    ['p1', 'p2', 't1', 't2'],
  )
})

test('orderConversation keeps undelivered prompts after all turns', () => {
  const ordered = orderConversation(
    [turn(1, 1000), turn(2, 5000)],
    [
      prompt('p-waiting', 100, { delivered: false }),
      prompt('p-delivered', 2000, { delivered: true, deliveredAt: 2500 }),
    ],
  )
  assert.deepEqual(
    ordered.map((e) => (e.kind === 'turn' ? `t${e.turn.seq}` : e.prompt.id)),
    ['t1', 'p-delivered', 't2', 'p-waiting'],
  )
})
