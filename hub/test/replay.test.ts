// Replay (feature 5) — hub/src/http/replay.ts and its route arm in server.ts: the
// as-of-t rebuild answers the same snapshot shape the SSE stream sends, frozen at t,
// with the scrub bounds riding along; the operator token is demanded exactly like
// every other control read; and --replay off removes the route outright. The board's
// pure helpers (board/src/replaymodel.ts) are pinned here too — DOM-free by contract,
// so no browser is involved. SQLite-backed tests skip on a runtime without node:sqlite,
// same as storage.test.ts: a JSONL-fallback hub has no replay to test.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { emptyState, Store } from '../src/state.ts'
import { openStorage } from '../src/storage.ts'
import type { Storage } from '../src/storage.ts'
import { createReplay, type ReplayProvider } from '../src/http/replay.ts'
import { createServer } from '../src/http/server.ts'
import { createTask } from '../src/tasks.ts'
import type { HubState } from '../src/types.ts'
import { REFUSING_GATE } from './clone-fixture.ts'
import {
  conductorState,
  fmtReplayStamp,
  readConductor,
  readReplayBounds,
  readReplaySlice,
} from '../board/src/replaymodel.ts'

const sqliteAvailable = await (async () => {
  try {
    await import('node:sqlite')
    return true
  } catch {
    return false
  }
})()

const T1 = 1_700_000_000_000
const T2 = T1 + 60_000
/** The §6 deployment: the hub pushes with a deploy token embedded in the remote URL. */
const SECRET = 'ghp_S3CR3TdeploytokenABCDEF'
const REPO: HubState['repo'] = {
  name: 'cart',
  remote: `https://deploy-bot:${SECRET}@github.com/acme/cart.git`,
  baseBranch: 'main',
  liveBranch: 'switchboard/live',
}
const OP_TOKEN = 'op-fixture-token'
const BOARD_KEY = 'board-key-fixture'

/** A seeded event log: T-01 created at t1, done at t2, T-02 created at t2. */
async function seeded(): Promise<{ storage: Storage; store: Store; provider: ReplayProvider }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-replay-'))
  const storage = await openStorage({
    dbPath: path.join(dir, 'hub.db'),
    legacyWalPath: path.join(dir, 'wal.jsonl'),
    tenantId: 'cart',
  })
  assert.ok(storage, 'node:sqlite is available in this run')
  const store = new Store(emptyState({ ...REPO }), storage)
  createTask(store, { id: 'T-01', title: 'Cart API', area: 'backend' }, T1)
  store.mutate('task.update', { taskId: 'T-01', patch: { status: 'done' } }, T2)
  createTask(store, { id: 'T-02', title: 'Checkout', area: 'backend' }, T2)
  return { storage, store, provider: createReplay({ storage, repoConfig: { ...REPO } }) }
}

/** A hub serving the replay arm the way index.ts wires it; provider=null is --replay off. */
async function bootServer(provider: ReplayProvider | null): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = createServer({
    hooks: {
      latency: () => ({ count: 0, total: 0, p50: 0, p95: 0, max: 0 }),
    } as unknown as Parameters<typeof createServer>[0]['hooks'],
    health: () => ({
      ok: true,
      instance: 'test',
      clone: true,
      liveBranch: REPO.liveBranch,
      sessions: 0,
      rev: 0,
      fastPath: { count: 0, total: 0, p50: 0, p95: 0, max: 0 },
      buildGate: { configured: false, commands: 0 },
      model: { provider: 'none', keyOk: null },
      reap: { landed: 0, held: 0, nothing: 0, unfinished: 0 },
      leases: 'strict',
      conductor: 'off' as const,
      replay: provider !== null,
      webhook: { configured: false, delivered: 0, failed: 0 },
    }),
    // No hook endpoint is under test here; the gate refuses everything (docs/AUTH.md).
    cloneGate: REFUSING_GATE,
    // One operator registered. The constant-time comparison is capability/operators
    // territory; what this pins is the ROUTE demanding a verified operator at all.
    control: { boardKey: BOARD_KEY, verifyOperator: (t) => (t === OP_TOKEN ? 'ansh' : null) },
    // The exact mapping index.ts wires: a null slice (no history) answers 404.
    ...(provider
      ? {
          replay: async (at: number | null) => {
            const slice = await provider.slice(at)
            return slice === null
              ? { status: 404, payload: { ok: false, error: 'No history is recorded yet.' } }
              : { status: 200, payload: slice }
          },
        }
      : {}),
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

// ---- the rebuild itself ----

test('slice(at) rebuilds the room as of at — t1 lacks what happened at t2 — with bounds riding along', {
  skip: !sqliteAvailable,
}, async () => {
  const { storage, store, provider } = await seeded()
  const revBefore = store.state.rev
  try {
    const bounds = await provider.slice(null)
    assert.ok(bounds)
    assert.equal(bounds.at, null)
    assert.equal(bounds.minAt, T1)
    assert.equal(bounds.maxAt, T2)
    assert.ok(!('snapshot' in bounds), 'a bounds probe carries no snapshot')

    const at1 = await provider.slice(T1)
    assert.ok(at1)
    assert.ok(at1.snapshot)
    assert.equal(at1.at, T1)
    assert.equal(at1.minAt, T1)
    assert.equal(at1.maxAt, T2)
    assert.equal(at1.snapshot.tasks['T-01']?.status, 'open', 'at t1 the task is not yet done')
    assert.equal(at1.snapshot.tasks['T-02'], undefined, 'a task created at t2 does not exist at t1')

    // The last rebuilt slice is answered from cache: same instant, same object.
    assert.equal(await provider.slice(T1), at1)

    const at2 = await provider.slice(T2)
    assert.ok(at2)
    assert.ok(at2.snapshot)
    assert.equal(at2.snapshot.tasks['T-01']?.status, 'done')
    assert.equal(at2.snapshot.tasks['T-02']?.status, 'open')

    // The rebuild never touches the live store: same rev, present-day state intact.
    assert.equal(store.state.rev, revBefore)
    assert.equal(store.state.tasks['T-01']?.status, 'done')
  } finally {
    storage.close()
  }
})

test('a slice is sanitized exactly like the live stream: no remote, no tokens, no caches', {
  skip: !sqliteAvailable,
}, async () => {
  const { storage, provider } = await seeded()
  try {
    const slice = await provider.slice(T2)
    assert.ok(slice)
    assert.ok(slice.snapshot)
    const serialized = JSON.stringify(slice)
    assert.ok(!serialized.includes(SECRET), 'the deploy token is in the replay payload')
    assert.ok(!serialized.includes('github.com'), 'the remote host is in the replay payload')
    assert.deepEqual(Object.keys(slice.snapshot.repo).sort(), ['baseBranch', 'liveBranch', 'name'])
    assert.ok(!('machineTokens' in slice.snapshot), 'machineTokens are in the replay payload')
    assert.ok(!('caches' in slice.snapshot), 'model caches are in the replay payload')
  } finally {
    storage.close()
  }
})

test('an empty event log has no history: slice answers null for bounds and instants alike', {
  skip: !sqliteAvailable,
}, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-replay-empty-'))
  const storage = await openStorage({
    dbPath: path.join(dir, 'hub.db'),
    legacyWalPath: path.join(dir, 'wal.jsonl'),
    tenantId: 'cart',
  })
  assert.ok(storage, 'node:sqlite is available in this run')
  try {
    const provider = createReplay({ storage, repoConfig: { ...REPO } })
    assert.equal(await provider.slice(null), null)
    assert.equal(await provider.slice(T1), null)
  } finally {
    storage.close()
  }
})

// ---- the route arm: control tier, exactly like the other control reads ----

test('GET /v1/board/replay demands the operator token; the view key is not enough', {
  skip: !sqliteAvailable,
}, async () => {
  const { storage, provider } = await seeded()
  const hub = await bootServer(provider)
  try {
    assert.equal((await fetch(`${hub.baseUrl}/v1/board/replay`)).status, 401)
    assert.equal((await fetch(`${hub.baseUrl}/v1/board/replay?at=${T1}`)).status, 401)
    assert.equal((await fetch(`${hub.baseUrl}/v1/board/replay?at=${T1}&op=wrong-token`)).status, 401)
    // History carries prompt text via the event log: the board key must never open it.
    assert.equal((await fetch(`${hub.baseUrl}/v1/board/replay?at=${T1}&k=${BOARD_KEY}`)).status, 401)

    // Garbage `at` is a 400, not a rebuild.
    assert.equal((await fetch(`${hub.baseUrl}/v1/board/replay?at=abc&op=${OP_TOKEN}`)).status, 400)

    // Bounds probe (no `at`), parsed by the same helper the board uses.
    const boundsRes = await fetch(`${hub.baseUrl}/v1/board/replay?op=${OP_TOKEN}`)
    assert.equal(boundsRes.status, 200)
    assert.deepEqual(readReplayBounds(await boundsRes.json()), { minAt: T1, maxAt: T2 })

    // A full slice over the wire: shape and as-of-t correctness end to end.
    const res = await fetch(`${hub.baseUrl}/v1/board/replay?at=${T1}&op=${OP_TOKEN}`)
    assert.equal(res.status, 200)
    const slice = readReplaySlice(await res.json())
    assert.ok(slice, 'the board-side parser accepts the hub answer')
    assert.equal(slice.at, T1)
    const tasks = (slice.snapshot as unknown as { tasks: Record<string, { status?: string }> }).tasks
    assert.equal(tasks['T-01']?.status, 'open')
    assert.equal(tasks['T-02'], undefined)
  } finally {
    await hub.close()
    storage.close()
  }
})

test('--replay off removes the route: 404 even for a valid operator, and /healthz says so', async () => {
  const hub = await bootServer(null)
  try {
    assert.equal((await fetch(`${hub.baseUrl}/v1/board/replay?op=${OP_TOKEN}`)).status, 404)
    assert.equal((await fetch(`${hub.baseUrl}/v1/board/replay?at=${T1}&op=${OP_TOKEN}`)).status, 404)
    const health = (await (await fetch(`${hub.baseUrl}/healthz`)).json()) as { replay?: unknown }
    assert.equal(health.replay, false)
  } finally {
    await hub.close()
  }
})

// ---- the board's DOM-free helpers ----

test('readConductor is defensive: absent and misshapen fields hide the chip', () => {
  assert.equal(readConductor(null), null)
  assert.equal(readConductor({}), null)
  assert.equal(readConductor({ conductor: 'running' }), null)
  assert.equal(readConductor({ conductor: null }), null)
  assert.equal(readConductor({ conductor: { configured: true } }), null)
  assert.equal(readConductor({ conductor: { configured: 'yes', enabled: true } }), null)
  assert.deepEqual(readConductor({ conductor: { configured: true, enabled: false } }), {
    configured: true,
    enabled: false,
  })
  assert.equal(conductorState({ configured: false, enabled: true }), 'off')
  assert.equal(conductorState({ configured: true, enabled: true }), 'running')
  assert.equal(conductorState({ configured: true, enabled: false }), 'paused')
})

test('the replay body parsers refuse what the band must not render', () => {
  assert.equal(readReplayBounds(null), null)
  assert.equal(readReplayBounds({ minAt: 1 }), null)
  assert.equal(readReplayBounds({ minAt: '1', maxAt: 2 }), null)
  assert.deepEqual(readReplayBounds({ at: null, minAt: 1, maxAt: 2 }), { minAt: 1, maxAt: 2 })

  assert.equal(readReplaySlice(null), null)
  assert.equal(readReplaySlice({ at: 1, minAt: 1, maxAt: 2 }), null)
  assert.equal(readReplaySlice({ at: 1, minAt: 1, maxAt: 2, snapshot: 'x' }), null)
  const slice = readReplaySlice({ at: 5, minAt: 1, maxAt: 9, snapshot: { rev: 3 } })
  assert.ok(slice)
  assert.equal(slice.at, 5)
  assert.equal(slice.minAt, 1)
  assert.equal(slice.maxAt, 9)
})

test('fmtReplayStamp prints a full local date and time, to the second', () => {
  assert.match(fmtReplayStamp(T1), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
})
