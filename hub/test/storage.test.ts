// SQLite event log + snapshots (src/storage.ts, SAAS_UPGRADE §1): append/replay
// fidelity against the Store, the one-time wal.jsonl import, snapshot + tail cold
// starts, and the restore normalizations that keep snapshot boots equivalent to
// replay boots. Skipped wholesale on a runtime without node:sqlite — the JSONL
// fallback those runtimes use is pinned by core.test.ts already.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { emptyState, EMPTY_FAST_PATH_LATENCY, Store } from '../src/state.ts'
import { openStorage, restoreSnapshotState } from '../src/storage.ts'
import type { Storage } from '../src/storage.ts'
import { Wal, replayWal } from '../src/wal.ts'
import { registerSession } from '../src/sessions.ts'
import { createTask } from '../src/tasks.ts'
import type { Session } from '../src/types.ts'

const REPO = { name: 'demo', remote: 'file:///tmp/demo', baseBranch: 'main', liveBranch: 'switchboard/live' }
const T0 = 1_000_000_000_000

const sqliteAvailable = await (async () => {
  try {
    await import('node:sqlite')
    return true
  } catch {
    return false
  }
})()

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sb-storage-'))
}

async function open(dir: string): Promise<Storage> {
  const storage = await openStorage({
    dbPath: path.join(dir, 'hub.db'),
    legacyWalPath: path.join(dir, 'wal.jsonl'),
    tenantId: 'demo',
  })
  assert.ok(storage, 'node:sqlite is available in this run')
  return storage
}

function addSession(store: Store, id: string, humanName: string, at = T0): Session {
  return registerSession(
    store,
    {
      sessionId: id,
      cloneId: `clone-${id}`,
      machine: `${humanName}-mbp`,
      humanName,
      cwd: '/repo',
      workBranch: `switchboard/${id.slice(0, 8)}`,
      baseSha: 'base0',
      agentKind: 'claude-code',
      at,
    },
    at,
  ).session
}

/** A short, realistic mutation history: sessions, a task, a lease-ish patch, heat. */
function populate(store: Store): void {
  addSession(store, 'sess-a', 'Maya')
  addSession(store, 'sess-b', 'Ansh', T0 + 10)
  createTask(store, { id: 'T-01', title: 'Cart API', area: 'backend', suggestedPaths: ['api/cart.ts'] }, T0 + 20)
  store.mutate('session.task', { sessionId: 'sess-a', taskId: 'T-01' }, T0 + 30)
  store.mutate('path.heat', { path: 'api/cart.ts', at: T0 + 40 }, T0 + 40)
  store.mutate(
    'notice.queue',
    {
      notice: {
        id: 'n-1',
        at: T0 + 50,
        toSessionId: 'sess-b',
        kind: 'info',
        severity: 'info',
        message: 'T-01 is in Maya’s hands',
        delivered: false,
      },
    },
    T0 + 50,
  )
}

test('sqlite roundtrip: append via Store, reopen, replay to an identical state', {
  skip: !sqliteAvailable,
}, async () => {
  const dir = tempDir()
  const storage = await open(dir)
  assert.equal(storage.imported, 0)
  assert.equal(storage.snapshot, null)

  const store = new Store(emptyState({ ...REPO }), storage)
  populate(store)
  // Volatile noise between durable entries: replay must not see it (state.ts).
  store.mutate('session.touch', { sessionId: 'sess-a', at: T0 + 60 }, T0 + 60)
  const liveState = structuredClone(store.state)
  storage.close()

  const reopened = await open(dir)
  const replayed = new Store(emptyState({ ...REPO }), null)
  const count = reopened.replay((e) => replayed.applyReplay(e), 0)
  assert.ok(count > 0)
  // rev matches the last DURABLE entry: the trailing volatile touch bumped the live
  // rev without a row, exactly like the JSONL replay semantics core.test.ts pins.
  assert.equal(replayed.state.rev, liveState.rev - 1)
  assert.deepEqual(Object.keys(replayed.state.sessions).sort(), ['sess-a', 'sess-b'])
  assert.equal(replayed.state.tasks['T-01']?.title, 'Cart API')
  assert.equal(replayed.state.sessions['sess-a']?.currentTaskId, 'T-01')
  assert.equal(replayed.state.pathHeat['api/cart.ts'], T0 + 40)
  assert.equal(replayed.state.notices[0]?.message, 'T-01 is in Maya’s hands')
  // The volatile touch is absent from the rebuild: lastSeen is registration time.
  assert.equal(replayed.state.sessions['sess-a']?.lastSeen, T0)
  reopened.close()
})

test('a wal.jsonl imports once, byte-faithfully, and is renamed out of the way', {
  skip: !sqliteAvailable,
}, async () => {
  const dir = tempDir()
  // A pre-SQLite data dir: history written by the JSONL Wal.
  const walPath = path.join(dir, 'wal.jsonl')
  const wal = new Wal(walPath)
  const jsonlStore = new Store(emptyState({ ...REPO }), wal)
  populate(jsonlStore)
  wal.close()
  const viaJsonl = new Store(emptyState({ ...REPO }), null)
  await replayWal(walPath, (e) => viaJsonl.applyReplay(e))

  const storage = await open(dir)
  assert.ok(storage.imported > 0)
  assert.equal(storage.legacyIgnored, false)
  assert.ok(!fs.existsSync(walPath), 'the imported file is renamed, not left to import again')
  assert.ok(fs.existsSync(`${walPath}.imported`), 'the original bytes are kept — operator data is never deleted')

  const viaSqlite = new Store(emptyState({ ...REPO }), null)
  storage.replay((e) => viaSqlite.applyReplay(e), 0)
  assert.deepEqual(viaSqlite.state, viaJsonl.state, 'import + replay equals the JSONL replay exactly')
  storage.close()

  // A wal.jsonl that appears NEXT TO existing rows is stale by definition and ignored.
  fs.writeFileSync(
    walPath,
    JSON.stringify({ rev: 1, at: T0, kind: 'task.create', payload: { task: { id: 'T-99' } } }) + '\n',
  )
  const again = await open(dir)
  assert.equal(again.imported, 0)
  assert.equal(again.legacyIgnored, true)
  const state = new Store(emptyState({ ...REPO }), null)
  again.replay((e) => state.applyReplay(e), 0)
  assert.equal(state.state.tasks['T-99'], undefined, 'the stale file contributed nothing')
  again.close()
})

test('cold start = newest snapshot + tail, and equals the full replay', { skip: !sqliteAvailable }, async () => {
  const dir = tempDir()
  const storage = await open(dir)
  const store = new Store(emptyState({ ...REPO }), storage)
  populate(store)
  storage.writeSnapshot(store.state.rev, T0 + 100, store.state)
  const snapshotRev = store.state.rev

  // Post-snapshot history: the tail a cold start replays.
  createTask(store, { id: 'T-02', title: 'Checkout flow', area: 'frontend', suggestedPaths: ['ui/pay.tsx'] }, T0 + 200)
  store.mutate('notice.delivered', { ids: ['n-1'] }, T0 + 210)
  storage.close()

  const reopened = await open(dir)
  assert.ok(reopened.snapshot)
  assert.equal(reopened.snapshot.rev, snapshotRev)

  const restored = restoreSnapshotState(reopened.snapshot.state, { ...REPO })
  assert.ok(restored)
  const viaSnapshot = new Store(restored, null)
  const tail = reopened.replay((e) => viaSnapshot.applyReplay(e), snapshotRev)
  // task.create + the activity entry createTask also writes + notice.delivered.
  assert.equal(tail, 3, 'only the post-snapshot events replay')

  const viaFull = new Store(emptyState({ ...REPO }), null)
  reopened.replay((e) => viaFull.applyReplay(e), 0)
  assert.deepEqual(viaSnapshot.state, viaFull.state, 'snapshot + tail and full replay agree')
  assert.equal(viaSnapshot.state.tasks['T-02']?.title, 'Checkout flow')
  assert.equal(viaSnapshot.state.notices[0]?.delivered, true)
  reopened.close()
})

test('only the newest snapshot survives, and a newer one wins the reopen', { skip: !sqliteAvailable }, async () => {
  const dir = tempDir()
  const storage = await open(dir)
  const store = new Store(emptyState({ ...REPO }), storage)
  populate(store)
  storage.writeSnapshot(3, T0 + 1, store.state)
  storage.writeSnapshot(store.state.rev, T0 + 2, store.state)
  storage.close()
  const reopened = await open(dir)
  assert.equal(reopened.snapshot?.rev, store.state.rev)
  reopened.close()
})

test('restore normalizes what a replay boot would also refuse to carry', { skip: !sqliteAvailable }, async () => {
  const dir = tempDir()
  const storage = await open(dir)
  const store = new Store(emptyState({ ...REPO }), storage)
  populate(store)
  // Volatile state a snapshot inevitably captures: the latency window and a
  // one-shot pull advisory. Both must not survive a restart.
  store.mutate('hubHealth.fastPath', { stats: { count: 9, total: 90, p50: 8, p95: 20, max: 31 } }, T0 + 300)
  store.mutate('session.divergence', { sessionId: 'sess-a', pullRequested: true, behindLive: 2 }, T0 + 301)
  storage.writeSnapshot(store.state.rev, T0 + 302, store.state)
  storage.close()

  const reopened = await open(dir)
  assert.ok(reopened.snapshot)
  // The repo argument is CONFIG, not history: a hub restarted onto a moved remote
  // must state the new remote, exactly as a replay boot would.
  const movedRepo = { ...REPO, remote: 'file:///tmp/demo-moved' }
  const restored = restoreSnapshotState(reopened.snapshot.state, movedRepo)
  assert.ok(restored)
  assert.equal(restored.repo.remote, 'file:///tmp/demo-moved')
  assert.deepEqual(restored.hubHealth.fastPath, EMPTY_FAST_PATH_LATENCY)
  assert.equal(restored.sessions['sess-a']?.sync.pullRequested, undefined, 'nobody re-issued that advisory')
  assert.equal(
    restored.sessions['sess-a']?.sync.behindLive,
    2,
    'divergence FACTS survive — a restart does not change git',
  )
  reopened.close()
})

test('restoreSnapshotState refuses what is not a state', { skip: !sqliteAvailable }, () => {
  assert.equal(restoreSnapshotState(null, { ...REPO }), null)
  assert.equal(restoreSnapshotState('{}', { ...REPO }), null)
  assert.equal(restoreSnapshotState({}, { ...REPO }), null)
  assert.equal(restoreSnapshotState({ rev: 4 }, { ...REPO }), null)
})
