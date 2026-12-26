// Files the hooks must never commit: untracked ones that were here before the
// session, and new ones that look like secrets. Everything runs the built bundle
// in a real repo. Most tests point it at a closed port, because none of this may
// depend on the hub answering.

import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { after, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { ownRebase, setAside } from '../src/heldindex.ts'
import { looksSecret } from '../src/leftout.ts'

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DEAD_HUB = 'http://127.0.0.1:9'
const SID = 'left-out0-0000-4000-8000-000000000001'
const KEY = 'API_KEY=do-not-publish\n'

const temps: string[] = []
after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true })
})

function g(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 20_000, maxBuffer: 1 << 28 })
  assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`)
  return r.stdout.trim()
}

const put = (repo: string, rel: string, text = 'x\n') => {
  mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true })
  writeFileSync(path.join(repo, rel), text)
}

/** The .gitignore lines every released `init` has written, and no newer ones. */
const OLD_IGNORE = [
  '.switchboard/local.json',
  '.switchboard/*.pid',
  '.switchboard/cache.json',
  '.switchboard/transcript.lock',
  '.claude/settings.local.json',
]

function makeRepo(opts: { hubUrl?: string; origin?: boolean } = {}): { repo: string; origin: string } {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'swb-leftout-'))
  temps.push(dir)
  const repo = path.join(dir, 'repo')
  const origin = path.join(dir, 'origin.git')
  mkdirSync(repo)
  g(repo, 'init', '-q', '-b', 'main')
  g(repo, 'config', 'user.name', 'Test Human')
  g(repo, 'config', 'user.email', 'test@example.com')
  g(repo, 'config', 'commit.gpgsign', 'false')
  put(repo, 'README.md', 'seed\n')
  put(repo, '.gitignore', OLD_IGNORE.join('\n') + '\n')
  put(
    repo,
    '.switchboard/config.json',
    JSON.stringify({
      hubUrl: opts.hubUrl ?? DEAD_HUB,
      repoKey: 'leftout',
      baseBranch: 'main',
      liveBranch: 'switchboard/live',
      buildCmd: 'true',
      testCmd: 'true',
      transcripts: false,
      resume: false,
    }),
  )
  copyFileSync(path.join(pkgRoot, 'dist', 'hook.mjs'), path.join(repo, '.switchboard', 'hook.mjs'))
  g(repo, 'add', '.')
  g(repo, 'commit', '-qm', 'seed')
  if (opts.origin) {
    g(dir, 'init', '-q', '--bare', '-b', 'main', origin)
    g(repo, 'remote', 'add', 'origin', origin)
    g(repo, 'push', '-q', 'origin', 'main')
  }
  return { repo, origin }
}

function hook(repo: string, args: string[], stdin: object): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(repo, '.switchboard', 'hook.mjs'), ...args], {
      cwd: repo,
      env: { ...process.env, CLAUDE_PROJECT_DIR: repo, SWITCHBOARD_SKIP_MCP: '1' },
    })
    let out = ''
    child.stdout.on('data', (d: Buffer) => (out += d.toString()))
    child.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`hook exited ${code}`))))
    child.stdin.end(JSON.stringify(stdin))
  })
}

const said = (out: string): string => (out === '' ? '' : JSON.parse(out).hookSpecificOutput.additionalContext)

/** Starts a session and ends its heartbeat at once, which no test here needs. */
async function start(repo: string, sid = SID, more: object = {}): Promise<string> {
  const out = await hook(repo, ['session-start'], { session_id: sid, cwd: repo, ...more })
  const pidFile = path.join(repo, '.switchboard', 'heartbeat.pid')
  if (existsSync(pidFile)) {
    try {
      process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGTERM')
    } catch {
      // already gone
    }
    rmSync(pidFile, { force: true })
  }
  return said(out)
}

const bash = async (repo: string, sid = SID) =>
  said(
    await hook(repo, ['post-tool-use'], {
      session_id: sid,
      cwd: repo,
      tool_name: 'Bash',
      tool_input: { command: 'true' },
    }),
  )

const edit = async (repo: string, rel: string, sid = SID) =>
  said(
    await hook(repo, ['post-tool-use'], {
      session_id: sid,
      cwd: repo,
      tool_name: 'Write',
      tool_input: { file_path: path.join(repo, rel) },
    }),
  )

const committed = (repo: string): string[] =>
  spawnSync('git', ['ls-tree', '-r', '-z', '--name-only', 'HEAD'], { cwd: repo, encoding: 'utf8', maxBuffer: 1 << 28 })
    .stdout.split('\0')
    .filter(Boolean)
const has = (repo: string, rel: string) => committed(repo).includes(rel)

describe('files that were here before the session', () => {
  test('stay out of a Bash commit, which still takes the new files', async () => {
    const { repo } = makeRepo()
    put(repo, 'notes.txt')
    put(repo, 'drafts/a b.md')
    put(repo, 'drafts/résumé 履歴.md')
    const told = await start(repo)
    for (const name of ['notes.txt', 'drafts/a b.md', 'drafts/résumé 履歴.md']) assert.ok(told.includes(name), told)
    assert.match(told, /not in any commit when this session started/)

    put(repo, 'made.ts')
    put(repo, 'drafts/new one.md')
    put(repo, 'fresh/dir/é ü.ts')
    appendFileSync(path.join(repo, 'README.md'), 'more\n')
    assert.equal(await bash(repo), '', 'told once, at the start')
    assert.deepEqual(
      committed(repo)
        .filter((f) => !f.startsWith('.'))
        .sort(),
      ['README.md', 'drafts/new one.md', 'fresh/dir/é ü.ts', 'made.ts'],
    )
    assert.match(g(repo, 'show', 'HEAD:README.md'), /more/)
    assert.match(g(repo, 'log', '-1', '--pretty=%s'), /Bash: 4 files$/)
  })

  test('make no commit when nothing else changed', async () => {
    const { repo } = makeRepo()
    put(repo, 'notes.txt')
    await start(repo)
    const head = g(repo, 'rev-parse', 'HEAD')
    await bash(repo)
    assert.equal(g(repo, 'rev-parse', 'HEAD'), head)
  })

  test('are committed once an edit tool changes one by name', async () => {
    const { repo } = makeRepo()
    put(repo, 'notes.txt')
    put(repo, 'other.txt')
    await start(repo)
    put(repo, 'notes.txt', 'edited\n')
    await edit(repo, 'notes.txt')
    assert.ok(has(repo, 'notes.txt'))
    assert.ok(!has(repo, 'other.txt'))
    put(repo, 'notes.txt', 'by a command\n')
    await bash(repo)
    assert.equal(g(repo, 'show', 'HEAD:notes.txt'), 'by a command')
  })

  test('stay out when the agent stages everything, and stay staged', async () => {
    const { repo } = makeRepo()
    put(repo, 'notes.txt')
    put(repo, '.env', KEY)
    await start(repo)
    put(repo, 'made.ts')
    g(repo, 'add', '-A')
    await bash(repo)
    assert.ok(has(repo, 'made.ts'))
    assert.ok(!has(repo, 'notes.txt'))
    assert.ok(!has(repo, '.env'))
    assert.equal(g(repo, 'diff', '--cached', '--name-only'), '.env\nnotes.txt', 'the index is not ours to undo')

    // The commit after an edit tool takes the whole index too.
    put(repo, 'second.ts')
    await edit(repo, 'second.ts')
    assert.ok(has(repo, 'second.ts'))
    assert.ok(!has(repo, 'notes.txt'))
    assert.ok(!has(repo, '.env'))
  })

  test('an intent-to-add entry is not a way in', async () => {
    const { repo } = makeRepo()
    put(repo, 'notes.txt')
    await start(repo)
    g(repo, 'add', '-N', 'notes.txt')
    put(repo, 'made.ts')
    await bash(repo)
    assert.ok(has(repo, 'made.ts'))
    assert.ok(!has(repo, 'notes.txt'))
  })

  test('stay out under a new name, and in a moved folder', async () => {
    const { repo } = makeRepo()
    put(repo, 'notes.txt')
    put(repo, 'drafts/a.md')
    await start(repo)
    renameSync(path.join(repo, 'notes.txt'), path.join(repo, 'plan.txt'))
    renameSync(path.join(repo, 'drafts'), path.join(repo, 'moved'))
    put(repo, 'made.ts')
    const told = await bash(repo)
    assert.ok(told.includes('plan.txt') && told.includes('moved/a.md'), told)
    assert.ok(has(repo, 'made.ts'))
    assert.ok(!has(repo, 'plan.txt'))
    assert.ok(!has(repo, 'moved/a.md'))
  })

  test('a tracked file moved before the session is still a rename, with git mv or without', async () => {
    for (const move of [
      (repo: string) => void g(repo, 'mv', 'README.md', 'READ.md'),
      (repo: string) => renameSync(path.join(repo, 'README.md'), path.join(repo, 'READ.md')),
    ]) {
      const { repo } = makeRepo()
      move(repo)
      put(repo, 'notes.txt')
      const told = await start(repo)
      assert.ok(told.includes('notes.txt') && !told.includes('READ.md'), told)
      await bash(repo)
      assert.ok(has(repo, 'READ.md'))
      assert.ok(!has(repo, 'README.md'))
      assert.ok(!has(repo, 'notes.txt'))
    }
  })

  test('a file replaced by a folder is committed as today', async () => {
    const { repo } = makeRepo()
    await start(repo)
    rmSync(path.join(repo, 'README.md'))
    put(repo, 'README.md/part.md')
    put(repo, 'g[1]*.txt')
    put(repo, ' lead.txt')
    await bash(repo)
    assert.ok(has(repo, 'README.md/part.md'))
    assert.ok(has(repo, 'g[1]*.txt'))
    assert.ok(has(repo, ' lead.txt'))
    assert.equal(g(repo, 'status', '--porcelain'), '')
  })
})

describe('files that git ignored when the session started', () => {
  const ignoring = (...lines: string[]): string => {
    const { repo } = makeRepo()
    appendFileSync(path.join(repo, '.gitignore'), lines.join('\n') + '\n')
    g(repo, 'commit', '-qam', 'ignore')
    return repo
  }
  const unignore = (repo: string) => put(repo, '.gitignore', OLD_IGNORE.join('\n') + '\n')

  test('stay out when a command stops ignoring them, and a folder is named once', async () => {
    const repo = ignoring('settings.local', 'deps/', '*.log')
    put(repo, 'settings.local', 'password\n')
    put(repo, 'logs/a.log')
    for (let i = 0; i < 20; i += 1) put(repo, `deps/pkg${i}/index.js`)
    assert.equal(await start(repo), '', 'they are no news at the start')
    unignore(repo)
    put(repo, 'deps/made-by-the-session.js')
    put(repo, 'logs/made.txt')
    const told = await bash(repo)
    for (const name of ['`settings.local`', '`deps/`', '`logs/a.log`']) assert.ok(told.includes(name), told)
    assert.ok(!told.includes('index.js') && !told.includes('made-by'), told)
    assert.match(told, /ignored/)
    put(repo, 'deps/later.js')
    assert.equal(await bash(repo), '')
    assert.ok(has(repo, 'logs/made.txt'))
    assert.ok(!committed(repo).some((f) => f.startsWith('deps/') || f === 'settings.local' || f === 'logs/a.log'))
    assert.equal(g(repo, 'show', 'HEAD:.gitignore'), OLD_IGNORE.join('\n'))

    put(repo, 'deps/pkg1/index.js', 'patched\n')
    await edit(repo, 'deps/pkg1/index.js')
    assert.ok(has(repo, 'deps/pkg1/index.js'), 'an edit tool lets one in')
    assert.ok(!has(repo, 'deps/pkg2/index.js'))
  })

  test('the same with .git/info/exclude, staging, and a rename afterwards', async () => {
    const { repo } = makeRepo()
    const exclude = path.join(repo, '.git', 'info', 'exclude')
    writeFileSync(exclude, 'private.txt\nvault/\n')
    put(repo, 'private.txt')
    put(repo, 'vault/k.txt')
    await start(repo)
    writeFileSync(exclude, '')
    g(repo, 'add', '-A')
    put(repo, 'made.ts')
    await bash(repo)
    await edit(repo, 'made.ts')
    renameSync(path.join(repo, 'private.txt'), path.join(repo, 'renamed.txt'))
    await bash(repo)
    assert.ok(has(repo, 'made.ts'))
    for (const f of ['private.txt', 'renamed.txt', 'vault/k.txt']) assert.ok(!has(repo, f), f)
  })
})

describe('the record of what was here', () => {
  test('a resume adds what appeared while the session was away, and tells only that', async () => {
    const { repo } = makeRepo()
    put(repo, 'notes.txt')
    await start(repo)
    put(repo, 'between.txt')
    const told = await start(repo, SID, { source: 'resume' })
    assert.ok(told.includes('between.txt'), told)
    assert.ok(!told.includes('notes.txt'), told)
    await bash(repo)
    assert.ok(!has(repo, 'between.txt'))
    assert.ok(!has(repo, 'notes.txt'))
  })

  test('compaction is not a new start', async () => {
    const { repo } = makeRepo()
    await start(repo)
    put(repo, 'made.ts')
    assert.equal(await start(repo, SID, { source: 'compact' }), '')
    await bash(repo)
    assert.ok(has(repo, 'made.ts'))
  })

  test('a session with no record takes the safe side once', async () => {
    const { repo } = makeRepo()
    await start(repo)
    for (const f of readdirSync(path.join(repo, '.switchboard'))) {
      if (f.startsWith('untracked-')) rmSync(path.join(repo, '.switchboard', f))
    }
    put(repo, 'unknown.txt')
    appendFileSync(path.join(repo, 'README.md'), 'more\n')
    const told = await bash(repo)
    assert.ok(told.includes('unknown.txt'), told)
    assert.match(told, /may be older than the session/)
    assert.ok(!has(repo, 'unknown.txt'))
    assert.match(g(repo, 'show', 'HEAD:README.md'), /more/)

    put(repo, 'made.ts')
    assert.equal(await bash(repo), '')
    assert.ok(has(repo, 'made.ts'))
    assert.ok(!has(repo, 'unknown.txt'))
  })

  test('a session with no record in a clean tree commits what the next command makes', async () => {
    const { repo } = makeRepo()
    await start(repo)
    for (const f of readdirSync(path.join(repo, '.switchboard'))) {
      if (f.startsWith('untracked-')) rmSync(path.join(repo, '.switchboard', f))
    }
    await bash(repo)
    put(repo, 'made.ts')
    await bash(repo)
    assert.ok(has(repo, 'made.ts'))
  })

  test('an edit in a session with no record commits the edited file only', async () => {
    const { repo } = makeRepo()
    put(repo, 'notes.txt')
    put(repo, 'made.ts')
    const told = await edit(repo, 'made.ts')
    assert.ok(has(repo, 'made.ts'))
    put(repo, 'later.ts')
    assert.equal(await bash(repo), '')
    assert.ok(told.includes('notes.txt') && !told.includes('made.ts'), told)
    assert.ok(has(repo, 'later.ts'))
    assert.ok(!has(repo, 'notes.txt'))
  })

  test('each session in a clone has its own', async () => {
    const { repo } = makeRepo()
    const other = 'other-se-0000-4000-8000-000000000002'
    put(repo, 'notes.txt')
    await start(repo)
    put(repo, 'in-flight.ts') // the first session's command is still running
    await start(repo, other)
    await bash(repo, other)
    assert.ok(!has(repo, 'in-flight.ts'))
    await bash(repo)
    assert.ok(has(repo, 'in-flight.ts'))
    assert.ok(!has(repo, 'notes.txt'))
  })

  test('is private, ignored by an old .gitignore, and written in one step', async () => {
    const { repo } = makeRepo()
    put(repo, 'notes.txt')
    await start(repo)
    const names = readdirSync(path.join(repo, '.switchboard')).filter((f) => f.startsWith('untracked-'))
    assert.equal(names.length, 1, 'no temporary file is left behind')
    const rel = `.switchboard/${names[0]}`
    assert.equal(g(repo, 'check-ignore', rel), rel)
    if (process.platform !== 'win32') assert.equal(statSync(path.join(repo, rel)).mode & 0o777, 0o600)
  })

  test('a hub that forgot the session does not reset it', async () => {
    let sessionStarts = 0
    const server = http.createServer((req, res) => {
      if (req.url === '/v1/hooks/session-start') sessionStarts += 1
      req.resume()
      res.end(JSON.stringify(req.url === '/v1/hooks/post-tool-use' ? { unknownSession: true } : {}))
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    try {
      const { repo } = makeRepo({ hubUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}` })
      await start(repo)
      put(repo, 'made.ts')
      await bash(repo)
      assert.equal(sessionStarts, 2, 'the session was registered again')
      put(repo, 'made2.ts')
      await bash(repo)
      assert.ok(has(repo, 'made2.ts'))
    } finally {
      server.close()
    }
  })

  test('holds thousands of files', async () => {
    const { repo } = makeRepo()
    for (let i = 0; i < 12_000; i += 1) {
      put(repo, `data/${'long-folder-name-'.repeat(4)}${i % 20}/${'record-'.repeat(6)}${i}.json`, '')
    }
    const told = await start(repo)
    assert.match(told, /and 11,995 more/)
    assert.ok(told.length < 1_500, `${told.length} characters`)
    put(repo, 'made.ts')
    await bash(repo)
    assert.ok(has(repo, 'made.ts'))
    assert.ok(!committed(repo).some((f) => f.startsWith('data/')))
  })
})

describe('files that look like secrets', () => {
  test('the list', () => {
    for (const p of [
      '.env',
      '.env.local',
      'api/.env.production',
      '.ENV',
      '.env.d/../.env',
      'server.pem',
      'certs/tls.key',
      'AuthKey.p8',
      'a.p12',
      'a.pfx',
      'debug.keystore',
      'a.jks',
      'x.ppk',
      'v.kdbx',
      'id_rsa',
      'keys/id_ed25519',
      '.netrc',
      '.npmrc',
      '.pypirc',
      '.pgpass',
      '.git-credentials',
      'credentials.json',
      '.aws/credentials',
      '.claude/settings.local.json',
      '.switchboard/local.json',
    ]) {
      assert.equal(looksSecret(p), true, p)
    }
    for (const p of [
      '.env.example',
      '.env.sample',
      '.env.template',
      '.env.dist',
      '.env.local.example',
      'env.ts',
      '.environment',
      'id_rsa.pub',
      'src/keyboard.ts',
      'monkey.ts',
      'docs/credentials',
      'pem.ts',
    ]) {
      assert.equal(looksSecret(p), false, p)
    }
  })

  test('are left out whoever made them, and named once', async () => {
    const { repo } = makeRepo()
    put(repo, '.env.local', KEY)
    const first = await start(repo)
    assert.ok(first.includes('.env.local'), first)
    assert.match(first, /look(s)? like/)

    put(repo, '.env', KEY)
    put(repo, 'certs/server.pem')
    put(repo, '.env.example', 'API_KEY=\n')
    put(repo, 'made.ts')
    const told = await bash(repo)
    assert.ok(told.includes('.env') && told.includes('certs/server.pem'), told)
    assert.ok(!told.includes('.env.local') && !told.includes('.env.example'), told)
    assert.equal(await bash(repo), '')
    assert.ok(has(repo, 'made.ts') && has(repo, '.env.example'))
    for (const f of ['.env', '.env.local', 'certs/server.pem']) assert.ok(!has(repo, f), f)
  })

  test('are left out when an edit tool writes one', async () => {
    const { repo } = makeRepo()
    await start(repo)
    put(repo, '.env', KEY)
    const told = await edit(repo, '.env')
    assert.ok(told.includes('.env'), told)
    assert.equal(await edit(repo, '.env'), '')
    assert.ok(!has(repo, '.env'))
    assert.equal(g(repo, 'diff', '--cached', '--name-only'), '')
  })

  test('Cursor cannot be told after an edit, so the next command tells it', async () => {
    const { repo } = makeRepo()
    const cursor = { conversation_id: SID, workspace_roots: [repo] }
    await hook(repo, ['cursor-session-start'], cursor)
    put(repo, '.env', KEY)
    assert.equal(await hook(repo, ['cursor-edit'], { ...cursor, file_path: path.join(repo, '.env') }), '')
    const out = await hook(repo, ['cursor-post'], { ...cursor, tool_name: 'Shell', tool_input: { command: 'true' } })
    assert.ok(JSON.parse(out).additional_context.includes('.env'), out)
    assert.ok(!has(repo, '.env'))
  })

  test('an ignored one is nothing to report', async () => {
    const { repo } = makeRepo()
    appendFileSync(path.join(repo, '.gitignore'), '.env\n')
    g(repo, 'commit', '-qam', 'ignore')
    await start(repo)
    put(repo, '.env', KEY)
    assert.equal(await edit(repo, '.env'), '')
  })

  test('stay out under an ordinary name once seen', async () => {
    const { repo } = makeRepo()
    await start(repo)
    put(repo, '.env', KEY)
    await bash(repo)
    renameSync(path.join(repo, '.env'), path.join(repo, 'settings.txt'))
    await bash(repo)
    assert.ok(!has(repo, 'settings.txt'))
  })

  test('a tracked one is the team’s own decision', async () => {
    const { repo } = makeRepo()
    put(repo, '.env', 'A=1\n')
    g(repo, 'add', '-f', '.env')
    g(repo, 'commit', '-qm', 'env')
    await start(repo)
    put(repo, '.env', 'A=2\n')
    await bash(repo)
    assert.equal(g(repo, 'show', 'HEAD:.env'), 'A=2')
    put(repo, '.env', 'A=3\n')
    await edit(repo, '.env')
    assert.equal(g(repo, 'show', 'HEAD:.env'), 'A=3')
  })

  test('Switchboard’s own state is never committed, even with no .gitignore', async () => {
    const { repo } = makeRepo()
    g(repo, 'rm', '-q', '.gitignore')
    g(repo, 'commit', '-qm', 'no ignore')
    await start(repo)
    put(repo, 'made.ts')
    put(repo, '.claude/settings.local.json.switchboard-backup')
    await bash(repo)
    assert.deepEqual(
      committed(repo).filter((f) => f.startsWith('.switchboard/')),
      ['.switchboard/config.json', '.switchboard/hook.mjs'],
    )
    assert.ok(!has(repo, '.claude/settings.local.json.switchboard-backup'))
    assert.ok(has(repo, 'made.ts'))
  })
})

test('a pull never overwrites a file that was left out', async () => {
  let syncedTip = ''
  const stops: { pullOk?: boolean; pullFailed?: boolean }[] = []
  const server = http.createServer((req, res) => {
    let text = ''
    req.on('data', (d: Buffer) => (text += d.toString()))
    req.on('end', () => {
      const stop = req.url === '/v1/hooks/stop'
      if (stop) stops.push(JSON.parse(text))
      res.end(JSON.stringify(stop ? { pullAdvised: true, syncedTip } : {}))
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  try {
    const { repo } = makeRepo({
      origin: true,
      hubUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    })
    // A teammate has published a file of the same name.
    g(repo, 'checkout', '-q', '-b', 'live')
    put(repo, 'notes.txt', 'theirs\n')
    g(repo, 'add', 'notes.txt')
    g(repo, 'commit', '-qm', 'theirs')
    g(repo, 'push', '-q', 'origin', 'live:switchboard/live')
    g(repo, 'checkout', '-q', 'main')
    put(repo, 'notes.txt', 'mine\n')
    await start(repo)
    syncedTip = g(repo, 'rev-parse', 'HEAD')
    await hook(repo, ['stop'], { session_id: SID, cwd: repo })
    assert.equal(readFileSync(path.join(repo, 'notes.txt'), 'utf8'), 'mine\n')
    assert.equal(stops.at(-1)?.pullFailed, true)
  } finally {
    server.close()
  }
})

test('end to end: the key never reaches a bare origin, and the work does', async () => {
  const { repo, origin } = makeRepo({ origin: true })
  put(repo, '.env.local', KEY)
  put(repo, 'private notes.txt', 'do-not-publish either\n')
  await start(repo)
  put(repo, 'made.ts', 'export const made = true\n')
  await bash(repo)
  put(repo, '.env', KEY)
  put(repo, 'made2.ts')
  await bash(repo)

  const branch = `switchboard/${SID.slice(0, 8)}`
  const tip = g(repo, 'rev-parse', 'HEAD')
  for (let i = 0; ; i += 1) {
    const r = spawnSync('git', ['rev-parse', '-q', '--verify', `refs/heads/${branch}`], {
      cwd: origin,
      encoding: 'utf8',
    })
    if (r.stdout.trim() === tip) break
    assert.ok(i < 300, 'the branch was not pushed')
    await new Promise((r2) => setTimeout(r2, 50))
  }
  const names = g(origin, 'log', '--all', '--name-only', '--pretty=format:').split('\n')
  assert.ok(names.includes('made.ts') && names.includes('made2.ts'))
  assert.ok(!names.some((n) => n.startsWith('.env') || n.startsWith('private')))
  // Not in any object either, reachable or not.
  const objects = g(origin, 'cat-file', '--batch-all-objects', '--batch-check=%(objectname) %(objecttype)').split('\n')
  for (const line of objects) {
    const [sha, type] = line.split(' ') as [string, string]
    if (type === 'blob') assert.doesNotMatch(g(origin, 'cat-file', 'blob', sha), /do-not-publish/)
  }
})

/** A hub that advises a pull at every stop, with a repo whose live branch holds `live`. */
async function pulling(live: Record<string, string>, run: (t: Pulling) => Promise<void>): Promise<void> {
  const stops: { pullOk?: boolean; pullFailed?: boolean }[] = []
  const state = { syncedTip: undefined as string | undefined }
  const server = http.createServer((req, res) => {
    let text = ''
    req.on('data', (d: Buffer) => (text += d.toString()))
    req.on('end', () => {
      const stop = req.url === '/v1/hooks/stop'
      if (stop) stops.push(JSON.parse(text))
      res.end(JSON.stringify(stop ? { pullAdvised: true, syncedTip: state.syncedTip } : {}))
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  try {
    const { repo } = makeRepo({ origin: true, hubUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` })
    g(repo, 'checkout', '-q', '-b', 'live')
    for (const [rel, text] of Object.entries(live)) put(repo, rel, text)
    g(repo, 'add', '-f', '--', ...Object.keys(live))
    g(repo, 'commit', '-qm', 'theirs')
    g(repo, 'push', '-q', 'origin', 'live:switchboard/live')
    g(repo, 'checkout', '-q', 'main')
    const stop = async () => said(await hook(repo, ['stop'], { session_id: SID, cwd: repo }))
    await run({ repo, stops, stop, synced: () => (state.syncedTip = g(repo, 'rev-parse', 'HEAD')) })
  } finally {
    server.close()
  }
}
type Pulling = {
  repo: string
  stops: { pullOk?: boolean; pullFailed?: boolean }[]
  stop: () => Promise<string>
  /** Everything here has landed on live, so the pull is a reset and not a rebase. */
  synced: () => void
}

describe('pulling while a left-out file is staged', () => {
  for (const way of ['reset', 'rebase'] as const) {
    test(`a ${way} brings the work in and leaves the file and its staged content alone`, async () => {
      await pulling({ 'theirs.ts': 'theirs\n' }, async ({ repo, stops, stop, synced }) => {
        put(repo, 'my notes é.txt', 'staged\n')
        put(repo, 'later.txt', 'mine\n')
        await start(repo)
        g(repo, 'add', 'my notes é.txt')
        g(repo, 'add', '-N', 'later.txt')
        put(repo, 'my notes é.txt', 'staged, then changed\n')
        if (way === 'rebase') put(repo, 'made.ts')
        await bash(repo)
        if (way === 'reset') synced()
        const before = g(repo, 'status', '--porcelain')

        assert.equal(await stop(), '')
        assert.equal(stops.at(-1)?.pullOk, true)
        assert.ok(has(repo, 'theirs.ts'))
        assert.equal(g(repo, 'status', '--porcelain'), before)
        assert.equal(g(repo, 'show', ':my notes é.txt'), 'staged')
        assert.equal(readFileSync(path.join(repo, 'my notes é.txt'), 'utf8'), 'staged, then changed\n')
        assert.ok(!has(repo, 'my notes é.txt'))
      })
    })
  }

  test('a file of the same name on live stops the pull, and the agent hears why, once', async () => {
    await pulling({ 'notes.txt': 'theirs\n', '.env': 'THEIRS=1\n' }, async ({ repo, stops, stop, synced }) => {
      // Git overwrites an ignored file without asking, so .env is the harder one.
      put(repo, '.gitignore', `${OLD_IGNORE.join('\n')}\n.env\n`)
      g(repo, 'commit', '-qam', 'ignore')
      put(repo, 'notes.txt', 'mine\n')
      put(repo, '.env', KEY)
      await start(repo)
      g(repo, 'add', '-f', 'notes.txt', '.env')
      synced()
      const told = await stop()
      assert.match(told, /`notes\.txt`/)
      assert.match(told, /switchboard\/live/)
      assert.equal(stops.at(-1)?.pullFailed, true)
      assert.equal(readFileSync(path.join(repo, '.env'), 'utf8'), KEY)
      assert.equal(readFileSync(path.join(repo, 'notes.txt'), 'utf8'), 'mine\n')
      assert.equal(g(repo, 'diff', '--cached', '--name-only'), '.env\nnotes.txt')
      assert.equal(await stop(), '')
    })
  })

  test('a pull that fails halfway puts the index back, and says why', async () => {
    await pulling({ 'README.md': 'theirs\n' }, async ({ repo, stops, stop }) => {
      put(repo, 'notes.txt', 'staged\n')
      await start(repo)
      g(repo, 'add', 'notes.txt')
      put(repo, 'README.md', 'mine\n')
      await bash(repo)
      const told = await stop()
      assert.match(told, /conflict/)
      assert.equal(stops.at(-1)?.pullFailed, true)
      assert.equal(g(repo, 'status', '--porcelain'), 'A  notes.txt')
      assert.equal(g(repo, 'show', 'HEAD:README.md'), 'mine')
    })
  })

  for (const kind of ['rebase', 'merge', 'cherry-pick', 'revert'] as const) {
    test(`a ${kind} the person has in progress is left alone, and named`, async () => {
      await pulling({ 'theirs.ts': 'x\n' }, async ({ repo, stops, stop }) => {
        await start(repo)
        put(repo, 'README.md', 'one\n')
        g(repo, 'commit', '-qam', 'one')
        g(repo, 'checkout', '-q', '-b', 'mine', 'main')
        put(repo, 'README.md', 'two\n')
        g(repo, 'commit', '-qam', 'two')
        put(repo, 'README.md', 'three\n')
        g(repo, 'commit', '-qam', 'three')
        const onto = kind === 'revert' ? 'HEAD~1' : `switchboard/${SID.slice(0, 8)}`
        const options = kind === 'revert' ? ['--no-edit'] : []
        const r = spawnSync('git', [kind, ...options, onto], { cwd: repo })
        assert.notEqual(r.status, 0)
        put(repo, 'README.md', 'resolved\n')
        g(repo, 'add', 'README.md')

        const told = await stop()
        assert.match(told, /rebase/)
        assert.match(told, /unfinished here/)
        assert.equal(stops.at(-1)?.pullFailed, true)
        assert.equal(g(repo, 'show', ':README.md'), 'resolved')
        const left = kind === 'rebase' ? 'rebase-merge' : `${kind.toUpperCase().replace('-', '_')}_HEAD`
        assert.ok(existsSync(path.join(repo, '.git', left)), 'it is still in progress')
      })
    })
  }

  test('a rebase left by a killed hook is undone before the agent does anything else', async () => {
    await pulling({ 'README.md': 'theirs\n' }, async ({ repo, stops, stop }) => {
      await start(repo)
      put(repo, 'README.md', 'mine\n')
      await bash(repo)
      const head = g(repo, 'rev-parse', 'HEAD')
      const leave = (pid: number) => {
        g(repo, 'fetch', '-q', 'origin')
        assert.notEqual(
          spawnSync('git', ['rebase', ...ownRebase(pid), 'origin/switchboard/live'], { cwd: repo }).status,
          0,
        )
      }
      const pre = () =>
        hook(repo, ['pre-tool-use'], { session_id: SID, cwd: repo, tool_name: 'Bash', tool_input: { command: 'ls' } })
      const dead = 2 ** 22 + 1

      leave(process.pid)
      await pre()
      assert.ok(existsSync(path.join(repo, '.git', 'rebase-merge')), 'its owner is still running')
      g(repo, 'rebase', '--abort')

      for (const recover of [pre, () => start(repo), stop]) {
        leave(dead)
        await recover()
        assert.ok(!existsSync(path.join(repo, '.git', 'rebase-merge')))
        assert.equal(g(repo, 'rev-parse', 'HEAD'), head)
        assert.equal(g(repo, 'rev-parse', '--abbrev-ref', 'HEAD'), `switchboard/${SID.slice(0, 8)}`)
      }
      assert.equal(stops.at(-1)?.pullFailed, true)
    })
  })

  test('on a Mac or Windows, a name that differs in case or accents is the same file', async (t) => {
    if (process.platform !== 'darwin' && process.platform !== 'win32') return t.skip()
    await pulling({ 'config.local': 'theirs\n', 'priv.local': 'x\n' }, async ({ repo, stops, stop, synced }) => {
      put(repo, '.gitignore', `${OLD_IGNORE.join('\n')}\nConfig.local\nPriv.local/\n`)
      g(repo, 'config', 'core.ignorecase', 'true')
      g(repo, 'commit', '-qam', 'ignore')
      put(repo, 'Config.local', 'mine\n')
      put(repo, 'Priv.local/k', 'mine\n')
      await start(repo)
      g(repo, 'add', '-f', 'Config.local', 'Priv.local/k')
      synced()
      const told = await stop()
      assert.match(told, /same path/)
      assert.ok(told.includes('`Config.local`') && told.includes('`Priv.local/k`'), told)
      assert.equal(stops.at(-1)?.pullFailed, true)
      assert.equal(readFileSync(path.join(repo, 'Config.local'), 'utf8'), 'mine\n')
      assert.equal(readFileSync(path.join(repo, 'Priv.local/k'), 'utf8'), 'mine\n')
    })
  })

  test('uncommitted changes that stop a pull are named', async () => {
    await pulling({ 'theirs.ts': 'x\n' }, async ({ repo, stop }) => {
      await start(repo)
      put(repo, 'README.md', 'by hand\n')
      assert.match(await stop(), /`README\.md`/)
      assert.equal(readFileSync(path.join(repo, 'README.md'), 'utf8'), 'by hand\n')
    })
  })

  test('a hook killed during a pull loses nothing: the next one restores the index', async () => {
    const { repo } = makeRepo()
    put(repo, 'notes.txt', 'staged\n')
    await start(repo)
    g(repo, 'add', 'notes.txt')
    put(repo, 'notes.txt', 'changed\n')
    assert.equal(setAside(repo, [{ file: 'notes.txt', intentOnly: false }]), true)
    assert.equal(g(repo, 'status', '--porcelain'), '?? notes.txt')

    await bash(repo)
    assert.equal(g(repo, 'status', '--porcelain'), '?? notes.txt', 'the owner is still running')
    const journal = path.join(repo, '.switchboard', 'held-index.pid')
    assert.equal(g(repo, 'check-ignore', '.switchboard/held-index.pid'), '.switchboard/held-index.pid')
    writeFileSync(journal, JSON.stringify({ ...JSON.parse(readFileSync(journal, 'utf8')), pid: 2 ** 22 + 1 }))
    await bash(repo)
    assert.equal(g(repo, 'show', ':notes.txt'), 'staged')
    assert.equal(readFileSync(path.join(repo, 'notes.txt'), 'utf8'), 'changed\n')
    assert.ok(!existsSync(journal))
  })
})

describe('merges', () => {
  /** A branch `other` that adds other.key and changes README.md. */
  const withOther = (): string => {
    const { repo } = makeRepo()
    g(repo, 'checkout', '-q', '-b', 'other')
    put(repo, 'other.key', 'theirs\n')
    put(repo, 'README.md', 'other\n')
    g(repo, 'add', '-f', '.')
    g(repo, 'commit', '-qm', 'other')
    g(repo, 'checkout', '-q', 'main')
    return repo
  }

  test('a file from the other side is committed already, and nothing blocks', async () => {
    const repo = withOther()
    put(repo, 'notes.txt')
    await start(repo)
    g(repo, 'merge', '-q', '--no-commit', '--no-ff', 'other')
    g(repo, 'add', 'notes.txt')
    assert.equal(await bash(repo), '')
    assert.ok(has(repo, 'other.key'))
    assert.ok(!has(repo, 'notes.txt'))
    assert.equal(g(repo, 'rev-list', '--parents', '-1', 'HEAD').split(' ').length, 3)
    assert.equal(g(repo, 'status', '--porcelain'), 'A  notes.txt')
    put(repo, 'made.ts')
    await bash(repo)
    assert.ok(has(repo, 'made.ts'))
  })

  test('a session that starts during one does not hold its files either', async () => {
    const repo = withOther()
    g(repo, 'checkout', '-q', '-b', 'work')
    g(repo, 'merge', '-q', '--no-commit', '--no-ff', 'other')
    assert.equal(await start(repo), '')
    await bash(repo)
    assert.ok(has(repo, 'other.key'))
  })

  test('nothing is committed while a file has conflicts, by a command or an edit', async () => {
    const repo = withOther()
    await start(repo)
    put(repo, 'README.md', 'ours\n')
    await bash(repo)
    const head = g(repo, 'rev-parse', 'HEAD')
    assert.notEqual(spawnSync('git', ['merge', '-q', 'other'], { cwd: repo }).status, 0)
    put(repo, 'made.ts')
    const told = await bash(repo)
    assert.match(told, /`README\.md`/)
    assert.match(told, /conflict/)
    assert.equal(await bash(repo), '')
    // Half of the work of resolving it, by name.
    appendFileSync(path.join(repo, 'README.md'), 'more\n')
    await edit(repo, 'README.md')
    await edit(repo, 'made.ts')
    assert.equal(g(repo, 'rev-parse', 'HEAD'), head)
    assert.match(g(repo, 'status', '--porcelain'), /UU README\.md/)

    put(repo, 'README.md', 'resolved\n')
    g(repo, 'add', 'README.md')
    await bash(repo)
    assert.equal(g(repo, 'show', 'HEAD:README.md'), 'resolved')
    assert.ok(has(repo, 'made.ts') && has(repo, 'other.key'))
  })

  test('nor while a stash has conflicts, which leaves no merge behind', async () => {
    const { repo } = makeRepo()
    await start(repo)
    put(repo, 'README.md', 'stashed\n')
    const stash = g(repo, 'stash', 'create')
    put(repo, 'README.md', 'ours\n')
    await bash(repo)
    const head = g(repo, 'rev-parse', 'HEAD')
    spawnSync('git', ['stash', 'apply', stash], { cwd: repo })
    assert.match(g(repo, 'status', '--porcelain'), /UU README\.md/)
    assert.match(await edit(repo, 'README.md'), /conflict/)
    assert.equal(await bash(repo), '')
    assert.equal(g(repo, 'rev-parse', 'HEAD'), head)
  })
})

describe('when git cannot commit', () => {
  test('one path that cannot be staged is named, and the rest is committed', async () => {
    const { repo } = makeRepo()
    await start(repo)
    mkdirSync(path.join(repo, 'nested'))
    g(path.join(repo, 'nested'), 'init', '-q')
    put(repo, 'nested/file.ts')
    const bad = ['`nested/`']
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      put(repo, 'locked.txt')
      chmodSync(path.join(repo, 'locked.txt'), 0)
      bad.push('`locked.txt`')
    }
    for (let i = 0; i < 30; i += 1) put(repo, `made/${i}.ts`)
    const told = await bash(repo)
    for (const name of bad) assert.ok(told.includes(name), told)
    assert.equal(committed(repo).filter((f) => f.startsWith('made/')).length, 30)
    put(repo, 'made2.ts')
    assert.equal(await bash(repo), '')
    assert.ok(has(repo, 'made2.ts'))
  })

  test('a commit that git refuses is reported with its reason', async () => {
    const { repo } = makeRepo()
    await start(repo)
    g(repo, 'config', 'commit.gpgsign', 'true')
    g(repo, 'config', 'gpg.program', 'false')
    put(repo, 'made.ts')
    assert.match(await bash(repo), /not committed.*sign/s)
    assert.equal(await bash(repo), '')
    g(repo, 'config', 'commit.gpgsign', 'false')
    await bash(repo)
    assert.ok(has(repo, 'made.ts'))
  })
})

test('a private file that was replaced and then renamed stays out among hundreds', async () => {
  const { repo } = makeRepo()
  for (let i = 0; i < 300; i += 1) put(repo, `data/${i % 7}/${i}.txt`, String(i))
  await start(repo)
  await new Promise((r) => setTimeout(r, 60))
  put(repo, 'data/saved.tmp', 'saved by an editor\n')
  renameSync(path.join(repo, 'data/saved.tmp'), path.join(repo, 'data/3/10.txt'))
  await bash(repo)
  renameSync(path.join(repo, 'data/3/10.txt'), path.join(repo, 'plan.txt'))
  put(repo, 'made.ts')
  assert.match(await bash(repo), /`plan\.txt`/)
  assert.ok(has(repo, 'made.ts'))
  assert.ok(!has(repo, 'plan.txt'))
})
