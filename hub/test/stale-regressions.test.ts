// The adversarial verifier's two executed repros, assertions inverted to pin the fixes:
// (1) coalesced stale notices union with what §17 newest-wins would overwrite, so a
// second sync event cannot silently destroy an undelivered warning; (2) movedContracts
// reads parsedMoved alongside shapeMoved, so a plain merge that RESTORES the stated
// shape — a hand revert landing as an ordinary merge — still invalidates the sessions
// that built on the intermediate shape.
// Adversarial repro: two DIFFERENT sync events' stale notices collapsing via §17
// newest-wins now that contractName carries only the FIRST hit.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Store, emptyState } from '../src/state.ts'
import type { Session, SyncEvent } from '../src/types.ts'
import { pendingFor } from '../src/notices.ts'
import { refreshContracts } from '../src/contracts/registry.ts'
import { runStaleCheck } from '../src/slowpath/stale.ts'
import type { SlowPathDeps } from '../src/slowpath/queue.ts'

const NOW = 1_800_000_000_000
let idCounter = 0
const newId = () => `id-${(idCounter += 1)}`

function newStore(): Store {
  return new Store(
    emptyState({
      name: 'demo',
      remote: 'git@example.com:demo.git',
      baseBranch: 'main',
      liveBranch: 'switchboard/live',
    }),
    null,
  )
}
function makeDeps(store: Store): SlowPathDeps {
  let clock = NOW
  return {
    store,
    newId,
    now: () => (clock += 7),
    ask: async () => null,
    askJson: async () => null,
    repoDir: '/tmp/unused',
  }
}
function addSession(store: Store, id: string, humanName: string, prompt: string): Session {
  const session: Session = {
    id,
    humanId: humanName.toLowerCase(),
    humanName,
    machine: `machine-${id}`,
    cloneId: `clone-${id}`,
    agentKind: 'claude-code',
    status: 'active',
    lastSeen: NOW,
    lastPrompt: prompt,
    currentTaskId: null,
    color: '#7dd3fc',
    sync: { workBranch: `switchboard/${id}`, baseSha: 'sha0', behindLive: 0, lastPullAt: NOW, lastPullOk: true },
    health: { state: 'working' },
  }
  store.mutate('session.register', { session }, NOW)
  return session
}
function addSyncEvent(store: Store, id: string, args: Partial<Omit<SyncEvent, 'id'>>): SyncEvent {
  const event: SyncEvent = {
    id,
    rev: 1,
    sessionId: 's0',
    taskId: 'T-00',
    files: [],
    contractsTouched: [],
    buildResult: 'green',
    kind: 'merge',
    at: NOW,
    ...args,
  }
  store.mutate('sync.record', { event }, NOW)
  return event
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-repro-'))
const tree = ['src/a.ts', 'src/b.ts']
function write(rel: string, body: string): void {
  const abs = path.join(dir, rel)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, body)
}

test('a second sync event cannot destroy an undelivered stale warning (union regression)', async () => {
  write('src/a.ts', 'export type Item = { id: string; name: string }')
  write('src/b.ts', 'export type Order = { id: string; lines: string[] }')
  const store = newStore()
  refreshContracts(store, dir, tree, NOW) // baseline
  addSession(store, 's0', 'Sam', '')
  addSession(store, 's1', 'Maya', 'wiring the Item editor and the Order summary')

  // Merge 1 (by s0): both Item and Order change shape.
  write('src/a.ts', 'export type Item = { id: string; name: string; sku: string }')
  write('src/b.ts', 'export type Order = { id: string; lines: string[]; total: number }')
  refreshContracts(store, dir, tree, NOW + 60_000)
  addSyncEvent(store, 'E1', { sessionId: 's0', files: ['src/a.ts', 'src/b.ts'] })
  await runStaleCheck(makeDeps(store), { syncEventId: 'E1' })

  const after1 = pendingFor(store.state, 's1').filter((n) => n.kind === 'stale_context')
  assert.equal(after1.length, 1)
  assert.ok(after1[0]!.message.includes('Item'))
  assert.ok(after1[0]!.message.includes('Order'), 'notice 1 names Order')
  console.log('after E1 contractName=%s\n  msg: %s', after1[0]!.contractName, after1[0]!.message)

  // Maya has NOT drained (mid-task; info/warn still queued). Merge 2 (same s0):
  // Item moves again; src/b.ts untouched this time.
  write('src/a.ts', 'export type Item = { id: string; name: string; sku: string; price: number }')
  refreshContracts(store, dir, tree, NOW + 120_000)
  addSyncEvent(store, 'E2', { sessionId: 's0', files: ['src/a.ts'] })
  await runStaleCheck(makeDeps(store), { syncEventId: 'E2' })

  const after2 = pendingFor(store.state, 's1').filter((n) => n.kind === 'stale_context')
  console.log('after E2: %d stale notice(s) pending for Maya', after2.length)
  for (const n of after2) console.log('  contractName=%s\n  msg: %s', n.contractName, n.message)
  const mentionsOrder = after2.some((n) => n.message.includes('Order'))
  console.log('Order invalidation still pending anywhere:', mentionsOrder)
  assert.equal(mentionsOrder, true, 'the union carries Order into the replacement; newest-wins no longer destroys it')
})

test('a plain merge restoring the stated shape still notifies (parsedMoved regression)', async () => {
  write('src/a.ts', 'export type Item = { id: string; name: string }')
  write('src/b.ts', 'export type Order = { id: string; lines: string[] }')
  const store = newStore()
  refreshContracts(store, dir, tree, NOW) // baseline: shapes == stated
  addSession(store, 's0', 'Sam', '')
  addSession(store, 's1', 'Maya', 'wiring the Item editor form')

  // s0 lands a reshape; Maya is told and starts building on the NEW shape.
  write('src/a.ts', 'export type Item = { id: string; name: string; sku: string }')
  refreshContracts(store, dir, tree, NOW + 60_000)
  addSyncEvent(store, 'E1', { sessionId: 's0', files: ['src/a.ts'] })
  await runStaleCheck(makeDeps(store), { syncEventId: 'E1' })
  // Maya drains the warning.
  store.mutate('notice.delivered', { ids: store.state.notices.map((n) => n.id) }, NOW + 61_000)

  // A THIRD session dislikes the field and lands a plain merge (kind 'merge', not a
  // hub revert) putting Item back to the original shape — which equals `stated`.
  write('src/a.ts', 'export type Item = { id: string; name: string }')
  refreshContracts(store, dir, tree, NOW + 120_000)
  addSyncEvent(store, 'E2', { sessionId: 's0', files: ['src/a.ts'], kind: 'merge' })
  const r = await runStaleCheck(makeDeps(store), { syncEventId: 'E2' })

  const stale = pendingFor(store.state, 's1').filter((n) => n.kind === 'stale_context')
  console.log('manual-revert merge: %d stale notice(s), flagged=%j', stale.length, r.flaggedSessions)
  assert.equal(stale.length, 1, 'parsedMoved catches the restore; the session that built on the middle shape is told')
})
