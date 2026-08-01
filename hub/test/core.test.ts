// Core hub semantics: state/WAL, leases, fast path, notices, routing, tasks,
// sessions, and the §16 tone lint over every agent-facing string module.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { emptyState, Store } from '../src/state.ts'
import { loadConfig, loadEnvFile } from '../src/config.ts'
import {
  DEFAULT_GIT_MERGE_TIMEOUT_MS,
  DEFAULT_GIT_NETWORK_TIMEOUT_MS,
  DEFAULT_GIT_TIMEOUT_MS,
  HubRepo,
} from '../src/sync/git.ts'
import { Wal, replayWal } from '../src/wal.ts'
import {
  ensureLease,
  expireLeases,
  findBlockingLease,
  freeSiblings,
  LEASE_RETENTION_MS,
  LEASE_TTL_MS,
  pruneLeases,
  releaseLease,
} from '../src/leases.ts'
import { decidePreToolUse, tasksCoupled } from '../src/fastpath.ts'
import { drainForSession, pendingFor, PUSH_BUDGET, queueNotice } from '../src/notices.ts'
import { dependentSessionIds, toRoom } from '../src/routing.ts'
import { claimTask, createTask } from '../src/tasks.ts'
import {
  GONE_AFTER_MS,
  livenessSweep,
  pruneSessions,
  registerSession,
  requestResync,
  SESSION_RETENTION_MS,
  STALE_AFTER_MS,
  touchSession,
} from '../src/sessions.ts'
import type { Contract, Notice, Session } from '../src/types.ts'

const REPO = { name: 'demo', remote: 'file:///tmp/demo', baseBranch: 'main', liveBranch: 'switchboard/live' }
const T0 = 1_000_000_000_000

let idCounter = 0
const newId = () => `id-${++idCounter}`

function freshStore(): Store {
  return new Store(emptyState({ ...REPO }), null)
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
    // Registration returns how the POST identified itself too; these fixtures
    // exercise no MCP surface, so they take the session and drop the rest.
  ).session
}

// ---- state + WAL ----

test('mutations bump rev and replay rebuilds identical state', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-wal-'))
  const walPath = path.join(dir, 'wal.jsonl')
  const wal = new Wal(walPath)
  const store = new Store(emptyState({ ...REPO }), wal)

  addSession(store, 'sess-a', 'Maya')
  createTask(store, { id: 'T-01', title: 'Cart API', area: 'backend', suggestedPaths: ['api/cart.ts'] }, T0)
  assert.ok(store.state.rev > 0)
  wal.close()

  const replayed = new Store(emptyState({ ...REPO }), null)
  await replayWal(walPath, (e) => replayed.applyReplay(e))
  assert.equal(replayed.state.rev, store.state.rev)
  assert.deepEqual(Object.keys(replayed.state.sessions), ['sess-a'])
  assert.equal(replayed.state.tasks['T-01']?.title, 'Cart API')
})

test('volatile kinds mutate state but stay out of the WAL', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-wal2-'))
  const walPath = path.join(dir, 'wal.jsonl')
  const wal = new Wal(walPath)
  const store = new Store(emptyState({ ...REPO }), wal)
  addSession(store, 'sess-a', 'Maya')
  const before = fs.readFileSync(walPath, 'utf8').split('\n').filter(Boolean).length
  store.mutate('session.touch', { sessionId: 'sess-a', at: T0 + 5 }, T0 + 5)
  const after = fs.readFileSync(walPath, 'utf8').split('\n').filter(Boolean).length
  assert.equal(after, before)
  assert.equal(store.state.sessions['sess-a']?.lastSeen, T0 + 5)
  wal.close()
})

// ---- leases ----

test('ensureLease creates then refreshes with TTL reset and path accretion', () => {
  const store = freshStore()
  const session = addSession(store, 'sess-a', 'Maya')
  ensureLease(store, session, ['a.ts'], 'work', T0, newId())
  const lease = Object.values(store.state.leases)[0]!
  assert.equal(lease.expiresAt, T0 + LEASE_TTL_MS)

  ensureLease(store, session, ['b.ts'], 'work', T0 + 1000, newId())
  assert.equal(Object.keys(store.state.leases).length, 1)
  assert.deepEqual(lease.paths, ['a.ts', 'b.ts'])
  assert.equal(lease.expiresAt, T0 + 1000 + LEASE_TTL_MS)
  assert.equal(lease.editCount, 2)
})

test('expireLeases frees paths and returns the claimed task to the pool', () => {
  const store = freshStore()
  const session = addSession(store, 'sess-a', 'Maya')
  createTask(store, { id: 'T-01', title: 'Cart', area: 'backend', suggestedPaths: ['a.ts'] }, T0)
  claimTask(store, session.id, 'T-01', T0, newId)
  const expired = expireLeases(store, T0 + LEASE_TTL_MS + 1, newId)
  assert.equal(expired.length, 1)
  assert.equal(store.state.tasks['T-01']?.status, 'open')
  assert.equal(findBlockingLease(store.state, 'a.ts', 'other', T0 + LEASE_TTL_MS + 2), null)
  // The still-live holder's task pointer clears with the lease (a fresh fast-path
  // grant must not inherit the returned task's id), and the holder hears the expiry.
  assert.equal(store.state.sessions['sess-a']?.currentTaskId, null)
  const expiry = pendingFor(store.state, 'sess-a').find(
    (n) => n.kind === 'info' && /expired at/.test(n.message),
  )
  assert.ok(expiry, 'the live holder receives the lease-expiry notice')
  assert.equal(expiry?.severity, 'warn')
  assert.match(expiry!.message, /T-01 returned to the open pool/)
})

test('expireLeases queues no holder notice for a gone session', () => {
  const store = freshStore()
  const session = addSession(store, 'sess-a', 'Maya')
  ensureLease(store, session, ['a.ts'], 'work', T0, newId())
  store.mutate('session.status', { sessionId: 'sess-a', status: 'gone' }, T0 + 1)
  expireLeases(store, T0 + LEASE_TTL_MS + 1, newId)
  assert.equal(pendingFor(store.state, 'sess-a').length, 0)
})

test('releaseLease drains deferred edits', () => {
  const store = freshStore()
  const session = addSession(store, 'sess-a', 'Maya')
  const leaseId = ensureLease(store, session, ['a.ts'], 'work', T0, newId())
  store.mutate('lease.defer', { leaseId, edit: { sessionId: 'sess-b', path: 'a.ts', toolName: 'Edit', at: T0 } }, T0)
  const { deferredEdits } = releaseLease(store, leaseId, T0 + 1)
  assert.equal(deferredEdits.length, 1)
  assert.equal(store.state.leases[leaseId]?.status, 'released')
})

test('freeSiblings lists same-directory unleased files only', () => {
  const store = freshStore()
  const session = addSession(store, 'sess-a', 'Maya')
  ensureLease(store, session, ['src/a.ts'], 'work', T0, newId())
  const tree = ['src/a.ts', 'src/b.ts', 'src/c.ts', 'other/d.ts']
  assert.deepEqual(freeSiblings(store.state, tree, 'src/a.ts', T0), ['src/b.ts', 'src/c.ts'])
})

// ---- fast path ----

test('fast path: silent grant creates a lease; same-session edits refresh it', () => {
  const store = freshStore()
  addSession(store, 'sess-a', 'Maya')
  const r1 = decidePreToolUse(store, [], { sessionId: 'sess-a', toolName: 'Edit', paths: ['a.ts'], now: T0, newId })
  assert.equal(r1.decision, 'allow')
  const r2 = decidePreToolUse(store, [], { sessionId: 'sess-a', toolName: 'Edit', paths: ['a.ts'], now: T0 + 1, newId })
  assert.equal(r2.decision, 'allow')
  assert.equal(Object.keys(store.state.leases).length, 1)
})

test('fast path: independent overlap denies with the §16 facts', () => {
  const store = freshStore()
  addSession(store, 'sess-a', 'Maya')
  addSession(store, 'sess-b', 'Dev')
  createTask(store, { id: 'T-09', title: 'Free work', area: 'frontend' }, T0)
  decidePreToolUse(store, [], { sessionId: 'sess-a', toolName: 'Edit', paths: ['src/cart.ts'], now: T0, newId })
  const r = decidePreToolUse(store, ['src/cart.ts', 'src/other.ts'], {
    sessionId: 'sess-b',
    toolName: 'Edit',
    paths: ['src/cart.ts'],
    now: T0 + 5,
    newId,
  })
  assert.equal(r.decision, 'deny')
  assert.match(r.reason!, /leased by Maya's session on Maya-mbp until/)
  assert.match(r.reason!, /src\/other\.ts/)
  assert.match(r.reason!, /T-09/)
  assert.doesNotMatch(r.reason!, /\byou\b/i)
  assert.equal(store.state.sessions['sess-b']?.health.state, 'replanning')
})

/** The task ids a denial names, in the order it names them. */
function namedTasks(reason: string): string[] {
  return [...reason.matchAll(/T-\d+/g)].map((m) => m[0])
}

test('fast path: a denial names no task whose every suggested path is leased', () => {
  const store = freshStore()
  addSession(store, 'sess-a', 'Maya')
  addSession(store, 'sess-b', 'Dev')
  // The only open task points at exactly the file the denial is about.
  createTask(store, { id: 'T-07', title: 'Rework the cart API', area: 'backend', suggestedPaths: ['src/cart.ts'] }, T0)
  decidePreToolUse(store, [], { sessionId: 'sess-a', toolName: 'Edit', paths: ['src/cart.ts'], now: T0, newId })
  const r = decidePreToolUse(store, [], {
    sessionId: 'sess-b',
    toolName: 'Edit',
    paths: ['src/cart.ts'],
    now: T0 + 5,
    newId,
  })
  assert.equal(r.decision, 'deny')
  assert.deepEqual(namedTasks(r.reason!), [])
  assert.doesNotMatch(r.reason!, /Open and unassigned/)
})

test('fast path: a denial names free tasks, the area of the denied session first, still capped at three', () => {
  const store = freshStore()
  addSession(store, 'sess-a', 'Maya')
  const b = addSession(store, 'sess-b', 'Dev')
  createTask(store, { id: 'T-10', title: 'Checkout', area: 'backend', suggestedPaths: ['src/checkout.ts'] }, T0)
  createTask(store, { id: 'T-11', title: 'Widget', area: 'frontend', suggestedPaths: ['ui/widget.tsx'] }, T0)
  createTask(store, { id: 'T-12', title: 'Totals', area: 'backend', suggestedPaths: ['src/totals.ts'] }, T0)
  createTask(store, { id: 'T-13', title: 'Fixtures', area: 'tests', suggestedPaths: ['test/cart.test.ts'] }, T0)
  // Dev is working a frontend task, so frontend is its area.
  createTask(store, { id: 'T-20', title: 'Cart UI', area: 'frontend', suggestedPaths: ['src/cart.ts'] }, T0)
  store.mutate('task.update', { taskId: 'T-20', patch: { status: 'in_progress', claimedBy: b.id } }, T0)
  store.mutate('session.task', { sessionId: b.id, taskId: 'T-20' }, T0)

  decidePreToolUse(store, [], { sessionId: 'sess-a', toolName: 'Edit', paths: ['src/cart.ts'], now: T0, newId })
  const r = decidePreToolUse(store, [], {
    sessionId: 'sess-b',
    toolName: 'Edit',
    paths: ['src/cart.ts'],
    now: T0 + 5,
    newId,
  })
  assert.equal(r.decision, 'deny')
  assert.deepEqual(namedTasks(r.reason!), ['T-11', 'T-10', 'T-12'])
})

test('fast path: a partly leased task is named after the fully free ones — the rest of its paths are workable now', () => {
  const store = freshStore()
  addSession(store, 'sess-a', 'Maya')
  addSession(store, 'sess-b', 'Dev')
  createTask(
    store,
    { id: 'T-30', title: 'Cart and totals', area: 'backend', suggestedPaths: ['src/cart.ts', 'src/totals.ts'] },
    T0,
  )
  createTask(store, { id: 'T-31', title: 'Checkout', area: 'backend', suggestedPaths: ['src/checkout.ts'] }, T0)
  decidePreToolUse(store, [], { sessionId: 'sess-a', toolName: 'Edit', paths: ['src/cart.ts'], now: T0, newId })
  const r = decidePreToolUse(store, [], {
    sessionId: 'sess-b',
    toolName: 'Edit',
    paths: ['src/cart.ts'],
    now: T0 + 5,
    newId,
  })
  assert.equal(r.decision, 'deny')
  assert.deepEqual(namedTasks(r.reason!), ['T-31', 'T-30'])
})

test('fast path: a deny queues a dashboard overlap_denied notice (§24 flash), deduped per session', () => {
  const store = freshStore()
  addSession(store, 'sess-a', 'Maya')
  addSession(store, 'sess-b', 'Dev')
  decidePreToolUse(store, [], { sessionId: 'sess-a', toolName: 'Edit', paths: ['src/cart.ts'], now: T0, newId })
  decidePreToolUse(store, [], { sessionId: 'sess-b', toolName: 'Edit', paths: ['src/cart.ts'], now: T0 + 5, newId })

  const denied = store.state.notices.filter((n) => n.toSessionId === 'dashboard' && n.kind === 'overlap_denied')
  assert.equal(denied.length, 1)
  assert.equal(denied[0]?.severity, 'block')
  assert.equal(denied[0]?.relatedSessionId, 'sess-b')
  assert.deepEqual(denied[0]?.relatedPaths, ['src/cart.ts'])
  assert.match(denied[0]!.message, /Denied: Dev's edit to src\/cart\.ts — leased by Maya's session\./)
  // The denial reason travels in the hook response; the denied agent gets no notice.
  assert.equal(pendingFor(store.state, 'sess-b').length, 0)

  // A rapid repeat deny from the same session replaces the pending notice, it does not stack.
  decidePreToolUse(store, [], { sessionId: 'sess-b', toolName: 'Edit', paths: ['src/cart.ts'], now: T0 + 6, newId })
  assert.equal(
    store.state.notices.filter((n) => n.toSessionId === 'dashboard' && n.kind === 'overlap_denied').length,
    1,
  )
})

test('fast path: coupled tasks defer instead of deny, and the deferred edit is recorded', () => {
  const store = freshStore()
  const a = addSession(store, 'sess-a', 'Maya')
  const b = addSession(store, 'sess-b', 'Dev')
  createTask(store, { id: 'T-01', title: 'API', area: 'backend', suggestedPaths: ['api.ts'] }, T0)
  createTask(store, { id: 'T-02', title: 'UI', area: 'frontend', dependsOn: ['T-01'] }, T0)
  store.mutate('task.update', { taskId: 'T-01', patch: { status: 'in_progress', claimedBy: a.id } }, T0)
  store.mutate('session.task', { sessionId: a.id, taskId: 'T-01' }, T0)
  store.mutate('task.update', { taskId: 'T-02', patch: { status: 'in_progress', claimedBy: b.id } }, T0)
  store.mutate('session.task', { sessionId: b.id, taskId: 'T-02' }, T0)
  decidePreToolUse(store, [], { sessionId: 'sess-a', toolName: 'Edit', paths: ['api.ts'], now: T0, newId })

  const r = decidePreToolUse(store, [], { sessionId: 'sess-b', toolName: 'Edit', paths: ['api.ts'], now: T0 + 5, newId })
  assert.equal(r.decision, 'defer')
  assert.match(r.reason!, /T-02 depends on T-01/)
  const lease = Object.values(store.state.leases)[0]!
  assert.equal(lease.deferredEdits.length, 1)
  assert.equal(lease.deferredEdits[0]?.sessionId, 'sess-b')
})

test('tasksCoupled links tasks through a shared contract', () => {
  const store = freshStore()
  const contract: Contract = {
    id: 'http_route:POST /api/cart',
    kind: 'http_route',
    name: 'POST /api/cart',
    definedIn: 'api/cart.ts',
    consumedBy: ['ui/cart.tsx'],
    version: 1,
    lastChangedBy: null,
    lifecycle: 'implemented',
    parties: [],
  }
  store.mutate('contract.upsert', { contract }, T0)
  createTask(store, { id: 'T-01', title: 'API', area: 'backend', suggestedPaths: ['api/cart.ts'] }, T0)
  createTask(store, { id: 'T-02', title: 'UI', area: 'frontend', suggestedPaths: ['ui/cart.tsx'] }, T0)
  assert.equal(tasksCoupled(store.state, store.state.tasks['T-01']!, store.state.tasks['T-02']!), true)
})

test('fast path: a same-clone successor takes over the phantom predecessor lease and task', () => {
  const store = freshStore()
  const body = (sessionId: string, at: number) => ({
    sessionId,
    cloneId: 'clone-shared',
    machine: 'ana-mbp',
    humanName: 'Ana',
    cwd: '/repo',
    workBranch: `switchboard/${sessionId}`,
    baseSha: 'base0',
    agentKind: 'claude-code' as const,
    at,
  })
  registerSession(store, body('sess-a1', T0), T0)
  createTask(store, { id: 'T-01', title: 'API', area: 'backend', suggestedPaths: ['api/routes.ts'] }, T0)
  claimTask(store, 'sess-a1', 'T-01', T0, newId)
  decidePreToolUse(store, [], { sessionId: 'sess-a1', toolName: 'Edit', paths: ['api/routes.ts'], now: T0, newId })

  // Crash without SessionEnd: 25s later the relaunch registers in the same clone
  // while the predecessor still reads 'active', so SessionStart inheritance skips.
  registerSession(store, body('sess-a2', T0 + 25_000), T0 + 25_000)
  assert.equal(store.state.sessions['sess-a1']?.status, 'active')

  // The successor's first edit on the held path is never blocked by its own clone:
  // the lease and the in-progress task hand over on the spot (§5 disjointness).
  const r = decidePreToolUse(store, [], {
    sessionId: 'sess-a2',
    toolName: 'Edit',
    paths: ['api/routes.ts'],
    now: T0 + 25_500,
    newId,
  })
  assert.equal(r.decision, 'allow')
  const lease = Object.values(store.state.leases).find((l) => l.status === 'held')
  assert.equal(lease?.sessionId, 'sess-a2')
  assert.equal(store.state.tasks['T-01']?.claimedBy, 'sess-a2')
  assert.equal(store.state.sessions['sess-a2']?.currentTaskId, 'T-01')
})

test('fast path: unknown session fails open with a board flag', () => {
  const store = freshStore()
  const r = decidePreToolUse(store, [], { sessionId: 'ghost', toolName: 'Edit', paths: ['a.ts'], now: T0, newId })
  assert.equal(r.decision, 'allow')
  assert.match(store.state.activity.at(-1)!.text, /unregistered session/)
})

// ---- notices ----

function notice(over: Partial<Notice>): Notice {
  return {
    id: newId(),
    toSessionId: 'sess-a',
    kind: 'info',
    severity: 'info',
    message: 'A fact.',
    at: T0,
    delivered: false,
    ...over,
  }
}

test('notices dedup by (kind, relatedSessionId, contractName): newest wins', () => {
  const store = freshStore()
  queueNotice(store, notice({ kind: 'contract_changed', contractName: 'POST /api/cart', message: 'Old shape.' }), T0)
  queueNotice(store, notice({ kind: 'contract_changed', contractName: 'POST /api/cart', message: 'New shape.' }), T0 + 1)
  const pending = pendingFor(store.state, 'sess-a')
  assert.equal(pending.length, 1)
  assert.equal(pending[0]?.message, 'New shape.')
})

test('content-carrying kinds are exempt from dedup: two distinct notes from one sender both queue', () => {
  const store = freshStore()
  // hub_send_note shape: kind 'info' with relatedSessionId = the sender — the key
  // carries no content discriminator, so newest-wins would destroy the first note.
  queueNotice(store, notice({ kind: 'info', relatedSessionId: 'sess-src', message: 'The auth middleware is frozen.' }), T0)
  queueNotice(store, notice({ kind: 'info', relatedSessionId: 'sess-src', message: 'The db seed script runs before tests.' }), T0 + 1)
  const infos = pendingFor(store.state, 'sess-a').filter((n) => n.kind === 'info')
  assert.equal(infos.length, 2)
  assert.deepEqual(
    infos.map((n) => n.message),
    ['The auth middleware is frozen.', 'The db seed script runs before tests.'],
  )

  // Board-note shape: kind 'info' with no relatedSessionId/contractName at all.
  queueNotice(store, notice({ kind: 'info', message: 'FIRST: the payments API is frozen until 3pm.' }), T0 + 2)
  queueNotice(store, notice({ kind: 'info', message: 'SECOND: the demo starts at 4pm.' }), T0 + 3)
  const bare = pendingFor(store.state, 'sess-a').filter((n) => n.kind === 'info' && !n.relatedSessionId)
  assert.equal(bare.length, 2)

  // hub_report_finding shape: two distinct findings from the same sender both queue.
  queueNotice(store, notice({ kind: 'finding', relatedSessionId: 'sess-src', message: 'The test db needs SEED_URL.' }), T0 + 4)
  queueNotice(store, notice({ kind: 'finding', relatedSessionId: 'sess-src', message: 'The cart fixture assumes no variants.' }), T0 + 5)
  assert.equal(pendingFor(store.state, 'sess-a').filter((n) => n.kind === 'finding').length, 2)

  // A literal repeat (same message) still collapses — content joins the key, so
  // idempotent re-emission (e.g. a cached adjudication verdict) never piles up.
  queueNotice(store, notice({ kind: 'finding', relatedSessionId: 'sess-src', message: 'The test db needs SEED_URL.' }), T0 + 6)
  assert.equal(pendingFor(store.state, 'sess-a').filter((n) => n.kind === 'finding').length, 2)
})

test('drain fills by priority within the hard budget, drops whole, logs, and appends the pointer', () => {
  const store = freshStore()
  const big = 'F'.repeat(1500) + '.'
  queueNotice(store, notice({ kind: 'progress', message: `p ${big}` }), T0)
  queueNotice(store, notice({ kind: 'sync_event', message: `s ${big}` }), T0 + 1)
  queueNotice(store, notice({ kind: 'overlap_denied', severity: 'block', message: `b ${big}` }), T0 + 2)
  queueNotice(store, notice({ kind: 'semantic_conflict', message: `c ${big}` }), T0 + 3)
  const { context } = drainForSession(store, 'sess-a', T0 + 10)
  assert.ok(context!.length <= PUSH_BUDGET)
  assert.match(context!, /^b F/) // blocking notice always gets through, first
  assert.match(context!, /c F/) // then semantic conflict
  assert.match(context!, /additional notice(s)? pending\. hub_get_notices/)
  assert.doesNotMatch(context!, /p F/) // lowest priority dropped whole
  assert.match(store.state.activity.at(-1)!.text, /deferred to hub_get_notices/)
  // Dropped notices stay pullable.
  assert.ok(pendingFor(store.state, 'sess-a').length >= 1)
})

// ---- routing ----

test('room notices expand per live session plus a dashboard copy', () => {
  const store = freshStore()
  addSession(store, 'sess-a', 'Maya')
  addSession(store, 'sess-b', 'Dev')
  toRoom(store, { id: newId(), kind: 'finding', severity: 'info', message: 'A fact for the room.', at: T0 }, T0)
  assert.equal(pendingFor(store.state, 'sess-a').length, 1)
  assert.equal(pendingFor(store.state, 'sess-b').length, 1)
  assert.equal(pendingFor(store.state, 'dashboard').length, 1)
})

test('dependentSessionIds follows dependsOn edges and contract links', () => {
  const store = freshStore()
  const a = addSession(store, 'sess-a', 'Maya')
  const b = addSession(store, 'sess-b', 'Dev')
  createTask(store, { id: 'T-01', title: 'API', area: 'backend' }, T0)
  createTask(store, { id: 'T-02', title: 'UI', area: 'frontend', dependsOn: ['T-01'] }, T0)
  store.mutate('session.task', { sessionId: a.id, taskId: 'T-01' }, T0)
  store.mutate('session.task', { sessionId: b.id, taskId: 'T-02' }, T0)
  assert.deepEqual(dependentSessionIds(store.state, 'sess-a'), ['sess-b'])
  assert.deepEqual(dependentSessionIds(store.state, 'sess-b'), [])
})

// ---- tasks ----

test('claiming pre-leases suggested paths and refuses when a dependency is open', () => {
  const store = freshStore()
  const a = addSession(store, 'sess-a', 'Maya')
  createTask(store, { id: 'T-01', title: 'API', area: 'backend', suggestedPaths: ['api.ts'] }, T0)
  createTask(store, { id: 'T-02', title: 'UI', area: 'frontend', dependsOn: ['T-01'] }, T0)

  const refused = claimTask(store, a.id, 'T-02', T0, newId)
  assert.equal(refused.ok, false)
  assert.equal((refused as { state: string }).state, 'blocked_by_dependencies')

  const claimed = claimTask(store, a.id, 'T-01', T0, newId)
  assert.equal(claimed.ok, true)
  assert.equal(findBlockingLease(store.state, 'api.ts', 'someone-else', T0 + 1)?.sessionId, a.id)
})

test('claiming a task delivers stored handoff packets from done dependencies', () => {
  const store = freshStore()
  const a = addSession(store, 'sess-a', 'Maya')
  createTask(store, { id: 'T-01', title: 'API', area: 'backend' }, T0)
  createTask(store, { id: 'T-02', title: 'UI', area: 'frontend', dependsOn: ['T-01'] }, T0)
  store.mutate('task.update', { taskId: 'T-01', patch: { status: 'done', handoffPacket: 'T-01 done: the route accepts variantId.' } }, T0)
  const res = claimTask(store, a.id, 'T-02', T0 + 1, newId)
  assert.equal(res.ok, true)
  assert.equal((res as { handoffPacket?: string }).handoffPacket, 'T-01 done: the route accepts variantId.')
  assert.ok(pendingFor(store.state, 'sess-a').some((n) => n.kind === 'sequencing'))
})

// ---- sessions ----

test('liveness walks active→idle→stale→gone; gone frees leases and returns tasks', () => {
  const store = freshStore()
  const a = addSession(store, 'sess-a', 'Maya')
  createTask(store, { id: 'T-01', title: 'API', area: 'backend', suggestedPaths: ['api.ts'] }, T0)
  claimTask(store, a.id, 'T-01', T0, newId)

  livenessSweep(store, T0 + STALE_AFTER_MS + 1, newId)
  assert.equal(store.state.sessions['sess-a']?.status, 'stale')

  livenessSweep(store, T0 + STALE_AFTER_MS + GONE_AFTER_MS + 2, newId)
  assert.equal(store.state.sessions['sess-a']?.status, 'gone')
  assert.equal(store.state.tasks['T-01']?.status, 'open')
  assert.equal(Object.values(store.state.leases)[0]?.status, 'expired')
})

test('a quiet session touching again becomes active with a reconnect notice', () => {
  const store = freshStore()
  addSession(store, 'sess-a', 'Maya')
  livenessSweep(store, T0 + STALE_AFTER_MS + 1, newId)
  touchSession(store, 'sess-a', T0 + STALE_AFTER_MS + 2)
  assert.equal(store.state.sessions['sess-a']?.status, 'active')
  assert.ok(pendingFor(store.state, 'dashboard').some((n) => n.kind === 'peer_reconnected'))
})

// ---- pruning: the only shrinking path in the model ----

test('pruneSessions drops a gone session past the retention boundary, never one holding work', () => {
  const store = freshStore()
  const gone = addSession(store, 'sess-gone', 'Maya')
  const holder = addSession(store, 'sess-holder', 'Dev')
  const claimant = addSession(store, 'sess-claimant', 'Ana')
  addSession(store, 'sess-live', 'Sam')

  // All three depart cleanly; the sweep's wind-down is not what is under test here.
  for (const id of ['sess-gone', 'sess-holder', 'sess-claimant']) {
    store.mutate('session.status', { sessionId: id, status: 'gone' }, T0)
  }
  const holderLeaseId = ensureLease(store, holder, ['held.ts'], 'work', T0, newId())
  // The lease must still be held when the retention window closes: a TTL that lapsed
  // first is not held, and its session is prunable like any other.
  store.mutate('lease.refresh', { leaseId: holderLeaseId, expiresAt: T0 + SESSION_RETENTION_MS + LEASE_TTL_MS }, T0)
  createTask(store, { id: 'T-01', title: 'API', area: 'backend' }, T0)
  store.mutate('task.update', { taskId: 'T-01', patch: { status: 'in_progress', claimedBy: claimant.id } }, T0)

  // Boundary: exactly the retention window is still inside it.
  assert.deepEqual(pruneSessions(store, T0 + SESSION_RETENTION_MS), [])
  assert.ok(store.state.sessions['sess-gone'])

  const at = T0 + SESSION_RETENTION_MS + 1
  assert.deepEqual(pruneSessions(store, at), ['sess-gone'])
  assert.equal(store.state.sessions['sess-gone'], undefined)
  assert.ok(store.state.sessions['sess-holder'], 'a held lease keeps its gone session')
  assert.ok(store.state.sessions['sess-claimant'], 'an in_progress claim keeps its gone session')
  assert.ok(store.state.sessions['sess-live'], 'a live session is never pruned')
  assert.equal(gone.id, 'sess-gone')

  // The lease lapses and the task returns to the pool: both holders become prunable.
  store.mutate('lease.status', { leaseId: holderLeaseId, status: 'expired' }, at)
  store.mutate('task.update', { taskId: 'T-01', patch: { status: 'open', claimedBy: null } }, at)
  assert.deepEqual(pruneSessions(store, at + 1).sort(), ['sess-claimant', 'sess-holder'])
  assert.deepEqual(Object.keys(store.state.sessions), ['sess-live'])
})

test('pruneLeases drops ended leases past the retention boundary and never a held one', () => {
  const store = freshStore()
  const session = addSession(store, 'sess-a', 'Maya')
  const releasedId = ensureLease(store, session, ['a.ts'], 'work', T0, newId())
  releaseLease(store, releasedId, T0 + 1_000)
  const heldId = ensureLease(store, session, ['b.ts'], 'work', T0 + 2_000, newId())
  // A lease that lapsed on its TTL: expiresAt is the reference point for both.
  const expiredLease = Object.values(store.state.leases).find((l) => l.id === releasedId)!

  const horizon = Math.max(expiredLease.expiresAt, expiredLease.grantedAt)
  assert.deepEqual(pruneLeases(store, horizon + LEASE_RETENTION_MS), [], 'the boundary itself is inside the window')
  assert.ok(store.state.leases[releasedId])

  assert.deepEqual(pruneLeases(store, horizon + LEASE_RETENTION_MS + 1), [releasedId])
  assert.equal(store.state.leases[releasedId], undefined)
  assert.equal(store.state.leases[heldId]?.status, 'held', 'the held lease survives regardless of age')

  // Once it expires, the same window applies to it.
  store.mutate('lease.status', { leaseId: heldId, status: 'expired' }, T0 + 3_000)
  const heldHorizon = store.state.leases[heldId]!.expiresAt
  assert.deepEqual(pruneLeases(store, heldHorizon + LEASE_RETENTION_MS), [])
  assert.deepEqual(pruneLeases(store, heldHorizon + LEASE_RETENTION_MS + 1), [heldId])
  assert.deepEqual(Object.keys(store.state.leases), [])
})

test('pruning replays from the WAL: ids alone rebuild the same shrunken state', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-prune-wal-'))
  const walPath = path.join(dir, 'wal.jsonl')
  const wal = new Wal(walPath)
  const store = new Store(emptyState({ ...REPO }), wal)

  const session = addSession(store, 'sess-a', 'Maya')
  const leaseId = ensureLease(store, session, ['a.ts'], 'work', T0, newId())
  releaseLease(store, leaseId, T0 + 1)
  store.mutate('session.status', { sessionId: 'sess-a', status: 'gone' }, T0 + 2)
  const at = T0 + LEASE_TTL_MS + LEASE_RETENTION_MS + SESSION_RETENTION_MS
  assert.deepEqual(pruneSessions(store, at), ['sess-a'])
  assert.deepEqual(pruneLeases(store, at), [leaseId])
  wal.close()

  const replayed = new Store(emptyState({ ...REPO }), null)
  await replayWal(walPath, (e) => replayed.applyReplay(e))
  assert.deepEqual(Object.keys(replayed.state.sessions), [])
  assert.deepEqual(Object.keys(replayed.state.leases), [])
  assert.equal(replayed.state.rev, store.state.rev)
})

// ---- pause-and-resync advisory (§9, §13, §24) ----

test('requestResync marks the lane waiting_sync and sets the one-shot pull advisory', () => {
  const store = freshStore()
  addSession(store, 'sess-a', 'Maya')
  requestResync(store, 'sess-a', T0)
  assert.equal(store.state.sessions['sess-a']?.health.state, 'waiting_sync')
  assert.equal(
    store.state.sessions['sess-a']?.sync.pullRequested,
    true,
    'without this flag the next hook response advises no pull and the control is decorative',
  )
  // An unknown session is a no-op, never a ghost.
  requestResync(store, 'nobody', T0 + 1)
  assert.equal(store.state.sessions['nobody'], undefined)
})

// ---- §16 tone lint ----

test('agent-facing string modules contain no imperatives, no second person, no policy language', () => {
  const srcDir = path.join(import.meta.dirname, '..', 'src')
  const stringFiles: string[] = []
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name === 'messages.ts' || entry.name === 'strings.ts' || entry.name === 'mcp-strings.ts') {
        stringFiles.push(full)
      }
    }
  }
  walk(srcDir)
  assert.ok(stringFiles.length >= 1, 'expected at least messages.ts')

  const forbidden = [
    /\byou must\b/i,
    /\bdo not\b/i,
    /\bdon['’]t\b/i,
    /\bplease\b/i,
    /\byou should\b/i,
    /\byou need\b/i,
    /\bclaim scope first\b/i,
    /\btake task\b/i,
    /\bwait for\b/i,
  ]
  for (const file of stringFiles) {
    const content = fs.readFileSync(file, 'utf8')
    for (const pattern of forbidden) {
      assert.doesNotMatch(content, pattern, `${path.basename(file)} violates §16: ${pattern}`)
    }
  }
})

// ---- env file loading (model keys never live in the repo) ----

test('loadEnvFile fills missing keys, never overrides an exported variable, and tolerates junk', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-env-'))
  fs.writeFileSync(
    path.join(dir, '.env'),
    [
      '# a comment',
      '',
      'ANTHROPIC_API_KEY=sk-ant-from-file',
      'export SWITCHBOARD_MODEL="claude-quoted"',
      "SWITCHBOARD_MODEL_SMALL='haiku-quoted'",
      'ALREADY_SET=from-file',
      'malformed-line-without-equals',
      '=novalue',
    ].join('\n'),
  )
  const env: NodeJS.ProcessEnv = { ALREADY_SET: 'from-environment' }
  const used = loadEnvFile(env, dir)

  assert.equal(used, path.join(dir, '.env'))
  assert.equal(env.ANTHROPIC_API_KEY, 'sk-ant-from-file')
  assert.equal(env.SWITCHBOARD_MODEL, 'claude-quoted', 'export prefix and quotes are stripped')
  assert.equal(env.SWITCHBOARD_MODEL_SMALL, 'haiku-quoted')
  assert.equal(env.ALREADY_SET, 'from-environment', 'a real exported variable outranks the file')
  assert.equal(loadEnvFile({}, path.join(dir, 'nope')), null, 'a missing file is not an error')
})

// ---- clone path wiring (the parser and the clone must be the same directory) ----

test('a --repo that cannot be cloned exits non-zero with the reason, never a healthy banner', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-badrepo-'))
  const bogus = path.join(dir, 'does-not-exist.git')
  const entry = path.join(import.meta.dirname, '..', 'src', 'index.ts')
  const tsx = path.join(import.meta.dirname, '..', 'node_modules', '.bin', 'tsx')

  const run = spawnSync(tsx, [entry, 'start', '--repo', bogus, '--data-dir', path.join(dir, 'data'), '--port', '0'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 60_000,
  })

  assert.notEqual(run.status, 0, `startup must fail; stdout was: ${run.stdout}`)
  assert.match(run.stderr, /could not be established/)
  assert.match(run.stderr, new RegExp(bogus.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  assert.doesNotMatch(run.stdout, /listening on/, 'a hub with no clone never claims to be listening')
  assert.doesNotMatch(run.stdout, /clone ready/)
})

// REGRESSION: loadOrCreateBoardKey only checked fs.existsSync and then trimmed, so a
// truncated first write, a full disk, a restored backup or `: > board.key` produced
// boardKey === ''. An empty key is not a weak key — it is the absence of a check at
// every call site that compares against it.
test('a blank board.key is treated as absent and regenerated, so no key is ever empty', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-blankkey-'))
  for (const blank of ['', '   ', '\n', '\t \n']) {
    fs.writeFileSync(path.join(dir, 'board.key'), blank)
    fs.writeFileSync(path.join(dir, 'session.key'), blank)
    const config = loadConfig(['--repo', 'file:///tmp/example.git', '--data-dir', dir])
    assert.ok(config.boardKey.length > 0, `a blank board.key (${JSON.stringify(blank)}) survived as the key`)
    assert.ok(config.sessionSecret.length > 0, 'a blank session.key survived as the secret')
    // Regenerated on disk too, so the next start reads the real key rather than
    // regenerating a different one and invalidating the projector URL again.
    assert.equal(fs.readFileSync(path.join(dir, 'board.key'), 'utf8').trim(), config.boardKey)
  }

  // A real key is still stable across loads: regeneration is for blanks only.
  const first = loadConfig(['--repo', 'file:///tmp/example.git', '--data-dir', dir])
  const second = loadConfig(['--repo', 'file:///tmp/example.git', '--data-dir', dir])
  assert.equal(first.boardKey, second.boardKey)
  assert.equal(first.sessionSecret, second.sessionSecret)
  // The two secrets are independent: the board key never doubles as the MCP secret.
  assert.notEqual(first.boardKey, first.sessionSecret)
})

// REGRESSION: the git ceilings were unreachable configuration — HubRepoConfig exposed
// them, nothing in production set them, and the single 20s default covered the clone
// (fatal at startup) and the live-branch push (every sync 'error', lease retained).
test('the git ceilings are real configuration: flag, env, and a network default above plumbing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-gitcfg-'))
  const base = ['--repo', 'file:///tmp/example.git', '--data-dir', dir]

  const defaults = loadConfig(base)
  assert.equal(defaults.gitTimeoutMs, DEFAULT_GIT_TIMEOUT_MS)
  assert.equal(defaults.gitNetworkTimeoutMs, DEFAULT_GIT_NETWORK_TIMEOUT_MS)
  assert.equal(defaults.gitMergeTimeoutMs, DEFAULT_GIT_MERGE_TIMEOUT_MS)
  assert.ok(
    defaults.gitNetworkTimeoutMs > defaults.gitTimeoutMs,
    'a clone/fetch/push default equal to the rev-parse default is the bug this closes',
  )

  const flagged = loadConfig([
    ...base,
    '--git-timeout-ms', '31000',
    '--git-network-timeout-ms', '900000',
    '--git-merge-timeout-ms', '120000',
  ])
  assert.equal(flagged.gitTimeoutMs, 31_000)
  assert.equal(flagged.gitNetworkTimeoutMs, 900_000)
  assert.equal(flagged.gitMergeTimeoutMs, 120_000)

  const saved = { ...process.env }
  try {
    process.env.SWITCHBOARD_GIT_NETWORK_TIMEOUT_MS = '600000'
    process.env.SWITCHBOARD_GIT_TIMEOUT_MS = '25000'
    const fromEnv = loadConfig(base)
    assert.equal(fromEnv.gitNetworkTimeoutMs, 600_000)
    assert.equal(fromEnv.gitTimeoutMs, 25_000)
    // Flags outrank env, as everywhere else in this config.
    assert.equal(loadConfig([...base, '--git-network-timeout-ms', '120000']).gitNetworkTimeoutMs, 120_000)
    // Junk falls back rather than producing a 0ms ceiling that kills every git call.
    process.env.SWITCHBOARD_GIT_NETWORK_TIMEOUT_MS = 'soon'
    assert.equal(loadConfig(base).gitNetworkTimeoutMs, DEFAULT_GIT_NETWORK_TIMEOUT_MS)
    process.env.SWITCHBOARD_GIT_NETWORK_TIMEOUT_MS = '0'
    assert.equal(loadConfig(base).gitNetworkTimeoutMs, DEFAULT_GIT_NETWORK_TIMEOUT_MS)
  } finally {
    delete process.env.SWITCHBOARD_GIT_NETWORK_TIMEOUT_MS
    delete process.env.SWITCHBOARD_GIT_TIMEOUT_MS
    Object.assign(process.env, saved)
  }

  // And the values reach the clone, which is the half that was missing: index.ts
  // constructed HubRepo with four fields and none of them was a ceiling.
  const repo = new HubRepo({
    remote: flagged.remote,
    dataDir: flagged.dataDir,
    baseBranch: flagged.baseBranch,
    liveBranch: flagged.liveBranch,
    gitTimeoutMs: flagged.gitTimeoutMs,
    gitNetworkTimeoutMs: flagged.gitNetworkTimeoutMs,
    gitMergeTimeoutMs: flagged.gitMergeTimeoutMs,
  })
  assert.equal(repo.networkTimeout, 900_000)
})

test('the hub-side clone directory and config.clonePath are the same path', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-clone-'))
  const config = loadConfig(['--repo', 'file:///tmp/example.git', '--data-dir', dir])
  const repo = new HubRepo({
    remote: config.remote,
    dataDir: config.dataDir,
    baseBranch: config.baseBranch,
    liveBranch: config.liveBranch,
  })
  // index.ts passes config.clonePath to the contract parser and the slow path while
  // HubRepo clones into repo.dir. If these ever diverge, every parser read misses and
  // the hub derives zero contracts — with no error anywhere.
  assert.equal(repo.dir, config.clonePath)
})
