// `switchboard watch` tests — the mock-hub + spawn pattern from cli.test.ts, in
// this feature's own file. The lifecycle tests drive ONE long-running watcher
// spawned from the TS sources (node strips types natively; no dist rebuild), so
// signals land on the watcher itself and the heartbeat daemon it spawns is the
// committed dist/hook.mjs — the same bundle an enrolled clone would hold.

import assert from 'node:assert/strict'

// Same CI posture as cli.test.ts: a loaded shared runner can stall a localhost
// roundtrip past the 2.5s product deadline, at which point calls CORRECTLY fail
// open and every hub-shape assertion fails with them.
if (process.env.CI) process.env.SWITCHBOARD_HUB_TIMEOUT_MS ??= '15000'
import { spawn, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, before, describe, test } from 'node:test'

const pkgRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
// The BUILT bundle, not the TS source: `npm test` builds first, the engines floor
// (>=22.13) predates node's own type-stripping, and the dist path is the one users
// run — a lifecycle test through src would pass on a machine where the shipped
// command cannot start.
const cliBin = path.join(pkgRoot, 'dist', 'switchboard.mjs')
const distHook = path.join(pkgRoot, 'dist', 'hook.mjs')

function sh(cwd: string, cmd: string, args: string[]): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', timeout: 20_000 })
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
}

function gitOut(cwd: string, ...args: string[]): string {
  const r = sh(cwd, 'git', args)
  assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`)
  return r.stdout.trim()
}

function makeRepo(): string {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'swb-watch-'))
  gitOut(repo, 'init', '-b', 'main')
  gitOut(repo, 'config', 'user.name', 'Test Human')
  gitOut(repo, 'config', 'user.email', 'test@example.com')
  gitOut(repo, 'config', 'commit.gpgsign', 'false')
  writeFileSync(path.join(repo, 'README.md'), 'seed\n')
  gitOut(repo, 'add', '.')
  gitOut(repo, 'commit', '-m', 'seed')
  return repo
}

/**
 * What an initialized+enrolled clone holds, laid down by hand: config.json, the
 * committed hook bundle (the heartbeat daemon the watcher spawns IS that
 * bundle), and — unless the test is about its absence — a local.json with a
 * clone token. The whole .switchboard/ dir is gitignored so the watcher's own
 * sweep can never commit the clone's state files.
 */
function installSwitchboard(repo: string, hubUrl: string, opts?: { enrolled?: boolean }): void {
  const dir = path.join(repo, '.switchboard')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    path.join(dir, 'config.json'),
    JSON.stringify({
      hubUrl,
      repoKey: 'watch-test',
      baseBranch: 'main',
      liveBranch: 'switchboard/live',
      buildCmd: 'true',
      testCmd: 'true',
    }),
  )
  copyFileSync(distHook, path.join(dir, 'hook.mjs'))
  if (opts?.enrolled !== false) {
    writeFileSync(
      path.join(dir, 'local.json'),
      JSON.stringify({ cloneId: 'clone-watch', machineToken: 'aa'.repeat(16), cloneToken: 'tok-watch' }),
      { mode: 0o600 },
    )
  }
  writeFileSync(path.join(repo, '.gitignore'), '.switchboard/\n')
  gitOut(repo, 'add', '.gitignore')
  gitOut(repo, 'commit', '-m', 'ignore switchboard state')
}

type HubRequest = { path: string; body: any; auth: string | undefined }

function startMockHub(responses: Map<string, unknown>): Promise<{
  url: string
  requests: HubRequest[]
  close: () => Promise<void>
}> {
  const requests: HubRequest[] = []
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      let body: any = null
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        body = null
      }
      const urlPath = (req.url ?? '').split('?')[0] ?? ''
      requests.push({ path: urlPath, body, auth: req.headers.authorization })
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify(responses.get(urlPath) ?? {}))
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number }
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        requests,
        close: () => new Promise((r) => server.close(() => r())),
      })
    })
  })
}

async function waitFor(cond: () => boolean, timeoutMs = 8_000): Promise<void> {
  // The CI floor from cli.test.ts: waitFor returns the moment the condition
  // holds, so widening the budget costs nothing on green — it only stops runner
  // stalls from reading as failures.
  const budget = process.env.CI ? Math.max(timeoutMs, 30_000) : timeoutMs
  const start = Date.now()
  while (!cond()) {
    assert.ok(Date.now() - start < budget, 'condition not reached in time')
    await new Promise((r) => setTimeout(r, 25))
  }
}

function killPidFile(repo: string, name: string): void {
  const pidFile = path.join(repo, '.switchboard', name)
  if (!existsSync(pidFile)) return
  const pid = Number(readFileSync(pidFile, 'utf8').trim())
  if (Number.isInteger(pid) && pid > 0) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // already gone
    }
  }
  rmSync(pidFile, { force: true })
}

type WatchChild = {
  proc: ReturnType<typeof spawn>
  stdout: () => string
  stderr: () => string
  exit: Promise<number | null>
}

function spawnWatch(repo: string, args: string[] = []): WatchChild {
  const proc = spawn(process.execPath, [cliBin, 'watch', ...args], {
    cwd: repo,
    // A fast daemon cadence so the heartbeat assertions fit a test budget.
    env: { ...process.env, SWITCHBOARD_HEARTBEAT_MS: '250' },
  })
  let out = ''
  let err = ''
  proc.stdout!.on('data', (d: Buffer) => (out += d.toString()))
  proc.stderr!.on('data', (d: Buffer) => (err += d.toString()))
  const exit = new Promise<number | null>((resolve) => proc.on('close', (code) => resolve(code)))
  proc.stdin!.end()
  return { proc, stdout: () => out, stderr: () => err, exit }
}

describe('switchboard watch against a mock hub', () => {
  const responses = new Map<string, unknown>()
  let hub: Awaited<ReturnType<typeof startMockHub>>
  let repo: string
  let w: WatchChild | null = null
  let sid = ''

  before(async () => {
    hub = await startMockHub(responses)
    repo = makeRepo()
    installSwitchboard(repo, hub.url)
  })

  after(async () => {
    if (w !== null) {
      try {
        w.proc.kill('SIGKILL')
      } catch {
        // already gone
      }
    }
    killPidFile(repo, 'heartbeat.pid')
    killPidFile(repo, 'bgsync.pid')
    await hub.close()
    rmSync(repo, { recursive: true, force: true })
  })

  test('refuses an unenrolled clone in plain words, exit 1, without touching the hub', async () => {
    const bare = makeRepo()
    try {
      installSwitchboard(bare, hub.url, { enrolled: false })
      const refused = spawnWatch(bare)
      const code = await refused.exit
      assert.equal(code, 1)
      assert.match(refused.stderr(), /not enrolled/)
      assert.match(refused.stderr(), /switchboard join/)
      // The watcher never invents an unauthenticated path: no request was sent.
      assert.equal(hub.requests.length, 0)
    } finally {
      rmSync(bare, { recursive: true, force: true })
    }
  })

  test('registers a watch session with the clone bearer token and heartbeats it', async () => {
    responses.set('/v1/hooks/session-start', { context: 'Board state: T-01 open.' })
    w = spawnWatch(repo, ['--interval', '200'])

    await waitFor(() => hub.requests.some((q) => q.path === '/v1/hooks/session-start'))
    const reg = hub.requests.find((q) => q.path === '/v1/hooks/session-start')!
    // Identity rides the credential; every body field is a claim the hub checks
    // against it.
    assert.equal(reg.auth, 'Bearer tok-watch')
    assert.equal(reg.body.agentKind, 'watch')
    assert.equal(reg.body.humanName, 'watch:Test Human') // --name default: honest about what it is
    assert.equal(reg.body.cloneId, 'clone-watch')
    sid = reg.body.sessionId
    assert.match(sid, /^[0-9a-f-]{36}$/)
    assert.equal(reg.body.workBranch, `switchboard/${sid.slice(0, 8)}`)
    assert.equal(gitOut(repo, 'rev-parse', '--abbrev-ref', 'HEAD'), `switchboard/${sid.slice(0, 8)}`)

    // The start banner: who it registered as, the interval, the advisory stance —
    // and the hub's seed context printed for the human.
    // It is two writes, so wait for the second.
    await waitFor(() => w!.stdout().includes('advisory'))
    assert.match(w!.stdout(), /watch:Test Human/)
    assert.match(w!.stdout(), /200ms/)
    await waitFor(() => w!.stdout().includes('Board state: T-01 open.'))

    // The detached daemon (the committed hook bundle) beats for this session with
    // the same bearer token.
    await waitFor(() =>
      hub.requests.some(
        (q) => q.path === '/v1/hooks/heartbeat' && q.body?.sessionId === sid && q.auth === 'Bearer tok-watch',
      ),
    )
  })

  test('an appearing edit is micro-committed and reported within an interval, and the hub notice is printed', async () => {
    responses.set('/v1/hooks/post-tool-use', { context: 'src/app.ts is held by Maya — a fact, not a gate.' })
    writeFileSync(path.join(repo, 'notes.md'), 'observed\n')

    await waitFor(() => hub.requests.some((q) => q.path === '/v1/hooks/post-tool-use'))
    const report = hub.requests.find((q) => q.path === '/v1/hooks/post-tool-use')!
    assert.equal(report.auth, 'Bearer tok-watch')
    assert.equal(report.body.sessionId, sid)
    assert.equal(report.body.toolName, 'watch')
    assert.deepEqual(report.body.paths, ['notes.md'])
    assert.equal(report.body.commit.branch, `switchboard/${sid.slice(0, 8)}`)
    assert.equal(report.body.commit.sha, gitOut(repo, 'rev-parse', 'HEAD'))
    // The commit is the exact Bash-attribution sweep, message included.
    assert.equal(gitOut(repo, 'log', '-1', '--pretty=%s'), `[switchboard] session=${sid} Bash: 1 files`)
    // Awareness is stdout in this mode: the denial-shaped text an agent would
    // have been told is printed for the human driving the foreign agent.
    await waitFor(() => w!.stdout().includes('held by Maya'))
  })

  test('a quiet tree posts nothing — the post-tool-use count stays flat across intervals', async () => {
    const count = () => hub.requests.filter((q) => q.path === '/v1/hooks/post-tool-use').length
    const flat = count()
    await new Promise((r) => setTimeout(r, 1_000)) // ~5 intervals at --interval 200
    assert.equal(count(), flat)
  })

  test('SIGTERM posts the session-end a real SessionEnd sends, stops the heartbeat, exits 0', async () => {
    w!.proc.kill('SIGTERM')
    await waitFor(() => hub.requests.some((q) => q.path === '/v1/hooks/session-end'))
    const end = hub.requests.find((q) => q.path === '/v1/hooks/session-end')!
    assert.equal(end.auth, 'Bearer tok-watch')
    assert.equal(end.body.sessionId, sid)
    assert.equal(end.body.cloneId, 'clone-watch')
    const code = await w!.exit
    assert.equal(code, 0)
    assert.ok(!existsSync(path.join(repo, '.switchboard', 'heartbeat.pid')), 'the heartbeat pidfile is cleaned up')
    w = null
  })
})

describe('files that were here before', () => {
  test('watch and run leave them and new secrets out, and print which', async () => {
    const hub = await startMockHub(new Map())
    const repo = makeRepo()
    let w: WatchChild | null = null
    try {
      installSwitchboard(repo, hub.url)
      writeFileSync(path.join(repo, 'private.txt'), 'mine\n')
      const files = () => gitOut(repo, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n')

      const make = "const fs=require('fs');fs.writeFileSync('ran.txt','x');fs.writeFileSync('.env','KEY=1')"
      const ran = await new Promise<string>((resolve) => {
        // `--its-own-option` belongs to the wrapped command.
        const args = ['run', '--', process.execPath, '-e', make, '--', '--its-own-option']
        const child = spawn(process.execPath, [cliBin, ...args], { cwd: repo })
        let out = ''
        child.stdout.on('data', (d: Buffer) => (out += d.toString()))
        child.on('close', () => resolve(out))
      })
      assert.match(ran, /`private\.txt`/)
      assert.match(ran, /`\.env`/)
      assert.ok(files().includes('ran.txt'))

      w = spawnWatch(repo, ['--interval', '200'])
      await waitFor(() => w!.stdout().includes('`private.txt`'))
      writeFileSync(path.join(repo, 'watched.txt'), 'x')
      writeFileSync(path.join(repo, 'server.pem'), 'x')
      await waitFor(() => files().includes('watched.txt') && w!.stdout().includes('`server.pem`'))
      await new Promise((r) => setTimeout(r, 700))
      assert.equal(w.stdout().split('`server.pem`').length, 2, 'said once')
      for (const f of ['private.txt', '.env', 'server.pem']) assert.ok(!files().includes(f), f)
    } finally {
      w?.proc.kill('SIGTERM')
      await w?.exit
      await hub.close()
      rmSync(repo, { recursive: true, force: true })
    }
  })
})
