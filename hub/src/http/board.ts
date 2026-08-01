// Board serving (spec §24, ARCHITECTURE §9): static SPA bundle, the SSE snapshot
// stream, and the three human actions — all gated by the capability key printed at
// hub start, through the ONE shared comparison in ./capability.ts. Snapshots are
// sanitized: machine tokens, slow-path caches and the git remote URL never leave
// the process. Transcripts never appear here at all — the per-session rings live
// outside HubState (../transcripts.ts) and are served only to the control tier.
// Of the three actions, revert alone moved to the control tier (MULTIPLAYER §5);
// resync and note remain view-tier, so a room can still nudge without a token.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { HubState, Session } from '../types.ts'
import type { Store } from '../state.ts'
import { capabilityKeyMatches } from './capability.ts'

/** First existing candidate wins; none existing falls back to the first (503s per file). */
export function firstExistingDir(candidates: string[]): string {
  return candidates.find((dir) => fs.existsSync(dir)) ?? (candidates[0] as string)
}

// Two layouts serve the board: running from source (hub/src/http → hub/board/dist)
// and the esbuild bundle (hub/dist/switchboard-hub.mjs → hub/dist/board, copied
// there by scripts/build.mjs). Resolving against both keeps the documented
// `node dist/switchboard-hub.mjs start` path from serving a dead board.
const HERE = path.dirname(fileURLToPath(import.meta.url))
const DIST_DIR = firstExistingDir([
  path.resolve(HERE, '../../board/dist'), // source layout
  path.resolve(HERE, 'board'), // bundle layout
])
const SNAPSHOT_THROTTLE_MS = 250
const HEARTBEAT_MS = 15_000
const MAX_ACTION_BODY = 64 * 1024

/**
 * The repo facts the board is allowed to see. `remote` is deliberately absent: the
 * hub holds push access to the live branch, and ARCHITECTURE §6 names the ordinary
 * deployment as "a fine-grained deploy token or the operator's own credentials" —
 * i.e. `--repo https://<token>@github.com/org/repo.git`. That string is a credential,
 * and every SSE frame goes to whoever holds a paste-able `#k=` link on a projector.
 * The board renders `name` and `liveBranch` and nothing else, so nothing is lost.
 */
export type BoardRepo = Pick<HubState['repo'], 'name' | 'baseBranch' | 'liveBranch'>

/**
 * A session as the board sees it: everything except its key binding. `keyBinding.tokenFp`
 * is not on its own a credential — deriving a session key from it also needs the hub's
 * `session.key` secret, which never leaves the process — but it is a stable per-clone
 * value, so shipping it to every holder of a projector link hands out the map of which
 * sessions share a checkout. Nothing in the board renders it, and the epoch beside it is
 * only meaningful together with it, so the whole binding stays behind.
 */
export type BoardSession = Omit<Session, 'keyBinding'>

/**
 * What the board is allowed to see: HubState minus credentials and model caches. This is
 * also the board's entire data supply — the node graph, every panel and every hover card
 * derive from these fields alone, so a field the graph needs is added to HubState rather
 * than computed here.
 */
export type BoardSnapshot = Omit<HubState, 'machineTokens' | 'caches' | 'repo' | 'sessions'> & {
  repo: BoardRepo
  sessions: Record<string, BoardSession>
}

/** One SSE `snapshot` frame: `at` is the hub clock the client animates TTLs against. */
export type SnapshotFrame = { at: number; snapshot: BoardSnapshot }

/**
 * The one redaction of `repo`, exported so every consumer that ships repo facts
 * outward — the SSE stream here and `hub_get_board` in index.ts — shares it rather
 * than each remembering to drop the same field.
 */
export function sanitizeRepo(repo: HubState['repo']): BoardRepo {
  return { name: repo.name, baseBranch: repo.baseBranch, liveBranch: repo.liveBranch }
}

/** The one redaction of a session, by rest-destructure so a renamed field cannot slip past. */
export function sanitizeSession(session: Session): BoardSession {
  const { keyBinding: _keyBinding, ...visible } = session
  return visible
}

// Omission is by rest-destructure, not an allow-list, so a new HubState field reaches the
// board automatically; board.test.ts asserts the resulting key set both ways. `repo` and
// `sessions` are the two fields re-narrowed rather than passed through, because each
// carries one member that is a secret-adjacent value rather than state (see BoardRepo and
// BoardSession).
export function sanitizeForBoard(state: HubState): BoardSnapshot {
  const { machineTokens: _machineTokens, caches: _caches, repo, sessions, ...visible } = state
  const boardSessions: Record<string, BoardSession> = {}
  for (const [id, session] of Object.entries(sessions)) boardSessions[id] = sanitizeSession(session)
  return { ...visible, repo: sanitizeRepo(repo), sessions: boardSessions }
}

export type BoardActionBody = {
  kind: 'resync' | 'revert' | 'note'
  sessionId?: string
  taskId?: string
  reason?: string
  text?: string
  toSessionId?: string
}

export type BoardDeps = {
  store: Store
  boardKey: string
  /**
   * Constant-time operator-token check (operators.ts): the operator's name for a valid
   * token, null otherwise. Revert moved from the board key to the control tier
   * (MULTIPLAYER §5) — it rewrites the live branch, and the board key is readable off a
   * projector. Optional so the board routes stand alone until index.ts wires the
   * operator registry in; while absent, revert keeps its original view-tier behavior.
   */
  verifyOperator?: (opToken: string) => string | null
  actions: {
    resync: (sessionId: string) => Promise<void>
    /** Returns the sync engine's outcome; anything but 'green' is surfaced as ok:false. */
    revert: (taskId: string, reason: string) => Promise<{ result: string; reason?: string }>
    note: (text: string, toSessionId?: string) => void
  }
}

const STATIC_FILES: Record<string, { file: string; type: string }> = {
  '/board': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/board/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/board/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/board/board.css': { file: 'board.css', type: 'text/css; charset=utf-8' },
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

function sendPlain(res: ServerResponse, status: number, text: string): void {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' })
  res.end(text)
}

function isNonEmpty(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0
}

function readBody(req: IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error(`request body exceeds ${limit} bytes`))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

export function createBoardRoutes(deps: BoardDeps): {
  handle(req: IncomingMessage, res: ServerResponse, url: URL): boolean
} {
  const serveStatic = (res: ServerResponse, entry: { file: string; type: string }): void => {
    let content: Buffer
    try {
      content = fs.readFileSync(path.join(DIST_DIR, entry.file))
    } catch {
      sendPlain(res, 503, 'The board bundle is not built. scripts/build-board.mjs produces board/dist.')
      return
    }
    res.writeHead(200, { 'content-type': entry.type, 'cache-control': 'no-cache' })
    res.end(content)
  }

  const handleStream = (res: ServerResponse): void => {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    const send = (): void => {
      if (res.writableEnded) return
      const frame: SnapshotFrame = { at: Date.now(), snapshot: sanitizeForBoard(deps.store.state) }
      res.write(`event: snapshot\ndata: ${JSON.stringify(frame)}\n\n`)
    }
    send()

    // 250ms trailing throttle: the first rev change schedules one send; further
    // changes inside the window coalesce into that same frame.
    let pending: NodeJS.Timeout | null = null
    const unsubscribe = deps.store.subscribe(() => {
      if (pending) return
      pending = setTimeout(() => {
        pending = null
        send()
      }, SNAPSHOT_THROTTLE_MS)
    })
    const heartbeat = setInterval(() => {
      if (!res.writableEnded) res.write(`: hb\n\n`)
    }, HEARTBEAT_MS)

    let cleaned = false
    const cleanup = (): void => {
      if (cleaned) return
      cleaned = true
      unsubscribe()
      clearInterval(heartbeat)
      if (pending) clearTimeout(pending)
    }
    res.on('close', cleanup)
    res.on('error', cleanup)
  }

  const handleAction = async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> => {
    let body: BoardActionBody
    try {
      body = JSON.parse(await readBody(req, MAX_ACTION_BODY)) as BoardActionBody
    } catch {
      sendJson(res, 400, { ok: false, error: 'The request body is not parsable JSON.' })
      return
    }
    try {
      switch (body.kind) {
        case 'resync': {
          if (!isNonEmpty(body.sessionId)) {
            sendJson(res, 400, { ok: false, error: 'A resync action carries a sessionId.' })
            return
          }
          await deps.actions.resync(body.sessionId)
          break
        }
        case 'revert': {
          if (!isNonEmpty(body.taskId)) {
            sendJson(res, 400, { ok: false, error: 'A revert action carries a taskId.' })
            return
          }
          if (!isNonEmpty(body.reason)) {
            sendJson(res, 400, { ok: false, error: 'A revert action carries a non-empty reason.' })
            return
          }
          // Revert requires control once the operator registry is wired (MULTIPLAYER §5):
          // the board key on a projector must not be enough to rewrite the live branch.
          if (deps.verifyOperator) {
            const op = url.searchParams.get('op') ?? ''
            if (op === '' || deps.verifyOperator(op) === null) {
              sendJson(res, 401, {
                ok: false,
                error: 'A revert action requires a valid operator token (`&op=` in the board URL).',
              })
              return
            }
          }
          // A revert that did not land is not a success: performRevert answers
          // 'error' (bad task, not-done task, fetch/push failure) or 'red' (the
          // build gate held it, with its own notices already queued) — both reach
          // the operator as ok:false instead of a silent no-op.
          const result = await deps.actions.revert(body.taskId, body.reason.trim())
          if (result.result !== 'green') {
            sendJson(res, result.result === 'error' ? 409 : 200, {
              ok: false,
              error: result.reason ?? `The revert did not land: the build gate result was ${result.result}.`,
            })
            return
          }
          break
        }
        case 'note': {
          if (!isNonEmpty(body.text)) {
            sendJson(res, 400, { ok: false, error: 'A note action carries non-empty text.' })
            return
          }
          deps.actions.note(body.text.trim(), isNonEmpty(body.toSessionId) ? body.toSessionId : undefined)
          break
        }
        default: {
          sendJson(res, 400, { ok: false, error: 'Action kinds are resync, revert, and note.' })
          return
        }
      }
      sendJson(res, 200, { ok: true })
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) })
    }
  }

  return {
    handle(req: IncomingMessage, res: ServerResponse, url: URL): boolean {
      const staticEntry = STATIC_FILES[url.pathname]
      if (staticEntry) {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          sendPlain(res, 405, 'This path serves the board bundle over GET.')
          return true
        }
        serveStatic(res, staticEntry)
        return true
      }

      if (url.pathname === '/v1/board/stream') {
        if (req.method !== 'GET') {
          sendPlain(res, 405, 'The board stream is served over GET.')
          return true
        }
        if (!capabilityKeyMatches(url, deps.boardKey)) {
          sendPlain(res, 401, 'The provided key does not match this hub board key.')
          return true
        }
        handleStream(res)
        return true
      }

      if (url.pathname === '/v1/board/actions') {
        if (req.method !== 'POST') {
          sendPlain(res, 405, 'Board actions are accepted over POST.')
          return true
        }
        if (!capabilityKeyMatches(url, deps.boardKey)) {
          sendPlain(res, 401, 'The provided key does not match this hub board key.')
          return true
        }
        void handleAction(req, res, url)
        return true
      }

      return false
    },
  }
}
