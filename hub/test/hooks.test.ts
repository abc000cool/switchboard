// Hook-handler semantics over createHookHandlers with stubbed deps: unknown-session
// re-registration flags, pull success/failure divergence bookkeeping, the post-sync
// syncedTip advisory, hub_resync's one-shot pullRequested advisory, clean session-end
// wind-down, and the Bash retro-grant with the no-steal overlap finding.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { emptyState, Store } from '../src/state.ts'
import { createHookHandlers } from '../src/http/hooks.ts'
import { registerSession, livenessSweep, STALE_AFTER_MS } from '../src/sessions.ts'
import { createTask, claimTask } from '../src/tasks.ts'
import { ensureLease } from '../src/leases.ts'
import { pendingFor } from '../src/notices.ts'
import type { PostToolUseBody, Session, SessionStartBody, StopBody } from '../src/types.ts'

const REPO = { name: 'demo', remote: 'file:///tmp/demo', baseBranch: 'main', liveBranch: 'switchboard/live' }
const T0 = 1_500_000_000_000

let idCounter = 0
const newId = () => `hid-${++idCounter}`

function makeHarness(liveTip: string | null = null) {
  const store = new Store(emptyState({ ...REPO }), null)
  let clockNow = T0
  const handlers = createHookHandlers({
    store,
    newId,
    now: () => clockNow,
    repoTree: () => [],
    liveTip: () => liveTip,
    enqueue: () => {},
  })
  return {
    store,
    handlers,
    setNow: (t: number) => {
      clockNow = t
    },
  }
}

function addSession(store: Store, id: string, humanName: string, baseSha = 'base0', at = T0): Session {
  return registerSession(
    store,
    {
      sessionId: id,
      cloneId: `clone-${id}`,
      machine: `${humanName}-mbp`,
      humanName,
      cwd: '/repo',
      workBranch: `switchboard/${id.slice(0, 8)}`,
      baseSha,
      agentKind: 'claude-code',
      at,
    },
    at,
  )
}

function wire(id: string): { sessionId: string; cloneId: string; machine: string; at: number } {
  return { sessionId: id, cloneId: `clone-${id}`, machine: 'mbp', at: T0 }
}

// ---- unknown-session re-registration (missed SessionStart) ----

test('heartbeat and post-tool-use answer unknownSession for an unregistered id; no ghost session is created', () => {
  const h = makeHarness()
  assert.deepEqual(h.handlers.heartbeat({ sessionId: 'ghost' }), { unknownSession: true })
  const post = h.handlers.postToolUse({ ...wire('ghost'), toolName: 'Edit', paths: ['a.ts'] } as PostToolUseBody)
  assert.deepEqual(post, { unknownSession: true })
  assert.deepEqual(Object.keys(h.store.state.sessions), [])
  assert.deepEqual(Object.keys(h.store.state.leases), [])

  addSession(h.store, 'sess-a', 'Maya')
  assert.equal(h.handlers.heartbeat({ sessionId: 'sess-a' }).unknownSession, undefined)
  const known = h.handlers.postToolUse({ ...wire('sess-a'), toolName: 'Edit', paths: [] } as PostToolUseBody)
  assert.equal(known.unknownSession, undefined)
})

// ---- pull success / failure divergence bookkeeping (§8 recovers) ----

test('stop with pullOk clears the degraded flag and stamps lastPullAt; pullFailed leaves lastPullAt alone', () => {
  const h = makeHarness('tip1')
  const session = addSession(h.store, 'sess-a', 'Maya', 'base0')
  const registeredPullAt = session.sync.lastPullAt

  h.setNow(T0 + 10_000)
  h.handlers.stop({ ...wire('sess-a'), pullFailed: true } as StopBody)
  assert.equal(h.store.state.sessions['sess-a']!.sync.lastPullOk, false)
  assert.equal(h.store.state.sessions['sess-a']!.sync.lastPullAt, registeredPullAt, 'a failed pull never advances lastPullAt')

  h.setNow(T0 + 20_000)
  h.handlers.stop({ ...wire('sess-a'), pullOk: true, baseSha: 'tip1' } as StopBody)
  assert.equal(h.store.state.sessions['sess-a']!.sync.lastPullOk, true, 'one clean pull recovers the lane')
  assert.equal(h.store.state.sessions['sess-a']!.sync.lastPullAt, T0 + 20_000)
})

// ---- syncedTip advisory (post-squash reset marker) ----

test('stop responses carry syncedTip while set; a baseSha equal to the live tip clears it', () => {
  const h = makeHarness('livetip')
  addSession(h.store, 'sess-a', 'Maya', 'base0')
  h.store.mutate('session.divergence', { sessionId: 'sess-a', syncedTip: 'branchtip' }, T0)

  const advised = h.handlers.stop({ ...wire('sess-a') } as StopBody)
  assert.equal(advised.pullAdvised, true)
  assert.equal(advised.liveTip, 'livetip')
  assert.equal(advised.syncedTip, 'branchtip', 'the merged branch tip rides the advisory')

  // The clone reset onto live and now reports the live tip as its base.
  const caughtUp = h.handlers.stop({ ...wire('sess-a'), baseSha: 'livetip', pullOk: true } as StopBody)
  assert.equal(h.store.state.sessions['sess-a']!.sync.syncedTip, undefined, 'caught up: the marker clears')
  assert.equal(caughtUp.pullAdvised, undefined)
  assert.equal(caughtUp.syncedTip, undefined)
})

// ---- hub_resync's one-shot pullRequested advisory ----

test('pullRequested advises a pull even when baseSha matches the live tip, exactly once', () => {
  const h = makeHarness('tip1')
  addSession(h.store, 'sess-a', 'Maya', 'tip1') // divergence meter reads zero
  assert.equal(h.handlers.stop({ ...wire('sess-a') } as StopBody).pullAdvised, undefined)

  h.store.mutate('session.divergence', { sessionId: 'sess-a', pullRequested: true }, T0)
  const advised = h.handlers.stop({ ...wire('sess-a') } as StopBody)
  assert.equal(advised.pullAdvised, true, 'the resync advisory fires despite a matching baseSha')
  assert.equal(h.store.state.sessions['sess-a']!.sync.pullRequested, undefined, 'one-shot: consumed by the response')
  assert.equal(h.handlers.stop({ ...wire('sess-a') } as StopBody).pullAdvised, undefined)
})

// ---- clean session end: gone without lease nuking, successor inherits ----

test('sessionEnd marks gone with no peer_disconnected; leases keep their TTL and a successor session inherits them', () => {
  const h = makeHarness()
  const a = addSession(h.store, 'sess-a', 'Maya')
  addSession(h.store, 'sess-b', 'Dev')
  createTask(h.store, { id: 'T-01', title: 'API', area: 'backend', suggestedPaths: ['api.ts'] }, T0)
  const claim = claimTask(h.store, a.id, 'T-01', T0, newId)
  assert.equal(claim.ok, true)
  const lease = Object.values(h.store.state.leases)[0]!

  h.handlers.sessionEnd({ sessionId: 'sess-a' })
  assert.equal(h.store.state.sessions['sess-a']!.status, 'gone')
  // A clean end is not abandonment: one-shot -p sessions end after every prompt.
  // The lease keeps its natural TTL and the task stays claimed.
  assert.equal(h.store.state.leases[lease.id]!.status, 'held')
  assert.equal(h.store.state.tasks['T-01']!.status, 'in_progress')
  assert.match(h.store.state.activity.at(-1)!.text, /session on Maya-mbp ended/)

  // 90+ seconds of silence after a clean end: the sweep never re-enters the
  // stale walk for a gone session, so no disconnect warning fires.
  livenessSweep(h.store, T0 + STALE_AFTER_MS + 5_000, newId)
  assert.equal(h.store.state.sessions['sess-a']!.status, 'gone')
  assert.equal(
    h.store.state.notices.some((n) => n.kind === 'peer_disconnected' && n.relatedSessionId === 'sess-a'),
    false,
    'a clean exit fires no peer_disconnected',
  )

  // The clone's next session takes over the lease and the in-progress task.
  const successor = h.handlers.sessionStart({
    ...wire('sess-a2'),
    cloneId: a.cloneId,
    humanName: 'Maya',
    cwd: '/repo',
    workBranch: 'switchboard/sess-a2',
    baseSha: 'base0',
    agentKind: 'claude-code',
  } as SessionStartBody)
  assert.ok(successor)
  const inherited = h.store.state.leases[lease.id]!
  assert.equal(inherited.sessionId, 'sess-a2')
  assert.equal(inherited.status, 'held')
  assert.equal(h.store.state.tasks['T-01']!.claimedBy, 'sess-a2')
  assert.equal(h.store.state.sessions['sess-a2']!.currentTaskId, 'T-01')
})

// ---- Bash retro-grant (§3): after-the-fact leases, no stealing ----

test('a Bash sweep retro-grants unheld paths to the session lease and records the commit range', () => {
  const h = makeHarness()
  const a = addSession(h.store, 'sess-a', 'Maya')
  assert.equal(Object.keys(h.store.state.leases).length, 0)

  const res = h.handlers.postToolUse({
    ...wire(a.id),
    toolName: 'Bash',
    paths: ['scripts/gen.ts', 'src/out.ts'],
    commit: { sha: 'c1sha', files: ['scripts/gen.ts', 'src/out.ts'], branch: 'switchboard/sess-a' },
    exitCode: 0,
    command: 'node scripts/gen.ts',
  } as PostToolUseBody)
  assert.equal(res.unknownSession, undefined)

  const lease = Object.values(h.store.state.leases).find((l) => l.sessionId === a.id && l.status === 'held')
  assert.ok(lease, 'the sweep created a lease (ensureLease semantics)')
  assert.deepEqual([...lease!.paths].sort(), ['scripts/gen.ts', 'src/out.ts'])
  assert.deepEqual(lease!.commitRange, { from: 'c1sha', to: 'c1sha' }, 'the sweep commit landed on the fresh lease')
})

test('a Bash sweep never steals paths held by another session: overlap becomes a finding to both sides', () => {
  const h = makeHarness()
  const a = addSession(h.store, 'sess-a', 'Maya')
  const b = addSession(h.store, 'sess-b', 'Dev')
  ensureLease(h.store, a, ['shared/config.ts'], 'config work', T0, newId())
  const leaseA = Object.values(h.store.state.leases).find((l) => l.sessionId === a.id)!

  const res = h.handlers.postToolUse({
    ...wire(b.id),
    toolName: 'Bash',
    paths: ['shared/config.ts', 'b-own.ts'],
    commit: { sha: 'c2sha', files: ['shared/config.ts', 'b-own.ts'], branch: 'switchboard/sess-b' },
  } as PostToolUseBody)

  // B leases only the unheld path; A's lease is untouched.
  const leaseB = Object.values(h.store.state.leases).find((l) => l.sessionId === b.id && l.status === 'held')
  assert.ok(leaseB)
  assert.deepEqual(leaseB!.paths, ['b-own.ts'])
  assert.deepEqual(h.store.state.leases[leaseA.id]!.paths, ['shared/config.ts'])
  assert.equal(h.store.state.leases[leaseA.id]!.status, 'held')

  // Both sessions and the dashboard hear the overlap facts. B's copy rides the
  // very hook response that reported the sweep; A's stays queued for its next hook.
  assert.match(String(res.context), /Bash command in Dev's session changed shared\/config\.ts/)
  const toA = pendingFor(h.store.state, a.id).find((n) => n.kind === 'finding')
  const toB = h.store.state.notices.find((n) => n.toSessionId === b.id && n.kind === 'finding')
  assert.ok(toB && toA, 'both sides receive the finding')
  for (const n of [toA!, toB!]) {
    assert.match(n.message, /Bash command in Dev's session changed shared\/config\.ts/)
    assert.match(n.message, /leased by Maya's session/)
    assert.match(n.message, /The lease is unchanged/)
    assert.doesNotMatch(n.message, /\byou\b/i)
  }
  assert.ok(h.store.state.notices.some((n) => n.toSessionId === 'dashboard' && n.kind === 'finding'))
})
