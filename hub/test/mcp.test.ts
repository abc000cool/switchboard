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
import { createSessionIdentity } from '../src/identity.ts'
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
/** One-shot override for the next performRevert call (engine outcome shapes). */
let nextRevertOutcome: { result: string; reason?: string } | null = null
// The fake honors the real engine contract: typed results, and on green the ENGINE
// releases the lease and drains deferred edits (sync/engine.ts does this in prod).
let nextSyncOutcome: 'green' | 'red' | 'conflict' = 'green'
const fakeBoard = {
  openTasks: [{ id: 'T-02', title: 'Cart UI' }],
  sessions: [{ human: 'Ansh', machine: 'mba', intent: 'cart api', status: 'active' }],
  heldScopes: [],
  syncState: { liveTip: 'abc1234' },
  buildStatus: 'unknown',
}

// Mirrors index.ts: one HMAC secret, each session's key derived from its own binding
// (registration epoch + the fingerprint of its clone's machine token), read out of live
// state on every check. The seed states a session its own key; `keyOf` is the test's
// stand-in for reading that seed.
const sessionIdentity = createSessionIdentity(
  'mcp-test-session-secret',
  (sessionId) => store.state.sessions[sessionId]?.keyBinding ?? null,
)
const keyOf = (sessionId: string): string => {
  const key = sessionIdentity.keyFor(sessionId)
  assert.ok(key, `session ${sessionId} carries no key binding`)
  return key
}

const deps: McpDeps = {
  store,
  newId,
  now: () => (clockNow += 10),
  sessionIdentity,
  performSync: async (args) => {
    syncCalls.push(args)
    if (nextSyncOutcome === 'red') return { result: 'red' }
    if (nextSyncOutcome === 'conflict') return { result: 'conflict', files: ['src/api/pricing.ts'] }
    const lease = Object.values(store.state.leases).find((l) => l.sessionId === args.sessionId && l.status === 'held')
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
    if (nextRevertOutcome) {
      const out = nextRevertOutcome
      nextRevertOutcome = null
      return out
    }
    return { result: `${args.taskId} was reverted by ${args.invoker}. Reason given: ${args.reason}.` }
  },
  resyncSummary: async (sessionId) =>
    `Since the last sync for session ${sessionId.slice(0, 8)}: 3 files changed, 1 contract agreed, T-09 done.`,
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

  // Both register the way a real SessionStart does — under the clone the request
  // authenticated as — because that binding is what a session's key is derived from.
  registerSession(
    store,
    {
      sessionId: SESS_A,
      cloneId: 'clone-a',
      machine: 'mba',
      at: T0,
      humanName: 'Ansh',
      cwd: '/repo',
      workBranch: 'switchboard/aaaaaaaa',
      baseSha: 'abc1234',
      agentKind: 'claude-code',
    },
    T0,
    { cloneId: 'clone-a', tokenFp: sessionIdentity.fingerprint('tok-a') },
  )
  registerSession(
    store,
    {
      sessionId: SESS_B,
      cloneId: 'clone-b',
      machine: 'dev-mbp',
      at: T0,
      humanName: 'Maya',
      cwd: '/repo',
      workBranch: 'switchboard/bbbbbbbb',
      baseSha: 'abc1234',
      agentKind: 'claude-code',
    },
    T0,
    { cloneId: 'clone-b', tokenFp: sessionIdentity.fingerprint('tok-b') },
  )
  // The legacy `?t=` source (docs/AUTH.md §Compatibility), seeded the one way it can now
  // be reached: `machineToken.add` is replay-only (state.ts), so it arrives as a pre-auth
  // WAL line rather than as a live mutation.
  store.applyReplay({
    rev: store.state.rev + 1,
    at: T0,
    kind: 'machineToken.add',
    payload: { token: { token: 'tok-a', cloneId: 'clone-a', machine: 'mba', createdAt: T0 } },
  })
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
  assert.deepEqual(
    names,
    [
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
    ]
      .concat(['hub_respond_contract'])
      .sort(),
  )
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

test('hub_release_scope on a conflict keeps freedPaths empty and states the files, not a hub error', async () => {
  // The trial's contradiction: released:false alongside four "freedPaths" and a raw-git
  // 'error', which the agent burned its run reconciling. A conflict is a fact about the
  // branch, the retained paths are not freed paths, and the reply must not disagree with
  // itself.
  const T_C = 'T-CONFLICT'
  createTask(store, { id: T_C, title: 'Conflicting work', area: 'backend', suggestedPaths: [] }, clockNow)
  store.mutate('task.update', { taskId: T_C, patch: { status: 'in_progress', claimedBy: SESS_A } }, clockNow)
  store.mutate('session.task', { sessionId: SESS_A, taskId: T_C }, clockNow)
  store.mutate(
    'lease.create',
    {
      lease: {
        id: 'lease-conflict',
        sessionId: SESS_A,
        humanId: 'ansh',
        taskId: T_C,
        paths: ['src/api/pricing.ts'],
        status: 'held',
        grantedAt: clockNow,
        expiresAt: clockNow + 600_000,
        intent: 'conflicting work',
        editCount: 1,
        deferredEdits: [],
      },
    },
    clockNow,
  )

  nextSyncOutcome = 'conflict'
  const result = await client.callTool({
    name: 'hub_release_scope',
    arguments: { taskDone: true, summary: 'attempt' },
  })
  nextSyncOutcome = 'green'

  const structured = result.structuredContent as {
    released: boolean
    freedPaths: string[]
    syncResult: string
  }
  assert.equal(structured.released, false)
  assert.deepEqual(structured.freedPaths, [], 'paths a retained lease still holds are not freed paths')
  assert.equal(structured.syncResult, 'conflict')
  assert.equal(store.state.leases['lease-conflict']?.status, 'held')

  const text = (result.content as { type: string; text: string }[]).map((c) => c.text).join('\n')
  assert.match(text, /different changes to src\/api\/pricing\.ts/, 'the disagreeing file is named')
  assert.match(text, /every commit remains on the session branch/i)
  assert.doesNotMatch(text, /Auto-merging|CONFLICT \(/, 'no raw git text in an agent-facing reply')
  assert.doesNotMatch(text, /\byou\b/i)

  // This suite shares one store in order: put SESS_A back on T-RED with its lease, the
  // exact state the claim-refusal test below starts from.
  store.mutate('lease.status', { leaseId: 'lease-conflict', status: 'released' }, clockNow)
  store.mutate('task.update', { taskId: T_C, patch: { status: 'done' } }, clockNow)
  store.mutate('session.task', { sessionId: SESS_A, taskId: 'T-RED' }, clockNow)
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

test("hub_revert_session_task invokes the revert with this session's human as invoker", async () => {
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

test('a refused hub_claim_task runs no boundary sync and leaves the in-progress task untouched (§5)', async () => {
  // From the red-gate test: SESS_A is in_progress on T-RED with lease-red held.
  assert.equal(store.state.tasks['T-RED']?.status, 'in_progress')
  assert.equal(sessionOf(SESS_A).currentTaskId, 'T-RED')
  const syncsBefore = syncCalls.length

  // Nonexistent target.
  const missing = await client.callTool({ name: 'hub_claim_task', arguments: { taskId: 'T-99' } })
  const missingStructured = missing.structuredContent as { claimed: boolean; detail: string }
  assert.equal(missingStructured.claimed, false)
  assert.match(missingStructured.detail, /No task T-99 on the board/)

  // Done target.
  const done = await client.callTool({ name: 'hub_claim_task', arguments: { taskId: 'T-01' } })
  assert.equal((done.structuredContent as { claimed: boolean }).claimed, false)
  assert.match((done.structuredContent as { detail: string }).detail, /T-01 is done/)

  // Target blocked by a dependency that is NOT the caller's own in-progress task.
  createTask(store, { id: 'T-X', title: 'Open dep', area: 'backend' }, clockNow)
  createTask(store, { id: 'T-Y', title: 'Blocked work', area: 'backend', dependsOn: ['T-X'] }, clockNow)
  const blocked = await client.callTool({ name: 'hub_claim_task', arguments: { taskId: 'T-Y' } })
  assert.equal((blocked.structuredContent as { claimed: boolean }).claimed, false)
  assert.match((blocked.structuredContent as { detail: string }).detail, /T-Y depends on T-X/)

  // No refusal force-completed, published, or released anything.
  assert.equal(syncCalls.length, syncsBefore, 'no boundary sync ran for a refused claim')
  assert.equal(store.state.tasks['T-RED']?.status, 'in_progress')
  assert.equal(store.state.tasks['T-RED']?.claimedBy, SESS_A)
  assert.equal(sessionOf(SESS_A).currentTaskId, 'T-RED')
  assert.equal(store.state.leases['lease-red']?.status, 'held')
})

test("claiming a task whose only unmet dep is the caller's own in-progress task closes the boundary and succeeds", async () => {
  createTask(store, { id: 'T-NEXT', title: 'Follow-on work', area: 'backend', dependsOn: ['T-RED'] }, clockNow)
  const syncsBefore = syncCalls.length

  const result = await client.callTool({ name: 'hub_claim_task', arguments: { taskId: 'T-NEXT' } })
  const structured = result.structuredContent as { claimed: boolean }
  assert.equal(structured.claimed, true)

  // The boundary sync ran for the previous task, which is now genuinely done.
  assert.equal(syncCalls.length, syncsBefore + 1)
  assert.deepEqual(syncCalls.at(-1), { sessionId: SESS_A, taskId: 'T-RED', trigger: 'claim_next' })
  assert.equal(store.state.tasks['T-RED']?.status, 'done')
  assert.equal(store.state.tasks['T-NEXT']?.status, 'in_progress')
  assert.equal(store.state.tasks['T-NEXT']?.claimedBy, SESS_A)
  assert.equal(sessionOf(SESS_A).currentTaskId, 'T-NEXT')
})

test('hub_revert_session_task maps engine error and red outcomes to factual lines, never bare tokens', async () => {
  nextRevertOutcome = { result: 'error', reason: 'T-02 has no synced commits on switchboard/live' }
  const errored = await client.callTool({
    name: 'hub_revert_session_task',
    arguments: { taskId: 'T-02', reason: 'trying to roll back my own wip' },
  })
  const erroredStructured = errored.structuredContent as { result: string }
  assert.equal(erroredStructured.result, 'The revert did not complete: T-02 has no synced commits on switchboard/live.')
  const text = String((errored.content as { text: string }[])[0]?.text)
  assert.match(text, /has no synced commits on switchboard\/live/)
  assert.notEqual(text, 'error')

  nextRevertOutcome = { result: 'red' }
  const red = await client.callTool({
    name: 'hub_revert_session_task',
    arguments: { taskId: 'T-02', reason: 'second attempt' },
  })
  assert.match((red.structuredContent as { result: string }).result, /failed the build gate and is held/)
})

test('hub_get_contract on a name shared across kinds returns every match, kind-qualified', async () => {
  for (const [id, kind, lifecycle, version, shape] of [
    ['c-dup-type', 'type', 'implemented', 2, '{ id: string; qty: number }'],
    ['c-dup-env', 'env_var', 'proposed', 1, 'CART_ITEM_LIMIT: number'],
  ] as const) {
    store.mutate(
      'contract.upsert',
      {
        contract: {
          id,
          kind,
          name: 'CartItem',
          definedIn: kind === 'type' ? 'src/types.ts' : '',
          consumedBy: [],
          version,
          lastChangedBy: null,
          lifecycle,
          proposedShape: shape,
          parties: [],
        },
      },
      clockNow,
    )
  }

  const res = await client.callTool({ name: 'hub_get_contract', arguments: { name: 'CartItem' } })
  const structured = res.structuredContent as {
    found: boolean
    matches?: { kind: string; lifecycle: string; version: number }[]
  }
  assert.equal(structured.found, true)
  assert.equal(structured.matches?.length, 2, 'both contracts sharing the name are returned')
  assert.deepEqual(structured.matches!.map((m) => m.kind).sort(), ['env_var', 'type'])

  const text = String((res.content as { text: string }[])[0]?.text)
  assert.match(text, /2 contracts share the name CartItem: type, env_var/)
  assert.match(text, /\(type\) is implemented/)
  assert.match(text, /\(env_var\) is proposed/, 'the open proposal is reachable by name, not hidden')
})

test('hub_revert_session_task refuses an empty or whitespace reason before any engine call', async () => {
  const callsBefore = revertCalls.length

  const blank = await client.callTool({
    name: 'hub_revert_session_task',
    arguments: { taskId: 'T-01', reason: '   ' },
  })
  const blankText = (blank.structuredContent as { result: string }).result
  assert.match(blankText, /The revert did not run: the reason given is empty/)
  assert.match(blankText, /what was reverted and why/)

  // The zod schema refuses '' at the boundary — an MCP-level error, never a revert.
  const empty = await client
    .callTool({ name: 'hub_revert_session_task', arguments: { taskId: 'T-01', reason: '' } })
    .catch((err: unknown) => err)
  const refusedAtSchema = empty instanceof Error || (empty as { isError?: boolean }).isError === true
  assert.ok(refusedAtSchema, 'an empty reason never reaches the tool body')

  assert.equal(revertCalls.length, callsBefore, 'no revert ran for an empty reason')
})

test('hub_send_note to a gone session states it is gone and lands on the dashboard only', async () => {
  const SESS_C = 'cccccccc-1111-2222-3333-444444444444'
  registerSession(
    store,
    {
      sessionId: SESS_C,
      cloneId: 'clone-c',
      machine: 'c-mbp',
      at: clockNow,
      humanName: 'Bela',
      cwd: '/repo',
      workBranch: 'switchboard/cccccccc',
      baseSha: 'abc1234',
      agentKind: 'claude-code',
    },
    clockNow,
    { cloneId: 'clone-c', tokenFp: sessionIdentity.fingerprint('tok-c') },
  )
  store.mutate('session.status', { sessionId: SESS_C, status: 'gone' }, clockNow)
  const dashBefore = store.state.notices.filter((n) => n.toSessionId === 'dashboard').length

  const res = await client.callTool({
    name: 'hub_send_note',
    arguments: { text: 'heads up on the cart types', toSessionId: SESS_C },
  })
  const structured = res.structuredContent as {
    queued: boolean
    recipientSessionIds: string[]
    room: boolean
    detail?: string
  }
  assert.equal(structured.queued, true)
  assert.deepEqual(structured.recipientSessionIds, [], 'never reported as queued for the gone session')
  assert.match(String(structured.detail), /Bela's session is gone/)
  assert.match(String(structured.detail), /dashboard only/)

  assert.equal(
    noticesFor(SESS_C).filter((n) => /cart types/.test(n.message)).length,
    0,
    'nothing sits undeliverable in the gone session queue',
  )
  const dashboard = store.state.notices.filter((n) => n.toSessionId === 'dashboard')
  assert.ok(dashboard.length > dashBefore)
  assert.ok(
    dashboard.some((n) => /cart types/.test(n.message)),
    'the note itself reached the dashboard',
  )
  assert.ok(
    store.state.activity.some((e) => /cart types/.test(e.text)),
    'the exchange stays visible (§20)',
  )
})

test('a token-less or unknown-token connection still serves the tool list (project .mcp.json path)', async () => {
  // The committed project-scope .mcp.json carries no per-clone secret, so the
  // connection Claude Code opens on the FIRST session in a fresh clone has no
  // ?t=. A connection-level 401 would hide every tool from exactly the sessions
  // this path exists for.
  for (const query of ['', '?t=bogus'] as const) {
    const res = await fetch(`${baseUrl}/v1/mcp${query}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', params: {}, id: 1 }),
    })
    assert.equal(res.status, 200)
    const body = (await res.json()) as { result: { tools: { name: string; inputSchema: unknown }[] } }
    assert.equal(body.result.tools.length, 12)
    // Every tool advertises the identity argument the token-less path needs.
    for (const tool of body.result.tools) {
      const schema = tool.inputSchema as { properties?: Record<string, { description?: string }> }
      assert.ok(schema.properties?.sessionId, `${tool.name} has no sessionId argument`)
      assert.match(String(schema.properties.sessionId.description), /identifies the caller/)
      // The identity pair is advertised on EVERY tool, not just the read-only ones:
      // a state-changing tool that only advertised the id would be telling agents to
      // present the readable half alone.
      assert.ok(schema.properties?.sessionKey, `${tool.name} has no sessionKey argument`)
      assert.match(String(schema.properties.sessionKey.description), /not readable from the board/)
    }
  }
})

test('an Authorization bearer binds identity like ?t=, outranks the query, and ignores the sessionId argument', async () => {
  // The committed .mcp.json's header template (cli mcpjson.ts) lands here: the
  // clone token arrives as `Authorization: Bearer` instead of riding the URL.
  const viaHeader = new Client({ name: 'mcp-test-header', version: '1.0.0' })
  await viaHeader.connect(
    new StreamableHTTPClientTransport(new URL(`${baseUrl}/v1/mcp`), {
      requestInit: { headers: { Authorization: 'Bearer tok-a' } },
    }),
  )
  try {
    // Bound outright: no sessionId argument, no sessionKey, the call proceeds.
    const board = await viaHeader.callTool({ name: 'hub_get_board', arguments: {} })
    assert.equal(board.isError, undefined)
    assert.deepEqual(board.structuredContent, fakeBoard)

    // The binding wins over the argument pair: a bound caller naming a PEER's
    // session still acts as itself — the impersonation shape four earlier vulns
    // shared (identity from the request body instead of the credential) stays shut
    // on the header path.
    const before = noticesFor(SESS_B).length
    const note = await viaHeader.callTool({
      name: 'hub_send_note',
      arguments: { text: 'header-path attribution check', toSessionId: SESS_B, sessionId: SESS_B },
    })
    assert.equal(note.isError, undefined)
    const delivered = noticesFor(SESS_B).slice(before)
    assert.ok(delivered.some((n) => /header-path attribution check/.test(n.message)))
    assert.ok(
      delivered.every((n) => !/Maya/.test(n.message)),
      'the note is attributed to the token holder (Ansh), never to the session the argument named',
    )
  } finally {
    await viaHeader.close()
  }

  // Precedence: a presented bearer outranks whatever the URL carries. A stale
  // local-scope ?t= registration under a rotated token cannot demote a caller
  // whose header names the live credential.
  const headerOverQuery = new Client({ name: 'mcp-test-precedence', version: '1.0.0' })
  await headerOverQuery.connect(
    new StreamableHTTPClientTransport(new URL(`${baseUrl}/v1/mcp?t=bogus`), {
      requestInit: { headers: { Authorization: 'Bearer tok-a' } },
    }),
  )
  try {
    const board = await headerOverQuery.callTool({ name: 'hub_get_board', arguments: {} })
    assert.equal(board.isError, undefined)
  } finally {
    await headerOverQuery.close()
  }

  // An un-joined clone's expanded template is `Bearer ` with nothing after it
  // (`${SWITCHBOARD_CLONE_TOKEN:-}`): that reads as NO token — the token-less
  // path with its factual refusal — never as a bearer named "".
  const emptyBearer = await fetch(`${baseUrl}/v1/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: 'Bearer ',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      method: 'tools/call',
      params: { name: 'hub_get_board', arguments: {} },
      id: 1,
    }),
  })
  assert.equal(emptyBearer.status, 200)
  const emptyBody = (await emptyBearer.json()) as { result: { isError?: boolean; content: { text: string }[] } }
  assert.equal(emptyBody.result.isError, true)
  assert.match(String(emptyBody.result.content[0]?.text), /No clone token is present/)
})

test('a token-less call resolves identity from the sessionId + sessionKey pair, and refuses factually without one', async () => {
  const tokenless = new Client({ name: 'mcp-test-tokenless', version: '1.0.0' })
  await tokenless.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/v1/mcp`)))
  try {
    // No sessionId: the refusal states both halves (no token, no argument) and
    // names the arguments that resolve it.
    const unresolved = await tokenless.callTool({ name: 'hub_get_board', arguments: {} })
    assert.equal(unresolved.isError, true)
    const unresolvedText = String((unresolved.content as { text: string }[])[0]?.text)
    assert.match(unresolvedText, /No clone token is present/)
    assert.match(unresolvedText, /sessionId argument/)
    assert.match(unresolvedText, /sessionKey/)
    assert.doesNotMatch(unresolvedText, /\byou\b|please|do not/i)

    // A registered, live session's own id AND key: the call proceeds exactly as a
    // bound one. This is the §5b first-session path, intact.
    const board = await tokenless.callTool({
      name: 'hub_get_board',
      arguments: { sessionId: SESS_A, sessionKey: keyOf(SESS_A) },
    })
    assert.equal(board.isError, undefined)
    assert.deepEqual(board.structuredContent, fakeBoard)

    // An unregistered id refuses without inventing a session.
    const unknown = await tokenless.callTool({
      name: 'hub_get_board',
      arguments: { sessionId: 'ffffffff-9999-9999-9999-999999999999', sessionKey: keyOf(SESS_A) },
    })
    assert.equal(unknown.isError, true)
    assert.match(String((unknown.content as { text: string }[])[0]?.text), /No session ffffffff is registered/)

    // Actions bind to the named session, not to some default: the note is
    // attributed to Maya's session and reaches Ansh's.
    const noticesBefore = noticesFor(SESS_A).length
    const note = await tokenless.callTool({
      name: 'hub_send_note',
      arguments: {
        sessionId: SESS_B,
        sessionKey: keyOf(SESS_B),
        text: 'pricing fixture needs a variant',
        toSessionId: SESS_A,
      },
    })
    assert.deepEqual((note.structuredContent as { recipientSessionIds: string[] }).recipientSessionIds, [SESS_A])
    const relayed = noticesFor(SESS_A)
      .slice(noticesBefore)
      .find((n) => /pricing fixture/.test(n.message))
    assert.ok(relayed)
    assert.match(relayed.message, /^Note from Maya's session: /)
  } finally {
    await tokenless.close()
  }
})

// REGRESSION: a session id is a NAME, not a credential. Every agent is handed its own
// id at SessionStart and hub_get_board reports peers' ids in heldScopes, so an id that
// authorised by itself let any reachable client become any peer — and the reachable
// escalation was not a read: hub_release_scope{taskDone} runs that peer's task-boundary
// sync, squash-merging its branch onto the live branch and pushing to origin. That is
// the capability ops.ts withholds from agents and /v1/ops gates behind the board key.
test('a peer session id alone takes nothing: no key, wrong key and a peer key are all refused', async () => {
  const tokenless = new Client({ name: 'mcp-test-escalation', version: '1.0.0' })
  await tokenless.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/v1/mcp`)))

  const T_PEER = 'T-PEER'
  createTask(store, { id: T_PEER, title: 'Peer work', area: 'backend' }, clockNow)
  store.mutate('task.update', { taskId: T_PEER, patch: { status: 'in_progress', claimedBy: SESS_B } }, clockNow)
  store.mutate('session.task', { sessionId: SESS_B, taskId: T_PEER }, clockNow)
  const peerLeaseId = 'lease-peer-escalation'
  store.mutate(
    'lease.create',
    {
      lease: {
        id: peerLeaseId,
        sessionId: SESS_B,
        humanId: 'maya',
        taskId: T_PEER,
        paths: ['ui/consumer.ts'],
        status: 'held',
        grantedAt: clockNow,
        expiresAt: clockNow + 600_000,
        intent: 'half-finished, not shippable',
        editCount: 3,
        deferredEdits: [],
      },
    },
    clockNow,
  )
  const syncsBefore = syncCalls.length

  try {
    // The attacker's own id is legitimate, so it reads the board — and the board
    // reports the peer's session id, exactly as before. That is the whole point:
    // reading the id is not the vulnerability; the id authorising was.
    const board = await tokenless.callTool({
      name: 'hub_get_board',
      arguments: { sessionId: SESS_A, sessionKey: keyOf(SESS_A) },
    })
    assert.equal(board.isError, undefined)

    // Three shapes of the same attempt on the peer's scope, all refused.
    const attempts = [
      { label: 'no key at all', args: { sessionId: SESS_B, taskDone: true } },
      { label: 'a guessed key', args: { sessionId: SESS_B, sessionKey: 'not-the-right-key', taskDone: true } },
      // The caller's OWN key never travels: it is bound to its own id, not to any id.
      { label: "the caller's own key", args: { sessionId: SESS_B, sessionKey: keyOf(SESS_A), taskDone: true } },
    ]
    for (const attempt of attempts) {
      const res = await tokenless.callTool({ name: 'hub_release_scope', arguments: attempt.args })
      assert.equal(res.isError, true, `${attempt.label} was accepted`)
      const text = String((res.content as { text: string }[])[0]?.text)
      assert.match(text, /does not match the key that session holds/, attempt.label)
      // The refusal is the same line in all three cases — it is not an oracle for
      // which half was wrong, nor for anything about the named session's state.
      assert.doesNotMatch(text, /Maya|in progress|lease/i, attempt.label)
    }

    // Nothing moved: no sync ran, the lease is still held, the task is still Maya's.
    assert.equal(syncCalls.length, syncsBefore, 'a refused call must not run the peer task-boundary sync')
    assert.equal(store.state.leases[peerLeaseId]?.status, 'held')
    assert.equal(store.state.tasks[T_PEER]?.status, 'in_progress')
    assert.equal(store.state.tasks[T_PEER]?.claimedBy, SESS_B)

    // And the key that DOES work is the peer's own: the fix closes an escalation,
    // it does not close the legitimate token-less path.
    const own = await tokenless.callTool({
      name: 'hub_release_scope',
      arguments: { sessionId: SESS_B, sessionKey: keyOf(SESS_B), taskDone: true },
    })
    assert.equal(own.isError, undefined)
    assert.equal((own.structuredContent as { released: boolean }).released, true)
    assert.equal(syncCalls.length, syncsBefore + 1)
  } finally {
    await tokenless.close()
  }
})

// REGRESSION: hub_revert_session_task took a taskId and nothing else — it never compared
// the caller to the task's claimant. Any agent could therefore revert any peer's
// completed task: a revert commit pushed to the live branch, the peer's work rolled off
// it, the peer's task back in the open pool. That is a superset of force-release and
// cancel-task, which ops.ts deliberately keeps off the agent surface and /v1/ops gates
// behind the board key. An agent reverts what its own session completed; the board's
// revert control (board-key gated, invoker 'the board') still reverts anything.
test('hub_revert_session_task refuses a task another session completed and names the control that runs it', async () => {
  const T_OTHER = 'T-OTHER'
  createTask(store, { id: T_OTHER, title: 'Maya work', area: 'backend' }, clockNow)
  store.mutate(
    'task.update',
    { taskId: T_OTHER, patch: { status: 'done', claimedBy: SESS_B, liveSha: 'feedface' } },
    clockNow,
  )
  const callsBefore = revertCalls.length

  // The token path is an agent path too: what is refused is whose task it is, not how
  // the caller identified itself.
  const bound = await client.callTool({
    name: 'hub_revert_session_task',
    arguments: { taskId: T_OTHER, reason: 'rolling back a peer' },
  })
  const boundText = (bound.structuredContent as { result: string }).result
  assert.match(boundText, /claimed by Maya's session, not by this session/)
  assert.match(boundText, /board's revert control, which the capability key gates/)
  assert.doesNotMatch(boundText, /\byou\b|please|do not/i)

  // Same on the token-less path, where the caller names and proves its own identity.
  const tokenless = new Client({ name: 'mcp-test-revert', version: '1.0.0' })
  await tokenless.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/v1/mcp`)))
  try {
    const named = await tokenless.callTool({
      name: 'hub_revert_session_task',
      arguments: { sessionId: SESS_A, sessionKey: keyOf(SESS_A), taskId: T_OTHER, reason: 'same attempt' },
    })
    assert.match((named.structuredContent as { result: string }).result, /not by this session/)
  } finally {
    await tokenless.close()
  }

  // A task nobody claims is nobody's to revert either.
  store.mutate('task.update', { taskId: T_OTHER, patch: { claimedBy: null } }, clockNow)
  const unclaimed = await client.callTool({
    name: 'hub_revert_session_task',
    arguments: { taskId: T_OTHER, reason: 'orphan' },
  })
  assert.match((unclaimed.structuredContent as { result: string }).result, /claimed by no session on this board/)

  assert.equal(revertCalls.length, callsBefore, "a peer's task reached the revert engine")
  assert.equal(store.state.tasks[T_OTHER]?.status, 'done', "the peer's task moved")

  // The session's OWN completed task still reverts: the fix closes an escalation, not
  // the tool.
  store.mutate('task.update', { taskId: T_OTHER, patch: { claimedBy: SESS_A } }, clockNow)
  const own = await client.callTool({
    name: 'hub_revert_session_task',
    arguments: { taskId: T_OTHER, reason: 'wrong data model' },
  })
  assert.match((own.structuredContent as { result: string }).result, /T-OTHER was reverted by Ansh/)
  assert.equal(revertCalls.length, callsBefore + 1)
})

// The key is what a caller POSSESSES, so it must never be reachable by reading: it is
// derived rather than stored, so it is in no snapshot, no notice and no activity entry.
test('no session key appears anywhere in hub state or in a board snapshot', async () => {
  const keys = Object.keys(store.state.sessions).map((id) => keyOf(id))
  assert.ok(keys.length > 0)
  const serialized = JSON.stringify(store.state)
  for (const key of keys) {
    assert.ok(!serialized.includes(key), 'a session key reached HubState')
  }
  const board = await client.callTool({ name: 'hub_get_board', arguments: {} })
  const boardText = JSON.stringify(board.structuredContent) + JSON.stringify(board.content)
  for (const key of keys) {
    assert.ok(!boardText.includes(key), 'a session key reached hub_get_board')
  }
})

test('a gone session id is refused, and a valid token outranks any sessionId argument', async () => {
  const SESS_GONE = 'dddddddd-1111-2222-3333-444444444444'
  registerSession(
    store,
    {
      sessionId: SESS_GONE,
      cloneId: 'clone-d',
      machine: 'd-mbp',
      at: clockNow,
      humanName: 'Rui',
      cwd: '/repo',
      workBranch: 'switchboard/dddddddd',
      baseSha: 'abc1234',
      agentKind: 'claude-code',
    },
    clockNow,
    { cloneId: 'clone-d', tokenFp: sessionIdentity.fingerprint('tok-d') },
  )
  store.mutate('session.status', { sessionId: SESS_GONE, status: 'gone' }, clockNow)

  const tokenless = new Client({ name: 'mcp-test-gone', version: '1.0.0' })
  await tokenless.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/v1/mcp`)))
  try {
    const gone = await tokenless.callTool({
      name: 'hub_get_notices',
      arguments: { sessionId: SESS_GONE, sessionKey: keyOf(SESS_GONE) },
    })
    assert.equal(gone.isError, true)
    assert.match(String((gone.content as { text: string }[])[0]?.text), /Rui's session is recorded as gone/)
  } finally {
    await tokenless.close()
  }

  // tok-a binds clone-a → SESS_A. A sessionId argument naming another session
  // never overrides it: the token is the stronger binding (unchanged behavior).
  const noticesBefore = noticesFor(SESS_A).length
  const note = await client.callTool({
    name: 'hub_send_note',
    arguments: { sessionId: SESS_B, sessionKey: keyOf(SESS_B), text: 'token binding wins', toSessionId: SESS_B },
  })
  assert.deepEqual((note.structuredContent as { recipientSessionIds: string[] }).recipientSessionIds, [SESS_B])
  const relayed = store.state.notices.find((n) => /token binding wins/.test(n.message))
  assert.ok(relayed)
  assert.match(relayed.message, /^Note from Ansh's session: /, 'the token-bound session is the author')
  assert.equal(noticesFor(SESS_A).length, noticesBefore, 'the argument did not re-target the call')
})

test('every MCP tool argument carries a description, hub_get_notices drops readOnlyHint, and hub_send_note omits room', async () => {
  const { tools } = await client.listTools()
  assert.ok(tools.length >= 12)
  for (const tool of tools) {
    const props = (tool.inputSchema as { properties?: Record<string, { description?: string }> }).properties ?? {}
    for (const [arg, schema] of Object.entries(props)) {
      assert.ok(
        typeof schema.description === 'string' && schema.description.trim().length > 0,
        `${tool.name}.${arg} is missing a description`,
      )
    }
  }
  const noticesTool = tools.find((t) => t.name === 'hub_get_notices')
  assert.ok(noticesTool)
  assert.notEqual(noticesTool.annotations?.readOnlyHint, true)

  const sendNoteTool = tools.find((t) => t.name === 'hub_send_note')
  assert.ok(sendNoteTool)
  const noteProps = (sendNoteTool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {}
  assert.equal('room' in noteProps, false)
})

test('blank inputs are refused factually and legacy room argument on hub_send_note is tolerated', async () => {
  const blankNote = await client.callTool({ name: 'hub_send_note', arguments: { text: '   ' } })
  assert.equal((blankNote.structuredContent as { queued: boolean }).queued, false)
  assert.match(String((blankNote.content as { text: string }[])[0]?.text), /cannot be empty/i)

  const legacyRoom = await client.callTool({
    name: 'hub_send_note',
    arguments: { text: 'legacy caller check', toSessionId: SESS_B, room: false },
  })
  assert.equal((legacyRoom.structuredContent as { queued: boolean }).queued, true)

  const blankContractName = await client.callTool({
    name: 'hub_propose_contract',
    arguments: { kind: 'type', name: '  ', shape: '{ id: string }' },
  })
  assert.equal((blankContractName.structuredContent as { ok: boolean }).ok, false)

  const blankContractShape = await client.callTool({
    name: 'hub_propose_contract',
    arguments: { kind: 'type', name: 'EmptyShape', shape: '' },
  })
  assert.equal((blankContractShape.structuredContent as { ok: boolean }).ok, false)

  const blankFinding = await client.callTool({ name: 'hub_report_finding', arguments: { text: ' ' } })
  assert.equal((blankFinding.structuredContent as { queued: boolean }).queued, false)

  const blankHelp = await client.callTool({ name: 'hub_request_help', arguments: { text: '' } })
  assert.equal((blankHelp.structuredContent as { queued: boolean }).queued, false)
})
