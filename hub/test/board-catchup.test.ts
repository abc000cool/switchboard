// The catch-up panel's arithmetic (board/src/readouts.ts). It is the board's answer to
// "what did I miss", so every number on it is a claim about the hub's own record — and a
// wrong one is worse than no panel, because the reader has no way to tell.
//
// Reachable from here for the same reason board/src/flashqueue.ts is: readouts.ts is pure
// and DOM-free.

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import { catchUp } from '../board/src/readouts.ts'
import { ACTIVITY_CAP, DENIAL_CAP, NOTICE_CAP, PROMPT_CAP, SYNC_LOG_CAP } from '../src/state.ts'

const T0 = 1_800_000_000_000
const SINCE = T0 - 600_000

function snap(over: Record<string, unknown> = {}): never {
  return {
    at: T0,
    rev: 1,
    repo: {},
    sessions: {},
    tasks: {},
    leases: {},
    contracts: {},
    notices: [],
    activity: [],
    denials: [],
    syncLog: [],
    prompts: [],
    ...over,
  } as never
}

const syncEvent = (over: Record<string, unknown>) => ({
  id: 's1',
  rev: 1,
  sessionId: 'sessA',
  taskId: 'T-01',
  files: ['src/a.ts'],
  contractsTouched: [],
  buildResult: 'green',
  kind: 'merge',
  at: T0,
  ...over,
})

const notice = (over: Record<string, unknown>) => ({
  id: 'n1',
  toSessionId: 'dashboard',
  kind: 'info',
  severity: 'info',
  message: 'deploying at 17:00, holding merges',
  at: T0,
  delivered: false,
  ...over,
})

describe('catch-up: the build gate never held anything that reached the sync log', () => {
  test('an ungated merge is a merge that landed, not a sync the gate stopped', () => {
    // The regression: widening SyncEvent.buildResult with 'ungated' met a reader that
    // treated every non-green entry as gate-held, so a hub with no gate reported the exact
    // opposite of what happened — and suppressed the true "merges to live" line doing it.
    const c = catchUp(snap({ syncLog: [syncEvent({ buildResult: 'ungated' })] }), SINCE)
    assert.equal(c.merged, 1, 'it reached the live branch')
    assert.equal(c.reverted, 0)
    assert.equal(c.ungated, 1, 'and nothing verified it')
  })

  test('a gated merge is not reported as unverified', () => {
    const c = catchUp(snap({ syncLog: [syncEvent({ buildResult: 'green' })] }), SINCE)
    assert.equal(c.merged, 1)
    assert.equal(c.ungated, 0)
  })

  test('an ungated revert counts as a revert, and as unverified', () => {
    const c = catchUp(snap({ syncLog: [syncEvent({ kind: 'revert', buildResult: 'ungated' })] }), SINCE)
    assert.equal(c.reverted, 1)
    assert.equal(c.merged, 0)
    assert.equal(c.ungated, 1)
  })

  test('a window containing only an ungated merge is not quiet', () => {
    const c = catchUp(snap({ syncLog: [syncEvent({ buildResult: 'ungated' })] }), SINCE)
    assert.equal(c.quiet, false, 'something landed on the live branch')
  })
})

describe('catch-up: coverage is only claimed short when the record actually rolled over', () => {
  test('a log below its cap has dropped nothing, so it constrains no window', () => {
    // The first denial ever recorded used to make the panel announce that the hub's record
    // started thirty seconds ago and disown counts that were complete.
    const c = catchUp(snap({ denials: [{ id: 'd1', at: T0 - 30_000 }] }), SINCE)
    assert.equal(c.coversFrom, null, 'one entry is not a coverage floor')
    assert.equal(c.complete, true, 'and the counts above it are complete')
  })

  test('several partly-filled logs still constrain nothing', () => {
    const c = catchUp(
      snap({
        denials: [{ id: 'd1', at: T0 - 30_000 }],
        activity: [{ at: T0 - 20_000, text: 'x', severity: 'info' }],
        syncLog: [syncEvent({ at: T0 - 10_000 })],
      }),
      SINCE,
    )
    assert.equal(c.coversFrom, null)
    assert.equal(c.complete, true)
  })

  test('a log at its cap does constrain the window, and incompleteness is stated', () => {
    const full = Array.from({ length: DENIAL_CAP }, (_, i) => ({ id: `d${i}`, at: SINCE + 1000 + i }))
    const c = catchUp(snap({ denials: full }), SINCE)
    assert.equal(c.coversFrom, SINCE + 1000, 'the oldest surviving entry is the floor')
    assert.equal(c.complete, false, 'the record starts after the mark, so it is short of the window')
  })

  test('a full log whose oldest entry predates the mark covers the window', () => {
    const full = Array.from({ length: SYNC_LOG_CAP }, (_, i) => syncEvent({ id: `s${i}`, at: SINCE - 5000 + i }))
    const c = catchUp(snap({ syncLog: full }), SINCE)
    assert.equal(c.complete, true, 'it rolled over, but not into the window asked for')
  })

  test('every capped log is checked against its own cap, not one shared number', () => {
    // NOTICE_CAP is 800 where the others are 500/200: a shared constant would make a
    // 500-entry notice stream look rolled over when it has dropped nothing.
    const notices = Array.from({ length: 500 }, (_, i) => notice({ id: `n${i}`, at: SINCE + 1000 + i }))
    assert.ok(500 < NOTICE_CAP && 500 >= SYNC_LOG_CAP)
    assert.equal(catchUp(snap({ notices }), SINCE).coversFrom, null)
    const atCap = Array.from({ length: NOTICE_CAP }, (_, i) => notice({ id: `n${i}`, at: SINCE + 1000 + i }))
    assert.equal(catchUp(snap({ notices: atCap }), SINCE).coversFrom, SINCE + 1000)
  })

  test('an empty hub claims no coverage gap', () => {
    const c = catchUp(snap(), SINCE)
    assert.equal(c.coversFrom, null)
    assert.equal(c.complete, true)
    assert.equal(c.quiet, true)
    assert.ok(PROMPT_CAP > 0 && ACTIVITY_CAP > 0)
  })
})

describe('catch-up: a window holding only a room note is not silence', () => {
  test('an info notice is counted, so the panel does not report a quiet period', () => {
    const c = catchUp(snap({ notices: [notice({ at: T0 - 120_000 })] }), SINCE)
    assert.equal(c.notes, 1)
    assert.equal(c.quiet, false, 'a note from the board is a thing that happened')
  })

  test('block and warn notices keep their own counts', () => {
    const c = catchUp(
      snap({
        notices: [
          notice({ id: 'a', severity: 'block', kind: 'overlap_denied' }),
          notice({ id: 'b', severity: 'warn', kind: 'sync_event' }),
          notice({ id: 'c', severity: 'info' }),
        ],
      }),
      SINCE,
    )
    assert.equal(c.blocks, 1)
    assert.equal(c.warns, 1)
    assert.equal(c.notes, 1)
  })

  test('a notice older than the mark is outside the window', () => {
    const c = catchUp(snap({ notices: [notice({ at: SINCE - 1 })] }), SINCE)
    assert.equal(c.notes, 0)
    assert.equal(c.quiet, true)
  })
})
