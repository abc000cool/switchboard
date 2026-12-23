// `switchboard-hub up` (src/up.ts) — the pure parts CI can hold: where the hub would
// point (origin remote → derived data dir), the refusal sentences, the recorded state
// `--stop` and a second run read, and the flag passthrough. The boot itself (spawn,
// board-key wait, enrolment) is covered by the round's live smoke, not here.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'

import { boardLinkLines, repoKeyFrom } from '../src/config.ts'
import { HubRepo } from '../src/sync/git.ts'
import { withoutUrlPassword } from '../src/sync/remote-url.ts'
import {
  passthroughArgs,
  pidAlive,
  readUpState,
  recordedHub,
  resolveUpTarget,
  teammateUrls,
  UP_STATE_FILE,
  upReport,
} from '../src/up.ts'
import { demoLeases, demoSteps, stopDemo } from '../src/demo.ts'

const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'sb-up-'))
const git = (cwd: string, ...args: string[]): void => {
  execFileSync('git', args, { cwd, stdio: 'ignore' })
}

/** Below 32768, where Linux starts handing out ports by itself: a hub whose port is taken never comes up. */
const freePort = (): number => 20_000 + Math.floor(Math.random() * 12_000)

// ------------------------------------------------------------ target resolution

test('up refuses outside a git repository root, naming what it needs', () => {
  const dir = tmp()
  const res = resolveUpTarget(dir, dir)
  assert.equal(res.ok, false)
  if (!res.ok) assert.match(res.refusal, /not a git repository root/)
})

test('up refuses a SUBDIRECTORY of a repo — the root is where .git lives', () => {
  const dir = tmp()
  git(dir, 'init', '-q')
  const sub = path.join(dir, 'src')
  fs.mkdirSync(sub)
  const res = resolveUpTarget(sub, dir)
  assert.equal(res.ok, false)
  if (!res.ok) assert.match(res.refusal, /repository root/)
})

test('up refuses a repo with no origin remote, and says why', () => {
  const dir = tmp()
  git(dir, 'init', '-q')
  const res = resolveUpTarget(dir, dir)
  assert.equal(res.ok, false)
  if (!res.ok) {
    // The refusal must carry the reason (origin-based sync) and both ways out
    // (create an origin, or the demo) — it is the stranger's first impression.
    assert.match(res.refusal, /no origin remote/)
    assert.match(res.refusal, /git remote add origin/)
    assert.match(res.refusal, /demo/)
  }
})

test('up resolves the origin remote and derives the hub data dir from it', () => {
  const home = tmp()
  const dir = tmp()
  git(dir, 'init', '-q')
  git(dir, 'remote', 'add', 'origin', 'https://example.com/team/widget.git')
  const res = resolveUpTarget(dir, home)
  assert.equal(res.ok, true)
  if (res.ok) {
    assert.equal(res.remote, 'https://example.com/team/widget.git')
    // The dir must MATCH what `start --repo <remote>` derives by default — that
    // identity is what lets join-key/operator resolve by --repo alone.
    assert.equal(res.dataDir, path.join(home, '.switchboard-hub', repoKeyFrom(res.remote)))
    // And it must live under the data root, never inside the repo: a stray file in
    // the working tree would be swept into a session's micro-commit.
    assert.ok(!res.dataDir.startsWith(dir + path.sep))
  }
})

// ------------------------------------------------------------------- up state

test('readUpState: absent, malformed and truncated files all read as null', () => {
  const dir = tmp()
  const statePath = path.join(dir, UP_STATE_FILE)
  assert.equal(readUpState(statePath), null)
  fs.writeFileSync(statePath, 'not json {')
  assert.equal(readUpState(statePath), null)
  fs.writeFileSync(statePath, JSON.stringify({ hubUrl: 'http://127.0.0.1:7420' })) // no pid
  assert.equal(readUpState(statePath), null)
  fs.writeFileSync(statePath, JSON.stringify({ hubPid: 4242 })) // no url
  assert.equal(readUpState(statePath), null)
})

test('readUpState refuses non-positive and non-integer pids — kill(0)/kill(-1) hit process groups', () => {
  const dir = tmp()
  const statePath = path.join(dir, UP_STATE_FILE)
  for (const hubPid of [0, -1, 1.5, '4242']) {
    fs.writeFileSync(statePath, JSON.stringify({ hubPid, hubUrl: 'http://127.0.0.1:7420' }))
    assert.equal(readUpState(statePath), null)
  }
})

test('readUpState round-trips what upCommand records', () => {
  const dir = tmp()
  const statePath = path.join(dir, UP_STATE_FILE)
  const state = { hubPid: 4242, hubUrl: 'http://127.0.0.1:7421', key: 'k1', remote: 'https://example.com/a.git' }
  // Without a port and an id: what hub 2.3.2 and older recorded.
  for (const recorded of [state, { ...state, port: 7421, instance: 'i1' }]) {
    fs.writeFileSync(statePath, JSON.stringify(recorded, null, 2))
    assert.deepEqual(readUpState(statePath), recorded)
  }
})

test('pidAlive: this process yes; 0/-1 never probed; an exited child no', () => {
  assert.equal(pidAlive(process.pid), true)
  assert.equal(pidAlive(0), false)
  assert.equal(pidAlive(-1), false)
  assert.equal(pidAlive(1.5), false)
  const child = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' })
  assert.ok(typeof child.pid === 'number' && child.pid > 0)
  assert.equal(pidAlive(child.pid), false)
})

// ---------------------------------------------------------------- passthrough

test('passthroughArgs forwards exactly the start flags up owns, with values', () => {
  const argv = [
    '--port',
    '7421', // up's own, never forwarded
    '--build',
    'npm run build',
    '--test',
    'npm test',
    '--leases',
    'strict',
    '--public-url',
    'https://hub.example.com',
  ]
  assert.deepEqual(passthroughArgs(argv), [
    '--build',
    'npm run build',
    '--test',
    'npm test',
    '--leases',
    'strict',
    '--public-url',
    'https://hub.example.com',
  ])
})

test('passthroughArgs drops a flag whose value is missing or is the next flag', () => {
  assert.deepEqual(passthroughArgs(['--build']), [])
  assert.deepEqual(passthroughArgs(['--build', '--test', 'npm test']), ['--test', 'npm test'])
  assert.deepEqual(passthroughArgs([]), [])
})

test('passthroughArgs narrows to the init subset when asked', () => {
  const argv = ['--build', 'make', '--test', 'make test', '--leases', 'strict', '--public-url', 'https://h.example']
  assert.deepEqual(passthroughArgs(argv, ['build', 'test']), ['--build', 'make', '--test', 'make test'])
})

// ------------------------------------------------------- what teammates are told

const report = (over: Partial<Parameters<typeof upReport>[0]>): string =>
  upReport({
    selfName: 'npx switchboard-hub',
    base: 'http://127.0.0.1:7420',
    teammates: ['http://192.168.1.20:7420'],
    remote: 'https://example.com/a.git',
    boardKey: 'bk',
    joinKey: 'jk',
    logPath: '/x/hub.log',
    ...over,
  })

test('teammateUrls never answers with a loopback address', () => {
  assert.deepEqual(teammateUrls('http://127.0.0.1:7420', ['192.168.1.20', '10.0.0.5']), [
    'http://192.168.1.20:7420',
    'http://10.0.0.5:7420',
  ])
  assert.deepEqual(teammateUrls('http://localhost:7420', []), [])
  assert.deepEqual(teammateUrls('https://hub.example.com/sb', ['192.168.1.20']), ['https://hub.example.com/sb'])
})

test('the up report gives teammates an address that is not their own machine', () => {
  const lan = report({ teammates: ['http://192.168.1.20:7420', 'http://10.0.0.5:7420'] })
  assert.match(lan, /switchboard join --hub http:\/\/192\.168\.1\.20:7420 --key jk/)
  assert.doesNotMatch(lan, /join --hub http:\/\/127/)
  assert.match(lan, /http:\/\/10\.0\.0\.5:7420/)

  const alone = report({ teammates: [] })
  assert.doesNotMatch(alone, /switchboard join --hub/)
  assert.match(alone, /Teammates cannot reach this hub yet/)
  assert.match(alone, /--public-url/)

  const hosted = report({ base: 'https://hub.example.com', teammates: ['https://hub.example.com'] })
  assert.match(hosted, /switchboard join --hub https:\/\/hub\.example\.com --key jk/)
  assert.doesNotMatch(hosted, /can change/)

  assert.match(report({ joinKey: '' }), /npx switchboard-hub join-key --repo/)
})

// ------------------------------------------------------------------------ demo

test('demo takes a lease mode, defaults to advisory, and refuses anything else', () => {
  assert.equal(demoLeases([]), 'advisory')
  assert.equal(demoLeases(['--leases', 'strict']), 'strict')
  assert.equal(demoLeases(['--leases', 'advisory', '--clones', '3']), 'advisory')
  assert.equal(demoLeases(['--leases', 'stric']), null)
  assert.equal(demoLeases(['--leases']), null)
})

test('the demo promises a refusal only from the mode that gives one', () => {
  const args = { selfName: 'npx switchboard-hub', dirArg: ' --dir /tmp/d' }
  const advisory = demoSteps({ ...args, leases: 'advisory' })
  assert.match(advisory, /both edits go through/)
  assert.match(advisory, /npx switchboard-hub demo --leases strict --dir \/tmp\/d/)
  const strict = demoSteps({ ...args, leases: 'strict' })
  assert.match(strict, /edit is refused/)
  assert.doesNotMatch(strict, /go through/)
})

/** A process that only waits, started with the arguments given: what a pidfile may name. */
const waiting = (...args: string[]) => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', ...args], { stdio: 'ignore' })
  const ended = new Promise<void>((resolve) => child.once('exit', () => resolve()))
  return { pid: child.pid as number, ended, kill: () => child.kill('SIGKILL') }
}

test("stopping the demo stops its hub and its clones' resumers, and no process it did not start", async () => {
  const dir = tmp()
  const elsewhere = tmp()
  const servePid = (clone: string, pid: number): void => {
    fs.mkdirSync(path.join(clone, '.switchboard'), { recursive: true })
    fs.writeFileSync(path.join(clone, '.switchboard', 'serve.pid'), `${pid}\n`)
  }
  const hub = waiting('switchboard-hub', 'start', '--data-dir', path.join(dir, 'hub-data'))
  const maya = waiting(path.join(dir, 'maya', '.switchboard', 'hook.mjs'), 'serve')
  const other = waiting(path.join(elsewhere, '.switchboard', 'hook.mjs'), 'serve')
  // A pid the system has handed to somebody else since the demo's process ended.
  const reused = waiting('unrelated')
  try {
    servePid(path.join(dir, 'maya'), maya.pid)
    servePid(path.join(dir, 'dev'), reused.pid)
    servePid(elsewhere, other.pid)
    fs.writeFileSync(path.join(dir, '.demo-state.json'), JSON.stringify({ hubPid: hub.pid }))
    assert.deepEqual(await stopDemo(dir), { hub: hub.pid, resumers: [maya.pid] })
    await Promise.all([hub.ended, maya.ended])
    assert.ok(pidAlive(other.pid), "another checkout's resumer was stopped")
    assert.ok(pidAlive(reused.pid), 'a process that is not a resumer was stopped')
    assert.deepEqual(await stopDemo(dir), { hub: null, resumers: [] })

    fs.writeFileSync(path.join(dir, '.demo-state.json'), JSON.stringify({ hubPid: reused.pid }))
    assert.deepEqual(await stopDemo(dir), { hub: null, resumers: [] })
    assert.ok(pidAlive(reused.pid))
  } finally {
    for (const p of [hub, maya, other, reused]) p.kill()
    fs.rmSync(dir, { recursive: true, force: true })
    fs.rmSync(elsewhere, { recursive: true, force: true })
  }
})

test('a demo whose clones cannot enrol fails, says so, and leaves no hub running', { timeout: 60_000 }, () => {
  const root = tmp()
  const cli = path.join(root, 'cli.mjs')
  fs.writeFileSync(
    cli,
    "import fs from 'node:fs'\nif (process.argv[2] === 'join') { console.log('enrolment refused: test'); process.exit(1) }\nfs.writeFileSync('installed', '')\n",
  )
  const dir = path.join(root, 'demo')
  const port = freePort()
  const r = spawnSync(
    process.execPath,
    // By its own address: the demo runs its commands again from other folders.
    [
      '--import',
      import.meta.resolve('tsx'),
      path.resolve(import.meta.dirname, '../src/index.ts'),
      'demo',
      '--dir',
      dir,
      '--port',
      String(port),
    ],
    {
      encoding: 'utf8',
      cwd: path.resolve(import.meta.dirname, '..'),
      env: { ...process.env, SWITCHBOARD_AGENT_CLI: cli, SWITCHBOARD_ENV_FILE: '/dev/null' },
    },
  )
  assert.equal(r.status, 1, r.stdout + r.stderr)
  assert.doesNotMatch(r.stdout, /DEMO READY/)
  assert.match(r.stderr, /maya could not enrol: enrolment refused: test/)
  assert.match(r.stderr, /The demo is not running/)
  assert.equal(spawnSync('pgrep', ['-f', dir]).status, 1, 'a process of the failed demo is still running')
  fs.rmSync(root, { recursive: true, force: true })
})

/** A clone with an origin, a home folder of its own, and `up` run in it as a person would. */
const upRoom = () => {
  const root = tmp()
  // As the OS names it: the hub's own checks compare real paths.
  const home = fs.realpathSync(root)
  const cli = path.join(home, 'cli.mjs')
  fs.writeFileSync(cli, '')
  const bare = path.join(home, 'origin.git')
  const seed = path.join(home, 'seed')
  git(home, 'init', '-q', '--bare', '--initial-branch=main', bare)
  git(home, 'init', '-q', '--initial-branch=main', seed)
  fs.writeFileSync(path.join(seed, 'README.md'), 'hello\n')
  git(seed, 'add', '-A')
  git(
    seed,
    '-c',
    'user.name=T',
    '-c',
    'user.email=t@example.invalid',
    '-c',
    'commit.gpgSign=false',
    'commit',
    '-qm',
    'x',
  )
  git(seed, 'remote', 'add', 'origin', bare)
  git(seed, 'push', '-q', 'origin', 'main')
  const dataDir = path.join(home, '.switchboard-hub', repoKeyFrom(bare))
  const up = (...args: string[]) =>
    spawnSync(
      process.execPath,
      ['--import', import.meta.resolve('tsx'), path.resolve(import.meta.dirname, '../src/index.ts'), 'up', ...args],
      {
        encoding: 'utf8',
        cwd: seed,
        env: { ...process.env, HOME: home, SWITCHBOARD_AGENT_CLI: cli, SWITCHBOARD_ENV_FILE: '/dev/null' },
      },
    )
  return {
    bare,
    dataDir,
    port: freePort(),
    statePath: path.join(dataDir, UP_STATE_FILE),
    up,
    close: () => {
      up('--stop')
      fs.rmSync(root, { recursive: true, force: true })
    },
  }
}

test("up prints the board link and keeps the board key out of the hub's log", { timeout: 90_000 }, () => {
  const { dataDir, port, statePath, up, close } = upRoom()
  try {
    const first = up('--port', String(port))
    assert.equal(first.status, 0, first.stdout + first.stderr)
    const key = fs.readFileSync(path.join(dataDir, 'board.key'), 'utf8').trim()
    assert.ok(first.stdout.includes(`/board#k=${key}`))
    const log = fs.readFileSync(path.join(dataDir, 'hub.log'), 'utf8')
    assert.match(log, new RegExp(`\\[hub\\] board: http://localhost:${port}/board\\n`))
    assert.ok(!log.includes(key), 'the board key is in the saved log')

    // A run interrupted before it recorded the key finds it again.
    fs.writeFileSync(statePath, JSON.stringify({ ...readUpState(statePath), key: '' }))
    const again = up('--port', String(port))
    assert.match(again.stdout, /already running/)
    assert.ok(again.stdout.includes(`/board#k=${key}`))
  } finally {
    close()
  }
})

// ------------------------------------------- a recorded pid that is not the hub

test('up --stop leaves a process alone when it only has the pid a hub used to have', { timeout: 60_000 }, () => {
  const { bare, dataDir, port, statePath, up, close } = upRoom()
  // A pid the system has handed to somebody else since the hub ended.
  const reused = waiting('unrelated')
  const hubUrl = `http://127.0.0.1:${port}`
  try {
    fs.mkdirSync(dataDir, { recursive: true })
    for (const state of [
      { hubPid: reused.pid, hubUrl, key: 'k', remote: bare, port, instance: 'a-hub-that-ended' },
      // What a version that recorded neither the port nor the id left behind.
      { hubPid: reused.pid, hubUrl, key: 'k', remote: bare },
    ]) {
      fs.writeFileSync(statePath, JSON.stringify(state))
      const r = up('--stop')
      assert.equal(r.status, 0, r.stdout + r.stderr)
      assert.match(r.stdout, /no hub is running/)
      assert.ok(pidAlive(reused.pid), 'a process that is not the hub was stopped')
      assert.ok(!fs.existsSync(statePath), 'the stale record is still there')
    }
  } finally {
    reused.kill()
    close()
  }
})

test('a recorded pid is the hub only if it answers with the id, or was started as the hub', async () => {
  const remote = 'https://example.com/a.git'
  let answer = JSON.stringify({ ok: true, instance: 'i1' })
  const server = http.createServer((_req, res) => res.end(answer))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  const old = { hubPid: process.pid, hubUrl: 'https://hub.example.invalid', key: 'k', remote }
  const state = { ...old, port, instance: 'i1' }
  const started = `node switchboard-hub start --repo ${remote} --port ${port}`
  const says = (command: string | null) => () => command
  try {
    assert.equal(await recordedHub(state, says('unrelated')), 'running')
    assert.equal(await recordedHub(state, says(null)), 'running')

    // Another hub on that port, a hub too old to have an id, and something else entirely.
    for (const other of [JSON.stringify({ ok: true, instance: 'i2' }), '{"ok":true}', 'null', '<html>']) {
      answer = other
      assert.equal(await recordedHub(state, says('unrelated')), 'gone', other)
      assert.equal(await recordedHub(state, says(null)), 'unknown', other)
      assert.equal(await recordedHub(state, says('')), 'unknown', other)
      // Started by `up` and not answering yet.
      assert.equal(await recordedHub(state, says(started)), 'running', other)
      assert.equal(await recordedHub(state, says(`${started} --build make`)), 'running', other)
    }
    assert.equal(await recordedHub(state, says(`${started}0`)), 'gone')
    assert.equal(await recordedHub(state, says(started.replace('a.git', 'b.git'))), 'gone')

    assert.equal(await recordedHub(old, says(started)), 'running')
    assert.equal(await recordedHub(old, says('unrelated')), 'gone')
  } finally {
    server.close()
  }
})

test('up --stop stops a hub that is still starting and does not answer yet', { timeout: 60_000 }, async () => {
  const { bare, dataDir, port, statePath, up, close } = upRoom()
  const hub = waiting('switchboard-hub', 'start', '--repo', bare, '--port', String(port))
  try {
    fs.mkdirSync(dataDir, { recursive: true })
    const state = { hubPid: hub.pid, hubUrl: `http://127.0.0.1:${port}`, key: '', remote: bare, port, instance: 'i1' }
    fs.writeFileSync(statePath, JSON.stringify(state))
    assert.match(up('--stop').stdout, new RegExp(`stopped hub pid ${hub.pid}`))
    await hub.ended
  } finally {
    hub.kill()
    close()
  }
})

for (const extra of [[], ['--public-url', 'https://hub.example.invalid']]) {
  const how = extra.length > 0 ? ' with --public-url' : ''
  test(`up${how} starts a hub over a reused pid, finds it again, and stops it`, { timeout: 90_000 }, async () => {
    const { bare, dataDir, port, statePath, up, close } = upRoom()
    const reused = waiting('unrelated')
    try {
      fs.mkdirSync(dataDir, { recursive: true })
      const stale = { hubPid: reused.pid, hubUrl: `http://127.0.0.1:${port}`, key: 'k', remote: bare }
      fs.writeFileSync(statePath, JSON.stringify(stale))

      const first = up('--port', String(port), ...extra)
      assert.equal(first.status, 0, first.stdout + first.stderr)
      assert.doesNotMatch(first.stdout, /already running/)
      const hubPid = readUpState(statePath)?.hubPid as number
      assert.notEqual(hubPid, reused.pid)
      assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200)

      assert.match(up().stdout, new RegExp(`already running \\(pid ${hubPid}\\)`))

      assert.match(up('--stop').stdout, new RegExp(`stopped hub pid ${hubPid}`))
      for (let i = 0; i < 50 && pidAlive(hubPid); i++) await new Promise((r) => setTimeout(r, 100))
      assert.equal(pidAlive(hubPid), false, 'the hub is still running')
      assert.ok(pidAlive(reused.pid), 'a process that is not the hub was stopped')
    } finally {
      reused.kill()
      close()
    }
  })
}

test('a repo URL is printed without its password, however it was written', () => {
  const cases: [string, string][] = [
    ['https://ghp_abc@example.com/a/b.git', 'https://example.com/a/b.git'],
    ['https://me:pa/s@s@example.com/a/b.git', 'https://example.com/a/b.git'],
    ['https://example.com/a/b.git?token=abc', 'https://example.com/a/b.git'],
    ['ssh://git:p/w@d@example.com:22/a/b.git', 'ssh://git@example.com:22/a/b.git'],
    ['ssh://git@example.com:22/a/b.git', 'ssh://git@example.com:22/a/b.git'],
    ['git@example.com:a/b.git', 'git@example.com:a/b.git'],
    ['me:s3cret-pw@example.com:a/b.git', 'me@example.com:a/b.git'],
    ['/srv/git/what?#.git', '/srv/git/what?#.git'],
  ]
  for (const [given, printed] of cases) assert.equal(withoutUrlPassword(given), printed)
})

test("git's own error about a repo URL does not repeat its password", async () => {
  const remotes = [
    'https://me:s3cret-pw@127.0.0.1:1/a.git',
    'https://me:s3cret-pw/x@y@127.0.0.1:1/a.git',
    'http://127.0.0.1:1/a.git?token=s3cret-pw',
    'https://s3cret-pw@127.0.0.1:1/a.git',
    'me:s3cret-pw@127.0.0.1:a.git',
  ]
  for (const remote of remotes) {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swb-remote-'))
    const r = await new HubRepo({ remote, dataDir, baseBranch: 'main', liveBranch: 'live' }).ensureClone()
    assert.equal(r.ok, false)
    assert.doesNotMatch(r.ok ? '' : r.reason, /s3cret/, remote)
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

test('a hub started by hand still prints the link with its key, and never a password in the repo URL', () => {
  const lines = (saved: boolean) =>
    boardLinkLines({ port: 7420, publicUrl: undefined, boardKey: 'bk', dataDir: '/d', lan: ['10.0.0.5'], saved })
  assert.deepEqual(lines(false), [
    'board: http://localhost:7420/board#k=bk',
    '  from another machine: http://10.0.0.5:7420/board#k=bk',
  ])
  assert.deepEqual(lines(true), [
    'board: http://localhost:7420/board',
    '  from another machine: http://10.0.0.5:7420/board',
    `board key: left out of this log, kept in ${path.join('/d', 'board.key')}`,
  ])
  assert.equal(withoutUrlPassword('https://user:pw@example.com/a/b.git'), 'https://example.com/a/b.git')
  assert.equal(withoutUrlPassword('https://tok@example.com/a.git'), 'https://example.com/a.git')
  assert.equal(withoutUrlPassword('ssh://git@example.com/a.git'), 'ssh://git@example.com/a.git')
  assert.equal(withoutUrlPassword('ssh://git:pw@example.com/a.git'), 'ssh://git@example.com/a.git')
  for (const plain of ['git@example.com:a/b.git', '/srv/a@b/r.git', 'https://example.com/a@b.git'])
    assert.equal(withoutUrlPassword(plain), plain)
})
