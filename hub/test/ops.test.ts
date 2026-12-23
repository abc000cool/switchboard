// Operator escape hatches (src/ops.ts) and their HTTP surface (POST /v1/ops): the two
// actions a human needs when the automation wedges — force-releasing a session's lease
// and cancelling a task — plus the CONTROL-tier gate (operator token) that
// docs/MULTIPLAYER.md §5 moved them onto. The board key is the view tier and no longer
// reaches them; test/multiplayer.test.ts owns the operator registry itself.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { emptyState, Store } from '../src/state.ts'
import { Wal, replayWal } from '../src/wal.ts'
import { cancelTask, forceReleaseSession } from '../src/ops.ts'
import { capabilityKeyMatches } from '../src/http/capability.ts'
import { createHookHandlers } from '../src/http/hooks.ts'
import { createServer, handleOps, type OpsDeps } from '../src/http/server.ts'
import { registerSession } from '../src/sessions.ts'
import { claimTask, createTask } from '../src/tasks.ts'
import { ensureLease, ownLease } from '../src/leases.ts'
import { pendingFor } from '../src/notices.ts'
import type { Notice, Session } from '../src/types.ts'
import { REFUSING_GATE } from './clone-fixture.ts'

const REPO = { name: 'demo', remote: 'file:///tmp/demo', baseBranch: 'main', liveBranch: 'switchboard/live' }
const T0 = 2_000_000_000_000
const BOARD_KEY = 'ops-test-board-key-9z8y7x'
const OP_TOKEN = 'ops-test-operator-token-1a2b3c'
const OPERATOR = 'ansh'

let idCounter = 0
const newId = () => `oid-${++idCounter}`

function freshStore(wal: Wal | null = null): Store {
  return new Store(emptyState({ ...REPO }), wal)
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

function noticesFor(store: Store, sessionId: string): Notice[] {
  return store.state.notices.filter((n) => n.toSessionId === sessionId)
}

/** A holder mid-task with one waiter's edit deferred behind its lease. */
function wedged(store: Store): { holder: Session; waiter: Session } {
  const holder = addSession(store, 'sess-a', 'Maya')
  const waiter = addSession(store, 'sess-b', 'Dev')
  createTask(store, { id: 'T-01', title: 'Cart API', area: 'backend', suggestedPaths: ['src/cart.ts'] }, T0)
  claimTask(store, holder.id, 'T-01', T0, newId)
  const lease = ownLease(store.state, holder.id, T0)!
  store.mutate(
    'lease.defer',
    { leaseId: lease.id, edit: { sessionId: waiter.id, path: 'src/cart.ts', toolName: 'Edit', at: T0 + 1 } },
    T0 + 1,
  )
  return { holder, waiter }
}

// ---- force release ----

test('force release frees the paths, drains deferred edits, and returns the task to the pool', () => {
  const store = freshStore()
  const { holder, waiter } = wedged(store)
  const leaseId = ownLease(store.state, holder.id, T0)!.id

  const result = forceReleaseSession(store, {
    sessionId: holder.id,
    reason: 'the clone was powered off mid-task',
    operator: OPERATOR,
    at: T0 + 10,
    newId,
  })

  assert.equal(result.ok, true)
  assert.match((result as { detail: string }).detail, /T-01 returned to the open pool/)
  assert.equal(store.state.leases[leaseId]?.status, 'released')
  assert.equal(ownLease(store.state, holder.id, T0 + 10), null, 'the paths are unleased')
  assert.equal(store.state.tasks['T-01']?.status, 'open')
  assert.equal(store.state.tasks['T-01']?.claimedBy, null)
  assert.equal(store.state.sessions[holder.id]?.currentTaskId, null)

  // Exactly like a voluntary release: the waiter's promised sequencing notice fires.
  const sequencing = pendingFor(store.state, waiter.id).filter((n) => n.kind === 'sequencing')
  assert.equal(sequencing.length, 1)
  assert.match(sequencing[0]?.message ?? '', /lease on src\/cart\.ts held by Maya's session has been released/)

  // The affected session hears it as state, with the OPERATOR named and the reason quoted.
  const toHolder = noticesFor(store, holder.id).filter((n) => n.message.includes('released from the board'))
  assert.equal(toHolder.length, 1)
  assert.match(toHolder[0]?.message ?? '', /released from the board by operator ansh\./)
  assert.match(toHolder[0]?.message ?? '', /Reason given: the clone was powered off mid-task\./)
  assert.match(toHolder[0]?.message ?? '', /T-01 \(Cart API\) returned to the open pool\./)
  assert.match(
    toHolder[0]?.message ?? '',
    /1 session with edits queued behind the lease received a sequencing notice\./,
  )

  // …and so does the room, operator named.
  const toRoomCopy = noticesFor(store, waiter.id).filter((n) => n.message.includes('released from the board'))
  assert.equal(toRoomCopy.length, 1)
  assert.match(toRoomCopy[0]?.message ?? '', /held by Maya's session was released from the board by operator ansh/)

  // The activity feed attributes the action to the operator, never to a faceless board.
  const activity = store.state.activity.filter((e) => e.text.includes('force-released'))
  assert.equal(activity.length, 1)
  assert.match(activity[0]?.text ?? '', /^Operator ansh force-released Maya's lease on src\/cart\.ts\./)
  assert.equal(activity[0]?.severity, 'warn')
})

test('force release refuses an unknown session and a session holding nothing', () => {
  const store = freshStore()
  const session = addSession(store, 'sess-a', 'Maya')
  const unknown = forceReleaseSession(store, {
    sessionId: 'nobody',
    reason: 'wedged',
    operator: OPERATOR,
    at: T0,
    newId,
  })
  assert.equal(unknown.ok, false)
  assert.match((unknown as { error: string }).error, /No session nobody is registered/)

  const idle = forceReleaseSession(store, {
    sessionId: session.id,
    reason: 'wedged',
    operator: OPERATOR,
    at: T0,
    newId,
  })
  assert.equal(idle.ok, false)
  assert.match((idle as { error: string }).error, /holds no lease to release/)
  assert.equal(store.state.activity.filter((e) => e.text.includes('force-released')).length, 0)
})

test('a force release survives a restart: the WAL replays it to the same state', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-ops-wal-'))
  const walPath = path.join(dir, 'wal.jsonl')
  const wal = new Wal(walPath)
  const store = freshStore(wal)
  const { holder } = wedged(store)
  forceReleaseSession(store, {
    sessionId: holder.id,
    reason: 'operator cleanup',
    operator: OPERATOR,
    at: T0 + 10,
    newId,
  })
  wal.close()

  const replayed = freshStore(null)
  await replayWal(walPath, (e) => replayed.applyReplay(e))
  assert.equal(replayed.state.tasks['T-01']?.status, 'open')
  assert.equal(
    Object.values(replayed.state.leases).every((l) => l.status !== 'held'),
    true,
  )
  assert.equal(replayed.state.rev, store.state.rev)
})

// ---- cancel task ----

test('cancel returns a claimed task to the open pool, frees its lease, and touches no git', () => {
  const store = freshStore()
  const { holder, waiter } = wedged(store)

  const result = cancelTask(store, {
    taskId: 'T-01',
    reason: 'the requirement was dropped',
    operator: OPERATOR,
    at: T0 + 20,
    newId,
  })
  assert.equal(result.ok, true)
  assert.match((result as { detail: string }).detail, /T-01 returned to the open pool; 1 path\(s\) freed/)

  assert.equal(store.state.tasks['T-01']?.status, 'open')
  assert.equal(store.state.tasks['T-01']?.claimedBy, null)
  assert.equal(store.state.tasks['T-01']?.commitRange, undefined, 'cancelling records no commit range')
  assert.equal(store.state.tasks['T-01']?.liveSha, undefined, 'cancelling claims no merge')
  assert.equal(store.state.syncLog.length, 0, 'cancelling is not a sync event')
  assert.equal(ownLease(store.state, holder.id, T0 + 20), null)

  const sequencing = pendingFor(store.state, waiter.id).filter((n) => n.kind === 'sequencing')
  assert.equal(sequencing.length, 1, 'edits deferred behind the cancelled task still hear the paths free')

  const toClaimant = noticesFor(store, holder.id).filter((n) => n.message.includes('was cancelled from the board'))
  assert.equal(toClaimant.length, 1)
  const message = toClaimant[0]?.message ?? ''
  assert.match(
    message,
    /T-01 \(Cart API\) was cancelled from the board by operator ansh\. Reason given: the requirement was dropped\./,
  )
  assert.match(message, /The task returned to the open pool from Maya's session\./)
  assert.match(message, /Its lease on src\/cart\.ts was released\./)
  assert.match(message, /No branch, commit or merge was changed by the cancellation/)

  assert.equal(noticesFor(store, waiter.id).filter((n) => n.message.includes('cancelled from the board')).length, 1)
  assert.equal(store.state.activity.filter((e) => e.text.startsWith('Operator ansh cancelled T-01')).length, 1)
})

test('cancel refuses an unknown task and a done one, naming the revert control instead', () => {
  const store = freshStore()
  addSession(store, 'sess-a', 'Maya')
  createTask(store, { id: 'T-01', title: 'Cart API', area: 'backend', suggestedPaths: [] }, T0)
  store.mutate('task.update', { taskId: 'T-01', patch: { status: 'done', liveSha: 'abc123' } }, T0)

  const missing = cancelTask(store, { taskId: 'T-99', reason: 'x', operator: OPERATOR, at: T0, newId })
  assert.equal(missing.ok, false)
  assert.match((missing as { error: string }).error, /No task T-99 is on this board/)

  const done = cancelTask(store, { taskId: 'T-01', reason: 'x', operator: OPERATOR, at: T0, newId })
  assert.equal(done.ok, false)
  assert.match((done as { error: string }).error, /is done: its work is on switchboard\/live/)
  assert.match((done as { error: string }).error, /revert control/)
  assert.equal(store.state.tasks['T-01']?.status, 'done', 'a done task is untouched by a refused cancel')
})

test('cancelling an unclaimed task states the facts without inventing a claimant', () => {
  const store = freshStore()
  addSession(store, 'sess-a', 'Maya')
  createTask(store, { id: 'T-07', title: 'Fixtures', area: 'tests', suggestedPaths: [] }, T0)
  const result = cancelTask(store, {
    taskId: 'T-07',
    reason: 'superseded by T-08',
    operator: OPERATOR,
    at: T0 + 5,
    newId,
  })
  assert.equal(result.ok, true)
  const room = noticesFor(store, 'sess-a').filter((n) => n.message.includes('cancelled from the board'))
  assert.equal(room.length, 1)
  assert.match(room[0]?.message ?? '', /The task is in the open pool\./)
  assert.doesNotMatch(room[0]?.message ?? '', /Its lease on/)
})

// ---- validation + the HTTP surface ----

test('handleOps requires a reason and a known kind before any state changes, and passes the operator through', () => {
  const calls: string[] = []
  const ops: OpsDeps = {
    forceRelease: ({ operator }) => {
      calls.push(`force:${operator}`)
      return { ok: true, detail: 'freed' }
    },
    cancelTask: ({ operator }) => {
      calls.push(`cancel:${operator}`)
      return { ok: true, detail: 'cancelled' }
    },
    queuePrompt: () => ({ ok: true, promptId: 'p-1' }),
    cancelResume: () => ({ ok: true, detail: 'cancelling' }),
  }
  assert.equal(handleOps(ops, { kind: 'force_release', sessionId: 's' }, OPERATOR).status, 400)
  assert.equal(handleOps(ops, { kind: 'force_release', reason: '   ' }, OPERATOR).status, 400)
  assert.equal(handleOps(ops, { kind: 'force_release', reason: 'r' }, OPERATOR).status, 400)
  assert.equal(handleOps(ops, { kind: 'cancel_task', reason: 'r' }, OPERATOR).status, 400)
  assert.equal(handleOps(ops, { kind: 'revert', reason: 'r', taskId: 'T-01' }, OPERATOR).status, 400)
  assert.deepEqual(calls, [], 'no action ran for a malformed request')

  assert.equal(handleOps(ops, { kind: 'force_release', reason: 'r', sessionId: 's' }, OPERATOR).status, 200)
  assert.equal(handleOps(ops, { kind: 'cancel_task', reason: 'r', taskId: 'T-01' }, OPERATOR).status, 200)
  assert.deepEqual(calls, ['force:ansh', 'cancel:ansh'], 'the verified operator name reaches the action')

  const refusing: OpsDeps = { ...ops, cancelTask: () => ({ ok: false, error: 'T-01 is done.' }) }
  const refused = handleOps(refusing, { kind: 'cancel_task', reason: 'r', taskId: 'T-01' }, OPERATOR)
  assert.equal(refused.status, 409, 'a refused action is not a 200')
})

test('capabilityKeyMatches gates on the exact key and never on an empty one', () => {
  const url = (k?: string) => new URL(`http://internal/v1/ops${k === undefined ? '' : `?k=${encodeURIComponent(k)}`}`)
  assert.equal(capabilityKeyMatches(url(BOARD_KEY), BOARD_KEY), true)
  assert.equal(capabilityKeyMatches(url('wrong'), BOARD_KEY), false)
  assert.equal(capabilityKeyMatches(url(`${BOARD_KEY}x`), BOARD_KEY), false)
  assert.equal(capabilityKeyMatches(url(), BOARD_KEY), false)
  assert.equal(capabilityKeyMatches(url(''), ''), false, 'a hub with no key matches nothing')
})

test('POST /v1/ops runs both actions behind the operator token; the board key is only the view tier', async () => {
  const store = freshStore()
  const { holder } = wedged(store)
  createTask(store, { id: 'T-02', title: 'Checkout', area: 'backend', suggestedPaths: [] }, T0)

  const hooks = createHookHandlers({
    store,
    newId,
    now: () => T0 + 30,
    repoTree: () => [],
    liveTip: () => null,
    enqueue: () => {},
  })
  const server = createServer({
    hooks,
    health: () => ({
      ok: true,
      instance: 'test',
      clone: true,
      liveBranch: REPO.liveBranch,
      sessions: 2,
      rev: store.state.rev,
      fastPath: hooks.latency(),
      buildGate: { configured: false, commands: 0 },
      model: { provider: 'none', keyOk: null },
      reap: { landed: 0, held: 0, nothing: 0, unfinished: 0 },
      // These fixtures build their hook handlers with no lease mode stated, which is the
      // strict (pre-ladder) fallback — /healthz says the same thing the hooks do.
      leases: 'strict',
      conductor: 'off' as const,
      replay: false,
      webhook: { configured: false, delivered: 0, failed: 0 },
    }),
    control: { boardKey: BOARD_KEY, verifyOperator: (t) => (t === OP_TOKEN ? OPERATOR : null) },
    // No hook endpoint is under test here; the gate refuses everything (docs/AUTH.md).
    cloneGate: REFUSING_GATE,
    ops: {
      forceRelease: ({ sessionId, reason, operator }) =>
        forceReleaseSession(store, { sessionId, reason, operator, at: T0 + 30, newId }),
      cancelTask: ({ taskId, reason, operator }) => cancelTask(store, { taskId, reason, operator, at: T0 + 40, newId }),
      queuePrompt: () => ({ ok: false, error: 'not under test here' }),
      cancelResume: () => ({ ok: false, error: 'not under test here' }),
    },
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  const base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
  const post = (query: string, body: unknown) =>
    fetch(`${base}/v1/ops${query}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })

  try {
    const noToken = await post('', { kind: 'force_release', sessionId: holder.id, reason: 'x' })
    assert.equal(noToken.status, 401)
    assert.equal(store.state.leases[ownLease(store.state, holder.id, T0 + 30)?.id ?? '']?.status, 'held')

    // The MOVED gate (docs/MULTIPLAYER.md §5): the board key used to authorise this
    // endpoint and is now refused — a view-tier caller cannot reach control actions.
    const boardKeyOnly = await post(`?k=${BOARD_KEY}`, { kind: 'force_release', sessionId: holder.id, reason: 'x' })
    assert.equal(boardKeyOnly.status, 401, 'the projector link still drives agents')
    assert.equal(store.state.leases[ownLease(store.state, holder.id, T0 + 30)?.id ?? '']?.status, 'held')

    const badToken = await post('?op=nope', { kind: 'force_release', sessionId: holder.id, reason: 'x' })
    assert.equal(badToken.status, 401)

    const forced = await post(`?op=${OP_TOKEN}`, {
      kind: 'force_release',
      sessionId: holder.id,
      reason: 'the laptop closed mid-task',
    })
    assert.equal(forced.status, 200)
    assert.deepEqual(await forced.json(), {
      ok: true,
      detail: "Released 1 path(s) from Maya's session; 1 sequencing notice(s) queued; T-01 returned to the open pool.",
    })
    assert.equal(store.state.tasks['T-01']?.status, 'open')
    assert.match(
      store.state.activity.find((e) => e.text.includes('force-released'))?.text ?? '',
      /^Operator ansh force-released/,
      'the control action is attributed to the verified operator',
    )

    const cancelled = await post(`?op=${OP_TOKEN}`, { kind: 'cancel_task', taskId: 'T-02', reason: 'descoped' })
    assert.equal(cancelled.status, 200)
    assert.equal(((await cancelled.json()) as { ok: boolean }).ok, true)

    const missing = await post(`?op=${OP_TOKEN}`, { kind: 'cancel_task', taskId: 'T-99', reason: 'descoped' })
    assert.equal(missing.status, 409)
    assert.match(((await missing.json()) as { error: string }).error, /No task T-99/)

    const noReason = await post(`?op=${OP_TOKEN}`, { kind: 'force_release', sessionId: holder.id })
    assert.equal(noReason.status, 400)

    // The endpoint keeps the non-hook CSRF guard: a browser 'simple request' cannot reach it.
    const formPost = await fetch(`${base}/v1/ops?op=${OP_TOKEN}`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ kind: 'cancel_task', taskId: 'T-01', reason: 'x' }),
    })
    assert.equal(formPost.status, 415)

    const wrongMethod = await fetch(`${base}/v1/ops?op=${OP_TOKEN}`)
    assert.equal(wrongMethod.status, 404, 'the operator surface is POST-only')

    const health = (await (await fetch(`${base}/healthz`)).json()) as { fastPath?: { total: number } }
    assert.ok(health.fastPath, '/healthz carries the fast-path latency window')
    assert.equal(typeof health.fastPath.total, 'number')
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test('an agent surface cannot reach the escape hatches: no MCP tool exposes them', () => {
  const mcpSource = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'mcp.ts'), 'utf8')
  assert.doesNotMatch(mcpSource, /force_release|forceRelease|cancelTask|cancel_task/)
  assert.doesNotMatch(mcpSource, /from '\.\/ops\.ts'/)
})

// ---- lease bookkeeping the escape hatches rely on ----

test('force release covers every lease a session holds, not just its newest', () => {
  const store = freshStore()
  const session = addSession(store, 'sess-a', 'Maya')
  ensureLease(store, session, ['src/a.ts'], 'first', T0, newId())
  // A second lease can exist after a reassignment or a claim while one is already held;
  // an escape hatch that frees one of two leaves the session half-wedged.
  store.mutate(
    'lease.create',
    {
      lease: {
        id: 'lease-2',
        sessionId: session.id,
        humanId: session.humanId,
        taskId: null,
        paths: ['src/b.ts'],
        status: 'held',
        grantedAt: T0,
        expiresAt: T0 + 600_000,
        intent: 'second',
        editCount: 1,
        deferredEdits: [],
      },
    },
    T0,
  )
  const result = forceReleaseSession(store, {
    sessionId: session.id,
    reason: 'cleanup',
    operator: OPERATOR,
    at: T0 + 1,
    newId,
  })
  assert.equal(result.ok, true)
  assert.match((result as { detail: string }).detail, /Released 2 path\(s\)/)
  assert.equal(Object.values(store.state.leases).filter((l) => l.status === 'held').length, 0)
})
