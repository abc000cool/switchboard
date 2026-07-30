// Board serving tests: sanitization (tokens/caches never leave the process),
// key gate on the SSE stream, snapshot frames on store mutation, action
// validation, and the esbuild bundle actually producing board/dist/app.js.
//
// Plus the graph model the board renders from: buildGraph is pure, so the node/edge
// mapping and the layout's determinism are asserted here rather than in a browser.

import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Store, emptyState } from '../src/state.ts'
import { createBoardRoutes, sanitizeForBoard } from '../src/http/board.ts'
import type { BoardDeps, BoardSnapshot } from '../src/http/board.ts'
import type { Contract, HubState, Notice, ScopeLease, Session, Task } from '../src/types.ts'
import {
  CONFLICT_WINDOW_MS,
  buildGraph,
  contractNodeId,
  neighborhood,
  pathNodeId,
  sessionNodeId,
  taskNodeId,
} from '../board/src/graph.ts'
import { DEFAULT_PHYSICS, makeBody, seedPosition, stepLayout } from '../board/src/physics.ts'

const HUB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SECRET_TOKEN = 'SECRET-MACHINE-TOKEN-a1b2c3'
const SECRET_CACHE = 'SECRET-CACHE-VALUE-x9y8'
const BOARD_KEY = 'k-good-board-key'

function makeStore(): Store {
  const store = new Store(
    emptyState({ name: 'demo', remote: 'file:///origin', baseBranch: 'main', liveBranch: 'switchboard/live' }),
    null,
  )
  store.mutate(
    'machineToken.add',
    { token: { token: SECRET_TOKEN, cloneId: 'clone-1', machine: 'mba', createdAt: 1000 } },
    1000,
  )
  store.mutate('cache.set', { cache: 'adjudication', key: 'pair', value: SECRET_CACHE }, 1001)
  return store
}

type Harness = {
  store: Store
  base: string
  server: http.Server
  calls: { resync: string[]; revert: [string, string][]; note: [string, string | undefined][] }
  /** What the stubbed revert action answers next: a SyncResult shape, or an Error to throw. */
  revertResult: { value: { result: string; reason?: string } | Error }
  close: () => Promise<void>
}

function startHarness(): Promise<Harness> {
  const store = makeStore()
  const calls: Harness['calls'] = { resync: [], revert: [], note: [] }
  const revertResult: Harness['revertResult'] = { value: { result: 'green' } }
  const deps: BoardDeps = {
    store,
    boardKey: BOARD_KEY,
    actions: {
      resync: async (sessionId) => {
        calls.resync.push(sessionId)
      },
      revert: async (taskId, reason) => {
        calls.revert.push([taskId, reason])
        if (revertResult.value instanceof Error) throw revertResult.value
        return revertResult.value
      },
      note: (text, toSessionId) => {
        calls.note.push([text, toSessionId])
      },
    },
  }
  const routes = createBoardRoutes(deps)
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (!routes.handle(req, res, url)) {
      res.writeHead(404)
      res.end()
    }
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      resolve({
        store,
        base: `http://127.0.0.1:${port}`,
        server,
        calls,
        revertResult,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections()
            server.close(() => done())
          }),
      })
    })
  })
}

test('sanitizeForBoard omits machineTokens and caches entirely', () => {
  const store = makeStore()
  const serialized = JSON.stringify(sanitizeForBoard(store.state))
  assert.ok(!serialized.includes(SECRET_TOKEN), 'machine token leaked into board payload')
  assert.ok(!serialized.includes(SECRET_CACHE), 'cache value leaked into board payload')
  assert.ok(!serialized.includes('machineTokens'), 'machineTokens key present in board payload')
  assert.ok(!serialized.includes('caches'), 'caches key present in board payload')
  // The rest of the state still flows.
  assert.ok(serialized.includes('"rev"'))
  assert.ok(serialized.includes('switchboard/live'))
})

test('sanitizeForBoard exposes every HubState key except the two omitted ones', () => {
  // Guards the graph's data supply from both directions: a new HubState field reaches the
  // board automatically, and a new credential/cache field has to be omitted deliberately.
  const store = makeStore()
  const stateKeys = Object.keys(store.state).sort()
  const boardKeys = Object.keys(sanitizeForBoard(store.state)).sort()
  assert.deepEqual(
    boardKeys,
    stateKeys.filter((k) => k !== 'machineTokens' && k !== 'caches'),
  )
  assert.ok(stateKeys.includes('machineTokens') && stateKeys.includes('caches'), 'omission targets vanished from HubState')
})

test('stream 401s on a bad key with a plain body', async () => {
  const h = await startHarness()
  try {
    const res = await fetch(`${h.base}/v1/board/stream?k=wrong-key`)
    assert.equal(res.status, 401)
    assert.match(res.headers.get('content-type') ?? '', /text\/plain/)
    const body = await res.text()
    assert.ok(body.length > 0)
    assert.ok(!body.includes(SECRET_TOKEN))
  } finally {
    await h.close()
  }
})

test('actions 401 on a bad key and 400 on a revert without reason', async () => {
  const h = await startHarness()
  try {
    const bad = await fetch(`${h.base}/v1/board/actions?k=nope`, {
      method: 'POST',
      body: JSON.stringify({ kind: 'note', text: 'x' }),
    })
    assert.equal(bad.status, 401)

    const noReason = await fetch(`${h.base}/v1/board/actions?k=${BOARD_KEY}`, {
      method: 'POST',
      body: JSON.stringify({ kind: 'revert', taskId: 'T-01' }),
    })
    assert.equal(noReason.status, 400)
    assert.equal(h.calls.revert.length, 0)

    const blankReason = await fetch(`${h.base}/v1/board/actions?k=${BOARD_KEY}`, {
      method: 'POST',
      body: JSON.stringify({ kind: 'revert', taskId: 'T-01', reason: '   ' }),
    })
    assert.equal(blankReason.status, 400)
    assert.equal(h.calls.revert.length, 0)

    const ok = await fetch(`${h.base}/v1/board/actions?k=${BOARD_KEY}`, {
      method: 'POST',
      body: JSON.stringify({ kind: 'revert', taskId: 'T-01', reason: 'wrong contract shape' }),
    })
    assert.equal(ok.status, 200)
    assert.deepEqual(h.calls.revert, [['T-01', 'wrong contract shape']])

    const note = await fetch(`${h.base}/v1/board/actions?k=${BOARD_KEY}`, {
      method: 'POST',
      body: JSON.stringify({ kind: 'note', text: 'demo starts at 5' }),
    })
    assert.equal(note.status, 200)
    assert.deepEqual(h.calls.note, [['demo starts at 5', undefined]])

    const resync = await fetch(`${h.base}/v1/board/actions?k=${BOARD_KEY}`, {
      method: 'POST',
      body: JSON.stringify({ kind: 'resync', sessionId: 's-1' }),
    })
    assert.equal(resync.status, 200)
    assert.deepEqual(h.calls.resync, ['s-1'])
  } finally {
    await h.close()
  }
})

test('a revert that does not land answers ok:false with the engine reason, never a silent 200 ok:true', async () => {
  const h = await startHarness()
  const postRevert = (taskId: string) =>
    fetch(`${h.base}/v1/board/actions?k=${BOARD_KEY}`, {
      method: 'POST',
      body: JSON.stringify({ kind: 'revert', taskId, reason: 'agent is off the rails' }),
    })
  try {
    // 'error' (bogus/not-done task, fetch/push failure): 409 with the reason.
    h.revertResult.value = { result: 'error', reason: 'T-77 has no synced commits on switchboard/live' }
    const err = await postRevert('T-77')
    assert.equal(err.status, 409)
    const errBody = (await err.json()) as { ok: boolean; error?: string }
    assert.equal(errBody.ok, false)
    assert.equal(errBody.error, 'T-77 has no synced commits on switchboard/live')

    // 'red' (build gate held the revert; its own notices already queued): ok:false.
    h.revertResult.value = { result: 'red' }
    const red = await postRevert('T-01')
    assert.equal(red.status, 200)
    const redBody = (await red.json()) as { ok: boolean; error?: string }
    assert.equal(redBody.ok, false)
    assert.match(redBody.error ?? '', /did not land/)

    // A rejecting revert action still surfaces as a 500.
    h.revertResult.value = new Error('git exploded')
    const thrown = await postRevert('T-01')
    assert.equal(thrown.status, 500)
    const thrownBody = (await thrown.json()) as { ok: boolean; error?: string }
    assert.equal(thrownBody.ok, false)
    assert.equal(thrownBody.error, 'git exploded')

    // 'green' stays ok:true.
    h.revertResult.value = { result: 'green' }
    const ok = await postRevert('T-01')
    assert.equal(ok.status, 200)
    assert.deepEqual(await ok.json(), { ok: true })
  } finally {
    await h.close()
  }
})

test('SSE: snapshot on connect, another after a store mutation, never a token', async () => {
  const h = await startHarness()
  const frames: { at: number; snapshot: { rev: number; activity: { text: string }[] } }[] = []
  let raw = ''

  const req = http.get(`${h.base}/v1/board/stream?k=${BOARD_KEY}`)
  const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
    req.on('response', resolve)
    req.on('error', reject)
  })
  assert.equal(res.statusCode, 200)
  assert.match(res.headers['content-type'] ?? '', /text\/event-stream/)

  const waitFrames = (count: number, timeoutMs: number): Promise<void> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`timed out waiting for ${count} snapshot frames (got ${frames.length})`)),
        timeoutMs,
      )
      const pump = (chunk: Buffer): void => {
        raw += chunk.toString('utf8')
        let sep = raw.indexOf('\n\n')
        while (sep !== -1) {
          const block = raw.slice(0, sep)
          raw = raw.slice(sep + 2)
          const eventLine = block.split('\n').find((l) => l.startsWith('event: '))
          const dataLine = block.split('\n').find((l) => l.startsWith('data: '))
          if (eventLine === 'event: snapshot' && dataLine) {
            frames.push(JSON.parse(dataLine.slice('data: '.length)))
          }
          sep = raw.indexOf('\n\n')
        }
        if (frames.length >= count) {
          clearTimeout(timer)
          res.off('data', pump)
          resolve()
        }
      }
      res.on('data', pump)
    })

  try {
    await waitFrames(1, 2000)
    assert.equal(frames.length, 1)
    assert.ok(typeof frames[0]!.at === 'number')

    h.store.mutate(
      'activity.add',
      { entry: { at: 5000, text: 'TRIGGERED-BY-MUTATION', severity: 'info' } },
      5000,
    )
    await waitFrames(2, 3000)

    const second = frames[1]!
    assert.ok(second.snapshot.activity.some((a) => a.text === 'TRIGGERED-BY-MUTATION'))
    assert.ok(second.snapshot.rev > frames[0]!.snapshot.rev)

    const everything = JSON.stringify(frames)
    assert.ok(!everything.includes(SECRET_TOKEN), 'machine token leaked onto the SSE stream')
    assert.ok(!everything.includes(SECRET_CACHE), 'cache value leaked onto the SSE stream')
  } finally {
    req.destroy()
    await h.close()
  }
})

test('build-board.mjs emits board/dist/app.js and the hub serves it', async () => {
  execFileSync(process.execPath, [path.join(HUB_ROOT, 'scripts', 'build-board.mjs')], {
    cwd: HUB_ROOT,
    stdio: 'pipe',
  })
  const dist = path.join(HUB_ROOT, 'board', 'dist')
  assert.ok(fs.existsSync(path.join(dist, 'app.js')), 'app.js missing from board/dist')
  assert.ok(fs.existsSync(path.join(dist, 'index.html')), 'index.html missing from board/dist')
  assert.ok(fs.existsSync(path.join(dist, 'board.css')), 'board.css missing from board/dist')
  const bundle = fs.readFileSync(path.join(dist, 'app.js'), 'utf8')
  assert.ok(bundle.includes('/v1/board/stream'), 'bundle does not reference the SSE endpoint')

  const h = await startHarness()
  try {
    const page = await fetch(`${h.base}/board`)
    assert.equal(page.status, 200)
    assert.match(page.headers.get('content-type') ?? '', /text\/html/)
    assert.ok((await page.text()).includes('/board/app.js'))

    const js = await fetch(`${h.base}/board/app.js`)
    assert.equal(js.status, 200)
    const css = await fetch(`${h.base}/board/board.css`)
    assert.equal(css.status, 200)
  } finally {
    await h.close()
  }
})

// ---- graph model (board/src/graph.ts) ----

const GNOW = 1_700_000_000_000
const REPO: HubState['repo'] = {
  name: 'demo',
  remote: 'file:///origin',
  baseBranch: 'main',
  liveBranch: 'switchboard/live',
}

function snap(patch: Partial<HubState> = {}): BoardSnapshot {
  return sanitizeForBoard({ ...emptyState(REPO), ...patch })
}

function gSession(id: string, humanName: string, extra: Partial<Session> = {}): Session {
  return {
    id,
    humanId: `h-${id}`,
    humanName,
    machine: `${humanName.toLowerCase()}-box`,
    cloneId: `clone-${id}`,
    agentKind: 'claude-code',
    status: 'active',
    lastSeen: GNOW,
    lastPrompt: '',
    currentTaskId: null,
    color: '#7dd3fc',
    sync: { workBranch: `switchboard/${id}`, baseSha: 'aaa', behindLive: 0, lastPullAt: GNOW, lastPullOk: true },
    health: { state: 'working' },
    ...extra,
  }
}

function gTask(id: string, extra: Partial<Task> = {}): Task {
  return {
    id,
    title: `title ${id}`,
    area: 'backend',
    suggestedPaths: [],
    dependsOn: [],
    status: 'open',
    claimedBy: null,
    ...extra,
  }
}

function gLease(id: string, sessionId: string, paths: string[], extra: Partial<ScopeLease> = {}): ScopeLease {
  return {
    id,
    sessionId,
    humanId: `h-${sessionId}`,
    taskId: null,
    paths,
    status: 'held',
    grantedAt: GNOW - 1000,
    expiresAt: GNOW + 600_000,
    intent: 'wiring the endpoint',
    editCount: 2,
    deferredEdits: [],
    ...extra,
  }
}

function gContract(id: string, extra: Partial<Contract> = {}): Contract {
  return {
    id,
    kind: 'type',
    name: `Shape-${id}`,
    definedIn: 'src/types.ts',
    consumedBy: [],
    version: 1,
    lastChangedBy: null,
    lifecycle: 'agreed',
    parties: [],
    ...extra,
  }
}

function gNotice(extra: Partial<Notice> & Pick<Notice, 'id' | 'kind' | 'toSessionId'>): Notice {
  return {
    severity: 'warn',
    message: 'stated fact',
    at: GNOW,
    delivered: false,
    ...extra,
  }
}

test('buildGraph on a hub with zero sessions yields an empty graph', () => {
  const graph = buildGraph(snap(), GNOW)
  assert.deepEqual(graph.nodes, [])
  assert.deepEqual(graph.edges, [])
})

test('buildGraph maps a session to one node carrying its color, status and a pulse', () => {
  const graph = buildGraph(
    snap({ sessions: { 's-1': gSession('s-1', 'Maya', { color: '#f0abfc', status: 'idle' }) } }),
    GNOW,
  )
  assert.equal(graph.nodes.length, 1)
  const node = graph.nodes[0]!
  assert.equal(node.id, sessionNodeId('s-1'))
  assert.equal(node.kind, 'session')
  assert.equal(node.label, 'Maya')
  assert.equal(node.color, '#f0abfc')
  assert.equal(node.state, 'idle')
  assert.equal(node.badge, 'idle')
  assert.equal(node.pulse, false, 'only an active session pulses')
  assert.equal(node.dim, true)
  assert.equal(node.ghost, false)

  const gone = buildGraph(snap({ sessions: { 's-1': gSession('s-1', 'Maya', { status: 'gone' }) } }), GNOW)
  assert.equal(gone.nodes[0]!.ghost, true)
})

test('a session holding two paths yields a path node and a holds edge per path', () => {
  const graph = buildGraph(
    snap({
      sessions: { 's-1': gSession('s-1', 'Maya', { color: '#f0abfc' }) },
      leases: { 'l-1': gLease('l-1', 's-1', ['src/api/routes.ts', 'src/api/schema.ts']) },
    }),
    GNOW,
  )
  const paths = graph.nodes.filter((n) => n.kind === 'path')
  assert.deepEqual(
    paths.map((n) => n.id).sort(),
    [pathNodeId('src/api/routes.ts'), pathNodeId('src/api/schema.ts')].sort(),
  )
  assert.deepEqual(
    paths.map((n) => n.label).sort(),
    ['api/routes.ts', 'api/schema.ts'],
  )
  for (const p of paths) {
    assert.equal(p.state, 'held')
    assert.equal(p.badge, 'held')
    assert.equal(p.color, '#f0abfc', 'a held path wears its holder’s color')
  }
  const holds = graph.edges.filter((e) => e.kind === 'holds')
  assert.equal(holds.length, 2)
  assert.ok(holds.every((e) => e.source === sessionNodeId('s-1')))

  // An expired lease is not a live hold: the path nodes and edges disappear.
  const later = buildGraph(
    snap({
      sessions: { 's-1': gSession('s-1', 'Maya') },
      leases: { 'l-1': gLease('l-1', 's-1', ['src/api/routes.ts', 'src/api/schema.ts']) },
    }),
    GNOW + 600_001,
  )
  assert.equal(later.nodes.filter((n) => n.kind === 'path').length, 0)
  assert.equal(later.edges.filter((e) => e.kind === 'holds').length, 0)
})

test('dependsOn becomes a directed task edge, and a claim links the claimant with flow while running', () => {
  const graph = buildGraph(
    snap({
      sessions: { 's-1': gSession('s-1', 'Ravi', { color: '#4ade80' }) },
      tasks: {
        'T-01': gTask('T-01', { status: 'done' }),
        'T-02': gTask('T-02', { dependsOn: ['T-01'], status: 'in_progress', claimedBy: 's-1' }),
        'T-03': gTask('T-03', { dependsOn: ['T-99'] }),
      },
    }),
    GNOW,
  )
  const depends = graph.edges.filter((e) => e.kind === 'depends')
  assert.equal(depends.length, 1, 'a dependency on an unknown task is dropped, never dangling')
  assert.equal(depends[0]!.source, taskNodeId('T-01'))
  assert.equal(depends[0]!.target, taskNodeId('T-02'))
  assert.equal(depends[0]!.directed, true)

  const claims = graph.edges.filter((e) => e.kind === 'claims')
  assert.deepEqual(claims.map((e) => [e.source, e.target, e.flow]), [
    [sessionNodeId('s-1'), taskNodeId('T-02'), true],
  ])

  const t2 = graph.nodes.find((n) => n.id === taskNodeId('T-02'))!
  assert.equal(t2.color, '#4ade80', 'a claimed task takes its claimant’s color')
  assert.equal(t2.badge, 'in progress')
  assert.equal(t2.pulse, true)
  const t1 = graph.nodes.find((n) => n.id === taskNodeId('T-01'))!
  assert.equal(t1.badge, 'done')
  assert.equal(t1.dim, true)
})

test('a contract yields define and consume edges to path nodes', () => {
  const graph = buildGraph(
    snap({
      contracts: {
        'c-1': gContract('c-1', {
          name: 'GET /v1/orders',
          kind: 'http_route',
          definedIn: 'src/api/orders.ts',
          consumedBy: ['web/app/orders/page.tsx', 'web/lib/orders.ts'],
          lifecycle: 'proposed',
        }),
      },
    }),
    GNOW,
  )
  const contract = graph.nodes.find((n) => n.kind === 'contract')!
  assert.equal(contract.id, contractNodeId('c-1'))
  assert.equal(contract.label, 'GET /v1/orders')
  assert.equal(contract.badge, 'proposed')
  assert.equal(contract.pulse, true, 'an open proposal pulses on the map')

  const defines = graph.edges.filter((e) => e.kind === 'defines')
  assert.deepEqual(defines.map((e) => [e.source, e.target]), [
    [contractNodeId('c-1'), pathNodeId('src/api/orders.ts')],
  ])
  const consumes = graph.edges.filter((e) => e.kind === 'consumes')
  assert.deepEqual(
    consumes.map((e) => e.target).sort(),
    [pathNodeId('web/app/orders/page.tsx'), pathNodeId('web/lib/orders.ts')].sort(),
  )
  assert.ok(defines.every((e) => e.directed) && consumes.every((e) => e.directed))
  // Every contract path became a node, all free (nobody leases them).
  assert.equal(graph.nodes.filter((n) => n.kind === 'path').length, 3)
  assert.ok(graph.nodes.filter((n) => n.kind === 'path').every((n) => n.state === 'free'))
})

test('a semantic_conflict notice draws one transient conflict edge between the two named sessions', () => {
  const state: Partial<HubState> = {
    sessions: { 's-1': gSession('s-1', 'Maya'), 's-2': gSession('s-2', 'Ravi') },
    notices: [
      gNotice({ id: 'n-1', kind: 'semantic_conflict', toSessionId: 's-2', relatedSessionId: 's-1' }),
      // Same pair, older: collapsed into the one edge rather than drawn twice.
      gNotice({ id: 'n-2', kind: 'semantic_conflict', toSessionId: 's-1', relatedSessionId: 's-2', at: GNOW - 5000 }),
      // Not a conflict kind, and a party the hub does not know: neither draws anything.
      gNotice({ id: 'n-3', kind: 'sync_event', toSessionId: 's-2', relatedSessionId: 's-1' }),
      gNotice({ id: 'n-4', kind: 'semantic_conflict', toSessionId: 's-1', relatedSessionId: 's-gone' }),
    ],
  }
  const graph = buildGraph(snap(state), GNOW)
  const conflicts = graph.edges.filter((e) => e.kind === 'conflict')
  assert.equal(conflicts.length, 1)
  assert.equal(conflicts[0]!.source, sessionNodeId('s-1'))
  assert.equal(conflicts[0]!.target, sessionNodeId('s-2'))
  assert.equal(conflicts[0]!.flow, true)

  // Transient: past the window the edge is gone while everything else stays.
  const settled = buildGraph(snap(state), GNOW + CONFLICT_WINDOW_MS + 1)
  assert.equal(settled.edges.filter((e) => e.kind === 'conflict').length, 0)
  assert.equal(settled.nodes.length, 2)
})

test('an overlap_denied notice resolves its second party from the lease on the denied path', () => {
  // fastpath.ts addresses the denial to the dashboard and names only the denied session;
  // the holder is whoever leases the path it names.
  const graph = buildGraph(
    snap({
      sessions: { 's-1': gSession('s-1', 'Maya'), 's-2': gSession('s-2', 'Ravi') },
      leases: { 'l-1': gLease('l-1', 's-1', ['src/api/routes.ts']) },
      notices: [
        gNotice({
          id: 'n-1',
          kind: 'overlap_denied',
          toSessionId: 'dashboard',
          severity: 'block',
          relatedSessionId: 's-2',
          relatedPaths: ['src/api/routes.ts'],
        }),
      ],
    }),
    GNOW,
  )
  const conflicts = graph.edges.filter((e) => e.kind === 'conflict')
  assert.equal(conflicts.length, 1)
  assert.deepEqual(
    [conflicts[0]!.source, conflicts[0]!.target],
    [sessionNodeId('s-1'), sessionNodeId('s-2')],
  )
})

test('neighborhood is the focus set: the node plus everything one edge away', () => {
  const graph = buildGraph(
    snap({
      sessions: { 's-1': gSession('s-1', 'Maya') },
      leases: { 'l-1': gLease('l-1', 's-1', ['src/a.ts']) },
      tasks: { 'T-01': gTask('T-01', { claimedBy: 's-1', status: 'in_progress' }), 'T-09': gTask('T-09') },
    }),
    GNOW,
  )
  assert.deepEqual(
    [...neighborhood(graph, sessionNodeId('s-1'))].sort(),
    [pathNodeId('src/a.ts'), sessionNodeId('s-1'), taskNodeId('T-01')].sort(),
  )
})

// ---- layout physics (board/src/physics.ts) ----

test('the layout is deterministic: identical ids produce identical seeds and identical steps', () => {
  const ids = ['s:sess-a', 't:T-01', 'c:c-1', 'p:src/api/routes.ts']
  const springs = [
    { a: 's:sess-a', b: 't:T-01', length: 135, stiffness: 1 },
    { a: 'c:c-1', b: 'p:src/api/routes.ts', length: 115, stiffness: 0.9 },
    { a: 's:sess-a', b: 'p:src/api/routes.ts', length: 95, stiffness: 1.25 },
  ]
  const run = (): { bodies: ReturnType<typeof makeBody>[]; energies: number[] } => {
    const bodies = ids.map((id) => makeBody(id, 260, 1.5))
    const energies: number[] = []
    for (let i = 0; i < 240; i += 1) energies.push(stepLayout(bodies, springs, DEFAULT_PHYSICS, 1 / 60))
    return { bodies, energies }
  }
  const first = run()
  const second = run()
  assert.deepEqual(
    first.bodies.map((b) => [b.id, b.x, b.y, b.vx, b.vy]),
    second.bodies.map((b) => [b.id, b.x, b.y, b.vx, b.vy]),
  )
  assert.deepEqual(first.energies, second.energies)

  // Seeds come from the id hash alone, and different ids start apart.
  assert.deepEqual(seedPosition('s:sess-a', 260), seedPosition('s:sess-a', 260))
  assert.notDeepEqual(seedPosition('s:sess-a', 260), seedPosition('s:sess-b', 260))

  // It settles rather than oscillating forever — the frame loop's sleep signal.
  const last = first.energies[first.energies.length - 1]!
  assert.ok(last < first.energies[10]!, `layout did not lose energy (${last})`)
  assert.ok(Number.isFinite(last) && last >= 0)
  for (const b of first.bodies) assert.ok(Number.isFinite(b.x) && Number.isFinite(b.y))
})

test('coincident bodies separate deterministically, and a pinned body never moves', () => {
  const make = () => [makeBody('a', 0), makeBody('b', 0)].map((b) => ({ ...b, x: 0, y: 0 }))
  const one = make()
  const two = make()
  for (let i = 0; i < 5; i += 1) {
    stepLayout(one, [], DEFAULT_PHYSICS, 1 / 60)
    stepLayout(two, [], DEFAULT_PHYSICS, 1 / 60)
  }
  assert.deepEqual(one.map((b) => [b.x, b.y]), two.map((b) => [b.x, b.y]))
  assert.ok(Math.hypot(one[0]!.x - one[1]!.x, one[0]!.y - one[1]!.y) > 0, 'coincident bodies stayed stacked')

  const pinned = makeBody('pin', 260)
  pinned.pinned = true
  const at = { x: pinned.x, y: pinned.y }
  const free = makeBody('free', 260)
  for (let i = 0; i < 60; i += 1) stepLayout([pinned, free], [], DEFAULT_PHYSICS, 1 / 60)
  assert.deepEqual({ x: pinned.x, y: pinned.y }, at)
  assert.equal(pinned.vx, 0)
  assert.equal(pinned.vy, 0)
})

test('no layout or graph source reaches for Math.random or an ambient clock', () => {
  // Comments are stripped first: the prose in these modules names the very APIs it forbids.
  const stripComments = (src: string): string => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
  for (const file of ['graph.ts', 'physics.ts']) {
    const code = stripComments(fs.readFileSync(path.join(HUB_ROOT, 'board', 'src', file), 'utf8'))
    assert.doesNotMatch(code, /Math\.random/, `${file} would make the board non-reproducible`)
    assert.doesNotMatch(code, /Date\.now|performance\.now/, `${file} must take time as a parameter`)
  }
})
