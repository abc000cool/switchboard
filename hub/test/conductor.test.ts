// The conductor (conductor.ts): off unless constructed, dispatches exactly one open,
// unblocked task per Stop to a session with nothing in flight, through the operator
// prompt queue under the literal sender 'conductor'. Covered here: the off default,
// exact prompt text and attribution, every dispatch guard (claimed task, held lease,
// queued human prompt, dependsOn, standing dispatch, re-eligibility after session
// end), pause/resume with attribution, WAL replay (no re-spam after restart, pause
// survives), snapshot/healthz exposure, and the fail-open posture.

import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import { emptyState, Store } from '../src/state.ts'
import { createConductor, taskIdOrder } from '../src/conductor.ts'
import { createHookHandlers } from '../src/http/hooks.ts'
import { registerSession } from '../src/sessions.ts'
import { createTask, claimTask } from '../src/tasks.ts'
import { ensureLease } from '../src/leases.ts'
import { queuePrompt } from '../src/prompts.ts'
import { sanitizeForBoard } from '../src/http/board.ts'
import { restoreSnapshotState } from '../src/storage.ts'
import type { Session, StopBody, WalEntry } from '../src/types.ts'
import type { EventSink } from '../src/wal.ts'

const REPO = { name: 'demo', remote: 'file:///tmp/demo', baseBranch: 'main', liveBranch: 'switchboard/live' }
const T0 = 1_700_000_000_000

let idCounter = 0
const newId = () => `cid-${++idCounter}`

/**
 * A real Store behind the real hook handlers, with the conductor threaded through the
 * same seam index.ts uses. The WAL is an in-memory sink so replay tests can rebuild
 * from the exact entries a run wrote.
 */
function makeHarness(opts: { conductor?: boolean } = {}) {
  const entries: WalEntry[] = []
  const wal: EventSink = { append: (e) => entries.push(e) }
  const store = new Store(emptyState({ ...REPO }), wal)
  let clockNow = T0
  const now = () => clockNow
  const conductor = opts.conductor ? createConductor({ store, now, newId }) : null
  const handlers = createHookHandlers({
    store,
    newId,
    now,
    repoTree: () => [],
    liveTip: () => null,
    enqueue: () => {},
    ...(conductor ? { conductor: { onStop: (sessionId: string, at: number) => conductor.onStop(sessionId, at) } } : {}),
  })
  return {
    store,
    entries,
    handlers,
    conductor,
    setNow: (t: number) => {
      clockNow = t
    },
  }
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

function stopBody(id: string, at = T0): StopBody {
  return { sessionId: id, cloneId: `clone-${id}`, machine: 'mbp', at }
}

function conductorPrompts(store: Store) {
  return store.state.prompts.filter((p) => p.operator === 'conductor')
}

// ---- off by default ----

test('conductor: absent flag means no subsystem — an idle stop over an open board dispatches nothing', () => {
  const h = makeHarness() // no conductor constructed, like a hub without --conductor
  addSession(h.store, 'sess-a', 'Ansh')
  createTask(h.store, { id: 'T-01', title: 'Wire the widget', area: 'backend' }, T0)

  const res = h.handlers.stop(stopBody('sess-a'))

  assert.equal(res.stopBlockReason, undefined)
  assert.equal(h.store.state.prompts.length, 0)
  assert.deepEqual({ ...h.store.state.dispatches }, {})
  // The durable half defaults to unconfigured-and-off; nothing wrote it.
  assert.deepEqual(h.store.state.conductor, { configured: false, enabled: false })
})

// ---- the dispatch itself: one task, exact text, exact sender ----

test('conductor: dispatches exactly one task per stop — smallest id first — with the exact text and sender', () => {
  const h = makeHarness({ conductor: true })
  addSession(h.store, 'sess-a', 'Ansh')
  // Created larger-id-first so ordering is by id, not insertion.
  createTask(h.store, { id: 'T-02', title: 'Paint the shed', area: 'frontend' }, T0)
  createTask(
    h.store,
    { id: 'T-01', title: 'Wire the widget', area: 'backend', suggestedPaths: ['src/a.ts', 'src/b.ts'] },
    T0,
  )

  const res = h.handlers.stop(stopBody('sess-a'))

  const expected =
    `Task T-01 is open and unblocked: Wire the widget. Suggested paths: src/a.ts, src/b.ts. ` +
    `Claim it over MCP (hub_claim_task), do the work, then release with hub_release_scope. ` +
    `If you are mid-something, finish that first — this is the room's task queue speaking, not a human operator.`
  // The dispatch rides THIS stop response (onStop runs before deliverPrompts), and the
  // relay line names the conductor, never an operator.
  assert.equal(res.stopBlockReason, `The conductor suggests: ${expected}`)

  const sent = conductorPrompts(h.store)
  assert.equal(sent.length, 1)
  assert.equal(sent[0]?.operator, 'conductor')
  assert.equal(sent[0]?.text, expected)
  assert.equal(sent[0]?.delivered, true)
  assert.deepEqual({ ...h.store.state.dispatches }, { 'T-01': { sessionId: 'sess-a', at: T0 } })
  // ONE feed line per dispatch, written by queuePrompt with conductor attribution —
  // never "Operator conductor", and never a second entry saying the same thing.
  const dispatchLines = h.store.state.activity.filter((e) => e.text.startsWith('The conductor dispatched '))
  assert.equal(dispatchLines.length, 1)
  assert.equal(dispatchLines[0]?.text, "The conductor dispatched T-01 to Ansh's session.")
  assert.ok(!h.store.state.activity.some((e) => e.text.includes('Operator conductor')))

  // Next boundary: T-01 is suppressed (standing dispatch, target still live), so T-02
  // goes out — and its text carries no Suggested paths clause because it has none.
  const res2 = h.handlers.stop(stopBody('sess-a'))
  assert.equal(
    res2.stopBlockReason,
    `The conductor suggests: Task T-02 is open and unblocked: Paint the shed. ` +
      `Claim it over MCP (hub_claim_task), do the work, then release with hub_release_scope. ` +
      `If you are mid-something, finish that first — this is the room's task queue speaking, not a human operator.`,
  )

  // Third boundary: everything open already has a standing dispatch — silence.
  const res3 = h.handlers.stop(stopBody('sess-a'))
  assert.equal(res3.stopBlockReason, undefined)
  assert.equal(conductorPrompts(h.store).length, 2)
})

// ---- the in-flight guards ----

test('conductor: a session with a claimed in_progress task gets nothing', () => {
  const h = makeHarness({ conductor: true })
  addSession(h.store, 'sess-a', 'Ansh')
  createTask(h.store, { id: 'T-01', title: 'Wire the widget', area: 'backend' }, T0)
  createTask(h.store, { id: 'T-02', title: 'Paint the shed', area: 'frontend' }, T0)
  assert.equal(claimTask(h.store, 'sess-a', 'T-01', T0, newId).ok, true)

  const res = h.handlers.stop(stopBody('sess-a'))

  assert.equal(res.stopBlockReason, undefined)
  assert.equal(conductorPrompts(h.store).length, 0)
})

test('conductor: a session without a prompt channel gets nothing — dispatch is a prompt', () => {
  const h = makeHarness({ conductor: true })
  // A gemini adapter session: real hooks, real stops, but its AfterAgent hook has
  // no injection channel, so its registration declares promptChannel false.
  registerSession(
    h.store,
    {
      sessionId: 'sess-g',
      cloneId: 'clone-sess-g',
      machine: 'gem-mbp',
      humanName: 'Gem',
      cwd: '/repo',
      workBranch: 'switchboard/sess-g',
      baseSha: 'base0',
      agentKind: 'gemini',
      promptChannel: false,
      at: T0,
    },
    T0,
  )
  createTask(h.store, { id: 'T-01', title: 'Wire the widget', area: 'backend' }, T0)

  const res = h.handlers.stop(stopBody('sess-g'))

  assert.equal(res.stopBlockReason, undefined)
  assert.equal(conductorPrompts(h.store).length, 0)
  // The task is untouched and stays eligible for a session that CAN be prompted.
  assert.equal(h.store.state.tasks['T-01']?.status, 'open')
})

test('conductor: a held lease is work in flight — no dispatch', () => {
  const h = makeHarness({ conductor: true })
  const session = addSession(h.store, 'sess-a', 'Ansh')
  createTask(h.store, { id: 'T-01', title: 'Wire the widget', area: 'backend' }, T0)
  ensureLease(h.store, session, ['src/x.ts'], 'poking at x', T0, newId())

  const res = h.handlers.stop(stopBody('sess-a'))

  assert.equal(res.stopBlockReason, undefined)
  assert.equal(conductorPrompts(h.store).length, 0)
})

test('conductor: an undelivered operator prompt outranks it — the human words go out alone', () => {
  const h = makeHarness({ conductor: true })
  addSession(h.store, 'sess-a', 'Ansh')
  createTask(h.store, { id: 'T-01', title: 'Wire the widget', area: 'backend' }, T0)
  assert.equal(queuePrompt(h.store, { sessionId: 'sess-a', text: 'ship it', operator: 'maya', at: T0, newId }).ok, true)

  const res = h.handlers.stop(stopBody('sess-a'))

  assert.equal(res.stopBlockReason, 'Operator maya sent: ship it')
  assert.equal(conductorPrompts(h.store).length, 0)
  assert.deepEqual({ ...h.store.state.dispatches }, {})
})

test('conductor: dependsOn gates dispatch exactly like a claim — unmet deps hold the task, done deps free it', () => {
  const h = makeHarness({ conductor: true })
  addSession(h.store, 'sess-a', 'Ansh')
  addSession(h.store, 'sess-b', 'Maya')
  createTask(h.store, { id: 'T-01', title: 'Wire the widget', area: 'backend' }, T0)
  createTask(h.store, { id: 'T-02', title: 'Paint the shed', area: 'frontend', dependsOn: ['T-01'] }, T0)
  // T-01 is mid-flight in Maya's session, so it is not open — and T-02 is dep-blocked.
  assert.equal(claimTask(h.store, 'sess-b', 'T-01', T0, newId).ok, true)

  const res = h.handlers.stop(stopBody('sess-a'))
  assert.equal(res.stopBlockReason, undefined)
  assert.equal(conductorPrompts(h.store).length, 0)

  // The dep completes; the same boundary now dispatches T-02.
  h.store.mutate('task.update', { taskId: 'T-01', patch: { status: 'done' } }, T0)
  const res2 = h.handlers.stop(stopBody('sess-a'))
  assert.match(res2.stopBlockReason ?? '', /^The conductor suggests: Task T-02 /)
  assert.equal(h.store.state.dispatches['T-02']?.sessionId, 'sess-a')
})

test('conductor: a standing dispatch suppresses every session, and a task dispatched to an ENDED session becomes eligible again', () => {
  const h = makeHarness({ conductor: true })
  addSession(h.store, 'sess-a', 'Ansh')
  addSession(h.store, 'sess-b', 'Maya')
  createTask(h.store, { id: 'T-01', title: 'Wire the widget', area: 'backend' }, T0)

  // Dispatched to Ansh's session.
  assert.match(h.handlers.stop(stopBody('sess-a')).stopBlockReason ?? '', /T-01/)
  // Maya's boundary: T-01 already went to a live session — silence, no re-spam.
  assert.equal(h.handlers.stop(stopBody('sess-b')).stopBlockReason, undefined)
  assert.equal(conductorPrompts(h.store).length, 1)

  // Ansh's session ends without claiming it; the task is fair game again.
  h.handlers.sessionEnd({ sessionId: 'sess-a' })
  const res = h.handlers.stop(stopBody('sess-b'))
  assert.match(res.stopBlockReason ?? '', /^The conductor suggests: Task T-01 /)
  assert.deepEqual(h.store.state.dispatches['T-01'], { sessionId: 'sess-b', at: T0 })
})

// ---- pause / resume ----

test('conductor: pause stops dispatch and resume restores it, both attributed to the operator by name', () => {
  const h = makeHarness({ conductor: true })
  addSession(h.store, 'sess-a', 'Ansh')
  createTask(h.store, { id: 'T-01', title: 'Wire the widget', area: 'backend' }, T0)
  assert.ok(h.conductor)

  assert.deepEqual(h.conductor.setEnabled(false, 'ansh'), { ok: true })
  assert.equal(h.conductor.status(), 'paused')
  assert.ok(h.store.state.activity.some((e) => e.text.includes('Operator ansh paused the conductor')))

  assert.equal(h.handlers.stop(stopBody('sess-a')).stopBlockReason, undefined)
  assert.equal(conductorPrompts(h.store).length, 0)

  assert.deepEqual(h.conductor.setEnabled(true, 'ansh'), { ok: true })
  assert.equal(h.conductor.status(), 'running')
  assert.ok(h.store.state.activity.some((e) => e.text.includes('Operator ansh resumed the conductor')))

  assert.match(h.handlers.stop(stopBody('sess-a')).stopBlockReason ?? '', /T-01/)
})

// ---- restart: the WAL is the memory ----

test('conductor: replaying a WAL with dispatch events does not re-dispatch after restart', () => {
  const h = makeHarness({ conductor: true })
  addSession(h.store, 'sess-a', 'Ansh')
  createTask(h.store, { id: 'T-01', title: 'Wire the widget', area: 'backend' }, T0)
  assert.match(h.handlers.stop(stopBody('sess-a')).stopBlockReason ?? '', /T-01/)

  // The reboot: fresh state, the same log, conductor constructed again by the flag.
  const replayed = new Store(emptyState({ ...REPO }), null)
  for (const entry of h.entries) replayed.applyReplay(entry)
  assert.deepEqual({ ...replayed.state.dispatches }, { 'T-01': { sessionId: 'sess-a', at: T0 } })

  const revived = createConductor({ store: replayed, now: () => T0 + 60_000, newId })
  assert.equal(revived.status(), 'running')
  const before = replayed.state.prompts.length
  revived.onStop('sess-a', T0 + 60_000)
  // The standing dispatch replayed with the log, so the reboot spams nothing.
  assert.equal(replayed.state.prompts.length, before)
})

test('conductor: a pause survives restart — construction re-seeds nothing once configured', () => {
  const h = makeHarness({ conductor: true })
  assert.ok(h.conductor)
  h.conductor.setEnabled(false, 'ansh')

  const replayed = new Store(emptyState({ ...REPO }), null)
  for (const entry of h.entries) replayed.applyReplay(entry)
  const revived = createConductor({ store: replayed, now: () => T0 + 60_000, newId })

  assert.deepEqual(replayed.state.conductor, { configured: true, enabled: false })
  assert.equal(revived.status(), 'paused')
})

// ---- old snapshots and old WALs ----

test('conductor: mutators default the fields when applied against pre-field state', () => {
  // A snapshot written before the fields existed, with a new-hub WAL tail on top: the
  // ??= inside the mutators must carry it, same pattern as state.dropped.
  const store = new Store(emptyState({ ...REPO }), null)
  delete (store.state as Record<string, unknown>)['conductor']
  delete (store.state as Record<string, unknown>)['dispatches']

  store.applyReplay({
    rev: 1,
    at: T0,
    kind: 'conductor.set',
    payload: { configured: true, enabled: true, by: '--conductor', at: T0 },
  })
  store.applyReplay({
    rev: 2,
    at: T0,
    kind: 'conductor.dispatch',
    payload: { taskId: 'T-01', sessionId: 'sess-a', at: T0 },
  })

  assert.deepEqual(store.state.conductor, { configured: true, enabled: true })
  assert.deepEqual({ ...store.state.dispatches }, { 'T-01': { sessionId: 'sess-a', at: T0 } })
})

test('conductor: restoreSnapshotState defaults the fields for snapshots written before them', () => {
  const old = JSON.parse(JSON.stringify(emptyState({ ...REPO }))) as Record<string, unknown>
  delete old['conductor']
  delete old['dispatches']

  const restored = restoreSnapshotState(old, { ...REPO })
  assert.ok(restored)
  assert.deepEqual(restored.conductor, { configured: false, enabled: false })
  assert.deepEqual({ ...restored.dispatches }, {})
})

// ---- exposure: /healthz reads status(), the board snapshot carries the state ----

test('conductor: status() reports the healthz value and the board snapshot carries both fields', () => {
  const h = makeHarness({ conductor: true })
  assert.ok(h.conductor)
  addSession(h.store, 'sess-a', 'Ansh')
  createTask(h.store, { id: 'T-01', title: 'Wire the widget', area: 'backend' }, T0)
  h.handlers.stop(stopBody('sess-a'))

  // index.ts healthz threads conductor.status() straight through ('off' when null).
  assert.equal(h.conductor.status(), 'running')
  h.conductor.setEnabled(false, 'ansh')
  assert.equal(h.conductor.status(), 'paused')

  const snapshot = sanitizeForBoard(h.store.state)
  assert.deepEqual(snapshot.conductor, { configured: true, enabled: false })
  assert.deepEqual({ ...snapshot.dispatches }, { 'T-01': { sessionId: 'sess-a', at: T0 } })
})

// ---- failure posture ----

test('conductor: an internal fault is swallowed and logged once — a stop is never disturbed', () => {
  const h = makeHarness({ conductor: true })
  assert.ok(h.conductor)
  addSession(h.store, 'sess-a', 'Ansh')
  // Sabotage the state so the decision throws mid-scan.
  ;(h.store.state as unknown as Record<string, unknown>)['tasks'] = null
  const errors = mock.method(console, 'error', () => {})
  try {
    assert.doesNotThrow(() => h.conductor?.onStop('sess-a', T0))
    assert.doesNotThrow(() => h.conductor?.onStop('sess-a', T0))
    assert.equal(errors.mock.callCount(), 1)
  } finally {
    errors.mock.restore()
  }
})

test('conductor: task ordering is numeric past the id pad — T-99 dispatches before T-100', () => {
  // The hub pads ids to two digits, so plain string order inverts at the 100th task
  // ('T-100' < 'T-99' lexicographically) and the queue would jump.
  assert.ok(taskIdOrder('T-99', 'T-100') < 0)
  assert.ok(taskIdOrder('T-100', 'T-99') > 0)
  assert.ok(taskIdOrder('T-02', 'T-10') < 0)
  assert.equal(taskIdOrder('T-07', 'T-07'), 0)
  // Non-scheme ids fall back to numeric-aware string order rather than throwing.
  assert.ok(taskIdOrder('alpha-2', 'alpha-10') < 0)
})
