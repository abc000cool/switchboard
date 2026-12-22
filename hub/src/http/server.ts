// Plain node:http server + hand router. The fast path lives behind this, so there is
// no framework in the way: read body, dispatch, write JSON.
//
// Two request tiers exist on the human surface (docs/MULTIPLAYER.md §1, resolved by
// ./tiers.ts): VIEW (board key) watches; CONTROL (operator token) additionally reads
// transcripts, sends prompts, and uses force-release / cancel / revert. Every control
// action is attributed to the verified operator by name.
//
// The AGENT surface has its own credential, resolved by ./clone-gate.ts: every
// /v1/hooks/* request presents a clone token (docs/AUTH.md), as do the two other routes a
// participating checkout writes state through (CLONE_GATED below). The check runs here,
// before dispatch, so a refusal cannot leave a trace. The two credentials are separate
// on purpose — an operator token drives agents, a clone token only acts as its own
// clone's sessions, and neither is a substitute for the other.

import http from 'node:http'
import { Readable } from 'node:stream'
import type { FastPathLatency, LeaseMode } from '../types.ts'
import type { TranscriptStore, TranscriptWriteBody, TranscriptWriter } from '../transcripts.ts'
import type { PublicEnrolment } from '../clones.ts'
import { resolveTiers, type ControlDeps } from './tiers.ts'
import { bearerFrom, type CloneAuth, type CloneGate } from './clone-gate.ts'
import type { createHookHandlers } from './hooks.ts'

/** What /healthz answers: readiness the hub established at startup plus live counters. */
export type HubHealth = {
  /** True only when the clone and the live branch are both established. */
  ok: boolean
  clone: boolean
  liveBranch: string | null
  /** Sessions the hub currently tracks as live (gone sessions excluded). */
  sessions: number
  rev: number
  /** Rolling hub-side fast-path decision latency — the spec's sub-50ms claim, measured. */
  fastPath: FastPathLatency
  /**
   * Whether this hub verifies anything before merging. `configured: false` means it was
   * started with neither --build nor --test, so syncs land ungated and the live branch
   * carries no build claim — a reader of /healthz has no other way to tell that apart
   * from a hub whose gate simply has not failed yet.
   */
  buildGate: { configured: boolean; commands: number }
  /**
   * The provider the config resolved and whether its key actually answered a
   * verification call — `keyOk: null` until verification returns, or when there is no
   * key to verify. Configured and working are different facts: a dead key behind a
   * confident banner ran a whole trial on silent fallbacks.
   */
  model: { provider: 'anthropic' | 'openai_compat' | 'none'; keyOk: boolean | null }
  /** Reap outcome tallies since boot; 'nothing' is silent on the board, so this is its only trace. */
  reap: { landed: number; held: number; nothing: number; unfinished: number }
  /**
   * The lease enforcement mode (config.ts). Stated here for the same reason the build
   * gate is: 'advisory' means a cross-clone overlap is allowed and adjudicated with
   * denial reserved for evidence, and a reader of /healthz has no other way to tell
   * that from a hub still denying every overlap pre-emptively ('strict').
   */
  leases: LeaseMode
  /** The conductor's live state: 'off' (not constructed), 'running', or 'paused'. */
  conductor: 'off' | 'running' | 'paused'
  /** Whether the control-tier replay endpoint is serving (flag on + SQLite storage). */
  replay: boolean
  /** Room-event webhook: configured, and delivery tallies since boot. */
  webhook: { configured: boolean; delivered: number; failed: number }
}

export type OpsResponse = { ok: true; detail: string } | { ok: false; error: string }

/**
 * Operator escape hatches (ops.ts) plus the prompt queue (prompts.ts), gated at the
 * CONTROL tier — the operator token, never the board key (docs/MULTIPLAYER.md §5).
 * Not part of the hook surface and not an MCP tool: only a human with a personal
 * operator token frees another session's scope or steers an agent.
 */
export type OpsDeps = {
  forceRelease: (args: { sessionId: string; reason: string; operator: string }) => OpsResponse
  cancelTask: (args: { taskId: string; reason: string; operator: string }) => OpsResponse
  queuePrompt: (args: {
    sessionId: string
    text: string
    operator: string
  }) => { ok: true; promptId: string } | { ok: false; error: string }
  /**
   * Stop a resume that is running in the session's own clone (docs/MULTIPLAYER.md §8).
   * Required rather than optional for the same reason the three above are: an assembled
   * control surface that silently 404s one of its actions is worse than one that does not
   * compile. The hub only marks the intent — the daemon collects it on its next poll.
   */
  cancelResume: (args: { sessionId: string; operator: string }) => OpsResponse
  /**
   * Pause/resume a constructed conductor (conductor.ts). Optional, unlike the four
   * above: a hub started without --conductor has no conductor to control, and the
   * route answering 404 states that more honestly than a 409 from a stub would.
   */
  conductorSet?: (args: { enabled: boolean; operator: string }) => { ok: true } | { ok: false; error: string }
}

/**
 * Transcript surface (transcripts.ts): clone-token-gated write, control-tier reads. The
 * write takes the whole verified writer, not just its fingerprint: the fingerprint answers
 * "is this the session's clone" and the clone id answers "how much has this clone already
 * cost", and the second question is the one an unbudgeted write path never asked.
 */
export type TranscriptDeps = {
  write: (
    body: TranscriptWriteBody,
    writer: TranscriptWriter | null,
  ) => { status: number; payload: Record<string, unknown> }
  ring: TranscriptStore['ring']
  stream: (
    sessionId: string,
    res: http.ServerResponse,
    opts: { allowed: () => boolean; after?: number | undefined },
  ) => void
}

/**
 * Enrolment (docs/AUTH.md). `enrol` is the unauthenticated join-key exchange and takes
 * the caller's address for its own rate limit; the management pair is control tier.
 */
export type EnrolmentDeps = {
  /** The clock stays with the assembly root (index.ts), like every other dated write. */
  enrol: (body: unknown, ctx: { address: string }) => { status: number; payload: Record<string, unknown> }
  list: () => PublicEnrolment[]
  revoke: (cloneId: string, operator: string) => { status: number; payload: Record<string, unknown> }
}

export type ServerDeps = {
  hooks: ReturnType<typeof createHookHandlers>
  /**
   * The hook-surface credential check (http/clone-gate.ts). NOT optional: every hook
   * endpoint is a writer to the lease registry, and an absent gate is an open port. A
   * server assembled without one would not compile, which is the point.
   */
  cloneGate: CloneGate
  /** Enrolment endpoints; absent means /v1/enroll and /v1/enrolments 404. */
  enrolments?: EnrolmentDeps
  /** Readiness reporter. Reads cached state only — /healthz never touches git. */
  health: () => HubHealth
  /** Streamable HTTP MCP endpoint handler (all methods on /v1/mcp). */
  mcpHandle?: (req: http.IncomingMessage, res: http.ServerResponse, url: URL) => Promise<void>
  /** Board static + SSE + actions; returns false when the url is not board-related. */
  boardHandle?: (req: http.IncomingMessage, res: http.ServerResponse, url: URL) => boolean
  /** Tier resolution inputs; absent means no request can prove control. */
  control?: ControlDeps
  /** POST /v1/ops + /v1/ops/prompt; absent means those endpoints 404. */
  ops?: OpsDeps
  /** Transcript ring surface; absent means its endpoints 404. */
  transcripts?: TranscriptDeps
  /**
   * Whether this session's clone has a resident resumer right now (resumers.ts), which
   * is what decides whether the panel can offer a composer on an ENDED session
   * (docs/MULTIPLAYER.md §7). It rides the control-tier transcript read — the request
   * the panel already makes when it opens on a session — rather than the board snapshot:
   * the snapshot is HubState, and this is liveness that lives outside it. Absent means
   * the field is simply not stated, and the panel behaves as it did before §7.
   */
  sessionResumable?: (sessionId: string) => boolean
  /**
   * The board's replay surface (http/replay.ts): state rebuilt as of a timestamp,
   * CONTROL tier only — prompt text rides the event log, so history is exactly as
   * privileged as the live transcript surface. Absent (--replay off, or a JSONL-era
   * runtime with no SQLite storage) means the route 404s like any unknown path.
   */
  replay?: (at: number | null) => Promise<{ status: number; payload: unknown }>
  /**
   * The board panel's revert, control-gated here because /v1/board/actions is
   * otherwise a view-tier surface: a revert rewrites the live branch, so it needs the
   * per-human credential and lands attributed to the operator.
   */
  boardRevert?: (taskId: string, reason: string, operator: string) => Promise<{ result: string; reason?: string }>
}

export type OpsBody = {
  kind?: string
  sessionId?: string
  taskId?: string
  reason?: string
}

export type PromptBody = {
  sessionId?: string
  text?: string
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

/**
 * The address the enrolment rate limit counts against. The socket's peer address only —
 * no X-Forwarded-For, because nothing here strips or verifies one, and honouring a
 * caller-set header would let a single attacker present a fresh address per attempt and
 * turn the limiter into decoration. A hub behind a reverse proxy therefore rate-limits
 * per PROXY, which is a documented ceiling rather than a silent bypass.
 */
function clientAddress(req: http.IncomingMessage): string {
  return req.socket.remoteAddress ?? 'unknown'
}

/** Both actions require a reason: the activity feed and the notices quote it verbatim. */
export function handleOps(ops: OpsDeps, body: OpsBody, operator: string): { status: number; payload: OpsResponse } {
  if (!nonEmpty(body.reason)) {
    return { status: 400, payload: { ok: false, error: 'An operator action carries a non-empty reason.' } }
  }
  const reason = body.reason.trim().slice(0, 500)
  switch (body.kind) {
    case 'force_release': {
      if (!nonEmpty(body.sessionId)) {
        return { status: 400, payload: { ok: false, error: 'A force_release action carries a sessionId.' } }
      }
      const result = ops.forceRelease({ sessionId: body.sessionId, reason, operator })
      return { status: result.ok ? 200 : 409, payload: result }
    }
    case 'cancel_task': {
      if (!nonEmpty(body.taskId)) {
        return { status: 400, payload: { ok: false, error: 'A cancel_task action carries a taskId.' } }
      }
      const result = ops.cancelTask({ taskId: body.taskId, reason, operator })
      return { status: result.ok ? 200 : 409, payload: result }
    }
    default:
      return { status: 400, payload: { ok: false, error: 'Operator action kinds are force_release and cancel_task.' } }
  }
}

const MAX_BODY = 1 * 1024 * 1024

/** A request answered with a status of its own rather than as an internal error. */
class Refused extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

/**
 * The whole body, or a Refused: past the ceiling it is a 413 rather than a silently empty
 * body, and a client that hung up half way through never reaches a handler with half of
 * what it was saying. 'close' is what an abort always produces; 'end' may never come.
 */
function readRaw(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size <= MAX_BODY) chunks.push(c)
    })
    req.on('end', () => {
      if (size > MAX_BODY) return reject(new Refused(413, `A request body is at most ${MAX_BODY} bytes.`))
      resolve(Buffer.concat(chunks))
    })
    const aborted = (): void => reject(new Refused(400, 'The request ended before its body did.'))
    req.on('error', aborted)
    req.on('close', aborted)
  })
}

/** The body as an object. Every handler reads fields off it, so JSON that is not one is an empty one. */
function parseBody(raw: Buffer): object {
  try {
    const parsed: unknown = JSON.parse(raw.toString('utf8'))
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/**
 * The request target as a URL. `//`, `http://[` and their like are targets the parser
 * throws on, and any client can send one before presenting anything.
 */
function requestUrl(req: http.IncomingMessage): URL {
  try {
    return new URL(req.url ?? '/', 'http://internal')
  } catch {
    throw new Refused(400, 'The request target is not a parsable URL.')
  }
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    throw new Refused(400, 'The request path carries malformed percent-encoding.')
  }
}

/**
 * Re-emit an already-consumed request body as a fresh readable for a downstream
 * handler that reads the stream itself (board.ts's action handler). Method, url and
 * headers ride along; only the data events are replayed.
 */
function replayRequest(req: http.IncomingMessage, raw: Buffer): http.IncomingMessage {
  const replay = Readable.from(raw.length > 0 ? [raw] : []) as unknown as http.IncomingMessage
  replay.method = req.method
  replay.url = req.url
  replay.headers = req.headers
  return replay
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) })
  res.end(payload)
}

const NO_CONTROL_ERROR =
  'The request carries no valid operator token. Control endpoints take one as the `op` query parameter or an Authorization bearer header; the board key alone is the view tier.'

const SESSION_ROUTE = /^\/v1\/sessions\/([^/]+)\/(transcript|stream)$/

/**
 * POST routes outside the `/v1/hooks/` prefix that the clone gate also runs for. Both are
 * things a participating CHECKOUT does — `switchboard task` and `switchboard profile` —
 * and both are writers to HubState, which is the whole reason the gate exists: /v1/tasks
 * creates a task and an activity entry, and /v1/profile upserts a TeamMemberProfile whose
 * `owns[]` decides where hub_request_help routes. They were unauthenticated because they
 * predate docs/AUTH.md, not because either is a read.
 *
 * The clone token is the right credential rather than the operator token: neither action
 * reaches into anyone's machine, and requiring a per-human operator token to file a task
 * would put the room's own board behind the credential that drives agents.
 */
const CLONE_GATED = new Set(['/v1/tasks', '/v1/profile'])

/**
 * The board-actions triage (docs/MULTIPLAYER.md §5): resync and note stay view-tier
 * and pass through to board.ts untouched; REVERT rewrites the live branch, so it is
 * control-gated HERE and handled with the operator's name attached. The body has to
 * be read to know which kind arrived, so pass-through replays it.
 */
async function handleBoardActions(
  deps: ServerDeps,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
): Promise<void> {
  const raw = await readRaw(req)
  const body = parseBody(raw) as { kind?: string; taskId?: string; reason?: string }
  if (body.kind !== 'revert') {
    if (deps.boardHandle?.(replayRequest(req, raw), res, url)) return
    return json(res, 404, { error: 'not_found' })
  }
  const operator = deps.control ? resolveTiers(url, req.headers, deps.control).operator : null
  if (!operator) {
    return json(res, 401, {
      ok: false,
      error: `A revert rewrites the live branch, which is a control action. ${NO_CONTROL_ERROR}`,
    })
  }
  if (!deps.boardRevert) return json(res, 404, { error: 'not_found' })
  if (!nonEmpty(body.taskId)) return json(res, 400, { ok: false, error: 'A revert action carries a taskId.' })
  if (!nonEmpty(body.reason)) {
    return json(res, 400, { ok: false, error: 'A revert action carries a non-empty reason.' })
  }
  // Same outcome mapping as board.ts's original handler: a revert that did not land
  // ('error': bad task / git failure; 'red': the gate held it) is never a silent ok.
  const result = await deps.boardRevert(body.taskId, body.reason.trim(), operator)
  if (result.result !== 'green') {
    return json(res, result.result === 'error' ? 409 : 200, {
      ok: false,
      error: result.reason ?? `The revert did not land: the build gate result was ${result.result}.`,
    })
  }
  return json(res, 200, { ok: true })
}

export function createServer(deps: ServerDeps): http.Server {
  return http.createServer(async (req, res) => {
    // A peer that hangs up mid-response surfaces here; unlistened, it is an exception.
    res.on('error', () => res.destroy())
    try {
      const url = requestUrl(req)
      if (url.pathname === '/healthz') return json(res, 200, deps.health())

      if (url.pathname === '/v1/mcp' && deps.mcpHandle) {
        await deps.mcpHandle(req, res, url)
        return
      }

      if (url.pathname === '/v1/board/actions' && req.method === 'POST') {
        await handleBoardActions(deps, req, res, url)
        return
      }

      if (deps.boardHandle?.(req, res, url)) return

      if (req.method === 'GET') {
        // The control-tier read surface. Every route here resolves the tier the same
        // way (tiers.ts) and answers 401 with the same statement of what was missing.
        if (url.pathname === '/v1/ops/whoami') {
          if (!deps.control) return json(res, 404, { error: 'not_found' })
          const { operator } = resolveTiers(url, req.headers, deps.control)
          if (!operator) return json(res, 401, { ok: false, error: NO_CONTROL_ERROR })
          return json(res, 200, { operator })
        }
        if (url.pathname === '/v1/enrolments') {
          if (!deps.control || !deps.enrolments) return json(res, 404, { error: 'not_found' })
          const { operator } = resolveTiers(url, req.headers, deps.control)
          if (!operator) return json(res, 401, { ok: false, error: NO_CONTROL_ERROR })
          return json(res, 200, { enrolments: deps.enrolments.list() })
        }
        if (url.pathname === '/v1/board/replay') {
          if (!deps.control || !deps.replay) return json(res, 404, { error: 'not_found' })
          const { operator } = resolveTiers(url, req.headers, deps.control)
          if (!operator) return json(res, 401, { ok: false, error: NO_CONTROL_ERROR })
          const atRaw = url.searchParams.get('at')
          // '' probes bounds like an absent param — Number('') is 0, and a slice at
          // epoch 0 (an empty room) is a confusing answer to a malformed link.
          const at = atRaw === null || atRaw === '' ? null : Number(atRaw)
          if (at !== null && !Number.isFinite(at)) {
            return json(res, 400, { ok: false, error: '`at` is epoch milliseconds.' })
          }
          const { status, payload } = await deps.replay(at)
          return json(res, status, payload)
        }
        const sessionRoute = SESSION_ROUTE.exec(url.pathname)
        if (sessionRoute) {
          const { control } = deps
          if (!control || !deps.transcripts) return json(res, 404, { error: 'not_found' })
          const allowed = (): boolean => resolveTiers(url, req.headers, control).operator !== null
          if (!allowed()) return json(res, 401, { ok: false, error: NO_CONTROL_ERROR })
          const sessionId = decodeSegment(sessionRoute[1] as string)
          if (sessionRoute[2] === 'transcript') {
            return json(res, 200, {
              sessionId,
              turns: deps.transcripts.ring(sessionId),
              ...(deps.sessionResumable ? { resumable: deps.sessionResumable(sessionId) } : {}),
            })
          }
          const after = url.searchParams.get('after')
          deps.transcripts.stream(sessionId, res, { allowed, after: after === null ? undefined : Number(after) })
          return
        }
      }

      if (req.method !== 'POST') return json(res, 404, { error: 'not_found' })
      // Cheap cross-origin guard for the endpoints a browser could otherwise reach with
      // a 'simple request': a fetch can only send application/json after a CORS
      // preflight, which nothing here answers.
      //
      // /v1/hooks/* stays EXEMPT, and now for a better reason than the old one. It was
      // exempt because Claude Code's native `http` hooks post with an undocumented
      // content-type (the live e2e proved rejecting them breaks the fast path). It is
      // exempt now because every hook request must carry an Authorization header, which
      // is itself a non-simple header: a cross-origin page cannot set it without a
      // preflight, and cannot read the clone token out of the clone's local.json to set
      // it with. The credential is the stronger guard and it subsumes this one, so
      // adding the content-type check back would refuse requests it has no reason to.
      if (!url.pathname.startsWith('/v1/hooks/')) {
        const contentType = String(req.headers['content-type'] ?? '')
        if (!contentType.toLowerCase().includes('application/json')) {
          return json(res, 415, {
            error: 'unsupported_media_type',
            detail: 'This endpoint accepts application/json bodies.',
          })
        }
      }
      let body = parseBody(await readRaw(req)) as never

      // The agent-surface gate (docs/AUTH.md): /v1/hooks/* plus the two CLONE_GATED
      // checkout routes above. It runs BEFORE dispatch so a refusal is side-effect-free by
      // construction: no handler runs, so no session is registered, no lease is taken, no
      // task is created and no activity line is written for a request that could not prove
      // which clone it is. A refusal is 401/403 with a factual body, and the CLI treats it
      // on the hook surface exactly like a network error — spec §21 fail-open is not
      // negotiable, so an unenrolled clone is ungated and invisible, never blocked. On
      // /v1/tasks and /v1/profile there is nothing to fail open FROM (no edit is in the
      // request's path); `switchboard task` and `switchboard profile` print the refusal.
      let cloneAuth: CloneAuth | null = null
      if (url.pathname.startsWith('/v1/hooks/') || CLONE_GATED.has(url.pathname)) {
        const gated = deps.cloneGate({
          bearer: bearerFrom(req.headers),
          body,
          // The §Compatibility exchange is offered at SessionStart alone: it rotates the
          // fingerprint every session key derives from, and SessionStart is the one
          // response that states the resulting key back in the same breath.
          allowLegacyUpgrade: url.pathname === '/v1/hooks/session-start',
        })
        if (!gated.ok) return json(res, gated.status, gated.payload)
        cloneAuth = gated.auth
        // From here on the body names the session and the clone the gate checked, and no other.
        body = gated.body as never
      }

      switch (url.pathname) {
        case '/v1/hooks/pre-tool-use':
          return json(res, 200, deps.hooks.preToolUse(body))
        case '/v1/hooks/user-prompt-submit':
          return json(res, 200, deps.hooks.userPromptSubmit(body))
        case '/v1/hooks/session-start':
          return json(res, 200, deps.hooks.sessionStart(body, cloneAuth))
        case '/v1/hooks/post-tool-use':
          return json(res, 200, deps.hooks.postToolUse(body))
        case '/v1/hooks/stop':
          return json(res, 200, deps.hooks.stop(body))
        case '/v1/hooks/heartbeat':
          return json(res, 200, deps.hooks.heartbeat(body))
        case '/v1/hooks/session-end':
          return json(res, 200, deps.hooks.sessionEnd(body))
        case '/v1/hooks/resumer':
          // The resident resumer's poll (docs/MULTIPLAYER.md §7). It is here, inside the
          // /v1/hooks/ prefix, so the clone gate above authenticated it before dispatch;
          // the handler reads the clone identity from `cloneAuth` and never from the
          // body. The body names no session, so the gate's session-ownership check was a
          // no-op — correct, because this request acts for a clone, not a session.
          return json(res, 200, deps.hooks.resumer(body, cloneAuth))
        case '/v1/hooks/transcript': {
          // The gate above already proved this clone owns the named session; the handler
          // re-checks the same binding through the same one comparison (transcripts.ts).
          if (!deps.transcripts) return json(res, 404, { error: 'not_found' })
          const { status, payload } = deps.transcripts.write(body, cloneAuth)
          return json(res, status, payload)
        }
        case '/v1/enroll': {
          if (!deps.enrolments) return json(res, 404, { error: 'not_found' })
          const { status, payload } = deps.enrolments.enrol(body, { address: clientAddress(req) })
          return json(res, status, payload)
        }
        case '/v1/enrolments/revoke': {
          if (!deps.control || !deps.enrolments) return json(res, 404, { error: 'not_found' })
          const { operator } = resolveTiers(url, req.headers, deps.control)
          if (!operator) return json(res, 401, { ok: false, error: NO_CONTROL_ERROR })
          const cloneId = (body as { cloneId?: unknown }).cloneId
          if (!nonEmpty(cloneId)) {
            return json(res, 400, { ok: false, error: 'A revoke action carries a cloneId.' })
          }
          const { status, payload } = deps.enrolments.revoke(cloneId.trim(), operator)
          return json(res, status, payload)
        }
        case '/v1/profile': {
          const accepted = deps.hooks.profile(body)
          return json(res, accepted.ok === false ? 400 : 200, accepted)
        }
        case '/v1/tasks': {
          const created = deps.hooks.taskCreate(body)
          return json(res, created.ok ? 200 : 400, created)
        }
        case '/v1/ops': {
          if (!deps.ops || !deps.control) return json(res, 404, { error: 'not_found' })
          const { operator } = resolveTiers(url, req.headers, deps.control)
          if (!operator) return json(res, 401, { ok: false, error: NO_CONTROL_ERROR })
          const { status, payload } = handleOps(deps.ops, body as OpsBody, operator)
          return json(res, status, payload)
        }
        case '/v1/ops/prompt': {
          if (!deps.ops || !deps.control) return json(res, 404, { error: 'not_found' })
          const { operator } = resolveTiers(url, req.headers, deps.control)
          if (!operator) return json(res, 401, { ok: false, error: NO_CONTROL_ERROR })
          const prompt = body as PromptBody
          if (!nonEmpty(prompt.sessionId)) {
            return json(res, 400, { ok: false, error: 'A prompt carries a sessionId.' })
          }
          if (!nonEmpty(prompt.text)) {
            return json(res, 400, { ok: false, error: 'A prompt carries non-empty text.' })
          }
          const result = deps.ops.queuePrompt({ sessionId: prompt.sessionId, text: prompt.text, operator })
          return json(res, result.ok ? 200 : 409, result)
        }
        case '/v1/control/conductor': {
          // Pause/resume dispatch. Control tier: turning the room's task queue into
          // prompts steers agents, which is exactly the line the operator token draws.
          // The operator name comes from the CREDENTIAL; the body carries only the wish.
          if (!deps.ops?.conductorSet || !deps.control) return json(res, 404, { error: 'not_found' })
          const { operator } = resolveTiers(url, req.headers, deps.control)
          if (!operator) return json(res, 401, { ok: false, error: NO_CONTROL_ERROR })
          const wish = body as { enabled?: unknown }
          if (typeof wish.enabled !== 'boolean') {
            return json(res, 400, { ok: false, error: 'The body carries {enabled: boolean}.' })
          }
          const result = deps.ops.conductorSet({ enabled: wish.enabled, operator })
          return json(res, result.ok ? 200 : 409, result)
        }
        case '/v1/ops/resume/cancel': {
          // Control tier, like every other action that reaches into someone's machine.
          // No `reason` is required here, unlike /v1/ops: force-release and cancel_task
          // take scope or work away from a session that did nothing wrong, and the feed
          // quotes the reason back to it. A cancel stops a run this same operator surface
          // started, and the attribution is the record.
          if (!deps.ops || !deps.control) return json(res, 404, { error: 'not_found' })
          const { operator } = resolveTiers(url, req.headers, deps.control)
          if (!operator) return json(res, 401, { ok: false, error: NO_CONTROL_ERROR })
          const cancel = body as { sessionId?: unknown }
          if (!nonEmpty(cancel.sessionId)) {
            return json(res, 400, { ok: false, error: 'A resume cancel carries a sessionId.' })
          }
          const result = deps.ops.cancelResume({ sessionId: cancel.sessionId.trim(), operator })
          return json(res, result.ok ? 200 : 409, result)
        }
        default:
          return json(res, 404, { error: 'not_found' })
      }
    } catch (err) {
      // A hook endpoint that throws must still answer fast — the platform fails open
      // on non-2xx, which is the §21 posture, but a clean 500 beats a hang.
      //
      // Answering can throw too (a socket already gone), and an async handler that rejects
      // takes the process down, so the last resort is to drop the connection.
      try {
        if (res.headersSent) res.end()
        else if (err instanceof Refused) json(res, err.status, { ok: false, error: err.message })
        else json(res, 500, { error: 'internal', detail: String(err).slice(0, 200) })
      } catch {
        res.destroy()
      }
    }
  })
}
