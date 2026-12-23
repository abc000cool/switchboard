// Board ACCESS and REDACTION — the two ways state leaves the hub through
// hub/src/http/board.ts: who is allowed to open the stream and the actions, and what
// the snapshot is allowed to contain. (test/board.test.ts owns the other half: graph
// derivation and the shape of the sanitized payload.)
//
// Both regressions here are about a second copy of something that should exist once:
// a second capability check that disagreed with the shared one, and a repo record
// that shipped a credential because two consumers each decided what to include.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { emptyState, Store } from '../src/state.ts'
import { createBoardRoutes, sanitizeForBoard, sanitizeRepo } from '../src/http/board.ts'
import { capabilityKeyMatches } from '../src/http/capability.ts'
import { createServer, handleOps } from '../src/http/server.ts'
import type { BoardDeps } from '../src/http/board.ts'
import type { HubState } from '../src/types.ts'
import { REFUSING_GATE } from './clone-fixture.ts'

const T0 = 1_700_000_000_000
/** The §6 deployment: the hub pushes with a deploy token embedded in the remote URL. */
const SECRET = 'ghp_S3CR3TdeploytokenABCDEF'
const REMOTE_WITH_CREDENTIAL = `https://deploy-bot:${SECRET}@github.com/acme/cart.git`
const REPO: HubState['repo'] = {
  name: 'cart',
  remote: REMOTE_WITH_CREDENTIAL,
  baseBranch: 'main',
  liveBranch: 'switchboard/live',
}

type Harness = {
  store: Store
  baseUrl: string
  actions: { resync: string[]; revert: string[]; notes: string[] }
  close: () => Promise<void>
}

/** A hub serving the board routes and /v1/ops off the SAME key, as index.ts wires it. */
async function boot(boardKey: string, opToken?: string): Promise<Harness> {
  const verifyOperator = (token: string | undefined) => (token && token === opToken ? 'ansh' : null)
  const store = new Store(emptyState({ ...REPO }), null)
  const actions: Harness['actions'] = { resync: [], revert: [], notes: [] }
  const deps: BoardDeps = {
    store,
    boardKey,
    verifyOperator,
    actions: {
      resync: async (sessionId) => {
        actions.resync.push(sessionId)
      },
      revert: async (taskId, reason) => {
        actions.revert.push(`${taskId}:${reason}`)
        return { result: 'green' }
      },
      note: (text) => {
        actions.notes.push(text)
      },
    },
  }
  const board = createBoardRoutes(deps)
  const server = createServer({
    hooks: {
      latency: () => ({ count: 0, total: 0, p50: 0, p95: 0, max: 0 }),
    } as unknown as Parameters<typeof createServer>[0]['hooks'],
    health: () => ({
      ok: true,
      instance: 'test',
      clone: true,
      liveBranch: REPO.liveBranch,
      sessions: 0,
      rev: store.state.rev,
      fastPath: { count: 0, total: 0, p50: 0, p95: 0, max: 0 },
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
    boardHandle: (req, res, url) => board.handle(req, res, url),
    // No hook endpoint is under test here; the gate refuses everything (docs/AUTH.md).
    cloneGate: REFUSING_GATE,
    // With no token given, the control tier resolves to nobody, exactly like a hub whose
    // operators.json is empty.
    control: { boardKey, verifyOperator },
    ops: {
      forceRelease: () => ({ ok: true, detail: 'released' }),
      cancelTask: () => ({ ok: true, detail: 'cancelled' }),
      queuePrompt: () => ({ ok: true, promptId: 'p-1' }),
      cancelResume: () => ({ ok: true, detail: 'cancelling' }),
    },
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return {
    store,
    baseUrl: `http://127.0.0.1:${port}`,
    actions,
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

/** Head + first complete SSE frame, then hang up. */
function firstSseFrame(urlStr: string): Promise<{ status: number; raw: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get(urlStr, (res) => {
      let buf = ''
      res.setEncoding('utf8')
      res.on('data', (chunk: string) => {
        buf += chunk
        const end = buf.indexOf('\n\n')
        if (end !== -1) {
          resolve({ status: res.statusCode ?? 0, raw: buf.slice(0, end) })
          req.destroy()
        }
      })
      res.on('end', () => resolve({ status: res.statusCode ?? 0, raw: buf }))
    })
    req.on('error', reject)
  })
}

async function postAction(baseUrl: string, query: string, body: unknown): Promise<{ status: number; text: string }> {
  const res = await fetch(`${baseUrl}/v1/board/actions${query}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: res.status, text: await res.text() }
}

// ---- the capability gate: one comparison, no private copies ----

// REGRESSION: board.ts carried its own keyMatches() without capability.ts's
// `provided.length > 0` guard, so with boardKey === '' — a blank or truncated
// board.key in the data dir — timingSafeEqual(<empty>, <empty>) returned true and a
// request with no `?k=` at all was authorised. /v1/ops went through the shared helper
// and correctly refused, so the two operator surfaces disagreed, and the one that
// stayed open is the one carrying every session's prompts, intents and denial log,
// plus the revert action that rewrites the live branch.
test('an empty board key authorises nothing, on the board stream and actions exactly as on /v1/ops', async () => {
  // The shared helper's contract, stated first: an empty configured key matches
  // nothing rather than matching an absent ?k=.
  assert.equal(capabilityKeyMatches(new URL('http://h/v1/ops'), ''), false)
  assert.equal(capabilityKeyMatches(new URL('http://h/v1/ops?k='), ''), false)

  const hub = await boot('')
  try {
    const stream = await firstSseFrame(`${hub.baseUrl}/v1/board/stream`)
    assert.equal(stream.status, 401, 'the board stream served state with no key at all')
    assert.equal((await firstSseFrame(`${hub.baseUrl}/v1/board/stream?k=`)).status, 401)

    for (const body of [
      { kind: 'note', text: 'unauthenticated' },
      { kind: 'resync', sessionId: 's-1' },
      { kind: 'revert', taskId: 'T-01', reason: 'unauthenticated' },
    ]) {
      const noKey = await postAction(hub.baseUrl, '', body)
      assert.equal(noKey.status, 401, `board action ${body.kind} was accepted with no key`)
      const emptyKey = await postAction(hub.baseUrl, '?k=', body)
      assert.equal(emptyKey.status, 401, `board action ${body.kind} was accepted with an empty key`)
    }
    // Nothing ran: the revert that rewrites the live branch is the one that matters.
    assert.deepEqual(hub.actions, { resync: [], revert: [], notes: [] })

    // The endpoint the board's private copy was supposed to agree with, for parity.
    const ops = await fetch(`${hub.baseUrl}/v1/ops`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'force_release', sessionId: 's-1', reason: 'parity' }),
    })
    assert.equal(ops.status, 401)
  } finally {
    await hub.close()
  }
})

test('a configured board key still admits the right key and refuses every other', async () => {
  const KEY = 'board-key-fixture-a1b2c3'
  const hub = await boot(KEY)
  try {
    assert.equal((await firstSseFrame(`${hub.baseUrl}/v1/board/stream?k=${KEY}`)).status, 200)
    assert.equal((await firstSseFrame(`${hub.baseUrl}/v1/board/stream?k=wrong-key`)).status, 401)
    // A prefix must not pass: the length check is part of the comparison, not a
    // shortcut around it.
    assert.equal((await firstSseFrame(`${hub.baseUrl}/v1/board/stream?k=${KEY.slice(0, -1)}`)).status, 401)
    assert.equal((await firstSseFrame(`${hub.baseUrl}/v1/board/stream?k=${KEY}x`)).status, 401)
  } finally {
    await hub.close()
  }
})

test('a board action takes an operator token, and the board key is neither enough nor needed', async () => {
  const KEY = 'board-key-fixture-a1b2c3'
  const OP = 'operator-token-fixture'
  const hub = await boot(KEY, OP)
  try {
    const note = { kind: 'note', text: 'from the board' }
    for (const query of ['', `?k=${KEY}`, `?k=${KEY}&op=`, `?k=${KEY}&op=${KEY}`, '?op=nope'])
      for (const body of [note, { kind: 'resync', sessionId: 's-1' }])
        assert.equal((await postAction(hub.baseUrl, query, body)).status, 401, `${query} ${body.kind}`)
    assert.deepEqual(hub.actions, { resync: [], revert: [], notes: [] })
    assert.equal((await postAction(hub.baseUrl, `?k=${KEY}&op=${OP}`, note)).status, 200)
    assert.equal((await postAction(hub.baseUrl, `?op=${OP}`, { kind: 'resync', sessionId: 's-1' })).status, 200)
    assert.deepEqual(hub.actions, { resync: ['s-1'], revert: [], notes: ['from the board'] })
  } finally {
    await hub.close()
  }
})

test('the board routes refuse every action on their own when no operator check is wired', async () => {
  const board = createBoardRoutes({
    store: new Store(emptyState({ ...REPO }), null),
    boardKey: 'k',
    actions: {
      resync: async () => assert.fail('ran'),
      revert: async () => assert.fail('ran'),
      note: () => assert.fail('ran'),
    },
  })
  const server = http.createServer((req, res) => {
    board.handle(req, res, new URL(req.url ?? '/', 'http://hub'))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    for (const body of [
      { kind: 'note', text: 'x' },
      { kind: 'resync', sessionId: 's' },
      { kind: 'revert', taskId: 'T-01', reason: 'x' },
    ])
      assert.equal((await postAction(base, '?k=k&op=x', body)).status, 401, body.kind)
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

// ---- redaction: the remote is a credential, not state ----

// REGRESSION: sanitizeForBoard stripped machineTokens and caches and passed `repo`
// through verbatim. ARCHITECTURE §6 documents the ordinary deployment as the hub
// holding push access via "a fine-grained deploy token or the operator's own
// credentials" — i.e. `--repo https://<token>@github.com/org/repo.git` — so the
// stream that the §9 model hands out as a paste-able `#k=` link on a projector
// carried a push credential in every frame. Nothing in the UI ever rendered it.
test('the git remote never reaches the board: not the URL, not the credential in it', async () => {
  const store = new Store(emptyState({ ...REPO }), null)
  const snapshot = sanitizeForBoard(store.state)

  assert.deepEqual(snapshot.repo, { name: 'cart', baseBranch: 'main', liveBranch: 'switchboard/live' })
  assert.ok(!('remote' in snapshot.repo), 'the remote key is still on the board snapshot')
  const serialized = JSON.stringify(snapshot)
  assert.ok(!serialized.includes(SECRET), 'the deploy token is in the board payload')
  assert.ok(!serialized.includes(REMOTE_WITH_CREDENTIAL), 'the remote URL is in the board payload')
  assert.ok(!serialized.includes('github.com'), 'the remote host is in the board payload')

  // What the board actually renders survives untouched (topbar: name + liveBranch).
  assert.equal(snapshot.repo.name, 'cart')
  assert.equal(snapshot.repo.liveBranch, 'switchboard/live')

  // The redaction is one function, so the MCP snapshot in index.ts cannot drift from
  // the SSE one — that is the whole reason it is exported rather than inlined twice.
  assert.deepEqual(sanitizeRepo(store.state.repo), snapshot.repo)
})

test('an authorised SSE frame carries no remote either — the redaction is in the payload, not the route', async () => {
  const KEY = 'board-key-fixture-d4e5f6'
  const hub = await boot(KEY)
  try {
    hub.store.mutate('build.status', { status: 'passing' }, T0)
    const frame = await firstSseFrame(`${hub.baseUrl}/v1/board/stream?k=${KEY}`)
    assert.equal(frame.status, 200)
    assert.ok(!frame.raw.includes(SECRET), 'the deploy token rode an SSE frame')
    assert.ok(!frame.raw.includes('deploy-bot'), 'the remote userinfo rode an SSE frame')

    const dataLine = frame.raw.split('\n').find((l) => l.startsWith('data: '))
    assert.ok(dataLine)
    const parsed = JSON.parse(dataLine.slice('data: '.length)) as {
      snapshot: { repo: Record<string, unknown>; buildStatus: string }
    }
    assert.deepEqual(Object.keys(parsed.snapshot.repo).sort(), ['baseBranch', 'liveBranch', 'name'])
    assert.equal(parsed.snapshot.buildStatus, 'passing')
  } finally {
    await hub.close()
  }
})

// The operator endpoint's own gate is unchanged by any of this; asserted here so the
// parity claim above is anchored on both sides rather than only on the board's.
test('handleOps still refuses a reasonless action, independent of the tier check', () => {
  const ops = {
    forceRelease: () => ({ ok: true as const, detail: 'released' }),
    cancelTask: () => ({ ok: true as const, detail: 'cancelled' }),
    queuePrompt: () => ({ ok: true as const, promptId: 'p-1' }),
    cancelResume: () => ({ ok: true as const, detail: 'cancelling' }),
  }
  assert.equal(handleOps(ops, { kind: 'force_release', sessionId: 's-1' }, 'ansh').status, 400)
  assert.equal(handleOps(ops, { kind: 'force_release', sessionId: 's-1', reason: '  ' }, 'ansh').status, 400)
  assert.equal(handleOps(ops, { kind: 'force_release', sessionId: 's-1', reason: 'wedged' }, 'ansh').status, 200)
})
