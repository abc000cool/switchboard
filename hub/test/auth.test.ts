// The agent-tier credential (docs/AUTH.md), hub half:
//  - enrolment: the join key exchanged for a clone token, the token hashed at rest, the
//    files 0600, and a per-address rate limit on the exchange;
//  - the hook surface: every /v1/hooks/* endpoint refuses a request with no clone token,
//    and the refusal creates NOTHING — no session, no lease, no activity, no notice, no
//    revision. That is the property the whole change exists for: the lease registry had
//    an unauthenticated writer, so anyone who could reach the port could register a fake
//    session and take leases on real files;
//  - ownership: a valid token acts for its own clone's sessions and no others;
//  - revocation: a cut-off clone is refused and stops holding the team's files;
//  - identity unification: a session's key derives from the clone token the request
//    authenticated with, so the hook surface and the MCP surface agree on what a clone
//    is (identity.ts);
//  - §Compatibility: a legacy machineToken is exchanged in place, exactly once.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { emptyState, Store, MUTATION_KINDS, REPLAY_ONLY_KINDS, type MutationKind } from '../src/state.ts'
import { replayWal } from '../src/wal.ts'
import { sanitizeForBoard } from '../src/http/board.ts'
import { createSessionIdentity, deriveSessionKey, fingerprintToken, FIRST_KEY_EPOCH } from '../src/identity.ts'
import { createHookHandlers } from '../src/http/hooks.ts'
import { createServer } from '../src/http/server.ts'
import { createTranscriptBudget, createTranscriptStore, handleTranscriptWrite } from '../src/transcripts.ts'
import { registerSession } from '../src/sessions.ts'
import { ensureLease } from '../src/leases.ts'
import { createTask, claimTask } from '../src/tasks.ts'
import {
  createCloneRegistry,
  createEnrolLimiter,
  hashCloneToken,
  handleEnrol,
  readEnrolments,
  ENROLMENTS_FILE,
  ENROL_MAX_ATTEMPTS,
  ENROL_MAX_FAILURES,
  ENROL_WINDOW_MS,
  JOIN_KEY_FILE,
} from '../src/clones.ts'
import { bearerFrom, namedSessionId } from '../src/http/clone-gate.ts'
import { makeCloneFixture } from './clone-fixture.ts'
import type { Session, SessionStartBody } from '../src/types.ts'

const REPO = { name: 'demo', remote: 'file:///tmp/demo', baseBranch: 'main', liveBranch: 'switchboard/live' }
const T0 = 2_200_000_000_000
const BOARD_KEY = 'auth-test-board-key-1a2b3c'
const OP_TOKEN = 'auth-test-operator-token-4d5e6f'
const OPERATOR = 'ansh'
const SECRET = 'auth-test-session-secret-7g8h9i'
const JOIN_KEY = 'auth-test-join-key-j1k2l3'
/** A pre-auth machineToken value, distinctive enough to grep a whole response for. */
const RAW_LEGACY_TOKEN = 'auth-test-RAW-LEGACY-SECRET-m4n5o6'

let idCounter = 0
const newId = () => `aid-${++idCounter}`

type Harness = {
  store: Store
  base: string
  clones: ReturnType<typeof makeCloneFixture>
  transcripts: ReturnType<typeof createTranscriptStore>
  identity: ReturnType<typeof createSessionIdentity>
  setNow: (t: number) => void
  close: () => Promise<void>
}

async function boot(opts: { legacyUpgrade?: boolean } = {}): Promise<Harness> {
  const store = new Store(emptyState({ ...REPO }), null)
  const identity = createSessionIdentity(SECRET, (sid) => store.state.sessions[sid]?.keyBinding ?? null)
  let clockNow = T0
  const transcripts = createTranscriptStore()
  const hooks = createHookHandlers({
    store,
    newId,
    now: () => clockNow,
    repoTree: () => [],
    liveTip: () => null,
    enqueue: () => {},
    identity,
  })
  const clones = makeCloneFixture(store, identity, {
    joinKey: JOIN_KEY,
    now: () => clockNow,
    newId,
    ...(opts.legacyUpgrade === false ? { legacyUpgrade: false } : {}),
  })
  const server = createServer({
    hooks,
    health: () => ({
      ok: true,
      instance: 'test',
      clone: true,
      liveBranch: REPO.liveBranch,
      sessions: 0,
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
    cloneGate: clones.gate,
    enrolments: clones.enrolments,
    transcripts: {
      write: (body, writer) =>
        handleTranscriptWrite(
          {
            transcripts,
            sessions: () => store.state.sessions,
            budget: createTranscriptBudget(),
            now: () => Date.now(),
          },
          body,
          writer,
        ),
      ring: (sessionId) => transcripts.ring(sessionId),
      stream: () => {},
    },
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return {
    store,
    base: `http://127.0.0.1:${port}`,
    clones,
    transcripts,
    identity,
    setNow: (t) => {
      clockNow = t
    },
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

async function post(
  url: string,
  body: unknown,
  token?: string,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  })
  let json: Record<string, unknown> = {}
  try {
    json = (await res.json()) as Record<string, unknown>
  } catch {
    json = {}
  }
  return { status: res.status, json }
}

function startBody(sessionId: string, humanName = 'Maya'): SessionStartBody & Record<string, unknown> {
  return {
    sessionId,
    cloneId: `claimed-clone-${sessionId}`,
    machine: `${humanName}-mbp`,
    humanName,
    cwd: '/repo',
    workBranch: `switchboard/${sessionId.slice(0, 8)}`,
    baseSha: 'base0',
    agentKind: 'claude-code',
    at: T0,
  }
}

/** Every hook endpoint, with a body that would do something if it were let through. */
function hookRequests(sessionId: string): { path: string; body: Record<string, unknown> }[] {
  const wire = { sessionId, cloneId: 'claimed-clone', machine: 'mbp', at: T0 }
  return [
    {
      path: '/v1/hooks/pre-tool-use',
      body: {
        session_id: sessionId,
        cwd: '/repo',
        tool_name: 'Edit',
        tool_input: { file_path: '/repo/api/routes.ts' },
      },
    },
    { path: '/v1/hooks/user-prompt-submit', body: { session_id: sessionId, prompt: 'rewrite the cart' } },
    { path: '/v1/hooks/session-start', body: startBody(sessionId) },
    {
      path: '/v1/hooks/post-tool-use',
      body: { ...wire, toolName: 'Bash', paths: ['api/routes.ts'], exitCode: 1, command: 'npm test' },
    },
    { path: '/v1/hooks/stop', body: { ...wire, baseSha: 'be5e000', pullFailed: true } },
    { path: '/v1/hooks/heartbeat', body: { sessionId } },
    { path: '/v1/hooks/session-end', body: { sessionId } },
    {
      path: '/v1/hooks/transcript',
      body: { sessionId, turns: [{ seq: 1, at: T0, role: 'user', text: 'x', tools: [] }] },
    },
  ]
}

// ---- enrolment ----

test('enrolment: the join key mints a clone token once, stored only as sha256 in a 0600 file', async () => {
  const h = await boot()
  try {
    const good = await post(`${h.base}/v1/enroll`, { joinKey: JOIN_KEY, machine: 'maya-mbp', cloneHint: '~/src/cart' })
    assert.equal(good.status, 200)
    assert.equal(good.json.ok, true)
    const cloneId = String(good.json.cloneId)
    const cloneToken = String(good.json.cloneToken)
    assert.ok(cloneId.length >= 16, 'the clone id carries real entropy')
    assert.ok(cloneToken.length >= 24, 'the clone token carries real entropy')

    // Hash at rest: the raw token appears nowhere in the data dir; its sha256 does.
    const file = path.join(h.clones.dir, ENROLMENTS_FILE)
    const raw = fs.readFileSync(file, 'utf8')
    assert.ok(!raw.includes(cloneToken), 'the raw clone token is at rest in enrolments.json')
    assert.ok(raw.includes(hashCloneToken(cloneToken)), 'the stored value is the sha256 of the token')
    assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'enrolments.json is 0600, like board.key')
    assert.equal(
      fs.statSync(path.join(h.clones.dir, JOIN_KEY_FILE)).mode & 0o777,
      0o600,
      'join.key is 0600, like board.key',
    )

    // The token is in no HubState field and therefore in no board snapshot or WAL line.
    assert.ok(!JSON.stringify(h.store.state).includes(cloneToken))
    assert.ok(!JSON.stringify(h.store.state).includes(cloneId))

    // A wrong key, an absent key and a truncated key are all 401 with a factual body.
    for (const [label, body] of [
      ['wrong key', { joinKey: `${JOIN_KEY}x`, machine: 'attacker' }],
      ['no key', { machine: 'attacker' }],
      ['empty key', { joinKey: '', machine: 'attacker' }],
      ['prefix of the key', { joinKey: JOIN_KEY.slice(0, -1), machine: 'attacker' }],
    ] as const) {
      const refused = await post(`${h.base}/v1/enroll`, body)
      assert.equal(refused.status, 401, `${label}: enrolled anyway`)
      assert.equal(refused.json.ok, false)
      assert.match(String(refused.json.error), /join key/i)
      assert.doesNotMatch(String(refused.json.error), /\byou\b|please|do not/i)
    }
    assert.equal(h.clones.registry.list().length, 1, 'a refused enrolment left a record')

    // A body that proves the key but names no machine is a 400, not an enrolment.
    const noMachine = await post(`${h.base}/v1/enroll`, { joinKey: JOIN_KEY })
    assert.equal(noMachine.status, 400)
    assert.equal(h.clones.registry.list().length, 1)

    // The minted token opens the hook surface; a token nobody minted does not.
    const started = await post(`${h.base}/v1/hooks/session-start`, startBody('sess-new'), cloneToken)
    assert.equal(started.status, 200)
    assert.equal(h.store.state.sessions['sess-new']?.cloneId, cloneId, 'the session belongs to the enrolled clone')
    const forged = await post(`${h.base}/v1/hooks/session-start`, startBody('sess-forged'), 'not-a-real-token')
    assert.equal(forged.status, 401)
    assert.equal(h.store.state.sessions['sess-forged'], undefined)
  } finally {
    await h.close()
  }
})

test('enrolment is rate limited per address: a spent window refuses even a correct join key', async () => {
  const h = await boot()
  try {
    for (let i = 0; i < ENROL_MAX_FAILURES; i += 1) {
      const attempt = await post(`${h.base}/v1/enroll`, { joinKey: 'guess', machine: 'attacker' })
      assert.equal(attempt.status, 401, `attempt ${i + 1} was not a plain refusal`)
    }
    const limited = await post(`${h.base}/v1/enroll`, { joinKey: 'guess', machine: 'attacker' })
    assert.equal(limited.status, 429)
    assert.ok(Number(limited.json.retryAfterSeconds) > 0, 'the refusal states when the window resets')
    assert.doesNotMatch(String(limited.json.error), /\byou\b|please|do not/i)

    // The window is spent for the ADDRESS, not for the wrong key: the real key is
    // refused too, which is what makes the limit a limit.
    const realKey = await post(`${h.base}/v1/enroll`, { joinKey: JOIN_KEY, machine: 'maya-mbp' })
    assert.equal(realKey.status, 429)
    assert.equal(h.clones.registry.list().length, 0, 'a rate-limited attempt enrolled a clone')
  } finally {
    await h.close()
  }
})

test('the enrolment limiter counts failures and attempts per address, and its window rolls over', () => {
  const limiter = createEnrolLimiter()
  for (let i = 0; i < ENROL_MAX_FAILURES; i += 1) {
    assert.equal(limiter.attempt('10.0.0.1', T0).ok, true)
    limiter.recordFailure('10.0.0.1', T0)
  }
  const spent = limiter.attempt('10.0.0.1', T0)
  assert.equal(spent.ok, false)
  assert.equal(spent.ok === false && spent.retryAfterSeconds, Math.ceil(ENROL_WINDOW_MS / 1000))

  // Another address has its own window: one attacker cannot lock a team out.
  assert.equal(limiter.attempt('10.0.0.2', T0).ok, true)
  // And the window rolls over rather than banning forever.
  assert.equal(limiter.attempt('10.0.0.1', T0 + ENROL_WINDOW_MS + 1).ok, true)

  // Successful attempts are bounded too: a correct key cannot mint without limit.
  const flood = createEnrolLimiter()
  for (let i = 0; i < ENROL_MAX_ATTEMPTS; i += 1) assert.equal(flood.attempt('10.0.0.3', T0).ok, true)
  assert.equal(flood.attempt('10.0.0.3', T0).ok, false)
})

test('handleEnrol reads the join key per attempt, so a rotation lands without a hub restart', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-rotate-'))
  const registry = createCloneRegistry(dir)
  let key = 'first-key'
  const deps = { registry, joinKey: () => key, limiter: createEnrolLimiter(), retire: () => {} }

  assert.equal(handleEnrol(deps, { joinKey: 'first-key', machine: 'a' }, { address: '1.1.1.1', at: T0 }).status, 200)
  key = 'second-key'
  assert.equal(handleEnrol(deps, { joinKey: 'first-key', machine: 'b' }, { address: '2.2.2.2', at: T0 }).status, 401)
  assert.equal(handleEnrol(deps, { joinKey: 'second-key', machine: 'b' }, { address: '3.3.3.3', at: T0 }).status, 200)
  assert.equal(readEnrolments(dir).length, 2, 'the file is the durable copy of both enrolments')
})

// ---- the hook surface refuses, and the refusal creates nothing ----

test('every /v1/hooks/* endpoint refuses a request with no clone token, and records nothing at all', async () => {
  const h = await boot()
  try {
    const revBefore = h.store.state.rev
    for (const { path: route, body } of hookRequests('sess-invented')) {
      const refused = await post(`${h.base}${route}`, body)
      assert.equal(refused.status, 401, `${route} answered a request with no clone token`)
      assert.equal(refused.json.ok, false, `${route} did not state the refusal factually`)
      assert.match(String(refused.json.error), /clone token/, `${route} did not say what was missing`)
      assert.doesNotMatch(String(refused.json.error), /\byou\b|please|do not/i, `${route} is not factual`)
      // A 401 must never read as a denial to the platform: fail-open is not negotiable.
      assert.doesNotMatch(JSON.stringify(refused.json), /permissionDecision|"deny"/)
    }

    // The whole point: nothing was created by any of those requests.
    assert.deepEqual(Object.keys(h.store.state.sessions), [], 'a refused request registered a session')
    assert.deepEqual(Object.keys(h.store.state.leases), [], 'a refused request took a lease')
    assert.deepEqual(h.store.state.activity, [], 'a refused request wrote an activity entry')
    assert.deepEqual(h.store.state.notices, [], 'a refused request queued a notice')
    assert.deepEqual({ ...h.store.state.machineTokens }, {}, 'a refused request registered a token')
    assert.equal(h.store.state.buildStatus, 'unknown', 'a refused request moved the build status')
    assert.equal(h.store.state.rev, revBefore, 'a refused request mutated state')
    assert.deepEqual(h.transcripts.ring('sess-invented'), [], 'a refused request wrote a transcript')
  } finally {
    await h.close()
  }
})

test('a token nobody minted, and a token that was revoked, are refused the same way', async () => {
  const h = await boot()
  try {
    h.clones.enrol({ machine: 'maya-mbp', token: 'clone-token-maya', cloneId: 'clone-maya' })
    const started = await post(`${h.base}/v1/hooks/session-start`, startBody('sess-a'), 'clone-token-maya')
    assert.equal(started.status, 200)

    // A live lease, so revocation has something to free.
    const editing = await post(
      `${h.base}/v1/hooks/pre-tool-use`,
      { session_id: 'sess-a', cwd: '/repo', tool_name: 'Edit', tool_input: { file_path: '/repo/api/routes.ts' } },
      'clone-token-maya',
    )
    assert.equal(editing.status, 200)
    assert.equal(
      Object.values(h.store.state.leases).filter((l) => l.status === 'held').length,
      1,
      'the enrolled clone took its lease',
    )

    // Revocation is a control action, refused at the view tier.
    const viewTier = await post(`${h.base}/v1/enrolments/revoke?k=${BOARD_KEY}`, { cloneId: 'clone-maya' })
    assert.equal(viewTier.status, 401)
    assert.equal(h.clones.registry.verify('clone-token-maya')?.revoked, false, 'the view tier revoked an enrolment')

    const revoked = await post(`${h.base}/v1/enrolments/revoke?op=${OP_TOKEN}`, { cloneId: 'clone-maya' })
    assert.equal(revoked.status, 200)
    assert.equal(revoked.json.ok, true)
    assert.equal(revoked.json.sessionsWoundDown, 1)

    // Cut off means cut off: the token stops verifying, and its sessions stop holding
    // the team's files rather than blocking peers for a full lease TTL.
    const afterRevoke = await post(`${h.base}/v1/hooks/heartbeat`, { sessionId: 'sess-a' }, 'clone-token-maya')
    assert.equal(afterRevoke.status, 401)
    assert.match(String(afterRevoke.json.error), /revoked/)
    assert.equal(h.store.state.sessions['sess-a']?.status, 'gone')
    assert.equal(Object.values(h.store.state.leases).filter((l) => l.status === 'held').length, 0)

    // Revoking twice reports the state rather than pretending.
    const again = await post(`${h.base}/v1/enrolments/revoke?op=${OP_TOKEN}`, { cloneId: 'clone-maya' })
    assert.equal(again.status, 409)
  } finally {
    await h.close()
  }
})

test('a clone token acts for its own clone sessions only: naming a peer session is refused and changes nothing', async () => {
  const h = await boot()
  try {
    h.clones.enrol({ machine: 'maya-mbp', token: 'token-maya', cloneId: 'clone-maya' })
    h.clones.enrol({ machine: 'dev-mbp', token: 'token-dev', cloneId: 'clone-dev' })
    await post(`${h.base}/v1/hooks/session-start`, startBody('sess-maya', 'Maya'), 'token-maya')
    await post(`${h.base}/v1/hooks/session-start`, startBody('sess-dev', 'Dev'), 'token-dev')
    await post(
      `${h.base}/v1/hooks/pre-tool-use`,
      { session_id: 'sess-maya', cwd: '/repo', tool_name: 'Edit', tool_input: { file_path: '/repo/api/routes.ts' } },
      'token-maya',
    )
    const leaseBefore = JSON.stringify(h.store.state.leases)
    const revBefore = h.store.state.rev
    const seenBefore = h.store.state.sessions['sess-maya']?.lastSeen

    // Every endpoint, with Dev's real credential, naming Maya's session.
    for (const { path: route, body } of hookRequests('sess-maya')) {
      const refused = await post(`${h.base}${route}`, body, 'token-dev')
      assert.equal(refused.status, 403, `${route} let a peer act as another clone's session`)
      assert.match(String(refused.json.error), /different clone/)
    }

    assert.equal(h.store.state.sessions['sess-maya']?.status, 'active', "a peer ended Maya's session")
    assert.equal(h.store.state.sessions['sess-maya']?.lastSeen, seenBefore, "a peer touched Maya's liveness")
    assert.equal(JSON.stringify(h.store.state.leases), leaseBefore, "a peer moved Maya's leases")
    assert.equal(h.store.state.rev, revBefore, 'a refused peer request mutated state')
    assert.deepEqual(h.transcripts.ring('sess-maya'), [], "a peer wrote Maya's transcript")
  } finally {
    await h.close()
  }
})

// REGRESSION: session.cloneId used to be whatever the request body claimed, and the fast
// path treats a shared clone id as a shared working tree — it hands the lease straight
// over (fastpath.ts §5). An enrolled clone could therefore claim a peer's clone id at
// SessionStart and inherit that peer's held files. The clone id comes from the
// credential now, so the claim is ignored.
test('the clone id comes from the enrolment, never from the request body', async () => {
  const h = await boot()
  try {
    h.clones.enrol({ machine: 'maya-mbp', token: 'token-maya', cloneId: 'clone-maya' })
    h.clones.enrol({ machine: 'dev-mbp', token: 'token-dev', cloneId: 'clone-dev' })
    await post(`${h.base}/v1/hooks/session-start`, startBody('sess-maya', 'Maya'), 'token-maya')
    await post(
      `${h.base}/v1/hooks/pre-tool-use`,
      { session_id: 'sess-maya', cwd: '/repo', tool_name: 'Edit', tool_input: { file_path: '/repo/api/routes.ts' } },
      'token-maya',
    )
    const mayaLease = Object.values(h.store.state.leases).find((l) => l.status === 'held')
    assert.ok(mayaLease)

    // Dev registers a fresh session claiming Maya's clone id, then edits her file.
    const claimed = { ...startBody('sess-dev', 'Dev'), cloneId: 'clone-maya' }
    const started = await post(`${h.base}/v1/hooks/session-start`, claimed, 'token-dev')
    assert.equal(started.status, 200)
    assert.equal(h.store.state.sessions['sess-dev']?.cloneId, 'clone-dev', 'the claimed clone id was honoured')

    const edit = await post(
      `${h.base}/v1/hooks/pre-tool-use`,
      { session_id: 'sess-dev', cwd: '/repo', tool_name: 'Edit', tool_input: { file_path: '/repo/api/routes.ts' } },
      'token-dev',
    )
    assert.equal(edit.status, 200)
    assert.equal(
      (edit.json as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput?.permissionDecision,
      'deny',
      "the claimed clone id bought a peer's lease",
    )
    assert.equal(h.store.state.leases[mayaLease.id]?.sessionId, 'sess-maya', "Maya's lease changed hands")
  } finally {
    await h.close()
  }
})

// ---- identity unification: one notion of what a clone is ----

test('a session key derives from the clone token the request authenticated with', async () => {
  const h = await boot()
  try {
    const enrolled = await post(`${h.base}/v1/enroll`, { joinKey: JOIN_KEY, machine: 'maya-mbp' })
    const cloneToken = String(enrolled.json.cloneToken)

    const started = await post(`${h.base}/v1/hooks/session-start`, startBody('sess-a'), cloneToken)
    assert.equal(started.status, 200)
    const context = String(started.json.context)

    // The key the seed states is exactly the one derived from this clone token — the
    // same fingerprint the hook surface authenticated, not a second notion of identity.
    const expected = deriveSessionKey(SECRET, 'sess-a', {
      epoch: FIRST_KEY_EPOCH,
      tokenFp: fingerprintToken(SECRET, cloneToken),
    })
    assert.ok(context.includes(expected), 'the seed did not state the key this clone token derives')
    assert.equal(h.identity.keyFor('sess-a'), expected)
    assert.ok(h.identity.matches('sess-a', expected))
    assert.equal(h.store.state.sessions['sess-a']?.keyBinding?.tokenFp, fingerprintToken(SECRET, cloneToken))

    // The key itself is still nowhere in state.
    assert.ok(!JSON.stringify(h.store.state).includes(expected))

    // A second clone's token derives a different key for its own session, and neither
    // clone's token derives the other's.
    const second = await post(`${h.base}/v1/enroll`, { joinKey: JOIN_KEY, machine: 'dev-mbp' })
    const secondToken = String(second.json.cloneToken)
    await post(`${h.base}/v1/hooks/session-start`, startBody('sess-b', 'Dev'), secondToken)
    assert.notEqual(h.identity.keyFor('sess-b'), expected)
    assert.equal(h.identity.matches('sess-b', expected), false)
  } finally {
    await h.close()
  }
})

// ---- docs/AUTH.md §Compatibility ----

/**
 * A hub as it was before enrolment: a raw machineToken in HubState, a session bound to it.
 *
 * Seeded through `applyReplay`, because that is now the ONLY way such a record can enter
 * state: `machineToken.add` is a replay-only mutator (state.ts), so `store.mutate` cannot
 * name it and this fixture reaches the legacy shape exactly as a pre-auth WAL does.
 */
function seedLegacyClone(h: Harness, token = 'legacy-machine-token', cloneId = 'clone-legacy'): Session {
  h.store.applyReplay({
    rev: h.store.state.rev + 1,
    at: T0,
    kind: 'machineToken.add',
    payload: { token: { token, cloneId, machine: 'old-mbp', createdAt: T0 } },
  })
  return registerSession(h.store, startBody('sess-legacy'), T0, {
    cloneId,
    tokenFp: fingerprintToken(SECRET, token),
  }).session
}

test('a legacy machineToken is exchanged for a clone token exactly once, in place', async () => {
  const h = await boot()
  try {
    const legacy = seedLegacyClone(h)
    const oldKey = h.identity.keyFor(legacy.id) as string
    assert.ok(oldKey)

    const upgraded = await post(`${h.base}/v1/hooks/session-start`, startBody('sess-legacy'), 'legacy-machine-token')
    assert.equal(upgraded.status, 200)
    const enrolment = upgraded.json.enrolment as { cloneId: string; cloneToken: string }
    assert.ok(enrolment?.cloneToken, 'the exchange did not state the new clone token')
    assert.equal(enrolment.cloneId, 'clone-legacy', 'the checkout kept its clone id, so its sessions stay its own')

    // In place: the session is still this clone's, and its key now derives from the new
    // token — stated in the same response, which is why the exchange is SessionStart-only.
    const newFp = fingerprintToken(SECRET, enrolment.cloneToken)
    assert.equal(h.store.state.sessions['sess-legacy']?.keyBinding?.tokenFp, newFp)
    const newKey = deriveSessionKey(SECRET, 'sess-legacy', { epoch: FIRST_KEY_EPOCH, tokenFp: newFp })
    assert.ok(String(upgraded.json.context).includes(newKey))
    assert.notEqual(newKey, oldKey)

    // The raw legacy secret is gone from HubState, so it is gone from the WAL from here.
    assert.deepEqual({ ...h.store.state.machineTokens }, {})

    // Exactly once: the old value is no longer a credential anywhere.
    const replay = await post(`${h.base}/v1/hooks/session-start`, startBody('sess-legacy'), 'legacy-machine-token')
    assert.equal(replay.status, 401)
    const replayHeartbeat = await post(
      `${h.base}/v1/hooks/heartbeat`,
      { sessionId: 'sess-legacy' },
      'legacy-machine-token',
    )
    assert.equal(replayHeartbeat.status, 401)

    // The new token works everywhere, and the enrolment is flagged as carried over so
    // an owner can see which checkouts came in without a join key.
    const beat = await post(`${h.base}/v1/hooks/heartbeat`, { sessionId: 'sess-legacy' }, enrolment.cloneToken)
    assert.equal(beat.status, 200)
    const listed = h.clones.registry.list()
    assert.equal(listed.length, 1)
    assert.equal(listed[0]?.fromLegacy, true)
    assert.equal(listed[0]?.cloneId, 'clone-legacy')
    assert.match(h.store.state.activity.map((a) => a.text).join('\n'), /exchanged its machine token for a clone token/)
  } finally {
    await h.close()
  }
})

test('the legacy exchange is offered at session-start only, and --no-legacy-upgrade refuses it outright', async () => {
  const h = await boot()
  try {
    seedLegacyClone(h)
    // Any other endpoint sees an unknown credential: the exchange rotates the value every
    // session key derives from, and only SessionStart states the new key back.
    const beat = await post(`${h.base}/v1/hooks/heartbeat`, { sessionId: 'sess-legacy' }, 'legacy-machine-token')
    assert.equal(beat.status, 401)
    assert.equal(
      h.store.state.machineTokens['legacy-machine-token']?.cloneId,
      'clone-legacy',
      'the exchange ran off SessionStart',
    )
    assert.equal(h.clones.registry.list().length, 0)
  } finally {
    await h.close()
  }

  const closed = await boot({ legacyUpgrade: false })
  try {
    seedLegacyClone(closed)
    const refused = await post(
      `${closed.base}/v1/hooks/session-start`,
      startBody('sess-legacy'),
      'legacy-machine-token',
    )
    assert.equal(refused.status, 401)
    assert.equal(closed.clones.registry.list().length, 0, 'the exchange ran with legacy upgrades off')
    assert.ok(closed.store.state.machineTokens['legacy-machine-token'], 'a refused exchange consumed the legacy token')
  } finally {
    await closed.close()
  }
})

// ---- the two checkout routes that predated this contract ----

test('/v1/tasks and /v1/profile take the clone token too: an unauthenticated writer creates nothing', async () => {
  const h = await boot()
  try {
    h.clones.enrol({ machine: 'maya-mbp', token: 'clone-token-tasks', cloneId: 'clone-maya' })
    // A profile exists, written by its own human, so the hijack below has something real
    // to overwrite: `owns[]` is what routing.ts reads to answer hub_request_help.
    h.store.mutate(
      'profile.upsert',
      {
        profile: { humanId: 'maya', name: 'Maya', owns: ['api/'], strengths: [], role: 'backend', raw: 'backend' },
      },
      T0,
    )

    // These two are writers to HubState — a task plus an activity entry, and a profile
    // upsert keyed by the BODY's humanName — and they were outside the gate because they
    // predate docs/AUTH.md, not because either is a read.
    const revBefore = h.store.state.rev
    const anonTask = await post(`${h.base}/v1/tasks`, { title: 'a task from nobody', area: 'backend' })
    assert.equal(anonTask.status, 401)
    assert.match(String(anonTask.json.error), /clone token/)
    const anonProfile = await post(`${h.base}/v1/profile`, { humanName: 'Maya', raw: 'owns nothing now' })
    assert.equal(anonProfile.status, 401)

    assert.equal(h.store.state.rev, revBefore, 'an unauthenticated write reached the store')
    assert.equal(Object.keys(h.store.state.tasks).length, 0, 'an unauthenticated caller created a task')
    assert.deepEqual(
      h.store.state.profiles['maya']?.owns,
      ['api/'],
      "an unauthenticated caller rewrote a human's profile",
    )
    assert.equal(h.store.state.activity.length, 0, 'an unauthenticated caller wrote an activity entry')

    // An unknown token is refused the same way; only a real enrolment is let through.
    const stranger = await post(
      `${h.base}/v1/tasks`,
      { title: 'a task from a stranger', area: 'backend' },
      'not-enrolled',
    )
    assert.equal(stranger.status, 401)
    assert.equal(Object.keys(h.store.state.tasks).length, 0)

    // `switchboard task` and `switchboard profile` keep working: the CLI already holds a
    // clone token, and this is the same bearer every hook call presents.
    const task = await post(
      `${h.base}/v1/tasks`,
      { title: 'Add variantId to the cart API', area: 'backend' },
      'clone-token-tasks',
    )
    assert.equal(task.status, 200)
    assert.equal(task.json.ok, true)
    assert.equal(h.store.state.tasks['T-01']?.title, 'Add variantId to the cart API')
    const profile = await post(
      `${h.base}/v1/profile`,
      { humanName: 'Maya', raw: 'backend, owns the API layer' },
      'clone-token-tasks',
    )
    assert.equal(profile.status, 200)
  } finally {
    await h.close()
  }
})

test("a session's key binding never rides the board snapshot", async () => {
  const h = await boot()
  try {
    h.clones.enrol({ machine: 'maya-mbp', token: 'clone-token-fp', cloneId: 'clone-maya' })
    const started = await post(`${h.base}/v1/hooks/session-start`, startBody('sess-fp'), 'clone-token-fp')
    assert.equal(started.status, 200)
    const binding = h.store.state.sessions['sess-fp']?.keyBinding
    assert.ok(binding, 'the session bound to its clone token, which is what makes this a leak to close')

    // The fingerprint is not on its own a credential — a session key also needs the hub's
    // session secret, which never leaves the process — but it is stable per clone, so a
    // snapshot carrying it tells every holder of a projector link which sessions share a
    // checkout. Nothing in the board renders it.
    const snapshot = sanitizeForBoard(h.store.state)
    const session = snapshot.sessions['sess-fp']
    assert.ok(session)
    assert.ok(!('keyBinding' in session), 'the key binding is still on the board snapshot')
    assert.ok(!JSON.stringify(snapshot).includes(binding.tokenFp), 'the token fingerprint rode the board snapshot')
    assert.ok(!JSON.stringify(snapshot).includes('tokenFp'))
    const noBinding: 'keyBinding' extends keyof typeof session ? false : true = true
    assert.equal(noBinding, true)

    // Everything the board actually renders survives.
    assert.equal(session.humanName, 'Maya')
    assert.equal(session.machine, 'Maya-mbp')
    assert.equal(session.status, 'active')
    assert.ok(session.color)
  } finally {
    await h.close()
  }
})

// ---- management surface ----

test('the legacy machineToken map is replay-only: an old WAL still rebuilds it, and nothing can write one', async () => {
  // A pre-auth hub's log, byte for byte: `machineToken.add` held the RAW token, so every
  // line of a log like this carries one. Replay has to keep working on it unchanged.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-legacy-wal-'))
  const walPath = path.join(dir, 'wal.jsonl')
  const record = { token: RAW_LEGACY_TOKEN, cloneId: 'clone-legacy', machine: 'old-mbp', createdAt: T0 }
  fs.writeFileSync(
    walPath,
    [
      JSON.stringify({ rev: 1, at: T0, kind: 'machineToken.add', payload: { token: record } }),
      JSON.stringify({
        rev: 2,
        at: T0 + 1,
        kind: 'machineToken.add',
        payload: { token: { ...record, token: 'second-legacy-token', cloneId: 'clone-two' } },
      }),
      JSON.stringify({ rev: 3, at: T0 + 2, kind: 'machineToken.remove', payload: { token: 'second-legacy-token' } }),
      '',
    ].join('\n'),
  )

  const store = new Store(emptyState({ ...REPO }), null)
  await replayWal(walPath, (e) => store.applyReplay(e))
  assert.deepEqual({ ...store.state.machineTokens }, { [RAW_LEGACY_TOKEN]: record }, 'a pre-auth WAL no longer replays')
  assert.equal(store.state.rev, 3)

  // Nothing NEW can write one. `machineToken.add` is outside the live mutator table, so
  // it is not a MutationKind and `store.mutate` cannot name it — checked at compile time
  // here as well as at runtime, because the runtime check alone would pass if the kind
  // came back as a live mutator with a different name.
  const addIsReplayOnly: 'machineToken.add' extends MutationKind ? false : true = true
  assert.equal(addIsReplayOnly, true)
  assert.ok(!MUTATION_KINDS.includes('machineToken.add'), 'machineToken.add is a live mutation again')
  assert.deepEqual(REPLAY_ONLY_KINDS, ['machineToken.add'])
  // Retiring one stays a live mutation: that is upgrade.ts's exchange, and it only ever
  // deletes — which is the single thing that should still touch this map.
  assert.ok(MUTATION_KINDS.includes('machineToken.remove'))

  // And it reaches nothing that leaves the hub. The board snapshot drops the field by
  // name (a type-level omission, so a rename cannot quietly re-add it) …
  const snapshot = sanitizeForBoard(store.state)
  const noMachineTokens: 'machineTokens' extends keyof typeof snapshot ? false : true = true
  assert.equal(noMachineTokens, true)
  assert.ok(!Object.keys(snapshot).includes('machineTokens'))
  assert.ok(!JSON.stringify(snapshot).includes(RAW_LEGACY_TOKEN), 'a raw legacy token rode the board snapshot')

  // … and no API response carries it either: the surfaces that serve state are /healthz,
  // the enrolment list and the hook responses, and a hub holding the record answers none
  // of them with it.
  const h = await boot()
  try {
    h.store.applyReplay({
      rev: h.store.state.rev + 1,
      at: T0,
      kind: 'machineToken.add',
      payload: { token: record },
    })
    h.clones.enrol({ machine: 'old-mbp', token: 'clone-token-live', cloneId: 'clone-legacy' })
    const bodies: string[] = [
      await (await fetch(`${h.base}/healthz`)).text(),
      await (await fetch(`${h.base}/v1/enrolments?op=${OP_TOKEN}`)).text(),
      JSON.stringify((await post(`${h.base}/v1/hooks/session-start`, startBody('sess-live'), 'clone-token-live')).json),
      JSON.stringify((await post(`${h.base}/v1/hooks/heartbeat`, { sessionId: 'sess-live' }, 'clone-token-live')).json),
      JSON.stringify(
        (
          await post(
            `${h.base}/v1/hooks/stop`,
            { sessionId: 'sess-live', cloneId: 'clone-legacy', machine: 'old-mbp', at: T0 },
            'clone-token-live',
          )
        ).json,
      ),
    ]
    for (const body of bodies) {
      assert.ok(!body.includes(RAW_LEGACY_TOKEN), `a raw legacy token rode an API response: ${body.slice(0, 200)}`)
    }
    assert.equal(
      h.store.state.machineTokens[RAW_LEGACY_TOKEN]?.cloneId,
      'clone-legacy',
      'the record was needed for this',
    )
  } finally {
    await h.close()
  }
})

test('GET /v1/enrolments is control tier and states no credential material', async () => {
  const h = await boot()
  try {
    const enrolled = await post(`${h.base}/v1/enroll`, {
      joinKey: JOIN_KEY,
      machine: 'maya-mbp',
      cloneHint: '~/src/cart',
    })
    const cloneToken = String(enrolled.json.cloneToken)
    const cloneId = String(enrolled.json.cloneId)

    assert.equal((await fetch(`${h.base}/v1/enrolments`)).status, 401)
    assert.equal((await fetch(`${h.base}/v1/enrolments?k=${BOARD_KEY}`)).status, 401, 'the view tier read the roster')

    await post(`${h.base}/v1/hooks/session-start`, startBody('sess-a'), cloneToken)
    const listed = await fetch(`${h.base}/v1/enrolments?op=${OP_TOKEN}`)
    assert.equal(listed.status, 200)
    const payload = (await listed.json()) as { enrolments: Record<string, unknown>[] }
    assert.equal(payload.enrolments.length, 1)
    const record = payload.enrolments[0] as Record<string, unknown>
    assert.equal(record.cloneId, cloneId)
    assert.equal(record.machine, 'maya-mbp')
    assert.equal(record.cloneHint, '~/src/cart')
    assert.equal(record.lastSeenAt, T0, 'last seen is what makes a stale checkout visible')
    // Neither the token nor its hash is on this surface.
    const serialized = JSON.stringify(payload)
    assert.ok(!serialized.includes(cloneToken))
    assert.ok(!serialized.includes(hashCloneToken(cloneToken)))
    assert.ok(!serialized.includes('tokenHash'))
  } finally {
    await h.close()
  }
})

// ---- the credential is read from the header alone ----

test('a clone token is read from the Authorization header only, never from a query parameter or the body', async () => {
  const h = await boot()
  try {
    h.clones.enrol({ machine: 'maya-mbp', token: 'token-maya', cloneId: 'clone-maya' })
    // A query parameter would put the credential in every proxy log and shell history.
    const viaQuery = await post(`${h.base}/v1/hooks/session-start?t=token-maya`, startBody('sess-a'))
    assert.equal(viaQuery.status, 401)
    const viaBody = await post(`${h.base}/v1/hooks/session-start`, {
      ...startBody('sess-a'),
      machineToken: 'token-maya',
      cloneToken: 'token-maya',
    })
    assert.equal(viaBody.status, 401)
    assert.deepEqual(Object.keys(h.store.state.sessions), [])

    assert.equal(bearerFrom({ authorization: 'Bearer abc' }), 'abc')
    assert.equal(bearerFrom({ authorization: 'bearer abc' }), 'abc', 'the scheme is case-insensitive')
    assert.equal(bearerFrom({ authorization: 'Bearer   ' }), undefined)
    assert.equal(bearerFrom({ authorization: 'Basic abc' }), undefined)
    assert.equal(bearerFrom({}), undefined)

    assert.deepEqual(namedSessionId({ sessionId: 'a' }), { ok: true, id: 'a' })
    assert.deepEqual(
      namedSessionId({ session_id: 'b' }),
      { ok: true, id: 'b' },
      'the platform dialect names it session_id',
    )
    assert.deepEqual(namedSessionId({ sessionId: 'a', session_id: 'a' }), { ok: true, id: 'a' })
    assert.deepEqual(namedSessionId({ sessionId: '' }), { ok: true, id: undefined })
    assert.deepEqual(namedSessionId(null), { ok: true, id: undefined })
    assert.equal(namedSessionId({ sessionId: 'a', session_id: 'b' }).ok, false)
    assert.equal(namedSessionId({ sessionId: ['a'] }).ok, false)
  } finally {
    await h.close()
  }
})

// ---- the enrolled clone still works end to end ----

test('an enrolled clone runs the ordinary loop: register, lease, claim, heartbeat, end', async () => {
  const h = await boot()
  try {
    const enrolled = await post(`${h.base}/v1/enroll`, { joinKey: JOIN_KEY, machine: 'maya-mbp' })
    const token = String(enrolled.json.cloneToken)

    const started = await post(`${h.base}/v1/hooks/session-start`, startBody('sess-a'), token)
    assert.equal(started.status, 200)
    assert.match(String(started.json.context), /^Switchboard: Board state at session start:/)

    createTask(h.store, { id: 'T-01', title: 'Cart API', area: 'backend', suggestedPaths: ['api/routes.ts'] }, T0)
    const claim = claimTask(h.store, 'sess-a', 'T-01', T0, newId)
    assert.equal(claim.ok, true)

    const edit = await post(
      `${h.base}/v1/hooks/pre-tool-use`,
      { session_id: 'sess-a', cwd: '/repo', tool_name: 'Edit', tool_input: { file_path: '/repo/api/routes.ts' } },
      token,
    )
    assert.equal(edit.status, 200)
    assert.deepEqual(edit.json, {}, 'a silent grant is still silent')

    const written = await post(
      `${h.base}/v1/hooks/transcript`,
      { sessionId: 'sess-a', turns: [{ seq: 1, at: T0, role: 'assistant', text: 'editing the route', tools: [] }] },
      token,
    )
    assert.equal(written.status, 200)
    assert.equal(h.transcripts.ring('sess-a').length, 1)

    assert.equal((await post(`${h.base}/v1/hooks/heartbeat`, { sessionId: 'sess-a' }, token)).status, 200)
    assert.equal((await post(`${h.base}/v1/hooks/session-end`, { sessionId: 'sess-a' }, token)).status, 200)
    assert.equal(h.store.state.sessions['sess-a']?.status, 'gone')
  } finally {
    await h.close()
  }
})

// ---- a session with no lease still cannot be griefed by an unauthenticated caller ----

test('the ungated-edit activity line an unregistered session used to write needs a credential now', async () => {
  const h = await boot()
  try {
    // Before the gate, this exact request wrote one activity entry per edit, from any
    // caller, for any invented session id.
    for (let i = 0; i < 5; i += 1) {
      const refused = await post(`${h.base}/v1/hooks/pre-tool-use`, {
        session_id: `invented-${i}`,
        cwd: '/repo',
        tool_name: 'Edit',
        tool_input: { file_path: '/repo/api/routes.ts' },
      })
      assert.equal(refused.status, 401)
    }
    assert.equal(h.store.state.activity.length, 0)

    // An enrolled clone naming an unregistered session still fails open — the edit is
    // allowed and the gap is visible on the board, which is the §21 posture.
    h.clones.enrol({ machine: 'maya-mbp', token: 'token-maya', cloneId: 'clone-maya' })
    const allowed = await post(
      `${h.base}/v1/hooks/pre-tool-use`,
      { session_id: 'unregistered', cwd: '/repo', tool_name: 'Edit', tool_input: { file_path: '/repo/api/routes.ts' } },
      'token-maya',
    )
    assert.equal(allowed.status, 200)
    assert.deepEqual(allowed.json, {}, 'an ungated edit is allowed, never denied')
    assert.match(h.store.state.activity.at(-1)?.text ?? '', /passed ungated/)
  } finally {
    await h.close()
  }
})

// ---- a held lease survives its holder re-authenticating ----

test('leases and sessions survive a hub-side gate: the same clone token resumes its own session', async () => {
  const h = await boot()
  try {
    h.clones.enrol({ machine: 'maya-mbp', token: 'token-maya', cloneId: 'clone-maya' })
    await post(`${h.base}/v1/hooks/session-start`, startBody('sess-a'), 'token-maya')
    const session = h.store.state.sessions['sess-a'] as Session
    ensureLease(h.store, session, ['api/routes.ts'], 'cart route', T0, newId())

    await post(`${h.base}/v1/hooks/session-end`, { sessionId: 'sess-a' }, 'token-maya')
    assert.equal(h.store.state.sessions['sess-a']?.status, 'gone')

    // Its own clone revives it; nobody else's does (the gate refuses them first).
    const resumed = await post(`${h.base}/v1/hooks/session-start`, startBody('sess-a'), 'token-maya')
    assert.equal(resumed.status, 200)
    assert.equal(h.store.state.sessions['sess-a']?.status, 'active')

    h.clones.enrol({ machine: 'dev-mbp', token: 'token-dev', cloneId: 'clone-dev' })
    await post(`${h.base}/v1/hooks/session-end`, { sessionId: 'sess-a' }, 'token-maya')
    const peerRevive = await post(`${h.base}/v1/hooks/session-start`, startBody('sess-a'), 'token-dev')
    assert.equal(peerRevive.status, 403)
    assert.equal(h.store.state.sessions['sess-a']?.status, 'gone')
  } finally {
    await h.close()
  }
})
