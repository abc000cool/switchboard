// Core hub semantics: state/WAL, leases, fast path, notices, routing, tasks,
// sessions, and the §16 tone lint over every agent-facing string module.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { emptyState, NOTICE_CAP, Store } from '../src/state.ts'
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
  ownLease,
  pruneLeases,
  releaseLease,
  sequencingRecipients,
} from '../src/leases.ts'
import { decidePreToolUse, HEAT_TTL_MS, tasksCoupled } from '../src/fastpath.ts'
import { clock } from '../src/messages.ts'
import { drainForSession, pendingFor, PUSH_BUDGET, queueNotice } from '../src/notices.ts'
import { dependentSessionIds, toRoom, toSession } from '../src/routing.ts'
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

test('the delivered-first trims record a drop watermark, and replay lands on the same one', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-wal3-'))
  const walPath = path.join(dir, 'wal.jsonl')
  const wal = new Wal(walPath)
  const store = new Store(emptyState({ ...REPO }), wal)
  const mkNotice = (id: string, at: number, delivered: boolean) => ({
    id,
    toSessionId: 'dashboard',
    kind: 'info' as const,
    severity: 'info' as const,
    message: 'fixture',
    at,
    delivered,
  })

  // One old UNDELIVERED notice pins log[0] forever — precisely the shape that made
  // log[0].at a lie about what the log still holds.
  store.mutate('notice.queue', { notice: mkNotice('pinned', T0, false) }, T0)
  for (let i = 0; i < NOTICE_CAP + 5; i += 1) {
    store.mutate('notice.queue', { notice: mkNotice(`n${i}`, T0 + 1 + i, true) }, T0 + 1 + i)
  }

  // 806 queued into an 800 cap: six delivered entries dropped (n0..n5), newest at T0+6.
  assert.equal(store.state.notices.length, NOTICE_CAP)
  assert.equal(store.state.notices[0]?.id, 'pinned', 'the undelivered entry survives every trim')
  assert.equal(store.state.dropped.notices, T0 + 6, 'the watermark is the newest dropped moment')
  assert.equal(store.state.dropped.prompts, 0, 'the other log recorded nothing')
  wal.close()

  // Replay computes the same watermark from the same mutations — no clock, no drift.
  const replayed = new Store(emptyState({ ...REPO }), null)
  await replayWal(walPath, (e) => replayed.applyReplay(e))
  assert.equal(replayed.state.dropped.notices, T0 + 6)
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
  const expiry = pendingFor(store.state, 'sess-a').find((n) => n.kind === 'info' && /expired at/.test(n.message))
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

// ---- a freed path reaches the sessions that were denied on it ----
//
// Before this, both overlap_denied notices went to 'dashboard' and nowhere else: a
// denied agent learned of the refusal from the synchronous hook response and then
// heard nothing ever again, including when the path it was blocked on came free.

/** Carol holds two paths; Dev is denied on one, Eve on the other, Frank never collides. */
function denialFixture() {
  const store = freshStore()
  addSession(store, 'sess-carol', 'Carol')
  addSession(store, 'sess-dev', 'Dev')
  addSession(store, 'sess-eve', 'Eve')
  addSession(store, 'sess-frank', 'Frank')
  const edit = (sessionId: string, path: string, now: number) =>
    decidePreToolUse(store, [], { sessionId, toolName: 'Edit', paths: [path], now, newId, leases: 'strict' })
  edit('sess-carol', 'src/cart.ts', T0)
  edit('sess-carol', 'src/checkout.ts', T0 + 1)
  assert.equal(edit('sess-dev', 'src/cart.ts', T0 + 2).decision, 'deny')
  assert.equal(edit('sess-eve', 'src/checkout.ts', T0 + 3).decision, 'deny')
  assert.equal(edit('sess-frank', 'src/other.ts', T0 + 4).decision, 'allow')
  const lease = Object.values(store.state.leases).find((l) => l.sessionId === 'sess-carol')!
  return { store, lease, edit }
}

const freedNoticesFor = (store: Store, sessionId: string) =>
  pendingFor(store.state, sessionId).filter((n) => /was denied while/.test(n.message))

test('a released path notifies exactly the sessions denied on it and nobody else', () => {
  const { store, lease } = denialFixture()
  const { freedSessionIds } = releaseLease(store, lease.id, T0 + 60_000)
  assert.deepEqual(
    [...freedSessionIds].sort(),
    ['sess-dev', 'sess-eve'],
    'recipients, one per denied session, not one per denial record',
  )

  const dev = freedNoticesFor(store, 'sess-dev')
  assert.equal(dev.length, 1)
  assert.match(dev[0]!.message, /src\/cart\.ts/)
  assert.doesNotMatch(dev[0]!.message, /src\/checkout\.ts/, "Dev was never denied on Eve's path")
  assert.match(dev[0]!.message, /unleased now/)
  assert.equal(dev[0]!.kind, 'sequencing')
  assert.equal(dev[0]!.relatedSessionId, 'sess-carol')

  const eve = freedNoticesFor(store, 'sess-eve')
  assert.equal(eve.length, 1)
  assert.match(eve[0]!.message, /src\/checkout\.ts/)

  assert.equal(freedNoticesFor(store, 'sess-frank').length, 0, 'a session that never collided hears nothing')
  assert.equal(freedNoticesFor(store, 'sess-carol').length, 0, 'the releasing holder is not told about itself')
  // The room's copies share §17's (kind, relatedSessionId) key — one released lease is
  // one dashboard row, newest wins, exactly as the deferred-edit notices behave. The
  // per-session copies above are the ones this fix is about.
  assert.equal(freedNoticesFor(store, 'dashboard').length, 1)
})

test('one notice per denied session however many times it was denied on the same path', () => {
  const { store, lease, edit } = denialFixture()
  edit('sess-dev', 'src/cart.ts', T0 + 10)
  edit('sess-dev', 'src/cart.ts', T0 + 11)
  assert.ok(store.state.denials.filter((d) => d.deniedSessionId === 'sess-dev').length >= 3)
  releaseLease(store, lease.id, T0 + 60_000)
  assert.equal(freedNoticesFor(store, 'sess-dev').length, 1)
})

test('a path another session already holds is not announced as free', () => {
  const store = freshStore()
  const carol = addSession(store, 'sess-carol', 'Carol')
  addSession(store, 'sess-dev', 'Dev')
  addSession(store, 'sess-gus', 'Gus')
  const leaseId = ensureLease(store, carol, ['src/cart.ts'], 'work', T0, newId())
  assert.equal(
    decidePreToolUse(store, [], {
      sessionId: 'sess-dev',
      toolName: 'Edit',
      paths: ['src/cart.ts'],
      now: T0 + 1,
      newId,
      leases: 'strict',
    }).decision,
    'deny',
  )
  // Carol's lease ends, but the path is not free: Gus holds it by the time the
  // release lands, so "unleased now" would be a false statement of state.
  const gus = store.state.sessions['sess-gus']!
  store.mutate('lease.status', { leaseId, status: 'released' }, T0 + 2)
  ensureLease(store, gus, ['src/cart.ts'], 'other work', T0 + 3, newId())
  store.mutate('lease.status', { leaseId, status: 'held' }, T0 + 4)

  releaseLease(store, leaseId, T0 + 5)
  assert.equal(freedNoticesFor(store, 'sess-dev').length, 0)
})

test('a denied session that has gone is not queued a freed-path notice', () => {
  const { store, lease } = denialFixture()
  store.mutate('session.status', { sessionId: 'sess-dev', status: 'gone' }, T0 + 10)
  releaseLease(store, lease.id, T0 + 60_000)
  assert.equal(freedNoticesFor(store, 'sess-dev').length, 0)
  assert.equal(freedNoticesFor(store, 'sess-eve').length, 1, 'a live peer still hears')
})

test('a lease that lapses on TTL tells the sessions it denied, worded as an expiry', () => {
  const { store } = denialFixture()
  expireLeases(store, T0 + LEASE_TTL_MS + 5, newId)
  const dev = freedNoticesFor(store, 'sess-dev')
  assert.equal(dev.length, 1)
  assert.match(dev[0]!.message, /lapsed at \d{2}:\d{2} without a release/)
  assert.doesNotMatch(dev[0]!.message, /was released/)
})

test('denials from a previous tenure of the same holder do not ride a later release', () => {
  const { store, lease } = denialFixture()
  releaseLease(store, lease.id, T0 + 60_000)
  store.mutate('notice.delivered', { ids: store.state.notices.map((n) => n.id) }, T0 + 60_001)

  // Carol takes src/cart.ts again and releases it without denying anyone this time.
  const carol = store.state.sessions['sess-carol']!
  const second = ensureLease(store, carol, ['src/cart.ts'], 'later work', T0 + 70_000, newId())
  const { freedSessionIds } = releaseLease(store, second, T0 + 80_000)
  assert.deepEqual(freedSessionIds, [], 'the old denial belongs to the lease that already answered it')
  assert.equal(freedNoticesFor(store, 'sess-dev').length, 0)
})

// REGRESSION: sequencingQueuedLine says the notices went to the sessions the released
// lease "deferred or denied", but every caller counted deferredEdits alone. A release
// that denied two peers and deferred nobody reported "0 sequencing notices are queued"
// with two notices sitting in two queues.
test('the sequencing count covers both populations a released lease owes, each session once', () => {
  const { store, lease } = denialFixture()
  const { deferredEdits, freedSessionIds } = releaseLease(store, lease.id, T0 + 60_000)

  assert.equal(deferredEdits.length, 0, 'this lease deferred nobody — it denied')
  assert.equal(
    sequencingRecipients({ holderSessionId: lease.sessionId, deferredEdits, freedSessionIds }),
    2,
    'the two denied sessions each hold a notice, so the count is 2 and not 0',
  )
  assert.equal(freedNoticesFor(store, 'sess-dev').length, 1)
  assert.equal(freedNoticesFor(store, 'sess-eve').length, 1)
})

test('a session both denied and deferred by one lease is counted once, because it holds one notice', () => {
  const { store, lease } = denialFixture()
  // §17 rule-3 dedup keys sequencing notices on (kind, relatedSessionId), so the freed-path
  // notice and the deferred notice from the SAME lease collapse into one for Dev. Summing
  // the two populations would report a notice that is in nobody's queue.
  store.mutate(
    'lease.defer',
    { leaseId: lease.id, edit: { sessionId: 'sess-dev', path: 'src/cart.ts', toolName: 'Edit', at: T0 + 5 } },
    T0 + 5,
  )
  const { deferredEdits, freedSessionIds } = releaseLease(store, lease.id, T0 + 60_000)
  assert.equal(deferredEdits.length, 1)
  assert.equal(freedSessionIds.length, 2)
  assert.equal(
    sequencingRecipients({ holderSessionId: lease.sessionId, deferredEdits, freedSessionIds }),
    2,
    'Dev + Eve, not Dev + Eve + Dev',
  )
})

test('the holder is never counted among the sessions its own release notifies', () => {
  const store = freshStore()
  const carol = addSession(store, 'sess-carol', 'Carol')
  const leaseId = ensureLease(store, carol, ['src/cart.ts'], 'work', T0, newId())
  store.mutate(
    'lease.defer',
    { leaseId, edit: { sessionId: 'sess-carol', path: 'src/cart.ts', toolName: 'Edit', at: T0 + 1 } },
    T0 + 1,
  )
  const { deferredEdits, freedSessionIds } = releaseLease(store, leaseId, T0 + 2)
  assert.equal(sequencingRecipients({ holderSessionId: 'sess-carol', deferredEdits, freedSessionIds }), 0)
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
  const r1 = decidePreToolUse(store, [], {
    sessionId: 'sess-a',
    toolName: 'Edit',
    paths: ['a.ts'],
    now: T0,
    newId,
    leases: 'strict',
  })
  assert.equal(r1.decision, 'allow')
  const r2 = decidePreToolUse(store, [], {
    sessionId: 'sess-a',
    toolName: 'Edit',
    paths: ['a.ts'],
    now: T0 + 1,
    newId,
    leases: 'strict',
  })
  assert.equal(r2.decision, 'allow')
  assert.equal(Object.keys(store.state.leases).length, 1)
})

test('fast path: independent overlap denies with the §16 facts', () => {
  const store = freshStore()
  addSession(store, 'sess-a', 'Maya')
  addSession(store, 'sess-b', 'Dev')
  createTask(store, { id: 'T-09', title: 'Free work', area: 'frontend' }, T0)
  decidePreToolUse(store, [], {
    sessionId: 'sess-a',
    toolName: 'Edit',
    paths: ['src/cart.ts'],
    now: T0,
    newId,
    leases: 'strict',
  })
  const r = decidePreToolUse(store, ['src/cart.ts', 'src/other.ts'], {
    sessionId: 'sess-b',
    toolName: 'Edit',
    paths: ['src/cart.ts'],
    now: T0 + 5,
    newId,
    leases: 'strict',
  })
  assert.equal(r.decision, 'deny')
  assert.match(r.reason!, /leased by Maya's session on Maya-mbp\./)
  assert.match(r.reason!, /src\/other\.ts/)
  assert.match(r.reason!, /T-09/)
  assert.doesNotMatch(r.reason!, /\byou\b/i)
  assert.equal(store.state.sessions['sess-b']?.health.state, 'replanning')
})

// ---- the TTL is a lapse, never an ETA ----
//
// The trial's deny read "leased by carol's session ... until 19:27" — the full TTL
// ceiling. The denied agent armed a timer against 19:27; carol released at 19:20:02.
// The hub cannot know when work finishes, so no denial claims to.

test('a denial states the TTL as a lapse-if-untouched, never as when the work will be done', () => {
  const store = freshStore()
  const maya = addSession(store, 'sess-a', 'Maya')
  addSession(store, 'sess-b', 'Dev')
  ensureLease(store, maya, ['src/cart.ts'], 'Rewriting the cart totals', T0, newId())
  const r = decidePreToolUse(store, [], {
    sessionId: 'sess-b',
    toolName: 'Edit',
    paths: ['src/cart.ts'],
    now: T0 + 5,
    newId,
    leases: 'strict',
  })
  assert.equal(r.decision, 'deny')
  const reason = r.reason!
  // "until HH:MM" is the phrasing that produced the false ETA; the deadline word
  // and the TTL clock must never sit next to each other again.
  assert.doesNotMatch(reason, /until \d{2}:\d{2}/)
  assert.match(reason, new RegExp(`lapses at ${clock(T0 + LEASE_TTL_MS)}`))
  assert.match(reason, /no further edit refreshes it/)
  assert.match(reason, /can free src\/cart\.ts before then/)
  // What the hub does know about the holder's progress is stated as measured fact: both
  // of these are stored lease fields, read back rather than derived.
  assert.match(reason, new RegExp(`The lease was granted at ${clock(T0)} and 1 gated edit is recorded under it\\.`))
  assert.match(reason, /Recorded intent for that lease: Rewriting the cart totals\./)
  // REGRESSION: a most-recent-edit clock was derived as `expiresAt - LEASE_TTL_MS`, which
  // is an edit time only when an edit last set expiresAt. No lease stores one, so no
  // denial states one — not for a claim-time lease and not for this one either.
  assert.doesNotMatch(reason, /most recent at/)
})

test('a defer states the same TTL fact and keeps its sequencing promise', () => {
  const store = freshStore()
  const maya = addSession(store, 'sess-a', 'Maya')
  addSession(store, 'sess-b', 'Dev')
  createTask(store, { id: 'T-01', title: 'Cart API', area: 'backend' }, T0)
  createTask(store, { id: 'T-02', title: 'Cart UI', area: 'frontend', dependsOn: ['T-01'] }, T0)
  claimTask(store, maya.id, 'T-01', T0, newId)
  store.mutate('session.task', { sessionId: 'sess-b', taskId: 'T-02' }, T0)
  decidePreToolUse(store, [], {
    sessionId: 'sess-a',
    toolName: 'Edit',
    paths: ['src/cart.ts'],
    now: T0,
    newId,
    leases: 'strict',
  })
  const r = decidePreToolUse(store, [], {
    sessionId: 'sess-b',
    toolName: 'Edit',
    paths: ['src/cart.ts'],
    now: T0 + 5,
    newId,
    leases: 'strict',
  })
  assert.equal(r.decision, 'defer')
  assert.doesNotMatch(r.reason!, /until \d{2}:\d{2}/)
  assert.match(r.reason!, /lapses at \d{2}:\d{2}/)
  assert.match(r.reason!, /a sequencing notice reports when the paths free/)
})

// REGRESSION: claimTask pre-leases suggestedPaths at CLAIM time with editCount 0, and the
// denial derived a most-recent-edit clock as `expiresAt - LEASE_TTL_MS` — which for this
// lease is grantedAt, a moment at which nothing was edited. The shipped sentence read
// "0 gated edits are recorded under that lease, the most recent at 20:32": a timestamp for
// an edit the counter in the same sentence says never happened.
test('a claim-time lease with zero edits names no edit time, because none exists', () => {
  const store = freshStore()
  const maya = addSession(store, 'sess-a', 'Maya')
  addSession(store, 'sess-b', 'Dev')
  createTask(store, { id: 'T-01', title: 'Cart API', area: 'backend', suggestedPaths: ['src/cart.ts'] }, T0)
  claimTask(store, maya.id, 'T-01', T0, newId)
  const lease = ownLease(store.state, maya.id, T0)!
  assert.equal(lease.editCount, 0, 'the claim pre-leased the path without an edit')

  const r = decidePreToolUse(store, [], {
    sessionId: 'sess-b',
    toolName: 'Edit',
    paths: ['src/cart.ts'],
    now: T0 + 5,
    newId,
    leases: 'strict',
  })
  assert.equal(r.decision, 'deny')
  assert.match(r.reason!, /0 gated edits are recorded under it/)
  assert.doesNotMatch(r.reason!, /most recent at/)
  assert.doesNotMatch(r.reason!, /until \d{2}:\d{2}/)
  assert.match(r.reason!, new RegExp(`The lease was granted at ${clock(T0)}`))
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
  decidePreToolUse(store, [], {
    sessionId: 'sess-a',
    toolName: 'Edit',
    paths: ['src/cart.ts'],
    now: T0,
    newId,
    leases: 'strict',
  })
  const r = decidePreToolUse(store, [], {
    sessionId: 'sess-b',
    toolName: 'Edit',
    paths: ['src/cart.ts'],
    now: T0 + 5,
    newId,
    leases: 'strict',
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

  decidePreToolUse(store, [], {
    sessionId: 'sess-a',
    toolName: 'Edit',
    paths: ['src/cart.ts'],
    now: T0,
    newId,
    leases: 'strict',
  })
  const r = decidePreToolUse(store, [], {
    sessionId: 'sess-b',
    toolName: 'Edit',
    paths: ['src/cart.ts'],
    now: T0 + 5,
    newId,
    leases: 'strict',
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
  decidePreToolUse(store, [], {
    sessionId: 'sess-a',
    toolName: 'Edit',
    paths: ['src/cart.ts'],
    now: T0,
    newId,
    leases: 'strict',
  })
  const r = decidePreToolUse(store, [], {
    sessionId: 'sess-b',
    toolName: 'Edit',
    paths: ['src/cart.ts'],
    now: T0 + 5,
    newId,
    leases: 'strict',
  })
  assert.equal(r.decision, 'deny')
  assert.deepEqual(namedTasks(r.reason!), ['T-31', 'T-30'])
})

test('fast path: a deny queues a dashboard overlap_denied notice (§24 flash), deduped per session', () => {
  const store = freshStore()
  addSession(store, 'sess-a', 'Maya')
  addSession(store, 'sess-b', 'Dev')
  decidePreToolUse(store, [], {
    sessionId: 'sess-a',
    toolName: 'Edit',
    paths: ['src/cart.ts'],
    now: T0,
    newId,
    leases: 'strict',
  })
  decidePreToolUse(store, [], {
    sessionId: 'sess-b',
    toolName: 'Edit',
    paths: ['src/cart.ts'],
    now: T0 + 5,
    newId,
    leases: 'strict',
  })

  const denied = store.state.notices.filter((n) => n.toSessionId === 'dashboard' && n.kind === 'overlap_denied')
  assert.equal(denied.length, 1)
  assert.equal(denied[0]?.severity, 'block')
  assert.equal(denied[0]?.relatedSessionId, 'sess-b')
  assert.deepEqual(denied[0]?.relatedPaths, ['src/cart.ts'])
  assert.match(denied[0]!.message, /Denied: Dev's edit to src\/cart\.ts\. The path is leased by Maya's session\./)
  // The denial reason travels in the hook response; the denied agent gets no notice.
  assert.equal(pendingFor(store.state, 'sess-b').length, 0)

  // A rapid repeat deny from the same session replaces the pending notice, it does not stack.
  decidePreToolUse(store, [], {
    sessionId: 'sess-b',
    toolName: 'Edit',
    paths: ['src/cart.ts'],
    now: T0 + 6,
    newId,
    leases: 'strict',
  })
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
  decidePreToolUse(store, [], {
    sessionId: 'sess-a',
    toolName: 'Edit',
    paths: ['api.ts'],
    now: T0,
    newId,
    leases: 'strict',
  })

  const r = decidePreToolUse(store, [], {
    sessionId: 'sess-b',
    toolName: 'Edit',
    paths: ['api.ts'],
    now: T0 + 5,
    newId,
    leases: 'strict',
  })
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
  decidePreToolUse(store, [], {
    sessionId: 'sess-a1',
    toolName: 'Edit',
    paths: ['api/routes.ts'],
    now: T0,
    newId,
    leases: 'strict',
  })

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
    leases: 'strict',
  })
  assert.equal(r.decision, 'allow')
  const lease = Object.values(store.state.leases).find((l) => l.status === 'held')
  assert.equal(lease?.sessionId, 'sess-a2')
  assert.equal(store.state.tasks['T-01']?.claimedBy, 'sess-a2')
  assert.equal(store.state.sessions['sess-a2']?.currentTaskId, 'T-01')
})

test('fast path: unknown session fails open with a board flag', () => {
  const store = freshStore()
  const r = decidePreToolUse(store, [], {
    sessionId: 'ghost',
    toolName: 'Edit',
    paths: ['a.ts'],
    now: T0,
    newId,
    leases: 'strict',
  })
  assert.equal(r.decision, 'allow')
  assert.match(store.state.activity.at(-1)!.text, /unregistered session/)
})

// ---- the escalation ladder (advisory mode, the product default) ----
//
// The strict tests above are the pre-emptive rung, preserved behind --leases strict.
// Three controlled trials produced the default below: 100% of pre-emptively denied
// edits merged cleanly under git, a denial cost ~4x in wall-clock and dollars, and
// the live adjudicator discriminated incompatible from co-located correctly — so a
// cross-clone overlap is allowed and adjudicated, and a deny needs evidence.

function advisoryEdit(store: Store, sessionId: string, path: string, now: number) {
  return decidePreToolUse(store, [], { sessionId, toolName: 'Edit', paths: [path], now, newId, leases: 'advisory' })
}

test('advisory: a cross-clone overlap is allowed, recorded on the blocker lease, and each party is told once', () => {
  const store = freshStore()
  addSession(store, 'sess-a', 'Maya')
  addSession(store, 'sess-b', 'Dev')
  advisoryEdit(store, 'sess-a', 'src/cart.ts', T0)
  const blocker = ownLease(store.state, 'sess-a', T0)!

  const r = advisoryEdit(store, 'sess-b', 'src/cart.ts', T0 + 5)
  assert.equal(r.decision, 'allow')
  assert.deepEqual(r.overlapFirst, { leaseId: blocker.id, holderSessionId: 'sess-a', path: 'src/cart.ts' })
  assert.deepEqual(blocker.overlaps, [
    { sessionId: 'sess-b', humanId: 'dev', firstAt: T0 + 5, lastAt: T0 + 5, editCount: 1 },
  ])
  // The contested path stays with the holder's lease: one lease per path keeps the
  // blocker lookup, the ledger and the snapshot filter reading one record.
  assert.equal(ownLease(store.state, 'sess-b', T0 + 6), null)
  assert.equal(store.state.sessions['sess-b']?.health.state, 'working')
  // No denial record for an allowed overlap: state.denials stays denied-only, so the
  // board, catch-up counts and the DENIALS instrumentation keep their meaning — and
  // the §24 flash zone now only ever fires on evidence-backed denials.
  assert.equal(store.state.denials.length, 0)
  assert.equal(store.state.notices.filter((n) => n.kind === 'overlap_denied').length, 0)
  // One factual info notice to each party.
  const toA = pendingFor(store.state, 'sess-a').filter((n) => /both editing/.test(n.message))
  const toB = pendingFor(store.state, 'sess-b').filter((n) => /both editing/.test(n.message))
  assert.equal(toA.length, 1)
  assert.equal(toB.length, 1)
  assert.match(toB[0]!.message, /Dev's and Maya's sessions are both editing src\/cart\.ts/)
  assert.match(toB[0]!.message, /work lands on its own branch; the merge is where the two meet/)
  assert.doesNotMatch(toB[0]!.message, /\byou\b/i)

  // Repeat edits refresh the entry — lastAt and editCount move — without re-notifying,
  // and carry no overlapFirst, so nothing re-enqueues adjudication for the pair.
  const again = advisoryEdit(store, 'sess-b', 'src/cart.ts', T0 + 9)
  assert.equal(again.decision, 'allow')
  assert.equal(again.overlapFirst, undefined)
  assert.deepEqual(blocker.overlaps, [
    { sessionId: 'sess-b', humanId: 'dev', firstAt: T0 + 5, lastAt: T0 + 9, editCount: 2 },
  ])
  assert.equal(pendingFor(store.state, 'sess-b').filter((n) => /both editing/.test(n.message)).length, 1)
  assert.equal(pendingFor(store.state, 'sess-a').filter((n) => /both editing/.test(n.message)).length, 1)
})

test('advisory: an incompatible verdict on the pair escalates the next edit to a deny that cites the verdict', () => {
  const store = freshStore()
  addSession(store, 'sess-a', 'Maya')
  addSession(store, 'sess-b', 'Dev')
  advisoryEdit(store, 'sess-a', 'src/cart.ts', T0)
  const blocker = ownLease(store.state, 'sess-a', T0)!
  advisoryEdit(store, 'sess-b', 'src/cart.ts', T0 + 5)

  // What slowpath/adjudicate.ts lands on the holder's live lease for the judged pair.
  store.mutate('lease.overlapVerdict', { leaseId: blocker.id, sessionId: 'sess-b', verdict: 'incompatible' }, T0 + 10)

  const denied = advisoryEdit(store, 'sess-b', 'src/cart.ts', T0 + 11)
  assert.equal(denied.decision, 'deny')
  assert.equal(denied.blockedBy, 'sess-a')
  assert.match(denied.reason!, /^src\/cart\.ts is held by Maya's session on Maya-mbp\./)
  assert.match(denied.reason!, /adjudicated incompatible/)
  assert.match(denied.reason!, /stays with the holder's session until that lease releases/)
  assert.match(denied.reason!, /it lapses at \d{2}:\d{2} if no further edit refreshes it/)
  assert.doesNotMatch(denied.reason!, /\byou\b/i)
  assert.equal(store.state.sessions['sess-b']?.health.state, 'replanning')

  // Evidence-backed, so the real denial bookkeeping fires: a record and the §24 flash.
  assert.equal(store.state.denials.length, 1)
  assert.equal(store.state.denials[0]!.deniedSessionId, 'sess-b')
  assert.equal(store.state.denials[0]!.holderSessionId, 'sess-a')
  const flash = store.state.notices.filter((n) => n.toSessionId === 'dashboard' && n.kind === 'overlap_denied')
  assert.equal(flash.length, 1)
  assert.match(flash[0]!.message, /the recorded intents were adjudicated incompatible/)

  // Escalation is per (lease, session) pair: a third session with no verdict is allowed.
  addSession(store, 'sess-c', 'Eve')
  assert.equal(advisoryEdit(store, 'sess-c', 'src/cart.ts', T0 + 12).decision, 'allow')
})

test('advisory: a co_located verdict never blocks', () => {
  const store = freshStore()
  addSession(store, 'sess-a', 'Maya')
  addSession(store, 'sess-b', 'Dev')
  advisoryEdit(store, 'sess-a', 'src/cart.ts', T0)
  const blocker = ownLease(store.state, 'sess-a', T0)!
  advisoryEdit(store, 'sess-b', 'src/cart.ts', T0 + 5)
  store.mutate('lease.overlapVerdict', { leaseId: blocker.id, sessionId: 'sess-b', verdict: 'co_located' }, T0 + 10)

  const r = advisoryEdit(store, 'sess-b', 'src/cart.ts', T0 + 11)
  assert.equal(r.decision, 'allow')
  assert.equal(r.overlapFirst, undefined, 'a judged pair is not a first overlap')
  assert.equal(store.state.denials.length, 0)
  // The refresh keeps the verdict: an entry is judged once, then only its clock moves.
  assert.deepEqual(blocker.overlaps, [
    { sessionId: 'sess-b', humanId: 'dev', firstAt: T0 + 5, lastAt: T0 + 11, editCount: 2, verdict: 'co_located' },
  ])
})

test('advisory: a recent merge conflict on the path denies within HEAT_TTL_MS and lapses after', () => {
  const store = freshStore()
  addSession(store, 'sess-a', 'Maya')
  addSession(store, 'sess-b', 'Dev')
  advisoryEdit(store, 'sess-a', 'src/cart.ts', T0)
  const blocker = ownLease(store.state, 'sess-a', T0)!
  store.mutate('path.heat', { path: 'src/cart.ts', at: T0 + 1 }, T0 + 1)

  const hot = advisoryEdit(store, 'sess-b', 'src/cart.ts', T0 + 1_000)
  assert.equal(hot.decision, 'deny')
  assert.match(hot.reason!, new RegExp(`A merge onto switchboard/live conflicted on src/cart\\.ts at ${clock(T0 + 1)}`))
  assert.match(hot.reason!, /while that conflict is recent/)
  assert.equal(store.state.denials.length, 1, 'a heat denial is evidence-backed and recorded')
  const flash = store.state.notices.filter((n) => n.toSessionId === 'dashboard' && n.kind === 'overlap_denied')
  assert.equal(flash.length, 1)
  assert.match(flash[0]!.message, /a recent merge conflict on the path is recorded/)

  // Past the TTL the conflict is history and the ladder is back to allow-and-adjudicate.
  // The lease has to outlive the window for the check to be reachable at all.
  store.mutate('lease.refresh', { leaseId: blocker.id, expiresAt: T0 + HEAT_TTL_MS + LEASE_TTL_MS }, T0)
  const cooled = advisoryEdit(store, 'sess-b', 'src/cart.ts', T0 + 1 + HEAT_TTL_MS)
  assert.equal(cooled.decision, 'allow')

  // Heat alone gates nothing: an edit to a hot path under no live lease is a plain grant.
  store.mutate('path.heat', { path: 'free.ts', at: T0 }, T0)
  assert.equal(advisoryEdit(store, 'sess-b', 'free.ts', T0 + 5).decision, 'allow')
})

test('the ladder mutations replay deterministically, and unknown targets are silent no-ops', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-ladder-wal-'))
  const walPath = path.join(dir, 'wal.jsonl')
  const wal = new Wal(walPath)
  const store = new Store(emptyState({ ...REPO }), wal)
  const session = addSession(store, 'sess-a', 'Maya')
  addSession(store, 'sess-b', 'Dev')
  const leaseId = ensureLease(store, session, ['a.ts'], 'work', T0, newId())

  store.mutate('lease.overlap', { leaseId, sessionId: 'sess-b', humanId: 'dev', at: T0 + 1 }, T0 + 1)
  store.mutate('lease.overlap', { leaseId, sessionId: 'sess-b', humanId: 'dev', at: T0 + 2 }, T0 + 2)
  store.mutate('lease.overlapVerdict', { leaseId, sessionId: 'sess-b', verdict: 'incompatible' }, T0 + 3)
  store.mutate('path.heat', { path: 'a.ts', at: T0 + 4 }, T0 + 4)
  // Unknown lease or session: silent no-ops, live and on replay alike — a lease can be
  // pruned before an old WAL replays the line, and replay must never throw.
  store.mutate('lease.overlap', { leaseId: 'gone', sessionId: 'sess-b', humanId: 'dev', at: T0 + 5 }, T0 + 5)
  store.mutate('lease.overlapVerdict', { leaseId, sessionId: 'nobody', verdict: 'co_located' }, T0 + 6)
  store.mutate('lease.overlapVerdict', { leaseId: 'gone', sessionId: 'sess-b', verdict: 'co_located' }, T0 + 7)
  wal.close()

  assert.deepEqual(store.state.leases[leaseId]?.overlaps, [
    { sessionId: 'sess-b', humanId: 'dev', firstAt: T0 + 1, lastAt: T0 + 2, editCount: 2, verdict: 'incompatible' },
  ])
  assert.deepEqual({ ...store.state.pathHeat }, { 'a.ts': T0 + 4 })

  const replayed = new Store(emptyState({ ...REPO }), null)
  await replayWal(walPath, (e) => replayed.applyReplay(e))
  assert.equal(replayed.state.rev, store.state.rev)
  assert.deepEqual(replayed.state.leases, store.state.leases)
  assert.deepEqual(replayed.state.pathHeat, store.state.pathHeat)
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
  queueNotice(
    store,
    notice({ kind: 'contract_changed', contractName: 'POST /api/cart', message: 'New shape.' }),
    T0 + 1,
  )
  const pending = pendingFor(store.state, 'sess-a')
  assert.equal(pending.length, 1)
  assert.equal(pending[0]?.message, 'New shape.')
})

test('content-carrying kinds are exempt from dedup: two distinct notes from one sender both queue', () => {
  const store = freshStore()
  // hub_send_note shape: kind 'info' with relatedSessionId = the sender — the key
  // carries no content discriminator, so newest-wins would destroy the first note.
  queueNotice(
    store,
    notice({ kind: 'info', relatedSessionId: 'sess-src', message: 'The auth middleware is frozen.' }),
    T0,
  )
  queueNotice(
    store,
    notice({ kind: 'info', relatedSessionId: 'sess-src', message: 'The db seed script runs before tests.' }),
    T0 + 1,
  )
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
  queueNotice(
    store,
    notice({ kind: 'finding', relatedSessionId: 'sess-src', message: 'The test db needs SEED_URL.' }),
    T0 + 4,
  )
  queueNotice(
    store,
    notice({ kind: 'finding', relatedSessionId: 'sess-src', message: 'The cart fixture assumes no variants.' }),
    T0 + 5,
  )
  assert.equal(pendingFor(store.state, 'sess-a').filter((n) => n.kind === 'finding').length, 2)

  // A literal repeat (same message) still collapses — content joins the key, so
  // idempotent re-emission (e.g. a cached adjudication verdict) never piles up.
  queueNotice(
    store,
    notice({ kind: 'finding', relatedSessionId: 'sess-src', message: 'The test db needs SEED_URL.' }),
    T0 + 6,
  )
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
  assert.match(context!, /^Switchboard: b F/) // blocking notice always gets through, first
  assert.match(context!, /c F/) // then semantic conflict
  assert.match(context!, /additional notice(s)? pending\. hub_get_notices/)
  assert.doesNotMatch(context!, /p F/) // lowest priority dropped whole
  assert.match(store.state.activity.at(-1)!.text, /deferred to hub_get_notices/)
  // Dropped notices stay pullable.
  assert.ok(pendingFor(store.state, 'sess-a').length >= 1)
})

/**
 * The trial audit counted 327 notices queued, 288 replaced and 16 delivered and read
 * it as starvation. It is not: 'dashboard' is a recipient nothing ever drains — the
 * board reads those rows straight out of HubState (board/src/model.ts filters
 * toSessionId === 'dashboard') — so a dashboard row is permanently undelivered and
 * therefore permanently eligible for §17 rule-3 replacement. Every repeat of one key
 * replaces its room copy, which is where the replace volume comes from, while the
 * agent copies are delivered and never replaced. This test pins that reading so the
 * ratio is not re-litigated as a delivery bug.
 */
test('notice accounting: replacement volume is the room copy; agent copies are delivered', () => {
  const store = freshStore()
  addSession(store, 'sess-a', 'Maya')
  addSession(store, 'sess-b', 'Dev')
  for (let i = 0; i < 20; i += 1) {
    toSession(
      store,
      'sess-a',
      {
        id: newId(),
        kind: 'peer_disconnected',
        severity: 'warn',
        message: `Dev's session on Dev-mbp went stale ${i}s ago.`,
        relatedSessionId: 'sess-b',
        at: T0 + i,
      },
      T0 + i,
    )
    // Every notice is drained on the agent's next hook, as a live session's would be.
    drainForSession(store, 'sess-a', T0 + i)
  }
  // Twenty deliveries to the agent, no replacement: a delivered notice is never a
  // dedup candidate, so nothing an agent was told is ever destroyed behind it.
  assert.equal(store.state.notices.filter((n) => n.toSessionId === 'sess-a' && n.delivered).length, 20)
  assert.equal(pendingFor(store.state, 'sess-a').length, 0)
  // One room row survives all twenty: 19 replacements, none of them a lost delivery.
  const room = store.state.notices.filter((n) => n.toSessionId === 'dashboard')
  assert.equal(room.length, 1)
  assert.equal(room[0]!.delivered, false)
  assert.match(room[0]!.message, /went stale 19s ago/, 'newest wins, per §17 rule 3')
})

test('a pile-up over the push budget defers whole notices and delivers them on the next drain', () => {
  const store = freshStore()
  addSession(store, 'sess-a', 'Maya')
  const big = 'F'.repeat(1500) + '.'
  for (const [i, kind] of (['progress', 'sync_event', 'semantic_conflict', 'overlap_denied'] as const).entries()) {
    queueNotice(store, notice({ kind, message: `${kind} ${big}` }), T0 + i)
  }
  const first = drainForSession(store, 'sess-a', T0 + 10)
  assert.ok(first.deliveredIds.length < 4, 'the budget holds some back')
  const held = pendingFor(store.state, 'sess-a')
  assert.ok(held.length > 0)
  const second = drainForSession(store, 'sess-a', T0 + 11)
  assert.equal(second.deliveredIds.length, held.length, 'the next hook delivers what the budget deferred')
  assert.equal(pendingFor(store.state, 'sess-a').length, 0, 'the budget defers; it never discards')
})

// ---- urgency-filtered drains (delivery timing: info waits for a turn boundary) ----

test("an 'urgent' drain delivers block and warn only; info stays queued for the next 'all' drain", () => {
  const store = freshStore()
  queueNotice(store, notice({ kind: 'overlap_denied', severity: 'block', message: 'The edit was denied.' }), T0)
  queueNotice(store, notice({ kind: 'stale_context', severity: 'warn', message: 'The context is stale.' }), T0 + 1)
  queueNotice(store, notice({ kind: 'info', severity: 'info', message: 'An adjudication FYI.' }), T0 + 2)

  const urgent = drainForSession(store, 'sess-a', T0 + 10, 'urgent')
  assert.match(urgent.context!, /The edit was denied\./)
  assert.match(urgent.context!, /The context is stale\./)
  assert.doesNotMatch(urgent.context!, /An adjudication FYI\./, 'severity info waits for a turn boundary')
  assert.equal(urgent.deliveredIds.length, 2, 'deliveredIds marks only what shipped')
  // No pointer line either: the info notice was never a candidate of this drain, so
  // the push is not truncated — and a mid-task pointer would prompt the exact
  // awareness turn the filter removes.
  assert.doesNotMatch(urgent.context!, /additional notice/)

  const held = pendingFor(store.state, 'sess-a')
  assert.equal(held.length, 1)
  assert.equal(held[0]!.severity, 'info')
  assert.equal(held[0]!.delivered, false, 'the waiting info notice is not marked delivered')

  const boundary = drainForSession(store, 'sess-a', T0 + 20, 'all')
  assert.match(boundary.context!, /An adjudication FYI\./)
  assert.equal(boundary.deliveredIds.length, 1)
  assert.equal(pendingFor(store.state, 'sess-a').length, 0, 'the filter defers; it never discards (§17)')
})

test("the budget pointer and priority order hold within the 'urgent' class", () => {
  const store = freshStore()
  const big = 'F'.repeat(1500) + '.'
  // Queued out of priority order on purpose; all three are urgent, only two fit.
  queueNotice(store, notice({ kind: 'agent_error', severity: 'warn', message: `e ${big}` }), T0)
  queueNotice(store, notice({ kind: 'overlap_denied', severity: 'block', message: `b ${big}` }), T0 + 1)
  queueNotice(store, notice({ kind: 'stale_context', severity: 'warn', message: `s ${big}` }), T0 + 2)
  queueNotice(store, notice({ kind: 'info', severity: 'info', message: 'An FYI.' }), T0 + 3)

  const { context, deliveredIds } = drainForSession(store, 'sess-a', T0 + 10, 'urgent')
  assert.ok(context!.length <= PUSH_BUDGET)
  assert.match(context!, /^Switchboard: b F/, 'the blocking notice fills first, same order as an all drain')
  assert.match(context!, /s F/)
  assert.doesNotMatch(context!, /e F/, 'the lowest-priority urgent notice is budget-dropped whole')
  assert.match(
    context!,
    /1 additional notice pending\. hub_get_notices/,
    'the pointer counts budget skips of this drain, not the waiting info',
  )
  assert.doesNotMatch(context!, /An FYI/)
  assert.equal(deliveredIds.length, 2)
  assert.match(store.state.activity.at(-1)!.text, /deferred to hub_get_notices/)

  // The boundary drain picks up both the budget-dropped warn and the waiting info.
  const boundary = drainForSession(store, 'sess-a', T0 + 20, 'all')
  assert.match(boundary.context!, /e F/)
  assert.match(boundary.context!, /An FYI/)
  assert.equal(pendingFor(store.state, 'sess-a').length, 0)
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
  store.mutate(
    'task.update',
    { taskId: 'T-01', patch: { status: 'done', handoffPacket: 'T-01 done: the route accepts variantId.' } },
    T0,
  )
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

const TONE_FORBIDDEN = [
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

/**
 * Every string literal in a file, with comments removed and `${…}` substitutions blanked.
 *
 * Scanning raw file text is what confined the old lint to three filenames: §16's phrases
 * are ordinary English, and the prose in this codebase's comments is full of them
 * ("do not block on a ghost"), so a whole-file scan of src/ fails on explanation rather
 * than on product text. Literals are the product text, so literals are what is scanned —
 * and then the lint no longer has to guess which file a room-facing builder lives in.
 * `${…}` is blanked rather than kept because it holds identifiers, not prose, and a
 * `waitFor(x)` call spliced against its neighbouring words invents phrases nobody wrote.
 */
function stringLiterals(src: string): string[] {
  const out: string[] = []
  let i = 0
  while (i < src.length) {
    const c = src[i]
    if (c === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i += 1
      continue
    }
    if (c === '/' && src[i + 1] === '*') {
      i += 2
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i += 1
      i += 2
      continue
    }
    if (c !== "'" && c !== '"' && c !== '`') {
      i += 1
      continue
    }
    const quote = c
    let j = i + 1
    let buf = ''
    while (j < src.length) {
      if (src[j] === '\\') {
        buf += src[j + 1] ?? ''
        j += 2
        continue
      }
      if (src[j] === quote) break
      if (quote === '`' && src[j] === '$' && src[j + 1] === '{') {
        let depth = 1
        j += 2
        while (j < src.length && depth > 0) {
          if (src[j] === '{') depth += 1
          else if (src[j] === '}') depth -= 1
          j += 1
        }
        buf += ' '
        continue
      }
      buf += src[j]
      j += 1
    }
    out.push(buf)
    i = j + 1
  }
  return out
}

// REGRESSION: the lint walked src/ but only opened files NAMED messages.ts, strings.ts or
// mcp-strings.ts, so §16 held only where someone had already decided to put strings. The
// room-facing builders in sync/reap.ts (reapLanded, reapHeldRed, reapUnfinished) are as
// agent-facing as anything in messages.ts and were checked by nothing. Every .ts under
// src/ is scanned now, so where a builder lives stops being the thing that decides
// whether its wording is checked.
test('agent- and room-facing strings contain no imperatives, no second person, no policy language', () => {
  const srcDir = path.join(import.meta.dirname, '..', 'src')
  const sourceFiles: string[] = []
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith('.ts')) sourceFiles.push(full)
    }
  }
  walk(srcDir)

  const named = (name: string) => sourceFiles.some((f) => path.basename(f) === name)
  assert.ok(named('messages.ts'), 'the walk reached messages.ts')
  assert.ok(named('mcp-strings.ts'), 'the walk reached mcp-strings.ts')
  assert.ok(
    sourceFiles.some((f) => f.endsWith(path.join('sync', 'reap.ts'))),
    'the walk reached sync/reap.ts — the module whose builders the filename-keyed lint missed',
  )
  assert.ok(sourceFiles.length > 20, `expected the whole of src/, walked ${sourceFiles.length} files`)

  for (const file of sourceFiles) {
    for (const literal of stringLiterals(fs.readFileSync(file, 'utf8'))) {
      for (const pattern of TONE_FORBIDDEN) {
        assert.doesNotMatch(
          literal,
          pattern,
          `${path.relative(srcDir, file)} violates §16 (${pattern}): ${JSON.stringify(literal.slice(0, 120))}`,
        )
      }
    }
  }
})

// The lint above is only worth having if it fires. These are the shapes it has to catch
// wherever they live: a template literal broken across lines (how reap.ts builds every
// one of its room lines), a plain quoted string, and an imperative that only appears
// once the pieces of a concatenation are read one at a time.
test('the §16 lint reads string literals, not filenames, and catches a violation in any module', () => {
  const violations = [
    ["`${a}'s session is gone. Please wait for the reaper. ` +\n  `${b} is unchanged.`", /\bplease\b/i],
    ["const detail = 'You must claim scope first.'", /\byou must\b/i],
    ['`The gate said no; ' + "don't retry.`", /\bdon['’]t\b/i],
  ] as const
  for (const [snippet, pattern] of violations) {
    const literals = stringLiterals(snippet)
    assert.ok(
      literals.some((l) => pattern.test(l)),
      `the extractor lost the violation in: ${snippet}`,
    )
    assert.ok(
      TONE_FORBIDDEN.some((p) => p.source === pattern.source),
      'the pattern is one the lint enforces',
    )
  }

  // …and it must not fire on the explanatory prose the codebase is full of, or the lint
  // gets deleted the first time someone writes an honest comment.
  const prose = '// do not block on a ghost; please see §5\nconst id = "lease.refresh"'
  for (const literal of stringLiterals(prose)) {
    for (const pattern of TONE_FORBIDDEN) assert.doesNotMatch(literal, pattern)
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

test('--public-url is normalized, optional, refuses junk loudly, and flags outrank env', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-pubu-'))
  const base = ['--repo', 'file:///tmp/example.git', '--data-dir', dir]

  // Optional: the LAN-only hub carries no public URL at all.
  assert.equal(loadConfig(base).publicUrl, undefined)

  // Normalized: the trailing slash goes, so `${publicUrl}/board` never doubles one.
  assert.equal(loadConfig([...base, '--public-url', 'https://hub.example.com/']).publicUrl, 'https://hub.example.com')
  assert.equal(
    loadConfig([...base, '--public-url', 'http://hub.tail1234.ts.net:7420']).publicUrl,
    'http://hub.tail1234.ts.net:7420',
  )

  // A value that is not a full http(s) base fails the START, not every printed URL
  // and every clone that would have baked it in via `switchboard init --hub`.
  assert.throws(() => loadConfig([...base, '--public-url', 'hub.example.com']), /--public-url/)

  const saved = { ...process.env }
  try {
    process.env.SWITCHBOARD_PUBLIC_URL = 'https://env.example.com'
    assert.equal(loadConfig(base).publicUrl, 'https://env.example.com')
    assert.equal(
      loadConfig([...base, '--public-url', 'https://flag.example.com']).publicUrl,
      'https://flag.example.com',
      'flags outrank env, as everywhere else in this config',
    )
    // A blank env var is unset, not a printed empty base.
    process.env.SWITCHBOARD_PUBLIC_URL = '  '
    assert.equal(loadConfig(base).publicUrl, undefined)
  } finally {
    process.env = saved
  }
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
    '--git-timeout-ms',
    '31000',
    '--git-network-timeout-ms',
    '900000',
    '--git-merge-timeout-ms',
    '120000',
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
    // Junk is refused rather than producing a 0ms ceiling that kills every git call.
    for (const junk of ['soon', '0']) {
      process.env.SWITCHBOARD_GIT_NETWORK_TIMEOUT_MS = junk
      assert.throws(() => loadConfig(base), /^Error: SWITCHBOARD_GIT_NETWORK_TIMEOUT_MS takes/)
    }
    // A blank env var is unset.
    process.env.SWITCHBOARD_GIT_NETWORK_TIMEOUT_MS = ' '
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
