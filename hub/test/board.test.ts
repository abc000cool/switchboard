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
import {
  ALPHA_MIN,
  DEFAULT_PHYSICS,
  boundsOf,
  coolAlpha,
  layoutFor,
  makeBody,
  resolveOverlaps,
  seedPosition,
  stepLayout,
  type Body,
  type Layout,
  type Spring,
} from '../board/src/physics.ts'
import { PATH_LABEL_ZOOM, placeLabels, rectHitsDisc, rectsOverlap, type Disc } from '../board/src/labels.ts'
import type { Graph, GraphNode } from '../board/src/graph.ts'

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

test('no layout, label or graph source reaches for Math.random or an ambient clock', () => {
  // Comments are stripped first: the prose in these modules names the very APIs it forbids.
  const stripComments = (src: string): string => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
  for (const file of ['graph.ts', 'physics.ts', 'labels.ts']) {
    const code = stripComments(fs.readFileSync(path.join(HUB_ROOT, 'board', 'src', file), 'utf8'))
    assert.doesNotMatch(code, /Math\.random/, `${file} would make the board non-reproducible`)
    assert.doesNotMatch(code, /Date\.now|performance\.now/, `${file} must take time as a parameter`)
  }
})

// ---- layout scale, collision and the frame-loop contract ----

/** A board-shaped graph: three sessions with held paths, four tasks, three contracts. */
function fixtureGraph(): Graph {
  return buildGraph(
    snap({
      sessions: {
        's-1': gSession('s-1', 'Maya', { color: '#c4b5fd' }),
        's-2': gSession('s-2', 'Dev', { color: '#fca5a5' }),
        's-3': gSession('s-3', 'Ansh', { color: '#6ee7b7' }),
      },
      leases: {
        'l-1': gLease('l-1', 's-1', ['src/api/cart.ts']),
        'l-2': gLease('l-2', 's-2', ['src/ui/CartWidget.tsx']),
        'l-3': gLease('l-3', 's-3', ['src/ui/Spinner.tsx']),
      },
      tasks: {
        'T-01': gTask('T-01'),
        'T-02': gTask('T-02', { dependsOn: ['T-01'] }),
        'T-03': gTask('T-03'),
        'T-04': gTask('T-04'),
      },
      contracts: {
        'c-1': gContract('c-1', { name: 'CartItem', definedIn: 'src/api/cart.ts', lifecycle: 'proposed' }),
        'c-2': gContract('c-2', {
          name: 'CartWidgetProps',
          definedIn: 'src/ui/CartWidget.tsx',
          consumedBy: ['src/api/cart.ts'],
        }),
        'c-3': gContract('c-3', { name: 'Order', definedIn: 'src/api/checkout.ts', lifecycle: 'implemented' }),
      },
    }),
    GNOW,
  )
}

const COLLIDE_PAD: Record<GraphNode['kind'], number> = { session: 22, task: 20, contract: 20, path: 16 }

/** Mirrors what GraphSurface does per frame, minus React: bodies, springs, anneal, sleep. */
function settle(
  graph: Graph,
  width: number,
  height: number,
  maxSteps = 3000,
): { bodies: Body[]; layout: Layout; steps: number; slept: boolean } {
  const layout = layoutFor({ count: graph.nodes.length, width, height })
  const bodies = graph.nodes.map((n) =>
    makeBody(n.id, layout.spreadX, { session: 2.6, task: 1.5, contract: 1.3, path: 0.7 }[n.kind], n.radius + COLLIDE_PAD[n.kind], layout.spreadY),
  )
  const springs: Spring[] = graph.edges.map((e) => ({
    a: e.source,
    b: e.target,
    length: e.length * layout.springScale,
    stiffness: 1,
  }))
  let alpha = 1
  for (let i = 0; i < maxSteps; i += 1) {
    const energy = stepLayout(bodies, springs, layout.physics, 1 / 60, alpha)
    alpha = coolAlpha(alpha, 1 / 60)
    if ((energy < layout.physics.sleepEnergy && i > 20) || alpha < ALPHA_MIN) {
      return { bodies, layout, steps: i + 1, slept: true }
    }
  }
  return { bodies, layout, steps: maxSteps, slept: false }
}

function minGap(bodies: Body[]): number {
  let worst = Infinity
  for (let i = 0; i < bodies.length; i += 1) {
    for (let j = i + 1; j < bodies.length; j += 1) {
      const a = bodies[i]!
      const b = bodies[j]!
      worst = Math.min(worst, Math.hypot(a.x - b.x, a.y - b.y) - a.radius - b.radius)
    }
  }
  return worst
}

test('layoutFor sizes the force field to the target rectangle and to the population', () => {
  const small = layoutFor({ count: 14, width: 1280, height: 600 })
  const wide = layoutFor({ count: 14, width: 1920, height: 960 })
  assert.ok(wide.physics.boundX > small.physics.boundX, 'a wider viewport must widen the box')
  assert.ok(wide.physics.boundY > small.physics.boundY, 'a taller viewport must heighten the box')
  assert.ok(wide.spacing > small.spacing, 'more room per node means more spacing')

  // The whole point of defect 1: the field has to know how many nodes share it.
  const crowded = layoutFor({ count: 56, width: 1280, height: 600 })
  assert.ok(crowded.spacing < small.spacing, 'four times the nodes must not keep the same spacing')
  assert.ok(crowded.physics.repulsion < small.physics.repulsion)
  assert.equal(crowded.physics.boundX, small.physics.boundX, 'the box is the viewport, not the population')
})

test('a settled layout spreads across its target rectangle instead of collapsing into a blob', () => {
  const graph = fixtureGraph()
  for (const [w, h] of [
    [1280, 600],
    [1920, 960],
  ]) {
    const { bodies, slept } = settle(graph, w!, h!)
    assert.ok(slept, `layout at ${w}x${h} never reached sleep`)
    const b = boundsOf(bodies, 0)!
    const bw = b.maxX - b.minX
    const bh = b.maxY - b.minY
    assert.ok(bw > w! * 0.6, `layout at ${w}x${h} used only ${bw.toFixed(0)}px of ${w}px across`)
    assert.ok(bh > h! * 0.6, `layout at ${w}x${h} used only ${bh.toFixed(0)}px of ${h}px down`)
    assert.ok(bw < w! * 1.15 && bh < h! * 1.15, 'the layout escaped its box')
  }
})

test('the overlap solver leaves a settled layout with no two node discs touching', () => {
  const graph = fixtureGraph()
  const { bodies, layout } = settle(graph, 1280, 600)
  assert.ok(
    minGap(bodies) >= layout.physics.collisionPadding - 0.5,
    `nodes rested ${minGap(bodies).toFixed(1)}px apart, inside the ${layout.physics.collisionPadding}px clearance`,
  )
})

test('resolveOverlaps separates a stack deterministically and never displaces a pinned body', () => {
  const cfg = { ...DEFAULT_PHYSICS, collisionPadding: 20, collisionPasses: 4 }
  const stack = (): Body[] => [
    { ...makeBody('a', 0, 1, 30), x: 0, y: 0 },
    { ...makeBody('b', 0, 1, 30), x: 2, y: 0 },
    { ...makeBody('c', 0, 1, 30), x: -1, y: 1 },
  ]
  const one = stack()
  const two = stack()
  resolveOverlaps(one, cfg)
  resolveOverlaps(two, cfg)
  assert.deepEqual(one.map((b) => [b.x, b.y]), two.map((b) => [b.x, b.y]))
  assert.ok(minGap(one) >= -0.5, `a resolved stack still overlaps by ${(-minGap(one)).toFixed(1)}px`)

  const pinned = stack()
  pinned[0]!.pinned = true
  resolveOverlaps(pinned, cfg)
  assert.deepEqual({ x: pinned[0]!.x, y: pinned[0]!.y }, { x: 0, y: 0 })
})

test('annealing stops the frame loop even when the layout cannot relax', () => {
  // Forty nodes crammed into a phone-sized box: the overlap solver runs forever, so only
  // the cooling schedule can end the frame loop. This is the no-pinned-CPU contract.
  const layout = layoutFor({ count: 40, width: 320, height: 240 })
  const bodies = Array.from({ length: 40 }, (_, i) => makeBody(`n-${i}`, layout.spreadX, 1, 48, layout.spreadY))
  let alpha = 1
  let steps = 0
  for (let i = 0; i < 3000; i += 1) {
    const energy = stepLayout(bodies, [], layout.physics, 1 / 60, alpha)
    alpha = coolAlpha(alpha, 1 / 60)
    steps = i + 1
    if ((energy < layout.physics.sleepEnergy && i > 20) || alpha < ALPHA_MIN) break
  }
  assert.ok(alpha < ALPHA_MIN || steps < 3000, 'the jammed layout never went to sleep')
  assert.ok(steps < 600, `sleep took ${steps} frames — the cooling schedule is not bounding it`)
  for (const b of bodies) assert.ok(Number.isFinite(b.x) && Number.isFinite(b.y))
})

test('a spring shorter than its two discs cannot pull them into each other', () => {
  const cfg = { ...DEFAULT_PHYSICS, collisionPadding: 18 }
  const a = { ...makeBody('a', 0, 1, 40), x: -300, y: 0 }
  const b = { ...makeBody('b', 0, 1, 40), x: 300, y: 0 }
  const springs: Spring[] = [{ a: 'a', b: 'b', length: 1, stiffness: 4 }]
  for (let i = 0; i < 600; i += 1) stepLayout([a, b], springs, cfg, 1 / 60)
  assert.ok(
    Math.hypot(a.x - b.x, a.y - b.y) >= 40 + 40 + 18 - 0.5,
    'a rest length under the disc separation crushed the two nodes together',
  )
})

test('boundsOf covers the glyphs, not just the node centres', () => {
  const body = { ...makeBody('a', 0, 1, 40), x: 100, y: -50 }
  assert.deepEqual(boundsOf([body], 10), { minX: 50, minY: -100, maxX: 150, maxY: 0 })
})

// ---- label placement (board/src/labels.ts) ----

/** Deterministic stand-in for canvas text metrics: the browser passes the real thing. */
const measure = (text: string): number => text.length * 8.6

function labelScene(graph: Graph, w: number, h: number) {
  const { bodies } = settle(graph, w, h)
  const pos = new Map<string, { x: number; y: number }>()
  const discs: Disc[] = []
  for (const b of bodies) {
    const node = graph.nodes.find((n) => n.id === b.id)!
    const p = { x: b.x + w / 2, y: b.y + h / 2 }
    pos.set(b.id, p)
    discs.push({ id: b.id, x: p.x, y: p.y, r: node.radius + 5 })
  }
  return { pos, discs, area: { x: 0, y: 0, w, h } }
}

test('a placed label never lands on another node, and never on another label', () => {
  const graph = fixtureGraph()
  const { pos, discs, area } = labelScene(graph, 1280, 600)
  const placed = placeLabels({ nodes: graph.nodes, pos, discs, k: 1, area, keepIds: new Set(), measure })
  assert.ok(placed.length > 0)
  for (const label of placed) {
    for (const d of discs) {
      if (d.id === label.node.id) continue
      assert.ok(
        !rectHitsDisc(label.box, d),
        `label "${label.text}" was drawn over node ${d.id}`,
      )
    }
  }
  for (let i = 0; i < placed.length; i += 1) {
    for (let j = i + 1; j < placed.length; j += 1) {
      assert.ok(
        !rectsOverlap(placed[i]!.box, placed[j]!.box),
        `labels "${placed[i]!.text}" and "${placed[j]!.text}" overlap`,
      )
    }
  }
})

test('sessions and tasks keep their labels; path tags are what a crowd costs', () => {
  const graph = fixtureGraph()
  const { pos, discs, area } = labelScene(graph, 1280, 600)
  const placed = placeLabels({ nodes: graph.nodes, pos, discs, k: 1, area, keepIds: new Set(), measure })
  const labelled = new Set(placed.map((l) => l.node.id))
  for (const n of graph.nodes) {
    if (n.kind === 'session' || n.kind === 'task') {
      assert.ok(labelled.has(n.id), `${n.kind} ${n.label} lost its label`)
    }
  }
})

test('zoomed out, a free path node drops its label and a held one keeps it', () => {
  const graph = fixtureGraph()
  const { pos, discs, area } = labelScene(graph, 1280, 600)
  const k = PATH_LABEL_ZOOM - 0.1
  const placed = placeLabels({ nodes: graph.nodes, pos, discs, k, area, keepIds: new Set(), measure })
  const shown = new Set(placed.map((l) => l.node.id))
  const paths = graph.nodes.filter((n) => n.kind === 'path')
  const free = paths.filter((n) => n.state === 'free')
  const held = paths.filter((n) => n.state === 'held')
  assert.ok(free.length > 0 && held.length > 0, 'fixture must have both a free and a held path')
  for (const n of free) assert.ok(!shown.has(n.id), `free path ${n.label} shouted at low zoom`)
  for (const n of held) assert.ok(shown.has(n.id), `held path ${n.label} went silent`)
  // Hovering one brings it back regardless of zoom.
  const hovered = placeLabels({
    nodes: graph.nodes,
    pos,
    discs,
    k,
    area,
    keepIds: new Set([free[0]!.id]),
    measure,
  })
  assert.ok(hovered.some((l) => l.node.id === free[0]!.id))
  // Below the badge zoom the state word goes, but the name stays.
  const tiny = placeLabels({ nodes: graph.nodes, pos, discs, k: 0.5, area, keepIds: new Set(), measure })
  assert.ok(tiny.length > 0)
  assert.ok(tiny.every((l) => l.badge === ''))
})

test('label placement is deterministic and stays inside the area the panels leave', () => {
  const graph = fixtureGraph()
  const { pos, discs } = labelScene(graph, 1280, 600)
  // The panels are open: the graph's usable strip starts 300px in and ends 300px early.
  const area = { x: 300, y: 40, w: 680, h: 520 }
  const first = placeLabels({ nodes: graph.nodes, pos, discs, k: 1, area, keepIds: new Set(), measure })
  const second = placeLabels({ nodes: graph.nodes, pos, discs, k: 1, area, keepIds: new Set(), measure })
  assert.deepEqual(
    first.map((l) => [l.node.id, l.box.x, l.box.y, l.anchor]),
    second.map((l) => [l.node.id, l.box.x, l.box.y, l.anchor]),
  )
  // A label under a panel is an invisible label: none is placed outside the strip at all.
  for (const l of first) {
    assert.ok(
      l.box.x >= area.x && l.box.x + l.box.w <= area.x + area.w,
      `label "${l.text}" spilled horizontally out of the strip the panels left`,
    )
    assert.ok(
      l.box.y >= area.y && l.box.y + l.box.h <= area.y + area.h,
      `label "${l.text}" spilled vertically out of the strip the panels left`,
    )
  }
})

test('a graph squeezed into a panel-narrowed column spends its pixels on names, not state words', () => {
  const graph = fixtureGraph()
  const { pos, discs } = labelScene(graph, 1280, 600)
  const roomy = { x: 0, y: 0, w: 1280, h: 600 }
  const column = { x: 440, y: 60, w: 430, h: 600 }
  const wide = placeLabels({ nodes: graph.nodes, pos, discs, k: 1, area: roomy, keepIds: new Set(), measure })
  const tight = placeLabels({ nodes: graph.nodes, pos, discs, k: 1, area: column, keepIds: new Set(), measure })
  assert.ok(wide.some((l) => l.badge !== ''), 'a roomy board should show state words')
  assert.ok(tight.every((l) => l.badge === ''), 'a narrow column kept the state words and lost the room')
  assert.ok(
    tight.filter((l) => l.node.kind === 'path' && l.node.state === 'free').length === 0,
    'free path tags should be the first thing a narrow column drops',
  )
})
