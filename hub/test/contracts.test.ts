// Contract system: parser fixtures + the §10–12 lifecycle (propose, amend, settle by
// window and by all-heard, drift, implicit proposals, refresh preservation).

import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Store, emptyState } from '../src/state.ts'
import type { Contract, ScopeLease, Session, Task } from '../src/types.ts'
import { drainForSession, pendingFor } from '../src/notices.ts'
import { claimTask } from '../src/tasks.ts'
import { parseContracts } from '../src/contracts/parser.ts'
import { contractsTouchedBy, refreshContracts } from '../src/contracts/registry.ts'
import {
  DEFAULT_SETTLE_SECONDS,
  joinOpenProposals,
  markImplemented,
  onDefinerLeaseGranted,
  proposeContract,
  respondContract,
  settleSweep,
} from '../src/contracts/lifecycle.ts'

// ---- fixture tree ----

const FIXTURE: Record<string, string> = {
  'app/api/cart/items/route.ts': [
    'export async function POST(req: Request) {',
    '  const body = await req.json()',
    '  return Response.json({ ok: true, body })',
    '}',
  ].join('\n'),
  'server/api.ts': [
    "import express from 'express'",
    'export const router = express.Router()',
    "router.get('/api/health', (_req: unknown, res: { json: (v: unknown) => void }) => {",
    '  res.json({ ok: true })',
    '})',
  ].join('\n'),
  'src/types.ts': [
    'export type CartItem = { productId: string; variantId: string; qty: number }',
    'export interface CartState { items: CartItem[] }',
  ].join('\n'),
  'src/components/CartWidget.tsx': [
    'type CartWidgetProps = { items: string[]; onAdd: (id: string) => void }',
    'export function CartWidget(props: CartWidgetProps) {',
    '  return null',
    '}',
  ].join('\n'),
  'src/app/page.tsx': [
    "import { CartWidget } from '../components/CartWidget.tsx'",
    'export function Page() {',
    '  return CartWidget',
    '}',
  ].join('\n'),
  'src/cart/client.ts': [
    "import type { CartItem } from '../types.ts'",
    "const token = process.env.OTHER_TOKEN ?? ''",
    'export async function addItem(item: CartItem): Promise<void> {',
    "  await fetch('/api/cart/items', { method: 'POST', headers: { authorization: token }, body: JSON.stringify(item) })",
    '}',
  ].join('\n'),
  'src/lib/env.ts': ["export const apiUrl = process.env.API_URL ?? 'http://localhost:3000'"].join('\n'),
  'app/api/items/[id]/route.ts': [
    'export async function GET(req: Request) {',
    '  return Response.json({ ok: true })',
    '}',
    'export async function PUT(req: Request) {',
    '  return Response.json({ ok: true })',
    '}',
  ].join('\n'),
  'src/items/client.ts': [
    'export async function getItem(id: string): Promise<unknown> {',
    '  const res = await fetch(`/api/items/${id}`)',
    '  return res.json()',
    '}',
  ].join('\n'),
  '.env.example': 'API_URL=http://localhost:3000\n',
  'node_modules/pkg/index.ts': 'export type ShouldNotAppear = number',
  'dist/out.ts': 'export type AlsoHidden = number',
}

const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-contracts-'))
for (const [rel, content] of Object.entries(FIXTURE)) {
  const abs = path.join(fixtureDir, rel)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, content)
}
const tree = Object.keys(FIXTURE)

after(() => fs.rmSync(fixtureDir, { recursive: true, force: true }))

// ---- helpers ----

function idFactory(prefix: string): () => string {
  let n = 0
  return () => `${prefix}-${(n += 1)}`
}

function makeSession(id: string, humanName: string, at: number): Session {
  return {
    id,
    humanId: humanName.toLowerCase(),
    humanName,
    machine: `${humanName.toLowerCase()}-mbp`,
    cloneId: `clone-${id}`,
    agentKind: 'claude-code',
    status: 'active',
    lastSeen: at,
    lastPrompt: '',
    currentTaskId: null,
    color: '#7dd3fc',
    sync: { workBranch: `switchboard/${id}`, baseSha: 'abc123', behindLive: 0, lastPullAt: at, lastPullOk: true },
    health: { state: 'working' },
  }
}

const DEFINER = 'app/api/cart/items/route.ts'
const CONSUMER = 'src/cart/client.ts'
const ROUTE = 'POST /api/cart/items'
const T0 = 1_000_000

/** Alice's task touches the route definer; Bob's task touches its consumer. */
function seededStore(): Store {
  const store = new Store(
    emptyState({ name: 'fixture', remote: 'origin', baseBranch: 'main', liveBranch: 'switchboard/live' }),
    null,
  )
  store.mutate('session.register', { session: makeSession('sess-a', 'Alice', T0) }, T0)
  store.mutate('session.register', { session: makeSession('sess-b', 'Bob', T0) }, T0)
  const taskA: Task = {
    id: 'T-01',
    title: 'Build cart route',
    area: 'backend',
    suggestedPaths: [DEFINER],
    dependsOn: [],
    status: 'in_progress',
    claimedBy: 'sess-a',
  }
  const taskB: Task = {
    id: 'T-02',
    title: 'Cart client',
    area: 'frontend',
    suggestedPaths: [CONSUMER],
    dependsOn: ['T-01'],
    status: 'in_progress',
    claimedBy: 'sess-b',
  }
  store.mutate('task.create', { task: taskA }, T0)
  store.mutate('task.create', { task: taskB }, T0)
  store.mutate('session.task', { sessionId: 'sess-a', taskId: 'T-01' }, T0)
  store.mutate('session.task', { sessionId: 'sess-b', taskId: 'T-02' }, T0)
  refreshContracts(store, fixtureDir, tree, T0)
  return store
}

function contract(store: Store, id: string): Contract {
  const c = store.state.contracts[id]
  assert.ok(c, `contract ${id} exists`)
  return c
}

// ---- parser ----

test('parser: routes, types, component props, env vars, consumers, skip dirs', () => {
  const contracts = parseContracts(fixtureDir, tree)
  const byId = new Map(contracts.map((c) => [c.id, c]))

  const route = byId.get(`http_route:${ROUTE}`)
  assert.ok(route)
  assert.equal(route.definedIn, DEFINER)
  assert.deepEqual(route.consumedBy, [CONSUMER]) // hits the route string literally
  assert.equal(route.lifecycle, 'implemented')
  assert.equal(route.version, 1)
  assert.equal(route.lastChangedBy, null)
  assert.deepEqual(route.parties, [])

  const health = byId.get('http_route:GET /api/health')
  assert.ok(health)
  assert.equal(health.definedIn, 'server/api.ts')
  assert.deepEqual(health.consumedBy, [])

  // Dynamic route: real callers write fetch(`/api/items/${id}`), which never
  // contains the literal '[id]' — consumers match on the static prefix.
  const itemGet = byId.get('http_route:GET /api/items/[id]')
  assert.ok(itemGet)
  assert.equal(itemGet.definedIn, 'app/api/items/[id]/route.ts')
  assert.deepEqual(itemGet.consumedBy, ['src/items/client.ts'])
  const itemPut = byId.get('http_route:PUT /api/items/[id]')
  assert.ok(itemPut)
  assert.deepEqual(itemPut.consumedBy, ['src/items/client.ts'])

  const cartItem = byId.get('type:CartItem')
  assert.ok(cartItem)
  assert.equal(cartItem.definedIn, 'src/types.ts')
  assert.deepEqual(cartItem.consumedBy, [CONSUMER]) // relative-import resolution
  const cartState = byId.get('type:CartState')
  assert.ok(cartState)
  assert.deepEqual(cartState.consumedBy, [CONSUMER])

  const props = byId.get('component_prop:CartWidgetProps')
  assert.ok(props)
  assert.equal(props.definedIn, 'src/components/CartWidget.tsx')
  assert.deepEqual(props.consumedBy, ['src/app/page.tsx'])
  // Route handlers with capitalized builtin params are not components.
  assert.equal(byId.has('component_prop:Request'), false)

  const apiUrl = byId.get('env_var:API_URL')
  assert.ok(apiUrl)
  assert.equal(apiUrl.definedIn, '.env.example') // documented there → it is the definer
  assert.deepEqual(apiUrl.consumedBy, ['src/lib/env.ts'])
  const otherToken = byId.get('env_var:OTHER_TOKEN')
  assert.ok(otherToken)
  assert.equal(otherToken.definedIn, CONSUMER) // not in .env.example → first reader stands in
  assert.deepEqual(otherToken.consumedBy, [])

  assert.equal(byId.has('type:ShouldNotAppear'), false) // node_modules skipped
  assert.equal(byId.has('type:AlsoHidden'), false) // dist skipped
})

test('registry: contractsTouchedBy matches on definedIn', () => {
  const store = seededStore()
  const ids = contractsTouchedBy(store.state, ['src/types.ts']).map((c) => c.id).sort()
  assert.deepEqual(ids, ['type:CartItem', 'type:CartState'])
  assert.deepEqual(contractsTouchedBy(store.state, ['no/such/file.ts']), [])
})

// ---- lifecycle ----

test('propose: version bump, parties from routing, notices to every party', () => {
  const store = seededStore()
  const t1 = T0 + 60_000
  const c = proposeContract(store, {
    sessionId: 'sess-a',
    kind: 'http_route',
    name: ROUTE,
    shape: 'payload { productId: string, qty: number }',
    now: t1,
    newId: idFactory('p'),
  })
  assert.equal(c.lifecycle, 'proposed')
  assert.equal(c.version, 2) // existed at v1 implemented
  assert.equal(c.settlesAt, t1 + DEFAULT_SETTLE_SECONDS * 1000)
  assert.equal(c.lastChangedBy, 'sess-a')
  assert.deepEqual([...c.parties].sort(), ['sess-a', 'sess-b'])

  const bNotice = pendingFor(store.state, 'sess-b').find((n) => n.kind === 'contract_proposed')
  assert.ok(bNotice)
  assert.match(bNotice.message, /proposed by Alice's session/)
  assert.match(bNotice.message, /payload \{ productId: string, qty: number \}/)
  assert.match(bNotice.message, /90 seconds/)
  assert.ok(pendingFor(store.state, 'sess-a').some((n) => n.kind === 'contract_proposed'))
})

test('amend: re-broadcast to all parties as fact, settling window resets', () => {
  const store = seededStore()
  const t1 = T0 + 60_000
  const t2 = t1 + 30_000
  proposeContract(store, {
    sessionId: 'sess-a',
    kind: 'http_route',
    name: ROUTE,
    shape: 'payload { productId: string, qty: number }',
    now: t1,
    newId: idFactory('p'),
  })
  const res = respondContract(store, {
    sessionId: 'sess-b',
    contractName: ROUTE,
    response: 'amend',
    detail: 'the response also carries quantity',
    now: t2,
    newId: idFactory('r'),
  })
  assert.ok(res.ok)
  assert.equal(res.contract.settlesAt, t2 + DEFAULT_SETTLE_SECONDS * 1000)

  const aNotices = pendingFor(store.state, 'sess-a').filter((n) => n.kind === 'contract_proposed')
  const amendment = aNotices.find((n) => n.relatedSessionId === 'sess-b')
  assert.ok(amendment)
  assert.match(amendment.message, /amendment from Bob's session: the response also carries quantity/)

  // Authorship of the live content moved to the amender: the next 1s sweep does
  // NOT settle while the original proposer's amendment notice is undelivered.
  assert.equal(res.contract.lastChangedBy, 'sess-b')
  assert.deepEqual(settleSweep(store, t2 + 1000, idFactory('s0')), [])
  assert.equal(contract(store, `http_route:${ROUTE}`).lifecycle, 'proposed')

  // The proposer's next hook drains the amendment; silence after that is consent.
  drainForSession(store, 'sess-a', t2 + 2000)
  const settled = settleSweep(store, t2 + 3000, idFactory('s1'))
  assert.equal(settled.length, 1)
  assert.equal(contract(store, `http_route:${ROUTE}`).lifecycle, 'agreed')
})

test('greenfield proposal: the room is party, the sweep waits, a response finds it open', () => {
  const store = seededStore()
  const t1 = T0 + 60_000
  const NAME = 'POST /api/wishlist'
  const c = proposeContract(store, {
    sessionId: 'sess-a',
    kind: 'http_route',
    name: NAME,
    shape: 'payload { productId: string }',
    now: t1,
    newId: idFactory('g'),
  })
  // No code graph exists yet: every live session is a party and each hears it.
  assert.deepEqual([...c.parties].sort(), ['sess-a', 'sess-b'])
  assert.ok(pendingFor(store.state, 'sess-b').some((n) => n.kind === 'contract_proposed' && n.contractName === NAME))

  // The next 1s sweep leaves it open: sess-b has not heard the proposal.
  assert.deepEqual(settleSweep(store, t1 + 1000, idFactory('s0')), [])
  assert.equal(contract(store, `http_route:${NAME}`).lifecycle, 'proposed')

  // A response 5 seconds in finds the proposal open, and all-heard settles it.
  const res = respondContract(store, {
    sessionId: 'sess-b',
    contractName: NAME,
    response: 'accept',
    now: t1 + 5000,
    newId: idFactory('r'),
  })
  assert.equal(res.ok, true)
  const settled = settleSweep(store, t1 + 6000, idFactory('s1'))
  assert.equal(settled.length, 1)
  assert.equal(contract(store, `http_route:${NAME}`).lifecycle, 'agreed')
})

test('greenfield proposal with a lone session settles only by window expiry', () => {
  const store = new Store(
    emptyState({ name: 'fixture', remote: 'origin', baseBranch: 'main', liveBranch: 'switchboard/live' }),
    null,
  )
  store.mutate('session.register', { session: makeSession('sess-a', 'Alice', T0) }, T0)
  const t1 = T0 + 60_000
  proposeContract(store, {
    sessionId: 'sess-a',
    kind: 'http_route',
    name: 'POST /api/wishlist',
    shape: 'payload { productId: string }',
    now: t1,
    newId: idFactory('g'),
  })
  // All-heard is vacuous with no party but the proposer: the 1s sweep never settles it.
  assert.deepEqual(settleSweep(store, t1 + 1000, idFactory('s0')), [])
  assert.equal(contract(store, 'http_route:POST /api/wishlist').lifecycle, 'proposed')

  const settled = settleSweep(store, t1 + DEFAULT_SETTLE_SECONDS * 1000 + 1, idFactory('s1'))
  assert.equal(settled.length, 1)
  assert.equal(contract(store, 'http_route:POST /api/wishlist').lifecycle, 'agreed')
})

test('late joiner via claim: a task on a consumer path joins the parties mid-window', () => {
  const store = seededStore()
  const t1 = T0 + 60_000
  proposeContract(store, {
    sessionId: 'sess-a',
    kind: 'http_route',
    name: ROUTE,
    shape: 'payload { productId: string, qty: number }',
    now: t1,
    newId: idFactory('p'),
  })
  // Carol registers 20s into the window and claims a task touching the consumer.
  const t2 = t1 + 20_000
  store.mutate('session.register', { session: makeSession('sess-c', 'Carol', t2) }, t2)
  const taskC: Task = {
    id: 'T-03',
    title: 'Cart client polish',
    area: 'frontend',
    suggestedPaths: [CONSUMER],
    dependsOn: [],
    status: 'open',
    claimedBy: null,
  }
  store.mutate('task.create', { task: taskC }, t2)
  const claim = claimTask(store, 'sess-c', 'T-03', t2, idFactory('l'))
  assert.equal(claim.ok, true)

  const c = contract(store, `http_route:${ROUTE}`)
  assert.ok(c.parties.includes('sess-c'))
  const notice = pendingFor(store.state, 'sess-c').find((n) => n.kind === 'contract_proposed')
  assert.ok(notice)
  assert.match(notice.message, /70 seconds/) // the remaining window, not a fresh 90

  // As a party with an undelivered copy, Carol parks the all-heard settle.
  assert.deepEqual(settleSweep(store, t2 + 1000, idFactory('s0')), [])
})

test('late joiner via registration: a new session joins open greenfield proposals', () => {
  const store = seededStore()
  const t1 = T0 + 60_000
  const NAME = 'POST /api/wishlist'
  proposeContract(store, {
    sessionId: 'sess-a',
    kind: 'http_route',
    name: NAME,
    shape: 'payload { productId: string }',
    now: t1,
    newId: idFactory('g'),
  })
  const t2 = t1 + 30_000
  store.mutate('session.register', { session: makeSession('sess-c', 'Carol', t2) }, t2)
  joinOpenProposals(store, { sessionId: 'sess-c', paths: [], newSession: true, now: t2, newId: idFactory('j') })

  const c = contract(store, `http_route:${NAME}`)
  assert.ok(c.parties.includes('sess-c'))
  const notice = pendingFor(store.state, 'sess-c').find((n) => n.kind === 'contract_proposed' && n.contractName === NAME)
  assert.ok(notice)
  assert.match(notice.message, /60 seconds/) // the remaining window

  // A plain re-registration does not duplicate the party or the notice.
  joinOpenProposals(store, { sessionId: 'sess-c', paths: [], newSession: true, now: t2 + 1000, newId: idFactory('j2') })
  const again = contract(store, `http_route:${NAME}`)
  assert.equal(again.parties.filter((pid) => pid === 'sess-c').length, 1)
})

test('settle by window expiry, then markImplemented on build-gated sync', () => {
  const store = seededStore()
  const t1 = T0 + 60_000
  proposeContract(store, {
    sessionId: 'sess-a',
    kind: 'http_route',
    name: ROUTE,
    shape: 'payload { productId: string, qty: number }',
    now: t1,
    newId: idFactory('p'),
  })
  // Bob has not been heard and the window is open: nothing settles.
  assert.deepEqual(settleSweep(store, t1 + 1000, idFactory('s0')), [])

  const settled = settleSweep(store, t1 + DEFAULT_SETTLE_SECONDS * 1000 + 1, idFactory('s'))
  assert.equal(settled.length, 1)
  assert.equal(contract(store, `http_route:${ROUTE}`).lifecycle, 'agreed')
  const agreedNotice = pendingFor(store.state, 'sess-b').find((n) => /is agreed/.test(n.message))
  assert.ok(agreedNotice)
  assert.equal(agreedNotice.kind, 'contract_changed')

  const t3 = t1 + 200_000
  const flipped = markImplemented(store, [ROUTE], t3, idFactory('m'))
  assert.equal(flipped.length, 1)
  assert.equal(contract(store, `http_route:${ROUTE}`).lifecycle, 'implemented')
  assert.ok(pendingFor(store.state, 'sess-b').some((n) => /implemented and pinned/.test(n.message)))
})

test('settle by all-heard: accept records the party, sweep settles before expiry', () => {
  const store = seededStore()
  const t1 = T0 + 60_000
  proposeContract(store, {
    sessionId: 'sess-a',
    kind: 'http_route',
    name: ROUTE,
    shape: 'payload { productId: string, qty: number }',
    now: t1,
    newId: idFactory('p'),
  })
  assert.deepEqual(settleSweep(store, t1 + 1000, idFactory('s0')), [])
  assert.equal(contract(store, `http_route:${ROUTE}`).lifecycle, 'proposed')

  const res = respondContract(store, {
    sessionId: 'sess-b',
    contractName: ROUTE,
    response: 'accept',
    now: t1 + 2000,
    newId: idFactory('r'),
  })
  assert.ok(res.ok)

  const settled = settleSweep(store, t1 + 3000, idFactory('s'))
  assert.equal(settled.length, 1)
  const c = contract(store, `http_route:${ROUTE}`)
  assert.equal(c.lifecycle, 'agreed')
  assert.ok((c.settlesAt as number) > t1 + 3000) // settled before the window closed
})

test('drift: definer lease fires consumer notices and opens an implicit proposal', () => {
  const store = seededStore()
  const t1 = T0 + 60_000
  const lease: ScopeLease = {
    id: 'L1',
    sessionId: 'sess-a',
    humanId: 'alice',
    taskId: 'T-01',
    paths: [DEFINER],
    status: 'held',
    grantedAt: t1,
    expiresAt: t1 + 600_000,
    intent: 'reshape the cart route payload',
    editCount: 1,
    deferredEdits: [],
  }
  store.mutate('lease.create', { lease }, t1)
  onDefinerLeaseGranted(store, { lease, now: t1, newId: idFactory('d') })

  const bPending = pendingFor(store.state, 'sess-b')
  const drift = bPending.find((n) => n.kind === 'contract_changed')
  assert.ok(drift)
  assert.match(drift.message, /was modified by Alice's session under a minute ago/)
  assert.match(drift.message, new RegExp(`It defines ${ROUTE}, which ${CONSUMER} consumes`))

  // Unproposed drift folds back into the negotiation machinery (§12).
  const c = contract(store, `http_route:${ROUTE}`)
  assert.equal(c.lifecycle, 'proposed')
  assert.equal(c.version, 2)
  assert.equal(c.lastChangedBy, 'sess-a')
  assert.equal(c.settlesAt, t1 + DEFAULT_SETTLE_SECONDS * 1000)
  assert.ok(c.parties.includes('sess-b'))
  const implicit = bPending.find((n) => n.kind === 'contract_proposed')
  assert.ok(implicit)
  assert.match(implicit.message, /entered proposed/)
  assert.match(implicit.message, /without a prior proposal/)
})

test('drift on an already-proposed contract does not bump the version again', () => {
  const store = seededStore()
  const t1 = T0 + 60_000
  proposeContract(store, {
    sessionId: 'sess-a',
    kind: 'http_route',
    name: ROUTE,
    shape: 'payload { productId: string, qty: number }',
    now: t1,
    newId: idFactory('p'),
  })
  const lease: ScopeLease = {
    id: 'L1',
    sessionId: 'sess-a',
    humanId: 'alice',
    taskId: 'T-01',
    paths: [DEFINER],
    status: 'held',
    grantedAt: t1 + 5000,
    expiresAt: t1 + 600_000,
    intent: 'implement the agreed shape',
    editCount: 1,
    deferredEdits: [],
  }
  store.mutate('lease.create', { lease }, t1 + 5000)
  onDefinerLeaseGranted(store, { lease, now: t1 + 5000, newId: idFactory('d') })

  const c = contract(store, `http_route:${ROUTE}`)
  assert.equal(c.version, 2) // the explicit proposal's bump, no second bump
  assert.equal(c.lifecycle, 'proposed')
  // Drift notices still reach the consumer session.
  assert.ok(pendingFor(store.state, 'sess-b').some((n) => n.kind === 'contract_changed'))
})

test('refresh preserves open proposals; dropped definers drop implemented contracts', () => {
  const store = seededStore()
  const t1 = T0 + 60_000
  proposeContract(store, {
    sessionId: 'sess-a',
    kind: 'http_route',
    name: ROUTE,
    shape: 'payload { productId: string, qty: number }',
    now: t1,
    newId: idFactory('p'),
  })
  // A proposal ahead of any code: no definer file exists yet.
  proposeContract(store, {
    sessionId: 'sess-a',
    kind: 'http_route',
    name: 'POST /api/checkout',
    shape: 'payload { cartId: string }',
    now: t1 + 1000,
    newId: idFactory('q'),
  })

  const reduced = tree.filter((p) => p !== 'server/api.ts')
  refreshContracts(store, fixtureDir, reduced, t1 + 2000)

  const cart = contract(store, `http_route:${ROUTE}`)
  assert.equal(cart.lifecycle, 'proposed')
  assert.equal(cart.version, 2)
  assert.equal(cart.proposedShape, 'payload { productId: string, qty: number }')
  assert.deepEqual([...cart.parties].sort(), ['sess-a', 'sess-b'])
  assert.equal(cart.definedIn, DEFINER) // parse still refreshes the graph fields

  const checkout = contract(store, 'http_route:POST /api/checkout')
  assert.equal(checkout.lifecycle, 'proposed') // never parsed, kept anyway
  assert.equal(checkout.version, 1)

  assert.equal(store.state.contracts['http_route:GET /api/health'], undefined) // implemented + vanished → dropped
})
