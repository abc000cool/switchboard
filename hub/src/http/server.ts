// Plain node:http server + hand router. The fast path lives behind this, so there is
// no framework in the way: read body, dispatch, write JSON.
//
// Two request tiers exist on the human surface (docs/MULTIPLAYER.md §1, resolved by
// ./tiers.ts): VIEW (board key) watches; CONTROL (operator token) additionally reads
// transcripts, sends prompts, and uses force-release / cancel / revert. Every control
// action is attributed to the verified operator by name.

import http from 'node:http'
import { Readable } from 'node:stream'
import type { FastPathLatency } from '../types.ts'
import type { TranscriptStore, TranscriptWriteBody } from '../transcripts.ts'
import { resolveTiers, type ControlDeps } from './tiers.ts'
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
}

/** Transcript surface (transcripts.ts): clone-token-gated write, control-tier reads. */
export type TranscriptDeps = {
  write: (body: TranscriptWriteBody) => { status: number; payload: Record<string, unknown> }
  ring: TranscriptStore['ring']
  stream: (sessionId: string, res: http.ServerResponse, after?: number) => void
}

export type ServerDeps = {
  hooks: ReturnType<typeof createHookHandlers>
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

/** Both actions require a reason: the activity feed and the notices quote it verbatim. */
export function handleOps(
  ops: OpsDeps,
  body: OpsBody,
  operator: string,
): { status: number; payload: OpsResponse } {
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

function readRaw(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve) => {
    let size = 0
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size <= MAX_BODY) chunks.push(c)
    })
    req.on('end', () => {
      if (size === 0 || size > MAX_BODY) return resolve(Buffer.alloc(0))
      resolve(Buffer.concat(chunks))
    })
    req.on('error', () => resolve(Buffer.alloc(0)))
  })
}

function parseBody(raw: Buffer): unknown {
  if (raw.length === 0) return {}
  try {
    return JSON.parse(raw.toString('utf8'))
  } catch {
    return {}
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
    const url = new URL(req.url ?? '/', 'http://internal')
    try {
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
        const sessionRoute = SESSION_ROUTE.exec(url.pathname)
        if (sessionRoute) {
          if (!deps.control || !deps.transcripts) return json(res, 404, { error: 'not_found' })
          const { operator } = resolveTiers(url, req.headers, deps.control)
          if (!operator) return json(res, 401, { ok: false, error: NO_CONTROL_ERROR })
          const sessionId = decodeURIComponent(sessionRoute[1] as string)
          if (sessionRoute[2] === 'transcript') {
            return json(res, 200, { sessionId, turns: deps.transcripts.ring(sessionId) })
          }
          const after = url.searchParams.get('after')
          deps.transcripts.stream(sessionId, res, after === null ? undefined : Number(after))
          return
        }
      }

      if (req.method !== 'POST') return json(res, 404, { error: 'not_found' })
      // Cheap cross-origin guard for the unauthenticated non-hook endpoints: a browser
      // fetch can only send application/json after a CORS preflight (which nothing
      // here answers), so requiring it shuts the 'simple request' CSRF door.
      // /v1/hooks/* is EXEMPT: Claude Code's native `http` hooks post with an
      // undocumented content-type (the live e2e proved rejecting them breaks the
      // fast path), and the hook surface is fail-open LAN-trust by design (§21).
      if (!url.pathname.startsWith('/v1/hooks/')) {
        const contentType = String(req.headers['content-type'] ?? '')
        if (!contentType.toLowerCase().includes('application/json')) {
          return json(res, 415, { error: 'unsupported_media_type', detail: 'This endpoint accepts application/json bodies.' })
        }
      }
      const body = parseBody(await readRaw(req)) as never

      switch (url.pathname) {
        case '/v1/hooks/pre-tool-use':
          return json(res, 200, deps.hooks.preToolUse(body))
        case '/v1/hooks/user-prompt-submit':
          return json(res, 200, deps.hooks.userPromptSubmit(body))
        case '/v1/hooks/session-start':
          return json(res, 200, deps.hooks.sessionStart(body))
        case '/v1/hooks/post-tool-use':
          return json(res, 200, deps.hooks.postToolUse(body))
        case '/v1/hooks/stop':
          return json(res, 200, deps.hooks.stop(body))
        case '/v1/hooks/heartbeat':
          return json(res, 200, deps.hooks.heartbeat(body))
        case '/v1/hooks/session-end':
          return json(res, 200, deps.hooks.sessionEnd(body))
        case '/v1/hooks/transcript': {
          // Authenticated inside the handler by the clone's machine token — the same
          // binding SessionStart proves (transcripts.ts); no tier is involved.
          if (!deps.transcripts) return json(res, 404, { error: 'not_found' })
          const { status, payload } = deps.transcripts.write(body)
          return json(res, status, payload)
        }
        case '/v1/profile':
          return json(res, 200, deps.hooks.profile(body))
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
        default:
          return json(res, 404, { error: 'not_found' })
      }
    } catch (err) {
      // A hook endpoint that throws must still answer fast — the platform fails open
      // on non-2xx, which is the §21 posture, but a clean 500 beats a hang.
      if (!res.headersSent) json(res, 500, { error: 'internal', detail: String(err).slice(0, 200) })
      else res.end()
    }
  })
}
