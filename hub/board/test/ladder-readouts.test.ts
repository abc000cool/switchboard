// The board's view of the escalation ladder, pinned: the overlap ledger read-models and
// their exact wording (board/src/readouts.ts), the lease-mode chip's /healthz parser,
// and the co-edit mark on path nodes (board/src/graph.ts). All pure and DOM-free, in
// the same style as hub/test/board-catchup.test.ts.
//
// Runs with `npx tsx --test board/test/ladder-readouts.test.ts` from hub/. NOTE: the
// `npm test` glob is `test/*.test.ts` and does not reach board/test — wiring this file
// into CI is a one-line hub/package.json change this half does not own.

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import {
  leaseModeTitle,
  overlapStatement,
  overlapVerdictStatement,
  overlapsAsEditor,
  overlapsForHolder,
  overlapsOnLease,
  readLeaseMode,
  type OverlapReadout,
} from '../src/readouts.ts'
import { buildGraph, pathNodeId } from '../src/graph.ts'
import type { BoardSnapshot } from '../src/model.ts'

const T0 = 1_800_000_000_000

function snap(over: Record<string, unknown> = {}): BoardSnapshot {
  return {
    rev: 1,
    repo: { name: 'demo', baseBranch: 'main', liveBranch: 'agents-live' },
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

const session = (id: string, humanName: string) => ({
  id,
  humanId: humanName.toLowerCase(),
  humanName,
  machine: `${humanName.toLowerCase()}-mba`,
  agentKind: 'claude-code',
  color: '#60a5fa',
  status: 'active',
  health: { state: 'working' },
  sync: { behindLive: 0, lastPullAt: T0, lastPullOk: true },
  currentTaskId: null,
  lastPrompt: '',
  lastSeen: T0,
})

const lease = (over: Record<string, unknown> = {}) => ({
  id: 'L1',
  sessionId: 'sessA',
  humanId: 'ansh',
  taskId: null,
  paths: ['src/a.ts'],
  status: 'held',
  grantedAt: T0 - 60_000,
  expiresAt: T0 + 300_000,
  intent: '',
  editCount: 4,
  deferredEdits: [],
  ...over,
})

const overlap = (over: Record<string, unknown> = {}) => ({
  sessionId: 'sessB',
  humanId: 'dev',
  firstAt: T0 - 30_000,
  lastAt: T0 - 5_000,
  editCount: 3,
  ...over,
})

function twoSessionSnap(leaseOver: Record<string, unknown> = {}): BoardSnapshot {
  return snap({
    sessions: { sessA: session('sessA', 'Ansh'), sessB: session('sessB', 'Dev') },
    leases: { L1: lease(leaseOver) },
  })
}

describe('overlap ledger read-models', () => {
  test('an overlap on a held lease is read out with both parties resolved to names', () => {
    const s = twoSessionSnap({ overlaps: [overlap()] })
    const out = overlapsOnLease(s, s.leases['L1'] as never)
    assert.equal(out.length, 1)
    const o = out[0] as OverlapReadout
    assert.equal(o.holderName, 'Ansh')
    assert.equal(o.otherName, 'Dev')
    assert.equal(o.paths.length, 1)
    assert.equal(o.editCount, 3)
    assert.equal(o.verdict, undefined)
  })

  test('an overlapper no longer in the snapshot falls back to its recorded humanId', () => {
    const s = snap({
      sessions: { sessA: session('sessA', 'Ansh') },
      leases: { L1: lease({ overlaps: [overlap()] }) },
    })
    const out = overlapsOnLease(s, s.leases['L1'] as never)
    assert.equal((out[0] as OverlapReadout).otherName, 'dev')
  })

  test('the ledger is read from both ends: the holder sees it, and so does the editor', () => {
    const s = twoSessionSnap({ overlaps: [overlap()] })
    assert.equal(overlapsForHolder(s, 'sessA', T0).length, 1)
    assert.equal(overlapsForHolder(s, 'sessB', T0).length, 0, 'sessB holds no lease')
    assert.equal(overlapsAsEditor(s, 'sessB', T0).length, 1)
    assert.equal(overlapsAsEditor(s, 'sessA', T0).length, 0, 'sessA is the holder, not the overlapper')
  })

  test('a lease that is expired or released carries its ledger out of every readout', () => {
    const expired = twoSessionSnap({ overlaps: [overlap()], expiresAt: T0 - 1 })
    assert.equal(overlapsForHolder(expired, 'sessA', T0).length, 0)
    assert.equal(overlapsAsEditor(expired, 'sessB', T0).length, 0)
    const released = twoSessionSnap({ overlaps: [overlap()], status: 'released' })
    assert.equal(overlapsForHolder(released, 'sessA', T0).length, 0)
  })

  test('a lease written before the ladder (no overlaps array) reads as no overlaps', () => {
    const s = twoSessionSnap()
    assert.equal(overlapsOnLease(s, s.leases['L1'] as never).length, 0)
    assert.equal(overlapsForHolder(s, 'sessA', T0).length, 0)
  })

  test('entries come newest-activity-first', () => {
    const s = twoSessionSnap({
      overlaps: [
        overlap({ sessionId: 'sessB', lastAt: T0 - 60_000 }),
        overlap({ sessionId: 'sessC', humanId: 'eve', lastAt: T0 - 1_000 }),
      ],
    })
    const out = overlapsForHolder(s, 'sessA', T0)
    assert.deepEqual(
      out.map((o) => o.otherSessionId),
      ['sessC', 'sessB'],
    )
  })
})

describe('overlap wording: a single-path lease may say "this file"; a multi-path lease may not', () => {
  const base = twoSessionSnap({ overlaps: [overlap()] })
  const single = overlapsOnLease(base, base.leases['L1'] as never)[0] as OverlapReadout
  const multiSnap = twoSessionSnap({ paths: ['src/a.ts', 'src/b.ts', 'src/c.ts'], overlaps: [overlap()] })
  const multi = overlapsOnLease(multiSnap, multiSnap.leases['L1'] as never)[0] as OverlapReadout

  test('the path card', () => {
    assert.equal(overlapStatement(single, 'path'), "Dev's session is also editing this file.")
    assert.equal(overlapStatement(multi, 'path'), "Dev's session is also editing under the lease that holds this file.")
  })

  test("the holder's drawer names the file, or the lease when the file is not recorded", () => {
    assert.equal(overlapStatement(single, 'holder'), "Dev's session is also editing src/a.ts.")
    assert.equal(
      overlapStatement(multi, 'holder'),
      "Dev's session is also editing under this session's lease on 3 files.",
    )
  })

  test("the editor's drawer states whose lease it is editing under", () => {
    assert.equal(overlapStatement(single, 'editor'), "This session is also editing src/a.ts, held by Ansh's session.")
    assert.equal(overlapStatement(multi, 'editor'), "This session is also editing under Ansh's lease on 3 files.")
  })

  test('no verdict on the ledger is stated as nothing — not as "pending", which a model-less hub could never honour', () => {
    assert.equal(overlapVerdictStatement(single, 'path'), null)
  })

  test('a co-located verdict is stated without a consequence, because it blocks nothing', () => {
    const o: OverlapReadout = { ...single, verdict: 'co_located' }
    assert.equal(overlapVerdictStatement(o, 'path'), 'adjudicated: co-located.')
    assert.equal(overlapVerdictStatement(o, 'holder'), 'adjudicated: co-located.')
    assert.equal(overlapVerdictStatement(o, 'editor'), 'adjudicated: co-located.')
  })

  test('an incompatible verdict states the consequence the hub enforces in either mode', () => {
    const o: OverlapReadout = { ...single, verdict: 'incompatible' }
    assert.equal(overlapVerdictStatement(o, 'path'), "adjudicated: incompatible — Dev's next edit here is refused.")
    assert.equal(
      overlapVerdictStatement(o, 'holder'),
      "adjudicated: incompatible — Dev's next edit to src/a.ts is refused.",
    )
    assert.equal(
      overlapVerdictStatement(o, 'editor'),
      "adjudicated: incompatible — this session's next edit to src/a.ts is refused.",
    )
    const m: OverlapReadout = { ...multi, verdict: 'incompatible' }
    assert.equal(
      overlapVerdictStatement(m, 'holder'),
      "adjudicated: incompatible — Dev's next edit under this lease is refused.",
    )
    assert.equal(
      overlapVerdictStatement(m, 'editor'),
      "adjudicated: incompatible — this session's next edit under Ansh's lease is refused.",
    )
  })
})

describe('the lease-mode chip reads /healthz and refuses to guess', () => {
  test('both modes parse', () => {
    assert.equal(readLeaseMode({ leases: 'advisory' }), 'advisory')
    assert.equal(readLeaseMode({ leases: 'strict' }), 'strict')
  })

  test('a hub that states no mode yields null — the chip is then absent, not defaulted', () => {
    assert.equal(readLeaseMode({}), null)
    assert.equal(readLeaseMode({ leases: 'sometimes' }), null)
    assert.equal(readLeaseMode(null), null)
    assert.equal(readLeaseMode('advisory'), null)
    assert.equal(readLeaseMode(undefined), null)
  })

  test('each title states its own mode and no other guarantee', () => {
    const strict = leaseModeTitle('strict')
    assert.ok(strict.includes('strict'))
    assert.ok(strict.includes('pre-emptively'))
    const advisory = leaseModeTitle('advisory')
    assert.ok(advisory.includes('advisory'))
    assert.ok(advisory.includes('evidence'))
    assert.ok(!advisory.includes('build gate'), 'the mode chip makes no build-gate claim')
  })
})

describe('the co-edit mark on path nodes', () => {
  test('a held path whose lease carries an overlap entry is marked; a clean one is not', () => {
    const s = snap({
      sessions: { sessA: session('sessA', 'Ansh'), sessB: session('sessB', 'Dev') },
      leases: {
        L1: lease({ overlaps: [overlap()] }),
        L2: lease({ id: 'L2', sessionId: 'sessB', humanId: 'dev', paths: ['src/clean.ts'] }),
      },
    })
    const g = buildGraph(s, T0)
    const marked = g.nodes.find((n) => n.id === pathNodeId('src/a.ts'))
    const clean = g.nodes.find((n) => n.id === pathNodeId('src/clean.ts'))
    assert.equal(marked?.coEdited, true)
    assert.ok(clean !== undefined && clean.coEdited !== true)
  })

  test('the mark is per lease: every path a co-edited lease holds carries it', () => {
    const s = twoSessionSnap({ paths: ['src/a.ts', 'src/b.ts'], overlaps: [overlap()] })
    const g = buildGraph(s, T0)
    for (const p of ['src/a.ts', 'src/b.ts']) {
      assert.equal(g.nodes.find((n) => n.id === pathNodeId(p))?.coEdited, true, p)
    }
  })

  test('an expired lease takes its mark off the map with it', () => {
    const s = twoSessionSnap({ overlaps: [overlap()], expiresAt: T0 - 1 })
    const g = buildGraph(s, T0)
    assert.equal(
      g.nodes.find((n) => n.id === pathNodeId('src/a.ts')),
      undefined,
    )
  })

  test('a path node first created by a contract still gets the mark from its lease', () => {
    const s = snap({
      sessions: { sessA: session('sessA', 'Ansh'), sessB: session('sessB', 'Dev') },
      leases: { L1: lease({ overlaps: [overlap()] }) },
      contracts: {
        C1: {
          id: 'C1',
          name: 'AThing',
          kind: 'type_shape',
          version: 1,
          lifecycle: 'implemented',
          definedIn: 'src/a.ts',
          consumedBy: [],
          parties: [],
        },
      },
    })
    const g = buildGraph(s, T0)
    assert.equal(g.nodes.find((n) => n.id === pathNodeId('src/a.ts'))?.coEdited, true)
  })

  test('the mark adds no clock edge: the same snapshot yields the same graph', () => {
    const s = twoSessionSnap({ overlaps: [overlap()] })
    assert.deepEqual(buildGraph(s, T0), buildGraph(s, T0))
  })
})
