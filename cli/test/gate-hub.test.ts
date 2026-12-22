// The gate, end to end: the REAL hub from ../hub/src with `--leases strict`, a bare
// origin, two enrolled clones, and every harness driven the way it drives us — the
// shell command out of the config `switchboard init` committed, or the plugin file
// itself. adapters.test.ts pins each translation against a mock; this pins that the
// hub on the other end understands the result, which a mock can never show.
//
// It needs the hub's dependencies (`npm run setup` at the repo root) and is skipped
// without them. No model key reaches the hub, and it listens on 127.0.0.1 only.

import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
  symlinkSync,
} from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const pkgRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const distCli = path.join(pkgRoot, 'dist', 'switchboard.mjs')
const hubRoot = process.env.SWITCHBOARD_TEST_HUB ?? path.join(pkgRoot, '..', 'hub')
// The loader, not tsx's CLI: that one runs the hub in a child of its own, which a kill here would orphan.
const hubTsx = path.join(hubRoot, 'node_modules', 'tsx', 'dist', 'loader.mjs')
const skip = existsSync(hubTsx) ? false : 'the hub is not installed (npm run setup)'

/** The hub listens on every interface; a test has no business being on the network. */
const LOOPBACK_ONLY = `data:text/javascript,${encodeURIComponent(`
import net from 'node:net'
const listen = net.Server.prototype.listen
net.Server.prototype.listen = function (port, ...rest) {
  return typeof port === 'number' ? listen.call(this, port, '127.0.0.1', ...rest) : listen.call(this, port, ...rest)
}`)}`

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer()
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number }
      s.close(() => resolve(port))
    })
  })
}

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 20_000 })
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`)
  return r.stdout.trim()
}

type Hooks = Record<string, { matcher?: string; hooks: { command: string }[] }[]>

describe('edits gated by the real hub, --leases strict', { skip }, () => {
  let dir: string
  let hub: ChildProcess
  let cloneA: string
  let cloneB: string
  let cloneC: string
  let url: string
  let origin: string
  let joinKey: string
  let env: NodeJS.ProcessEnv

  /** Runs one command from a committed hooks file, as the harness would: through a shell, in `cwd`. */
  function fire(
    clone: string,
    file: string,
    event: string,
    stdin: Record<string, unknown>,
    opts: { cwd?: string; env?: Record<string, string> } = {},
  ): Promise<any> {
    const groups = (JSON.parse(readFileSync(path.join(clone, file), 'utf8')).hooks as Hooks)[event] ?? []
    const tool = stdin.tool_name
    const group = groups.find((g) => typeof tool !== 'string' || new RegExp(g.matcher ?? '').test(tool))
    assert.ok(group, `${file} has no ${event} hook that matches ${String(tool)}`)
    return new Promise((resolve) => {
      const child = spawn('/bin/sh', ['-c', group.hooks[0]!.command], {
        cwd: opts.cwd ?? clone,
        env: { ...env, ...(opts.env ?? {}) },
      })
      let out = ''
      child.stdout.on('data', (c: Buffer) => (out += c.toString()))
      child.on('close', () => resolve(out.trim() === '' ? {} : JSON.parse(out)))
      child.stdin.end(JSON.stringify({ hook_event_name: event, ...stdin }))
    })
  }

  const codex = (event: string, stdin: Record<string, unknown>, cwd = cloneB) =>
    fire(cloneB, '.codex/hooks.json', event, { session_id: 'codex-b', cwd, ...stdin }, { cwd })
  const gemini = (event: string, stdin: Record<string, unknown>) =>
    fire(
      cloneB,
      '.gemini/settings.json',
      event,
      { session_id: 'gemini-b', cwd: cloneB, ...stdin },
      {
        env: { GEMINI_PROJECT_DIR: cloneB, CLAUDE_PROJECT_DIR: cloneB },
      },
    )
  const claudeA = (event: string, stdin: Record<string, unknown>) =>
    fire(
      cloneA,
      '.claude/settings.json',
      event,
      { session_id: 'claude-a', cwd: cloneA, ...stdin },
      {
        env: { CLAUDE_PROJECT_DIR: cloneA },
      },
    )
  const patch = (...lines: string[]) => ['*** Begin Patch', ...lines, '*** End Patch', ''].join('\n')

  before(async () => {
    dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'swb-gate-')))
    const home = path.join(dir, 'home')
    mkdirSync(home)
    env = { ...process.env, HOME: home, USERPROFILE: home, SWITCHBOARD_SKIP_MCP: '1' }
    for (const key of Object.keys(env)) {
      if (/^(CLAUDE|GEMINI|ANTHROPIC|HQ|NVIDIA)_|^SWITCHBOARD_(?!SKIP_MCP)/.test(key)) delete env[key]
    }

    origin = path.join(dir, 'origin.git')
    git(dir, 'init', '-q', '--bare', '--initial-branch=main', origin)
    const seed = path.join(dir, 'seed')
    const clone = (name: string) => {
      const to = path.join(dir, name)
      git(dir, 'clone', '-q', origin, to)
      for (const [k, v] of [
        ['user.name', name],
        ['user.email', `${name}@example.invalid`],
        ['commit.gpgsign', 'false'],
      ]) {
        git(to, 'config', k!, v!)
      }
      return to
    }
    clone('seed')
    mkdirSync(path.join(seed, 'src'))
    for (const f of ['held', 'free', 'other'])
      writeFileSync(path.join(seed, 'src', `${f}.ts`), `export const ${f} = 1\n`)
    git(seed, 'checkout', '-q', '-B', 'main')

    const port = await freePort()
    url = `http://127.0.0.1:${port}`
    const dataDir = path.join(dir, 'hub-data')
    const cli = (cwd: string, ...args: string[]) => {
      const r = spawnSync(process.execPath, [distCli, ...args], { cwd, env, encoding: 'utf8', timeout: 20_000 })
      assert.equal(r.status, 0, `switchboard ${args.join(' ')}: ${r.stderr}`)
    }
    cli(seed, 'init', '--hub', url, '--no-join', '--for', 'codex,gemini,opencode', '--build', 'true', '--test', 'true')
    git(seed, 'add', '-A')
    git(seed, 'commit', '-q', '-m', 'seed')
    git(seed, 'push', '-q', '-u', 'origin', 'main')

    hub = spawn(
      process.execPath,
      [
        '--import',
        pathToFileURL(hubTsx).href,
        '--import',
        LOOPBACK_ONLY,
        path.join(hubRoot, 'src', 'index.ts'),
        'start',
      ]
        .concat(['--repo', origin, '--port', String(port), '--data-dir', dataDir, '--leases', 'strict'])
        .concat(['--build', 'true', '--test', 'true']),
      // An env file that does not exist: a developer's own hub/.env must not lend this hub a model key.
      { cwd: dir, env: { ...env, SWITCHBOARD_ENV_FILE: path.join(dir, 'no.env') }, stdio: ['ignore', 'pipe', 'pipe'] },
    )
    let log = ''
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`the hub did not start:\n${log}`)), 30_000)
      const read = (c: Buffer) => {
        log += c.toString()
        if (!log.includes('listening on')) return
        clearTimeout(timer)
        resolve()
      }
      hub.stdout!.on('data', read)
      hub.stderr!.on('data', read)
      hub.on('exit', (code) => reject(new Error(`the hub exited with ${code}:\n${log}`)))
    })

    joinKey = readFileSync(path.join(dataDir, 'join.key'), 'utf8').trim()
    cloneA = clone('alice')
    cloneB = clone('bob')
    cloneC = clone('carol')
    for (const joining of [cloneA, cloneB, cloneC]) cli(joining, 'join', '--key', joinKey)

    // A holds src/held.ts for the whole suite.
    await claudeA('SessionStart', {})
    const taken = await claudeA('PreToolUse', {
      tool_name: 'Edit',
      tool_input: { file_path: path.join(cloneA, 'src/held.ts'), old_string: '1', new_string: '2' },
    })
    assert.notEqual(taken.hookSpecificOutput?.permissionDecision, 'deny')
  })

  after(async () => {
    for (const clone of [cloneA, cloneB, cloneC]) {
      for (const name of ['heartbeat.pid', 'serve.pid']) {
        try {
          process.kill(Number(readFileSync(path.join(clone, '.switchboard', name), 'utf8')), 'SIGKILL')
        } catch {
          // never started, or already gone
        }
      }
    }
    if (hub !== undefined && hub.exitCode === null) {
      hub.removeAllListeners('exit')
      const gone = new Promise((resolve) => hub.once('exit', resolve))
      hub.kill('SIGKILL')
      await gone
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  test('control: Claude Code in the second clone is refused the held file and given a free one', async () => {
    const claude = (event: string, stdin: Record<string, unknown>) =>
      fire(
        cloneB,
        '.claude/settings.json',
        event,
        { session_id: 'claude-b', cwd: cloneB, ...stdin },
        {
          env: { CLAUDE_PROJECT_DIR: cloneB },
        },
      )
    await claude('SessionStart', {})
    const edit = (file: string) =>
      claude('PreToolUse', { tool_name: 'Edit', tool_input: { file_path: path.join(cloneB, file) } })
    assert.equal((await edit('src/held.ts')).hookSpecificOutput?.permissionDecision, 'deny')
    assert.notEqual((await edit('src/free.ts')).hookSpecificOutput?.permissionDecision, 'deny')
  })

  test('Codex: an apply_patch to a held file is refused, from a subdirectory too; a free file is allowed', async () => {
    await codex('SessionStart', {})
    const edit = (cwd: string, ...lines: string[]) =>
      codex('PreToolUse', { tool_name: 'apply_patch', tool_input: { command: patch(...lines) } }, cwd)

    const held = await edit(
      cloneB,
      '*** Update File: src/held.ts',
      '@@',
      '-export const held = 1',
      '+export const held = 3',
    )
    assert.equal(held.hookSpecificOutput?.permissionDecision, 'deny', JSON.stringify(held))
    assert.match(held.hookSpecificOutput.permissionDecisionReason, /src\/held\.ts/)

    const mixed = await edit(cloneB, '*** Add File: src/new.ts', '+1', '*** Delete File: src/held.ts')
    assert.equal(mixed.hookSpecificOutput?.permissionDecision, 'deny', JSON.stringify(mixed))

    const sub = await edit(path.join(cloneB, 'src'), '*** Update File: held.ts', '@@', '-a', '+b')
    assert.equal(sub.hookSpecificOutput?.permissionDecision, 'deny', JSON.stringify(sub))

    const free = await edit(
      cloneB,
      '*** Update File: src/free.ts',
      '@@',
      '-export const free = 1',
      '+export const free = 3',
    )
    assert.notEqual(free.hookSpecificOutput?.permissionDecision, 'deny', JSON.stringify(free))
  })

  test('Gemini CLI: write_file and replace on a held file are refused; a free file is allowed', async () => {
    await gemini('SessionStart', {})
    const held = { file_path: path.join(cloneB, 'src/held.ts') }
    const write = await gemini('BeforeTool', { tool_name: 'write_file', tool_input: { ...held, content: 'x' } })
    assert.equal(write.decision, 'deny', JSON.stringify(write))
    assert.match(write.reason, /src\/held\.ts/)

    const replace = await gemini('BeforeTool', {
      tool_name: 'replace',
      tool_input: { file_path: 'src/held.ts', instruction: 'i', old_string: '1', new_string: '2' },
    })
    assert.equal(replace.decision, 'deny', JSON.stringify(replace))

    const free = await gemini('BeforeTool', {
      tool_name: 'write_file',
      tool_input: { file_path: path.join(cloneB, 'src/free.ts'), content: 'x' },
    })
    assert.deepEqual(free, {})
  })

  test('OpenCode 1.x: the plugin throws on a held file for edit, write and apply_patch; a free file is allowed', async () => {
    const plugin = await import(pathToFileURL(path.join(cloneB, '.opencode/plugins/switchboard.js')).href)
    const hooks = await plugin.SwitchboardPlugin({
      directory: cloneB,
      client: { session: { prompt: async () => ({}) } },
    })
    const run = (tool: string, args: Record<string, unknown>) =>
      hooks['tool.execute.before']({ tool, sessionID: 'opencode-b', callID: 'c1' }, { args }) as Promise<void>

    const filePath = path.join(cloneB, 'src/held.ts')
    await assert.rejects(run('edit', { filePath, oldString: '1', newString: '2' }), /src\/held\.ts/)
    await assert.rejects(run('write', { filePath, content: 'x' }), /src\/held\.ts/)
    await assert.rejects(run('apply_patch', { patchText: patch('*** Delete File: src/held.ts') }), /src\/held\.ts/)
    await run('edit', { filePath: path.join(cloneB, 'src/free.ts'), oldString: '1', newString: '2' })
  })

  test('OpenCode 2.x: the same through setup(), with its own argument names', async () => {
    const { default: plugin } = await import(pathToFileURL(path.join(cloneB, '.opencode/plugins/switchboard.js')).href)
    const hooks: Record<string, (event: unknown) => Promise<void>> = {}
    const cleanup = await plugin.setup({
      location: { directory: path.join(cloneB, 'src') }, // started in a subdirectory
      tool: { hook: async (name: string, fn: (event: unknown) => Promise<void>) => void (hooks[name] = fn) },
      session: { synthetic: async () => ({}), prompt: async () => ({}) },
      event: { subscribe: async function* () {} },
    })
    const run = (tool: string, input: unknown) => hooks['execute.before']!({ tool, sessionID: 'opencode-b2', input })

    await assert.rejects(run('edit', { path: 'held.ts', oldString: '1', newString: '2' }), /src\/held\.ts/)
    await assert.rejects(run('write', { path: path.join(cloneB, 'src/held.ts'), content: 'x' }), /src\/held\.ts/)
    await assert.rejects(run('patch', { patchText: patch('*** Delete File: held.ts') }), /src\/held\.ts/)
    await run('write', { path: 'free.ts', content: 'x' })
    cleanup()
  })

  /** One call to an agent's own edit tool, with the refusal read out of that agent's own format. */
  async function refused(agent: string, tool: string, input: Record<string, unknown>, cwd = cloneB): Promise<boolean> {
    const stdin = { session_id: `${agent}-b`, cwd, tool_name: tool, tool_input: input }
    if (agent === 'opencode') {
      // The plugin's own call to the hook; the plugin itself is exercised above.
      const child = spawnSync(process.execPath, ['.switchboard/hook.mjs', 'pre-tool-use', '--agent', 'opencode'], {
        cwd: cloneB,
        env,
        encoding: 'utf8',
        input: JSON.stringify(stdin),
      })
      return child.stdout.includes('"permissionDecision":"deny"')
    }
    const [file, event] =
      agent === 'gemini'
        ? ['.gemini/settings.json', 'BeforeTool']
        : [agent === 'codex' ? '.codex/hooks.json' : '.claude/settings.json', 'PreToolUse']
    const out = await fire(cloneB, file as string, event as string, stdin, {
      env: agent === 'codex' ? {} : { CLAUDE_PROJECT_DIR: cloneB, GEMINI_PROJECT_DIR: cloneB },
    })
    return (out.decision ?? out.hookSpecificOutput?.permissionDecision) === 'deny'
  }

  test('a held file is refused however its path is written, for every agent; free and outside files are not', async (t) => {
    const outside = path.join(dir, 'outside')
    mkdirSync(path.join(cloneB, 'sub', '.git'), { recursive: true }) // a repo inside the repo
    mkdirSync(outside)
    symlinkSync(path.join(cloneB, 'src'), path.join(cloneB, 'lnk'))
    symlinkSync('src/held.ts', path.join(cloneB, 'alias.ts'))
    symlinkSync(cloneB, path.join(dir, 'bob-link'))
    symlinkSync(outside, path.join(cloneB, 'away'))
    for (const agent of ['claude', 'codex', 'gemini', 'opencode']) {
      spawnSync(process.execPath, ['.switchboard/hook.mjs', 'session-start', '--agent', agent], {
        cwd: cloneB,
        env,
        input: JSON.stringify({ session_id: `${agent}-b`, cwd: cloneB }),
      })
    }
    const update = (header: string) => patch(header, '@@', '-export const held = 1', '+export const held = 2')
    const codexPatch = (text: string) => ['codex', 'apply_patch', { command: text }] as const
    const openPatch = (text: string) => ['opencode', 'apply_patch', { patchText: text }] as const
    const agents = {
      claude: (f: string) => ['claude', 'Edit', { file_path: f, old_string: '1', new_string: '2' }] as const,
      codex: (f: string) => codexPatch(update(`*** Update File: ${f}`)),
      gemini: (f: string) => ['gemini', 'write_file', { file_path: f, content: 'x' }] as const,
      opencode: (f: string) => ['opencode', 'write', { filePath: f, content: 'x' }] as const,
    }
    type Call = readonly [string, string, Record<string, unknown>]
    const held: [string, Call, string?][] = [
      ['opencode: no space after the colon', openPatch(update('*** Update File:src/held.ts'))],
      ['opencode: a tab after the colon', openPatch(patch('*** Delete File:\tsrc/held.ts'))],
      ['opencode: a move with no space', openPatch(patch('*** Update File: src/free.ts', '*** Move to:src/held.ts'))],
      ['opencode: both path fields', ['opencode', 'edit', { filePath: 'src/free.ts', path: 'src/held.ts' }]],
      ['codex: U+0085 before the header', codexPatch(update('\u0085*** Update File: src/held.ts'))],
      ['codex: U+0085 after the path', codexPatch(update('*** Update File: src/held.ts\u0085'))],
      ['codex: U+2028 in the path', codexPatch(update('*** Update File: x\u2028/../src/held.ts'))],
      ['codex: a bare CR in the path', codexPatch(update('*** Update File: x\r/../src/held.ts'))],
      ['gemini: a percent-encoded path', agents.gemini('src/%68eld.ts')],
      ['gemini: a leading @', agents.gemini('@src/held.ts')],
      ['gemini: replace finds a bare name', ['gemini', 'replace', { file_path: 'held.ts', old_string: '1' }]],
    ]
    for (const [agent, call] of Object.entries(agents)) {
      held.push(
        [`${agent}: through a linked directory`, call(path.join(cloneB, 'lnk/held.ts'))],
        [`${agent}: through a linked file`, call(path.join(cloneB, 'alias.ts'))],
        [`${agent}: through a link to the repo`, call(path.join(dir, 'bob-link/src/held.ts'))],
        [`${agent}: working in a subdirectory`, call(path.join(cloneB, 'src/held.ts')), path.join(cloneB, 'src')],
        [`${agent}: working outside the repo`, call(path.join(cloneB, 'src/held.ts')), outside],
        [`${agent}: working in a nested repo`, call('../src/held.ts'), path.join(cloneB, 'sub')],
      )
      // Only where the disk itself takes both spellings for one file.
      if (existsSync(path.join(cloneB, 'SRC'))) {
        held.push([`${agent}: in another case`, call(path.join(cloneB, 'SRC/Held.ts'))])
      }
    }
    for (const [name, [agent, tool, input], cwd] of held) {
      await t.test(name, async () => assert.equal(await refused(agent, tool, input, cwd), true))
    }
    for (const [agent, call] of Object.entries(agents)) {
      await t.test(`${agent}: free and outside files are allowed`, async () => {
        for (const f of ['src/free.ts', 'lnk/free.ts', 'src/brand-new.ts', '../outside/held.ts', 'away/held.ts']) {
          const [a, tool, input] = call(path.join(cloneB, f))
          assert.equal(await refused(a, tool, input), false, f)
        }
      })
    }
  })

  test('join --force: the old session is refused, and a new one on the same branch finishes the task', async () => {
    const localFile = path.join(cloneC, '.switchboard', 'local.json')
    const token = () => (JSON.parse(readFileSync(localFile, 'utf8')) as { cloneToken: string }).cloneToken
    const post = async (route: string, body: unknown, bearer = token()) => {
      const res = await fetch(`${url}${route}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${bearer}`,
        },
        body: JSON.stringify(body),
      })
      const text = await res.text()
      return { status: res.status, body: JSON.parse(text.match(/^data: (.*)$/m)?.[1] ?? text) }
    }
    const tool = async (name: string, args: Record<string, unknown>) => {
      const call = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }
      return (await post('/v1/mcp', call)).body.result.structuredContent
    }
    const as =
      (session: string) =>
      (event: string, stdin: Record<string, unknown> = {}) =>
        fire(
          cloneC,
          '.claude/settings.json',
          event,
          { session_id: session, cwd: cloneC, ...stdin },
          { env: { CLAUDE_PROJECT_DIR: cloneC } },
        )
    /** One edit as Claude Code makes it: ask, write, report. */
    const edit = async (session: string, text: string) => {
      const file = path.join(cloneC, 'src/task.ts')
      const call = { tool_name: 'Write', tool_input: { file_path: file, content: text } }
      const answer = await as(session)('PreToolUse', call)
      assert.notEqual(answer.hookSpecificOutput?.permissionDecision, 'deny', JSON.stringify(answer))
      writeFileSync(file, text)
      await as(session)('PostToolUse', { ...call, tool_response: {} })
    }
    const eventually = async (what: string, check: () => boolean) => {
      for (let i = 0; i < 100; i++) {
        if (check()) return
        await new Promise((r) => setTimeout(r, 100))
      }
      assert.fail(`never happened: ${what}`)
    }
    const inOrigin = (branch: string) =>
      spawnSync('git', ['show', `${branch}:src/task.ts`], { cwd: origin, encoding: 'utf8' }).stdout

    await as('carol-one')('SessionStart')
    const branch = git(cloneC, 'branch', '--show-current')
    assert.match(branch, /^switchboard\//)
    const { taskId } = (await post('/v1/tasks', { title: 'Write task.ts', sessionId: 'carol-one' })).body
    assert.equal((await tool('hub_claim_task', { taskId, sessionId: 'carol-one' })).claimed, true)
    await edit('carol-one', 'export const step = 1\n')
    await eventually('the first edit is pushed', () => inOrigin(branch).includes('step = 1'))

    const old = token()
    const joined = spawnSync(process.execPath, [distCli, 'join', '--key', joinKey, '--force'], {
      cwd: cloneC,
      env,
      encoding: 'utf8',
    })
    assert.equal(joined.status, 0, joined.stderr)
    assert.match(joined.stdout, /The old enrolment, clone \S+, was retired/)
    assert.match(joined.stdout, /Start a new session/)
    assert.notEqual(token(), old)
    const ask = { session_id: 'carol-one', tool_name: 'Edit', tool_input: {} }
    assert.equal((await post('/v1/hooks/pre-tool-use', ask, old)).status, 401)
    assert.equal((await post('/v1/hooks/pre-tool-use', ask)).status, 403)

    await as('carol-two')('SessionStart')
    assert.equal(git(cloneC, 'branch', '--show-current'), branch, 'the new session goes on from the same branch')
    const claim = await tool('hub_claim_task', { taskId, sessionId: 'carol-two' })
    assert.equal(claim.claimed, true, JSON.stringify(claim))
    await edit('carol-two', 'export const step = 2\n')
    await eventually('the second edit is pushed', () => inOrigin(branch).includes('step = 2'))
    const done = await tool('hub_release_scope', { taskDone: true, summary: 'done', sessionId: 'carol-two' })
    assert.equal(done.released, true, JSON.stringify(done))
    await eventually('the task lands', () => inOrigin('switchboard/live').includes('step = 2'))
  })
})
