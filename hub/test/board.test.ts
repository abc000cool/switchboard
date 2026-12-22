// Board serving tests: sanitization (tokens/caches never leave the process),
// key gate on the SSE stream, snapshot frames on store mutation, action
// validation, and the esbuild bundle actually producing board/dist/app.js.
//
// Plus the graph model the board renders from: buildGraph is pure, so the node/edge
// mapping and the layout's determinism are asserted here rather than in a browser.

import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { Store, emptyState } from '../src/state.ts'
import { SNAPSHOT_THROTTLE_MS, createBoardRoutes, sanitizeForBoard } from '../src/http/board.ts'
import type { BoardDeps, BoardSnapshot, SnapshotFrame } from '../src/http/board.ts'
import type { Contract, DenialRecord, HubState, Notice, ScopeLease, Session, Task } from '../src/types.ts'
import {
  CONFLICT_WINDOW_MS,
  buildGraph,
  contractNodeId,
  neighborhood,
  pathNodeId,
  sessionNodeId,
  taskNodeId,
} from '../board/src/graph.ts'
import {
  ALPHA_MIN,
  DEFAULT_PHYSICS,
  boundsOf,
  coolAlpha,
  layoutFor,
  makeBody,
  pinnedCount,
  releaseAllPins,
  resolveOverlaps,
  seedPosition,
  stepLayout,
  type Body,
  type Layout,
  type Spring,
} from '../board/src/physics.ts'
import {
  HIT_RADIUS_K,
  NODE_ID_ATTR,
  NODE_SELECTOR,
  RELEASE_SLOP_PX,
  nodeIdFromTarget,
  releaseTargetId,
} from '../board/src/pointer.ts'
import {
  CARD_MARGIN,
  CARD_TOP_MARGIN,
  PATH_LABEL_ZOOM,
  placeCard,
  placeLabels,
  rectHitsDisc,
  rectsOverlap,
  type Disc,
} from '../board/src/labels.ts'
import {
  MAX_TROUBLES,
  PROGRESS_MARK,
  RECENT_DENIAL_MS,
  SEVERITY_MARK,
  ambientCount,
  crewFit,
  denialTally,
  denialsForSession,
  denialsOnPath,
  fastPathReadout,
  fmtMs,
  isAmbient,
  latestActivity,
  noticeMark,
  noticeRowClass,
  roomSummary,
} from '../board/src/readouts.ts'
import {
  CONTROL_HINT,
  TOOL_EXCERPT_CAP,
  TRANSCRIPT_RING,
  controlGate,
  elideMiddle,
  excerptText,
  mergeTurns,
  parseHashParams,
  promptDetailText,
  promptMark,
  promptStatusText,
  promptsFor,
  readOperatorName,
  readTurns,
  resumeCommand,
  resumeControlState,
  toolChip,
  type TranscriptTurn,
} from '../board/src/session.ts'
import type { OperatorPrompt } from '../src/types.ts'
import type { Graph, GraphNode } from '../board/src/graph.ts'

const HUB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SECRET_TOKEN = 'SECRET-MACHINE-TOKEN-a1b2c3'
const SECRET_CACHE = 'SECRET-CACHE-VALUE-x9y8'
const BOARD_KEY = 'k-good-board-key'

function makeStore(): Store {
  const store = new Store(
    emptyState({ name: 'demo', remote: 'file:///origin', baseBranch: 'main', liveBranch: 'switchboard/live' }),
    null,
  )
  // A legacy machine-token record can only reach state by REPLAY now (state.ts:
  // `machineToken.add` is replay-only, because the record holds a raw secret). The
  // sanitization assertions below need one in state, and this is the one road left to it.
  store.applyReplay({
    rev: 1,
    at: 1000,
    kind: 'machineToken.add',
    payload: { token: { token: SECRET_TOKEN, cloneId: 'clone-1', machine: 'mba', createdAt: 1000 } },
  })
  store.mutate('cache.set', { cache: 'adjudication', key: 'pair', value: SECRET_CACHE }, 1001)
  return store
}

type Harness = {
  store: Store
  base: string
  server: http.Server
  calls: { resync: string[]; revert: [string, string][]; note: [string, string | undefined][] }
  /** What the stubbed revert action answers next: a SyncResult shape, or an Error to throw. */
  revertResult: { value: { result: string; reason?: string } | Error }
  close: () => Promise<void>
}

function startHarness(opts?: { verifyOperator?: (opToken: string) => string | null }): Promise<Harness> {
  const store = makeStore()
  const calls: Harness['calls'] = { resync: [], revert: [], note: [] }
  const revertResult: Harness['revertResult'] = { value: { result: 'green' } }
  const deps: BoardDeps = {
    store,
    boardKey: BOARD_KEY,
    ...(opts?.verifyOperator ? { verifyOperator: opts.verifyOperator } : {}),
    actions: {
      resync: async (sessionId) => {
        calls.resync.push(sessionId)
      },
      revert: async (taskId, reason) => {
        calls.revert.push([taskId, reason])
        if (revertResult.value instanceof Error) throw revertResult.value
        return revertResult.value
      },
      note: (text, toSessionId) => {
        calls.note.push([text, toSessionId])
      },
    },
  }
  const routes = createBoardRoutes(deps)
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (!routes.handle(req, res, url)) {
      res.writeHead(404)
      res.end()
    }
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      resolve({
        store,
        base: `http://127.0.0.1:${port}`,
        server,
        calls,
        revertResult,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections()
            server.close(() => done())
          }),
      })
    })
  })
}

test('sanitizeForBoard omits machineTokens and caches entirely', () => {
  const store = makeStore()
  const serialized = JSON.stringify(sanitizeForBoard(store.state))
  assert.ok(!serialized.includes(SECRET_TOKEN), 'machine token leaked into board payload')
  assert.ok(!serialized.includes(SECRET_CACHE), 'cache value leaked into board payload')
  assert.ok(!serialized.includes('machineTokens'), 'machineTokens key present in board payload')
  assert.ok(!serialized.includes('caches'), 'caches key present in board payload')
  // The rest of the state still flows.
  assert.ok(serialized.includes('"rev"'))
  assert.ok(serialized.includes('switchboard/live'))
})

test('sanitizeForBoard exposes every HubState key except the two omitted ones', () => {
  // Guards the graph's data supply from both directions: a new HubState field reaches the
  // board automatically, and a new credential/cache field has to be omitted deliberately.
  const store = makeStore()
  const stateKeys = Object.keys(store.state).sort()
  const boardKeys = Object.keys(sanitizeForBoard(store.state)).sort()
  assert.deepEqual(
    boardKeys,
    stateKeys.filter((k) => k !== 'machineTokens' && k !== 'caches'),
  )
  assert.ok(
    stateKeys.includes('machineTokens') && stateKeys.includes('caches'),
    'omission targets vanished from HubState',
  )
})

test('stream 401s on a bad key with a plain body', async () => {
  const h = await startHarness()
  try {
    const res = await fetch(`${h.base}/v1/board/stream?k=wrong-key`)
    assert.equal(res.status, 401)
    assert.match(res.headers.get('content-type') ?? '', /text\/plain/)
    const body = await res.text()
    assert.ok(body.length > 0)
    assert.ok(!body.includes(SECRET_TOKEN))
  } finally {
    await h.close()
  }
})

test('actions 401 on a bad key and 400 on a revert without reason', async () => {
  const h = await startHarness()
  try {
    const bad = await fetch(`${h.base}/v1/board/actions?k=nope`, {
      method: 'POST',
      body: JSON.stringify({ kind: 'note', text: 'x' }),
    })
    assert.equal(bad.status, 401)

    const noReason = await fetch(`${h.base}/v1/board/actions?k=${BOARD_KEY}`, {
      method: 'POST',
      body: JSON.stringify({ kind: 'revert', taskId: 'T-01' }),
    })
    assert.equal(noReason.status, 400)
    assert.equal(h.calls.revert.length, 0)

    const blankReason = await fetch(`${h.base}/v1/board/actions?k=${BOARD_KEY}`, {
      method: 'POST',
      body: JSON.stringify({ kind: 'revert', taskId: 'T-01', reason: '   ' }),
    })
    assert.equal(blankReason.status, 400)
    assert.equal(h.calls.revert.length, 0)

    const ok = await fetch(`${h.base}/v1/board/actions?k=${BOARD_KEY}`, {
      method: 'POST',
      body: JSON.stringify({ kind: 'revert', taskId: 'T-01', reason: 'wrong contract shape' }),
    })
    assert.equal(ok.status, 200)
    assert.deepEqual(h.calls.revert, [['T-01', 'wrong contract shape']])

    const note = await fetch(`${h.base}/v1/board/actions?k=${BOARD_KEY}`, {
      method: 'POST',
      body: JSON.stringify({ kind: 'note', text: 'demo starts at 5' }),
    })
    assert.equal(note.status, 200)
    assert.deepEqual(h.calls.note, [['demo starts at 5', undefined]])

    const resync = await fetch(`${h.base}/v1/board/actions?k=${BOARD_KEY}`, {
      method: 'POST',
      body: JSON.stringify({ kind: 'resync', sessionId: 's-1' }),
    })
    assert.equal(resync.status, 200)
    assert.deepEqual(h.calls.resync, ['s-1'])
  } finally {
    await h.close()
  }
})

test('a revert that does not land answers ok:false with the engine reason, never a silent 200 ok:true', async () => {
  const h = await startHarness()
  const postRevert = (taskId: string) =>
    fetch(`${h.base}/v1/board/actions?k=${BOARD_KEY}`, {
      method: 'POST',
      body: JSON.stringify({ kind: 'revert', taskId, reason: 'agent is off the rails' }),
    })
  try {
    // 'error' (bogus/not-done task, fetch/push failure): 409 with the reason.
    h.revertResult.value = { result: 'error', reason: 'T-77 has no synced commits on switchboard/live' }
    const err = await postRevert('T-77')
    assert.equal(err.status, 409)
    const errBody = (await err.json()) as { ok: boolean; error?: string }
    assert.equal(errBody.ok, false)
    assert.equal(errBody.error, 'T-77 has no synced commits on switchboard/live')

    // 'red' (build gate held the revert; its own notices already queued): ok:false.
    h.revertResult.value = { result: 'red' }
    const red = await postRevert('T-01')
    assert.equal(red.status, 200)
    const redBody = (await red.json()) as { ok: boolean; error?: string }
    assert.equal(redBody.ok, false)
    assert.match(redBody.error ?? '', /did not land/)

    // A rejecting revert action still surfaces as a 500.
    h.revertResult.value = new Error('git exploded')
    const thrown = await postRevert('T-01')
    assert.equal(thrown.status, 500)
    const thrownBody = (await thrown.json()) as { ok: boolean; error?: string }
    assert.equal(thrownBody.ok, false)
    assert.equal(thrownBody.error, 'git exploded')

    // 'green' stays ok:true.
    h.revertResult.value = { result: 'green' }
    const ok = await postRevert('T-01')
    assert.equal(ok.status, 200)
    assert.deepEqual(await ok.json(), { ok: true })
  } finally {
    await h.close()
  }
})

test('revert requires a valid operator token once the operator registry is wired (MULTIPLAYER §5)', async () => {
  const h = await startHarness({ verifyOperator: (op) => (op === 'op-good' ? 'ansh' : null) })
  const revert = (query: string) =>
    fetch(`${h.base}/v1/board/actions?k=${BOARD_KEY}${query}`, {
      method: 'POST',
      body: JSON.stringify({ kind: 'revert', taskId: 'T-01', reason: 'wrong contract shape' }),
    })
  try {
    // The board key alone — a projector credential — can no longer rewrite the live branch.
    const bare = await revert('')
    assert.equal(bare.status, 401)
    const bareBody = (await bare.json()) as { ok: boolean; error?: string }
    assert.equal(bareBody.ok, false)
    assert.match(bareBody.error ?? '', /operator token/)
    assert.equal(h.calls.revert.length, 0)

    const forged = await revert('&op=op-forged')
    assert.equal(forged.status, 401)
    assert.equal(h.calls.revert.length, 0)

    const real = await revert('&op=op-good')
    assert.equal(real.status, 200)
    assert.deepEqual(await real.json(), { ok: true })
    assert.deepEqual(h.calls.revert, [['T-01', 'wrong contract shape']])

    // The other two originals stay view-tier: a room can still nudge without a token.
    const resync = await fetch(`${h.base}/v1/board/actions?k=${BOARD_KEY}`, {
      method: 'POST',
      body: JSON.stringify({ kind: 'resync', sessionId: 's-1' }),
    })
    assert.equal(resync.status, 200)
    const note = await fetch(`${h.base}/v1/board/actions?k=${BOARD_KEY}`, {
      method: 'POST',
      body: JSON.stringify({ kind: 'note', text: 'demo at 5' }),
    })
    assert.equal(note.status, 200)
  } finally {
    await h.close()
  }
})

test('SSE: snapshot on connect, another after a store mutation, never a token', async () => {
  const h = await startHarness()
  const frames: { at: number; snapshot: { rev: number; activity: { text: string }[] } }[] = []
  let raw = ''

  const req = http.get(`${h.base}/v1/board/stream?k=${BOARD_KEY}`)
  const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
    req.on('response', resolve)
    req.on('error', reject)
  })
  assert.equal(res.statusCode, 200)
  assert.match(res.headers['content-type'] ?? '', /text\/event-stream/)

  const waitFrames = (count: number, timeoutMs: number): Promise<void> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`timed out waiting for ${count} snapshot frames (got ${frames.length})`)),
        timeoutMs,
      )
      const pump = (chunk: Buffer): void => {
        raw += chunk.toString('utf8')
        let sep = raw.indexOf('\n\n')
        while (sep !== -1) {
          const block = raw.slice(0, sep)
          raw = raw.slice(sep + 2)
          const eventLine = block.split('\n').find((l) => l.startsWith('event: '))
          const dataLine = block.split('\n').find((l) => l.startsWith('data: '))
          if (eventLine === 'event: snapshot' && dataLine) {
            frames.push(JSON.parse(dataLine.slice('data: '.length)))
          }
          sep = raw.indexOf('\n\n')
        }
        if (frames.length >= count) {
          clearTimeout(timer)
          res.off('data', pump)
          resolve()
        }
      }
      res.on('data', pump)
    })

  try {
    await waitFrames(1, 2000)
    assert.equal(frames.length, 1)
    assert.ok(typeof frames[0]!.at === 'number')

    h.store.mutate('activity.add', { entry: { at: 5000, text: 'TRIGGERED-BY-MUTATION', severity: 'info' } }, 5000)
    await waitFrames(2, 3000)

    const second = frames[1]!
    assert.ok(second.snapshot.activity.some((a) => a.text === 'TRIGGERED-BY-MUTATION'))
    assert.ok(second.snapshot.rev > frames[0]!.snapshot.rev)

    const everything = JSON.stringify(frames)
    assert.ok(!everything.includes(SECRET_TOKEN), 'machine token leaked onto the SSE stream')
    assert.ok(!everything.includes(SECRET_CACHE), 'cache value leaked onto the SSE stream')
  } finally {
    req.destroy()
    await h.close()
  }
})

test('build-board.mjs emits board/dist/app.js and the hub serves it', async () => {
  execFileSync(process.execPath, [path.join(HUB_ROOT, 'scripts', 'build-board.mjs')], {
    cwd: HUB_ROOT,
    stdio: 'pipe',
  })
  const dist = path.join(HUB_ROOT, 'board', 'dist')
  assert.ok(fs.existsSync(path.join(dist, 'app.js')), 'app.js missing from board/dist')
  assert.ok(fs.existsSync(path.join(dist, 'index.html')), 'index.html missing from board/dist')
  assert.ok(fs.existsSync(path.join(dist, 'board.css')), 'board.css missing from board/dist')
  const bundle = fs.readFileSync(path.join(dist, 'app.js'), 'utf8')
  assert.ok(bundle.includes('/v1/board/stream'), 'bundle does not reference the SSE endpoint')

  const h = await startHarness()
  try {
    const page = await fetch(`${h.base}/board`)
    assert.equal(page.status, 200)
    assert.match(page.headers.get('content-type') ?? '', /text\/html/)
    assert.ok((await page.text()).includes('/board/app.js'))

    const js = await fetch(`${h.base}/board/app.js`)
    assert.equal(js.status, 200)
    const css = await fetch(`${h.base}/board/board.css`)
    assert.equal(css.status, 200)
  } finally {
    await h.close()
  }
})

// ---- how the board reaches a projector: frame timing, and the bytes on the wire ----
//
// Both halves used to fail the same way — correct, and slow enough to be felt in a room.
// The throttle was trailing-only, so a hub that had been quiet took the full window to
// show its first change; and the bundle went out raw and unvalidatable, so every reload
// pulled the whole thing again. `fetch` is no use for the second half: undici sets its own
// accept-encoding and decodes transparently, so these read the socket instead.

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

type RawResponse = { status: number; headers: http.IncomingHttpHeaders; bytes: number; body: Buffer }

/** One request with EXACTLY the headers given — no accept-encoding unless asked for. */
function rawGet(base: string, at: string, headers: Record<string, string> = {}): Promise<RawResponse> {
  const url = new URL(at, base)
  return new Promise((resolve, reject) => {
    const req = http.get({ host: url.hostname, port: url.port, path: url.pathname, headers }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => {
        const body = Buffer.concat(chunks)
        resolve({ status: res.statusCode ?? 0, headers: res.headers, bytes: body.length, body })
      })
    })
    req.on('error', reject)
  })
}

type StreamTap = {
  /** Every snapshot frame, stamped on arrival — the only clock that can time the throttle. */
  frames: { rev: number; receivedAt: number }[]
  waitFor: (pred: () => boolean, timeoutMs: number, what: string) => Promise<void>
  close: () => void
}

async function openStream(base: string): Promise<StreamTap> {
  const req = http.get(`${base}/v1/board/stream?k=${BOARD_KEY}`)
  const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
    req.on('response', resolve)
    req.on('error', reject)
  })
  const frames: StreamTap['frames'] = []
  const waiters: (() => void)[] = []
  let raw = ''
  res.on('data', (chunk: Buffer) => {
    raw += chunk.toString('utf8')
    let sep = raw.indexOf('\n\n')
    while (sep !== -1) {
      const block = raw.slice(0, sep)
      raw = raw.slice(sep + 2)
      const data = block.split('\n').find((l) => l.startsWith('data: '))
      if (block.includes('event: snapshot') && data) {
        const frame = JSON.parse(data.slice('data: '.length)) as SnapshotFrame
        frames.push({ rev: frame.snapshot.rev, receivedAt: performance.now() })
      }
      sep = raw.indexOf('\n\n')
    }
    for (const wake of waiters.splice(0)) wake()
  })
  return {
    frames,
    waitFor: (pred, timeoutMs, what) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), timeoutMs)
        const check = (): void => {
          if (!pred()) {
            waiters.push(check)
            return
          }
          clearTimeout(timer)
          resolve()
        }
        check()
      }),
    close: () => req.destroy(),
  }
}

test('SSE: a change on a stream that has been quiet goes out at once, not a window later', async () => {
  const h = await startHarness()
  const tap = await openStream(h.base)
  try {
    await tap.waitFor(() => tap.frames.length >= 1, 2000, 'the on-connect frame')
    // The on-connect frame is itself a send, so the leading edge is only earned after a
    // full window of quiet past it.
    await sleep(SNAPSHOT_THROTTLE_MS + 100)

    const before = tap.frames.length
    const mutatedAt = performance.now()
    h.store.mutate('activity.add', { entry: { at: 6000, text: 'QUIET-THEN-CHANGE', severity: 'info' } }, 6000)
    await tap.waitFor(() => tap.frames.length > before, 2000, 'the frame carrying the change')

    const latency = tap.frames[before]!.receivedAt - mutatedAt
    assert.ok(
      latency < SNAPSHOT_THROTTLE_MS / 2,
      `an idle board took ${latency.toFixed(0)}ms to show one change — the throttle has no leading edge`,
    )
  } finally {
    tap.close()
    await h.close()
  }
})

test('SSE: a flood never sends faster than one frame per window, and the last change still lands', async () => {
  const h = await startHarness()
  const tap = await openStream(h.base)
  try {
    await tap.waitFor(() => tap.frames.length >= 1, 2000, 'the on-connect frame')
    await sleep(SNAPSHOT_THROTTLE_MS + 100)

    const windows = 4
    const first = tap.frames.length
    const flood = setInterval(() => {
      h.store.mutate('activity.add', { entry: { at: 7000, text: 'flood', severity: 'info' } }, 7000)
    }, 5)
    await sleep(SNAPSHOT_THROTTLE_MS * windows)
    clearInterval(flood)

    // The ceiling as the invariant the code actually holds: the wait runs from the last
    // send, so no two frames can land closer than a window however the changes fall inside
    // it. A frame count alone would have to leave room for the leading edge, and would
    // pass a throttle that fired twice in a row and then went quiet.
    const flooded = tap.frames.slice(first)
    assert.ok(flooded.length >= 2, 'a continuous flood produced almost no frames')
    for (let i = 1; i < flooded.length; i += 1) {
      const gap = flooded[i]!.receivedAt - flooded[i - 1]!.receivedAt
      assert.ok(
        gap > SNAPSHOT_THROTTLE_MS * 0.9,
        `two frames arrived ${gap.toFixed(0)}ms apart, inside the ${SNAPSHOT_THROTTLE_MS}ms window`,
      )
    }
    assert.ok(flooded.length <= windows + 2, `${flooded.length} frames for ${windows} windows of flooding`)

    // Coalescing is not dropping: the changes that shared a window still arrive, in the
    // trailing frame that follows it, and that frame carries the newest state rather than
    // the one that scheduled it.
    await tap.waitFor(
      () => tap.frames[tap.frames.length - 1]!.rev === h.store.state.rev,
      SNAPSHOT_THROTTLE_MS * 6,
      'the trailing frame carrying the final mutation',
    )
    for (let i = 1; i < tap.frames.length; i += 1) {
      assert.ok(tap.frames[i]!.rev > tap.frames[i - 1]!.rev, 'the client was sent a stale or repeated snapshot')
    }
  } finally {
    tap.close()
    await h.close()
  }
})

test('a disconnected stream lets go of the store, pending trailing send and all', async () => {
  const h = await startHarness()
  // Live subscriptions counted from outside: createBoardRoutes is handed the Store, so
  // wrapping subscribe is the one seam that can see whether a closed stream released it.
  // A leak here is unbounded — a projector reloading all day would stack a listener a load.
  let live = 0
  const realSubscribe = h.store.subscribe.bind(h.store)
  h.store.subscribe = (fn: (rev: number) => void): (() => void) => {
    live += 1
    const off = realSubscribe(fn)
    return () => {
      live -= 1
      off()
    }
  }
  const tap = await openStream(h.base)
  try {
    await tap.waitFor(() => tap.frames.length >= 1, 2000, 'the on-connect frame')
    assert.equal(live, 1)

    // Leave a trailing send pending, then drop the connection out from under it.
    h.store.mutate('activity.add', { entry: { at: 8000, text: 'mid-window', severity: 'info' } }, 8000)
    tap.close()
    await sleep(SNAPSHOT_THROTTLE_MS + 150)
    assert.equal(live, 0, 'a closed stream is still subscribed to the store')

    // And the timer that fired into a dead response took nothing down with it.
    h.store.mutate('activity.add', { entry: { at: 9000, text: 'after-close', severity: 'info' } }, 9000)
  } finally {
    await h.close()
  }
})

test('the board bundle ships gzipped with a content-hash ETag, and 304s an unchanged reload', async () => {
  const h = await startHarness()
  try {
    // A client that promised nothing gets bytes it can read, which is the whole floor here.
    const plain = await rawGet(h.base, '/board/app.js')
    assert.equal(plain.status, 200)
    assert.equal(plain.headers['content-encoding'], undefined, 'a client that sent no accept-encoding got gzip')
    assert.ok(plain.body.includes('/v1/board/stream'), 'the uncompressed body is not the bundle')

    const gz = await rawGet(h.base, '/board/app.js', { 'accept-encoding': 'gzip, deflate, br' })
    assert.equal(gz.status, 200)
    assert.equal(gz.headers['content-encoding'], 'gzip')
    assert.equal(gz.headers['vary'], 'accept-encoding')
    assert.deepEqual(gunzipSync(gz.body), plain.body, 'the compressed body does not decode back to the bundle')
    assert.ok(gz.bytes * 2 < plain.bytes, `compression saved almost nothing: ${gz.bytes}B of ${plain.bytes}B`)
    assert.equal(gz.headers['content-length'], String(gz.bytes))

    // The reload a projector actually performs: same bytes, so none of them are resent.
    const etag = gz.headers['etag'] as string
    assert.ok(etag !== undefined && etag.length > 2)
    const reload = await rawGet(h.base, '/board/app.js', { 'accept-encoding': 'gzip', 'if-none-match': etag })
    assert.equal(reload.status, 304)
    assert.equal(reload.bytes, 0)

    // An ETag names a representation, and the two encodings are two of them: validating an
    // identity request against the gzip tag would 304 a client into decoding gzip as text.
    assert.notEqual(plain.headers['etag'], etag)
    const crossed = await rawGet(h.base, '/board/app.js', { 'if-none-match': etag })
    assert.equal(crossed.status, 200, 'an identity request was 304d against the gzip tag')

    // Revalidate-always, never a freshness lifetime — see serveStatic on why the board
    // cannot spend one.
    for (const res of [plain, gz]) assert.equal(res.headers['cache-control'], 'no-cache')
  } finally {
    await h.close()
  }
})

test('a rebuilt bundle is served, not the compressed copy of the one before it', async () => {
  const entry = path.join(HUB_ROOT, 'board', 'dist', 'index.html')
  const original = fs.readFileSync(entry)
  const h = await startHarness()
  try {
    const first = await rawGet(h.base, '/board', { 'accept-encoding': 'gzip' })
    assert.equal(first.status, 200)

    // What build-board.mjs does to a running hub: same path, new bytes, and on a fast
    // machine the same mtime second — the case a timestamp-keyed cache gets wrong.
    fs.writeFileSync(entry, Buffer.concat([original, Buffer.from('<!-- rebuilt -->')]))
    const second = await rawGet(h.base, '/board', { 'accept-encoding': 'gzip' })
    assert.equal(second.status, 200)
    assert.notEqual(second.headers['etag'], first.headers['etag'], 'a rebuilt bundle kept the old ETag')
    assert.ok(gunzipSync(second.body).includes('<!-- rebuilt -->'), 'the hub served the pre-rebuild bundle')

    // And the viewer holding the old validator is handed the new bytes rather than a 304,
    // which is the failure the entry point had to be safe from.
    const stale = await rawGet(h.base, '/board', {
      'accept-encoding': 'gzip',
      'if-none-match': first.headers['etag'] as string,
    })
    assert.equal(stale.status, 200, 'a projector was stranded on the bundle from before the rebuild')
    assert.ok(gunzipSync(stale.body).includes('<!-- rebuilt -->'))
  } finally {
    fs.writeFileSync(entry, original)
    await h.close()
  }
})

test('the SSE stream is never compressed, tagged or revalidated, whatever the client offers', async () => {
  const h = await startHarness()
  const url = new URL(h.base)
  const req = http.get({
    host: url.hostname,
    port: url.port,
    path: `/v1/board/stream?k=${BOARD_KEY}`,
    headers: { 'accept-encoding': 'gzip, deflate, br', 'if-none-match': '"whatever-a-proxy-remembered"' },
  })
  try {
    const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
      req.on('response', resolve)
      req.on('error', reject)
    })
    // Compressing a stream buffers it, and a 304 would leave the board with no stream at
    // all — so the static path's headers must not have reached this one.
    assert.equal(res.statusCode, 200, 'the stream answered a conditional request with a 304')
    assert.equal(res.headers['content-encoding'], undefined)
    assert.equal(res.headers['etag'], undefined)
    assert.match(res.headers['cache-control'] ?? '', /no-cache/)
    assert.match(res.headers['cache-control'] ?? '', /no-transform/)
  } finally {
    req.destroy()
    await h.close()
  }
})

// ---- graph model (board/src/graph.ts) ----

const GNOW = 1_700_000_000_000
const REPO: HubState['repo'] = {
  name: 'demo',
  remote: 'file:///origin',
  baseBranch: 'main',
  liveBranch: 'switchboard/live',
}

function snap(patch: Partial<HubState> = {}): BoardSnapshot {
  return sanitizeForBoard({ ...emptyState(REPO), ...patch })
}

function gSession(id: string, humanName: string, extra: Partial<Session> = {}): Session {
  return {
    id,
    humanId: `h-${id}`,
    humanName,
    machine: `${humanName.toLowerCase()}-box`,
    cloneId: `clone-${id}`,
    agentKind: 'claude-code',
    status: 'active',
    lastSeen: GNOW,
    lastPrompt: '',
    currentTaskId: null,
    color: '#7dd3fc',
    sync: { workBranch: `switchboard/${id}`, baseSha: 'aaa', behindLive: 0, lastPullAt: GNOW, lastPullOk: true },
    health: { state: 'working' },
    ...extra,
  }
}

function gTask(id: string, extra: Partial<Task> = {}): Task {
  return {
    id,
    title: `title ${id}`,
    area: 'backend',
    suggestedPaths: [],
    dependsOn: [],
    status: 'open',
    claimedBy: null,
    ...extra,
  }
}

function gLease(id: string, sessionId: string, paths: string[], extra: Partial<ScopeLease> = {}): ScopeLease {
  return {
    id,
    sessionId,
    humanId: `h-${sessionId}`,
    taskId: null,
    paths,
    status: 'held',
    grantedAt: GNOW - 1000,
    expiresAt: GNOW + 600_000,
    intent: 'wiring the endpoint',
    editCount: 2,
    deferredEdits: [],
    ...extra,
  }
}

function gContract(id: string, extra: Partial<Contract> = {}): Contract {
  return {
    id,
    kind: 'type',
    name: `Shape-${id}`,
    definedIn: 'src/types.ts',
    consumedBy: [],
    version: 1,
    lastChangedBy: null,
    lifecycle: 'agreed',
    parties: [],
    ...extra,
  }
}

function gNotice(extra: Partial<Notice> & Pick<Notice, 'id' | 'kind' | 'toSessionId'>): Notice {
  return {
    severity: 'warn',
    message: 'stated fact',
    at: GNOW,
    delivered: false,
    ...extra,
  }
}

test('buildGraph on a hub with zero sessions yields an empty graph', () => {
  const graph = buildGraph(snap(), GNOW)
  assert.deepEqual(graph.nodes, [])
  assert.deepEqual(graph.edges, [])
})

test('buildGraph maps a session to one node carrying its color, status and a pulse', () => {
  const graph = buildGraph(
    snap({ sessions: { 's-1': gSession('s-1', 'Maya', { color: '#f0abfc', status: 'idle' }) } }),
    GNOW,
  )
  assert.equal(graph.nodes.length, 1)
  const node = graph.nodes[0]!
  assert.equal(node.id, sessionNodeId('s-1'))
  assert.equal(node.kind, 'session')
  assert.equal(node.label, 'Maya')
  assert.equal(node.color, '#f0abfc')
  assert.equal(node.state, 'idle')
  assert.equal(node.badge, 'idle')
  assert.equal(node.pulse, false, 'only an active session pulses')
  assert.equal(node.dim, true)
  assert.equal(node.ghost, false)

  const gone = buildGraph(snap({ sessions: { 's-1': gSession('s-1', 'Maya', { status: 'gone' }) } }), GNOW)
  assert.equal(gone.nodes[0]!.ghost, true)
})

test('a session holding two paths yields a path node and a holds edge per path', () => {
  const graph = buildGraph(
    snap({
      sessions: { 's-1': gSession('s-1', 'Maya', { color: '#f0abfc' }) },
      leases: { 'l-1': gLease('l-1', 's-1', ['src/api/routes.ts', 'src/api/schema.ts']) },
    }),
    GNOW,
  )
  const paths = graph.nodes.filter((n) => n.kind === 'path')
  assert.deepEqual(
    paths.map((n) => n.id).sort(),
    [pathNodeId('src/api/routes.ts'), pathNodeId('src/api/schema.ts')].sort(),
  )
  assert.deepEqual(paths.map((n) => n.label).sort(), ['api/routes.ts', 'api/schema.ts'])
  for (const p of paths) {
    assert.equal(p.state, 'held')
    assert.equal(p.badge, 'held')
    assert.equal(p.color, '#f0abfc', 'a held path wears its holder’s color')
  }
  const holds = graph.edges.filter((e) => e.kind === 'holds')
  assert.equal(holds.length, 2)
  assert.ok(holds.every((e) => e.source === sessionNodeId('s-1')))

  // An expired lease is not a live hold: the path nodes and edges disappear.
  const later = buildGraph(
    snap({
      sessions: { 's-1': gSession('s-1', 'Maya') },
      leases: { 'l-1': gLease('l-1', 's-1', ['src/api/routes.ts', 'src/api/schema.ts']) },
    }),
    GNOW + 600_001,
  )
  assert.equal(later.nodes.filter((n) => n.kind === 'path').length, 0)
  assert.equal(later.edges.filter((e) => e.kind === 'holds').length, 0)
})

test('dependsOn becomes a directed task edge, and a claim links the claimant with flow while running', () => {
  const graph = buildGraph(
    snap({
      sessions: { 's-1': gSession('s-1', 'Ravi', { color: '#4ade80' }) },
      tasks: {
        'T-01': gTask('T-01', { status: 'done' }),
        'T-02': gTask('T-02', { dependsOn: ['T-01'], status: 'in_progress', claimedBy: 's-1' }),
        'T-03': gTask('T-03', { dependsOn: ['T-99'] }),
      },
    }),
    GNOW,
  )
  const depends = graph.edges.filter((e) => e.kind === 'depends')
  assert.equal(depends.length, 1, 'a dependency on an unknown task is dropped, never dangling')
  assert.equal(depends[0]!.source, taskNodeId('T-01'))
  assert.equal(depends[0]!.target, taskNodeId('T-02'))
  assert.equal(depends[0]!.directed, true)

  const claims = graph.edges.filter((e) => e.kind === 'claims')
  assert.deepEqual(
    claims.map((e) => [e.source, e.target, e.flow]),
    [[sessionNodeId('s-1'), taskNodeId('T-02'), true]],
  )

  const t2 = graph.nodes.find((n) => n.id === taskNodeId('T-02'))!
  assert.equal(t2.color, '#4ade80', 'a claimed task takes its claimant’s color')
  assert.equal(t2.badge, 'in progress')
  assert.equal(t2.pulse, true)
  const t1 = graph.nodes.find((n) => n.id === taskNodeId('T-01'))!
  assert.equal(t1.badge, 'done')
  assert.equal(t1.dim, true)
})

test('a contract yields define and consume edges to path nodes', () => {
  const graph = buildGraph(
    snap({
      contracts: {
        'c-1': gContract('c-1', {
          name: 'GET /v1/orders',
          kind: 'http_route',
          definedIn: 'src/api/orders.ts',
          consumedBy: ['web/app/orders/page.tsx', 'web/lib/orders.ts'],
          lifecycle: 'proposed',
        }),
      },
    }),
    GNOW,
  )
  const contract = graph.nodes.find((n) => n.kind === 'contract')!
  assert.equal(contract.id, contractNodeId('c-1'))
  assert.equal(contract.label, 'GET /v1/orders')
  assert.equal(contract.badge, 'proposed')
  assert.equal(contract.pulse, false, 'a proposal is a state, not an event: contracts never pulse')

  const defines = graph.edges.filter((e) => e.kind === 'defines')
  assert.deepEqual(
    defines.map((e) => [e.source, e.target]),
    [[contractNodeId('c-1'), pathNodeId('src/api/orders.ts')]],
  )
  const consumes = graph.edges.filter((e) => e.kind === 'consumes')
  assert.deepEqual(
    consumes.map((e) => e.target).sort(),
    [pathNodeId('web/app/orders/page.tsx'), pathNodeId('web/lib/orders.ts')].sort(),
  )
  assert.ok(defines.every((e) => e.directed) && consumes.every((e) => e.directed))
  // Every contract path became a node, all free (nobody leases them).
  assert.equal(graph.nodes.filter((n) => n.kind === 'path').length, 3)
  assert.ok(graph.nodes.filter((n) => n.kind === 'path').every((n) => n.state === 'free'))
})

test('a semantic_conflict notice draws one transient conflict edge between the two named sessions', () => {
  const state: Partial<HubState> = {
    sessions: { 's-1': gSession('s-1', 'Maya'), 's-2': gSession('s-2', 'Ravi') },
    notices: [
      gNotice({ id: 'n-1', kind: 'semantic_conflict', toSessionId: 's-2', relatedSessionId: 's-1' }),
      // Same pair, older: collapsed into the one edge rather than drawn twice.
      gNotice({ id: 'n-2', kind: 'semantic_conflict', toSessionId: 's-1', relatedSessionId: 's-2', at: GNOW - 5000 }),
      // Not a conflict kind, and a party the hub does not know: neither draws anything.
      gNotice({ id: 'n-3', kind: 'sync_event', toSessionId: 's-2', relatedSessionId: 's-1' }),
      gNotice({ id: 'n-4', kind: 'semantic_conflict', toSessionId: 's-1', relatedSessionId: 's-gone' }),
    ],
  }
  const graph = buildGraph(snap(state), GNOW)
  const conflicts = graph.edges.filter((e) => e.kind === 'conflict')
  assert.equal(conflicts.length, 1)
  assert.equal(conflicts[0]!.source, sessionNodeId('s-1'))
  assert.equal(conflicts[0]!.target, sessionNodeId('s-2'))
  assert.equal(conflicts[0]!.flow, true)

  // Transient: past the window the edge is gone while everything else stays.
  const settled = buildGraph(snap(state), GNOW + CONFLICT_WINDOW_MS + 1)
  assert.equal(settled.edges.filter((e) => e.kind === 'conflict').length, 0)
  assert.equal(settled.nodes.length, 2)
})

test('an overlap_denied notice resolves its second party from the lease on the denied path', () => {
  // fastpath.ts addresses the denial to the dashboard and names only the denied session;
  // the holder is whoever leases the path it names.
  const graph = buildGraph(
    snap({
      sessions: { 's-1': gSession('s-1', 'Maya'), 's-2': gSession('s-2', 'Ravi') },
      leases: { 'l-1': gLease('l-1', 's-1', ['src/api/routes.ts']) },
      notices: [
        gNotice({
          id: 'n-1',
          kind: 'overlap_denied',
          toSessionId: 'dashboard',
          severity: 'block',
          relatedSessionId: 's-2',
          relatedPaths: ['src/api/routes.ts'],
        }),
      ],
    }),
    GNOW,
  )
  const conflicts = graph.edges.filter((e) => e.kind === 'conflict')
  assert.equal(conflicts.length, 1)
  assert.deepEqual([conflicts[0]!.source, conflicts[0]!.target], [sessionNodeId('s-1'), sessionNodeId('s-2')])
})

test('neighborhood is the focus set: the node plus everything one edge away', () => {
  const graph = buildGraph(
    snap({
      sessions: { 's-1': gSession('s-1', 'Maya') },
      leases: { 'l-1': gLease('l-1', 's-1', ['src/a.ts']) },
      tasks: { 'T-01': gTask('T-01', { claimedBy: 's-1', status: 'in_progress' }), 'T-09': gTask('T-09') },
    }),
    GNOW,
  )
  assert.deepEqual(
    [...neighborhood(graph, sessionNodeId('s-1'))].sort(),
    [pathNodeId('src/a.ts'), sessionNodeId('s-1'), taskNodeId('T-01')].sort(),
  )
})

// ---- layout physics (board/src/physics.ts) ----

test('the layout is deterministic: identical ids produce identical seeds and identical steps', () => {
  const ids = ['s:sess-a', 't:T-01', 'c:c-1', 'p:src/api/routes.ts']
  const springs = [
    { a: 's:sess-a', b: 't:T-01', length: 135, stiffness: 1 },
    { a: 'c:c-1', b: 'p:src/api/routes.ts', length: 115, stiffness: 0.9 },
    { a: 's:sess-a', b: 'p:src/api/routes.ts', length: 95, stiffness: 1.25 },
  ]
  const run = (): { bodies: ReturnType<typeof makeBody>[]; energies: number[] } => {
    const bodies = ids.map((id) => makeBody(id, 260, 1.5))
    const energies: number[] = []
    for (let i = 0; i < 240; i += 1) energies.push(stepLayout(bodies, springs, DEFAULT_PHYSICS, 1 / 60))
    return { bodies, energies }
  }
  const first = run()
  const second = run()
  assert.deepEqual(
    first.bodies.map((b) => [b.id, b.x, b.y, b.vx, b.vy]),
    second.bodies.map((b) => [b.id, b.x, b.y, b.vx, b.vy]),
  )
  assert.deepEqual(first.energies, second.energies)

  // Seeds come from the id hash alone, and different ids start apart.
  assert.deepEqual(seedPosition('s:sess-a', 260), seedPosition('s:sess-a', 260))
  assert.notDeepEqual(seedPosition('s:sess-a', 260), seedPosition('s:sess-b', 260))

  // It settles rather than oscillating forever — the frame loop's sleep signal.
  const last = first.energies[first.energies.length - 1]!
  assert.ok(last < first.energies[10]!, `layout did not lose energy (${last})`)
  assert.ok(Number.isFinite(last) && last >= 0)
  for (const b of first.bodies) assert.ok(Number.isFinite(b.x) && Number.isFinite(b.y))
})

test('coincident bodies separate deterministically, and a pinned body never moves', () => {
  const make = () => [makeBody('a', 0), makeBody('b', 0)].map((b) => ({ ...b, x: 0, y: 0 }))
  const one = make()
  const two = make()
  for (let i = 0; i < 5; i += 1) {
    stepLayout(one, [], DEFAULT_PHYSICS, 1 / 60)
    stepLayout(two, [], DEFAULT_PHYSICS, 1 / 60)
  }
  assert.deepEqual(
    one.map((b) => [b.x, b.y]),
    two.map((b) => [b.x, b.y]),
  )
  assert.ok(Math.hypot(one[0]!.x - one[1]!.x, one[0]!.y - one[1]!.y) > 0, 'coincident bodies stayed stacked')

  const pinned = makeBody('pin', 260)
  pinned.pinned = true
  const at = { x: pinned.x, y: pinned.y }
  const free = makeBody('free', 260)
  for (let i = 0; i < 60; i += 1) stepLayout([pinned, free], [], DEFAULT_PHYSICS, 1 / 60)
  assert.deepEqual({ x: pinned.x, y: pinned.y }, at)
  assert.equal(pinned.vx, 0)
  assert.equal(pinned.vy, 0)
})

test('no layout, label or graph source reaches for Math.random or an ambient clock', () => {
  // Comments are stripped first: the prose in these modules names the very APIs it forbids.
  const stripComments = (src: string): string => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
  for (const file of ['graph.ts', 'physics.ts', 'labels.ts', 'readouts.ts']) {
    const code = stripComments(fs.readFileSync(path.join(HUB_ROOT, 'board', 'src', file), 'utf8'))
    assert.doesNotMatch(code, /Math\.random/, `${file} would make the board non-reproducible`)
    assert.doesNotMatch(code, /Date\.now|performance\.now/, `${file} must take time as a parameter`)
  }
})

// ---- layout scale, collision and the frame-loop contract ----

/** A board-shaped graph: three sessions with held paths, four tasks, three contracts. */
function fixtureGraph(): Graph {
  return buildGraph(
    snap({
      sessions: {
        's-1': gSession('s-1', 'Maya', { color: '#c4b5fd' }),
        's-2': gSession('s-2', 'Dev', { color: '#fca5a5' }),
        's-3': gSession('s-3', 'Ansh', { color: '#6ee7b7' }),
      },
      leases: {
        'l-1': gLease('l-1', 's-1', ['src/api/cart.ts']),
        'l-2': gLease('l-2', 's-2', ['src/ui/CartWidget.tsx']),
        'l-3': gLease('l-3', 's-3', ['src/ui/Spinner.tsx']),
      },
      tasks: {
        'T-01': gTask('T-01'),
        'T-02': gTask('T-02', { dependsOn: ['T-01'] }),
        'T-03': gTask('T-03'),
        'T-04': gTask('T-04'),
      },
      contracts: {
        'c-1': gContract('c-1', { name: 'CartItem', definedIn: 'src/api/cart.ts', lifecycle: 'proposed' }),
        'c-2': gContract('c-2', {
          name: 'CartWidgetProps',
          definedIn: 'src/ui/CartWidget.tsx',
          consumedBy: ['src/api/cart.ts'],
        }),
        'c-3': gContract('c-3', { name: 'Order', definedIn: 'src/api/checkout.ts', lifecycle: 'implemented' }),
      },
    }),
    GNOW,
  )
}

const COLLIDE_PAD: Record<GraphNode['kind'], number> = { session: 22, task: 20, contract: 20, path: 16 }

/** Mirrors what GraphSurface does per frame, minus React: bodies, springs, anneal, sleep. */
function settle(
  graph: Graph,
  width: number,
  height: number,
  maxSteps = 3000,
): { bodies: Body[]; layout: Layout; steps: number; slept: boolean } {
  const layout = layoutFor({ count: graph.nodes.length, width, height })
  const bodies = graph.nodes.map((n) =>
    makeBody(
      n.id,
      layout.spreadX,
      { session: 2.6, task: 1.5, contract: 1.3, path: 0.7 }[n.kind],
      n.radius + COLLIDE_PAD[n.kind],
      layout.spreadY,
    ),
  )
  const springs: Spring[] = graph.edges.map((e) => ({
    a: e.source,
    b: e.target,
    length: e.length * layout.springScale,
    stiffness: 1,
  }))
  let alpha = 1
  for (let i = 0; i < maxSteps; i += 1) {
    const energy = stepLayout(bodies, springs, layout.physics, 1 / 60, alpha)
    alpha = coolAlpha(alpha, 1 / 60)
    if ((energy < layout.physics.sleepEnergy && i > 20) || alpha < ALPHA_MIN) {
      return { bodies, layout, steps: i + 1, slept: true }
    }
  }
  return { bodies, layout, steps: maxSteps, slept: false }
}

function minGap(bodies: Body[]): number {
  let worst = Infinity
  for (let i = 0; i < bodies.length; i += 1) {
    for (let j = i + 1; j < bodies.length; j += 1) {
      const a = bodies[i]!
      const b = bodies[j]!
      worst = Math.min(worst, Math.hypot(a.x - b.x, a.y - b.y) - a.radius - b.radius)
    }
  }
  return worst
}

test('layoutFor sizes the force field to the target rectangle and to the population', () => {
  const small = layoutFor({ count: 14, width: 1280, height: 600 })
  const wide = layoutFor({ count: 14, width: 1920, height: 960 })
  assert.ok(wide.physics.boundX > small.physics.boundX, 'a wider viewport must widen the box')
  assert.ok(wide.physics.boundY > small.physics.boundY, 'a taller viewport must heighten the box')
  assert.ok(wide.spacing > small.spacing, 'more room per node means more spacing')

  // The whole point: the field has to know how many nodes share it.
  const crowded = layoutFor({ count: 56, width: 1280, height: 600 })
  assert.ok(crowded.spacing < small.spacing, 'four times the nodes must not keep the same spacing')
  assert.ok(crowded.physics.repulsion < small.physics.repulsion)
  assert.equal(crowded.physics.boundX, small.physics.boundX, 'the box is the viewport, not the population')
})

test('a settled layout spreads across its target rectangle instead of collapsing into a blob', () => {
  const graph = fixtureGraph()
  for (const [w, h] of [
    [1280, 600],
    [1920, 960],
  ]) {
    const { bodies, slept } = settle(graph, w!, h!)
    assert.ok(slept, `layout at ${w}x${h} never reached sleep`)
    const b = boundsOf(bodies, 0)!
    const bw = b.maxX - b.minX
    const bh = b.maxY - b.minY
    assert.ok(bw > w! * 0.6, `layout at ${w}x${h} used only ${bw.toFixed(0)}px of ${w}px across`)
    assert.ok(bh > h! * 0.6, `layout at ${w}x${h} used only ${bh.toFixed(0)}px of ${h}px down`)
    assert.ok(bw < w! * 1.15 && bh < h! * 1.15, 'the layout escaped its box')
  }
})

test('the overlap solver leaves a settled layout with no two node discs touching', () => {
  const graph = fixtureGraph()
  const { bodies, layout } = settle(graph, 1280, 600)
  assert.ok(
    minGap(bodies) >= layout.physics.collisionPadding - 0.5,
    `nodes rested ${minGap(bodies).toFixed(1)}px apart, inside the ${layout.physics.collisionPadding}px clearance`,
  )
})

test('resolveOverlaps separates a stack deterministically and never displaces a pinned body', () => {
  const cfg = { ...DEFAULT_PHYSICS, collisionPadding: 20, collisionPasses: 4 }
  const stack = (): Body[] => [
    { ...makeBody('a', 0, 1, 30), x: 0, y: 0 },
    { ...makeBody('b', 0, 1, 30), x: 2, y: 0 },
    { ...makeBody('c', 0, 1, 30), x: -1, y: 1 },
  ]
  const one = stack()
  const two = stack()
  resolveOverlaps(one, cfg)
  resolveOverlaps(two, cfg)
  assert.deepEqual(
    one.map((b) => [b.x, b.y]),
    two.map((b) => [b.x, b.y]),
  )
  assert.ok(minGap(one) >= -0.5, `a resolved stack still overlaps by ${(-minGap(one)).toFixed(1)}px`)

  const pinned = stack()
  pinned[0]!.pinned = true
  resolveOverlaps(pinned, cfg)
  assert.deepEqual({ x: pinned[0]!.x, y: pinned[0]!.y }, { x: 0, y: 0 })
})

// ---- releasing a pin -------------------------------------------------------------
//
// A drag pins a node out of the force layout, and for a while nothing could ever unpin
// one: the `<g>` carried the double-click handler, but pressing a node captures the
// pointer on the `<svg>`, and Chrome then retargets that pointer's compatibility mouse
// events — dblclick included — at the capturing element. The only dblclick the document
// ever saw was `svg.graph-svg`, so the handler on the node never ran and a dragged node
// stayed frozen until the page was reloaded. These cover the resolution that replaced it.

/** A stand-in for the SVG element tree, closest() and all, so no DOM is needed here. */
function fakeElement(nodeId: string | null): unknown {
  const group = nodeId === null ? null : { getAttribute: (name: string) => (name === NODE_ID_ATTR ? nodeId : null) }
  return { closest: (selector: string) => (selector === NODE_SELECTOR ? group : null) }
}

test('a double-click released by an unlabelled target still finds the node that was pressed', () => {
  const press = { nodeId: 'node-session', x: 640, y: 360 }

  // What Chrome actually delivers after a drag: the dblclick target is the capturing
  // <svg>, which carries no data-node-id at all.
  const retargeted = fakeElement(null)
  assert.equal(nodeIdFromTarget(retargeted), null)
  assert.equal(
    releaseTargetId({ targetNodeId: nodeIdFromTarget(retargeted), press, x: 641, y: 359, slop: RELEASE_SLOP_PX }),
    'node-session',
    'a retargeted double-click has to fall back to the press, or a pinned node can never be released',
  )

  // A target that does name a node always wins over the remembered press.
  assert.equal(nodeIdFromTarget(fakeElement('node-task')), 'node-task')
  assert.equal(
    releaseTargetId({ targetNodeId: 'node-task', press, x: 640, y: 360, slop: RELEASE_SLOP_PX }),
    'node-task',
  )

  // The fallback is bounded: a double-click on open canvas after a drag releases nothing.
  assert.equal(
    releaseTargetId({ targetNodeId: null, press, x: 640 + RELEASE_SLOP_PX + 1, y: 360, slop: RELEASE_SLOP_PX }),
    null,
  )
  assert.equal(
    releaseTargetId({ targetNodeId: null, press, x: 640, y: 360 + RELEASE_SLOP_PX + 1, slop: RELEASE_SLOP_PX }),
    null,
  )
  // Pressing the background clears the press, so nothing is inherited from an old drag.
  assert.equal(releaseTargetId({ targetNodeId: null, press: null, x: 640, y: 360, slop: RELEASE_SLOP_PX }), null)

  // Nothing element-shaped, nothing resolved.
  assert.equal(nodeIdFromTarget(null), null)
  assert.equal(nodeIdFromTarget({}), null)
  assert.equal(nodeIdFromTarget('svg'), null)
})

test('a drag pins a node and the release path hands it back to the layout', () => {
  // The component's own bodies map: pin one the way a drag does, then release it the way
  // the double-click handler does, and assert the physics stops holding it still.
  const bodies = new Map<string, Body>([
    ['node-session', makeBody('node-session', 260)],
    ['node-task', makeBody('node-task', 260)],
  ])
  const dragged = bodies.get('node-session')!
  dragged.pinned = true
  assert.equal(pinnedCount(bodies.values()), 1)

  const released = releaseTargetId({
    targetNodeId: nodeIdFromTarget(fakeElement(null)),
    press: { nodeId: 'node-session', x: 100, y: 100 },
    x: 100,
    y: 100,
    slop: RELEASE_SLOP_PX,
  })
  const body = released === null ? undefined : bodies.get(released)
  assert.ok(body, 'the double-click resolved to no body at all')
  body.pinned = false

  assert.equal(pinnedCount(bodies.values()), 0)
  const at = { x: body.x, y: body.y }
  const list = [...bodies.values()]
  for (let i = 0; i < 120; i += 1) stepLayout(list, [], DEFAULT_PHYSICS, 1 / 60)
  assert.notDeepEqual({ x: body.x, y: body.y }, at, 'the released node is still frozen out of the force layout')
})

test('release-all is the way out when every node has been dragged', () => {
  // The second affordance: a double-click is a gesture with no affordance of its own, so
  // the hint rail offers a button whenever anything is pinned, and it clears all of them.
  const bodies = new Map<string, Body>(['a', 'b', 'c'].map((id) => [id, makeBody(id, 260)] as const))
  assert.equal(pinnedCount(bodies.values()), 0)
  assert.equal(releaseAllPins(bodies.values()), 0, 'a board with no pins offered a release button')

  for (const b of bodies.values()) b.pinned = true
  assert.equal(pinnedCount(bodies.values()), 3)
  assert.equal(releaseAllPins(bodies.values()), 3)
  assert.equal(pinnedCount(bodies.values()), 0)
  for (const b of bodies.values()) assert.equal(b.pinned, false)
})

test('the floating card flips clear of the node it describes, never over it', () => {
  // The card used to flip against the node centre plus its radius, so a left-flipped card
  // landed on top of its own node — and then ate the clicks meant for it.
  const viewport = { w: 1280, h: 720 }
  const card = { w: 340, h: 260 }
  // What the surface passes: the hit circle's radius, not the glyph's. Anything covering
  // the hit circle takes the node's clicks, and a card is the only thing big enough to.
  const sr = 30 * HIT_RADIUS_K
  for (let sx = 60; sx <= 1240; sx += 20) {
    const p = placeCard({ sx, sy: 360, sr, w: card.w, h: card.h, viewport })
    const clear = p.left >= sx + sr || p.left + card.w <= sx - sr
    assert.ok(clear, `a card at sx=${sx} covered its node: left=${p.left} width=${card.w}`)
    assert.ok(
      p.left >= CARD_MARGIN && p.left + card.w <= viewport.w - CARD_MARGIN,
      `a card at sx=${sx} left the viewport`,
    )
  }

  // The specific regression: a node close enough to the right edge to force the flip.
  const flipped = placeCard({ sx: 1180, sy: 360, sr, w: card.w, h: card.h, viewport })
  assert.equal(flipped.side, 'left')
  assert.ok(flipped.left + card.w <= 1180 - sr, 'the flipped card still overlaps the node')

  // Vertical clamping is unchanged: never under the top rail, never off the bottom.
  assert.equal(placeCard({ sx: 200, sy: 0, sr, w: card.w, h: card.h, viewport }).top, CARD_TOP_MARGIN)
  assert.equal(
    placeCard({ sx: 200, sy: 5000, sr, w: card.w, h: card.h, viewport }).top,
    viewport.h - card.h - CARD_MARGIN,
  )

  // A card wider than the room beside it stays on screen: half a card off the edge of the
  // projector is worse than an overlap, so this is the one case where covering is right.
  const cramped = placeCard({ sx: 200, sy: 360, sr, w: 340, h: 260, viewport: { w: 400, h: 720 } })
  assert.ok(cramped.left >= CARD_MARGIN && cramped.left + 340 <= 400 - CARD_MARGIN)
})

test('the node group renders the attribute the release resolver reads', () => {
  // The resolver and the markup are the two halves of one contract; nothing else would
  // catch them drifting apart, because a stale attribute fails silently as a dead gesture.
  const src = fs.readFileSync(path.join(HUB_ROOT, 'board', 'src', 'components', 'graph.tsx'), 'utf8')
  assert.match(src, /\[NODE_ID_ATTR\]: n\.id/, 'the node group no longer writes its id from NODE_ID_ATTR')
  assert.equal(NODE_ID_ATTR, 'data-node-id')
  assert.equal(NODE_SELECTOR, '[data-node-id]')
  // The handler has to sit on the surface that receives the retargeted dblclick.
  assert.match(src, /onDoubleClick=\{\(e\) => \{\s*releasePin\(/, 'the release handler left the <svg>')
  // The hit circle and the card's clearance are one number, read from one place.
  assert.match(src, /r=\{n\.radius \* HIT_RADIUS_K\}/, 'the hit circle stopped using HIT_RADIUS_K')
  assert.match(src, /sr=\{node\.radius \* HIT_RADIUS_K \* cam\.k\}/, 'the card stopped clearing the hit circle')
})

test('annealing stops the frame loop even when the layout cannot relax', () => {
  // Forty nodes crammed into a phone-sized box: the overlap solver runs forever, so only
  // the cooling schedule can end the frame loop. This is the no-pinned-CPU contract.
  const layout = layoutFor({ count: 40, width: 320, height: 240 })
  const bodies = Array.from({ length: 40 }, (_, i) => makeBody(`n-${i}`, layout.spreadX, 1, 48, layout.spreadY))
  let alpha = 1
  let steps = 0
  for (let i = 0; i < 3000; i += 1) {
    const energy = stepLayout(bodies, [], layout.physics, 1 / 60, alpha)
    alpha = coolAlpha(alpha, 1 / 60)
    steps = i + 1
    if ((energy < layout.physics.sleepEnergy && i > 20) || alpha < ALPHA_MIN) break
  }
  assert.ok(alpha < ALPHA_MIN || steps < 3000, 'the jammed layout never went to sleep')
  assert.ok(steps < 600, `sleep took ${steps} frames — the cooling schedule is not bounding it`)
  for (const b of bodies) assert.ok(Number.isFinite(b.x) && Number.isFinite(b.y))
})

test('a spring shorter than its two discs cannot pull them into each other', () => {
  const cfg = { ...DEFAULT_PHYSICS, collisionPadding: 18 }
  const a = { ...makeBody('a', 0, 1, 40), x: -300, y: 0 }
  const b = { ...makeBody('b', 0, 1, 40), x: 300, y: 0 }
  const springs: Spring[] = [{ a: 'a', b: 'b', length: 1, stiffness: 4 }]
  for (let i = 0; i < 600; i += 1) stepLayout([a, b], springs, cfg, 1 / 60)
  assert.ok(
    Math.hypot(a.x - b.x, a.y - b.y) >= 40 + 40 + 18 - 0.5,
    'a rest length under the disc separation crushed the two nodes together',
  )
})

test('boundsOf covers the glyphs, not just the node centres', () => {
  const body = { ...makeBody('a', 0, 1, 40), x: 100, y: -50 }
  assert.deepEqual(boundsOf([body], 10), { minX: 50, minY: -100, maxX: 150, maxY: 0 })
})

// ---- label placement (board/src/labels.ts) ----

/** Deterministic stand-in for canvas text metrics: the browser passes the real thing. */
const measure = (text: string): number => text.length * 8.6

function labelScene(graph: Graph, w: number, h: number) {
  const { bodies } = settle(graph, w, h)
  const pos = new Map<string, { x: number; y: number }>()
  const discs: Disc[] = []
  for (const b of bodies) {
    const node = graph.nodes.find((n) => n.id === b.id)!
    const p = { x: b.x + w / 2, y: b.y + h / 2 }
    pos.set(b.id, p)
    discs.push({ id: b.id, x: p.x, y: p.y, r: node.radius + 5 })
  }
  return { pos, discs, area: { x: 0, y: 0, w, h } }
}

test('a placed label never lands on another node, and never on another label', () => {
  const graph = fixtureGraph()
  const { pos, discs, area } = labelScene(graph, 1280, 600)
  const placed = placeLabels({ nodes: graph.nodes, pos, discs, k: 1, area, keepIds: new Set(), measure })
  assert.ok(placed.length > 0)
  for (const label of placed) {
    for (const d of discs) {
      if (d.id === label.node.id) continue
      assert.ok(!rectHitsDisc(label.box, d), `label "${label.text}" was drawn over node ${d.id}`)
    }
  }
  for (let i = 0; i < placed.length; i += 1) {
    for (let j = i + 1; j < placed.length; j += 1) {
      assert.ok(
        !rectsOverlap(placed[i]!.box, placed[j]!.box),
        `labels "${placed[i]!.text}" and "${placed[j]!.text}" overlap`,
      )
    }
  }
})

test('sessions and tasks keep their labels; path tags are what a crowd costs', () => {
  const graph = fixtureGraph()
  const { pos, discs, area } = labelScene(graph, 1280, 600)
  const placed = placeLabels({ nodes: graph.nodes, pos, discs, k: 1, area, keepIds: new Set(), measure })
  const labelled = new Set(placed.map((l) => l.node.id))
  for (const n of graph.nodes) {
    if (n.kind === 'session' || n.kind === 'task') {
      assert.ok(labelled.has(n.id), `${n.kind} ${n.label} lost its label`)
    }
  }
})

test('zoomed out, a free path node drops its label and a held one keeps it', () => {
  const graph = fixtureGraph()
  const { pos, discs, area } = labelScene(graph, 1280, 600)
  const k = PATH_LABEL_ZOOM - 0.1
  const placed = placeLabels({ nodes: graph.nodes, pos, discs, k, area, keepIds: new Set(), measure })
  const shown = new Set(placed.map((l) => l.node.id))
  const paths = graph.nodes.filter((n) => n.kind === 'path')
  const free = paths.filter((n) => n.state === 'free')
  const held = paths.filter((n) => n.state === 'held')
  assert.ok(free.length > 0 && held.length > 0, 'fixture must have both a free and a held path')
  for (const n of free) assert.ok(!shown.has(n.id), `free path ${n.label} shouted at low zoom`)
  for (const n of held) assert.ok(shown.has(n.id), `held path ${n.label} went silent`)
  // Hovering one brings it back regardless of zoom.
  const hovered = placeLabels({
    nodes: graph.nodes,
    pos,
    discs,
    k,
    area,
    keepIds: new Set([free[0]!.id]),
    measure,
  })
  assert.ok(hovered.some((l) => l.node.id === free[0]!.id))
  // Below the badge zoom the state word goes, but the name stays.
  const tiny = placeLabels({ nodes: graph.nodes, pos, discs, k: 0.5, area, keepIds: new Set(), measure })
  assert.ok(tiny.length > 0)
  assert.ok(tiny.every((l) => l.badge === ''))
})

test('label placement is deterministic and stays inside the area the panels leave', () => {
  const graph = fixtureGraph()
  const { pos, discs } = labelScene(graph, 1280, 600)
  // The panels are open: the graph's usable strip starts 300px in and ends 300px early.
  const area = { x: 300, y: 40, w: 680, h: 520 }
  const first = placeLabels({ nodes: graph.nodes, pos, discs, k: 1, area, keepIds: new Set(), measure })
  const second = placeLabels({ nodes: graph.nodes, pos, discs, k: 1, area, keepIds: new Set(), measure })
  assert.deepEqual(
    first.map((l) => [l.node.id, l.box.x, l.box.y, l.anchor]),
    second.map((l) => [l.node.id, l.box.x, l.box.y, l.anchor]),
  )
  // A label under a panel is an invisible label: none is placed outside the strip at all.
  for (const l of first) {
    assert.ok(
      l.box.x >= area.x && l.box.x + l.box.w <= area.x + area.w,
      `label "${l.text}" spilled horizontally out of the strip the panels left`,
    )
    assert.ok(
      l.box.y >= area.y && l.box.y + l.box.h <= area.y + area.h,
      `label "${l.text}" spilled vertically out of the strip the panels left`,
    )
  }
})

test('a graph squeezed into a panel-narrowed column spends its pixels on names, not state words', () => {
  const graph = fixtureGraph()
  const { pos, discs } = labelScene(graph, 1280, 600)
  const roomy = { x: 0, y: 0, w: 1280, h: 600 }
  const column = { x: 440, y: 60, w: 430, h: 600 }
  const wide = placeLabels({ nodes: graph.nodes, pos, discs, k: 1, area: roomy, keepIds: new Set(), measure })
  const tight = placeLabels({ nodes: graph.nodes, pos, discs, k: 1, area: column, keepIds: new Set(), measure })
  assert.ok(
    wide.some((l) => l.badge !== ''),
    'a roomy board should show state words',
  )
  assert.ok(
    tight.every((l) => l.badge === ''),
    'a narrow column kept the state words and lost the room',
  )
  assert.ok(
    tight.filter((l) => l.node.kind === 'path' && l.node.state === 'free').length === 0,
    'free path tags should be the first thing a narrow column drops',
  )
})

// ---- the read-models the rail and the cards state (board/src/readouts.ts) ----

test('the fast-path readout states the measured p95, and says so plainly when nothing is measured', () => {
  const empty = fastPathReadout({ count: 0, total: 0, p50: 0, p95: 0, max: 0 })
  assert.equal(empty.measured, false)
  assert.equal(empty.value, 'no decisions yet')
  assert.match(empty.detail, /no PreToolUse calls/)
  // An empty window never invents a number, however the hub counted its lifetime total.
  assert.equal(fastPathReadout({ count: 0, total: 900, p50: 0, p95: 0, max: 0 }).value, 'no decisions yet')

  const live = fastPathReadout({ count: 512, total: 8123, p50: 0.214, p95: 1.37, max: 42.6 })
  assert.equal(live.measured, true)
  assert.equal(live.value, 'p95 1.4ms')
  assert.match(live.detail, /p50 0.21ms/)
  assert.match(live.detail, /max 43ms/)
  assert.match(live.detail, /newest 512 of 8123 decisions/)
})

test('fmtMs spends digits where they carry information and never prints a fake measurement', () => {
  assert.equal(fmtMs(0.2137), '0.21ms')
  assert.equal(fmtMs(1.37), '1.4ms')
  assert.equal(fmtMs(9.94), '9.9ms')
  assert.equal(fmtMs(12.4), '12ms')
  assert.equal(fmtMs(1200), '1200ms')
  assert.equal(fmtMs(Number.NaN), 'unmeasured')
  assert.equal(fmtMs(-1), 'unmeasured')
})

function gDenial(id: string, extra: Partial<DenialRecord> = {}): DenialRecord {
  return {
    id,
    at: GNOW,
    deniedSessionId: 's-2',
    holderSessionId: 's-1',
    path: 'src/api/cart.ts',
    deniedIntent: 'add the variant id',
    holderIntent: 'rename the cart payload',
    taskIds: { denied: null, holder: null },
    ...extra,
  }
}

test('the denial log reads from both ends of the refusal, and names the ones that were unnecessary', () => {
  const snapshot = snap({
    denials: [
      gDenial('d-1'),
      gDenial('d-2', { at: GNOW + 5000, adjudicationVerdict: 'co_located', adjudicatedAt: GNOW + 9000 }),
      gDenial('d-3', { deniedSessionId: 's-3', holderSessionId: 's-2', path: 'src/ui/CartWidget.tsx' }),
      gDenial('d-4', { deniedSessionId: 's-9', holderSessionId: 's-8', path: 'src/lib/other.ts' }),
    ],
  })

  const holder = denialsForSession(snapshot, 's-1')
  assert.deepEqual(
    { denied: holder.denied, blocked: holder.blocked, coLocated: holder.coLocated },
    {
      denied: 0,
      blocked: 2,
      coLocated: 1,
    },
  )
  assert.equal(holder.lastAt, GNOW + 5000, 'the newest denial either way is the one reported')

  // s-2 was refused twice and caused one refusal itself: both directions are stated.
  const middle = denialsForSession(snapshot, 's-2')
  assert.equal(middle.denied, 2)
  assert.equal(middle.blocked, 1)

  assert.deepEqual(denialsForSession(snapshot, 's-unknown'), { denied: 0, blocked: 0, coLocated: 0, lastAt: null })

  assert.deepEqual(
    denialsOnPath(snapshot, 'src/api/cart.ts').map((d) => d.id),
    ['d-2', 'd-1'],
    'newest first',
  )
  assert.deepEqual(denialsOnPath(snapshot, 'src/api/nothing.ts'), [])
  assert.deepEqual(denialTally(snapshot), { total: 4, coLocated: 1 })
  assert.deepEqual(denialTally(snap()), { total: 0, coLocated: 0 })
})

test('a progress notice is the ambient lane, and every other kind stays news', () => {
  const progress = gNotice({ id: 'n-1', kind: 'progress', toSessionId: 'dashboard', severity: 'info' })
  const denial = gNotice({ id: 'n-2', kind: 'overlap_denied', toSessionId: 'dashboard', severity: 'block' })
  const plain = gNotice({ id: 'n-3', kind: 'info', toSessionId: 'dashboard', severity: 'info' })

  assert.equal(isAmbient(progress), true)
  assert.equal(isAmbient(plain), false, 'progress is not just another info notice')
  assert.equal(isAmbient(denial), false)

  assert.equal(noticeRowClass(progress), 'notice-row info ambient')
  assert.equal(noticeRowClass(plain), 'notice-row info')
  assert.equal(noticeRowClass(denial), 'notice-row block')

  // Shape, not color: the mark is what survives a projector with a dead channel.
  assert.equal(noticeMark(denial), SEVERITY_MARK.block)
  assert.equal(noticeMark(plain), SEVERITY_MARK.info)
  assert.equal(noticeMark(progress), PROGRESS_MARK)
  assert.notEqual(PROGRESS_MARK, SEVERITY_MARK.info)
  assert.equal(new Set(Object.values(SEVERITY_MARK)).size, 3, 'each severity needs its own glyph')

  assert.equal(ambientCount([progress, denial, plain, { ...progress, id: 'n-4' }]), 2)
  assert.equal(ambientCount([]), 0)
})

// ---- story fixtures: the empty, the solo and the crowded board ----

/** 12 sessions, 15 tasks, 8 contracts and exactly 20 paths — the stress case. */
function stressSnapshot(): BoardSnapshot {
  const sessions: Record<string, Session> = {}
  const names = ['Maya', 'Dev', 'Ansh', 'Ravi', 'Nina', 'Omar', 'Priya', 'Lena', 'Kai', 'Tomas', 'Ada', 'Iris']
  const statuses: Session['status'][] = [
    'active',
    'active',
    'active',
    'active',
    'active',
    'active',
    'active',
    'idle',
    'idle',
    'stale',
    'active',
    'gone',
  ]
  names.forEach((name, i) => {
    const id = `s-${String(i).padStart(2, '0')}`
    sessions[id] = gSession(id, name, {
      status: statuses[i] as Session['status'],
      color: `#${(0x7d3d52 + i * 0x0f1a23).toString(16).slice(0, 6)}`,
      currentTaskId: i < 9 ? `T-${String(i + 1).padStart(2, '0')}` : null,
    })
  })

  const tasks: Record<string, Task> = {}
  for (let i = 1; i <= 15; i += 1) {
    const id = `T-${String(i).padStart(2, '0')}`
    const claimed = i <= 9 ? `s-${String(i - 1).padStart(2, '0')}` : null
    tasks[id] = gTask(id, {
      status: claimed ? (i % 4 === 0 ? 'blocked' : 'in_progress') : i === 12 ? 'done' : 'open',
      claimedBy: claimed,
      ...(i % 5 === 0 ? { dependsOn: [`T-${String(i - 1).padStart(2, '0')}`] } : {}),
    })
  }

  // 8 definers + 8 consumers = 16 path nodes, plus 4 leases on paths nothing else names.
  const contracts: Record<string, Contract> = {}
  const lifecycles: Contract['lifecycle'][] = [
    'proposed',
    'agreed',
    'implemented',
    'changed',
    'agreed',
    'proposed',
    'implemented',
    'agreed',
  ]
  for (let i = 1; i <= 8; i += 1) {
    contracts[`c-${i}`] = gContract(`c-${i}`, {
      name: `Contract${i}`,
      definedIn: `src/api/a${i}.ts`,
      consumedBy: [`src/ui/u${i}.tsx`],
      lifecycle: lifecycles[i - 1] as Contract['lifecycle'],
    })
  }

  const leases: Record<string, ScopeLease> = {}
  for (let i = 0; i < 12; i += 1) {
    const id = `s-${String(i).padStart(2, '0')}`
    const held = i < 8 ? `src/api/a${i + 1}.ts` : `src/lib/x${i - 7}.ts`
    leases[`l-${i}`] = gLease(`l-${i}`, id, [held], { taskId: i < 9 ? `T-${String(i + 1).padStart(2, '0')}` : null })
  }

  return snap({ sessions, tasks, contracts, leases })
}

test('the empty board is a state, not a void: no nodes, and the snapshot still carries the repo', () => {
  const snapshot = snap()
  const graph = buildGraph(snapshot, GNOW)
  assert.deepEqual(graph.nodes, [])
  assert.deepEqual(graph.edges, [])
  // What the placeholder states comes from the snapshot, so it is never a guess.
  assert.equal(snapshot.repo.liveBranch, 'switchboard/live')
  assert.equal(snapshot.repo.name, 'demo')
  assert.equal(snapshot.buildStatus, 'unknown')
  assert.equal(Object.keys(snapshot.sessions).length, 0)
  // A hub with contracts parsed but nobody registered is populated and session-less: the
  // board says so in a line instead of covering a drawn graph with a placeholder.
  const parsed = buildGraph(snap({ contracts: { 'c-1': gContract('c-1') } }), GNOW)
  assert.ok(parsed.nodes.length > 0)
  assert.equal(parsed.nodes.filter((n) => n.kind === 'session').length, 0)
})

test('one session, one task, one lease: the smallest populated board still lays out and labels', () => {
  const graph = buildGraph(
    snap({
      sessions: { 's-1': gSession('s-1', 'Maya', { currentTaskId: 'T-01' }) },
      tasks: { 'T-01': gTask('T-01', { status: 'in_progress', claimedBy: 's-1' }) },
      leases: { 'l-1': gLease('l-1', 's-1', ['src/api/cart.ts'], { taskId: 'T-01' }) },
    }),
    GNOW,
  )
  assert.deepEqual(graph.nodes.map((n) => n.kind).sort(), ['path', 'session', 'task'])
  const { slept, bodies } = settle(graph, 1280, 600)
  assert.equal(slept, true, 'a three-node board must reach the frame loop’s sleep')
  for (const b of bodies) assert.ok(Number.isFinite(b.x) && Number.isFinite(b.y))

  const { pos, discs, area } = labelScene(graph, 1280, 600)
  const placed = placeLabels({ nodes: graph.nodes, pos, discs, k: 1, area, keepIds: new Set(), measure })
  assert.equal(placed.length, 3, 'nothing is crowded out on a board this small')
  // Session and task carry their state word; a path tag stays quiet until the camera is
  // close enough to be reading files, and its glyph carries held/free until then.
  for (const l of placed) {
    if (l.node.kind === 'path') continue
    assert.notEqual(l.badge, '', `${l.text} lost its state word on an empty board`)
  }
})

test('the crowded board: 55 nodes still resolve to the right graph, settle, and keep every name', () => {
  const graph = buildGraph(stressSnapshot(), GNOW)
  const counts = { session: 0, task: 0, contract: 0, path: 0 }
  for (const n of graph.nodes) counts[n.kind] += 1
  assert.deepEqual(counts, { session: 12, task: 15, contract: 8, path: 20 })

  const ids = new Set(graph.nodes.map((n) => n.id))
  for (const e of graph.edges) {
    assert.ok(ids.has(e.source) && ids.has(e.target), `edge ${e.id} dangles`)
  }
  // One holds edge per live lease, the gone session's included: when a lease frees is the
  // hub's sweep to decide, and the board states the snapshot it was given.
  assert.equal(graph.edges.filter((e) => e.kind === 'holds').length, 12)
  assert.equal(graph.edges.filter((e) => e.kind === 'defines').length, 8)
  assert.equal(graph.edges.filter((e) => e.kind === 'consumes').length, 8)

  const { slept, steps } = settle(graph, 1280, 600)
  assert.equal(slept, true, `a 55-node layout must still settle (stopped after ${steps} steps)`)

  const { pos, discs, area } = labelScene(graph, 1280, 600)
  const placed = placeLabels({ nodes: graph.nodes, pos, discs, k: 1, area, keepIds: new Set(), measure })
  // What a crowd costs is path tags, never a human's name: the room has to be able to
  // read who is on the board even when the map is full.
  const labelled = new Set(placed.map((l) => l.node.id))
  for (const n of graph.nodes) {
    if (n.kind !== 'session') continue
    assert.ok(labelled.has(n.id), `session ${n.label} lost its label on a crowded board`)
  }
  for (const label of placed) {
    for (const d of discs) {
      if (d.id === label.node.id) continue
      assert.ok(!rectHitsDisc(label.box, d), `"${label.text}" landed on a glyph`)
    }
    for (const other of placed) {
      if (other === label) continue
      assert.ok(!rectsOverlap(label.box, other.box), `"${label.text}" landed on "${other.text}"`)
    }
  }
})

test('the crowded board is deterministic: the same snapshot always draws the same map', () => {
  const first = buildGraph(stressSnapshot(), GNOW)
  const second = buildGraph(stressSnapshot(), GNOW)
  assert.deepEqual(
    first.nodes.map((n) => [n.id, n.state, n.badge, n.color]),
    second.nodes.map((n) => [n.id, n.state, n.badge, n.color]),
  )
  const a = settle(first, 1280, 600)
  const b = settle(second, 1280, 600)
  assert.deepEqual(
    a.bodies.map((x) => [x.id, x.x, x.y]),
    b.bodies.map((x) => [x.id, x.x, x.y]),
  )
})

test('the built bundle carries the operator hatches, so the controls on the cards are real', () => {
  // build-board.mjs already ran in the bundle test above; this asserts what it produced.
  const bundle = fs.readFileSync(path.join(HUB_ROOT, 'board', 'dist', 'app.js'), 'utf8')
  assert.ok(bundle.includes('/v1/ops'), 'the board cannot reach the operator endpoint')
  assert.ok(bundle.includes('force_release'), 'the force-release control never made it into the bundle')
  assert.ok(bundle.includes('cancel_task'), 'the cancel control never made it into the bundle')
  // The three §24 human controls stay where they were.
  assert.ok(bundle.includes('/v1/board/actions'))
  for (const kind of ['resync', 'revert', 'note']) assert.ok(bundle.includes(kind), `${kind} control missing`)
})

// ---- the room line (board/src/readouts.ts) ----

test('the room line names who holds what, task-holders first, and a session with nothing in its hands', () => {
  const snapshot = snap({
    sessions: {
      's-1': gSession('s-1', 'Maya', { color: '#c4b5fd', currentTaskId: 'T-01' }),
      's-2': gSession('s-2', 'Dev', { color: '#fda4af', currentTaskId: null }),
      // A task already finished is not work in hand: the session reads as free.
      's-3': gSession('s-3', 'Ansh', { color: '#86efac', status: 'idle', currentTaskId: 'T-02' }),
      's-4': gSession('s-4', 'Nina', { status: 'gone', currentTaskId: null }),
    },
    tasks: {
      'T-01': gTask('T-01', { title: 'Add variantId to the cart API', status: 'in_progress', claimedBy: 's-1' }),
      'T-02': gTask('T-02', { status: 'done', claimedBy: 's-3' }),
    },
  })
  const room = roomSummary(snapshot, GNOW)

  assert.deepEqual(
    room.crew.map((c) => [c.human, c.taskId, c.taskTitle]),
    [
      ['Maya', 'T-01', 'Add variantId to the cart API'],
      ['Dev', null, null],
      ['Ansh', null, null],
    ],
    'holders lead, then the free sessions by liveness; a gone session is not crew',
  )
  assert.equal(room.working, 1)
  assert.equal(room.crew[0]!.color, '#c4b5fd', 'each name carries its own session color')
})

test('the room line states what is wrong right now, most alarming first, and says so when nothing is', () => {
  const clear = roomSummary(snap({ sessions: { 's-1': gSession('s-1', 'Maya') } }), GNOW)
  assert.deepEqual(clear.troubles, [])
  assert.equal(clear.ok, true)
  assert.equal(clear.state, 'nothing blocked', 'a clear board says so rather than saying nothing')

  const bad = roomSummary(
    snap({
      buildStatus: 'failing',
      sessions: {
        's-1': gSession('s-1', 'Maya'),
        's-2': gSession('s-2', 'Dev', { status: 'stale' }),
      },
      tasks: { 'T-03': gTask('T-03', { status: 'blocked' }) },
      denials: [
        gDenial('d-1', { at: GNOW - 10_000 }),
        // Older than the window: the rail's running tally owns this one, not the line.
        gDenial('d-2', { at: GNOW - RECENT_DENIAL_MS - 1 }),
      ],
    }),
    GNOW,
  )
  assert.deepEqual(bad.troubles, ['1 denial in the last minute', 'build failing', '1 task blocked'])
  assert.equal(bad.troubles.length, MAX_TROUBLES, 'the line never grows past its cap')
  assert.equal(bad.ok, false)
  assert.equal(bad.state, '1 denial in the last minute · build failing · 1 task blocked')

  const many = roomSummary(snap({ denials: [gDenial('d-1', { at: GNOW }), gDenial('d-2', { at: GNOW - 1 })] }), GNOW)
  assert.deepEqual(many.troubles, ['2 denials in the last minute'], 'counts are pluralised')
})

test('nothing on the map moves except a live session, a running task and a conflict', () => {
  const snapshot = snap({
    sessions: {
      's-1': gSession('s-1', 'Maya'),
      's-2': gSession('s-2', 'Dev', { status: 'idle' }),
      's-3': gSession('s-3', 'Ansh', { status: 'stale' }),
    },
    tasks: {
      'T-01': gTask('T-01', { status: 'in_progress', claimedBy: 's-1' }),
      'T-02': gTask('T-02', { status: 'open' }),
      'T-03': gTask('T-03', { status: 'blocked', claimedBy: 's-2' }),
      'T-04': gTask('T-04', { status: 'done', claimedBy: 's-2' }),
    },
    contracts: {
      'c-1': gContract('c-1', { lifecycle: 'proposed' }),
      'c-2': gContract('c-2', { lifecycle: 'changed' }),
    },
    leases: { 'l-1': gLease('l-1', 's-1', ['src/api/cart.ts']) },
    notices: [
      gNotice({
        id: 'n-1',
        kind: 'semantic_conflict',
        toSessionId: 's-2',
        relatedSessionId: 's-1',
        at: GNOW - 1000,
      }),
    ],
  })
  const graph = buildGraph(snapshot, GNOW)

  const moving = graph.nodes.filter((n) => n.pulse).map((n) => n.id)
  assert.deepEqual(moving.sort(), [sessionNodeId('s-1'), taskNodeId('T-01')].sort())
  assert.ok(
    graph.nodes.filter((n) => n.kind === 'contract').every((n) => !n.pulse),
    'a proposal is a state, not an event — decoration that pulses for a settling window is not motion with meaning',
  )
  assert.ok(graph.nodes.filter((n) => n.kind === 'path').every((n) => !n.pulse))

  const flowing = graph.edges
    .filter((e) => e.flow)
    .map((e) => e.kind)
    .sort()
  assert.deepEqual(flowing, ['claims', 'conflict'], 'only the claim on a running task and a conflict march')
  assert.ok(
    graph.edges.filter((e) => e.kind === 'claims' && !e.flow).every((e) => e.target !== taskNodeId('T-01')),
    'a claim on a task that is not running is a still line',
  )
})

test('the room line spends its width on names before titles, and never runs to two lines', () => {
  // A 1280 projector with the panels closed: three people fit with their titles.
  assert.deepEqual(crewFit(1256, 3), { shown: 3, withTitles: true })
  // The same width with twelve: every title truncated to four characters would be pixels
  // spent on nothing, so the titles come off and the names get the room instead.
  const crowded = crewFit(1256, 12)
  assert.equal(crowded.withTitles, false)
  assert.ok(crowded.shown >= 5 && crowded.shown < 12, 'some names shown, the rest a count')
  // A narrow strip between two open panels still states at least one person.
  assert.equal(crewFit(320, 9).shown >= 1, true)
  // Nobody is dropped when everybody fits.
  assert.deepEqual(crewFit(2400, 4), { shown: 4, withTitles: true })
})

test('a claim pulls tighter than a dependency, without closing the gap a label needs', () => {
  const graph = buildGraph(
    snap({
      sessions: { 's-1': gSession('s-1', 'Maya', { currentTaskId: 'T-02' }) },
      tasks: {
        'T-01': gTask('T-01'),
        'T-02': gTask('T-02', { status: 'in_progress', claimedBy: 's-1', dependsOn: ['T-01'] }),
      },
      leases: { 'l-1': gLease('l-1', 's-1', ['src/api/cart.ts']) },
    }),
    GNOW,
  )
  const byKind = (kind: string): number => graph.edges.find((e) => e.kind === kind)!.length
  assert.ok(
    byKind('claims') < byKind('depends'),
    'a claim must pull tighter than a dependency, or the map answers "what depends on what" before "who is on what"',
  )
  // And clear of the separation the collision solver enforces for a session and a task
  // (34 + 22 collide pad, 25 + 20, plus 16 padding = 117). Quoting the claim at that floor
  // was tried: it settles the pair touching, which reads beautifully at three sessions and
  // squeezes a name off the map at twelve, because labels are placed in the gaps between
  // glyphs. The pairing is carried by the edge's weight instead.
  assert.ok(byKind('claims') > 117 + 10, 'a claimed task must not settle flush against its session')
})

test('a session boxed in on every side still gets its name, out past the ring the leader line covers', () => {
  // One session at the centre of a wall of glyphs: every candidate slot inside the near
  // rings lands on one of them. A path tag may go missing in a crowd like this; a person's
  // name may not, so sessions carry one ring further out than any other kind.
  const boxedIn = gSession('s-boxed', 'Maya')
  const graph = buildGraph(snap({ sessions: { 's-boxed': boxedIn } }), GNOW)
  const node = graph.nodes[0]!
  const cx = 640
  const cy = 400
  const pos = new Map([[node.id, { x: cx, y: cy }]])
  const discs: Disc[] = [{ id: node.id, x: cx, y: cy, r: node.radius + 5 }]
  // Two concentric walls of blockers covering every direction inside the far ring.
  for (const ring of [78, 122]) {
    for (let deg = 0; deg < 360; deg += 20) {
      const r = (deg * Math.PI) / 180
      discs.push({
        id: `blocker-${ring}-${deg}`,
        x: cx + Math.cos(r) * (node.radius + ring),
        y: cy + Math.sin(r) * (node.radius + ring),
        r: 30,
      })
    }
  }
  const placed = placeLabels({
    nodes: graph.nodes,
    pos,
    discs,
    k: 1,
    area: { x: 0, y: 0, w: 1280, h: 800 },
    keepIds: new Set(),
    measure,
  })
  const label = placed.find((l) => l.node.id === node.id)
  assert.ok(label, 'the session lost its name to the crowd')
  for (const d of discs) {
    if (d.id === node.id) continue
    assert.ok(!rectHitsDisc(label.box, d), 'the name was placed on top of a glyph')
  }
})

// ---- the session panel's data model (board/src/session.ts, MULTIPLAYER §§1–3) ----

const turn = (seq: number, extra: Partial<TranscriptTurn> = {}): TranscriptTurn => ({
  seq,
  at: 1000 + seq,
  role: 'assistant',
  text: `turn ${seq}`,
  tools: [],
  ...extra,
})

test('the hash carries both credentials and the parse splits them; an empty op is no op', () => {
  assert.deepEqual(parseHashParams('#k=board-key&op=op-tok'), { k: 'board-key', op: 'op-tok' })
  assert.deepEqual(parseHashParams('#k=board-key'), { k: 'board-key', op: null })
  assert.deepEqual(parseHashParams('#op=&k=x'), { k: 'x', op: null })
  assert.deepEqual(parseHashParams(''), { k: '', op: null })
})

test('mergeTurns dedupes by seq, keeps order, and holds the same window the hub does', () => {
  const merged = mergeTurns([turn(1), turn(3)], [turn(2), turn(3, { text: 'resent differently' }), turn(4)])
  assert.deepEqual(
    merged.map((t) => t.seq),
    [1, 2, 3, 4],
  )
  // A replayed seq is the same turn: the copy already held wins.
  assert.equal(merged[2]!.text, 'turn 3')

  const flood = mergeTurns(
    [],
    Array.from({ length: TRANSCRIPT_RING + 30 }, (_, i) => turn(i)),
  )
  assert.equal(flood.length, TRANSCRIPT_RING)
  assert.equal(flood[0]!.seq, 30, 'the window drops the oldest turns, never the newest')
})

test('a tool use reads as name plus target tail; commands truncate instead of wrapping', () => {
  assert.deepEqual(toolChip({ name: 'Edit', target: 'src/api/cart.ts' }), {
    label: 'Edit · api/cart.ts',
    title: 'Edit · src/api/cart.ts',
  })
  assert.deepEqual(toolChip({ name: 'TaskCreate' }), { label: 'TaskCreate', title: 'TaskCreate' })
  const long = toolChip({ name: 'Bash', target: 'npm run build:board && npm run build && node scripts/x.mjs' })
  assert.ok(long.label.length <= 'Bash · '.length + 42)
  assert.ok(long.label.endsWith('…'))
  assert.ok(long.title.includes('scripts/x.mjs'), 'the full command survives in the title')
})

test('readTurns accepts the ring envelope, a bare array and a single SSE frame, and drops junk', () => {
  const wire = { seq: 7, at: 7007, role: 'user', text: 'hi', tools: [{ name: 'Edit', target: 'a/b.ts' }] }
  assert.deepEqual(readTurns({ ok: true, turns: [wire] }), [
    { seq: 7, at: 7007, role: 'user', text: 'hi', tools: [{ name: 'Edit', target: 'a/b.ts' }] },
  ])
  assert.equal(readTurns([wire])[0]!.seq, 7)
  assert.equal(readTurns(wire).length, 1, 'a single `event: turn` frame parses alone')
  assert.deepEqual(readTurns({ seq: 9, role: 'narrator', text: 'no' }), [], 'an unknown role is dropped')
  assert.deepEqual(readTurns('nonsense'), [])
  assert.deepEqual(readTurns(null), [])
  // Tool entries missing a name are dropped rather than rendered blank.
  assert.deepEqual(readTurns({ ...wire, tools: [{ target: 'x' }, { name: 'Read' }] })[0]!.tools, [{ name: 'Read' }])
})

test('readOperatorName takes the documented whoami spellings and rejects everything else', () => {
  assert.equal(readOperatorName({ ok: true, operator: 'ansh' }), 'ansh')
  assert.equal(readOperatorName({ name: 'maya' }), 'maya')
  assert.equal(readOperatorName({ ok: false, error: 'no such operator' }), null)
  assert.equal(readOperatorName({}), null)
  assert.equal(readOperatorName('ansh'), null)
})

const prompt = (id: string, extra: Partial<OperatorPrompt> = {}): OperatorPrompt => ({
  id,
  sessionId: 's-1',
  at: 100,
  operator: 'ansh',
  text: `prompt ${id}`,
  delivered: false,
  ...extra,
})

test('promptsFor slices one session out of the queue in delivery order', () => {
  const queue = [
    prompt('p-3', { at: 300 }),
    prompt('p-other', { sessionId: 's-2' }),
    prompt('p-1', { at: 100, delivered: true, deliveredVia: 'stop_block' }),
    prompt('p-2', { at: 200 }),
  ]
  assert.deepEqual(
    promptsFor(queue, 's-1').map((p) => p.id),
    ['p-1', 'p-2', 'p-3'],
  )
  assert.deepEqual(promptsFor(queue, 's-9'), [])
})

test('a prompt row states its delivery as a fact: queued, turn boundary, or context', () => {
  assert.match(promptStatusText(prompt('p')), /pending/)
  assert.equal(
    promptStatusText(prompt('p', { delivered: true, deliveredVia: 'stop_block' })),
    'delivered at a turn boundary',
  )
  assert.equal(promptStatusText(prompt('p', { delivered: true, deliveredVia: 'context' })), 'delivered as context')
})

/** A prompt handed to the clone's resident resumer (MULTIPLAYER §7), in a given state. */
const resumed = (resume?: OperatorPrompt['resume'], extra: Partial<OperatorPrompt> = {}): OperatorPrompt =>
  prompt('p-r', { delivered: true, deliveredAt: 200, deliveredVia: 'resume', ...(resume ? { resume } : {}), ...extra })

test('a resumed prompt never claims the run happened: hand-off, run and outcome are separate facts', () => {
  // 'delivered' on a resume means the daemon HAS THE WORDS (§7 marks at hand-off). Saying
  // "delivered as context" there — what this said before — describes a delivery that did
  // not happen, on the one path where the difference is a process on someone else's laptop.
  assert.equal(promptStatusText(resumed()), 'handed to switchboard serve — no report yet')
  assert.equal(promptStatusText(resumed({ state: 'started', at: 300 })), 'running under claude --resume')
  assert.equal(promptStatusText(resumed({ state: 'finished', at: 400 })), 'the resumed run finished')
  assert.equal(promptStatusText(resumed({ state: 'failed', at: 400 })), 'the resumed run failed')
  assert.match(promptStatusText(resumed({ state: 'cancelling', at: 400 })), /^cancelling — the daemon has not reported/)
  assert.equal(promptStatusText(resumed({ state: 'cancelled', at: 400 })), 'the resumed run was cancelled')
  // Shape, not colour alone (board.css): each phase has its own mark.
  assert.equal(promptMark(prompt('p')), '◌')
  assert.equal(promptMark(prompt('p', { delivered: true, deliveredVia: 'stop_block' })), '✓')
  assert.equal(promptMark(resumed()), '⟳')
  assert.equal(promptMark(resumed({ state: 'cancelling', at: 400 })), '⟳')
  assert.equal(promptMark(resumed({ state: 'finished', at: 400 })), '✓')
  assert.equal(promptMark(resumed({ state: 'cancelled', at: 400 })), '✕')
})

test("the daemon's report is shown as its own words, cleaned and capped like any machine text", () => {
  assert.equal(promptDetailText(prompt('p')), null)
  assert.equal(promptDetailText(resumed({ state: 'started', at: 300 })), null)
  assert.equal(
    promptDetailText(resumed({ state: 'failed', at: 400, detail: 'Exit 1 after 12s.' })),
    'Exit 1 after 12s.',
  )
  // Control characters a terminal would have eaten never reach the panel.
  assert.equal(promptDetailText(resumed({ state: 'failed', at: 400, detail: '[31mExit 1[0m\r\n' })), 'Exit 1\n')
  // A detail that is only control characters is no detail: an empty line would imply the
  // daemon said something it did not.
  assert.equal(promptDetailText(resumed({ state: 'failed', at: 400, detail: ' ' })), null)
  const long = promptDetailText(resumed({ state: 'failed', at: 400, detail: 'x'.repeat(900) }))
  assert.equal(long?.length, TOOL_EXCERPT_CAP)
})

test('the drawer offers to stop a resume only while one is in flight (MULTIPLAYER §8)', () => {
  assert.deepEqual(resumeControlState([]), { kind: 'none' })
  // A prompt still queued has no run to stop, and neither do the two hook-borne paths.
  assert.equal(resumeControlState([prompt('p')]).kind, 'none')
  assert.equal(resumeControlState([prompt('p', { delivered: true, deliveredVia: 'stop_block' })]).kind, 'none')
  assert.equal(resumeControlState([prompt('p', { delivered: true, deliveredVia: 'context' })]).kind, 'none')

  // Handed over and not yet reported: cancellable, and the panel must not call it running.
  const handedOff = resumeControlState([resumed()])
  assert.equal(handedOff.kind, 'cancellable')
  assert.equal(handedOff.kind === 'cancellable' && handedOff.started, false)
  const started = resumeControlState([resumed({ state: 'started', at: 300 })])
  assert.equal(started.kind === 'cancellable' && started.started, true)

  // Asked for and not yet answered: stated, and never offered a second time.
  assert.equal(resumeControlState([resumed({ state: 'cancelling', at: 400 })]).kind, 'cancelling')
  // Settled, whichever way: nothing left to stop.
  for (const state of ['finished', 'failed', 'cancelled'] as const) {
    assert.equal(resumeControlState([resumed({ state, at: 400 })]).kind, 'none', `${state} is settled`)
  }
})

test('a settled resume does not resurrect the stop control for the run before it', () => {
  // One clone runs one resume at a time (§7), so what matters is whether ANY prompt is
  // still in flight — the newest settled one must not mask an older live one, and an
  // older settled one must not offer a stop for a run that already ended.
  const older = resumed({ state: 'started', at: 300 }, { id: 'p-old', at: 100 })
  const newer = resumed({ state: 'finished', at: 500 }, { id: 'p-new', at: 400 })
  assert.equal(resumeControlState([newer, older]).kind, 'cancellable')
  const bothSettled = [
    resumed({ state: 'cancelled', at: 300 }, { id: 'p-old', at: 100 }),
    resumed({ state: 'finished', at: 500 }, { id: 'p-new', at: 400 }),
  ]
  assert.equal(resumeControlState(bothSettled).kind, 'none')
  // Cancelling wins over an older in-flight prompt: one stop is on its way for the clone.
  const cancelling = [older, resumed({ state: 'cancelling', at: 600 }, { id: 'p-new', at: 400 })]
  assert.equal(resumeControlState(cancelling).kind, 'cancelling')
})

test('the tier gate is silent at control and states the missing credential everywhere else', () => {
  assert.equal(controlGate({ kind: 'control', operator: 'ansh' }), null)
  for (const tier of [{ kind: 'view' } as const, { kind: 'invalid' } as const, { kind: 'checking' } as const]) {
    const gate = controlGate(tier)
    assert.ok(gate !== null && gate.length > 0, `${tier.kind} states its gate`)
  }
  assert.match(controlGate({ kind: 'view' }) ?? '', /operator token/)
  assert.match(controlGate({ kind: 'invalid' }) ?? '', /not one this hub recognises/)
  assert.match(CONTROL_HINT, /operator token/)
})

test('an ended session is offered its real resume command, never a fake composer', () => {
  assert.equal(resumeCommand('abc-123'), 'claude --resume abc-123')
})

test('operator prompts ride the board snapshot, so pending flips to delivered with the frame', () => {
  // Deliberate (types.ts OperatorPrompt): the queue is WAL-logged state, not a transcript
  // — the drawer renders pending rows from the same snapshot that moves everything else.
  const store = makeStore()
  store.mutate(
    'prompt.queue',
    {
      prompt: { id: 'p-1', sessionId: 's-1', at: 2000, operator: 'ansh', text: 'OPERATOR-WORDS-e2e', delivered: false },
    },
    2000,
  )
  const sanitized = sanitizeForBoard(store.state)
  assert.equal(sanitized.prompts.length, 1)
  assert.equal(sanitized.prompts[0]!.text, 'OPERATOR-WORDS-e2e')
  assert.equal(sanitized.prompts[0]!.delivered, false)
  // The delivery mark arrives by the same road: one mutation, the next frame carries it.
  store.mutate('prompt.delivered', { ids: ['p-1'], deliveredAt: 2500, via: 'stop_block' }, 2500)
  const after = promptsFor(sanitizeForBoard(store.state).prompts, 's-1')
  assert.equal(after[0]!.delivered, true)
  assert.equal(promptStatusText(after[0]!), 'delivered at a turn boundary')
})

test('latestActivity answers "what just changed" and is absent before anything has', () => {
  assert.equal(latestActivity(snap()), null)
  const s = snap({
    activity: [
      { at: 100, text: 'first', severity: 'info' },
      { at: 300, text: 'newest', sessionId: 's-1', severity: 'warn' },
      { at: 200, text: 'middle', severity: 'info' },
    ],
  })
  assert.equal(latestActivity(s)?.text, 'newest')
})

test('the built bundle carries the session drawer and never a localStorage write for the op token', () => {
  // build-board.mjs already ran in the bundle test above; this asserts what it produced.
  const bundle = fs.readFileSync(path.join(HUB_ROOT, 'board', 'dist', 'app.js'), 'utf8')
  assert.ok(bundle.includes('/transcript?op='), 'the ring fetch never made it into the bundle')
  assert.ok(bundle.includes('/stream?op='), 'the per-session stream never made it into the bundle')
  assert.ok(bundle.includes('/v1/ops/prompt'), 'the composer cannot reach the prompt endpoint')
  assert.ok(bundle.includes('/v1/ops/whoami'), 'the tier check cannot reach whoami')
  assert.ok(!bundle.includes('localStorage'), 'the op token must live in memory only (MULTIPLAYER §1)')
  assert.ok(bundle.includes('tool-result'), 'the verbose tool_result disclosure is not in the bundle')
  assert.ok(bundle.includes('/v1/ops/resume/cancel'), 'the resume stop cannot reach its endpoint (§8)')
  assert.ok(bundle.includes('stop this resume'), 'the resume stop control never made it into the bundle')
})

// ---- verbose transcript detail (MULTIPLAYER §2 addendum: "transcriptDetail") ----

test('an excerpt is elided in its MIDDLE, so the head and the exit status both survive', () => {
  assert.equal(elideMiddle('short', 400), 'short')
  const long = 'HEAD'.padEnd(500, 'x') + 'TAIL'
  const cut = elideMiddle(long, 400)
  assert.equal(cut.length, 400, 'the cap is exact, not approximate')
  assert.ok(cut.startsWith('HEAD'), 'the head says what ran')
  assert.ok(cut.endsWith('TAIL'), 'the tail says how it ended — a tail-truncation would lose it')
  assert.ok(cut.includes(' … '), 'the elision is stated rather than silent')
})

test('an excerpt is program output, so control characters are stripped before it is shown', () => {
  // A real `npm test` line: ANSI colour runs, a carriage return from a progress bar, a NUL.
  const raw = '\u001b[32mPASS\u001b[0m tests\r\nran 3\u0000 files\u0007'
  assert.equal(excerptText(raw), 'PASS tests\nran 3 files')
  assert.equal(excerptText('kept\ttabs\nand newlines'), 'kept\ttabs\nand newlines')
  assert.equal(excerptText('x'.repeat(TOOL_EXCERPT_CAP + 50)).length, TOOL_EXCERPT_CAP)
})

test('readTurns carries a verbose excerpt, holds the cap itself, and leaves summary turns alone', () => {
  const verbose = readTurns({
    seq: 3,
    at: 30,
    role: 'assistant',
    text: 'ran it',
    tools: [{ name: 'Bash', target: 'npm test', excerpt: 'ok, 3 passed' }],
  })
  assert.deepEqual(verbose[0]!.tools, [{ name: 'Bash', target: 'npm test', excerpt: 'ok, 3 passed' }])

  // Default detail: no excerpt on the wire, and none invented here.
  const summary = readTurns({
    seq: 3,
    at: 30,
    role: 'assistant',
    text: 'ran it',
    tools: [{ name: 'Bash', target: 'npm test' }],
  })
  assert.deepEqual(summary[0]!.tools, [{ name: 'Bash', target: 'npm test' }])

  // The panel is the last boundary before a browser: a caller that reached the hub's
  // transcript endpoint with a megabyte of output still gets capped here.
  const hostile = readTurns({
    seq: 4,
    at: 40,
    role: 'assistant',
    text: '',
    tools: [{ name: 'Bash', excerpt: 'y'.repeat(50_000) }],
  })
  assert.equal(hostile[0]!.tools[0]!.excerpt?.length, TOOL_EXCERPT_CAP)

  // An excerpt that is nothing but control characters is absent, not an empty disclosure.
  const empty = readTurns({
    seq: 5,
    at: 50,
    role: 'assistant',
    text: 'x',
    tools: [{ name: 'Bash', excerpt: '\u0000\u0007' }],
  })
  assert.deepEqual(empty[0]!.tools, [{ name: 'Bash' }])
})

// ---- the drawer's rendered tree (board/test/drawer-render.mjs) ----

/**
 * The component tree is rendered by a spawned probe rather than imported here: the hub's
 * root tsconfig has no DOM lib on purpose (nothing under src/ may touch `window`), so a
 * board .tsx in this program would be a typecheck failure rather than a test. The probe
 * runs under tsx, prints the markup, and the assertions stay in this file.
 */
function renderedDrawers(): Record<string, string> {
  const out = execFileSync(
    path.join(HUB_ROOT, 'node_modules', '.bin', 'tsx'),
    ['--tsconfig', 'board/tsconfig.json', 'board/test/drawer-render.mjs'],
    { cwd: HUB_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  )
  return JSON.parse(out) as Record<string, string>
}

test('opening a session drawer shows THAT session: its human, machine, task, lease and refusals', () => {
  const r = renderedDrawers()
  assert.match(r.control!, /drawer-name[^>]*>Maya</)
  assert.match(r.control!, /active · maya-mbp/)
  assert.match(r.control!, /T-01 — Add variantId to the cart API/)
  assert.match(r.control!, /src\/api\/cart\.ts/)
  assert.match(r.control!, /3<\/b> commits behind live/)
  assert.match(r.control!, /refused behind this lease/)
  assert.match(r.control!, /judged co-located/)
  // A session id the snapshot no longer carries states that, rather than rendering blank.
  assert.match(r.missing!, /not in the snapshot/)
  assert.match(r.missing!, /no longer in the hub snapshot/)
  assert.ok(!r.missing!.includes('<textarea'), 'a session that is gone gets no composer')
})

test('at the control tier the drawer carries the conversation, the queue and the composer', () => {
  const r = renderedDrawers()
  assert.match(r.control!, /drawer-strip">conversation · live</)
  assert.ok(r.control!.includes('class="convo"'), 'the conversation pane is absent at the control tier')
  assert.ok(r.control!.includes('<textarea'), 'the composer is absent at the control tier')
  assert.match(r.control!, /send prompt/)
  // The pending prompt rides the ordinary snapshot, so it is in the first paint.
  assert.match(r.control!, /prompt-row pending/)
  assert.match(r.control!, /pending: delivered when the agent finishes its turn/)
  // Controls unlock with the token: resync in the open, the escape hatches folded.
  assert.match(r.control!, /pause and resync/)
  assert.match(r.control!, /operator actions/)
})

test('at the view tier the conversation and composer are absent, and the panel states why', () => {
  const r = renderedDrawers()
  for (const [tier, expected] of [
    ['view', /view-only/],
    ['invalid', /not one this hub recognises/],
    ['checking', /being checked with the hub/],
  ] as const) {
    const html = r[tier]!
    assert.ok(!html.includes('class="convo"'), `${tier}: the conversation must not render`)
    assert.ok(!html.includes('<textarea'), `${tier}: the composer must not render`)
    assert.ok(!html.includes('pause and resync'), `${tier}: session controls must not render`)
    assert.ok(!html.includes('drawer-strip'), `${tier}: there is no conversation to name`)
    assert.match(html, /drawer-gate-title">conversation &amp; controls/)
    assert.match(html, expected)
    // The facts are still the point of the panel at view tier.
    assert.match(html, /commits behind live/)
  }
  // The gate is stated once, by the drawer — the facts body stays silent about it.
  assert.equal(r.view!.match(/view-only/g)?.length, 1)
})

test('an ended session is stated with its resume command instead of a composer that queues into nothing', () => {
  const r = renderedDrawers()
  assert.ok(!r.ended!.includes('<textarea'), 'an ended session must not be offered a composer')
  assert.match(r.ended!, /claude --resume s-maya/)
  assert.match(r.ended!, /would have no hook to ride/)
  // The transcript is still readable after the session ends; only the driving stops.
  assert.ok(r.ended!.includes('class="convo"'))
  assert.match(r.ended!, /drawer-strip">conversation</)
  assert.ok(!r.ended!.includes('conversation · live'), 'a gone session cannot produce more turns')
})

test('a running resume can be stopped from the drawer, and it takes two steps (MULTIPLAYER §8)', () => {
  const r = renderedDrawers()
  assert.match(r.resumeStarted!, /class="drawer-resume"/)
  assert.match(r.resumeStarted!, /running under claude --resume on maya-mbp/)
  assert.match(r.resumeStarted!, /stop this resume/)
  // A bare one-click would stop someone's agent on a mis-click: the consequence and the
  // confirm are behind the first press, exactly as revert's are.
  assert.ok(!r.resumeStarted!.includes('confirm stop'), 'the confirm must not be in the first paint')
  assert.ok(!r.resumeStarted!.includes('SIGTERM'), 'the warning belongs behind the first press')

  // Handed over but unreported: the offer stands, and the wording does not claim a run.
  assert.match(r.resumeHandedOff!, /has the words and has not reported the run yet/)
  assert.match(r.resumeHandedOff!, /stop this resume/)
})

test('a cancel already asked for reads as cancelling, and is not offered again', () => {
  const r = renderedDrawers()
  assert.match(r.resumeCancelling!, /class="drawer-resume cancelling"/)
  assert.match(r.resumeCancelling!, /Cancelling: the hub is holding the stop for maya-mbp/)
  // Honest about who has it: the hub, until the daemon's next poll answers.
  assert.match(r.resumeCancelling!, /takes it on its next poll/)
  assert.ok(!r.resumeCancelling!.includes('stop this resume'), 'a second stop must not be offered')
  assert.match(r.resumeCancelling!, /⟳ cancelling — the daemon has not reported the kill yet/)

  // Settled: the control is gone and the daemon's own account of the kill is shown.
  assert.ok(!r.resumeCancelled!.includes('drawer-resume'), 'a cancelled run has nothing left to stop')
  assert.match(r.resumeCancelled!, /✕ the resumed run was cancelled/)
  assert.match(r.resumeCancelled!, /class="prompt-detail">Stopped by operator ansh after 41s/)
  assert.ok(!r.resumeFinished!.includes('drawer-resume'), 'a finished run has nothing left to stop')
})

test('the drawer, view tier: board prompts are listed without their text, and an intent is not shown', () => {
  const r = renderedDrawers()
  assert.match(r.view!, /prompts from the board/)
  assert.match(r.view!, /ansh · board/)
  assert.match(r.view!, /text shown to operators only/)
  assert.ok(!r.view!.includes('note the new shape in the summary'))
  assert.ok(!r.view!.includes('card-quote'), 'an empty quote was drawn where the intent was')
  assert.match(r.control!, /note the new shape in the summary/)
  assert.ok(!r.control!.includes('text shown to operators only'))
})

test('stopping a resume is control tier: the projector link is not offered it', () => {
  const r = renderedDrawers()
  assert.ok(!r.resumeView!.includes('drawer-resume'), 'the view tier was offered a resume control')
  assert.ok(!r.resumeView!.includes('stop this resume'))
  assert.match(r.resumeView!, /view-only/)
})

test('a verbose tool chip opens onto its output; a summary chip has nothing to open', () => {
  const r = renderedDrawers()
  assert.match(r.turnVerbose!, /<details class="tool-detail">/)
  assert.ok(!/<details[^>]*\bopen\b/.test(r.turnVerbose!), 'the excerpt is collapsed until it is asked for')
  assert.match(r.turnVerbose!, /<summary class="tool-chip open-able" title="Bash · npx tsc --noEmit">/)
  assert.ok(r.turnVerbose!.includes('<pre class="tool-result">'))
  assert.ok(r.turnVerbose!.includes('error TS2322'), 'the excerpt itself never reached the panel')

  assert.ok(!r.turnSummary!.includes('<details'), 'a summary-detail chip must not pretend to have output')
  assert.match(r.turnSummary!, /<span class="tool-chip" title="Bash · npx tsc --noEmit">/)
})

test('an excerpt is bytes from another machine: it is displayed, never interpreted', () => {
  const r = renderedDrawers()
  // The literal markup the command printed is nowhere in the tree; only its escaped form.
  assert.ok(!r.turnHostile!.includes('<img'), 'an excerpt reached the panel as live markup')
  assert.ok(!r.turnHostile!.includes('<script'), 'an excerpt reached the panel as a live script')
  assert.ok(r.turnHostile!.includes('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;'))
  assert.ok(r.turnHostile!.includes('&amp;'), 'the text itself survives, escaped')
})
