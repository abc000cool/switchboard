// Plain node:http server + hand router. The fast path lives behind this, so there is
// no framework in the way: read body, dispatch, write JSON.

import http from 'node:http'
import type { createHookHandlers } from './hooks.ts'

/** What /healthz answers: readiness the hub established at startup plus two live counters. */
export type HubHealth = {
  /** True only when the clone and the live branch are both established. */
  ok: boolean
  clone: boolean
  liveBranch: string | null
  /** Sessions the hub currently tracks as live (gone sessions excluded). */
  sessions: number
  rev: number
}

export type ServerDeps = {
  hooks: ReturnType<typeof createHookHandlers>
  /** Readiness reporter. Reads cached state only — /healthz never touches git. */
  health: () => HubHealth
  /** Streamable HTTP MCP endpoint handler (all methods on /v1/mcp). */
  mcpHandle?: (req: http.IncomingMessage, res: http.ServerResponse, url: URL) => Promise<void>
  /** Board static + SSE + actions; returns false when the url is not board-related. */
  boardHandle?: (req: http.IncomingMessage, res: http.ServerResponse, url: URL) => boolean
}

const MAX_BODY = 1 * 1024 * 1024

function readBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve) => {
    let size = 0
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size <= MAX_BODY) chunks.push(c)
    })
    req.on('end', () => {
      if (size === 0 || size > MAX_BODY) return resolve({})
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        resolve({})
      }
    })
    req.on('error', () => resolve({}))
  })
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) })
  res.end(payload)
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

      if (deps.boardHandle?.(req, res, url)) return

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
      const body = (await readBody(req)) as never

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
        case '/v1/profile':
          return json(res, 200, deps.hooks.profile(body))
        case '/v1/tasks': {
          const created = deps.hooks.taskCreate(body)
          return json(res, created.ok ? 200 : 400, created)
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
