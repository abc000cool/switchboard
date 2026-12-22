// Board serving (spec §24, ARCHITECTURE §9): static SPA bundle, the SSE snapshot
// stream, and the three human actions — all gated by the capability key printed at
// hub start, through the ONE shared comparison in ./capability.ts. Snapshots are
// sanitized: machine tokens, slow-path caches and the git remote URL never leave
// the process. Transcripts never appear here at all — the per-session rings live
// outside HubState (../transcripts.ts) and are served only to the control tier. What
// people told their agents is in HubState, and reaches the control tier alone too
// (withholdWords).
// Of the three actions, revert alone moved to the control tier (MULTIPLAYER §5);
// resync and note remain view-tier, so a room can still nudge without a token.

import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { HubState, ScopeLease, Session } from '../types.ts'
import type { Store } from '../state.ts'
import { dict } from '../maps.ts'
import { capabilityKeyMatches } from './capability.ts'
import { operatorTokenFrom } from './tiers.ts'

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
/** Exported so board.test.ts asserts the rate ceiling against the window, not a copy of it. */
export const SNAPSHOT_THROTTLE_MS = 250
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
export type BoardSession = Omit<Session, 'keyBinding' | 'branchClaim'>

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
  const { keyBinding: _keyBinding, branchClaim: _branchClaim, ...visible } = session
  return visible
}

// Omission is by rest-destructure, not an allow-list, so a new HubState field reaches the
// board automatically; board.test.ts asserts the resulting key set both ways. `repo` and
// `sessions` are the two fields re-narrowed rather than passed through, because each
// carries one member that is a secret-adjacent value rather than state (see BoardRepo and
// BoardSession).
export function sanitizeForBoard(state: HubState): BoardSnapshot {
  const { machineTokens: _machineTokens, caches: _caches, repo, sessions, ...visible } = state
  const boardSessions = dict<BoardSession>()
  for (const [id, session] of Object.entries(sessions)) boardSessions[id] = sanitizeSession(session)
  return { ...visible, repo: sanitizeRepo(repo), sessions: boardSessions }
}

/** Earlier versions quoted the prompt in the feed line, and those lines are still in the log. */
const QUOTED_PROMPT = /^((?:Operator .+? sent a prompt to|The conductor dispatched a task to) .+?'s session): ".*$/s
/**
 * messages.ts resumeOutcomeLine: the outcome, then what earlier versions put after it, the
 * daemon's own words about the run, which can be the last thing the agent printed.
 */
const RESUME_OUTCOME =
  /^(The resume of .+? with operator .+?'s prompt (?:started|finished|did not complete|stopped(?:, cancelled by operator [\w.-]+?)?)\.)(?: (.*))?$/s
/** All that may follow it on a view link: what the hub itself puts there. */
const HUB_SENTENCES = [
  // messages.ts resumeCancelUnanswered
  /(?:Operator [\w.-]+'s cancel|The cancel) of the resume of [^\n]+? was never collected: the resident switchboard serve daemon on [^\n]+? stopped beating with this hub before its next poll took the cancel, so whether the run stopped is not something this hub observed\./,
  /Exit code -?\d+\./,
  /The resumed run reported session id [\w-]+; its history is a separate row on this board\./,
]
const RESUME_FACTS = new RegExp('^(?:(?:' + HUB_SENTENCES.map((s) => s.source).join('|') + ')(?: |$))+$')
/** slowpath/strings.ts adjudicationVerdict: the verdict, then both sessions' intents. */
const QUOTED_INTENTS =
  /^(Adjudication of the collision on .+?: the two workstreams are (?:incompatible|co-located, not conflicting)\.).*$/s

function withholdFeedWords(text: string): string {
  return text
    .replace(QUOTED_PROMPT, '$1.')
    .replace(RESUME_OUTCOME, (line, outcome: string, rest?: string) =>
      rest === undefined || RESUME_FACTS.test(rest) ? line : outcome,
    )
}

/**
 * The snapshot for a connection with the board key alone: everything the graph and the
 * panels draw with, without the words anyone typed to an agent. Those are the operator
 * prompts, and each session's recorded intent, which is the opening of what its person
 * asked for (sessions.ts capturePrompt), or of the operator's prompt when a resumed run
 * was started with one. An intent is copied onto leases, denials and verdict notices, so
 * it is withheld there as well.
 *
 * Notices addressed to a session are blanked whole. The board draws conflict edges from
 * their kind and ids and lists only the dashboard's own copies.
 */
export function withholdWords(snapshot: BoardSnapshot): BoardSnapshot {
  const sessions = dict<BoardSession>()
  for (const [id, s] of Object.entries(snapshot.sessions)) sessions[id] = { ...s, lastPrompt: '' }
  const leases = dict<ScopeLease>()
  for (const [id, lease] of Object.entries(snapshot.leases)) {
    // A lease taken with a task carries the task's title, which the board shows anyway.
    const title = lease.taskId ? snapshot.tasks[lease.taskId]?.title : undefined
    leases[id] = lease.intent === title ? lease : { ...lease, intent: '' }
  }
  return {
    ...snapshot,
    sessions,
    leases,
    denials: snapshot.denials.map((d) => ({ ...d, deniedIntent: '', holderIntent: '' })),
    prompts: snapshot.prompts.map(({ resume, ...p }) => {
      if (!resume) return { ...p, text: '' }
      const { detail: _detail, ...state } = resume
      return { ...p, text: '', resume: state }
    }),
    activity: snapshot.activity.map((e) => ({ ...e, text: withholdFeedWords(e.text) })),
    notices: snapshot.notices.map((n) => ({
      ...n,
      message: n.toSessionId === 'dashboard' ? n.message.replace(QUOTED_INTENTS, '$1') : '',
    })),
  }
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
   * projector. The stream asks it too, on every frame, for whether this connection gets
   * the words people typed (withholdWords). Optional so the board routes stand alone;
   * while absent, revert keeps its original view-tier behavior and no stream gets them.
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
    req.on('close', () => reject(new Error('the request ended before its body did')))
  })
}

export function createBoardRoutes(deps: BoardDeps): {
  handle(req: IncomingMessage, res: ServerResponse, url: URL): boolean
} {
  // Compressing the bundle per request would cost ~20ms of CPU on every projector reload,
  // so each file is gzipped once and held. The cache key is the hash of the bytes just
  // read, never mtime or size: `npm run build:board` rewrites app.js in place, and a
  // long-running hub that trusted a timestamp would serve the previous bundle from here.
  // Re-reading and re-hashing on each request is what makes that impossible; it is
  // sub-millisecond on a 210KB file, and the compression it guards is not.
  type StaticAsset = { raw: Buffer; gzip: Buffer; etag: string; gzipEtag: string }
  const assets = new Map<string, StaticAsset>()
  const loadStatic = (file: string): StaticAsset | null => {
    let raw: Buffer
    try {
      raw = fs.readFileSync(path.join(DIST_DIR, file))
    } catch {
      return null
    }
    const etag = `"${createHash('sha256').update(raw).digest('base64url')}"`
    const cached = assets.get(file)
    if (cached && cached.etag === etag) return cached
    // Separate tags per encoding (RFC 9110 §8.8.1: an ETag names a representation, and
    // the gzip and identity bodies are two). Vary alone would leave a shared cache free
    // to answer an identity request with the gzip entity it validated under one tag.
    const asset: StaticAsset = { raw, gzip: gzipSync(raw, { level: 9 }), etag, gzipEtag: `"${etag.slice(1, -1)}-gzip"` }
    assets.set(file, asset)
    return asset
  }

  const serveStatic = (req: IncomingMessage, res: ServerResponse, entry: { file: string; type: string }): void => {
    const asset = loadStatic(entry.file)
    if (!asset) {
      sendPlain(res, 503, 'The board bundle is not built. scripts/build-board.mjs produces board/dist.')
      return
    }
    const gzipped = /(^|,)\s*gzip\s*(;|,|$)/i.test(req.headers['accept-encoding'] ?? '')
    const etag = gzipped ? asset.gzipEtag : asset.etag
    // `no-cache` is revalidate-before-use, not don't-store: the browser keeps the body and
    // asks, so a rebuilt bundle is picked up on the next load and the unchanged one costs
    // a 304 instead of 210KB. A freshness lifetime (`max-age`, `immutable`) is what could
    // not be used here — these are fixed filenames, not content-hashed ones, so a cache
    // permitted to skip the ask would strand a projector on a dead bundle past a hub
    // restart with no way to tell it otherwise.
    const headers: Record<string, string> = { etag, 'cache-control': 'no-cache', vary: 'accept-encoding' }
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, headers)
      res.end()
      return
    }
    const body = gzipped ? asset.gzip : asset.raw
    res.writeHead(200, {
      ...headers,
      'content-type': entry.type,
      ...(gzipped ? { 'content-encoding': 'gzip' } : {}),
      'content-length': String(body.length),
    })
    res.end(body)
  }

  const handleStream = (req: IncomingMessage, res: ServerResponse, url: URL): void => {
    const opToken = operatorTokenFrom(url, req.headers)
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    let lastSentAt = 0
    // A reader that stops reading (a sleeping laptop, a stalled proxy) would otherwise have
    // every later frame held for it in this process. It keeps the one it is on, and gets
    // the newest once it has taken that.
    let behind = false
    const send = (): void => {
      if (res.writableEnded || res.destroyed) return
      behind = res.writableNeedDrain
      if (behind) return
      lastSentAt = Date.now()
      const snapshot = sanitizeForBoard(deps.store.state)
      // Asked per frame, not per connection: a revoked token stops working at once, and a
      // board tab can stay open for days.
      const control = opToken !== undefined && deps.verifyOperator?.(opToken) != null
      const frame: SnapshotFrame = { at: Date.now(), snapshot: control ? snapshot : withholdWords(snapshot) }
      res.write(`event: snapshot\ndata: ${JSON.stringify(frame)}\n\n`)
    }
    send()

    // 250ms leading-and-trailing throttle. The rate ceiling is the point of it — a burst
    // of hook traffic must not melt a projector — so the wait is measured from the last
    // send rather than from the change that asked for one, which is what keeps two frames
    // a full window apart no matter when a change lands inside it. A change on a
    // connection that has been quiet longer than that pays nothing. Every frame reads
    // state at write time, so a coalesced window collapses to the newest snapshot and
    // never replays an older one. The clamp is against a wall clock stepping backwards:
    // Date.now() is not monotonic, and without it a backwards step would stall the
    // stream for the size of the step.
    let pending: NodeJS.Timeout | null = null
    const unsubscribe = deps.store.subscribe(() => {
      if (pending) return
      const wait = Math.min(SNAPSHOT_THROTTLE_MS, SNAPSHOT_THROTTLE_MS - (Date.now() - lastSentAt))
      if (wait <= 0) {
        send()
        return
      }
      pending = setTimeout(() => {
        pending = null
        send()
      }, wait)
    })
    res.on('drain', () => {
      if (behind) send()
    })
    const heartbeat = setInterval(() => {
      if (!res.writableEnded && !res.destroyed && !res.writableNeedDrain) res.write(`: hb\n\n`)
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
      const parsed: unknown = JSON.parse(await readBody(req, MAX_ACTION_BODY))
      if (typeof parsed !== 'object' || parsed === null) throw new Error('not an object')
      body = parsed as BoardActionBody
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
      // Own keys only: `GET x:constructor` parses to the pathname `constructor`.
      const staticEntry = Object.hasOwn(STATIC_FILES, url.pathname) ? STATIC_FILES[url.pathname] : undefined
      if (staticEntry) {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          sendPlain(res, 405, 'This path serves the board bundle over GET.')
          return true
        }
        serveStatic(req, res, staticEntry)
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
        handleStream(req, res, url)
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
        handleAction(req, res, url).catch(() => res.destroy())
        return true
      }

      return false
    },
  }
}
