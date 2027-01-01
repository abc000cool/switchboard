// Hook-handler semantics over createHookHandlers with stubbed deps: unknown-session
// re-registration flags, pull success/failure divergence bookkeeping, the post-sync
// syncedTip advisory, hub_resync's one-shot pullRequested advisory, clean session-end
// wind-down, and the Bash retro-grant with the no-steal overlap finding.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { emptyState, Store } from '../src/state.ts'
import { createSessionIdentity } from '../src/identity.ts'
import { buildSessionSeed, createHookHandlers } from '../src/http/hooks.ts'
import { registerSession, livenessSweep, GONE_AFTER_MS, STALE_AFTER_MS } from '../src/sessions.ts'
import { createTask, claimTask } from '../src/tasks.ts'
import { ensureLease } from '../src/leases.ts'
import { pendingFor, queueNotice } from '../src/notices.ts'
import type { Notice, PostToolUseBody, Session, SessionStartBody, StopBody } from '../src/types.ts'
import type { CloneAuth } from '../src/http/clone-gate.ts'

const REPO = { name: 'demo', remote: 'file:///tmp/demo', baseBranch: 'main', liveBranch: 'switchboard/live' }
const T0 = 1_500_000_000_000

let idCounter = 0
const newId = () => `hid-${++idCounter}`

function makeHarness(liveTip: string | null = null, leases: 'advisory' | 'strict' = 'strict') {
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
    // Strict unless a test says otherwise: the pre-ladder assertions below are the
    // strict rung's contract, and the advisory tests state their mode.
    leases: () => leases,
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

function addSession(store: Store, id: string, humanName: string, baseSha = 'ba5e000', at = T0): Session {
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
    // Registration returns how the POST identified itself too; these fixtures
    // exercise no MCP surface, so they take the session and drop the rest.
  ).session
}

function wire(id: string): { sessionId: string; cloneId: string; machine: string; at: number } {
  return { sessionId: id, cloneId: `clone-${id}`, machine: 'mbp', at: T0 }
}

/** Queue one notice for a session through the real §17 dedup path. */
function queued(store: Store, toSessionId: string, over: Partial<Notice>): void {
  queueNotice(
    store,
    {
      id: newId(),
      toSessionId,
      kind: 'info',
      severity: 'info',
      message: 'A fact.',
      at: T0,
      delivered: false,
      ...over,
    },
    T0,
  )
}

test('taskCreate refuses the whole task if any dependency is unknown', () => {
  const { handlers, store } = makeHarness()
  handlers.taskCreate({ title: 'Cart API' })
  assert.deepEqual(handlers.taskCreate({ title: 'Cart UI', dependsOn: ['T-01', 'T-99'] }), {
    ok: false,
    detail: 'No task T-99 is on the board.',
  })
  assert.deepEqual(Object.keys(store.state.tasks), ['T-01'])
})

test('taskCreate refuses an unknown area and lists the allowed areas', () => {
  const { handlers, store } = makeHarness()
  for (const area of ['docs', null]) {
    assert.deepEqual(handlers.taskCreate({ title: 'Cart API', area }), {
      ok: false,
      detail: 'Valid task areas are frontend, backend, infra, tests.',
    })
  }
  assert.deepEqual(Object.keys(store.state.tasks), [])
})

test('taskCreate defaults an omitted area to backend and keeps valid dependencies', () => {
  const { handlers, store } = makeHarness()
  handlers.taskCreate({ title: 'Cart API' })
  assert.equal(store.state.tasks['T-01']?.area, 'backend')
  handlers.taskCreate({ title: 'Cart UI', area: 'frontend', dependsOn: ['T-01'] })
  assert.equal(store.state.tasks['T-02']?.area, 'frontend')
  assert.deepEqual(store.state.tasks['T-02']?.dependsOn, ['T-01'])
})

test('taskCreate tidies a path so a claimed task reserves it', () => {
  const h = makeHarness()
  const session = addSession(h.store, 'sess-a', 'Maya')
  const created = h.handlers.taskCreate({ title: 'Add variants', suggestedPaths: ['./api/cart.ts'] })
  assert.equal(created.ok, true)

  const claim = claimTask(h.store, session.id, created.taskId ?? '', T0, newId)
  assert.equal(claim.ok, true)
  assert.deepEqual(claim.ok ? claim.preLeasedPaths : [], ['api/cart.ts'])
})

test('taskCreate drops duplicate spellings of one path', () => {
  const { handlers, store } = makeHarness()
  handlers.taskCreate({ title: 'Add variants', suggestedPaths: ['api/cart.ts', './api/cart.ts', 'api//cart.ts'] })
  assert.deepEqual(store.state.tasks['T-01']?.suggestedPaths, ['api/cart.ts'])
})

test('taskCreate refuses an absolute path and names it', () => {
  const { handlers } = makeHarness()
  assert.deepEqual(handlers.taskCreate({ title: 'Add variants', suggestedPaths: ['/home/me/shop/api/cart.ts'] }), {
    ok: false,
    detail: '/home/me/shop/api/cart.ts is absolute; give a repo-relative path.',
  })
})

test('taskCreate refuses a path that leaves the repository and names it', () => {
  const { handlers } = makeHarness()
  assert.deepEqual(handlers.taskCreate({ title: 'Add variants', suggestedPaths: ['../x.ts'] }), {
    ok: false,
    detail: '../x.ts leaves the repository; give a repo-relative path.',
  })
})

test('taskCreate refuses a path that is the whole repository', () => {
  const { handlers } = makeHarness()
  for (const [raw, shown] of [
    ['.', '.'],
    ['./', './'],
    ['api/..', 'api/..'],
    [' ', 'An empty path'],
  ] as const) {
    assert.deepEqual(handlers.taskCreate({ title: 'Add variants', suggestedPaths: [raw] }), {
      ok: false,
      detail: `${shown} is the whole repository; name the files.`,
    })
  }
})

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

// ---- advisory mode: the allowed first overlap enqueues the same adjudication ----

test('advisory: an allowed first overlap enqueues one adjudication job (editor, holder, path); repeats enqueue none', () => {
  const h = makeHarness(null, 'advisory')
  addSession(h.store, 'sess-a', 'Maya')
  addSession(h.store, 'sess-b', 'Dev')

  h.handlers.preToolUse(platformEdit('sess-a', 'src/cart.ts'))
  h.jobs.length = 0

  const allowed = h.handlers.preToolUse(platformEdit('sess-b', 'src/cart.ts')) as {
    hookSpecificOutput?: { permissionDecision?: string }
  }
  assert.equal(allowed.hookSpecificOutput?.permissionDecision, undefined, 'the overlap edit proceeds')
  const adjudications = h.jobs.filter((j) => j.kind === 'adjudicate')
  assert.equal(adjudications.length, 1, 'the first overlap of the pair is judged once')
  assert.deepEqual(adjudications[0]!.payload, { sessionA: 'sess-b', sessionB: 'sess-a', path: 'src/cart.ts' })
  assert.equal(h.store.state.denials.length, 0, 'an allowed overlap writes no denial record')

  // Repeat edits refresh the overlap entry and enqueue nothing further.
  h.jobs.length = 0
  h.handlers.preToolUse(platformEdit('sess-b', 'src/cart.ts'))
  assert.equal(h.jobs.filter((j) => j.kind === 'adjudicate').length, 0)
})

// ---- snapshot filtering per mode: the L1/L2 tiers deny from this and are dumb on purpose ----

test('the lease snapshot ships every held path in strict mode and only enforceable paths in advisory', () => {
  for (const mode of ['strict', 'advisory'] as const) {
    const h = makeHarness(null, mode)
    const holder = addSession(h.store, 'sess-holder', 'Maya')
    ensureLease(h.store, holder, ['api/routes.ts', 'api/types.ts'], 'cart work', T0, newId())
    const lease = Object.values(h.store.state.leases).find((l) => l.sessionId === holder.id)!

    const bare = h.handlers.stop({ ...wire('sess-holder') }).leaseSnapshot ?? {}
    if (mode === 'strict') {
      assert.deepEqual(Object.keys(bare).sort(), ['api/routes.ts', 'api/types.ts'])
    } else {
      // An unescalated lease is advisory data; the offline tiers never see it, so
      // enforcement policy stays hub-side and the tiers stay dumb.
      assert.deepEqual({ ...bare }, {})
    }

    // Heat escalates exactly the conflicted path, while the window is open.
    h.store.mutate('path.heat', { path: 'api/types.ts', at: T0 }, T0)
    const heated = h.handlers.stop({ ...wire('sess-holder') }).leaseSnapshot ?? {}
    if (mode === 'advisory') {
      assert.deepEqual(Object.keys(heated), ['api/types.ts'])
      assert.equal(heated['api/types.ts']?.humanName, 'Maya')
    } else {
      assert.deepEqual(Object.keys(heated).sort(), ['api/routes.ts', 'api/types.ts'])
    }

    // An incompatible verdict arms the lease FOR THE JUDGED SESSION ONLY. The fast path
    // escalates per pair, and a snapshot that shipped the armed lease to everyone made
    // the offline tier deny a third session's edit that the hub itself allows — the
    // false-denial class the ladder exists to remove, confirmed by repro before this
    // scoping existed.
    addSession(h.store, 'sess-x', 'Dev')
    addSession(h.store, 'sess-eve', 'Eve')
    h.store.mutate('lease.overlap', { leaseId: lease.id, sessionId: 'sess-x', humanId: 'dev', at: T0 + 1 }, T0 + 1)
    h.store.mutate('lease.overlapVerdict', { leaseId: lease.id, sessionId: 'sess-x', verdict: 'incompatible' }, T0 + 2)
    const judged = h.handlers.stop({ ...wire('sess-x') }).leaseSnapshot ?? {}
    const bystander = h.handlers.stop({ ...wire('sess-eve') }).leaseSnapshot ?? {}
    const holderView = h.handlers.stop({ ...wire('sess-holder') }).leaseSnapshot ?? {}
    if (mode === 'advisory') {
      assert.deepEqual(
        Object.keys(judged).sort(),
        ['api/routes.ts', 'api/types.ts'],
        'the judged session sees the whole armed lease',
      )
      assert.deepEqual(
        Object.keys(bystander),
        ['api/types.ts'],
        'a bystander sees only the heat path — its edits are not escalated',
      )
      assert.deepEqual(
        Object.keys(holderView),
        ['api/types.ts'],
        "the verdict names Dev, not the holder; the holder's own lease needs no guard against itself",
      )
    } else {
      for (const view of [judged, bystander, holderView]) {
        assert.deepEqual(Object.keys(view).sort(), ['api/routes.ts', 'api/types.ts'])
      }
      // The viewer's own id still rides its own entries, as before.
      assert.equal(holderView['api/routes.ts']?.sessionId, 'sess-holder')
    }
  }
})

test('a Bash-only collision reaches the overlap ledger and adjudication, once', () => {
  // Bash edits are attributed after the fact, so this pair never passes through the
  // fast path's overlap recording. Without its own wiring the pair stayed unjudged
  // forever: no ledger entry, no adjudication, no possible escalation.
  const h = makeHarness(null, 'advisory')
  const holder = addSession(h.store, 'sess-holder', 'Maya')
  addSession(h.store, 'sess-bash', 'Dev')
  ensureLease(h.store, holder, ['api/routes.ts'], 'cart work', T0, newId())
  const lease = Object.values(h.store.state.leases).find((l) => l.sessionId === holder.id)!

  h.handlers.postToolUse({ ...wire('sess-bash'), toolName: 'Bash', paths: ['api/routes.ts'] } as PostToolUseBody)
  assert.equal(lease.overlaps?.length, 1, 'the collision is on the ledger')
  assert.equal(lease.overlaps?.[0]?.sessionId, 'sess-bash')
  const jobs1 = h.jobs.filter((j) => j.kind === 'adjudicate')
  assert.equal(jobs1.length, 1, 'one adjudication for the pair')

  h.handlers.postToolUse({ ...wire('sess-bash'), toolName: 'Bash', paths: ['api/routes.ts'] } as PostToolUseBody)
  assert.equal(lease.overlaps?.length, 1, 'a repeat refreshes, never duplicates')
  assert.equal(h.jobs.filter((j) => j.kind === 'adjudicate').length, 1, 'and enqueues nothing new')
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

test('three consecutive non-zero Bash exits mark the session erroring, and a success in between resets the streak', () => {
  const h = makeHarness()
  addSession(h.store, 'sess-err', 'Dev')
  const bash = (exitCode: number, command: string) =>
    h.handlers.postToolUse({ ...wire('sess-err'), toolName: 'Bash', paths: [], command, exitCode } as PostToolUseBody)

  bash(2, 'npm test')
  bash(1, 'npm test')
  bash(0, 'echo ok')
  assert.notEqual(h.store.state.sessions['sess-err']!.health?.state, 'erroring')

  bash(1, 'npm test')
  bash(2, 'npm test')
  assert.notEqual(h.store.state.sessions['sess-err']!.health?.state, 'erroring')

  bash(3, 'npm run build')
  assert.equal(h.store.state.sessions['sess-err']!.health?.state, 'erroring')
})

// ---- pull success / failure divergence bookkeeping (§8 recovers) ----

test('stop with pullOk clears the degraded flag and stamps lastPullAt; pullFailed leaves lastPullAt alone', () => {
  const h = makeHarness('71b1111')
  const session = addSession(h.store, 'sess-a', 'Maya', 'ba5e000')
  const registeredPullAt = session.sync.lastPullAt

  h.setNow(T0 + 10_000)
  h.handlers.stop({ ...wire('sess-a'), pullFailed: true } as StopBody)
  assert.equal(h.store.state.sessions['sess-a']!.sync.lastPullOk, false)
  assert.equal(
    h.store.state.sessions['sess-a']!.sync.lastPullAt,
    registeredPullAt,
    'a failed pull never advances lastPullAt',
  )

  h.setNow(T0 + 20_000)
  h.handlers.stop({ ...wire('sess-a'), pullOk: true, baseSha: '71b1111' } as StopBody)
  assert.equal(h.store.state.sessions['sess-a']!.sync.lastPullOk, true, 'one clean pull recovers the lane')
  assert.equal(h.store.state.sessions['sess-a']!.sync.lastPullAt, T0 + 20_000)
})

// ---- syncedTip advisory (post-squash reset marker) ----

test('stop responses carry syncedTip while set; a baseSha equal to the live tip clears it', () => {
  const h = makeHarness('11fe71b')
  addSession(h.store, 'sess-a', 'Maya', 'ba5e000')
  h.store.mutate('session.divergence', { sessionId: 'sess-a', syncedTip: 'branchtip' }, T0)

  const advised = h.handlers.stop({ ...wire('sess-a') } as StopBody)
  assert.equal(advised.pullAdvised, true)
  assert.equal(advised.liveTip, '11fe71b')
  assert.equal(advised.syncedTip, 'branchtip', 'the merged branch tip rides the advisory')

  // The clone reset onto live and now reports the live tip as its base.
  const caughtUp = h.handlers.stop({ ...wire('sess-a'), baseSha: '11fe71b', pullOk: true } as StopBody)
  assert.equal(h.store.state.sessions['sess-a']!.sync.syncedTip, undefined, 'caught up: the marker clears')
  assert.equal(caughtUp.pullAdvised, undefined)
  assert.equal(caughtUp.syncedTip, undefined)
})

// ---- hub_resync's one-shot pullRequested advisory ----

test('pullRequested advises a pull even when baseSha matches the live tip, exactly once', () => {
  const h = makeHarness('71b1111')
  addSession(h.store, 'sess-a', 'Maya', '71b1111') // divergence meter reads zero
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
    baseSha: 'ba5e000',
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
    commit: { sha: 'c1c1c1c', files: ['scripts/gen.ts', 'src/out.ts'], branch: 'switchboard/sess-a' },
    exitCode: 0,
    command: 'node scripts/gen.ts',
  } as PostToolUseBody)
  assert.equal(res.unknownSession, undefined)

  const lease = Object.values(h.store.state.leases).find((l) => l.sessionId === a.id && l.status === 'held')
  assert.ok(lease, 'the sweep created a lease (ensureLease semantics)')
  assert.deepEqual([...lease!.paths].sort(), ['scripts/gen.ts', 'src/out.ts'])
  assert.deepEqual(lease!.commitRange, { from: 'c1c1c1c', to: 'c1c1c1c' }, 'the sweep commit landed on the fresh lease')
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
    commit: { sha: 'c2c2c2c', files: ['shared/config.ts', 'b-own.ts'], branch: 'switchboard/sess-b' },
  } as PostToolUseBody)

  // B leases only the unheld path; A's lease is untouched.
  const leaseB = Object.values(h.store.state.leases).find((l) => l.sessionId === b.id && l.status === 'held')
  assert.ok(leaseB)
  assert.deepEqual(leaseB!.paths, ['b-own.ts'])
  assert.deepEqual(h.store.state.leases[leaseA.id]!.paths, ['shared/config.ts'])
  assert.equal(h.store.state.leases[leaseA.id]!.status, 'held')

  // Both sessions and the dashboard hear the overlap facts. B's copy rides the
  // very hook response that reported the sweep — severity 'warn' clears the
  // mid-task urgency bar (an info notice would wait for the stop). A's copy
  // stays queued for its next hook.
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

// ---- notice delivery timing: info waits for a turn boundary (trial-4 latency cut) ----

test('an info notice queued mid-task waits for the stop; block and warn still ride the mid-task response', () => {
  const h = makeHarness()
  addSession(h.store, 'sess-a', 'Maya')
  queued(h.store, 'sess-a', {
    kind: 'info',
    severity: 'info',
    message: 'The adjudication found the workstreams co-located.',
  })
  queued(h.store, 'sess-a', { kind: 'finding', severity: 'warn', message: 'A Bash sweep overlapped a held path.' })
  queued(h.store, 'sess-a', { kind: 'overlap_denied', severity: 'block', message: 'The edit to api.ts was denied.' })

  const post = h.handlers.postToolUse({ ...wire('sess-a'), toolName: 'Edit', paths: [] } as PostToolUseBody)
  assert.match(String(post.context), /was denied/, 'a block interrupts mid-task')
  assert.match(String(post.context), /Bash sweep overlapped/, 'a warn interrupts mid-task')
  assert.doesNotMatch(
    String(post.context),
    /co-located/,
    'severity info no longer rides a post-tool-use response: trial 4 measured each such delivery costing a reasoning turn of pure latency, so info waits for the turn boundary',
  )

  // A second post-tool-use still withholds it — no amount of mid-task traffic ships info.
  const post2 = h.handlers.postToolUse({ ...wire('sess-a'), toolName: 'Edit', paths: [] } as PostToolUseBody)
  assert.doesNotMatch(String(post2.context ?? ''), /co-located/)

  // The stop IS the boundary: the info notice delivers there, and nothing was dropped.
  const stop = h.handlers.stop({ ...wire('sess-a') } as StopBody)
  assert.match(String(stop.context), /co-located/)
  assert.equal(
    pendingFor(h.store.state, 'sess-a').length,
    0,
    'the boundary drains everything; the filter defers, it never discards (§17)',
  )
})

test('pre-tool-use remains a full drain: its context rides the edit decision, first-overlap FYI included', () => {
  // The fast path queues the advisory first-overlap FYI (severity info) for the very
  // edit this response answers, and that FYI delivering on this same response is
  // pinned by the integration suite — the moment of the edit is what the facts are
  // about, unlike the disconnected PostToolUse deliveries trial 4 measured as noise.
  const h = makeHarness()
  addSession(h.store, 'sess-a', 'Maya')
  queued(h.store, 'sess-a', { kind: 'info', severity: 'info', message: 'An FYI queued between hooks.' })
  const pre = h.handlers.preToolUse(platformEdit('sess-a', 'src/own.ts')) as {
    hookSpecificOutput?: { additionalContext?: string }
  }
  assert.match(pre.hookSpecificOutput?.additionalContext ?? '', /An FYI queued between hooks\./)
})

test('a submitted user prompt is a turn boundary: info queued mid-task delivers there', () => {
  const h = makeHarness()
  addSession(h.store, 'sess-a', 'Maya')
  queued(h.store, 'sess-a', { message: 'The FYI queued mid-task.' })
  const post = h.handlers.postToolUse({ ...wire('sess-a'), toolName: 'Edit', paths: [] } as PostToolUseBody)
  assert.doesNotMatch(String(post.context ?? ''), /FYI queued mid-task/)
  const ups = h.handlers.userPromptSubmit({ session_id: 'sess-a', prompt: 'next task' }) as {
    hookSpecificOutput?: { additionalContext?: string }
  }
  assert.match(ups.hookSpecificOutput?.additionalContext ?? '', /FYI queued mid-task/)
  assert.equal(pendingFor(h.store.state, 'sess-a').length, 0)
})

test('a session that only ever stops still hears everything queued for it', () => {
  const h = makeHarness()
  addSession(h.store, 'sess-a', 'Maya')
  queued(h.store, 'sess-a', { kind: 'info', severity: 'info', message: 'FYI one.' })
  queued(h.store, 'sess-a', { kind: 'finding', severity: 'warn', message: 'A warning fact.' })
  queued(h.store, 'sess-a', { kind: 'info', severity: 'info', message: 'FYI two.' })
  const stop = h.handlers.stop({ ...wire('sess-a') } as StopBody)
  for (const fact of ['FYI one.', 'A warning fact.', 'FYI two.']) {
    assert.ok(String(stop.context).includes(fact), `the stop drain carries "${fact}"`)
  }
  assert.equal(pendingFor(h.store.state, 'sess-a').length, 0)
})

test('an info pile compacts at the boundary, not mid-task; an urgent pile still compacts mid-task', () => {
  const h = makeHarness()
  addSession(h.store, 'sess-a', 'Maya')
  for (let i = 0; i < 5; i += 1) {
    queued(h.store, 'sess-a', { kind: 'info', severity: 'info', message: `Info fact ${i}.` })
  }

  // Mid-task, the pile cannot ship, so it must not trigger compaction either: the
  // compact hold would delay nothing deliverable and the job would run early.
  const post = h.handlers.postToolUse({ ...wire('sess-a'), toolName: 'Edit', paths: [] } as PostToolUseBody)
  assert.equal(
    h.jobs.filter((j) => j.kind === 'compact').length,
    0,
    'a pile that cannot ship mid-task does not compact mid-task',
  )
  assert.doesNotMatch(String(post.context ?? ''), /Info fact/)
  assert.equal(pendingFor(h.store.state, 'sess-a').length, 5)

  // The boundary sees the pile over the threshold: compaction enqueues and delivery
  // holds one hook, exactly as any pile always has (§17).
  const stop1 = h.handlers.stop({ ...wire('sess-a') } as StopBody)
  assert.equal(h.jobs.filter((j) => j.kind === 'compact').length, 1)
  assert.equal(stop1.context, undefined, 'held one hook for the compact job')

  // No compact result within the grace: the next boundary delivers verbatim.
  h.setNow(T0 + 10_000)
  const stop2 = h.handlers.stop({ ...wire('sess-a') } as StopBody)
  for (let i = 0; i < 5; i += 1) {
    assert.match(String(stop2.context), new RegExp(`Info fact ${i}\\.`))
  }
  assert.equal(pendingFor(h.store.state, 'sess-a').length, 0)

  // Five warn notices CAN ship mid-task, so they compact mid-task as before.
  for (let i = 0; i < 5; i += 1) {
    queued(h.store, 'sess-a', { kind: 'finding', severity: 'warn', message: `Warn fact ${i}.` })
  }
  h.handlers.postToolUse({ ...wire('sess-a'), toolName: 'Edit', paths: [] } as PostToolUseBody)
  assert.equal(h.jobs.filter((j) => j.kind === 'compact').length, 2, 'an urgent pile compacts mid-task')
})

// ---- the SessionStart seed is where a session learns its own MCP identity ----

// The token-less MCP path needs a value the caller POSSESSES rather than one it can
// read off the board, and the seed is the only place that value is ever published.
// Each session hears its own and nobody else's — a seed that named a peer's key
// would hand over that peer's whole authority, which is the escalation the key
// exists to close.
/** A hub whose hook handlers carry the real identity, with its own store. */
function keyedHarness(secret = 'hooks-test-secret') {
  const store = new Store(emptyState({ ...REPO }), null)
  const identity = createSessionIdentity(secret, (sessionId) => store.state.sessions[sessionId]?.keyBinding ?? null)
  let clockNow = T0
  const handlers = createHookHandlers({
    store,
    newId,
    now: () => clockNow,
    repoTree: () => [],
    liveTip: () => null,
    enqueue: () => {},
    identity,
  })
  return { store, identity, handlers, setNow: (t: number) => (clockNow = t) }
}

function startBody(sessionId: string): SessionStartBody {
  return {
    sessionId,
    cloneId: `clone-${sessionId}`,
    machine: `${sessionId}-mbp`,
    humanName: 'Dev',
    cwd: '/repo',
    workBranch: `switchboard/${sessionId.slice(0, 8)}`,
    baseSha: 'ba5e000',
    agentKind: 'claude-code',
    at: T0,
  }
}

/**
 * What http/clone-gate.ts hands the handler once a clone token verifies (docs/AUTH.md).
 * The clone id comes from the ENROLMENT, never from the body — these fixtures pass the
 * two separately on purpose, so a test can register a session under one clone and then
 * present another's credential.
 */
function auth(h: ReturnType<typeof keyedHarness>, cloneToken: string, cloneId: string): CloneAuth {
  return { cloneId, machine: `${cloneId}-mbp`, tokenFp: h.identity.fingerprint(cloneToken) }
}

test("the SessionStart seed states this session's own id and key, and no other session's key", () => {
  const h = keyedHarness()
  const peer = addSession(h.store, 'sess-peer', 'Maya')
  h.store.mutate(
    'session.register',
    {
      session: {
        ...(h.store.state.sessions[peer.id] as Session),
        keyBinding: { epoch: 1, tokenFp: h.identity.fingerprint('tok-peer') },
      },
    },
    T0,
  )

  const context = String(
    h.handlers.sessionStart(startBody('sess-joiner'), auth(h, 'tok-joiner', 'clone-sess-joiner')).context,
  )

  assert.ok(context.includes('sess-joiner'), 'the seed states the joining session id')
  assert.ok(context.includes(h.identity.keyFor('sess-joiner') as string), 'the seed states the joining session key')
  assert.match(context, /sessionId and sessionKey arguments/)
  assert.ok(!context.includes(h.identity.keyFor(peer.id) as string), "a peer's key reached another session's seed")

  // Keys are per session, not per hub: one seed is not a master key.
  assert.notEqual(h.identity.keyFor('sess-joiner'), h.identity.keyFor(peer.id))

  // Without a wired identity the seed degrades to the id alone rather than
  // inventing one — a fixture that exercises no MCP surface stays unchanged.
  const bare = createHookHandlers({
    store: h.store,
    newId,
    now: () => T0,
    repoTree: () => [],
    liveTip: () => null,
    enqueue: () => {},
  })
  const bareContext = String(bare.sessionStart(startBody('sess-bare'), auth(h, 'tok-bare', 'clone-bare')).context)
  assert.ok(bareContext.includes('sess-bare'))
  assert.doesNotMatch(bareContext, /session key/)
})

// REGRESSION (audited impersonation, step 2). session-start treats a request naming a
// registered session as a resume. While the key was derived from the session id alone,
// that resume answered with the named session's key — so "a value the caller possesses"
// was really "a value the caller asks for by name", and the whole token-less MCP
// authority came with it. The key derives from the clone token, and is stated only to
// the clone that authenticated with it. http/clone-gate.ts refuses this case with a 403
// before the handler runs; this test holds the handler's own half of the lock.
test('a session-start naming a registered session without its clone token states no key and re-binds nothing', () => {
  const h = keyedHarness()
  const seeded = String(
    h.handlers.sessionStart(startBody('sess-victim'), auth(h, 'tok-victim', 'clone-sess-victim')).context,
  )
  const realKey = h.identity.keyFor('sess-victim') as string
  assert.ok(seeded.includes(realKey), 'the clone that registered the session learns its key')

  for (const [label, identity] of [
    ['no clone identity at all', null],
    ["a clone token of the caller's own", auth(h, 'tok-attacker', 'clone-attacker')],
  ] as const) {
    const context = String(h.handlers.sessionStart(startBody('sess-victim'), identity).context)
    assert.doesNotMatch(context, /session key/, `${label}: the seed stated a key`)
    assert.ok(!context.includes(realKey), `${label}: the seed leaked the session's key`)
    // The seed still reports board state and the session's own id: this endpoint
    // fails open, and naming a session was never the thing being refused.
    assert.match(context, /^Switchboard: Board state at session start:/)
  }

  // The binding is untouched, so the real clone's key is still the same key.
  assert.equal(h.identity.keyFor('sess-victim'), realKey)
  assert.equal(h.store.state.sessions['sess-victim']?.cloneId, 'clone-sess-victim')
})

// REGRESSION (audited impersonation, step 1): the L1 snapshot mapped every held path to
// its holder's SESSION ID — the roster of ids to name in step 2, handed to every other
// clone (and, on the unauthenticated endpoint it was then, to anyone who could reach the
// port). Held paths are peer-visible facts;
// the ids are the credential-adjacent half.
test('the lease snapshot names peers by human and never by session id', () => {
  const h = keyedHarness()
  const holder = addSession(h.store, 'sess-holder', 'Maya')
  ensureLease(h.store, holder, ['api/routes.ts'], 'cart route', T0, newId())

  const joinerView =
    h.handlers.sessionStart(startBody('sess-joiner'), auth(h, 'tok-joiner', 'clone-sess-joiner')).leaseSnapshot ?? {}
  const entry = joinerView['api/routes.ts']
  assert.ok(entry, 'the held path is still reported')
  assert.equal(entry.humanName, 'Maya', "the holder's human is still named")
  assert.equal(entry.sessionId, undefined, "a peer's session id rode the snapshot")
  assert.ok(!JSON.stringify(joinerView).includes('sess-holder'))

  // The viewer's OWN lease still carries its id: the L1 guard tells its own lease
  // from a peer's with it, and the viewer already knows its own id.
  const ownView = h.handlers.stop({ sessionId: 'sess-holder', cloneId: 'clone-sess-holder', machine: 'x', at: T0 })
  assert.equal(ownView.leaseSnapshot?.['api/routes.ts']?.sessionId, 'sess-holder')
})

// REGRESSION (finding 2): a key was unrevocable — the derivation had nothing in it that
// could change — and a gone session could be revived by an unauthenticated POST, which
// re-armed any key that had leaked. The registration epoch is the revocation, and only
// the session's own clone can bring it back.
test('SessionEnd revokes the stated key, and only the clone that holds the token revives the session', () => {
  const h = keyedHarness()
  h.handlers.sessionStart(startBody('sess-a'), auth(h, 'tok-a', 'clone-sess-a'))
  const statedKey = h.identity.keyFor('sess-a') as string
  assert.ok(h.identity.matches('sess-a', statedKey))

  h.handlers.sessionEnd({ sessionId: 'sess-a' })
  assert.equal(h.store.state.sessions['sess-a']?.status, 'gone')
  assert.equal(h.identity.matches('sess-a', statedKey), false, 'a key stated before the end still matched')
  assert.notEqual(h.identity.keyFor('sess-a'), statedKey)

  // Another clone cannot bring the session back, so it cannot re-arm the key.
  h.handlers.sessionStart(startBody('sess-a'), null)
  assert.equal(h.store.state.sessions['sess-a']?.status, 'gone')
  h.handlers.sessionStart(startBody('sess-a'), auth(h, 'tok-attacker', 'clone-attacker'))
  assert.equal(h.store.state.sessions['sess-a']?.status, 'gone')

  // The clone that holds the token resumes it, and hears the new key — not the old one.
  const resumed = String(h.handlers.sessionStart(startBody('sess-a'), auth(h, 'tok-a', 'clone-sess-a')).context)
  assert.equal(h.store.state.sessions['sess-a']?.status, 'active')
  const newKey = h.identity.keyFor('sess-a') as string
  assert.ok(resumed.includes(newKey))
  assert.ok(!resumed.includes(statedKey))
  assert.equal(h.identity.matches('sess-a', statedKey), false)
  assert.ok(h.identity.matches('sess-a', newKey))
})

// The gone path of the liveness sweep is the other end of a registration (§22), and it
// revokes exactly like a clean SessionEnd — an abandoned session's key is not a longer-
// lived key than an ended one's.
test('the gone sweep revokes the session key too', () => {
  const h = keyedHarness()
  h.handlers.sessionStart(startBody('sess-quiet'), auth(h, 'tok-quiet', 'clone-sess-quiet'))
  const statedKey = h.identity.keyFor('sess-quiet') as string
  livenessSweep(h.store, T0 + GONE_AFTER_MS + 1_000, newId)
  livenessSweep(h.store, T0 + GONE_AFTER_MS + 2_000, newId)
  assert.equal(h.store.state.sessions['sess-quiet']?.status, 'gone')
  assert.equal(h.identity.matches('sess-quiet', statedKey), false)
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
    createTask(
      h.store,
      { id: `T-${String(i).padStart(2, '0')}`, title: `Task ${i} ${'x'.repeat(60)}`, area: 'backend' },
      T0,
    )
  }
  for (let i = 0; i < 14; i += 1) {
    addSession(h.store, `sess-${i}`, `Human${i}`)
    h.store.mutate('session.prompt', { sessionId: `sess-${i}`, prompt: `working on area ${i}` }, T0)
  }
  for (let i = 0; i < 20; i += 1) {
    h.store.mutate(
      'contract.upsert',
      {
        contract: {
          id: `c-s-${i}`,
          kind: 'type',
          name: `Settled${i}`,
          definedIn: 'src/t.ts',
          consumedBy: [],
          version: 1,
          lastChangedBy: null,
          lifecycle: 'implemented',
          proposedShape: 's'.repeat(100),
          parties: [],
        },
      },
      T0,
    )
  }
  for (let i = 0; i < 15; i += 1) {
    h.store.mutate(
      'contract.upsert',
      {
        contract: {
          id: `c-p-${i}`,
          kind: 'env_var',
          name: `Proposed${i}`,
          definedIn: '',
          consumedBy: [],
          version: 1,
          lastChangedBy: null,
          lifecycle: 'proposed',
          proposedShape: 'p'.repeat(150),
          settlesAt: T0 + 90_000,
          parties: [],
        },
      },
      T0,
    )
  }

  const seed = buildSessionSeed(seedDeps)
  const openLine = seed.split('\n').find((l) => l.startsWith('Switchboard: Open tasks:'))!
  assert.ok(openLine)
  assert.equal((openLine.match(/T-\d\d/g) ?? []).length, 12, 'open-task list capped at 12 entries')
  assert.match(openLine, /\+8 more open tasks on the board \(hub_get_board\)\./)

  const sessionLines = seed.split('\n').filter((l) => /'s session on /.test(l))
  assert.equal(sessionLines.length, 10, 'session list capped at 10 lines')
  assert.match(seed, /\+4 more sessions on the board \(hub_get_board\)\./)

  const settledLine = seed.split('\n').find((l) => l.startsWith('Switchboard: Settled contracts:'))!
  assert.equal((settledLine.match(/Settled\d+ v1/g) ?? []).length, 15, 'settled list capped at 15 entries')
  assert.match(settledLine, /\+5 more settled contracts on the board \(hub_get_board\)\./)

  const proposalLines = seed.split('\n').filter((l) => /is proposed/.test(l))
  assert.equal(proposalLines.length, 10, 'proposal list capped at 10 lines')
  assert.match(seed, /\+5 more proposed contracts on the board \(hub_get_board\)\./)

  // Boundedness: doubling the board only moves the +N counters, not the seed size.
  for (let i = 21; i <= 60; i += 1) {
    createTask(
      h.store,
      { id: `T-${String(i).padStart(2, '0')}`, title: `Task ${i} ${'x'.repeat(60)}`, area: 'backend' },
      T0,
    )
  }
  for (let i = 20; i < 50; i += 1) {
    h.store.mutate(
      'contract.upsert',
      {
        contract: {
          id: `c-s-${i}`,
          kind: 'type',
          name: `Settled${i}`,
          definedIn: 'src/t.ts',
          consumedBy: [],
          version: 1,
          lastChangedBy: null,
          lifecycle: 'implemented',
          proposedShape: 's'.repeat(100),
          parties: [],
        },
      },
      T0,
    )
  }
  const bigger = buildSessionSeed(seedDeps)
  assert.ok(Math.abs(bigger.length - seed.length) < 20, `seed grew with the board: ${seed.length} -> ${bigger.length}`)
})
