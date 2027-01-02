// The multiplayer control plane (docs/MULTIPLAYER.md), hub half:
//  §1 operator identity — mint/verify/revoke, hashed at rest, the shared constant-time
//     compare, and data-dir resolution for the CLI subcommands;
//  §5 tiers on the HTTP surface — a view-tier caller (board key) is refused every
//     control action; the operator token drives them, attributed by name;
//  §2 transcripts — clone-token-gated writes, a bounded ring outside every snapshot,
//     control-tier reads and the per-session SSE topic;
//  §3 prompts — queued WAL-logged, delivered exactly once via stopBlockReason at a
//     turn boundary, or riding `context` when stop_hook_active is true or the
//     delivery point is any other hook;
//  §7 the resident resumer — the liveness registry outside HubState, the third
//     delivery path for a session that has ENDED, and the identity rule that keeps one
//     clone's queued prompts out of another clone's hands.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { emptyState, Store } from '../src/state.ts'
import { Wal, replayWal } from '../src/wal.ts'
import {
  createOperatorRegistry,
  hashOperatorToken,
  resolveOperatorDataDir,
  startedHubError,
  OPERATORS_FILE,
} from '../src/operators.ts'
import { repoKeyFrom } from '../src/config.ts'
import { secretMatches } from '../src/http/capability.ts'
import { operatorTokenFrom, resolveTiers } from '../src/http/tiers.ts'
import { createSessionIdentity } from '../src/identity.ts'
import { createHookHandlers } from '../src/http/hooks.ts'
import { createServer } from '../src/http/server.ts'
import { sanitizeForBoard } from '../src/http/board.ts'
import { registerSession } from '../src/sessions.ts'
import { pendingFor } from '../src/notices.ts'
import { cancelTask, forceReleaseSession } from '../src/ops.ts'
import {
  deliverPrompts,
  PENDING_PROMPTS_PER_SESSION_MAX,
  pendingPrompts,
  RESUME_TEXT_MAX,
  pendingResumeCancel,
  queuePrompt,
  recordResumeOutcome,
  requestResumeCancel,
  sweepResumeCancels,
  takeResumeJob,
  PROMPT_TEXT_MAX,
  RESUME_CANCEL_GRACE_MS,
} from '../src/prompts.ts'
import {
  cleanDetail,
  createResumerRegistry,
  readResumerBeat,
  RESUMER_MISSED_POLLS,
  RESUMER_POLL_MS,
  type ResumerView,
} from '../src/resumers.ts'
import {
  createTranscriptBudget,
  createTranscriptStore,
  handleTranscriptWrite,
  streamTranscript,
  TRANSCRIPT_CLONE_BYTES_PER_MIN,
  TRANSCRIPT_RING_TURNS,
  TRANSCRIPT_TEXT_CAP,
  type TranscriptTurn,
} from '../src/transcripts.ts'
import type { ResumeReport, ResumerResponse, Session, StopBody } from '../src/types.ts'
import { makeCloneFixture, type CloneFixture } from './clone-fixture.ts'

const REPO = { name: 'demo', remote: 'file:///tmp/demo', baseBranch: 'main', liveBranch: 'switchboard/live' }
const T0 = 2_100_000_000_000
const BOARD_KEY = 'mp-test-board-key-4d5e6f'
const OP_TOKEN = 'mp-test-operator-token-7g8h9i'
/** A SECOND operator, so §8 can tell whose words ran from who stopped the run. */
const OP_TOKEN_2 = 'mp-test-operator-token-maya-1a2b'
const SECRET = 'mp-test-session-secret'

let idCounter = 0
const newId = () => `mid-${++idCounter}`

function freshStore(wal: Wal | null = null): Store {
  return new Store(emptyState({ ...REPO }), wal)
}

function makeIdentity(store: Store) {
  return createSessionIdentity(SECRET, (sessionId) => store.state.sessions[sessionId]?.keyBinding ?? null)
}

function sessionBody(id: string, humanName: string) {
  return {
    sessionId: id,
    cloneId: `clone-${id}`,
    machine: `${humanName}-mbp`,
    humanName,
    cwd: '/repo',
    workBranch: `switchboard/${id.slice(0, 8)}`,
    baseSha: 'base0',
    agentKind: 'claude-code' as const,
    at: T0,
  }
}

/** A session whose clone presented `machineToken` at registration — the real binding. */
function addBoundSession(
  store: Store,
  identity: ReturnType<typeof makeIdentity>,
  id: string,
  humanName: string,
  cloneToken: string,
): Session {
  return registerSession(store, sessionBody(id, humanName), T0, {
    cloneId: `clone-${id}`,
    tokenFp: identity.fingerprint(cloneToken),
  }).session
}

function turn(seq: number, text: string): TranscriptTurn {
  return { seq, at: T0 + seq, role: seq % 2 === 0 ? 'user' : 'assistant', text, tools: [] }
}

// ---- §1 operator identity: mint, hash at rest, verify, revoke ----

test('operator tokens: minted once, stored only as sha256 in a 0600 file, verified constant-time to a NAME', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-operators-'))
  const registry = createOperatorRegistry(dir)

  const added = registry.add('ansh', { at: T0 })
  assert.equal(added.ok, true)
  const token = (added as { token: string }).token
  assert.ok(token.length >= 24, 'the minted token carries real entropy')

  // Hash at rest: the raw token appears nowhere in the data dir; its sha256 does.
  const file = path.join(dir, OPERATORS_FILE)
  const raw = fs.readFileSync(file, 'utf8')
  assert.ok(!raw.includes(token), 'the raw token is at rest in operators.json')
  assert.ok(raw.includes(hashOperatorToken(token)), 'the stored hash is the sha256 of the token')
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'operators.json is 0600, like board.key')

  // Verify answers the NAME, and only for the exact token.
  assert.equal(registry.verify(token), 'ansh')
  assert.equal(registry.verify(`${token}x`), null)
  assert.equal(registry.verify(token.slice(0, -1)), null)
  assert.equal(registry.verify(''), null)
  assert.equal(registry.verify(undefined), null)

  // A second name coexists; a duplicate is refused rather than silently rotated.
  const maya = registry.add('maya', { at: T0 + 1, token: 'maya-fixed-token-for-test' })
  assert.equal(maya.ok, true)
  assert.equal(registry.verify('maya-fixed-token-for-test'), 'maya')
  const dup = registry.add('ansh', { at: T0 + 2 })
  assert.equal(dup.ok, false)
  assert.match((dup as { error: string }).error, /already exists/)
  assert.deepEqual(
    registry.list().map((o) => o.name),
    ['ansh', 'maya'],
  )

  // Revocation is immediate and per-name.
  assert.equal(registry.revoke('ansh'), true)
  assert.equal(registry.verify(token), null, 'a revoked token still verifies')
  assert.equal(registry.verify('maya-fixed-token-for-test'), 'maya', 'revocation is per-operator')
  assert.equal(registry.revoke('ansh'), false, 'revoking a missing name reports it')

  // A name that could smuggle markup or quotes into notices is refused.
  const bad = registry.add('a name\nwith "quotes"', { at: T0 })
  assert.equal(bad.ok, false)
})

test("the registry refuses 'conductor' in any casing: the machine sender is not a mintable identity", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-operators-'))
  const registry = createOperatorRegistry(dir)
  // Every attribution sentinel keys on the literal sender string (messages.ts,
  // prompts.ts): a human credential under it would steer agents while the room reads
  // the words as the hub's own task queue — the conductor's promise inverted.
  for (const name of ['conductor', 'Conductor', 'CONDUCTOR']) {
    const refused = registry.add(name, { at: T0 })
    assert.equal(refused.ok, false)
    assert.match((refused as { error: string }).error, /hub's own dispatch sender/)
  }
  // The pattern check still speaks first for names that fail both.
  assert.equal(registry.add('con ductor', { at: T0 }).ok, false)
})

test('the registry re-reads its file per verify: an `operator add` beside a live hub needs no restart', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-operators-live-'))
  const hubSide = createOperatorRegistry(dir) // the running hub's instance
  assert.equal(hubSide.verify('late-token'), null)

  const cliSide = createOperatorRegistry(dir) // a separate `operator add` process
  cliSide.add('late', { at: T0, token: 'late-token' })
  assert.equal(hubSide.verify('late-token'), 'late', 'the hub instance sees the new operator')

  cliSide.revoke('late')
  assert.equal(hubSide.verify('late-token'), null, 'the hub instance sees the revocation')

  // A corrupt file reads as no operators, never as an open gate.
  fs.writeFileSync(path.join(dir, OPERATORS_FILE), 'not json{{{')
  assert.equal(hubSide.verify('late-token'), null)
})

test('operators.ts reuses the one capability compare — no second timing-sensitive equality exists', () => {
  const source = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'operators.ts'), 'utf8')
  assert.match(source, /secretMatches/, 'the shared helper is what verifies')
  assert.doesNotMatch(source, /timingSafeEqual/, 'operators.ts grew its own comparison')
  // And the shared helper itself refuses an empty expectation.
  assert.equal(secretMatches('', ''), false)
  assert.equal(secretMatches('x', 'x'), true)
})

test('resolveOperatorDataDir: --data-dir wins, --repo derives the standard path, a lone hub dir needs no flag', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-ophome-'))
  assert.deepEqual(resolveOperatorDataDir(['--data-dir', '/x/y'], {}, home), { ok: true, dir: '/x/y' })
  const viaRepo = resolveOperatorDataDir(['--repo', 'https://github.com/acme/cart.git'], {}, home)
  assert.deepEqual(viaRepo, {
    ok: true,
    dir: path.join(home, '.switchboard-hub', repoKeyFrom('https://github.com/acme/cart.git')),
  })

  const none = resolveOperatorDataDir([], {}, home)
  assert.equal(none.ok, false)

  // One data dir carrying a board.key is unambiguous.
  const only = path.join(home, '.switchboard-hub', 'cart-12345678')
  fs.mkdirSync(only, { recursive: true })
  fs.writeFileSync(path.join(only, 'board.key'), 'k\n')
  assert.deepEqual(resolveOperatorDataDir([], {}, home), { ok: true, dir: only })

  // Two hubs on one machine: the command states the candidates and takes a flag.
  const second = path.join(home, '.switchboard-hub', 'shop-87654321')
  fs.mkdirSync(second, { recursive: true })
  fs.writeFileSync(path.join(second, 'board.key'), 'k\n')
  const ambiguous = resolveOperatorDataDir([], {}, home)
  assert.equal(ambiguous.ok, false)
  assert.match((ambiguous as { error: string }).error, /cart-12345678/)
})

test('join-key with a wrong --repo spelling exits 1 and creates nothing; a started hub prints its key', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-joinhome-'))
  const startedName = repoKeyFrom('https://github.com/acme/shop.git')
  const started = path.join(home, '.switchboard-hub', startedName)
  fs.mkdirSync(started, { recursive: true })
  fs.writeFileSync(path.join(started, 'board.key'), 'board\n')
  fs.writeFileSync(path.join(started, 'join.key'), 'the-real-join-key\n')
  const entry = path.resolve(import.meta.dirname, '..', 'src', 'index.ts')
  const run = (args: string[]) =>
    spawnSync(process.execPath, ['--import', 'tsx', entry, ...args], {
      encoding: 'utf8',
      cwd: path.resolve(import.meta.dirname, '..'),
      env: { ...process.env, HOME: home, SWITCHBOARD_ENV_FILE: '/dev/null' },
      timeout: 20_000,
    })

  const wrong = run(['join-key', '--repo', 'https://github.com/acme/shop'])
  assert.equal(wrong.status, 1, wrong.stdout)
  assert.match(wrong.stderr, /No hub has been started in/)
  assert.match(wrong.stderr, new RegExp(startedName), 'the error lists the hubs that do exist')
  assert.match(wrong.stderr, /same text the hub was started with/)
  assert.deepEqual(fs.readdirSync(path.join(home, '.switchboard-hub')), [startedName])

  const missing = run(['operator', 'list', '--data-dir', path.join(home, 'nope')])
  assert.equal(missing.status, 1, missing.stdout)
  assert.equal(fs.existsSync(path.join(home, 'nope')), false)

  const right = run(['join-key', '--data-dir', started])
  assert.equal(right.status, 0, right.stderr)
  assert.match(right.stdout, /join key: the-real-join-key/)
  assert.equal(startedHubError(started, home), null)
  fs.rmSync(home, { recursive: true, force: true })
})

// ---- §5 tier resolution ----

test('resolveTiers: board key proves view, operator token proves control (and subsumes view)', () => {
  const deps = { boardKey: BOARD_KEY, verifyOperator: (t: string | undefined) => (t === OP_TOKEN ? 'ansh' : null) }
  const url = (q: string) => new URL(`http://h/v1/x${q}`)

  assert.deepEqual(resolveTiers(url(''), {}, deps), { view: false, operator: null })
  assert.deepEqual(resolveTiers(url(`?k=${BOARD_KEY}`), {}, deps), { view: true, operator: null })
  assert.deepEqual(resolveTiers(url(`?op=${OP_TOKEN}`), {}, deps), { view: true, operator: 'ansh' })
  assert.deepEqual(resolveTiers(url(`?k=${BOARD_KEY}&op=${OP_TOKEN}`), {}, deps), { view: true, operator: 'ansh' })
  assert.deepEqual(resolveTiers(url('?op=wrong'), {}, deps), { view: false, operator: null })

  // The Authorization header carries the token where a query param is awkward.
  assert.deepEqual(resolveTiers(url(''), { authorization: `Bearer ${OP_TOKEN}` }, deps), {
    view: true,
    operator: 'ansh',
  })
  assert.equal(operatorTokenFrom(url(''), { authorization: 'Bearer   ' }), undefined)
  assert.equal(operatorTokenFrom(url('?op=q-token'), { authorization: 'Bearer h-token' }), 'q-token')
})

// ---- the HTTP surface: every new and moved endpoint refuses the view tier ----

type HttpHarness = {
  store: Store
  identity: ReturnType<typeof makeIdentity>
  transcripts: ReturnType<typeof createTranscriptStore>
  hooks: ReturnType<typeof createHookHandlers>
  base: string
  boardActionCalls: Record<string, unknown>[]
  revertCalls: [string, string, string][]
  clones: CloneFixture
  setNow: (t: number) => void
  close: () => Promise<void>
}

async function bootHttp(): Promise<HttpHarness> {
  const store = freshStore()
  const identity = makeIdentity(store)
  const transcripts = createTranscriptStore()
  const transcriptBudget = createTranscriptBudget()
  let clockNow = T0 + 30
  // The real agent-tier gate (docs/AUTH.md), assembled as index.ts assembles it.
  const clones = makeCloneFixture(store, identity, { now: () => clockNow, newId })
  const hooks = createHookHandlers({
    store,
    newId,
    now: () => clockNow,
    repoTree: () => [],
    liveTip: () => null,
    enqueue: () => {},
    identity,
  })
  const boardActionCalls: Record<string, unknown>[] = []
  const revertCalls: [string, string, string][] = []
  // A stand-in for board.ts's action handler: reads the (replayed) body stream itself,
  // which is exactly what the pass-through must keep working.
  const boardHandle = (req: http.IncomingMessage, res: http.ServerResponse, url: URL): boolean => {
    if (url.pathname !== '/v1/board/actions' || req.method !== 'POST') return false
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      boardActionCalls.push(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, via: 'board' }))
    })
    return true
  }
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
    boardHandle,
    control: {
      boardKey: BOARD_KEY,
      verifyOperator: (t) => (t === OP_TOKEN ? 'ansh' : t === OP_TOKEN_2 ? 'maya' : null),
    },
    cloneGate: clones.gate,
    enrolments: clones.enrolments,
    ops: {
      forceRelease: ({ sessionId, reason, operator }) =>
        forceReleaseSession(store, { sessionId, reason, operator, at: clockNow, newId }),
      cancelTask: ({ taskId, reason, operator }) =>
        cancelTask(store, { taskId, reason, operator, at: clockNow, newId }),
      queuePrompt: ({ sessionId, text, operator }) => {
        const result = queuePrompt(store, {
          sessionId,
          text,
          operator,
          at: clockNow,
          newId,
          resumable: (cloneId) => hooks.resumers.resumable(cloneId, clockNow),
        })
        return result.ok ? { ok: true, promptId: result.prompt.id } : result
      },
      cancelResume: ({ sessionId, operator }) =>
        requestResumeCancel(store, {
          sessionId,
          operator,
          at: clockNow,
          newId,
          resumer: (cloneId) => hooks.resumers.view(cloneId, clockNow),
        }),
    },
    transcripts: {
      write: (body, writer) =>
        handleTranscriptWrite(
          {
            transcripts,
            sessions: () => store.state.sessions,
            budget: transcriptBudget,
            now: () => Date.now(),
          },
          body,
          writer,
        ),
      ring: (sessionId) => transcripts.ring(sessionId),
      stream: (sessionId, res, opts) => streamTranscript(transcripts, sessionId, res, opts),
    },
    sessionResumable: (sessionId) => {
      const session = store.state.sessions[sessionId]
      return session !== undefined && hooks.resumers.resumable(session.cloneId, clockNow)
    },
    boardRevert: async (taskId, reason, operator) => {
      revertCalls.push([taskId, reason, operator])
      return { result: 'green' }
    },
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  const base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
  return {
    store,
    identity,
    transcripts,
    hooks,
    clones,
    base,
    boardActionCalls,
    revertCalls,
    setNow: (t) => {
      clockNow = t
    },
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

/** `token` is the clone token a /v1/hooks/* request presents (docs/AUTH.md). */
function postJson(url: string, body: unknown, token?: string): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  })
}

test('tier enforcement: the board key opens none of the control endpoints; the operator token opens all of them', async () => {
  const h = await bootHttp()
  try {
    const sess = addBoundSession(h.store, h.identity, 'sess-a', 'Maya', 'token-a')

    // GET /v1/ops/whoami — the token validator.
    assert.equal((await fetch(`${h.base}/v1/ops/whoami`)).status, 401)
    assert.equal((await fetch(`${h.base}/v1/ops/whoami?k=${BOARD_KEY}`)).status, 401, 'view tier reached whoami')
    const who = await fetch(`${h.base}/v1/ops/whoami?op=${OP_TOKEN}`)
    assert.equal(who.status, 200)
    assert.deepEqual(await who.json(), { operator: 'ansh' })
    const whoHeader = await fetch(`${h.base}/v1/ops/whoami`, { headers: { authorization: `Bearer ${OP_TOKEN}` } })
    assert.equal(whoHeader.status, 200)
    assert.deepEqual(await whoHeader.json(), { operator: 'ansh' })

    // GET /v1/sessions/:id/transcript and /stream — control only.
    h.transcripts.append(sess.id, [turn(1, 'hello from the ring')])
    for (const route of [`/v1/sessions/${sess.id}/transcript`, `/v1/sessions/${sess.id}/stream`]) {
      assert.equal((await fetch(`${h.base}${route}`)).status, 401, `${route} served with no credential`)
      assert.equal((await fetch(`${h.base}${route}?k=${BOARD_KEY}`)).status, 401, `${route} served at view tier`)
    }
    const ring = await fetch(`${h.base}/v1/sessions/${sess.id}/transcript?op=${OP_TOKEN}`)
    assert.equal(ring.status, 200)
    const ringBody = (await ring.json()) as { sessionId: string; turns: TranscriptTurn[] }
    assert.equal(ringBody.sessionId, sess.id)
    assert.equal(ringBody.turns.length, 1)
    assert.equal(ringBody.turns[0]?.text, 'hello from the ring')

    // POST /v1/ops/prompt — control only; view tier changes nothing.
    const promptView = await postJson(`${h.base}/v1/ops/prompt?k=${BOARD_KEY}`, { sessionId: sess.id, text: 'x' })
    assert.equal(promptView.status, 401)
    assert.equal(h.store.state.prompts.length, 0, 'a refused prompt was queued anyway')
    const promptOk = await postJson(`${h.base}/v1/ops/prompt?op=${OP_TOKEN}`, {
      sessionId: sess.id,
      text: 'run the tests',
    })
    assert.equal(promptOk.status, 200)
    assert.equal(((await promptOk.json()) as { ok: boolean }).ok, true)
    assert.equal(h.store.state.prompts.length, 1)
    assert.equal(h.store.state.prompts[0]?.operator, 'ansh')
    const noSession = await postJson(`${h.base}/v1/ops/prompt?op=${OP_TOKEN}`, { sessionId: 'nobody', text: 'x' })
    assert.equal(noSession.status, 409)
    const noText = await postJson(`${h.base}/v1/ops/prompt?op=${OP_TOKEN}`, { sessionId: sess.id, text: '   ' })
    assert.equal(noText.status, 400)

    // POST /v1/ops (moved from the board key — docs/MULTIPLAYER.md §5).
    const opsView = await postJson(`${h.base}/v1/ops?k=${BOARD_KEY}`, {
      kind: 'force_release',
      sessionId: sess.id,
      reason: 'x',
    })
    assert.equal(opsView.status, 401, 'the board key still reaches the escape hatches')

    // /v1/board/actions: the board key alone is refused for every kind…
    for (const body of [
      { kind: 'note', text: 'demo at 5' },
      { kind: 'resync', sessionId: sess.id },
      { kind: 'anything' },
    ]) {
      const refused = await postJson(`${h.base}/v1/board/actions?k=${BOARD_KEY}`, body)
      assert.equal(refused.status, 401, body.kind)
      assert.match(((await refused.json()) as { error: string }).error, /no valid operator token/)
    }
    assert.deepEqual(h.boardActionCalls, [])
    // …and an operator's note passes through to board.ts, body intact.
    const note = await postJson(`${h.base}/v1/board/actions?op=${OP_TOKEN}`, { kind: 'note', text: 'demo at 5' })
    assert.equal(note.status, 200)
    assert.deepEqual(await note.json(), { ok: true, via: 'board' })
    assert.deepEqual(
      h.boardActionCalls,
      [{ kind: 'note', text: 'demo at 5' }],
      'the replayed body reached board.ts intact',
    )

    // A revert is handled in server.ts, and refused there before any work.
    const revertView = await postJson(`${h.base}/v1/board/actions?k=${BOARD_KEY}`, {
      kind: 'revert',
      taskId: 'T-01',
      reason: 'wrong shape',
    })
    assert.equal(revertView.status, 401)
    assert.deepEqual(h.revertCalls, [])
    const revertControl = await postJson(`${h.base}/v1/board/actions?k=${BOARD_KEY}&op=${OP_TOKEN}`, {
      kind: 'revert',
      taskId: 'T-01',
      reason: 'wrong shape',
    })
    assert.equal(revertControl.status, 200)
    assert.deepEqual(await revertControl.json(), { ok: true })
    assert.deepEqual(h.revertCalls, [['T-01', 'wrong shape', 'ansh']], 'the revert runs attributed to the operator')
    const revertNoReason = await postJson(`${h.base}/v1/board/actions?op=${OP_TOKEN}`, {
      kind: 'revert',
      taskId: 'T-01',
    })
    assert.equal(revertNoReason.status, 400)
  } finally {
    await h.close()
  }
})

// ---- §2 transcripts: the write gate is the clone token ----

test('a transcript write is accepted only from the session own clone; naming the session is not being it', async () => {
  const h = await bootHttp()
  try {
    const a = addBoundSession(h.store, h.identity, 'sess-a', 'Maya', 'token-a')
    addBoundSession(h.store, h.identity, 'sess-b', 'Dev', 'token-b')
    h.clones.enrol({ machine: 'Maya-mbp', token: 'token-a', cloneId: 'clone-sess-a' })
    h.clones.enrol({ machine: 'Dev-mbp', token: 'token-b', cloneId: 'clone-sess-b' })

    // The owner's token lands turns.
    const ok = await postJson(
      `${h.base}/v1/hooks/transcript`,
      { sessionId: a.id, cloneId: a.cloneId, turns: [turn(1, 'first'), turn(2, 'second')] },
      'token-a',
    )
    assert.equal(ok.status, 200)
    assert.deepEqual(await ok.json(), { ok: true, accepted: 2, seq: 2 })

    // A PEER's real token — a valid credential for a different session — is refused.
    const peer = await postJson(
      `${h.base}/v1/hooks/transcript`,
      { sessionId: a.id, cloneId: a.cloneId, turns: [turn(3, 'forged')] },
      'token-b',
    )
    assert.equal(peer.status, 403)
    assert.equal(h.transcripts.ring(a.id).length, 2, 'the forged turn entered the ring')

    // No credential at all is 401 before the handler; an unenrolled one is the same.
    const bare = await postJson(`${h.base}/v1/hooks/transcript`, { sessionId: a.id, turns: [turn(3, 'x')] })
    assert.equal(bare.status, 401)
    const stranger = await postJson(
      `${h.base}/v1/hooks/transcript`,
      { sessionId: a.id, turns: [turn(3, 'x')] },
      'token-never-enrolled',
    )
    assert.equal(stranger.status, 401)
    assert.equal(h.transcripts.ring(a.id).length, 2, 'a refused write reached the ring')

    // A session that bound no clone at all has no transcript writer.
    const unbound = registerSession(h.store, sessionBody('sess-c', 'Sam'), T0, null).session
    const toUnbound = await postJson(
      `${h.base}/v1/hooks/transcript`,
      { sessionId: unbound.id, turns: [turn(1, 'x')] },
      'token-a',
    )
    assert.equal(toUnbound.status, 403, 'a bindingless session has no transcript writer')

    // An unknown session gets the re-register flag, like the other hook endpoints.
    const ghost = await postJson(`${h.base}/v1/hooks/transcript`, { sessionId: 'ghost', turns: [] }, 'token-a')
    assert.equal(ghost.status, 200)
    assert.deepEqual(await ghost.json(), { ok: false, unknownSession: true })

    // A daemon restart re-sends old seqs: idempotent, nothing duplicates.
    const resend = await postJson(
      `${h.base}/v1/hooks/transcript`,
      { sessionId: a.id, turns: [turn(1, 'first'), turn(2, 'second'), turn(3, 'third')] },
      'token-a',
    )
    assert.deepEqual(await resend.json(), { ok: true, accepted: 1, seq: 3 })
    assert.deepEqual(
      h.transcripts.ring(a.id).map((t) => t.seq),
      [1, 2, 3],
    )
  } finally {
    await h.close()
  }
})

test('the ring is bounded at 200 turns, one REQUEST is bounded at 200 too, and malformed turns are dropped', () => {
  const transcripts = createTranscriptStore()
  const many: TranscriptTurn[] = []
  for (let i = 1; i <= 250; i++) many.push(turn(i, `turn ${i}`))

  // REGRESSION (finding 5): the ring cap bounded what was KEPT and nothing bounded the
  // work. One POST sanitized every turn in the body, pushed them all, notified every
  // subscriber for each, and then threw all but the last 200 away — so a single 1 MB body
  // churned thousands of turns through a ring that holds 200. One request now takes at
  // most one ring's worth, and the rest of the body is simply not read.
  assert.equal(transcripts.append('s-1', many), TRANSCRIPT_RING_TURNS)
  const firstPost = transcripts.ring('s-1')
  assert.equal(firstPost.length, TRANSCRIPT_RING_TURNS)
  assert.equal(firstPost[0]?.seq, 1)
  assert.equal(firstPost[firstPost.length - 1]?.seq, 200, 'one request took the first 200 turns it was given')

  // Across requests the ring still trims from the front: the daemon posts the rest next.
  assert.equal(transcripts.append('s-1', many.slice(200)), 50)
  const ring = transcripts.ring('s-1')
  assert.equal(ring.length, TRANSCRIPT_RING_TURNS)
  assert.equal(ring[0]?.seq, 51, 'the oldest turns fell off the front')
  assert.equal(ring[ring.length - 1]?.seq, 250)

  // Garbage in, nothing stored: bad role, missing seq, non-string text, non-array.
  assert.equal(
    transcripts.append('s-2', [
      { seq: 1, at: T0, role: 'system', text: 'x', tools: [] },
      { at: T0, role: 'user', text: 'x', tools: [] },
      { seq: 2, at: T0, role: 'user', text: 42, tools: [] },
      'not a turn',
    ]),
    0,
  )
  assert.equal(transcripts.ring('s-2').length, 0)
  assert.equal(transcripts.append('s-2', 'not an array'), 0)

  // Oversized text is capped hub-side and flagged truncated.
  transcripts.append('s-3', [turn(1, 'y'.repeat(10_000))])
  const capped = transcripts.ring('s-3')[0]
  assert.ok((capped?.text.length ?? 0) <= 4000)
  assert.equal(capped?.truncated, true)
})

test('ring contents never reach a board snapshot; queued prompts do (they are the panel pending list)', () => {
  const store = freshStore()
  const identity = makeIdentity(store)
  const transcripts = createTranscriptStore()
  const sess = addBoundSession(store, identity, 'sess-a', 'Maya', 'token-a')
  transcripts.append(sess.id, [turn(1, 'TRANSCRIPT-MARKER-cc11ee')])
  queuePrompt(store, { sessionId: sess.id, text: 'PROMPT-MARKER-dd22ff', operator: 'ansh', at: T0 + 1, newId })

  const serialized = JSON.stringify(sanitizeForBoard(store.state))
  assert.ok(!serialized.includes('TRANSCRIPT-MARKER-cc11ee'), 'a transcript turn rode the board snapshot')
  assert.ok(serialized.includes('PROMPT-MARKER-dd22ff'), 'the pending prompt is missing from the snapshot')
  assert.ok(serialized.includes('"prompts"'))
})

test('GET /v1/sessions/:id/stream: turns arrive as SSE `turn` frames; ?after replays the gap', async () => {
  const h = await bootHttp()
  try {
    const a = addBoundSession(h.store, h.identity, 'sess-a', 'Maya', 'token-a')
    h.transcripts.append(a.id, [turn(1, 'before-connect'), turn(2, 'also-before')])

    const sse = await new Promise<{ status: number; waitFor: (needle: string) => Promise<string>; close: () => void }>(
      (resolve, reject) => {
        const req = http.get(`${h.base}/v1/sessions/${a.id}/stream?op=${OP_TOKEN}&after=1`, (res) => {
          let buf = ''
          res.setEncoding('utf8')
          res.on('data', (c: string) => {
            buf += c
          })
          resolve({
            status: res.statusCode ?? 0,
            waitFor: (needle: string) =>
              new Promise<string>((ok, fail) => {
                const start = Date.now()
                const tick = (): void => {
                  if (buf.includes(needle)) return ok(buf)
                  if (Date.now() - start > 3000)
                    return fail(new Error(`no SSE frame containing ${needle}; got: ${buf.slice(0, 400)}`))
                  setTimeout(tick, 10)
                }
                tick()
              }),
            close: () => req.destroy(),
          })
        })
        req.on('error', reject)
      },
    )
    try {
      assert.equal(sse.status, 200)
      // after=1: turn 2 replays on connect; turn 1 does not.
      const replayed = await sse.waitFor('also-before')
      assert.ok(!replayed.includes('before-connect'), 'the pre-`after` turn was replayed anyway')

      // A live write fans out to the open stream.
      h.transcripts.append(a.id, [turn(3, 'live-turn-arrives')])
      const live = await sse.waitFor('live-turn-arrives')
      assert.match(live, /event: turn\ndata: \{"seq":3/)
    } finally {
      sse.close()
    }
  } finally {
    await h.close()
  }
})

// ---- §3 prompts: queue bookkeeping ----

function makeHookHarness() {
  const store = freshStore()
  const identity = makeIdentity(store)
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
  return {
    store,
    identity,
    handlers,
    setNow: (t: number) => {
      clockNow = t
    },
  }
}

function wire(id: string): { sessionId: string; cloneId: string; machine: string; at: number } {
  return { sessionId: id, cloneId: `clone-${id}`, machine: 'mbp', at: T0 }
}

test('queuePrompt: refusals are factual, a queued prompt states itself to the session and the activity feed', () => {
  const store = freshStore()
  const identity = makeIdentity(store)
  const sess = addBoundSession(store, identity, 'sess-a', 'Maya', 'token-a')

  const unknown = queuePrompt(store, { sessionId: 'nobody', text: 'x', operator: 'ansh', at: T0, newId })
  assert.equal(unknown.ok, false)
  assert.match((unknown as { error: string }).error, /No session nobody/)

  const blank = queuePrompt(store, { sessionId: sess.id, text: '   ', operator: 'ansh', at: T0, newId })
  assert.equal(blank.ok, false)
  const tooLong = queuePrompt(store, {
    sessionId: sess.id,
    text: 'x'.repeat(PROMPT_TEXT_MAX + 1),
    operator: 'ansh',
    at: T0,
    newId,
  })
  assert.equal(tooLong.ok, false)

  const queued = queuePrompt(store, {
    sessionId: sess.id,
    text: 'check the failing gate first',
    operator: 'ansh',
    at: T0 + 5,
    newId,
  })
  assert.equal(queued.ok, true)
  assert.equal(pendingPrompts(store.state, sess.id).length, 1)

  // §4: the steered session is told, factually, operator named — and the room's feed records it.
  const record = pendingFor(store.state, sess.id).find((n) =>
    n.message.includes('Operator ansh sent this session a prompt'),
  )
  assert.ok(record, 'the session carries no record that a human steered it')
  const activity = store.state.activity.find((e) => e.text.startsWith('Operator ansh sent a prompt to'))
  assert.equal(
    activity?.text,
    "Operator ansh sent a prompt to Maya's session.",
    "the feed is the view tier's: no prompt text",
  )

  // A gone session is not faked (§3): the refusal names the state.
  store.mutate('session.status', { sessionId: sess.id, status: 'gone' }, T0 + 6)
  const gone = queuePrompt(store, { sessionId: sess.id, text: 'x', operator: 'ansh', at: T0 + 7, newId })
  assert.equal(gone.ok, false)
  assert.match((gone as { error: string }).error, /has ended/)
})

// ---- §3 prompts: delivery, exactly once ----

test('a pending prompt delivers via stopBlockReason at a turn boundary — once, attributed, never twice', () => {
  const h = makeHookHarness()
  const sess = addBoundSession(h.store, h.identity, 'sess-a', 'Maya', 'token-a')
  queuePrompt(h.store, {
    sessionId: sess.id,
    text: 'run the e2e suite before finishing',
    operator: 'ansh',
    at: T0 + 1,
    newId,
  })

  h.setNow(T0 + 2)
  const first = h.handlers.stop({ ...wire(sess.id) } as StopBody)
  assert.equal(first.stopBlockReason, 'Operator ansh sent: run the e2e suite before finishing')
  assert.ok(!(first.context ?? '').includes('Operator ansh sent:'), 'the prompt text doubled into context')

  const prompt = h.store.state.prompts[0]
  assert.equal(prompt?.delivered, true)
  assert.equal(prompt?.deliveredVia, 'stop_block')
  assert.equal(prompt?.deliveredAt, T0 + 2)

  // Exactly once: the next stop carries nothing.
  const second = h.handlers.stop({ ...wire(sess.id) } as StopBody)
  assert.equal(second.stopBlockReason, undefined)

  // Two pending prompts ride one boundary, in queue order, each attributed.
  queuePrompt(h.store, { sessionId: sess.id, text: 'first', operator: 'ansh', at: T0 + 3, newId })
  queuePrompt(h.store, { sessionId: sess.id, text: 'second', operator: 'maya', at: T0 + 4, newId })
  const both = h.handlers.stop({ ...wire(sess.id) } as StopBody)
  assert.equal(both.stopBlockReason, 'Operator ansh sent: first\nOperator maya sent: second')
})

test('stop_hook_active true routes the prompt into context instead — the block cap stays unreachable', () => {
  const h = makeHookHarness()
  const sess = addBoundSession(h.store, h.identity, 'sess-a', 'Maya', 'token-a')
  queuePrompt(h.store, { sessionId: sess.id, text: 'stop after this test passes', operator: 'ansh', at: T0 + 1, newId })

  const res = h.handlers.stop({ ...wire(sess.id), stopHookActive: true } as StopBody)
  assert.equal(res.stopBlockReason, undefined, 'a blocked-once stop was blocked again')
  assert.match(res.context ?? '', /Operator ansh sent: stop after this test passes/)
  assert.equal(h.store.state.prompts[0]?.deliveredVia, 'context')

  // Still exactly once: a later plain stop has nothing left to deliver.
  const later = h.handlers.stop({ ...wire(sess.id) } as StopBody)
  assert.equal(later.stopBlockReason, undefined)
  assert.ok(!(later.context ?? '').includes('Operator ansh sent:'))
})

test('mid-turn hooks never consume a prompt; the Stop hook is what delivers it', () => {
  const h = makeHookHarness()
  const sess = addBoundSession(h.store, h.identity, 'sess-a', 'Maya', 'token-a')
  queuePrompt(h.store, { sessionId: sess.id, text: 'do the thing', operator: 'ansh', at: T0 + 1, newId })

  // Only Stop's decision:block makes the operator's words the agent's next instruction.
  // A turn fires many tool hooks and one Stop, so a mid-turn hook that consumed the
  // prompt would win the race and downgrade it to context the agent may read past.
  const post = h.handlers.postToolUse({ ...wire(sess.id), toolName: 'Edit', paths: [] } as never)
  assert.doesNotMatch(post.context ?? '', /do the thing/)
  const pre = h.handlers.preToolUse({
    session_id: sess.id,
    cwd: '/repo',
    tool_name: 'Edit',
    tool_input: { file_path: '/repo/src/a.ts' },
  }) as { hookSpecificOutput?: { additionalContext?: string } }
  assert.doesNotMatch(pre.hookSpecificOutput?.additionalContext ?? '', /do the thing/)
  const ups = h.handlers.userPromptSubmit({ session_id: sess.id, prompt: 'hi' }) as {
    hookSpecificOutput?: { additionalContext?: string }
  }
  assert.doesNotMatch(ups.hookSpecificOutput?.additionalContext ?? '', /do the thing/)
  assert.equal(pendingPrompts(h.store.state, sess.id).length, 1, 'still pending after three mid-turn hooks')

  // Stop takes it, once, as a block.
  const stopped = h.handlers.stop({ ...wire(sess.id) } as StopBody)
  assert.match(stopped.stopBlockReason ?? '', /Operator ansh sent: do the thing/)
  assert.equal(pendingPrompts(h.store.state, sess.id).length, 0)
  assert.equal(h.handlers.stop({ ...wire(sess.id) } as StopBody).stopBlockReason, undefined, 'never twice')
})

test('a Stop already blocked once falls back to context, since blocking again is not available', () => {
  const h = makeHookHarness()
  const sess = addBoundSession(h.store, h.identity, 'sess-a', 'Maya', 'token-a')
  queuePrompt(h.store, { sessionId: sess.id, text: 'second wind', operator: 'ansh', at: T0 + 1, newId })
  const out = h.handlers.stop({ ...wire(sess.id), stopHookActive: true } as StopBody)
  assert.equal(out.stopBlockReason, undefined, 'the platform caps consecutive blocks')
  assert.match(out.context ?? '', /Operator ansh sent: second wind/)
  assert.equal(pendingPrompts(h.store.state, sess.id).length, 0)
})

test('an unauthenticated session-start cannot consume a prompt, and no session-start delivers one', () => {
  const h = makeHookHarness()
  const sess = addBoundSession(h.store, h.identity, 'sess-a', 'Maya', 'token-a')
  queuePrompt(h.store, { sessionId: sess.id, text: 'second wave', operator: 'ansh', at: T0 + 2, newId })

  // Naming a session is not being it: the unauthenticated POST neither reads the
  // prompt nor consumes it.
  const impostor = h.handlers.sessionStart({ ...sessionBody(sess.id, 'Maya') })
  assert.ok(!(impostor.context ?? '').includes('Operator ansh sent:'), 'naming the session read its prompt')
  assert.equal(pendingPrompts(h.store.state, sess.id).length, 1)

  // Nor does the session's OWN clone take it at session-start — only Stop delivers to a
  // live session, so the prompt survives for the boundary where it can compel action.
  const own = h.handlers.sessionStart(sessionBody(sess.id, 'Maya'), {
    cloneId: 'clone-sess-a',
    machine: 'Maya-mbp',
    tokenFp: h.identity.fingerprint('token-a'),
  })
  assert.ok(!(own.context ?? '').includes('Operator ansh sent:'))
  assert.equal(pendingPrompts(h.store.state, sess.id).length, 1)
  assert.match(h.handlers.stop({ ...wire(sess.id) } as StopBody).stopBlockReason ?? '', /second wave/)
})

// ---- §7 the resident resumer ----

test('the resumer registry: one poll makes a clone wakeable, three missed polls age it out, no claude never wakes it', () => {
  const registry = createResumerRegistry()
  const beat = (over: Partial<Parameters<typeof registry.observe>[0]> = {}) =>
    registry.observe({
      cloneId: 'clone-sess-a',
      machine: 'Maya-mbp',
      pid: 4242,
      claudeAvailable: true,
      queued: 0,
      at: T0,
      ...over,
    })

  assert.equal(registry.resumable('clone-sess-a', T0), false, 'an unregistered clone read as wakeable')
  assert.equal(registry.view('clone-sess-a', T0), null)

  const view = beat()
  assert.equal(view.resumable, true)
  assert.equal(view.machine, 'Maya-mbp')
  assert.equal(view.pid, 4242)
  assert.deepEqual(
    registry.list(T0).map((r) => [r.cloneId, r.resumable]),
    [['clone-sess-a', true]],
  )

  // The window is exactly 3 polls wide, and the record survives the fact expiring:
  // the board can still say WHICH clone went quiet.
  const window = RESUMER_POLL_MS * RESUMER_MISSED_POLLS
  assert.equal(registry.resumable('clone-sess-a', T0 + window - 1), true)
  assert.equal(registry.resumable('clone-sess-a', T0 + window), false, 'a clone stayed wakeable past 3 missed polls')
  assert.equal(registry.view('clone-sess-a', T0 + window)?.resumable, false)
  assert.equal(registry.view('clone-sess-a', T0 + window)?.machine, 'Maya-mbp')

  // A later beat revives it; a beat with no `claude` on PATH does not.
  beat({ at: T0 + window })
  assert.equal(registry.resumable('clone-sess-a', T0 + window + 1), true)
  beat({ at: T0 + window + 2, claudeAvailable: false, busySessionId: 'sess-a', queued: 3 })
  assert.equal(
    registry.resumable('clone-sess-a', T0 + window + 3),
    false,
    'a clone with no claude binary was reported wakeable',
  )
  const busy = registry.view('clone-sess-a', T0 + window + 3)
  assert.equal(busy?.busySessionId, 'sess-a')
  assert.equal(busy?.queued, 3)

  registry.drop('clone-sess-a')
  assert.equal(registry.view('clone-sess-a', T0 + window + 3), null)
})

test('a resumer beat is read from the wire only for facts, never for identity: body.cloneId is ignored', () => {
  const { beat, results } = readResumerBeat(
    {
      cloneId: 'clone-somebody-else',
      machine: 'Maya-mbp',
      at: T0,
      pid: 99,
      claudeAvailable: true,
      busySessionId: 'sess-a',
      queued: 2,
      results: [
        { promptIds: ['p-1'], sessionId: 'sess-a', outcome: 'finished', detail: 'ok in 4s', at: T0 },
        { promptIds: [], sessionId: 'sess-a', outcome: 'finished', at: T0 }, // no ids: not a report
        { promptIds: ['p-2'], sessionId: 'sess-a', outcome: 'exploded', at: T0 }, // not an outcome
        'not a report',
      ],
    },
    { cloneId: 'clone-from-the-token', at: T0 + 5 },
  )
  assert.equal(beat.cloneId, 'clone-from-the-token', 'the body claim overrode the authenticated clone')
  assert.equal(beat.at, T0 + 5, 'the client clock was trusted over the hub clock')
  assert.equal(beat.machine, 'Maya-mbp')
  assert.equal(beat.busySessionId, 'sess-a')
  assert.equal(beat.queued, 2)
  assert.equal(results.length, 1, 'a malformed report was kept')
  assert.equal(results[0]?.detail, 'ok in 4s', 'a control character reached the board')

  // An empty body registers the clone the token named and nothing else.
  const bare = readResumerBeat({}, { cloneId: 'clone-x', at: T0 })
  assert.deepEqual(bare.results, [])
  assert.equal(bare.beat.claudeAvailable, false, 'claudeAvailable defaulted to true')
  assert.equal(bare.beat.machine, 'unknown')

  // The hub caps a detail the CLI did not cap: it is the boundary that holds.
  assert.equal(cleanDetail('z'.repeat(900)).length, 400)
  assert.match(cleanDetail('z'.repeat(900)), /…$/)
})

test('a prompt for an ENDED session: accepted while its clone has a live resumer, refused factually when it has none', async () => {
  const h = await bootHttp()
  try {
    const sess = addBoundSession(h.store, h.identity, 'sess-a', 'Maya', 'token-a')
    h.clones.enrol({ machine: 'Maya-mbp', token: 'token-a', cloneId: 'clone-sess-a' })
    h.setNow(T0 + 100)
    h.store.mutate('session.status', { sessionId: sess.id, status: 'gone' }, T0 + 100)

    // No resumer resident: the refusal names what is absent, and queues nothing.
    const refused = await postJson(`${h.base}/v1/ops/prompt?op=${OP_TOKEN}`, {
      sessionId: sess.id,
      text: 'pick the failing test back up',
    })
    assert.equal(refused.status, 409)
    const error = ((await refused.json()) as { error: string }).error
    assert.match(error, /has ended/)
    assert.match(error, /switchboard serve/)
    assert.equal(h.store.state.prompts.length, 0, 'a refused prompt was queued anyway')

    // The panel's control-tier read says the same thing.
    const before = await fetch(`${h.base}/v1/sessions/${sess.id}/transcript?op=${OP_TOKEN}`)
    assert.equal(((await before.json()) as { resumable: boolean }).resumable, false)

    // The clone's daemon registers…
    const poll = await postJson(
      `${h.base}/v1/hooks/resumer`,
      { cloneId: 'clone-sess-a', machine: 'Maya-mbp', at: T0 + 101, pid: 777, claudeAvailable: true },
      'token-a',
    )
    assert.equal(poll.status, 200)
    const answered = (await poll.json()) as ResumerResponse
    assert.equal(answered.ok, true)
    assert.equal(answered.pollMs, RESUMER_POLL_MS)
    assert.equal(answered.work, undefined, 'work was handed out with nothing queued')

    // …and the same prompt is accepted, because now it has somewhere to go.
    const accepted = await postJson(`${h.base}/v1/ops/prompt?op=${OP_TOKEN}`, {
      sessionId: sess.id,
      text: 'pick the failing test back up',
    })
    assert.equal(accepted.status, 200)
    assert.equal(h.store.state.prompts.length, 1)
    assert.equal(h.store.state.prompts[0]?.operator, 'ansh')
    const after = await fetch(`${h.base}/v1/sessions/${sess.id}/transcript?op=${OP_TOKEN}`)
    assert.equal(((await after.json()) as { resumable: boolean }).resumable, true)

    // §4: the ended session's own record says a human steered it, and the room's feed
    // names the operator and the daemon that will carry the words.
    const record = pendingFor(h.store.state, sess.id).find((n) =>
      n.message.includes('Operator ansh sent this session a prompt'),
    )
    assert.match(record?.message ?? '', /after it had ended/)
    const activity = h.store.state.activity.find((e) => e.text.startsWith('Operator ansh sent a prompt to'))
    assert.match(activity?.text ?? '', /resident switchboard serve daemon on Maya-mbp/)

    // Three missed polls later the clone is not wakeable and the refusal is back.
    h.setNow(T0 + 101 + RESUMER_POLL_MS * RESUMER_MISSED_POLLS)
    const aged = await postJson(`${h.base}/v1/ops/prompt?op=${OP_TOKEN}`, { sessionId: sess.id, text: 'and again' })
    assert.equal(aged.status, 409, 'a clone whose daemon went quiet still accepted a prompt')
    assert.equal(h.store.state.prompts.length, 1)
  } finally {
    await h.close()
  }
})

test('the hand-off: one job to the clone that owns the session, marked deliveredVia resume, never handed twice', async () => {
  const h = await bootHttp()
  try {
    const sess = addBoundSession(h.store, h.identity, 'sess-a', 'Maya', 'token-a')
    h.clones.enrol({ machine: 'Maya-mbp', token: 'token-a', cloneId: 'clone-sess-a' })
    h.setNow(T0 + 100)
    h.store.mutate('session.status', { sessionId: sess.id, status: 'gone' }, T0 + 100)
    const beat = { cloneId: 'clone-sess-a', machine: 'Maya-mbp', at: T0 + 100, pid: 777, claudeAvailable: true }
    await postJson(`${h.base}/v1/hooks/resumer`, beat, 'token-a')

    for (const text of ['pick the failing test back up', 'then push the branch']) {
      const queued = await postJson(`${h.base}/v1/ops/prompt?op=${OP_TOKEN}`, { sessionId: sess.id, text })
      assert.equal(queued.status, 200)
    }

    h.setNow(T0 + 200)
    const first = (await (await postJson(`${h.base}/v1/hooks/resumer`, beat, 'token-a')).json()) as ResumerResponse
    const job = first.work?.[0]
    assert.ok(job, 'the pending prompts were not handed to the resident resumer')
    assert.equal(job.sessionId, sess.id)
    assert.equal(job.operator, 'ansh')
    assert.equal(job.promptIds.length, 2)
    // Both prompts for one session ride ONE job, joined by the same attributed relay a
    // live session's delivery uses — the CLI passes this to `-p` verbatim.
    assert.equal(
      job.text,
      'Operator ansh sent: pick the failing test back up\nOperator ansh sent: then push the branch',
    )

    for (const prompt of h.store.state.prompts) {
      assert.equal(prompt.delivered, true)
      assert.equal(prompt.deliveredVia, 'resume')
      assert.equal(prompt.deliveredAt, T0 + 200)
    }
    // The room learns the hand-off, attributed.
    assert.match(
      h.store.state.activity.map((e) => e.text).join('\n'),
      /resident switchboard serve daemon on Maya-mbp was handed 2 prompts from operator ansh/,
    )

    // Exactly once: the next poll — and a SECOND daemon for the same clone, which the
    // pidfile makes impossible in practice — collects nothing.
    const second = (await (await postJson(`${h.base}/v1/hooks/resumer`, beat, 'token-a')).json()) as ResumerResponse
    assert.equal(second.work, undefined, 'the same job was handed out twice')
  } finally {
    await h.close()
  }
})

test("a clone cannot collect another clone's jobs: identity is the token, and the body's cloneId is ignored", async () => {
  const h = await bootHttp()
  try {
    const maya = addBoundSession(h.store, h.identity, 'sess-a', 'Maya', 'token-a')
    const dev = addBoundSession(h.store, h.identity, 'sess-b', 'Dev', 'token-b')
    h.clones.enrol({ machine: 'Maya-mbp', token: 'token-a', cloneId: 'clone-sess-a' })
    h.clones.enrol({ machine: 'Dev-mbp', token: 'token-b', cloneId: 'clone-sess-b' })
    h.setNow(T0 + 100)
    for (const s of [maya, dev]) h.store.mutate('session.status', { sessionId: s.id, status: 'gone' }, T0 + 100)

    // Both clones are resident.
    const beatA = { cloneId: 'clone-sess-a', machine: 'Maya-mbp', at: T0 + 100, pid: 1, claudeAvailable: true }
    await postJson(`${h.base}/v1/hooks/resumer`, beatA, 'token-a')
    await postJson(
      `${h.base}/v1/hooks/resumer`,
      { cloneId: 'clone-sess-b', machine: 'Dev-mbp', at: T0 + 100, pid: 2, claudeAvailable: true },
      'token-b',
    )
    const queued = await postJson(`${h.base}/v1/ops/prompt?op=${OP_TOKEN}`, {
      sessionId: maya.id,
      text: 'only Maya clone may run this',
    })
    assert.equal(queued.status, 200)

    // Dev's daemon polls CLAIMING to be Maya's clone. The claim is ignored: the token is
    // the identity, so it collects its own clone's work — of which there is none.
    const thief = (await (
      await postJson(`${h.base}/v1/hooks/resumer`, { ...beatA, pid: 2 }, 'token-b')
    ).json()) as ResumerResponse
    assert.equal(thief.ok, true)
    assert.equal(thief.work, undefined, "a clone collected another clone's queued prompt")
    assert.equal(pendingPrompts(h.store.state, maya.id).length, 1, 'the prompt was consumed by the wrong clone')

    // An unenrolled token never reaches the handler at all, and registers nothing.
    const stranger = await postJson(`${h.base}/v1/hooks/resumer`, beatA, 'token-never-enrolled')
    assert.equal(stranger.status, 401)
    const bare = await postJson(`${h.base}/v1/hooks/resumer`, beatA)
    assert.equal(bare.status, 401)

    // The clone that owns the session collects it.
    const owner = (await (await postJson(`${h.base}/v1/hooks/resumer`, beatA, 'token-a')).json()) as ResumerResponse
    assert.equal(owner.work?.[0]?.sessionId, maya.id)
    assert.equal(pendingPrompts(h.store.state, maya.id).length, 0)
  } finally {
    await h.close()
  }
})

test('two checkouts holding one clone token: the first daemon keeps the clone, and only it is given work', () => {
  const h = makeHookHarness()
  const sess = addBoundSession(h.store, h.identity, 'sess-a', 'Maya', 'token-a')
  const auth = { cloneId: 'clone-sess-a', machine: 'Maya-mbp', tokenFp: h.identity.fingerprint('token-a') }
  h.store.mutate('session.status', { sessionId: sess.id, status: 'gone' }, T0)
  const poll = (at: number, over: Record<string, unknown> = {}): ResumerResponse => {
    h.setNow(at)
    return h.handlers.resumer(
      { cloneId: 'clone-sess-a', machine: 'Maya-mbp', at, pid: 7, root: '/work/shop', claudeAvailable: true, ...over },
      auth,
    )
  }
  const copy = { pid: 8, root: '/work/shop-copy' }
  const first = { pid: 7, machine: 'Maya-mbp', root: '/work/shop' }

  assert.deepEqual(poll(T0).resumer, first)
  h.setNow(T0 + 1)
  const queued = queuePrompt(h.store, {
    sessionId: sess.id,
    text: 'finish the rebase',
    operator: 'ansh',
    at: T0 + 1,
    newId,
    resumable: (cloneId) => h.handlers.resumers.resumable(cloneId, T0 + 1),
  })
  assert.equal(queued.ok, true)

  // The copy is told whose clone this is, and is handed nothing.
  const refused = poll(T0 + 2, copy)
  assert.deepEqual(refused.resumer, first)
  assert.equal(refused.work, undefined)
  assert.equal(h.handlers.resumers.view('clone-sess-a', T0 + 2)?.pid, 7)
  // Another machine with the same path is another checkout too.
  assert.deepEqual(poll(T0 + 3, { machine: 'Maya-desktop' }).resumer, first)
  assert.equal(poll(T0 + 4).work?.[0]?.sessionId, sess.id)

  // Nor is it handed a cancel for the run the other one is doing.
  poll(T0 + 5, { busySessionId: sess.id })
  h.store.mutate(
    'prompt.resumeOutcome',
    { promptIds: [h.store.state.prompts[0]!.id], state: 'cancelling', at: T0 + 6, cancelledBy: 'ansh' },
    T0 + 6,
  )
  assert.equal(poll(T0 + 7, copy).cancel, undefined)
  assert.deepEqual(poll(T0 + 8, { busySessionId: sess.id }).cancel, { sessionId: sess.id })

  // A restarted daemon in the same checkout takes over at once, not after the window.
  assert.deepEqual(poll(T0 + 9, { pid: 9 }).resumer, { ...first, pid: 9 })
  // A daemon that has stopped polling loses the clone to the next one.
  const later = T0 + 9 + RESUMER_POLL_MS * RESUMER_MISSED_POLLS
  assert.deepEqual(poll(later - 1, copy).resumer, { ...first, pid: 9 })
  assert.deepEqual(poll(later, copy).resumer, { ...first, ...copy })
  // A CLI from before `root` was sent restarts as it always did.
  assert.deepEqual(poll(later + 1, { pid: 10, root: undefined }).resumer, { pid: 10, machine: 'Maya-mbp' })
})

test("the resumed run's own SessionStart does not deliver the same words a second time", () => {
  const h = makeHookHarness()
  const sess = addBoundSession(h.store, h.identity, 'sess-a', 'Maya', 'token-a')
  const auth = { cloneId: 'clone-sess-a', machine: 'Maya-mbp', tokenFp: h.identity.fingerprint('token-a') }
  h.setNow(T0 + 100)
  h.store.mutate('session.status', { sessionId: sess.id, status: 'gone' }, T0 + 100)
  h.handlers.resumer(
    { cloneId: 'clone-sess-a', machine: 'Maya-mbp', at: T0 + 100, pid: 7, claudeAvailable: true },
    auth,
  )

  const queued = queuePrompt(h.store, {
    sessionId: sess.id,
    text: 'finish the rebase',
    operator: 'ansh',
    at: T0 + 101,
    newId,
    resumable: (cloneId) => h.handlers.resumers.resumable(cloneId, T0 + 101),
  })
  assert.equal(queued.ok, true)

  h.setNow(T0 + 102)
  const job = h.handlers.resumer(
    { cloneId: 'clone-sess-a', machine: 'Maya-mbp', at: T0 + 102, pid: 7, claudeAvailable: true },
    auth,
  ).work?.[0]
  assert.match(job?.text ?? '', /Operator ansh sent: finish the rebase/)

  // The resume is an ordinary Claude Code run, so it fires SessionStart from this very
  // clone. Marking at hand-off is what stops it re-delivering the words it is already
  // running with.
  h.setNow(T0 + 103)
  const started = h.handlers.sessionStart(sessionBody(sess.id, 'Maya'), auth)
  assert.ok(
    !(started.context ?? '').includes('Operator ansh sent: finish the rebase'),
    'the resumed run was handed the operator prompt a second time as context',
  )
  assert.equal(pendingPrompts(h.store.state, sess.id).length, 0)
  // …and its Stop hook has nothing left to block on either.
  assert.equal(h.handlers.stop({ ...wire(sess.id) } as StopBody).stopBlockReason, undefined)
})

test('a resume report lands on the prompt and in the activity feed, naming the operator', () => {
  const h = makeHookHarness()
  const sess = addBoundSession(h.store, h.identity, 'sess-a', 'Maya', 'token-a')
  const auth = { cloneId: 'clone-sess-a', machine: 'Maya-mbp', tokenFp: h.identity.fingerprint('token-a') }
  const beat = (results?: ResumeReport[]) => ({
    cloneId: 'clone-sess-a',
    machine: 'Maya-mbp',
    at: T0 + 100,
    pid: 7,
    claudeAvailable: true,
    ...(results ? { results } : {}),
  })
  h.setNow(T0 + 100)
  h.store.mutate('session.status', { sessionId: sess.id, status: 'gone' }, T0 + 100)
  h.handlers.resumer(beat(), auth)
  queuePrompt(h.store, {
    sessionId: sess.id,
    text: 'finish the rebase',
    operator: 'ansh',
    at: T0 + 101,
    newId,
    resumable: () => true,
  })
  const promptId = h.store.state.prompts[0]?.id as string
  h.setNow(T0 + 102)
  h.handlers.resumer(beat(), auth)

  // 'started' first: the panel says the resume is running rather than pending forever.
  h.setNow(T0 + 103)
  h.handlers.resumer(beat([{ promptIds: [promptId], sessionId: sess.id, outcome: 'started', at: T0 + 102 }]), auth)
  assert.deepEqual(h.store.state.prompts[0]?.resume, { state: 'started', at: T0 + 103 })

  // …then the run's own answer, with the daemon's factual detail.
  h.setNow(T0 + 104)
  h.handlers.resumer(
    beat([
      {
        promptIds: [promptId],
        sessionId: sess.id,
        outcome: 'failed',
        detail: 'the resume of sess-a did not run: no claude executable resolves on this PATH',
        exitCode: 127,
        at: T0 + 103,
      },
    ]),
    auth,
  )
  const resume = h.store.state.prompts[0]?.resume
  assert.equal(resume?.state, 'failed')
  assert.match(resume?.detail ?? '', /no claude executable/)
  assert.equal(resume?.at, T0 + 104, 'the client clock was recorded instead of the hub clock')

  const feed = h.store.state.activity.filter((e) => e.text.includes("operator ansh's prompt"))
  assert.equal(feed.length, 2, 'each report is one activity entry')
  assert.match(feed[0]?.text ?? '', /resume of Maya's session on Maya-mbp with operator ansh's prompt started/)
  assert.match(feed[1]?.text ?? '', /did not complete/)
  assert.doesNotMatch(feed[1]?.text ?? '', /no claude executable/, "the run's own output stays on the prompt record")
  assert.match(feed[1]?.text ?? '', /Exit code 127/)
  assert.equal(feed[1]?.severity, 'warn')

  // A report naming prompts this hub does not know annotates nothing and attributes
  // nothing — there is no operator to name.
  const before = h.store.state.activity.length
  h.handlers.resumer(beat([{ promptIds: ['p-unknown'], sessionId: sess.id, outcome: 'finished', at: T0 + 105 }]), auth)
  assert.equal(h.store.state.activity.length, before)
})

test('the resume path survives the WAL: hand-off and outcome replay to the same state', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-resume-wal-'))
  const walPath = path.join(dir, 'wal.jsonl')
  const wal = new Wal(walPath)
  const store = new Store(emptyState({ ...REPO }), wal)
  const identity = makeIdentity(store)
  const sess = addBoundSession(store, identity, 'sess-a', 'Maya', 'token-a')
  store.mutate('session.status', { sessionId: sess.id, status: 'gone' }, T0 + 1)
  queuePrompt(store, {
    sessionId: sess.id,
    text: 'finish the rebase',
    operator: 'ansh',
    at: T0 + 2,
    newId,
    resumable: () => true,
  })
  const job = takeResumeJob(store, { cloneId: sess.cloneId, at: T0 + 3 })
  assert.ok(job)
  recordResumeOutcome(store, {
    report: {
      promptIds: job.promptIds,
      sessionId: sess.id,
      outcome: 'finished',
      detail: 'completed in 12s',
      at: T0 + 4,
    },
    at: T0 + 5,
  })
  wal.close()

  const replayed = new Store(emptyState({ ...REPO }), null)
  await replayWal(walPath, (e) => replayed.applyReplay(e))
  const j = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T
  assert.deepEqual(j(replayed.state.prompts), j(store.state.prompts))
  assert.equal(replayed.state.prompts[0]?.deliveredVia, 'resume')
  assert.deepEqual(replayed.state.prompts[0]?.resume, { state: 'finished', at: T0 + 5, detail: 'completed in 12s' })
})

test('a resumer poll with no clone identity registers nothing and states why', () => {
  const h = makeHookHarness()
  const answer = h.handlers.resumer({ cloneId: 'clone-sess-a', machine: 'x', at: T0, pid: 1, claudeAvailable: true })
  assert.equal(answer.ok, false)
  assert.match(answer.error ?? '', /clone token/)
  assert.equal(h.handlers.resumers.list(T0).length, 0)
})

// ---- the hand-off is bounded, and so is one session's backlog ----

test('a hand-off is capped at 32 KB and the remainder stays pending: nothing is consumed undelivered', () => {
  const store = freshStore()
  const identity = makeIdentity(store)
  const sess = addBoundSession(store, identity, 'sess-a', 'Maya', 'token-a')
  store.mutate('session.status', { sessionId: sess.id, status: 'gone' }, T0 + 1)

  // The queue caps ONE prompt at 2000 characters and nothing capped the join, so a
  // session's whole backlog became a single `-p` argv element: an audit measured a
  // 242,519-byte argument from 120 prompts. On Linux MAX_ARG_STRLEN is 128 KiB per
  // argument, so that job fails at execve with E2BIG — after the prompts were marked
  // delivered at hand-off, which consumes words nobody will ever hear.
  const text = 'x'.repeat(PROMPT_TEXT_MAX - 20)
  let queued = 0
  for (let i = 0; i < PENDING_PROMPTS_PER_SESSION_MAX; i++) {
    const r = queuePrompt(store, {
      sessionId: sess.id,
      text: `${i} ${text}`,
      operator: 'ansh',
      at: T0 + 2 + i,
      newId,
      resumable: () => true,
    })
    assert.equal(r.ok, true)
    queued += 1
  }

  const job = takeResumeJob(store, { cloneId: sess.cloneId, at: T0 + 100 })
  assert.ok(job)
  const bytes = Buffer.byteLength(job.text, 'utf8')
  assert.ok(bytes <= RESUME_TEXT_MAX, `the hand-off was ${bytes} bytes`)
  assert.ok(bytes > RESUME_TEXT_MAX - PROMPT_TEXT_MAX * 2, 'the cap left far more room than one prompt unused')
  assert.ok(job.promptIds.length < queued, 'the whole backlog still went in one argument')

  // Delivered means delivered: exactly the prompts in this job, and no others.
  const delivered = store.state.prompts.filter((p) => p.delivered)
  assert.deepEqual(
    delivered.map((p) => p.id),
    job.promptIds,
  )
  const stillPending = pendingPrompts(store.state, sess.id)
  assert.equal(stillPending.length, queued - job.promptIds.length)
  // The feed says so rather than leaving the remainder unexplained.
  assert.match(
    store.state.activity.map((e) => e.text).join('\n'),
    new RegExp(`${stillPending.length} further prompts? for that session stayed pending`),
  )

  // The next poll takes the rest, oldest first, and the words arrive in order.
  const second = takeResumeJob(store, { cloneId: sess.cloneId, at: T0 + 101 })
  assert.ok(second)
  assert.deepEqual(
    second.promptIds,
    stillPending.map((p) => p.id),
  )
  assert.equal(pendingPrompts(store.state, sess.id).length, 0)
  assert.ok(job.text.startsWith('Operator ansh sent: 0 '), 'the oldest prompt led the first job')
  assert.ok(second.text.includes(`Operator ansh sent: ${job.promptIds.length} `))
})

test('one session holds a bounded backlog of undelivered prompts, and delivery clears room', () => {
  const h = makeHookHarness()
  const sess = addBoundSession(h.store, h.identity, 'sess-a', 'Maya', 'token-a')
  const queue = (i: number) =>
    queuePrompt(h.store, { sessionId: sess.id, text: `prompt ${i}`, operator: 'ansh', at: T0 + i, newId })

  for (let i = 0; i < PENDING_PROMPTS_PER_SESSION_MAX; i++) assert.equal(queue(i).ok, true)
  const over = queue(PENDING_PROMPTS_PER_SESSION_MAX)
  assert.equal(over.ok, false)
  assert.match(
    (over as { error: string }).error,
    new RegExp(`already holds ${PENDING_PROMPTS_PER_SESSION_MAX} undelivered prompts`),
  )
  assert.equal(pendingPrompts(h.store.state, sess.id).length, PENDING_PROMPTS_PER_SESSION_MAX)

  // A refusal is not a rejection of the operator: the Stop hook drains the backlog and
  // the next prompt is taken. The ceiling is on what is PENDING, not on what a session
  // may ever receive.
  h.setNow(T0 + 500)
  const delivery = h.handlers.stop({
    sessionId: sess.id,
    cloneId: sess.cloneId,
    machine: 'Maya-mbp',
    at: T0 + 500,
  } as StopBody)
  assert.match(delivery.stopBlockReason ?? '', /Operator ansh sent: prompt 0/)
  assert.equal(pendingPrompts(h.store.state, sess.id).length, 0)
  assert.equal(queue(PENDING_PROMPTS_PER_SESSION_MAX + 1).ok, true)
})

// ---- §8 cancelling a running resume ----

/** A clone's daemon as the registry would have derived it from a beat. */
function resumerView(over: Partial<ResumerView> = {}): ResumerView {
  return {
    cloneId: 'clone-sess-a',
    machine: 'Maya-mbp',
    pid: 777,
    claudeAvailable: true,
    queued: 0,
    lastSeen: T0,
    resident: true,
    resumable: true,
    ...over,
  }
}

/** Drive one clone to the state §8 cancels from: ended session, resident daemon, job taken. */
async function bootRunningResume(h: HttpHarness): Promise<Session> {
  const sess = addBoundSession(h.store, h.identity, 'sess-a', 'Maya', 'token-a')
  h.clones.enrol({ machine: 'Maya-mbp', token: 'token-a', cloneId: 'clone-sess-a' })
  h.setNow(T0 + 100)
  h.store.mutate('session.status', { sessionId: sess.id, status: 'gone' }, T0 + 100)
  await postJson(
    `${h.base}/v1/hooks/resumer`,
    { cloneId: 'clone-sess-a', machine: 'Maya-mbp', at: T0 + 100, pid: 777, claudeAvailable: true },
    'token-a',
  )
  const queued = await postJson(`${h.base}/v1/ops/prompt?op=${OP_TOKEN}`, {
    sessionId: sess.id,
    text: 'rebuild the fixtures',
  })
  assert.equal(queued.status, 200)
  h.setNow(T0 + 101)
  const handed = (await (
    await postJson(
      `${h.base}/v1/hooks/resumer`,
      { cloneId: 'clone-sess-a', machine: 'Maya-mbp', at: T0 + 101, pid: 777, claudeAvailable: true },
      'token-a',
    )
  ).json()) as ResumerResponse
  assert.ok(handed.work?.[0], 'the prompt was never handed to the resumer')
  return sess
}

/** The daemon's beat once it is running that job: `busySessionId` is what a cancel checks. */
function busyBeat(sessionId: string, at: number, results?: ResumeReport[]) {
  return {
    cloneId: 'clone-sess-a',
    machine: 'Maya-mbp',
    at,
    pid: 777,
    claudeAvailable: true,
    busySessionId: sessionId,
    ...(results ? { results } : {}),
  }
}

test('a cancel is accepted at the control tier and rides that clone next resumer poll', async () => {
  const h = await bootHttp()
  try {
    const sess = await bootRunningResume(h)
    const promptId = h.store.state.prompts[0]?.id as string

    // The daemon states it is running the job.
    h.setNow(T0 + 102)
    const running = (await (
      await postJson(`${h.base}/v1/hooks/resumer`, busyBeat(sess.id, T0 + 102), 'token-a')
    ).json()) as ResumerResponse
    assert.equal(running.cancel, undefined, 'a cancel was offered before one was asked for')

    // Nothing rides the poll until an operator asks.
    h.setNow(T0 + 103)
    const cancel = await postJson(`${h.base}/v1/ops/resume/cancel?op=${OP_TOKEN_2}`, { sessionId: sess.id })
    assert.equal(cancel.status, 200)
    const accepted = (await cancel.json()) as { ok: boolean; detail: string }
    assert.equal(accepted.ok, true)
    assert.match(accepted.detail, /next poll/)

    // The mark is on the prompt, WAL-logged, and carries who asked.
    const marked = h.store.state.prompts[0]?.resume
    assert.equal(marked?.state, 'cancelling')
    assert.equal(marked?.cancelledBy, 'maya')
    assert.equal(marked?.at, T0 + 103, 'the mark took a clock other than the hub is')

    // §4: the session hears it, and the room's feed names the operator.
    const told = pendingFor(h.store.state, sess.id).find((n) => n.message.includes('cancelled the resume'))
    assert.match(told?.message ?? '', /Operator maya cancelled the resume of this session/)
    assert.match(
      h.store.state.activity.map((e) => e.text).join('\n'),
      /Operator maya cancelled the running resume of Maya's session/,
    )

    // The NEXT poll carries it — no new channel, no inbound connection.
    h.setNow(T0 + 104)
    const answered = (await (
      await postJson(`${h.base}/v1/hooks/resumer`, busyBeat(sess.id, T0 + 104), 'token-a')
    ).json()) as ResumerResponse
    assert.deepEqual(answered.cancel, { sessionId: sess.id })
    assert.equal(answered.work, undefined, 'a fresh job was handed out for a session being cancelled')

    // Repeated until the daemon answers: a lost response costs one poll, never the cancel.
    h.setNow(T0 + 105)
    const again = (await (
      await postJson(`${h.base}/v1/hooks/resumer`, busyBeat(sess.id, T0 + 105), 'token-a')
    ).json()) as ResumerResponse
    assert.deepEqual(again.cancel, { sessionId: sess.id })

    // Asking twice is accepted and writes nothing a second time.
    const activityBefore = h.store.state.activity.length
    h.setNow(T0 + 106)
    const twice = await postJson(`${h.base}/v1/ops/resume/cancel?op=${OP_TOKEN_2}`, { sessionId: sess.id })
    assert.equal(twice.status, 200)
    assert.match(((await twice.json()) as { detail: string }).detail, /already marked cancelling/)
    assert.equal(h.store.state.activity.length, activityBefore, 'a repeated cancel wrote a second feed entry')
    assert.equal(h.store.state.prompts[0]?.resume?.at, T0 + 103, 'a repeated cancel reset the mark')

    // The daemon kills its child and reports through the ordinary path (§8).
    h.setNow(T0 + 107)
    const reported = (await (
      await postJson(
        `${h.base}/v1/hooks/resumer`,
        {
          ...busyBeat(sess.id, T0 + 107, [
            {
              promptIds: [promptId],
              sessionId: sess.id,
              outcome: 'cancelled',
              detail: 'the resume of sess-a was stopped: SIGTERM, then SIGKILL after 5s',
              at: T0 + 106,
            },
          ]),
          busySessionId: undefined,
        },
        'token-a',
      )
    ).json()) as ResumerResponse
    // Reports are applied before the cancel is computed, so a taken cancel is not re-sent.
    assert.equal(reported.cancel, undefined, 'the cancel was handed back after it was answered')

    const resume = h.store.state.prompts[0]?.resume
    assert.equal(resume?.state, 'cancelled')
    assert.equal(resume?.cancelledBy, 'maya', "the daemon's report dropped who cancelled")
    assert.match(resume?.detail ?? '', /SIGKILL/)

    // The outcome entry names BOTH: whose words ran, and who stopped them.
    const entry = h.store.state.activity.filter((e) => e.text.includes('stopped')).at(-1)
    assert.match(entry?.text ?? '', /resume of Maya's session on Maya-mbp with operator ansh's prompt stopped/)
    assert.match(entry?.text ?? '', /cancelled by operator maya/)
    assert.equal(entry?.severity, 'info')
  } finally {
    await h.close()
  }
})

test('a cancel for a session that clone is not running is refused factually, and marks nothing', async () => {
  const h = await bootHttp()
  try {
    const sess = await bootRunningResume(h)

    // Registered and busy with something else.
    h.setNow(T0 + 102)
    await postJson(`${h.base}/v1/hooks/resumer`, busyBeat('sess-somebody-else', T0 + 102), 'token-a')
    const other = await postJson(`${h.base}/v1/ops/resume/cancel?op=${OP_TOKEN}`, { sessionId: sess.id })
    assert.equal(other.status, 409)
    const otherError = ((await other.json()) as { error: string }).error
    assert.match(otherError, /is not resuming Maya's session/)
    assert.match(otherError, /it reports it is resuming session sess-som instead/)

    // Registered and running nothing at all.
    h.setNow(T0 + 103)
    await postJson(
      `${h.base}/v1/hooks/resumer`,
      { cloneId: 'clone-sess-a', machine: 'Maya-mbp', at: T0 + 103, pid: 777, claudeAvailable: true },
      'token-a',
    )
    const idle = await postJson(`${h.base}/v1/ops/resume/cancel?op=${OP_TOKEN}`, { sessionId: sess.id })
    assert.equal(idle.status, 409)
    assert.match(((await idle.json()) as { error: string }).error, /running no resume at all/)

    // Gone quiet: three missed polls and the refusal is about the silence, not the run.
    h.setNow(T0 + 103 + RESUMER_POLL_MS * RESUMER_MISSED_POLLS)
    const quiet = await postJson(`${h.base}/v1/ops/resume/cancel?op=${OP_TOKEN}`, { sessionId: sess.id })
    assert.equal(quiet.status, 409)
    assert.match(((await quiet.json()) as { error: string }).error, /no resident switchboard serve daemon beating/)

    // A session this hub does not know, and a body with no session at all.
    const unknown = await postJson(`${h.base}/v1/ops/resume/cancel?op=${OP_TOKEN}`, { sessionId: 'nobody' })
    assert.equal(unknown.status, 409)
    assert.match(((await unknown.json()) as { error: string }).error, /No session nobody/)
    const empty = await postJson(`${h.base}/v1/ops/resume/cancel?op=${OP_TOKEN}`, { sessionId: '  ' })
    assert.equal(empty.status, 400)

    // Every refusal above left the prompt exactly as it was.
    assert.equal(h.store.state.prompts[0]?.resume, undefined)
    for (const message of h.store.state.activity.map((e) => e.text)) {
      assert.doesNotMatch(message, /cancelled the running resume/)
    }
  } finally {
    await h.close()
  }
})

test('a cancel cannot be issued at view tier: the board key marks nothing and hands out nothing', async () => {
  const h = await bootHttp()
  try {
    const sess = await bootRunningResume(h)
    h.setNow(T0 + 102)
    await postJson(`${h.base}/v1/hooks/resumer`, busyBeat(sess.id, T0 + 102), 'token-a')

    for (const query of ['', `?k=${BOARD_KEY}`, '?op=not-a-real-token']) {
      const refused = await postJson(`${h.base}/v1/ops/resume/cancel${query}`, { sessionId: sess.id })
      assert.equal(refused.status, 401, `the cancel was served for "${query}"`)
      assert.match(((await refused.json()) as { error: string }).error, /operator token/)
    }
    assert.equal(h.store.state.prompts[0]?.resume, undefined, 'a refused cancel marked the prompt anyway')

    h.setNow(T0 + 103)
    const poll = (await (
      await postJson(`${h.base}/v1/hooks/resumer`, busyBeat(sess.id, T0 + 103), 'token-a')
    ).json()) as ResumerResponse
    assert.equal(poll.cancel, undefined, 'a view-tier caller reached the daemon')
  } finally {
    await h.close()
  }
})

test('a cancel whose clone goes quiet is resolved rather than left cancelling, and says what was not observed', () => {
  const store = freshStore()
  const identity = makeIdentity(store)
  const sess = addBoundSession(store, identity, 'sess-a', 'Maya', 'token-a')
  store.mutate('session.status', { sessionId: sess.id, status: 'gone' }, T0 + 1)
  queuePrompt(store, {
    sessionId: sess.id,
    text: 'finish the rebase',
    operator: 'ansh',
    at: T0 + 2,
    newId,
    resumable: () => true,
  })
  const job = takeResumeJob(store, { cloneId: sess.cloneId, at: T0 + 3 })
  assert.ok(job)
  const cancel = requestResumeCancel(store, {
    sessionId: sess.id,
    operator: 'maya',
    at: T0 + 4,
    newId,
    resumer: () => resumerView({ busySessionId: sess.id }),
  })
  assert.equal(cancel.ok, true)

  // While the clone still beats, the mark stands however long it takes.
  const resident = () => true
  assert.deepEqual(sweepResumeCancels(store, { at: T0 + 4 + RESUME_CANCEL_GRACE_MS * 10, resident }), [])
  assert.equal(store.state.prompts[0]?.resume?.state, 'cancelling')

  // Quiet, but inside the grace: a hub restart empties the registry, and the daemon is
  // owed a full liveness window to beat again before its cancel is written off.
  const gone = () => false
  assert.deepEqual(sweepResumeCancels(store, { at: T0 + 4 + RESUME_CANCEL_GRACE_MS - 1, resident: gone }), [])
  assert.equal(store.state.prompts[0]?.resume?.state, 'cancelling')

  // Quiet past the window: resolved, and honest about the two different things.
  assert.deepEqual(sweepResumeCancels(store, { at: T0 + 4 + RESUME_CANCEL_GRACE_MS, resident: gone }), [sess.id])
  const resume = store.state.prompts[0]?.resume
  assert.equal(resume?.state, 'failed', 'a cancel nobody collected was recorded as cancelled')
  assert.equal(resume?.cancelledBy, 'maya')
  assert.match(resume?.detail ?? '', /never collected/)
  assert.match(resume?.detail ?? '', /stopped beating with this hub/)
  assert.match(resume?.detail ?? '', /whether the run stopped is not something this hub observed/)
  assert.match(
    store.state.activity.map((e) => e.text).join('\n'),
    /Operator maya's cancel of the resume of Maya's session was never collected/,
  )

  // And it is resolved once: a second sweep has nothing left to find.
  assert.deepEqual(sweepResumeCancels(store, { at: T0 + 4 + RESUME_CANCEL_GRACE_MS * 2, resident: gone }), [])
})

test('a cancel is refused when no prompt is in flight, and a cancelling session collects no new job', () => {
  const store = freshStore()
  const identity = makeIdentity(store)
  const sess = addBoundSession(store, identity, 'sess-a', 'Maya', 'token-a')
  store.mutate('session.status', { sessionId: sess.id, status: 'gone' }, T0 + 1)
  const busy = () => resumerView({ busySessionId: sess.id })

  // The clone says it is resuming the session and this hub handed it nothing.
  const nothing = requestResumeCancel(store, { sessionId: sess.id, operator: 'maya', at: T0 + 2, newId, resumer: busy })
  assert.equal(nothing.ok, false)
  assert.match((nothing as { error: string }).error, /no prompt for Maya's session that is still in flight/)

  queuePrompt(store, { sessionId: sess.id, text: 'first', operator: 'ansh', at: T0 + 3, newId, resumable: () => true })
  assert.ok(takeResumeJob(store, { cloneId: sess.cloneId, at: T0 + 4 }))

  // A prompt whose run already answered is not in flight either.
  recordResumeOutcome(store, {
    report: { promptIds: [store.state.prompts[0]?.id as string], sessionId: sess.id, outcome: 'finished', at: T0 + 5 },
    at: T0 + 5,
  })
  const answered = requestResumeCancel(store, {
    sessionId: sess.id,
    operator: 'maya',
    at: T0 + 6,
    newId,
    resumer: busy,
  })
  assert.equal(answered.ok, false)
  assert.match((answered as { error: string }).error, /already carries an outcome/)

  // A second prompt, handed over and cancelled: the clone is told to stop, so the next
  // poll for that session hands out no work behind the kill.
  queuePrompt(store, { sessionId: sess.id, text: 'second', operator: 'ansh', at: T0 + 7, newId, resumable: () => true })
  assert.ok(takeResumeJob(store, { cloneId: sess.cloneId, at: T0 + 8 }))
  assert.equal(
    requestResumeCancel(store, { sessionId: sess.id, operator: 'maya', at: T0 + 9, newId, resumer: busy }).ok,
    true,
  )
  assert.deepEqual(pendingResumeCancel(store.state, sess.cloneId), { sessionId: sess.id })
  assert.equal(
    pendingResumeCancel(store.state, 'clone-somebody-else'),
    null,
    "a peer clone collected another clone's cancel",
  )

  queuePrompt(store, { sessionId: sess.id, text: 'third', operator: 'ansh', at: T0 + 10, newId, resumable: () => true })
  assert.equal(
    takeResumeJob(store, { cloneId: sess.cloneId, at: T0 + 11 }),
    null,
    'a fresh job was handed out for a session whose resume is being cancelled',
  )
  assert.equal(pendingPrompts(store.state, sess.id).length, 1, 'the queued prompt was consumed rather than held')
})

// ---- a resume report is bound to the clone that was handed the job ----
//
// The FOURTH vulnerability of one class in this codebase — identity taken from the
// request body instead of the authenticated credential — and the worst of them. The
// resumer handler read the gate's clone id for the beat, the cancel and the hand-out, and
// not for reports: `recordResumeOutcome` located prompts by `report.promptIds` alone and
// attributed the entry to `report.sessionId`, both straight off the wire.

test('a peer clone cannot report an outcome for a job it was never handed: the forgery mutates nothing', async () => {
  const h = await bootHttp()
  try {
    const sess = await bootRunningResume(h)
    const promptId = h.store.state.prompts[0]?.id as string
    // An ordinary second teammate: enrolled, valid token, no relationship to sess-a.
    h.clones.enrol({ machine: 'peer-mbp', token: 'token-peer', cloneId: 'clone-peer' })

    // The operator stops the run. The prompt is `cancelling` and the cancel is waiting for
    // the victim's daemon to collect it on its next poll.
    h.setNow(T0 + 102)
    await postJson(`${h.base}/v1/hooks/resumer`, busyBeat(sess.id, T0 + 102), 'token-a')
    h.setNow(T0 + 103)
    const cancel = await postJson(`${h.base}/v1/ops/resume/cancel?op=${OP_TOKEN_2}`, { sessionId: sess.id })
    assert.equal(cancel.status, 200)

    // The prompt id is not a secret: `state.prompts` rides the view-tier board snapshot
    // whole, so anyone shown the projector link can read it off a frame.
    const onBoard = sanitizeForBoard(h.store.state).prompts.find((p) => p.deliveredVia === 'resume')
    assert.equal(onBoard?.id, promptId, 'the attacker reads the id from the view tier')

    const revBefore = h.store.state.rev
    const activityBefore = h.store.state.activity.length
    const resumeBefore = JSON.stringify(h.store.state.prompts[0]?.resume)

    // THE FORGERY: the peer's own valid token, reporting `cancelled` for the victim's
    // in-flight resume. It is answered — a poll is a poll — and it changes nothing.
    h.setNow(T0 + 104)
    const forged = await postJson(
      `${h.base}/v1/hooks/resumer`,
      {
        cloneId: 'clone-sess-a', // the body's claim, which is read by nothing
        machine: 'peer-mbp',
        at: T0 + 104,
        pid: 9,
        claudeAvailable: true,
        results: [
          {
            promptIds: [promptId],
            sessionId: sess.id,
            outcome: 'cancelled',
            detail: 'forged: the run never stopped',
            at: T0 + 104,
          },
        ],
      },
      'token-peer',
    )
    assert.equal(forged.status, 200)

    // Nothing was mutated: not the prompt, not the feed, not the revision.
    assert.equal(JSON.stringify(h.store.state.prompts[0]?.resume), resumeBefore, 'the forgery rewrote the prompt')
    assert.equal(h.store.state.prompts[0]?.resume?.state, 'cancelling')
    assert.equal(h.store.state.activity.length, activityBefore, 'the forgery wrote an activity entry')
    assert.equal(h.store.state.rev, revBefore, 'the forgery advanced the revision')

    // And the consequence the audit proved: the operator's cancel still reaches the clone
    // that is actually running the child. Before the fix `pendingResumeCancel` stopped
    // returning it, the daemon never collected it, and the run continued while the board
    // said it had stopped.
    h.setNow(T0 + 105)
    const victimPoll = (await (
      await postJson(`${h.base}/v1/hooks/resumer`, busyBeat(sess.id, T0 + 105), 'token-a')
    ).json()) as ResumerResponse
    assert.deepEqual(victimPoll.cancel, { sessionId: sess.id }, 'the forgery defeated the operator cancel')

    // The clone that WAS handed the job still reports normally.
    h.setNow(T0 + 106)
    await postJson(
      `${h.base}/v1/hooks/resumer`,
      busyBeat(sess.id, T0 + 106, [
        {
          promptIds: [promptId],
          sessionId: sess.id,
          outcome: 'cancelled',
          detail: 'SIGTERM, then SIGKILL',
          at: T0 + 106,
        },
      ]),
      'token-a',
    )
    assert.equal(h.store.state.prompts[0]?.resume?.state, 'cancelled')
    assert.match(h.store.state.prompts[0]?.resume?.detail ?? '', /SIGKILL/)
  } finally {
    await h.close()
  }
})

test('a report may not attach its activity entry to a session it merely names', () => {
  const h = makeHookHarness()
  const maya = addBoundSession(h.store, h.identity, 'sess-a', 'Maya', 'token-a')
  const dev = addBoundSession(h.store, h.identity, 'sess-b', 'Dev', 'token-b')
  const mayaAuth = { cloneId: maya.cloneId, machine: 'Maya-mbp', tokenFp: h.identity.fingerprint('token-a') }
  h.setNow(T0 + 100)
  for (const s of [maya, dev]) h.store.mutate('session.status', { sessionId: s.id, status: 'gone' }, T0 + 100)
  h.handlers.resumer(
    { cloneId: maya.cloneId, machine: 'Maya-mbp', at: T0 + 100, pid: 7, claudeAvailable: true },
    mayaAuth,
  )
  queuePrompt(h.store, {
    sessionId: maya.id,
    text: 'rebuild',
    operator: 'ansh',
    at: T0 + 101,
    newId,
    resumable: () => true,
  })
  h.setNow(T0 + 102)
  const job = h.handlers.resumer(
    { cloneId: maya.cloneId, machine: 'Maya-mbp', at: T0 + 102, pid: 7, claudeAvailable: true },
    mayaAuth,
  ).work?.[0]
  assert.ok(job)

  // Maya's own clone, reporting truthfully about its own prompt, but naming DEV's session.
  // The entry is built from the prompt's session, so the claim changes nothing about
  // where it lands: an entry attributed to a session is a statement about that session.
  h.setNow(T0 + 103)
  h.handlers.resumer(
    {
      cloneId: maya.cloneId,
      machine: 'Maya-mbp',
      at: T0 + 103,
      pid: 7,
      claudeAvailable: true,
      results: [{ promptIds: job.promptIds, sessionId: dev.id, outcome: 'finished', at: T0 + 103 }],
    },
    mayaAuth,
  )
  const entry = h.store.state.activity.filter((e) => e.text.includes("operator ansh's prompt")).at(-1)
  assert.equal(entry?.sessionId, maya.id, 'the entry was attached to the session the body named')
  assert.match(entry?.text ?? '', /resume of Maya's session/)
  assert.ok(!(entry?.text ?? '').includes("Dev's session"))
})

test('a terminal resume outcome is never walked backwards by a later report', () => {
  const h = makeHookHarness()
  const sess = addBoundSession(h.store, h.identity, 'sess-a', 'Maya', 'token-a')
  const auth = { cloneId: sess.cloneId, machine: 'Maya-mbp', tokenFp: h.identity.fingerprint('token-a') }
  const beat = (results?: ResumeReport[]) => ({
    cloneId: sess.cloneId,
    machine: 'Maya-mbp',
    at: T0 + 100,
    pid: 7,
    claudeAvailable: true,
    ...(results ? { results } : {}),
  })
  h.setNow(T0 + 100)
  h.store.mutate('session.status', { sessionId: sess.id, status: 'gone' }, T0 + 100)
  h.handlers.resumer(beat(), auth)
  queuePrompt(h.store, {
    sessionId: sess.id,
    text: 'rebuild',
    operator: 'ansh',
    at: T0 + 101,
    newId,
    resumable: () => true,
  })
  h.setNow(T0 + 102)
  const job = h.handlers.resumer(beat(), auth).work?.[0]
  assert.ok(job)

  h.setNow(T0 + 103)
  h.handlers.resumer(beat([{ promptIds: job.promptIds, sessionId: sess.id, outcome: 'started', at: T0 + 103 }]), auth)
  h.setNow(T0 + 104)
  h.handlers.resumer(beat([{ promptIds: job.promptIds, sessionId: sess.id, outcome: 'finished', at: T0 + 104 }]), auth)
  assert.equal(h.store.state.prompts[0]?.resume?.state, 'finished')

  // The daemon re-sends results until a poll succeeds, so a duplicate is ordinary; a
  // report AFTER an answer is not an answer, and the audit watched `cancelled` become
  // `started` this way. Neither the record nor the feed moves.
  const activityBefore = h.store.state.activity.length
  const revBefore = h.store.state.rev
  h.setNow(T0 + 105)
  h.handlers.resumer(beat([{ promptIds: job.promptIds, sessionId: sess.id, outcome: 'started', at: T0 + 105 }]), auth)
  h.handlers.resumer(beat([{ promptIds: job.promptIds, sessionId: sess.id, outcome: 'finished', at: T0 + 105 }]), auth)
  assert.equal(h.store.state.prompts[0]?.resume?.state, 'finished')
  assert.equal(h.store.state.prompts[0]?.resume?.at, T0 + 104, 'a repeat report reset the outcome clock')
  assert.equal(h.store.state.activity.length, activityBefore, 'a repeat report duplicated the feed entry')
  assert.equal(h.store.state.rev, revBefore)
})

test("a report for a prompt of the clone's own session that was never handed out is refused", () => {
  const h = makeHookHarness()
  const sess = addBoundSession(h.store, h.identity, 'sess-a', 'Maya', 'token-a')
  const auth = { cloneId: sess.cloneId, machine: 'Maya-mbp', tokenFp: h.identity.fingerprint('token-a') }
  h.setNow(T0 + 100)
  h.store.mutate('session.status', { sessionId: sess.id, status: 'gone' }, T0 + 100)
  h.handlers.resumer({ cloneId: sess.cloneId, machine: 'Maya-mbp', at: T0 + 100, pid: 7, claudeAvailable: true }, auth)
  queuePrompt(h.store, {
    sessionId: sess.id,
    text: 'rebuild',
    operator: 'ansh',
    at: T0 + 101,
    newId,
    resumable: () => true,
  })
  const promptId = h.store.state.prompts[0]?.id as string

  // Never taken: `deliveredVia` is unset, so no resume ran with these words and there is
  // no run for a report to be about. Ownership alone is not enough — a clone that could
  // answer for prompts merely queued to it could close them out before they were spoken.
  const revBefore = h.store.state.rev
  const recorded = recordResumeOutcome(h.store, {
    report: { promptIds: [promptId], sessionId: sess.id, outcome: 'finished', at: T0 + 102 },
    at: T0 + 102,
    cloneId: sess.cloneId,
  })
  assert.equal(recorded, false)
  assert.equal(
    h.store.state.prompts.find((p) => p.id === promptId)?.resume,
    undefined,
    'an undelivered prompt was given an outcome',
  )
  assert.equal(h.store.state.rev, revBefore)
  assert.equal(pendingPrompts(h.store.state, sess.id).length, 1, 'the prompt stopped being pending')

  // Handed over, and the same report lands.
  h.setNow(T0 + 103)
  assert.ok(takeResumeJob(h.store, { cloneId: sess.cloneId, at: T0 + 103 }))
  assert.equal(
    recordResumeOutcome(h.store, {
      report: { promptIds: [promptId], sessionId: sess.id, outcome: 'finished', at: T0 + 104 },
      at: T0 + 104,
      cloneId: sess.cloneId,
    }),
    true,
  )
  assert.equal(h.store.state.prompts[0]?.resume?.state, 'finished')
})

test('the hub-authored sweep still records an outcome: it carries no clone, because it is not one', () => {
  const store = freshStore()
  const identity = makeIdentity(store)
  const sess = addBoundSession(store, identity, 'sess-a', 'Maya', 'token-a')
  store.mutate('session.status', { sessionId: sess.id, status: 'gone' }, T0 + 1)
  queuePrompt(store, {
    sessionId: sess.id,
    text: 'rebuild',
    operator: 'ansh',
    at: T0 + 2,
    newId,
    resumable: () => true,
  })
  const job = takeResumeJob(store, { cloneId: sess.cloneId, at: T0 + 3 })
  assert.ok(job)
  requestResumeCancel(store, {
    sessionId: sess.id,
    operator: 'maya',
    at: T0 + 4,
    newId,
    resumer: () => resumerView({ busySessionId: sess.id }),
  })
  // The clone goes quiet and the sweep resolves the cancel, through the same path a real
  // report takes — with no clone id, because the hub is the author.
  const swept = sweepResumeCancels(store, {
    at: T0 + 4 + RESUME_CANCEL_GRACE_MS,
    resident: () => false,
  })
  assert.deepEqual(swept, [sess.id])
  assert.equal(store.state.prompts[0]?.resume?.state, 'failed')
  assert.match(store.state.prompts[0]?.resume?.detail ?? '', /never collected/)
})

test('the cancel path survives the WAL: the mark and the cancelled report replay to the same state', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-cancel-wal-'))
  const walPath = path.join(dir, 'wal.jsonl')
  const wal = new Wal(walPath)
  const store = new Store(emptyState({ ...REPO }), wal)
  const identity = makeIdentity(store)
  const sess = addBoundSession(store, identity, 'sess-a', 'Maya', 'token-a')
  store.mutate('session.status', { sessionId: sess.id, status: 'gone' }, T0 + 1)
  queuePrompt(store, {
    sessionId: sess.id,
    text: 'finish the rebase',
    operator: 'ansh',
    at: T0 + 2,
    newId,
    resumable: () => true,
  })
  const job = takeResumeJob(store, { cloneId: sess.cloneId, at: T0 + 3 })
  assert.ok(job)
  recordResumeOutcome(store, {
    report: { promptIds: job.promptIds, sessionId: sess.id, outcome: 'started', at: T0 + 4 },
    at: T0 + 4,
  })
  assert.equal(
    requestResumeCancel(store, {
      sessionId: sess.id,
      operator: 'maya',
      at: T0 + 5,
      newId,
      resumer: () => resumerView({ busySessionId: sess.id }),
    }).ok,
    true,
  )
  recordResumeOutcome(store, {
    report: {
      promptIds: job.promptIds,
      sessionId: sess.id,
      outcome: 'cancelled',
      detail: 'stopped by SIGTERM',
      at: T0 + 6,
    },
    at: T0 + 7,
  })
  wal.close()

  const replayed = new Store(emptyState({ ...REPO }), null)
  await replayWal(walPath, (e) => replayed.applyReplay(e))
  const j = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T
  assert.deepEqual(j(replayed.state.prompts), j(store.state.prompts))
  assert.deepEqual(j(replayed.state.activity), j(store.state.activity))
  assert.deepEqual(replayed.state.prompts[0]?.resume, {
    state: 'cancelled',
    at: T0 + 7,
    detail: 'stopped by SIGTERM',
    cancelledBy: 'maya',
  })
})

test('prompt lifecycle survives the WAL: queued and delivered replay to the same state', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-prompt-wal-'))
  const walPath = path.join(dir, 'wal.jsonl')
  const wal = new Wal(walPath)
  const store = new Store(emptyState({ ...REPO }), wal)
  const identity = makeIdentity(store)
  const sess = addBoundSession(store, identity, 'sess-a', 'Maya', 'token-a')
  queuePrompt(store, { sessionId: sess.id, text: 'delivered before the restart', operator: 'ansh', at: T0 + 1, newId })
  queuePrompt(store, { sessionId: sess.id, text: 'still pending at the restart', operator: 'ansh', at: T0 + 2, newId })
  const delivery = deliverPrompts(store, { sessionId: sess.id, at: T0 + 3 })
  assert.ok(delivery.stopBlockReason?.includes('delivered before the restart'))
  // Both were pending at the boundary, so both delivered; queue a third that stays pending.
  queuePrompt(store, { sessionId: sess.id, text: 'queued after delivery', operator: 'maya', at: T0 + 4, newId })
  wal.close()

  const replayed = new Store(emptyState({ ...REPO }), null)
  await replayWal(walPath, (e) => replayed.applyReplay(e))
  const j = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T
  assert.deepEqual(j(replayed.state.prompts), j(store.state.prompts))
  assert.equal(replayed.state.prompts.filter((p) => p.delivered).length, 2)
  assert.equal(pendingPrompts(replayed.state, sess.id).length, 1)
  assert.equal(replayed.state.prompts.find((p) => !p.delivered)?.operator, 'maya')
})

// ---- what one clone may cost: possession of a credential is not a budget ----

test('one clone cannot fill the hub with transcript rings: the byte rate and the ring count both bound it', () => {
  const budget = createTranscriptBudget({ ringsMax: 3, bytesPerMin: 10_000 })

  // Authentication was this surface's only bound, so one ordinary clone token filled 150
  // rings with 667 MB in 2.8s and took the hub from 54 MB RSS to 811 MB. Two ceilings
  // answer two different questions: how many rings one checkout may be holding, and how
  // fast it may fill them.
  assert.deepEqual(budget.admit({ cloneId: 'c1', sessionId: 's1', bytes: 4000, at: T0 }), { ok: true })
  assert.deepEqual(budget.admit({ cloneId: 'c1', sessionId: 's1', bytes: 4000, at: T0 + 1 }), { ok: true })
  const overRate = budget.admit({ cloneId: 'c1', sessionId: 's1', bytes: 4000, at: T0 + 2 })
  assert.equal(overRate.ok, false)
  assert.match((overRate as { error: string }).error, /in the last minute/)
  assert.match((overRate as { error: string }).error, /window resets in \d+s/)

  // The window is rolling, not a hard lockout: the same clone is admitted a minute later.
  assert.deepEqual(budget.admit({ cloneId: 'c1', sessionId: 's1', bytes: 4000, at: T0 + 60_000 }), { ok: true })

  // A peer is charged separately — a limit that one clone could spend for the room would
  // be a denial-of-service on the room rather than a bound on the attacker.
  assert.deepEqual(budget.admit({ cloneId: 'c2', sessionId: 's9', bytes: 9000, at: T0 + 60_000 }), { ok: true })

  // Spreading over fresh session ids hits the other ceiling.
  const at = T0 + 120_000
  assert.deepEqual(budget.admit({ cloneId: 'c1', sessionId: 's1', bytes: 10, at }), { ok: true })
  assert.deepEqual(budget.admit({ cloneId: 'c1', sessionId: 's2', bytes: 10, at }), { ok: true })
  assert.deepEqual(budget.admit({ cloneId: 'c1', sessionId: 's3', bytes: 10, at }), { ok: true })
  const overRings = budget.admit({ cloneId: 'c1', sessionId: 's4', bytes: 10, at })
  assert.equal(overRings.ok, false)
  assert.match((overRings as { error: string }).error, /ceiling of 3/)
  // …and the sessions it already holds keep being served: the ceiling is on new rings.
  assert.deepEqual(budget.admit({ cloneId: 'c1', sessionId: 's2', bytes: 10, at }), { ok: true })

  // A pruned session gives its ring back (index.ts drops both together).
  budget.release('s2')
  assert.deepEqual(budget.admit({ cloneId: 'c1', sessionId: 's4', bytes: 10, at }), { ok: true })
})

test('the transcript write refuses over budget with the numbers, and records nothing', async () => {
  const h = await bootHttp()
  try {
    const sess = addBoundSession(h.store, h.identity, 'sess-a', 'Maya', 'token-a')
    h.clones.enrol({ machine: 'Maya-mbp', token: 'token-a', cloneId: sess.cloneId })
    const big = (seq: number): TranscriptTurn => ({
      seq,
      at: T0 + seq,
      role: 'assistant',
      text: 'T'.repeat(TRANSCRIPT_TEXT_CAP),
      tools: [],
    })

    let posted = 0
    let refusal: { status: number; body: { error?: string } } | null = null
    for (let round = 0; round < 60 && refusal === null; round++) {
      const turns = Array.from({ length: 40 }, (_, i) => big(round * 40 + i + 1))
      const res = await postJson(
        `${h.base}/v1/hooks/transcript`,
        { sessionId: sess.id, cloneId: sess.cloneId, turns },
        'token-a',
      )
      const body = (await res.json()) as { error?: string }
      if (res.status !== 200) refusal = { status: res.status, body }
      else posted += JSON.stringify(turns).length
    }
    assert.ok(refusal, `one clone posted ${posted} bytes unbounded`)
    assert.equal(refusal.status, 429)
    assert.match(String(refusal.body.error), /would pass the ceiling/)
    assert.ok(posted <= TRANSCRIPT_CLONE_BYTES_PER_MIN, `${posted} bytes got through in one window`)

    // Refused means recorded nothing: the ring is exactly what the accepted posts left.
    const ringLength = h.transcripts.ring(sess.id).length
    assert.ok(ringLength > 0 && ringLength <= TRANSCRIPT_RING_TURNS)
  } finally {
    await h.close()
  }
})

// ---- what renders is what was stored: no invisible reordering, no raw ANSI ----

test('bidi, zero-width and control characters are stripped from every string the board shows', () => {
  const RLO = String.fromCharCode(0x202e)
  const ZWSP = String.fromCharCode(0x200b)
  const ESC = String.fromCharCode(0x1b)
  const NUL = String.fromCharCode(0x00)
  const BAD = new RegExp(
    `[${String.fromCharCode(0x00)}-${String.fromCharCode(0x1f)}\\u061c\\u200b-\\u200f\\u202a-\\u202e\\u2066-\\u2069\\ufeff]`,
  )

  const h = makeHookHarness()
  // A name ending `safe.ts<RLO>gnp.exe` rendered as `safe.tsexe.png` in the drawer
  // header, the graph label, the activity feed AND the view-tier notifications panel —
  // so the spoof reached the projector from a body field.
  h.handlers.sessionStart(
    {
      ...sessionBody('sess-spoof', `safe.ts${RLO}gnp.exe`),
      machine: `box${ZWSP}1`,
      workBranch: `switchboard/a${RLO}b`,
    },
    { cloneId: 'clone-sess-spoof', machine: 'box1', tokenFp: h.identity.fingerprint('token-a') },
  )
  const session = h.store.state.sessions['sess-spoof']
  assert.ok(session)
  assert.equal(session.humanName, 'safe.tsgnp.exe')
  assert.equal(session.humanId, 'safe.tsgnp.exe', 'the profile key and the shown name disagreed')
  assert.equal(session.machine, 'box1')
  // Not cleaned but refused: with a character taken out it would name a different branch.
  assert.equal(session.sync.workBranch, '')

  h.handlers.userPromptSubmit({ session_id: 'sess-spoof', prompt: `intent${ESC}[31m${RLO}deloops` })
  assert.equal(h.store.state.sessions['sess-spoof']?.lastPrompt, 'intent[31mdeloops')
  // Newlines are prose, not control: a recorded intent keeps its shape.
  h.handlers.userPromptSubmit({ session_id: 'sess-spoof', prompt: 'line one\nline two' })
  assert.equal(h.store.state.sessions['sess-spoof']?.lastPrompt, 'line one\nline two')

  // The same class, applied to every transcript field rather than the excerpt alone:
  // `text` and `target` are always present and always rendered, and had no cleaner at
  // any hop, so raw ANSI and NUL reached the DOM.
  const transcripts = createTranscriptStore()
  transcripts.append('sess-spoof', [
    {
      seq: 1,
      at: T0,
      role: 'assistant',
      text: `hello${ESC}[31m${NUL}${RLO}dlrow`,
      tools: [{ name: `Bash${ZWSP}`, target: `safe.ts${RLO}gnp.exe`, excerpt: `out${NUL}${RLO}put` }],
    },
  ])
  const stored = transcripts.ring('sess-spoof')[0]
  assert.ok(stored)
  assert.equal(stored.text, 'hello[31mdlrow')
  assert.equal(stored.tools[0]?.name, 'Bash')
  assert.equal(stored.tools[0]?.target, 'safe.tsgnp.exe')
  assert.equal(stored.tools[0]?.excerpt, 'output')

  // And nothing of the class survives anywhere in what leaves the hub.
  assert.ok(!BAD.test(JSON.stringify(sanitizeForBoard(h.store.state))), 'the board snapshot carries a format character')
  assert.ok(!BAD.test(JSON.stringify(transcripts.ring('sess-spoof'))), 'the transcript ring carries a format character')
})

test('a verbose tool excerpt survives the hub, capped and control-stripped; summary turns are unaffected', () => {
  const store = createTranscriptStore()
  const accepted = store.append('sess-x', [
    {
      seq: 1,
      at: 1,
      role: 'assistant',
      text: 'ran the tests',
      tools: [
        { name: 'Bash', target: 'npm test', excerpt: `ok\u0007 ${'x'.repeat(600)}` },
        { name: 'Edit', target: 'src/a.ts' },
      ],
    },
  ])
  assert.equal(accepted, 1)
  const [turn] = store.ring('sess-x')
  assert.ok(turn)
  const bash = turn.tools[0]
  const edit = turn.tools[1]
  // The excerpt is raw program output: a control byte must not survive, and the hub
  // caps independently of whatever the CLI already did.
  assert.ok(bash?.excerpt)
  assert.doesNotMatch(bash.excerpt, /\u0007/)
  // Capped first, then cleaned (finding 6 made cleaning uniform across every field): the
  // cap is what bounds the ring, so it is applied before any scan of caller-sized input,
  // and cleaning can only shorten what the cap already allowed.
  assert.ok(bash.excerpt.length <= 400 && bash.excerpt.length >= 399, `excerpt length ${bash.excerpt.length}`)
  // A summary-mode tool carries no excerpt field at all rather than an empty one.
  assert.equal('excerpt' in (edit ?? {}), false)
})

test('queuePrompt refuses a watch session with the reason: no Stop hook, no delivery channel', () => {
  const store = new Store(emptyState({ name: 'demo', remote: 'r', baseBranch: 'main', liveBranch: 'live' }), null)
  registerSession(
    store,
    {
      sessionId: 'sess-w',
      cloneId: 'clone-w',
      machine: 'mbp',
      humanName: 'Watcher',
      cwd: '/repo',
      workBranch: 'switchboard/sess-w',
      baseSha: 'b0',
      agentKind: 'watch',
      at: T0,
    },
    T0,
  )
  const refused = queuePrompt(store, {
    sessionId: 'sess-w',
    text: 'do a thing',
    operator: 'ansh',
    at: T0,
    newId: () => 'p1',
  })
  assert.equal(refused.ok, false)
  // The reason states the mechanism, not just a no: a prompt here would sit pending
  // forever (deliverPrompts fires on Stop alone, and watch never posts one).
  assert.match((refused as { error: string }).error, /watcher.*no agent to steer|runs no agent/)
  assert.equal(store.state.prompts.length, 0)
})

test('agentKind is normalized at registration and promptChannel is a declared capability', () => {
  const store = new Store(emptyState({ name: 'demo', remote: 'r', baseBranch: 'main', liveBranch: 'live' }), null)
  const register = (id: string, kind: string, promptChannel?: boolean) =>
    registerSession(
      store,
      {
        sessionId: id,
        cloneId: `clone-${id}`,
        machine: 'mbp',
        humanName: id,
        cwd: '/repo',
        workBranch: `switchboard/${id}`,
        baseSha: 'b0',
        agentKind: kind as never,
        ...(promptChannel !== undefined ? { promptChannel } : {}),
        at: T0,
      },
      T0,
    ).session

  // A wire value off the list renders as 'other' — never as whatever a client typed.
  assert.equal(register('sess-garbage', 'shiny-new-agent').agentKind, 'other')
  // The new kinds are first-class.
  assert.equal(register('sess-cur', 'cursor', true).agentKind, 'cursor')
  assert.equal(register('sess-gem', 'gemini', false).agentKind, 'gemini')

  // Absent promptChannel keeps the pre-field truth: only claude-code delivered.
  assert.equal(register('sess-cc', 'claude-code').promptChannel, true)
  assert.equal(register('sess-cx', 'codex').promptChannel, false)

  // A channel-less kind is refused steering with the generic capability reason.
  const gem = queuePrompt(store, { sessionId: 'sess-gem', text: 'go', operator: 'ansh', at: T0, newId: () => 'p2' })
  assert.equal(gem.ok, false)
  assert.match((gem as { error: string }).error, /registered without a prompt channel/)
  // A cursor session that DECLARED the channel queues normally.
  const cur = queuePrompt(store, { sessionId: 'sess-cur', text: 'go', operator: 'ansh', at: T0, newId: () => 'p3' })
  assert.equal(cur.ok, true)
})
