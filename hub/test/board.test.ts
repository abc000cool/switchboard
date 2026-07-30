// Board serving tests: sanitization (tokens/caches never leave the process),
// key gate on the SSE stream, snapshot frames on store mutation, action
// validation, and the esbuild bundle actually producing board/dist/app.js.

import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Store, emptyState } from '../src/state.ts'
import { createBoardRoutes, sanitizeForBoard } from '../src/http/board.ts'
import type { BoardDeps } from '../src/http/board.ts'

const HUB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SECRET_TOKEN = 'SECRET-MACHINE-TOKEN-a1b2c3'
const SECRET_CACHE = 'SECRET-CACHE-VALUE-x9y8'
const BOARD_KEY = 'k-good-board-key'

function makeStore(): Store {
  const store = new Store(
    emptyState({ name: 'demo', remote: 'file:///origin', baseBranch: 'main', liveBranch: 'switchboard/live' }),
    null,
  )
  store.mutate(
    'machineToken.add',
    { token: { token: SECRET_TOKEN, cloneId: 'clone-1', machine: 'mba', createdAt: 1000 } },
    1000,
  )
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

function startHarness(): Promise<Harness> {
  const store = makeStore()
  const calls: Harness['calls'] = { resync: [], revert: [], note: [] }
  const revertResult: Harness['revertResult'] = { value: { result: 'green' } }
  const deps: BoardDeps = {
    store,
    boardKey: BOARD_KEY,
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

    h.store.mutate(
      'activity.add',
      { entry: { at: 5000, text: 'TRIGGERED-BY-MUTATION', severity: 'info' } },
      5000,
    )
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
