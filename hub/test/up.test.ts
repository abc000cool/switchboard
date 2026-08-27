// `switchboard-hub up` (src/up.ts) — the pure parts CI can hold: where the hub would
// point (origin remote → derived data dir), the refusal sentences, the recorded state
// `--stop` and a second run read, and the flag passthrough. The boot itself (spawn,
// board-key wait, enrolment) is covered by the round's live smoke, not here.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { repoKeyFrom } from '../src/config.ts'
import { passthroughArgs, pidAlive, readUpState, resolveUpTarget, UP_STATE_FILE } from '../src/up.ts'

const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'sb-up-'))
const git = (cwd: string, ...args: string[]): void => {
  execFileSync('git', args, { cwd, stdio: 'ignore' })
}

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
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2))
  assert.deepEqual(readUpState(statePath), state)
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
    '--port', '7421', // up's own, never forwarded
    '--build', 'npm run build',
    '--test', 'npm test',
    '--leases', 'strict',
    '--public-url', 'https://hub.example.com',
  ]
  assert.deepEqual(passthroughArgs(argv), [
    '--build', 'npm run build',
    '--test', 'npm test',
    '--leases', 'strict',
    '--public-url', 'https://hub.example.com',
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
