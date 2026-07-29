// MCP surface tests: SDK client over real HTTP round-trips into createMcp().
// The contracts subsystem is built in parallel; when src/contracts/lifecycle.ts is
// absent at test time, a minimal type-compatible shim (defined below, in this test
// only) is written for the run and removed afterwards iff its bytes are untouched.

import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AddressInfo } from 'node:net'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { emptyState, Store } from '../src/state.ts'
import { registerSession } from '../src/sessions.ts'
import { createTask } from '../src/tasks.ts'
import { releaseLease } from '../src/leases.ts'
import { emitSequencingNotices } from '../src/sync/engine.ts'
import { ensureLease } from '../src/leases.ts'
import type { Session } from '../src/types.ts'
import type { McpDeps } from '../src/mcp.ts'

// ---- lifecycle shim (test-only; see header comment) ----

const srcDir = path.join(fileURLToPath(new URL('.', import.meta.url)), '..', 'src')
const lifecycleDir = path.join(srcDir, 'contracts')
const lifecyclePath = path.join(lifecycleDir, 'lifecycle.ts')

const LIFECYCLE_SHIM = `// TEST SHIM — written by test/mcp.test.ts because src/contracts/lifecycle.ts was
// absent (parallel build). Removed by the same test when its content is unchanged.
// The real module replaces this file; signatures mirror the contracts brief.
import type { Contract, ContractKind } from '../types.ts'
import type { Store } from '../state.ts'

export type ProposeContractArgs = {
  sessionId: string
  kind: ContractKind
  name: string
  shape: string
  settleSeconds?: number
  now: number
  newId: () => string
}
export type RespondContractArgs = {
  sessionId: string
  contractName: string
  response: 'accept' | 'amend'
  detail?: string
  now: number
  newId: () => string
}
export type RespondContractResult =
  | { ok: true; contract: Contract }
  | { ok: false; state: 'not_found' | 'not_open'; detail: string }

function byName(store: Store, name: string): Contract | null {
  for (const c of Object.values(store.state.contracts)) if (c.name === name) return c
  return null
}

export function proposeContract(store: Store, args: ProposeContractArgs): Contract {
  const { sessionId, kind, name, shape, now, newId } = args
  const settleMs = (args.settleSeconds ?? 90) * 1000
  const existing = byName(store, name)
  const contract: Contract = existing
    ? { ...existing, lifecycle: 'proposed', version: existing.version + 1, proposedShape: shape, settlesAt: now + settleMs, parties: [sessionId], lastChangedBy: sessionId }
    : { id: newId(), kind, name, definedIn: '', consumedBy: [], version: 1, lastChangedBy: sessionId, lifecycle: 'proposed', proposedShape: shape, settlesAt: now + settleMs, parties: [sessionId] }
  store.mutate('contract.upsert', { contract }, now)
  return store.state.contracts[contract.id] as Contract
}

export function respondContract(store: Store, args: RespondContractArgs): RespondContractResult {
  const contract = byName(store, args.contractName)
  if (!contract) return { ok: false, state: 'not_found', detail: \`No contract named \${args.contractName} is registered.\` }
  if (contract.lifecycle !== 'proposed') {
    return { ok: false, state: 'not_open', detail: \`Contract \${contract.name} v\${contract.version} is \${contract.lifecycle}; no proposal is open.\` }
  }
  if (!contract.parties.includes(args.sessionId)) {
    store.mutate('contract.update', { contractId: contract.id, patch: { parties: [...contract.parties, args.sessionId] } }, args.now)
  }
  return { ok: true, contract: store.state.contracts[contract.id] as Contract }
}
`

let wroteShim = false
if (!fs.existsSync(lifecyclePath)) {
  fs.mkdirSync(lifecycleDir, { recursive: true })
  fs.writeFileSync(lifecyclePath, LIFECYCLE_SHIM)
  wroteShim = true
}

// ---- fixture ----

const T0 = 1_800_000_000_000
let clockNow = T0
let idCounter = 0
const newId = () => `id-${++idCounter}`

const store = new Store(
  emptyState({ name: 'demo', remote: 'file:///tmp/demo.git', baseBranch: 'main', liveBranch: 'switchboard/live' }),
  null,
)

const syncCalls: { sessionId: string; taskId: string | null; trigger: string }[] = []
const revertCalls: { taskId: string; invoker: string; reason: string }[] = []
// The fake honors the real engine contract: typed results, and on green the ENGINE
// releases the lease and drains deferred edits (sync/engine.ts does this in prod).
let nextSyncOutcome: 'green' | 'red' = 'green'
const fakeBoard = {
  openTasks: [{ id: 'T-02', title: 'Cart UI' }],
  sessions: [{ human: 'Ansh', machine: 'mba', intent: 'cart api', status: 'active' }],
  heldScopes: [],
  syncState: { liveTip: 'abc1234' },
  buildStatus: 'unknown',
}

const deps: McpDeps = {
  store,
  newId,
  now: () => (clockNow += 10),
  performSync: async (args) => {
    syncCalls.push(args)
    if (nextSyncOutcome === 'red') return { result: 'red' }
    const lease = Object.values(store.state.leases).find(
      (l) => l.sessionId === args.sessionId && l.status === 'held',
    )
    if (lease) {
      const sess = store.state.sessions[args.sessionId]
      const task = lease.taskId ? (store.state.tasks[lease.taskId] ?? null) : null
      const { deferredEdits } = releaseLease(store, lease.id, clockNow)
      if (sess) emitSequencingNotices(store, newId, sess, task, deferredEdits, clockNow)
    }
    if (args.taskId) {
      store.mutate('task.update', { taskId: args.taskId, patch: { status: 'done', liveSha: 'deadbeef' } }, clockNow)
    }
    return { result: 'green', sha: 'deadbeef' }
  },
  performRevert: async (args) => {
    revertCalls.push(args)
    return { result: `${args.taskId} was reverted by ${args.invoker}. Reason given: ${args.reason}.` }
  },
  resyncSummary: async (sessionId) => `Since the last sync for session ${sessionId.slice(0, 8)}: 3 files changed, 1 contract agreed, T-09 done.`,
  boardSnapshot: () => fakeBoard,
}

const SESS_A = 'aaaaaaaa-1111-2222-3333-444444444444'
const SESS_B = 'bbbbbbbb-1111-2222-3333-444444444444'

let httpServer: http.Server
let baseUrl = ''
let client: Client

function sessionOf(id: string): Session {
  const s = store.state.sessions[id]
  assert.ok(s)
  return s
}

function noticesFor(sessionId: string) {
  return store.state.notices.filter((n) => n.toSessionId === sessionId)
}

before(async () => {
  const { createMcp } = await import('../src/mcp.ts')
  const mcp = createMcp(deps)

  registerSession(
    store,
    { sessionId: SESS_A, cloneId: 'clone-a', machine: 'mba', at: T0, humanName: 'Ansh', cwd: '/repo', workBranch: 'switchboard/aaaaaaaa', baseSha: 'abc1234', agentKind: 'claude-code' },
    T0,
  )
  registerSession(
    store,
    { sessionId: SESS_B, cloneId: 'clone-b', machine: 'dev-mbp', at: T0, humanName: 'Maya', cwd: '/repo', workBranch: 'switchboard/bbbbbbbb', baseSha: 'abc1234', agentKind: 'claude-code' },
    T0,
  )
  store.mutate('machineToken.add', { token: { token: 'tok-a', cloneId: 'clone-a', machine: 'mba', createdAt: T0 } }, T0)
  createTask(store, { id: 'T-01', title: 'Cart API route', area: 'backend', suggestedPaths: ['src/api/cart.ts'] }, T0)

  httpServer = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname === '/v1/mcp') {
      void mcp.handleRequest(req, res, url)
    } else {
      res.statusCode = 404
      res.end()
    }
  })
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`

  client = new Client({ name: 'mcp-test', version: '1.0.0' })
  await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/v1/mcp?t=tok-a`)))
})

after(async () => {
  await client?.close()
  await new Promise<void>((resolve) => httpServer?.close(() => resolve()))
  if (wroteShim) {
    try {
      if (fs.readFileSync(lifecyclePath, 'utf8') === LIFECYCLE_SHIM) {
        fs.rmSync(lifecyclePath)
        fs.rmdirSync(lifecycleDir)
      }
    } catch {
      // real module landed mid-run or dir not empty: leave the tree alone
    }
  }
})

test('tools/list returns exactly the 12 hub_* tools', async () => {
  const { tools } = await client.listTools()
  const names = tools.map((t) => t.name).sort()
  assert.equal(tools.length, 12)
  assert.deepEqual(names, [
    'hub_claim_task',
    'hub_get_board',
    'hub_get_contract',
    'hub_get_notices',
    'hub_propose_contract',
    'hub_release_scope',
    'hub_report_finding',
    'hub_request_help',
    'hub_resync',
    'hub_revert_session_task',
    'hub_send_note',
  ].concat(['hub_respond_contract']).sort())
})

test('a missing or unknown machine token is rejected with a factual JSON-RPC error', async () => {
  for (const [query, pattern] of [
    ['', /No machine token is present/],
    ['?t=bogus', /not registered with this hub/],
  ] as const) {
    const res = await fetch(`${baseUrl}/v1/mcp${query}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', params: {}, id: 1 }),
    })
    assert.equal(res.status, 401)
    const body = (await res.json()) as { error: { message: string } }
    assert.match(body.error.message, pattern)
    assert.doesNotMatch(body.error.message, /\byou\b|please|do not/i)
  }
})

test('hub_get_board returns the board snapshot as structured content', async () => {
  const result = await client.callTool({ name: 'hub_get_board', arguments: {} })
  assert.deepEqual(result.structuredContent, fakeBoard)
})

test('hub_get_notices returns pending notices in full and marks them delivered', async () => {
  store.mutate(
    'notice.queue',
    {
      notice: {
        id: 'n-test-1',
        toSessionId: SESS_A,
        kind: 'info',
        severity: 'info',
        message: 'The build is green as of the last sync.',
        at: T0,
        delivered: false,
      },
    },
    T0,
  )
  const result = await client.callTool({ name: 'hub_get_notices', arguments: {} })
  const structured = result.structuredContent as { count: number; notices: { message: string }[] }
  assert.equal(structured.count, 1)
  assert.match(structured.notices[0]!.message, /build is green/)
  assert.equal(store.state.notices.find((n) => n.id === 'n-test-1')?.delivered, true)

  const again = await client.callTool({ name: 'hub_get_notices', arguments: {} })
  assert.equal((again.structuredContent as { count: number }).count, 0)
})

test('hub_claim_task claims, pre-leases suggested paths, and reports failures factually', async () => {
  const result = await client.callTool({ name: 'hub_claim_task', arguments: { taskId: 'T-01' } })
  const structured = result.structuredContent as { claimed: boolean; suggestedPaths: string[] }
  assert.equal(structured.claimed, true)
  assert.deepEqual(structured.suggestedPaths, ['src/api/cart.ts'])
  assert.equal(store.state.tasks['T-01']?.status, 'in_progress')
  assert.equal(store.state.tasks['T-01']?.claimedBy, SESS_A)
  const lease = Object.values(store.state.leases).find((l) => l.sessionId === SESS_A && l.status === 'held')
  assert.ok(lease)
  assert.ok(lease.paths.includes('src/api/cart.ts'))

  const refused = await client.callTool({ name: 'hub_claim_task', arguments: { taskId: 'T-01' } })
  const refusedStructured = refused.structuredContent as { claimed: boolean; detail: string }
  assert.equal(refusedStructured.claimed, false)
  assert.match(refusedStructured.detail, /T-01 is in_progress/)
})

test('hub_send_note to a session queues a factual relay notice and an activity entry', async () => {
  const result = await client.callTool({
    name: 'hub_send_note',
    arguments: { text: 'the cart fixture assumes an empty variant list', toSessionId: SESS_B },
  })
  const structured = result.structuredContent as { queued: boolean; recipientSessionIds: string[] }
  assert.equal(structured.queued, true)
  assert.deepEqual(structured.recipientSessionIds, [SESS_B])
  const note = noticesFor(SESS_B).find((n) => n.kind === 'info' && /cart fixture/.test(n.message))
  assert.ok(note)
  assert.match(note.message, /^Note from Ansh's session: /)
  assert.equal(note.delivered, false)
  assert.ok(store.state.activity.some((e) => /Note from Ansh's session/.test(e.text)))
})

test('hub_release_scope with taskDone drains deferred edits and reports the build-gate result', async () => {
  const lease = Object.values(store.state.leases).find((l) => l.sessionId === SESS_A && l.status === 'held')
  assert.ok(lease)
  store.mutate(
    'lease.defer',
    { leaseId: lease.id, edit: { sessionId: SESS_B, path: 'src/api/cart.ts', toolName: 'Edit', at: T0 + 1 } },
    T0 + 1,
  )

  const result = await client.callTool({
    name: 'hub_release_scope',
    arguments: { taskDone: true, summary: 'Cart route added with variantId.' },
  })
  const structured = result.structuredContent as {
    released: boolean
    freedPaths: string[]
    sequencingNoticesQueued: number
    syncResult: string
  }
  assert.equal(structured.released, true)
  assert.deepEqual(structured.freedPaths, ['src/api/cart.ts'])
  assert.equal(structured.syncResult, 'green')

  assert.deepEqual(syncCalls, [{ sessionId: SESS_A, taskId: 'T-01', trigger: 'task_done' }])
  assert.equal(store.state.tasks['T-01']?.summary, 'Cart route added with variantId.')
  // On green the ENGINE releases the lease and drains the deferred edits (§5);
  // the tool reports it and never pre-releases.
  assert.equal(store.state.leases[lease.id]?.status, 'released')
  const sequencing = noticesFor(SESS_B).find((n) => n.kind === 'sequencing')
  assert.ok(sequencing)
  assert.match(sequencing.message, /src\/api\/cart\.ts/)
})

test('hub_release_scope with a red gate retains the lease and reports the held merge (§6)', async () => {
  // Fresh lease for A over a new path, with a deferred edit from B behind it.
  const T_RED = 'T-RED'
  createTask(store, { id: T_RED, title: 'Red work', area: 'backend', suggestedPaths: [] }, clockNow)
  store.mutate('task.update', { taskId: T_RED, patch: { status: 'in_progress', claimedBy: SESS_A } }, clockNow)
  store.mutate('session.task', { sessionId: SESS_A, taskId: T_RED }, clockNow)
  store.mutate(
    'lease.create',
    {
      lease: {
        id: 'lease-red',
        sessionId: SESS_A,
        humanId: 'ansh',
        taskId: T_RED,
        paths: ['src/api/pricing.ts'],
        status: 'held',
        grantedAt: clockNow,
        expiresAt: clockNow + 600_000,
        intent: 'red work',
        editCount: 1,
        deferredEdits: [{ sessionId: SESS_B, path: 'src/api/pricing.ts', toolName: 'Edit', at: clockNow }],
      },
    },
    clockNow,
  )

  nextSyncOutcome = 'red'
  const result = await client.callTool({
    name: 'hub_release_scope',
    arguments: { taskDone: true, summary: 'attempt' },
  })
  nextSyncOutcome = 'green'
  const structured = result.structuredContent as {
    released: boolean
    freedPaths: string[]
    sequencingNoticesQueued: number
    syncResult: string
  }
  assert.equal(structured.released, false)
  assert.equal(structured.syncResult, 'red')
  assert.equal(structured.sequencingNoticesQueued, 0)
  assert.equal(store.state.leases['lease-red']?.status, 'held')
  assert.equal(store.state.tasks[T_RED]?.status, 'in_progress')
  const text = (result.content as { type: string; text: string }[]).map((c) => c.text).join('\n')
  assert.match(text, /remains held/)
  assert.doesNotMatch(text, /\byou\b/i)
})

test('hub_request_help routes to the holder of the lease the caller is deferred behind', async () => {
  const sessB = sessionOf(SESS_B)
  const leaseBId = ensureLease(store, sessB, ['src/web/app.tsx'], 'cart UI wiring', clockNow, 'lease-b-1')
  store.mutate(
    'lease.defer',
    { leaseId: leaseBId, edit: { sessionId: SESS_A, path: 'src/web/app.tsx', toolName: 'Edit', at: clockNow } },
    clockNow,
  )

  const result = await client.callTool({ name: 'hub_request_help', arguments: { text: 'blocked on the app shell' } })
  const structured = result.structuredContent as { routedTo: string }
  assert.equal(structured.routedTo, SESS_B)
  const help = noticesFor(SESS_B).find((n) => n.kind === 'help_wanted')
  assert.ok(help)
  assert.match(help.message, /Ansh's session reports itself blocked: blocked on the app shell/)
})

test('hub_report_finding without a target reaches the room', async () => {
  const result = await client.callTool({
    name: 'hub_report_finding',
    arguments: { text: 'the test db needs SEED_URL set' },
  })
  const structured = result.structuredContent as { room: boolean; recipientSessionIds: string[] }
  assert.equal(structured.room, true)
  assert.deepEqual(structured.recipientSessionIds, [SESS_B])
  const finding = noticesFor(SESS_B).find((n) => n.kind === 'finding')
  assert.ok(finding)
  assert.match(finding.message, /^Finding from Ansh's session: /)
})

test('hub_resync flips health to waiting_sync and returns the compacted summary', async () => {
  const result = await client.callTool({ name: 'hub_resync', arguments: {} })
  const structured = result.structuredContent as { summary: string }
  assert.match(structured.summary, /Since the last sync for session aaaaaaaa/)
  assert.equal(sessionOf(SESS_A).health.state, 'waiting_sync')
})

test('hub_revert_session_task invokes the revert with this session\'s human as invoker', async () => {
  const result = await client.callTool({
    name: 'hub_revert_session_task',
    arguments: { taskId: 'T-01', reason: 'wrong payload shape' },
  })
  assert.deepEqual(revertCalls, [{ taskId: 'T-01', invoker: 'Ansh', reason: 'wrong payload shape' }])
  assert.match((result.structuredContent as { result: string }).result, /T-01 was reverted by Ansh/)
})

test('hub_propose_contract then hub_get_contract round-trips the registered shape', async () => {
  const proposed = await client.callTool({
    name: 'hub_propose_contract',
    arguments: { kind: 'http_route', name: 'POST /api/cart/items', shape: '{ productId: string, qty: number }' },
  })
  assert.equal((proposed.structuredContent as { ok: boolean }).ok, true)

  const fetched = await client.callTool({ name: 'hub_get_contract', arguments: { name: 'POST /api/cart/items' } })
  const structured = fetched.structuredContent as { found: boolean; lifecycle: string; version: number; shape: string }
  assert.equal(structured.found, true)
  assert.equal(structured.lifecycle, 'proposed')
  assert.equal(structured.version, 1)
  assert.match(structured.shape, /productId/)

  const missing = await client.callTool({ name: 'hub_get_contract', arguments: { name: 'GET /nope' } })
  assert.equal((missing.structuredContent as { found: boolean }).found, false)
  assert.match(String((missing.content as { text: string }[])[0]?.text), /No contract named GET \/nope is registered/)
})

test('hub_respond_contract accept is recorded; settling stays with the sweep', async () => {
  const result = await client.callTool({
    name: 'hub_respond_contract',
    arguments: { contractName: 'POST /api/cart/items', response: 'accept' },
  })
  const structured = result.structuredContent as { ok: boolean; lifecycle: string }
  assert.equal(structured.ok, true)
  assert.equal(structured.lifecycle, 'proposed')

  const missing = await client.callTool({
    name: 'hub_respond_contract',
    arguments: { contractName: 'GET /nope', response: 'accept' },
  })
  assert.equal((missing.structuredContent as { ok: boolean }).ok, false)
})
