// Hook-handler semantics over createHookHandlers with stubbed deps: unknown-session
// re-registration flags, pull success/failure divergence bookkeeping, the post-sync
// syncedTip advisory, hub_resync's one-shot pullRequested advisory, clean session-end
// wind-down, and the Bash retro-grant with the no-steal overlap finding.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { emptyState, Store } from '../src/state.ts'
import { createSessionIdentity } from '../src/identity.ts'
import { buildSessionSeed, createHookHandlers } from '../src/http/hooks.ts'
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
  const jobs: { kind: string; payload: unknown }[] = []
  let clockNow = T0
  const handlers = createHookHandlers({
    store,
    newId,
    now: () => clockNow,
    repoTree: () => [],
    liveTip: () => liveTip,
    enqueue: (job) => jobs.push(job),
  })
  return {
    store,
    handlers,
    jobs,
    setNow: (t: number) => {
      clockNow = t
    },
  }
}

/** Platform-shaped PreToolUse stdin JSON (native http hook dialect). */
function platformEdit(sessionId: string, repoRelPath: string): Record<string, unknown> {
  return {
    session_id: sessionId,
    cwd: '/repo',
    tool_name: 'Edit',
    tool_input: { file_path: `/repo/${repoRelPath}` },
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

// ---- adjudication enqueue on a blocked edit (§2 slow path) ----

test('a denied edit enqueues exactly one adjudication job carrying both session ids and the path', () => {
  const h = makeHarness()
  addSession(h.store, 'sess-a', 'Maya')
  addSession(h.store, 'sess-b', 'Dev')

  // A's silent grant enqueues the semantic sweep only — no collision to adjudicate.
  h.handlers.preToolUse(platformEdit('sess-a', 'src/cart.ts'))
  assert.equal(h.jobs.filter((j) => j.kind === 'adjudicate').length, 0)

  const denied = h.handlers.preToolUse(platformEdit('sess-b', 'src/cart.ts')) as {
    hookSpecificOutput?: { permissionDecision?: string }
  }
  assert.equal(denied.hookSpecificOutput?.permissionDecision, 'deny')

  const adjudications = h.jobs.filter((j) => j.kind === 'adjudicate')
  assert.equal(adjudications.length, 1, 'one denial, one adjudication job')
  // Field names are AdjudicatePayload's: sessionA is the blocked session, sessionB the holder.
  assert.deepEqual(adjudications[0]!.payload, {
    sessionA: 'sess-b',
    sessionB: 'sess-a',
    path: 'src/cart.ts',
  })
})

test('a deferred edit enqueues the same adjudication job; an allowed edit enqueues none', () => {
  const h = makeHarness()
  const a = addSession(h.store, 'sess-a', 'Maya')
  const b = addSession(h.store, 'sess-b', 'Dev')
  createTask(h.store, { id: 'T-01', title: 'API', area: 'backend', suggestedPaths: ['api.ts'] }, T0)
  createTask(h.store, { id: 'T-02', title: 'UI', area: 'frontend', dependsOn: ['T-01'] }, T0)
  h.store.mutate('task.update', { taskId: 'T-01', patch: { status: 'in_progress', claimedBy: a.id } }, T0)
  h.store.mutate('session.task', { sessionId: a.id, taskId: 'T-01' }, T0)
  h.store.mutate('task.update', { taskId: 'T-02', patch: { status: 'in_progress', claimedBy: b.id } }, T0)
  h.store.mutate('session.task', { sessionId: b.id, taskId: 'T-02' }, T0)

  h.handlers.preToolUse(platformEdit('sess-a', 'api.ts'))
  h.jobs.length = 0
  h.handlers.preToolUse(platformEdit('sess-b', 'api.ts')) // coupled tasks → defer

  assert.equal(h.store.state.sessions['sess-b']!.health.state, 'blocked', 'the defer branch ran')
  const adjudications = h.jobs.filter((j) => j.kind === 'adjudicate')
  assert.equal(adjudications.length, 1)
  assert.deepEqual(adjudications[0]!.payload, { sessionA: 'sess-b', sessionB: 'sess-a', path: 'api.ts' })

  // B's own unblocked file: a silent grant, nothing to adjudicate.
  h.jobs.length = 0
  h.handlers.preToolUse(platformEdit('sess-b', 'ui.ts'))
  assert.equal(h.jobs.filter((j) => j.kind === 'adjudicate').length, 0)
})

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

// ---- the SessionStart seed is where a session learns its own MCP identity ----

// The token-less MCP path needs a value the caller POSSESSES rather than one it can
// read off the board, and the seed is the only place that value is ever published.
// Each session hears its own and nobody else's — a seed that named a peer's key
// would hand over that peer's whole authority, which is the escalation the key
// exists to close.
test('the SessionStart seed states this session\'s own id and key, and no other session\'s key', () => {
  const store = new Store(emptyState({ ...REPO }), null)
  const identity = createSessionIdentity('hooks-test-secret')
  const handlers = createHookHandlers({
    store,
    newId,
    now: () => T0,
    repoTree: () => [],
    liveTip: () => null,
    enqueue: () => {},
    sessionKeyFor: identity.keyFor,
  })

  const peer = addSession(store, 'sess-peer', 'Maya')
  const joiner: SessionStartBody = {
    sessionId: 'sess-joiner',
    cloneId: 'clone-joiner',
    machine: 'joiner-mbp',
    humanName: 'Dev',
    cwd: '/repo',
    workBranch: 'switchboard/sess-joi',
    baseSha: 'base0',
    agentKind: 'claude-code',
    at: T0,
  }
  const context = String(handlers.sessionStart(joiner).context)

  assert.ok(context.includes('sess-joiner'), 'the seed states the joining session id')
  assert.ok(context.includes(identity.keyFor('sess-joiner')), 'the seed states the joining session key')
  assert.match(context, /sessionId and sessionKey arguments/)
  assert.ok(!context.includes(identity.keyFor(peer.id)), "a peer's key reached another session's seed")

  // Keys are per session, not per hub: one seed is not a master key.
  assert.notEqual(identity.keyFor('sess-joiner'), identity.keyFor(peer.id))

  // Without a wired key source the seed degrades to the id alone rather than
  // inventing one — a fixture that exercises no MCP surface stays unchanged.
  const bare = createHookHandlers({
    store,
    newId,
    now: () => T0,
    repoTree: () => [],
    liveTip: () => null,
    enqueue: () => {},
  })
  const bareContext = String(bare.sessionStart({ ...joiner, sessionId: 'sess-bare', cloneId: 'clone-bare' }).context)
  assert.ok(bareContext.includes('sess-bare'))
  assert.doesNotMatch(bareContext, /session key/)
})

// ---- SessionStart seed is bounded (context cost, not correctness) ----

test('buildSessionSeed caps every list with factual +N more (hub_get_board) tails and stays bounded', () => {
  const h = makeHarness()
  const seedDeps = {
    store: h.store,
    newId,
    now: () => T0,
    repoTree: () => [],
    liveTip: () => null,
    enqueue: () => {},
  }

  for (let i = 1; i <= 20; i += 1) {
    createTask(h.store, { id: `T-${String(i).padStart(2, '0')}`, title: `Task ${i} ${'x'.repeat(60)}`, area: 'backend' }, T0)
  }
  for (let i = 0; i < 14; i += 1) {
    addSession(h.store, `sess-${i}`, `Human${i}`)
    h.store.mutate('session.prompt', { sessionId: `sess-${i}`, prompt: `working on area ${i}` }, T0)
  }
  for (let i = 0; i < 20; i += 1) {
    h.store.mutate(
      'contract.upsert',
      { contract: { id: `c-s-${i}`, kind: 'type', name: `Settled${i}`, definedIn: 'src/t.ts', consumedBy: [], version: 1, lastChangedBy: null, lifecycle: 'implemented', proposedShape: 's'.repeat(100), parties: [] } },
      T0,
    )
  }
  for (let i = 0; i < 15; i += 1) {
    h.store.mutate(
      'contract.upsert',
      { contract: { id: `c-p-${i}`, kind: 'env_var', name: `Proposed${i}`, definedIn: '', consumedBy: [], version: 1, lastChangedBy: null, lifecycle: 'proposed', proposedShape: 'p'.repeat(150), settlesAt: T0 + 90_000, parties: [] } },
      T0,
    )
  }

  const seed = buildSessionSeed(seedDeps)
  const openLine = seed.split('\n').find((l) => l.startsWith('Open tasks:'))!
  assert.ok(openLine)
  assert.equal((openLine.match(/T-\d\d/g) ?? []).length, 12, 'open-task list capped at 12 entries')
  assert.match(openLine, /\+8 more open tasks on the board \(hub_get_board\)\./)

  const sessionLines = seed.split('\n').filter((l) => /'s session on /.test(l))
  assert.equal(sessionLines.length, 10, 'session list capped at 10 lines')
  assert.match(seed, /\+4 more sessions on the board \(hub_get_board\)\./)

  const settledLine = seed.split('\n').find((l) => l.startsWith('Settled contracts:'))!
  assert.equal((settledLine.match(/Settled\d+ v1/g) ?? []).length, 15, 'settled list capped at 15 entries')
  assert.match(settledLine, /\+5 more settled contracts on the board \(hub_get_board\)\./)

  const proposalLines = seed.split('\n').filter((l) => /is proposed/.test(l))
  assert.equal(proposalLines.length, 10, 'proposal list capped at 10 lines')
  assert.match(seed, /\+5 more proposed contracts on the board \(hub_get_board\)\./)

  // Boundedness: doubling the board only moves the +N counters, not the seed size.
  for (let i = 21; i <= 60; i += 1) {
    createTask(h.store, { id: `T-${String(i).padStart(2, '0')}`, title: `Task ${i} ${'x'.repeat(60)}`, area: 'backend' }, T0)
  }
  for (let i = 20; i < 50; i += 1) {
    h.store.mutate(
      'contract.upsert',
      { contract: { id: `c-s-${i}`, kind: 'type', name: `Settled${i}`, definedIn: 'src/t.ts', consumedBy: [], version: 1, lastChangedBy: null, lifecycle: 'implemented', proposedShape: 's'.repeat(100), parties: [] } },
      T0,
    )
  }
  const bigger = buildSessionSeed(seedDeps)
  assert.ok(Math.abs(bigger.length - seed.length) < 20, `seed grew with the board: ${seed.length} -> ${bigger.length}`)
})
