import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync, utimesSync, readdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const hookPath = fileURLToPath(new URL('../dist/hook.mjs', import.meta.url))

function git(repo: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8', timeout: 10_000 })
  assert.equal(r.status, 0, r.stderr)
  return r.stdout.trim()
}

function fixture(): string {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'swb-microcommit-'))
  git(repo, 'init', '-b', 'main')
  git(repo, 'config', 'user.name', 'Synthetic Test')
  git(repo, 'config', 'user.email', 'test@example.com')
  git(repo, 'config', 'commit.gpgsign', 'false')
  mkdirSync(path.join(repo, '.switchboard'))
  writeFileSync(
    path.join(repo, '.switchboard/config.json'),
    JSON.stringify({
      hubUrl: 'http://127.0.0.1:1',
      repoKey: 'test',
      baseBranch: 'main',
      liveBranch: 'main',
      buildCmd: 'true',
      testCmd: 'true',
      transcripts: false,
      resume: false,
    }),
  )
  for (let i = 0; i < 8; i++) writeFileSync(path.join(repo, `file-${i}.txt`), 'before\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-m', 'seed')
  return repo
}

function hook(repo: string, index: number, bash = false): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [hookPath, 'post-tool-use'], {
      cwd: repo,
      env: { ...process.env, CLAUDE_PROJECT_DIR: repo, SWITCHBOARD_SKIP_MCP: '1' },
      stdio: ['pipe', 'ignore', 'ignore'],
    })
    const timer = setTimeout(() => p.kill('SIGKILL'), 8000)
    p.on('error', reject)
    p.on('close', (code) => {
      clearTimeout(timer)
      resolve(code)
    })
    p.stdin.end(
      JSON.stringify({
        session_id: 's1',
        cwd: repo,
        tool_name: bash ? 'Bash' : 'Write',
        tool_input: bash ? { command: 'synthetic edit' } : { file_path: path.join(repo, `file-${index}.txt`) },
        tool_response: { exit_code: 0 },
      }),
    )
  })
}

test('eight concurrent edit hooks commit all eight named edits, repeatedly', async () => {
  const repo = fixture()
  try {
    for (let round = 0; round < 4; round++) {
      for (let i = 0; i < 8; i++) writeFileSync(path.join(repo, `file-${i}.txt`), `round ${round}\n`)
      const before = git(repo, 'rev-parse', 'HEAD')
      assert.deepEqual(await Promise.all(Array.from({ length: 8 }, (_, i) => hook(repo, i))), Array(8).fill(0))
      for (let i = 0; i < 8; i++) assert.equal(git(repo, 'show', `HEAD:file-${i}.txt`), `round ${round}`)
      assert.equal(git(repo, 'rev-list', '--count', `${before}..HEAD`), '8')
      assert.equal(git(repo, 'status', '--porcelain', '--untracked-files=no'), '')
    }
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

const lockPath = (repo: string) => path.join(repo, '.git', 'switchboard-microcommit.lock')
const ownerName = (pid: number) => `${pid}-00000000-0000-4000-8000-000000000000`

test('a dead owner is reclaimed before the next edit', async () => {
  const repo = fixture()
  try {
    const dead = spawnSync(process.execPath, ['-e', ''])
    assert.equal(dead.status, 0)
    mkdirSync(lockPath(repo))
    writeFileSync(path.join(lockPath(repo), ownerName(dead.pid)), '')
    for (let i = 0; i < 8; i++) writeFileSync(path.join(repo, `file-${i}.txt`), 'after\n')
    assert.deepEqual(await Promise.all(Array.from({ length: 8 }, (_, i) => hook(repo, i))), Array(8).fill(0))
    for (let i = 0; i < 8; i++) assert.equal(git(repo, 'show', `HEAD:file-${i}.txt`), 'after')
    assert.equal(
      readdirSync(path.join(repo, '.git')).filter((name) => name.startsWith('switchboard-microcommit.lock')).length,
      0,
    )
    assert.equal(existsSync(lockPath(repo)), false)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('a recent live owner is not broken, timeout fails open, and a later hook commits', async () => {
  const repo = fixture()
  try {
    const owner = path.join(lockPath(repo), ownerName(process.pid))
    mkdirSync(lockPath(repo))
    writeFileSync(owner, '')
    // The marker identifies the current owner; a directory timestamp alone
    // cannot prove that the enumerated owner is stale.
    utimesSync(owner, new Date(), new Date())
    utimesSync(lockPath(repo), new Date(0), new Date(0))
    writeFileSync(path.join(repo, 'file-1.txt'), 'after\n')
    const start = performance.now()
    assert.equal(await hook(repo, 1), 0)
    assert.ok(performance.now() - start < 7000, 'hook leaves room inside the eight second platform limit')
    assert.equal(git(repo, 'show', 'HEAD:file-1.txt'), 'before')
    assert.equal(existsSync(owner), true)
    rmSync(lockPath(repo), { recursive: true })
    assert.equal(await hook(repo, 1), 0)
    assert.equal(git(repo, 'show', 'HEAD:file-1.txt'), 'after')
    assert.equal(existsSync(lockPath(repo)), false)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('an old owner with a reused live PID is reclaimed by concurrent hooks', async () => {
  const repo = fixture()
  try {
    const owner = path.join(lockPath(repo), ownerName(process.pid))
    mkdirSync(lockPath(repo))
    writeFileSync(owner, '')
    const old = new Date(Date.now() - 180_000)
    utimesSync(owner, old, old)
    for (let i = 0; i < 8; i++) writeFileSync(path.join(repo, `file-${i}.txt`), 'after\n')
    const before = git(repo, 'rev-parse', 'HEAD')
    assert.deepEqual(await Promise.all(Array.from({ length: 8 }, (_, i) => hook(repo, i))), Array(8).fill(0))
    for (let i = 0; i < 8; i++) assert.equal(git(repo, 'show', `HEAD:file-${i}.txt`), 'after')
    assert.equal(git(repo, 'rev-list', '--count', `${before}..HEAD`), '8')
    assert.equal(existsSync(lockPath(repo)), false)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('a Bash sweep shares the lock with a named edit', async () => {
  const repo = fixture()
  try {
    for (let i = 0; i < 8; i++) writeFileSync(path.join(repo, `file-${i}.txt`), 'after\n')
    assert.deepEqual(await Promise.all([hook(repo, 0, true), hook(repo, 0), hook(repo, 1)]), [0, 0, 0])
    for (let i = 0; i < 8; i++) assert.equal(git(repo, 'show', `HEAD:file-${i}.txt`), 'after')
    assert.equal(git(repo, 'status', '--porcelain', '--untracked-files=no'), '')
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('an empty lock directory left by interrupted cleanup is replaced', async () => {
  const repo = fixture()
  try {
    mkdirSync(lockPath(repo))
    writeFileSync(path.join(repo, 'file-0.txt'), 'after\n')
    assert.equal(await hook(repo, 0), 0)
    assert.equal(git(repo, 'show', 'HEAD:file-0.txt'), 'after')
    assert.equal(existsSync(lockPath(repo)), false)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})
