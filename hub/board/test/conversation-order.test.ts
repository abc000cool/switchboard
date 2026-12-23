import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { OperatorPrompt } from '../../src/types.ts'
import { orderConversation, type TranscriptTurn } from '../src/session.ts'

function turn(seq: number, at: number, text = `turn-${seq}`): TranscriptTurn {
  return { seq, at, role: 'assistant', text, tools: [] }
}

function prompt(id: string, at: number, text = `prompt-${id}`): OperatorPrompt {
  return {
    id,
    sessionId: 'sess-1',
    operator: 'op',
    text,
    at,
    delivered: true,
  }
}

test('orderConversation interleaves turns and prompts chronologically', () => {
  const ordered = orderConversation(
    [turn(1, 1000), turn(2, 3000), turn(3, 5000)],
    [prompt('p1', 2000), prompt('p2', 4000)],
  )
  assert.deepEqual(
    ordered.map((e) => (e.kind === 'turn' ? `t${e.turn.seq}` : e.prompt.id)),
    ['t1', 'p1', 't2', 'p2', 't3'],
  )
})

test('orderConversation places turns before prompts on equal timestamps and sorts ties stably', () => {
  const ordered = orderConversation(
    [turn(2, 1000), turn(1, 1000)],
    [prompt('p2', 1000), prompt('p1', 1000)],
  )
  assert.deepEqual(
    ordered.map((e) => (e.kind === 'turn' ? `t${e.turn.seq}` : e.prompt.id)),
    ['t1', 't2', 'p1', 'p2'],
  )
})
