// Offline integration harness for the full-loop suite. Boots the hub exactly the way
// src/index.ts assembles it — real Wal, real HubRepo over a local bare origin, real
// slow path (provider 'none'), real build gate, real HTTP on an ephemeral port — but
// injectable: temp dirs, a mutable gate config, and no interval timers (tests drive
// every sweep explicitly). Also carries the simulated-agent helpers: platform-shaped
// hook posts, wire-shaped hook posts, real git clones/commits/pushes, and a real MCP
// client over StreamableHTTPClientTransport.

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

import { emptyState, Store } from '../../src/state.ts'
import { Wal, replayWal } from '../../src/wal.ts'
import { createHookHandlers } from '../../src/http/hooks.ts'
import { createServer } from '../../src/http/server.ts'
import { createBoardRoutes, sanitizeRepo } from '../../src/http/board.ts'
import { createMcp } from '../../src/mcp.ts'
import { createSessionIdentity, deriveSessionKey, fingerprintToken, FIRST_KEY_EPOCH } from '../../src/identity.ts'
import { HubRepo } from '../../src/sync/git.ts'
import { gateCommands } from '../../src/config.ts'
import { runGate } from '../../src/sync/buildgate.ts'
import { performSync, type SyncDeps } from '../../src/sync/engine.ts'
import { performRevert } from '../../src/sync/revert.ts'
import { createGitLock } from '../../src/sync/lock.ts'
import { refreshContracts, contractsTouchedBy } from '../../src/contracts/registry.ts'
import { onDefinerLeaseGranted, markImplemented } from '../../src/contracts/lifecycle.ts'
import { createSlowPath, type SlowPath } from '../../src/slowpath/queue.ts'
import { runStaleCheck } from '../../src/slowpath/stale.ts'
import { ask, askJson, setProvider } from '../../src/model/ask.ts'
import { resolveProvider } from '../../src/model/provider.ts'
import { toRoom, toSession } from '../../src/routing.ts'
import { cancelTask, forceReleaseSession } from '../../src/ops.ts'
import { queuePrompt, requestResumeCancel } from '../../src/prompts.ts'
import {
  createTranscriptBudget,
  createTranscriptStore,
  handleTranscriptWrite,
  streamTranscript,
} from '../../src/transcripts.ts'
import { requestResync, windDownSession } from '../../src/sessions.ts'
import { resyncRequestedFromBoard, syncEventLine } from '../../src/messages.ts'
import {
  createCloneRegistry,
  createEnrolLimiter,
  handleEnrol,
  JOIN_KEY_FILE,
  type CloneRegistry,
} from '../../src/clones.ts'
import { createCloneGate } from '../../src/http/clone-gate.ts'
import { upgradeLegacyClone } from '../../src/upgrade.ts'
import type { LeaseMode } from '../../src/types.ts'

// Fully offline, no model keys: unset every key the provider resolution reads, then pin
// the resolved provider to what a key-free environment yields — 'none'. Every slow-path
// handler must run on its deterministic fallback.
delete process.env.ANTHROPIC_API_KEY
delete process.env.SWITCHBOARD_OPENAI_API_KEY
delete process.env.HQ_API_KEY
delete process.env.NVIDIA_API_KEY
setProvider(resolveProvider(process.env))

export const LIVE_BRANCH = 'switchboard/live'
export const BASE_BRANCH = 'main'
export const BOARD_KEY = 'itest-board-key-a1b2c3'
/** Control tier (docs/MULTIPLAYER.md §1): the harness registers exactly one operator. */
export const OPERATOR_TOKEN = 'itest-operator-token-9f8e7d'
export const OPERATOR_NAME = 'itest-op'
/** Mirrors config.sessionSecret: the HMAC behind every session's MCP key (identity.ts). */
export const SESSION_SECRET = 'itest-session-secret-d4e5f6'
/** Agent tier (docs/AUTH.md): the enrolment secret a checkout exchanges for a clone token. */
export const JOIN_KEY = 'itest-join-key-b7c8d9'
/**
 * The key a session's own SessionStart seed states — what a token-less call presents.
 * Derived here exactly as the hub derives it: id, registration epoch and the
 * fingerprint of the machine token the clone posted at SessionStart (wireSessionStart
 * carries it). `epoch` defaults to a first registration; a session that has ended and
 * resumed is one epoch further on, which is what makes the earlier key dead.
 */
export function sessionKeyOf(agent: AgentSim, epoch = FIRST_KEY_EPOCH): string {
  return deriveSessionKey(SESSION_SECRET, agent.sessionId, {
    epoch,
    tokenFp: fingerprintToken(SESSION_SECRET, agent.token),
  })
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

// ---- fixture repo: bare origin seeded with a tree the contract parser will read ----

export const FIXTURE_FILES: Record<string, string> = {
  'README.md': '# cart fixture\n',
  // Express-style route registration (matches the parser's EXPRESS_ROUTE_RE) that also
  // imports the shared type — so api/routes.ts both defines `GET /api/cart` and
  // consumes `CartItem`.
  'api/routes.ts': [
    "import type { CartItem } from './types.ts'",
    '',
    'type Handler = (req: unknown, res: { json: (body: unknown) => void }) => void',
    '',
    'const routes = new Map<string, Handler>()',
    'const router = {',
    '  get(route: string, handler: Handler): void {',
    '    routes.set(route, handler)',
    '  },',
    '}',
    '',
    "router.get('/api/cart', (_req, res) => {",
    '  const items: CartItem[] = []',
    '  res.json(items)',
    '})',
    '',
    'export { router, routes }',
    '',
  ].join('\n'),
  'api/types.ts': ['export type CartItem = {', '  id: string', '  qty: number', '}', ''].join('\n'),
  // Consumes the type (relative import) and the route (URL literal).
  'ui/consumer.ts': [
    "import type { CartItem } from '../api/types.ts'",
    '',
    'export async function loadCart(): Promise<CartItem[]> {',
    "  const res = await fetch('/api/cart')",
    '  return (await res.json()) as CartItem[]',
    '}',
    '',
  ].join('\n'),
}

export type Fixture = { root: string; origin: string; mainSha: string }

/** Bare origin + an initial commit on main carrying FIXTURE_FILES, seeded via a temp clone. */
export function makeFixture(): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swb-fullloop-'))
  const origin = path.join(root, 'origin.git')
  fs.mkdirSync(origin)
  git(origin, 'init', '--bare', '--initial-branch=main')

  const seed = path.join(root, 'seed')
  fs.mkdirSync(seed)
  git(seed, 'init', '--initial-branch=main')
  git(seed, 'config', 'user.name', 'Seeder')
  git(seed, 'config', 'user.email', 'seed@example.invalid')
  git(seed, 'config', 'commit.gpgsign', 'false')
  for (const [rel, content] of Object.entries(FIXTURE_FILES)) {
    const abs = path.join(seed, rel)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, content)
  }
  git(seed, 'add', '.')
  git(seed, 'commit', '-m', 'init fixture tree')
  git(seed, 'remote', 'add', 'origin', origin)
  git(seed, 'push', '-u', 'origin', 'main')
  return { root, origin, mainSha: git(seed, 'rev-parse', 'HEAD') }
}

// ---- simulated agents: a real clone with a session work branch ----

export type AgentSim = {
  sessionId: string
  humanName: string
  machine: string
  cloneId: string
  token: string
  cloneDir: string
  branch: string
}

export function makeAgent(
  fx: Fixture,
  args: { sessionId: string; humanName: string; machine: string; cloneId: string; token: string },
): AgentSim {
  const cloneDir = path.join(fx.root, `clone-${args.humanName.toLowerCase()}`)
  git(fx.root, 'clone', fx.origin, cloneDir)
  git(cloneDir, 'config', 'user.name', args.humanName)
  git(cloneDir, 'config', 'user.email', `${args.humanName.toLowerCase()}@example.invalid`)
  git(cloneDir, 'config', 'commit.gpgsign', 'false')
  const branch = `switchboard/${args.sessionId.slice(0, 8)}`
  git(cloneDir, 'checkout', '-b', branch)
  return { ...args, cloneDir, branch }
}

/** What the micro-commit hook + bg-sync do: change the file, commit on the session branch, push. */
export function commitAndPush(agent: AgentSim, relPath: string, appendText: string, message: string): string {
  const abs = path.join(agent.cloneDir, relPath)
  fs.appendFileSync(abs, appendText)
  git(agent.cloneDir, 'add', relPath)
  git(agent.cloneDir, 'commit', '-m', message)
  git(agent.cloneDir, 'push', '-u', 'origin', agent.branch)
  return git(agent.cloneDir, 'rev-parse', 'HEAD')
}

// ---- hook wire helpers ----

/**
 * `token` is the clone token every /v1/hooks/* request presents (docs/AUTH.md). It is
 * an explicit argument rather than something the harness infers, so a test that means to
 * post WITHOUT a credential says so by leaving it out.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- wire JSON is asserted field-by-field in the tests
export async function post(
  baseUrl: string,
  pathName: string,
  body: unknown,
  token?: string,
): Promise<{ status: number; json: any }> {
  const res = await fetch(baseUrl + pathName, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  })
  return { status: res.status, json: await res.json() }
}

/** Platform-shaped stdin JSON, as a native http hook posts it. */
export function platformPreToolUse(agent: AgentSim, repoRelFile: string): Record<string, unknown> {
  return {
    session_id: agent.sessionId,
    cwd: agent.cloneDir,
    tool_name: 'Edit',
    tool_input: { file_path: path.join(agent.cloneDir, repoRelFile) },
  }
}

export function platformPrompt(agent: AgentSim, prompt: string): Record<string, unknown> {
  return { session_id: agent.sessionId, prompt }
}

/** Our wire-shaped HookCommon envelope (hub/src/types.ts). */
export function wireCommon(agent: AgentSim): Record<string, unknown> {
  return { sessionId: agent.sessionId, cloneId: agent.cloneId, machine: agent.machine, at: Date.now() }
}

/** What the real SessionStart hook posts. The clone's identity is NOT in here: it rides
 *  the Authorization header, and the hub takes cloneId and the key binding from the
 *  enrolment that header resolves to (docs/AUTH.md). */
export function wireSessionStart(agent: AgentSim, baseSha: string): Record<string, unknown> {
  return {
    ...wireCommon(agent),
    humanName: agent.humanName,
    cwd: agent.cloneDir,
    workBranch: agent.branch,
    baseSha,
    agentKind: 'claude-code',
  }
}

// ---- SSE + MCP helpers ----

/** Reads the response head plus the first complete SSE frame (up to the first blank line). */
export function readFirstSseFrame(urlStr: string): Promise<{ status: number; raw: string }> {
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
    req.on('error', (err) => reject(err))
  })
}

export async function connectMcp(baseUrl: string, token: string): Promise<Client> {
  const client = new Client({ name: 'full-loop-itest', version: '1.0.0' })
  await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/v1/mcp?t=${token}`)))
  return client
}

/** The committed project-scope .mcp.json path: no `?t=`, identity by argument pair. */
export async function connectMcpTokenless(baseUrl: string): Promise<Client> {
  const client = new Client({ name: 'full-loop-itest-tokenless', version: '1.0.0' })
  await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/v1/mcp`)))
  return client
}

export async function callTool(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ text: string; structured: Record<string, unknown>; isError: boolean }> {
  const res = (await client.callTool({ name, arguments: args })) as {
    content?: { type: string; text?: string }[]
    structuredContent?: Record<string, unknown>
    isError?: boolean
  }
  const text = (res.content ?? []).map((c) => (c.type === 'text' ? (c.text ?? '') : '')).join('\n')
  return { text, structured: res.structuredContent ?? {}, isError: res.isError === true }
}

// ---- the hub itself, assembled the way src/index.ts does it ----

export type HubHandle = {
  store: Store
  repo: HubRepo
  walPath: string
  dataDir: string
  baseUrl: string
  port: number
  boardKey: string
  /** The one registered operator's control-tier credential (docs/MULTIPLAYER.md §1). */
  operatorToken: string
  operatorName: string
  transcripts: ReturnType<typeof createTranscriptStore>
  /** Mutable gate config shared with SyncDeps — tests flip testCmd per scenario. */
  gateConfig: { buildCmd?: string; testCmd?: string; gateTimeoutMs: number }
  /**
   * Mutable lease mode shared with the hook handlers, flipped the way gateConfig flips
   * the gate. Production fixes the mode at startup (config.leases); the mutability here
   * is a test device that lets one booted hub assert both rungs of the ladder. Boots
   * 'advisory' — the product default.
   */
  leaseMode: { value: LeaseMode }
  slowpath: SlowPath
  liveTip: () => string | null
  repoTree: () => string[]
  /** The enrolment secret /v1/enroll takes (docs/AUTH.md). */
  joinKey: string
  clones: CloneRegistry
  /** Enrol a simulated agent's fixed clone token, as `switchboard join` would. */
  enrolAgent: (agent: AgentSim) => void
  close: () => Promise<void>
}

export async function bootHub(fx: Fixture): Promise<HubHandle> {
  const newId = () => crypto.randomUUID()
  const now = () => Date.now()

  // Mirrors index.ts: the identity reads each session's binding out of live state, so
  // an epoch bump (session end) invalidates keys without any other bookkeeping.
  const dataDir = path.join(fx.root, 'hub-data')
  const walPath = path.join(dataDir, 'wal.jsonl')
  const wal = new Wal(walPath)
  const store = new Store(
    emptyState({ name: 'fixture', remote: fx.origin, baseBranch: BASE_BRANCH, liveBranch: LIVE_BRANCH }),
    wal,
  )
  await replayWal(walPath, (e) => store.applyReplay(e))
  const sessionIdentity = createSessionIdentity(
    SESSION_SECRET,
    (sessionId) => store.state.sessions[sessionId]?.keyBinding ?? null,
  )
  // Mirrors index.ts: the hook surface takes a clone token, enrolments are hashed in the
  // data dir, and the join key is a 0600 file read on every enrolment attempt.
  fs.mkdirSync(dataDir, { recursive: true })
  fs.writeFileSync(path.join(dataDir, JOIN_KEY_FILE), JOIN_KEY + '\n', { mode: 0o600 })
  const clones = createCloneRegistry(dataDir)
  const enrolLimiter = createEnrolLimiter()
  const cloneGate = createCloneGate({
    registry: clones,
    fingerprint: (token) => sessionIdentity.fingerprint(token),
    session: (sessionId) => store.state.sessions[sessionId],
    now,
    upgradeLegacy: (token, at) =>
      upgradeLegacyClone({ store, registry: clones, fingerprint: (t) => sessionIdentity.fingerprint(t) }, token, at),
  })

  const repo = new HubRepo({ remote: fx.origin, dataDir, baseBranch: BASE_BRANCH, liveBranch: LIVE_BRANCH })
  const cloned = await repo.ensureClone()
  if (!cloned.ok) throw new Error(`ensureClone failed: ${cloned.reason}`)
  const live = await repo.ensureLiveBranch()
  if (!live.ok) throw new Error(`ensureLiveBranch failed: ${live.reason}`)
  let repoTree = await repo.listTree()
  let liveTip = await repo.tipOf(LIVE_BRANCH)
  refreshContracts(store, repo.dir, repoTree, now())

  const slowDeps = { store, newId, now, ask, askJson, repoDir: repo.dir }
  const slowpath = createSlowPath(slowDeps)

  const gateConfig = { testCmd: 'exit 0', gateTimeoutMs: 30_000 } as HubHandle['gateConfig']
  const leaseMode: HubHandle['leaseMode'] = { value: 'advisory' }
  const syncDeps: SyncDeps = {
    store,
    repo,
    gate: runGate,
    config: gateConfig,
    enqueue: slowpath.enqueue,
    newId,
    now,
  }

  // Mirrors index.ts: one promise-chain lock serializes every git-touching
  // operation (sync, revert, and their post-green refreshes) in the one clone.
  const withGitLock = createGitLock()

  // Mirrors index.ts doSync: refresh tree/tip/contracts on green, mark implemented
  // (definer-only, §10.5), run the direct stale check and flip heavily-invalidated
  // sessions to waiting_sync.
  async function doSync(args: { sessionId: string; taskId: string | null; trigger: string }) {
    return withGitLock(async () => {
      const result = await performSync(syncDeps, args as never)
      if (result.result === 'green') {
        repoTree = await repo.listTree()
        liveTip = await repo.tipOf(LIVE_BRANCH)
        refreshContracts(store, repo.dir, repoTree, now())
        const latest = store.state.syncLog[store.state.syncLog.length - 1]
        if (latest) {
          const defined = contractsTouchedBy(store.state, latest.files).map((c) => c.name)
          if (defined.length > 0) markImplemented(store, defined, now(), newId)
        }
        if (latest) {
          const { flaggedSessions } = await runStaleCheck(slowDeps, { syncEventId: latest.id })
          for (const sid of flaggedSessions) requestResync(store, sid, now())
        }
      }
      return result
    })
  }

  async function doRevert(args: { taskId: string; invoker: string; reason: string }) {
    return withGitLock(async () => {
      const result = await performRevert({ ...syncDeps }, args as never)
      if (result.result === 'green') {
        repoTree = await repo.listTree()
        liveTip = await repo.tipOf(LIVE_BRANCH)
        refreshContracts(store, repo.dir, repoTree, now())
      }
      return result
    })
  }

  // Mirrors index.ts resyncSummary (deterministic, model-free).
  async function resyncSummary(sessionId: string): Promise<string> {
    const session = store.state.sessions[sessionId]
    const tip = liveTip
    if (!session || !tip) return 'The live branch has no recorded tip yet; nothing to summarize.'
    const files = session.sync.baseSha ? await repo.changedFiles(session.sync.baseSha, tip) : []
    const recent = store.state.syncLog.slice(-8)
    const lines: string[] = []
    lines.push(
      files.length > 0
        ? `Since this session's base, ${files.length} file(s) changed on ${LIVE_BRANCH}: ${files.slice(0, 20).join(', ')}.`
        : `No files have changed on ${LIVE_BRANCH} since this session's base.`,
    )
    for (const ev of recent) {
      const t = store.state.tasks[ev.taskId] ?? null
      lines.push(syncEventLine({ event: ev, bySession: store.state.sessions[ev.sessionId] ?? null, task: t }))
    }
    const touched = contractsTouchedBy(store.state, files)
    if (touched.length > 0) {
      lines.push(
        `Contracts among the changed files: ${touched.map((c) => `${c.name} v${c.version} (${c.lifecycle})`).join('; ')}.`,
      )
    }
    return lines.slice(0, 12).join('\n')
  }

  const hooks = createHookHandlers({
    store,
    newId,
    now,
    repoTree: () => repoTree,
    liveTip: () => liveTip,
    enqueue: slowpath.enqueue,
    onLeaseActivity: ({ lease, now: at }) => onDefinerLeaseGranted(store, { lease, now: at, newId }),
    identity: sessionIdentity,
    leases: () => leaseMode.value,
  })

  const mcp = createMcp({
    store,
    newId,
    now,
    sessionIdentity,
    // Mirrors index.ts: `?t=` resolves against the enrolment registry.
    cloneOfToken: (token) => {
      const verified = clones.verify(token)
      if (!verified || verified.revoked) return null
      return { cloneId: verified.record.cloneId, machine: verified.record.machine }
    },
    performSync: doSync,
    performRevert: doRevert,
    resyncSummary,
    onLeaseActivity: ({ lease, now: at }) => onDefinerLeaseGranted(store, { lease, now: at, newId }),
    boardSnapshot: () => ({
      rev: store.state.rev,
      // Mirrors index.ts: the remote is a push credential, so the board shape ships.
      repo: sanitizeRepo(store.state.repo),
      buildStatus: store.state.buildStatus,
      tasks: Object.values(store.state.tasks),
      sessions: Object.values(store.state.sessions).map((s) => ({
        humanName: s.humanName,
        machine: s.machine,
        status: s.status,
        intent: s.lastPrompt,
        currentTaskId: s.currentTaskId,
        behindLive: s.sync.behindLive,
      })),
      heldScopes: Object.values(store.state.leases)
        .filter((l) => l.status === 'held')
        .map((l) => ({ paths: l.paths, sessionId: l.sessionId, expiresAt: l.expiresAt })),
      contracts: Object.values(store.state.contracts).map((c) => ({
        name: c.name,
        kind: c.kind,
        lifecycle: c.lifecycle,
        version: c.version,
      })),
    }),
  })

  const board = createBoardRoutes({
    store,
    boardKey: BOARD_KEY,
    verifyOperator: (t) => (t === OPERATOR_TOKEN ? OPERATOR_NAME : null),
    actions: {
      resync: async (sessionId: string) => {
        const at = now()
        requestResync(store, sessionId, at)
        toSession(
          store,
          sessionId,
          {
            id: newId(),
            kind: 'sync_event',
            severity: 'info',
            message: resyncRequestedFromBoard(LIVE_BRANCH),
            at,
          },
          at,
        )
      },
      revert: (taskId: string, reason: string) => doRevert({ taskId, invoker: 'the board', reason }),
      note: (text: string, toSessionId?: string) => {
        const at = now()
        const draft = {
          id: newId(),
          kind: 'info' as const,
          severity: 'info' as const,
          message: `Note from the board: ${text}`,
          at,
        }
        if (toSessionId) toSession(store, toSessionId, draft, at)
        else toRoom(store, draft, at)
      },
    },
  })

  const transcripts = createTranscriptStore()
  const transcriptBudget = createTranscriptBudget()
  const server = createServer({
    hooks,
    // Mirrors index.ts: readiness is established at boot and cached, never re-derived
    // from git on the request path.
    health: () => ({
      ok: true,
      clone: true,
      liveBranch: LIVE_BRANCH,
      sessions: Object.values(store.state.sessions).filter((s) => s.status !== 'gone').length,
      rev: store.state.rev,
      fastPath: hooks.latency(),
      // Derived from this harness's own gate config, exactly as index.ts derives it, so
      // a scenario that flips testCmd is described honestly rather than by a constant.
      buildGate: {
        configured: gateCommands(gateConfig).length > 0,
        commands: gateCommands(gateConfig).length,
      },
      model: { provider: 'none', keyOk: null },
      reap: { landed: 0, held: 0, nothing: 0, unfinished: 0 },
      // The live mode, exactly as index.ts states config.leases — a scenario that
      // flips leaseMode is described honestly rather than by a constant.
      leases: leaseMode.value,
      conductor: 'off' as const,
      replay: false,
      webhook: { configured: false, delivered: 0, failed: 0 },
    }),
    mcpHandle: (req, res, url) => mcp.handleRequest(req, res, url),
    boardHandle: (req, res, url) => board.handle(req, res, url),
    // Mirrors index.ts: view = board key, control = operator token, everything
    // control-tier attributed to the operator by name.
    control: { boardKey: BOARD_KEY, verifyOperator: (t) => (t === OPERATOR_TOKEN ? OPERATOR_NAME : null) },
    ops: {
      forceRelease: ({ sessionId, reason, operator }) =>
        forceReleaseSession(store, { sessionId, reason, operator, at: now(), newId }),
      cancelTask: ({ taskId, reason, operator }) => cancelTask(store, { taskId, reason, operator, at: now(), newId }),
      queuePrompt: ({ sessionId, text, operator }) => {
        const result = queuePrompt(store, { sessionId, text, operator, at: now(), newId })
        return result.ok ? { ok: true, promptId: result.prompt.id } : result
      },
      // §8, assembled as index.ts assembles it: the registry the resumer polls feed is
      // what decides whether a clone is running the named session.
      cancelResume: ({ sessionId, operator }) => {
        const at = now()
        return requestResumeCancel(store, {
          sessionId,
          operator,
          at,
          newId,
          resumer: (cloneId) => hooks.resumers.view(cloneId, at),
        })
      },
    },
    cloneGate,
    enrolments: {
      enrol: (body, ctx) =>
        handleEnrol(
          { registry: clones, joinKey: () => JOIN_KEY, limiter: enrolLimiter },
          body as Record<string, unknown>,
          { address: ctx.address, at: now() },
        ),
      list: () => clones.list(),
      revoke: (cloneId) => {
        const at = now()
        if (!clones.revoke(cloneId, at)) {
          return { status: 409, payload: { ok: false, error: `No live enrolment has clone id ${cloneId}.` } }
        }
        let wound = 0
        for (const session of Object.values(store.state.sessions)) {
          if (session.cloneId !== cloneId || session.status === 'gone') continue
          windDownSession(store, session, at, newId)
          wound += 1
        }
        return { status: 200, payload: { ok: true, cloneId, sessionsWoundDown: wound } }
      },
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
      stream: (sessionId, res, after) => streamTranscript(transcripts, sessionId, res, after),
    },
    boardRevert: (taskId, reason, operator) => doRevert({ taskId, invoker: `operator ${operator}`, reason }),
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port

  let closed = false
  return {
    store,
    repo,
    walPath,
    dataDir,
    baseUrl: `http://127.0.0.1:${port}`,
    port,
    boardKey: BOARD_KEY,
    operatorToken: OPERATOR_TOKEN,
    operatorName: OPERATOR_NAME,
    transcripts,
    gateConfig,
    leaseMode,
    slowpath,
    liveTip: () => liveTip,
    repoTree: () => repoTree,
    joinKey: JOIN_KEY,
    clones,
    enrolAgent: (agent: AgentSim) => {
      // What /v1/enroll does, with the fixture's fixed token and clone id so the derived
      // session key stays computable from the agent (sessionKeyOf).
      clones.enrol({ machine: agent.machine, cloneId: agent.cloneId, token: agent.token, at: now() })
    },
    close: async () => {
      if (closed) return
      closed = true
      await slowpath.idle()
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      slowpath.stop()
      wal.close()
    },
  }
}
