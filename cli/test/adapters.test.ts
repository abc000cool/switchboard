// The harness adapters end-to-end through the BUILT hook bundle (dist/hook.mjs)
// against a mkdtemp git repo and an in-process mock hub: codex rides the
// canonical modes with `--agent codex` (same stdin contract as Claude Code),
// gemini gets its deny/stop dialects rendered, cursor gets its events
// translated (conversation_id → session id, per-event payloads), and
// `switchboard run` wraps an arbitrary command in a session — its own commits
// AND commits the child makes for itself both reaching the hub. What these
// tests pin is the TRANSLATION, so every assertion is about what crossed the
// wire or what landed on stdout, never about internals.

import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { mkdtempSync } from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { opencodePluginSource } from '../src/harness/opencode.ts'
import { patchPaths, translateEdit } from '../src/harness/tooluse.ts'
import { kindFromCommand } from '../src/run.ts'

const pkgRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const distCli = path.join(pkgRoot, 'dist', 'switchboard.mjs')
const distHook = path.join(pkgRoot, 'dist', 'hook.mjs')

function gitOut(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 20_000 })
  assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`)
  return (r.stdout ?? '').trim()
}

const cleanups: (() => void)[] = []
after(() => {
  for (const fn of cleanups) fn()
})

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
}

/** A git repo with the hook bundle installed and an enrolled-looking local.json. */
function makeRepo(hubUrl: string): string {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'swb-adapt-'))
  gitOut(repo, 'init', '-b', 'main')
  gitOut(repo, 'config', 'user.name', 'Test Human')
  gitOut(repo, 'config', 'user.email', 'test@example.com')
  gitOut(repo, 'config', 'commit.gpgsign', 'false')
  writeFileSync(path.join(repo, 'README.md'), 'seed\n')
  gitOut(repo, 'add', '.')
  gitOut(repo, 'commit', '-m', 'seed')
  mkdirSync(path.join(repo, '.switchboard'))
  copyFileSync(distHook, path.join(repo, '.switchboard', 'hook.mjs'))
  writeFileSync(
    path.join(repo, '.switchboard', 'config.json'),
    JSON.stringify({
      hubUrl,
      repoKey: 'demo',
      baseBranch: 'main',
      liveBranch: 'switchboard/live',
      buildCmd: '',
      testCmd: '',
    }),
  )
  // What a real repo looks like after init: the per-clone files ignored, the
  // committable scaffolding committed. Without this the sweep's first pass eats
  // the scaffolding and every paths assertion is about the fixture, not the code.
  writeFileSync(
    path.join(repo, '.gitignore'),
    [
      '.switchboard/local.json',
      '.switchboard/*.pid',
      '.switchboard/cache.json',
      '.switchboard/transcript.lock',
      '',
    ].join('\n'),
  )
  gitOut(repo, 'add', '.gitignore', '.switchboard/config.json', '.switchboard/hook.mjs')
  gitOut(repo, 'commit', '-q', '-m', 'switchboard scaffolding')
  writeFileSync(
    path.join(repo, '.switchboard', 'local.json'),
    JSON.stringify({ cloneId: 'clone-adapt', machineToken: 'aaaabbbbccccdddd', cloneToken: 'clone-token-0001' }),
  )
  cleanups.push(() => killPidFile(repo, 'heartbeat.pid'))
  return repo
}

type HubRequest = { path: string; body: any }

/** An answer may be a function of the request; `undefined` from it leaves the request hanging, like a wedged hub. */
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
      requests.push({ path: urlPath, body })
      const configured = responses.get(urlPath) ?? {}
      const answer = typeof configured === 'function' ? configured(body) : configured
      if (answer === undefined) return
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify(answer))
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number }
      // A failed assertion skips the test's own close(); without this hook the
      // listening server (plus any keep-alive heartbeat socket) holds the test
      // process open forever and a red suite reads as a hung one.
      cleanups.push(() => {
        server.closeAllConnections()
        server.close()
      })
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        requests,
        close: () =>
          new Promise((r) => {
            server.closeAllConnections()
            server.close(() => r())
          }),
      })
    })
  })
}

type RunResult = { status: number | null; stdout: string; stderr: string }

/** Async spawn of the built hook with an argv tail (`--agent codex` and friends). */
function runHook(repo: string, argv: string[], stdinObj?: unknown): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(repo, '.switchboard', 'hook.mjs'), ...argv], {
      cwd: repo,
      env: { ...process.env, CLAUDE_PROJECT_DIR: repo, SWITCHBOARD_SKIP_MCP: '1' },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()))
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()))
    const timer = setTimeout(() => child.kill('SIGKILL'), 20_000)
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ status: code, stdout, stderr })
    })
    child.stdin.end(stdinObj === undefined ? '' : JSON.stringify(stdinObj))
  })
}

function readLocal(repo: string): any {
  return JSON.parse(readFileSync(path.join(repo, '.switchboard', 'local.json'), 'utf8'))
}

/* --------------------------------- codex ---------------------------------- */

test('codex session-start: same stdin contract, kind and channel declared, transcript pointer scrubbed', async () => {
  const hub = await startMockHub(new Map([['/v1/hooks/session-start', { context: 'Board state: T-01 open.' }]]))
  const repo = makeRepo(hub.url)
  // A pointer a PRIOR Claude session left behind: pumped under a codex session's
  // id it would restate an old conversation — the adapter must scrub it.
  const local0 = readLocal(repo)
  local0.transcriptPath = '/tmp/old-claude-transcript.jsonl'
  writeFileSync(path.join(repo, '.switchboard', 'local.json'), JSON.stringify(local0))

  const r = await runHook(repo, ['session-start', '--agent', 'codex'], {
    session_id: 'codex-sess-0001',
    cwd: repo,
    transcript_path: '/tmp/codex-rollout.jsonl',
    hook_event_name: 'SessionStart',
  })
  assert.equal(r.status, 0)

  const reg = hub.requests.find((q) => q.path === '/v1/hooks/session-start')
  assert.ok(reg, 'registration reached the hub')
  assert.equal(reg.body.agentKind, 'codex')
  assert.equal(reg.body.promptChannel, true)
  assert.equal(reg.body.sessionId, 'codex-sess-0001')

  const local = readLocal(repo)
  assert.equal(local.agentKind, 'codex')
  // Neither the stale Claude pointer nor the codex rollout path may survive:
  // the pump reads Claude JSONL and nothing else.
  assert.equal(local.transcriptPath, undefined)

  // The board seed rides the same shape Codex parses (its contract is Claude's).
  const out = JSON.parse(r.stdout)
  assert.equal(out.hookSpecificOutput.hookEventName, 'SessionStart')
  assert.match(out.hookSpecificOutput.additionalContext, /Board state: T-01 open\./)

  killPidFile(repo, 'heartbeat.pid')
  await hub.close()
})

test('codex stop: a delivered prompt renders as additionalContext, never decision:block', async () => {
  const hub = await startMockHub(new Map([['/v1/hooks/stop', { stopBlockReason: 'Operator says: take T-02 next.' }]]))
  const repo = makeRepo(hub.url)

  const r = await runHook(repo, ['stop', '--agent', 'codex'], { session_id: 'codex-sess-0001', cwd: repo })
  assert.equal(r.status, 0)
  const out = JSON.parse(r.stdout)
  assert.equal(out.decision, undefined)
  assert.equal(out.hookSpecificOutput.hookEventName, 'Stop')
  assert.equal(out.hookSpecificOutput.additionalContext, 'Operator says: take T-02 next.')
  await hub.close()
})

/* --------------------------------- gemini --------------------------------- */

test('gemini pre-tool: a hub deny renders in gemini dialect; shell tool names normalize to Bash', async () => {
  const hub = await startMockHub(
    new Map([
      [
        '/v1/hooks/pre-tool-use',
        {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: 'src/x.ts is held by Maya.',
          },
        },
      ],
    ]),
  )
  const repo = makeRepo(hub.url)

  const r = await runHook(repo, ['pre-tool-use', '--agent', 'gemini'], {
    session_id: 'gem-sess-0001',
    cwd: repo,
    hook_event_name: 'BeforeTool',
    tool_name: 'run_shell_command',
    tool_input: { command: 'rm -rf src' },
  })
  assert.equal(r.status, 0)
  const out = JSON.parse(r.stdout)
  // Gemini's BeforeTool parses top-level decision/reason; Claude's shape would be noise.
  assert.deepEqual(out, { decision: 'deny', reason: 'src/x.ts is held by Maya.' })
  // And the wire saw the canonical spelling the hub's retro-grant keys on.
  const gate = hub.requests.find((q) => q.path === '/v1/hooks/pre-tool-use')
  assert.equal(gate?.body.tool_name, 'Bash')
  await hub.close()
})

test('gemini stop (AfterAgent): no injection channel — context is swallowed, never printed', async () => {
  const hub = await startMockHub(new Map([['/v1/hooks/stop', { context: 'Peer landed T-01 on live.' }]]))
  const repo = makeRepo(hub.url)

  const r = await runHook(repo, ['stop', '--agent', 'gemini'], { session_id: 'gem-sess-0001', cwd: repo })
  assert.equal(r.status, 0)
  assert.equal(r.stdout.trim(), '')
  await hub.close()
})

/* --------------------------------- cursor --------------------------------- */

test('cursor-session-start: conversation_id becomes the session, context renders as additional_context', async () => {
  const hub = await startMockHub(new Map([['/v1/hooks/session-start', { context: 'Board state: T-01 open.' }]]))
  const repo = makeRepo(hub.url)

  const r = await runHook(repo, ['cursor-session-start'], {
    conversation_id: 'cur-conv-0001',
    session_id: 'cur-conv-0001',
    hook_event_name: 'sessionStart',
    workspace_roots: [repo],
    composer_mode: 'agent',
  })
  assert.equal(r.status, 0)

  const reg = hub.requests.find((q) => q.path === '/v1/hooks/session-start')
  assert.equal(reg?.body.sessionId, 'cur-conv-0001')
  assert.equal(reg?.body.agentKind, 'cursor')
  assert.equal(reg?.body.promptChannel, true)

  const out = JSON.parse(r.stdout)
  assert.deepEqual(out, { additional_context: 'Board state: T-01 open.' })

  killPidFile(repo, 'heartbeat.pid')
  await hub.close()
})

test('cursor-shell: the shell gate translates to the Bash lane and denies in cursor dialect', async () => {
  const hub = await startMockHub(
    new Map([
      [
        '/v1/hooks/pre-tool-use',
        {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: 'db/schema.sql produced a merge conflict 4 minutes ago.',
          },
        },
      ],
    ]),
  )
  const repo = makeRepo(hub.url)

  const r = await runHook(repo, ['cursor-shell'], {
    conversation_id: 'cur-conv-0001',
    hook_event_name: 'beforeShellExecution',
    command: 'psql < db/schema.sql',
    cwd: repo,
  })
  assert.equal(r.status, 0)
  const out = JSON.parse(r.stdout)
  assert.equal(out.permission, 'deny')
  assert.match(out.agent_message, /merge conflict/)
  assert.match(out.user_message, /merge conflict/)

  const gate = hub.requests.find((q) => q.path === '/v1/hooks/pre-tool-use')
  assert.equal(gate?.body.session_id, 'cur-conv-0001')
  assert.equal(gate?.body.tool_name, 'Bash')
  assert.equal(gate?.body.tool_input.command, 'psql < db/schema.sql')
  await hub.close()
})

test('cursor-edit: afterFileEdit micro-commits on the work branch and prints NOTHING (no output channel)', async () => {
  const hub = await startMockHub(
    new Map([
      ['/v1/hooks/session-start', {}],
      ['/v1/hooks/post-tool-use', { context: 'Maya is editing the same file.' }],
    ]),
  )
  const repo = makeRepo(hub.url)
  // Registration first: it is what moves the clone onto the session's work branch.
  await runHook(repo, ['cursor-session-start'], {
    conversation_id: 'cur-conv-0001',
    workspace_roots: [repo],
  })

  writeFileSync(path.join(repo, 'src.ts'), 'export const x = 1\n')
  const r = await runHook(repo, ['cursor-edit'], {
    conversation_id: 'cur-conv-0001',
    hook_event_name: 'afterFileEdit',
    file_path: path.join(repo, 'src.ts'),
    edits: [{ old_string: '', new_string: 'export const x = 1' }],
    workspace_roots: [repo],
  })
  assert.equal(r.status, 0)
  // afterFileEdit has no output channel: even a hub context line stays off stdout.
  assert.equal(r.stdout.trim(), '')

  const post = hub.requests.find((q) => q.path === '/v1/hooks/post-tool-use')
  assert.deepEqual(post?.body.paths, ['src.ts'])
  assert.ok(post?.body.commit?.sha, 'micro-commit reported')
  assert.match(gitOut(repo, 'log', '-1', '--pretty=%s'), /\[switchboard\] session=cur-conv-0001/)
  assert.match(gitOut(repo, 'branch', '--show-current'), /^switchboard\//)

  killPidFile(repo, 'heartbeat.pid')
  await hub.close()
})

test("cursor-stop: delivery rides Claude's block shape, which Cursor parses as followup_message", async () => {
  const hub = await startMockHub(
    new Map([['/v1/hooks/stop', { stopBlockReason: 'The conductor suggests: claim T-03.' }]]),
  )
  const repo = makeRepo(hub.url)

  const r = await runHook(repo, ['cursor-stop'], {
    conversation_id: 'cur-conv-0001',
    hook_event_name: 'stop',
    status: 'completed',
    loop_count: 0,
    workspace_roots: [repo],
  })
  assert.equal(r.status, 0)
  const out = JSON.parse(r.stdout)
  assert.deepEqual(out, { decision: 'block', reason: 'The conductor suggests: claim T-03.' })
  await hub.close()
})

test('cursor-stop with loop_count > 0 reports stopHookActive so the hub delivers as context, not another block', async () => {
  const hub = await startMockHub(new Map([['/v1/hooks/stop', {}]]))
  const repo = makeRepo(hub.url)

  await runHook(repo, ['cursor-stop'], {
    conversation_id: 'cur-conv-0001',
    status: 'completed',
    loop_count: 2,
    workspace_roots: [repo],
  })
  const stop = hub.requests.find((q) => q.path === '/v1/hooks/stop')
  assert.equal(stop?.body.stopHookActive, true)
  await hub.close()
})

/* ---------------------------- edits, translated ---------------------------- */
//
// Payload shapes are the harnesses' own; harness/tooluse.ts links the sources.

const GATE = '/v1/hooks/pre-tool-use'
const deny = (reason: string) => ({
  hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
})
/** A hub that refuses exactly these repo-relative files and says why. */
const refusing =
  (repo: () => string, ...held: string[]) =>
  (body: any) => {
    const rel = path.relative(repo(), body.tool_input?.file_path ?? repo())
    return held.includes(rel) ? deny(`${rel} is held by Maya.`) : {}
  }
const gated = (hub: { requests: HubRequest[] }) => hub.requests.filter((q) => q.path === GATE).map((q) => q.body)
const patchText = (...lines: string[]) => ['*** Begin Patch', ...lines, '*** End Patch', ''].join('\n')
const writeCacheFile = (repo: string, held: string) =>
  writeFileSync(
    path.join(repo, '.switchboard', 'cache.json'),
    JSON.stringify({
      fetchedAt: Date.now(),
      leases: { [held]: { humanName: 'Maya', expiresAt: Date.now() + 60_000 } },
    }),
  )

test('patchPaths: every file a patch writes, both ends of a move, and nothing a hunk merely quotes', () => {
  const text = patchText(
    '*** Add File: docs/new file.md',
    '+*** Delete File: quoted-in-an-added-line.ts',
    '*** Update File: src/a.ts',
    '*** Move to: src/b.ts',
    '@@',
    ' *** Update File: quoted-in-a-context-line.ts',
    '-*** Move to: quoted-in-a-removed-line.ts',
    '+x',
    '  *** Delete File: indented-is-still-context.ts',
    '*** Delete File: src/c.ts',
  )
  const expected = ['docs/new file.md', 'src/a.ts', 'src/b.ts', 'src/c.ts']
  assert.deepEqual(patchPaths(text), expected)
  assert.deepEqual(patchPaths(text.replaceAll('\n', '\r\n')), expected)
  assert.deepEqual(patchPaths(`<<'EOF'\n${text}EOF`), expected)
  assert.deepEqual(patchPaths('not a patch'), [])
})

test('patchPaths: reads a header the way the harness that wrote it does', () => {
  const both = (line: string) => [patchPaths(patchText(line), 'codex'), patchPaths(patchText(line), 'opencode')]
  // OpenCode 1.x wants no space after the colon. Codex does, and refuses the whole patch without it.
  assert.deepEqual(both('*** Add File:a.ts'), [[], ['a.ts']])
  assert.deepEqual(both('*** Delete File:\ta.ts'), [[], ['a.ts']])
  // Codex keeps everything after that one space; OpenCode trims it.
  assert.deepEqual(both('*** Add File:  a.ts'), [[' a.ts'], ['a.ts']])
  // Rust trims U+0085 and JavaScript does not; with U+FEFF it is the other way round.
  assert.deepEqual(both('*** Add File: a.ts\u0085'), [['a.ts'], ['a.ts\u0085']])
  assert.deepEqual(both('*** Add File: a.ts\ufeff'), [['a.ts\ufeff'], ['a.ts']])
  assert.deepEqual(both('\u2028*** Delete File: a\rb\u2029c.ts'), [['a\rb\u2029c.ts'], ['a\rb\u2029c.ts']])
  assert.deepEqual(both('*** Update File: '), [[], []])
})

test('translateEdit: names a harness does not use for edits, and Claude Code, are left alone', () => {
  const of = (agent: string, toolName: string, toolInput: Record<string, unknown>) =>
    translateEdit({ agent, toolName, toolInput, cwd: '/r/sub' })
  assert.deepEqual(of('gemini', 'replace', { file_path: '../a.ts' }), { toolName: 'Edit', paths: ['/r/a.ts'] })
  assert.deepEqual(of('opencode', 'write', { path: '/r/a.ts' }), { toolName: 'Write', paths: ['/r/a.ts'] })
  assert.deepEqual(of('codex', 'apply_patch', { command: 7 }), { toolName: 'Edit', paths: [], unread: 'apply_patch' })
  // A patch that writes nothing is not one we failed to read.
  assert.deepEqual(of('codex', 'apply_patch', { command: patchText() }), { toolName: 'Edit', paths: [] })
  assert.equal(of('opencode', 'read', { filePath: '/r/a.ts' }), null)
  assert.equal(of('codex', 'toString', {}), null)
  assert.equal(of('claude-code', 'Edit', { file_path: '/r/a.ts' }), null)
})

for (const c of [
  { agent: 'gemini', tool: 'write_file', wire: 'Write', input: (f: string) => ({ file_path: f, content: 'secret' }) },
  {
    agent: 'gemini',
    tool: 'replace',
    wire: 'Edit',
    input: (f: string) => ({ file_path: f, instruction: 'i', old_string: 'a', new_string: 'secret' }),
  },
  {
    agent: 'codex',
    tool: 'apply_patch',
    wire: 'Edit',
    input: (f: string) => ({ command: patchText(`*** Update File: ${f}`, '@@', '-a', '+secret') }),
  },
]) {
  test(`${c.agent} ${c.tool}: a canonical ${c.wire} reaches the hub, and its deny comes back in ${c.agent}'s format`, async () => {
    let repo = ''
    const hub = await startMockHub(new Map([[GATE, refusing(() => repo, 'src/held.ts')]]))
    repo = makeRepo(hub.url)
    const pre = (file: string) =>
      runHook(repo, ['pre-tool-use', '--agent', c.agent], {
        session_id: 's1',
        cwd: repo,
        hook_event_name: c.agent === 'gemini' ? 'BeforeTool' : 'PreToolUse',
        tool_name: c.tool,
        tool_input: c.input(file),
      })

    const reason = 'src/held.ts is held by Maya.'
    for (const file of ['src/held.ts', path.join(repo, 'src/held.ts')]) {
      const r = await pre(file)
      assert.equal(r.status, 0)
      assert.deepEqual(JSON.parse(r.stdout), c.agent === 'gemini' ? { decision: 'deny', reason } : deny(reason))
    }
    assert.equal((await pre('src/free.ts')).stdout, '')

    const [first] = gated(hub)
    assert.equal(first.tool_name, c.wire)
    // The path alone crosses the wire: no patch text, no file contents.
    assert.deepEqual(first.tool_input, { file_path: path.join(repo, 'src/held.ts') })
    assert.equal(JSON.stringify(gated(hub)).includes('secret'), false)
    await hub.close()
  })
}

test('opencode: 1.x and 2.x tool names and arguments become canonical edits, and a deny is thrown', async () => {
  let repo = ''
  const hub = await startMockHub(new Map([[GATE, refusing(() => repo, 'src/held.ts')]]))
  repo = makeRepo(hub.url)
  const file = path.join(repo, 'plugin.mjs')
  writeFileSync(file, opencodePluginSource())
  const plugin = await import(pathToFileURL(file).href)

  const v1 = await plugin.default.server({ directory: repo, client: { session: { prompt: async () => ({}) } } })
  const hooks: Record<string, (event: unknown) => Promise<void>> = {}
  await plugin.default.setup({
    location: { directory: repo },
    tool: { hook: async (name: string, fn: (event: unknown) => Promise<void>) => void (hooks[name] = fn) },
    session: { synthetic: async () => ({}), prompt: async () => ({}) },
    event: { subscribe: async function* () {} },
  })
  const run1 = (tool: string, args: unknown) =>
    v1['tool.execute.before']({ tool, sessionID: 'o1', callID: 'c' }, { args })
  const run2 = (tool: string, input: unknown) => hooks['execute.before']!({ tool, sessionID: 'o2', input })

  const held = path.join(repo, 'src/held.ts')
  const patchArgs = { patchText: patchText('*** Update File: src/held.ts', '@@', '-a', '+b') }
  const calls: [() => Promise<void>, string][] = [
    [() => run1('edit', { filePath: held, oldString: 'a', newString: 'b' }), 'Edit'],
    [() => run1('write', { filePath: held, content: 'b' }), 'Write'],
    [() => run1('multiedit', { filePath: held, edits: [] }), 'MultiEdit'],
    [() => run1('apply_patch', patchArgs), 'Edit'],
    [() => run2('edit', { path: held, oldString: 'a', newString: 'b' }), 'Edit'],
    [() => run2('write', { path: 'src/held.ts', content: 'b' }), 'Write'],
    [() => run2('patch', patchArgs), 'Edit'],
  ]
  for (const [call, wire] of calls) {
    await assert.rejects(call, /^Error: src\/held\.ts is held by Maya\.$/)
    const last = gated(hub).at(-1)
    assert.equal(last.tool_name, wire)
    assert.deepEqual(last.tool_input, { file_path: held })
  }
  await run1('edit', { filePath: path.join(repo, 'src/free.ts') })
  await run1('read', { filePath: held })
  killPidFile(repo, 'heartbeat.pid')
  await hub.close()
})

test("opencode 2.x: only this project's sessions register, and a prompt from the board starts a turn", async () => {
  const hub = await startMockHub(
    new Map<string, unknown>([
      ['/v1/hooks/session-start', { context: 'Board state: T-01 open.' }],
      ['/v1/hooks/stop', { stopBlockReason: 'Take T-02 next.' }],
    ]),
  )
  const repo = makeRepo(hub.url)
  const file = path.join(repo, 'plugin.mjs')
  writeFileSync(file, opencodePluginSource())
  gitOut(repo, 'add', '.')
  gitOut(repo, 'commit', '-m', 'plugin')
  const { default: plugin } = await import(pathToFileURL(file).href)
  const sent: unknown[] = []
  let finished = () => {}
  const drained = new Promise<void>((resolve) => (finished = resolve))
  await plugin.setup({
    location: { directory: repo },
    tool: { hook: async () => {} },
    session: {
      synthetic: async (m: unknown) => void sent.push(m),
      prompt: async (m: unknown) => void sent.push(m),
    },
    event: {
      subscribe: async function* () {
        yield { type: 'session.created', data: { sessionID: 'elsewhere', location: { directory: '/other' } } }
        yield { type: 'session.execution.succeeded', data: { sessionID: 'elsewhere' } }
        yield { type: 'session.created', data: { sessionID: 'ours', location: { directory: repo } } }
        yield { type: 'session.execution.succeeded', data: { sessionID: 'ours' } }
        yield { type: 'session.deleted', data: { sessionID: 'ours' } }
        finished()
      },
    },
  })
  await drained
  assert.deepEqual(sent, [
    { sessionID: 'ours', text: 'Board state: T-01 open.', resume: false },
    { sessionID: 'ours', text: 'Take T-02 next.' },
  ])
  const lifecycle = hub.requests.filter((q) => /session-start|stop|session-end/.test(q.path))
  assert.deepEqual(
    lifecycle.map((q) => [q.path.split('/').pop(), q.body.sessionId]),
    [
      ['session-start', 'ours'],
      ['stop', 'ours'],
      ['session-end', 'ours'],
    ],
  )
  killPidFile(repo, 'heartbeat.pid')
  await hub.close()
})

test('codex patch over several files: one request each, any deny refuses the whole patch and ends the asking', async () => {
  let repo = ''
  const hub = await startMockHub(new Map([[GATE, refusing(() => repo, 'c.ts')]]))
  repo = makeRepo(hub.url)
  const pre = (...lines: string[]) =>
    runHook(repo, ['pre-tool-use', '--agent', 'codex'], {
      session_id: 's1',
      cwd: repo,
      tool_name: 'apply_patch',
      tool_input: { command: patchText(...lines) },
    })
  const asked = () => gated(hub).map((b) => path.relative(repo, b.tool_input.file_path))

  const lines = [
    '*** Add File: a.ts',
    '+1',
    '*** Update File: b.ts',
    '*** Move to: c.ts',
    '@@',
    '-1',
    '+2',
    '*** Delete File: d.ts',
  ]
  assert.deepEqual(JSON.parse((await pre(...lines)).stdout), deny('c.ts is held by Maya.'))
  assert.deepEqual(asked(), ['a.ts', 'b.ts', 'c.ts'])

  // A file the snapshot shows as held goes first, so nothing is leased on the way to a denial.
  hub.requests.length = 0
  writeCacheFile(repo, 'c.ts')
  await pre(...lines)
  assert.deepEqual(asked(), ['c.ts'])

  hub.requests.length = 0
  assert.equal((await pre('*** Add File: a.ts', '+1', '*** Add File: b.ts', '+1')).stdout, '')
  assert.deepEqual(asked(), ['a.ts', 'b.ts'])
  await hub.close()
})

test('codex: a patch applied from a subdirectory is gated and committed under its repo path', async () => {
  let repo = ''
  const hub = await startMockHub(new Map<string, unknown>([[GATE, refusing(() => repo, 'src/held.ts')]]))
  repo = makeRepo(hub.url)
  mkdirSync(path.join(repo, 'src'))
  const run = (mode: string, file: string) =>
    runHook(repo, [mode, '--agent', 'codex'], {
      session_id: 's1',
      cwd: path.join(repo, 'src'),
      tool_name: 'apply_patch',
      tool_input: { command: patchText(`*** Add File: ${file}`, '+1') },
    })
  assert.deepEqual(JSON.parse((await run('pre-tool-use', 'held.ts')).stdout), deny('src/held.ts is held by Maya.'))
  assert.equal(gated(hub)[0].cwd, repo)

  writeFileSync(path.join(repo, 'src', 'new.ts'), '1\n')
  await run('post-tool-use', 'new.ts')
  const post = hub.requests.find((q) => q.path === '/v1/hooks/post-tool-use')
  assert.deepEqual(post?.body.paths, ['src/new.ts'])
  assert.deepEqual(post?.body.commit.files, ['src/new.ts'])
  await hub.close()
})

test('a hub that is down leaves the snapshot to judge translated edits, and only edits', async () => {
  const repo = makeRepo('http://127.0.0.1:9')
  writeCacheFile(repo, 'src/held.ts')
  const pre = async (agent: string, tool_name: string, tool_input: unknown) =>
    (await runHook(repo, ['pre-tool-use', '--agent', agent], { session_id: 's1', cwd: repo, tool_name, tool_input }))
      .stdout
  const held = path.join(repo, 'src/held.ts')

  assert.match(JSON.parse(await pre('gemini', 'write_file', { file_path: 'src/held.ts' })).reason, /src\/held\.ts/)
  const patch = { command: patchText('*** Add File: a.ts', '+1', '*** Delete File: src/held.ts') }
  assert.equal(JSON.parse(await pre('codex', 'apply_patch', patch)).hookSpecificOutput.permissionDecision, 'deny')
  assert.equal(
    JSON.parse(await pre('opencode', 'edit', { filePath: held })).hookSpecificOutput.permissionDecision,
    'deny',
  )
  assert.equal(await pre('opencode', 'edit', { filePath: path.join(repo, 'src/free.ts') }), '')
  assert.equal(await pre('opencode', 'read', { filePath: held }), '')
})

test('a hub that hangs costs a patch one timeout, not one per file, and then fails open', async () => {
  const hub = await startMockHub(new Map([[GATE, () => undefined]]))
  const repo = makeRepo(hub.url)
  const files = Array.from({ length: 6 }, (_, i) => [`*** Add File: f${i}.ts`, '+1']).flat()
  const startedAt = Date.now()
  const r = await runHook(repo, ['pre-tool-use', '--agent', 'codex'], {
    session_id: 's1',
    cwd: repo,
    tool_name: 'apply_patch',
    tool_input: { command: patchText(...files) },
  })
  assert.equal(r.stdout, '')
  assert.equal(gated(hub).length, 1)
  assert.ok(Date.now() - startedAt < 4_500, 'inside the 5s the harness allows the hook')
  await hub.close()
})

test('post-tool-use: every file of a patch is committed and reported; ignored and outside files are not', async () => {
  const hub = await startMockHub(new Map())
  const repo = makeRepo(hub.url)
  const outside = path.join(mkdtempSync(path.join(os.tmpdir(), 'swb-outside-')), 'x.ts')
  writeFileSync(outside, '1\n')
  writeFileSync(path.join(repo, 'old.ts'), 'export const moved = "long enough for git to call it a rename"\n')
  writeFileSync(path.join(repo, '.git', 'info', 'exclude'), 'ignored.ts\n')
  gitOut(repo, 'add', 'old.ts')
  gitOut(repo, 'commit', '-q', '-m', 'old')
  gitOut(repo, 'mv', 'old.ts', 'new.ts')
  gitOut(repo, 'reset', '-q')
  for (const f of ['added.ts', 'ignored.ts', 'bystander.ts']) writeFileSync(path.join(repo, f), '1\n')

  await runHook(repo, ['post-tool-use', '--agent', 'codex'], {
    session_id: 's1',
    cwd: repo,
    tool_name: 'apply_patch',
    tool_input: {
      command: patchText(
        '*** Add File: ignored.ts',
        '+1',
        `*** Add File: ${path.join(repo, 'added.ts')}`,
        '+1',
        '*** Update File: old.ts',
        '*** Move to: new.ts',
        '@@',
        '-1',
        '+2',
        `*** Add File: ${outside}`,
        '+1',
      ),
    },
    tool_response: 'Done!',
  })
  const post = hub.requests.find((q) => q.path === '/v1/hooks/post-tool-use')?.body
  assert.deepEqual(post.paths, ['ignored.ts', 'added.ts', 'old.ts', 'new.ts'])
  assert.deepEqual(post.commit.files, ['added.ts', 'new.ts'])
  assert.deepEqual(post.renames, [{ from: 'old.ts', to: 'new.ts' }])
  assert.equal(post.toolName, 'Edit')
  assert.match(gitOut(repo, 'log', '-1', '--pretty=%s'), /^\[switchboard\] session=s1 Edit: 3 files$/)
  assert.equal(gitOut(repo, 'status', '--porcelain'), '?? bystander.ts')
  await hub.close()
})

test('post-tool-use: gemini and opencode edits commit their one file; an opencode read commits nothing', async () => {
  const hub = await startMockHub(new Map())
  const repo = makeRepo(hub.url)
  const post = async (agent: string, tool_name: string, tool_input: unknown) => {
    hub.requests.length = 0
    await runHook(repo, ['post-tool-use', '--agent', agent], { session_id: 's1', cwd: repo, tool_name, tool_input })
    return hub.requests.find((q) => q.path === '/v1/hooks/post-tool-use')?.body
  }
  writeFileSync(path.join(repo, 'g.ts'), '1\n')
  assert.deepEqual((await post('gemini', 'write_file', { file_path: 'g.ts', content: '1\n' })).commit.files, ['g.ts'])
  writeFileSync(path.join(repo, 'o.ts'), '1\n')
  const read = await post('opencode', 'read', { filePath: path.join(repo, 'o.ts') })
  assert.deepEqual([read.paths, read.commit], [[], undefined])
  assert.deepEqual((await post('opencode', 'edit', { filePath: path.join(repo, 'o.ts') })).commit.files, ['o.ts'])
  await hub.close()
})

test('claude code is not translated: its payload reaches the hub exactly as it was sent', async () => {
  const hub = await startMockHub(new Map([[GATE, deny('held')]]))
  const repo = makeRepo(hub.url)
  const stdin = {
    session_id: 's1',
    cwd: repo,
    hook_event_name: 'PreToolUse',
    tool_name: 'Edit',
    tool_input: { file_path: path.join(repo, 'src/a.ts'), old_string: 'a', new_string: 'b' },
  }
  const r = await runHook(repo, ['pre-tool-use'], stdin)
  assert.deepEqual(JSON.parse(r.stdout), deny('held'))
  assert.deepEqual(gated(hub), [stdin])
  // Even a tool name another harness uses for edits means nothing here.
  await runHook(repo, ['pre-tool-use'], { ...stdin, tool_name: 'write_file' })
  assert.equal(gated(hub)[1].tool_name, 'write_file')
  await hub.close()
})

test('claude code after a cd, or through a link: the hub is asked about the file as the repo names it', async () => {
  const hub = await startMockHub(new Map([[GATE, {}]]))
  const repo = makeRepo(hub.url)
  mkdirSync(path.join(repo, 'src'))
  writeFileSync(path.join(repo, 'src/n.ipynb'), '{}')
  symlinkSync('src', path.join(repo, 'lnk'))
  const calls: [string, string, string, string][] = [
    ['Edit', 'file_path', path.join(repo, 'src'), path.join(repo, 'src/new.ts')],
    ['Write', 'file_path', repo, path.join(repo, 'lnk/new.ts')],
    ['NotebookEdit', 'notebook_path', path.join(repo, 'src'), path.join(repo, 'src/n.ipynb')],
  ]
  for (const [tool_name, field, cwd, file] of calls) {
    await runHook(repo, ['pre-tool-use'], { session_id: 's1', cwd, tool_name, tool_input: { [field]: file } })
  }
  const asked = gated(hub).map((b) => [b.tool_name, path.relative(b.cwd, b.tool_input.file_path)])
  assert.deepEqual(asked, [
    ['Edit', 'src/new.ts'],
    ['Write', 'src/new.ts'],
    ['NotebookEdit', 'src/n.ipynb'],
  ])
  await hub.close()
})

test('the local snapshot refuses a held file through a link too, and in another case where the disk takes both', async () => {
  const hub = await startMockHub(new Map([[GATE, () => undefined]]))
  const repo = makeRepo(hub.url)
  await hub.close() // nobody answers: only the snapshot is left
  mkdirSync(path.join(repo, 'src'))
  symlinkSync('src', path.join(repo, 'lnk'))
  writeCacheFile(repo, 'src/New.ts') // someone else's new file, not on this disk or in this index
  const files = ['lnk/New.ts', ...(existsSync(path.join(repo, 'SRC')) ? ['SRC/new.ts'] : [])]
  for (const file of files) {
    for (const agent of ['claude-code', 'gemini']) {
      const r = await runHook(repo, ['pre-tool-use', '--agent', agent], {
        session_id: 's1',
        cwd: repo,
        tool_name: agent === 'gemini' ? 'write_file' : 'Write',
        tool_input: { file_path: path.join(repo, file), content: 'x' },
      })
      assert.match(r.stdout, /src\/New\.ts.*Maya/, `${agent} ${file}`)
    }
  }
})

test('post-tool-use commits and reports the file the gate asked about', async () => {
  const hub = await startMockHub(
    new Map([
      [GATE, {}],
      ['/v1/hooks/post-tool-use', {}],
    ]),
  )
  const repo = makeRepo(hub.url)
  mkdirSync(path.join(repo, 'src'))
  writeFileSync(path.join(repo, 'src/a.ts'), 'a\n')
  gitOut(repo, 'add', 'src')
  gitOut(repo, 'commit', '-m', 'a')
  symlinkSync('src', path.join(repo, 'lnk'))
  const elsewhere = mkdtempSync(path.join(os.tmpdir(), 'swb-else-'))
  const abs = (f: string) => path.join(repo, f)
  const calls: [string, string, Record<string, unknown>, string][] = [
    ['claude-code', 'Edit', { file_path: abs('lnk/a.ts') }, path.join(repo, 'src')],
    ['gemini', 'write_file', { file_path: 'lnk/a.ts' }, repo],
    [
      'codex',
      'apply_patch',
      { command: patchText(`*** Update File: ${abs('src/a.ts')}`, '@@', '-a', '+b') },
      elsewhere,
    ],
  ]
  if (existsSync(abs('SRC'))) calls.push(['opencode', 'write', { filePath: abs('SRC/A.ts') }, repo])
  for (const [i, [agent, tool_name, tool_input, cwd]] of calls.entries()) {
    const stdin = { session_id: 's1', cwd, tool_name, tool_input }
    await runHook(repo, ['pre-tool-use', '--agent', agent], stdin)
    writeFileSync(abs('src/a.ts'), `edit ${i}\n`)
    await runHook(repo, ['post-tool-use', '--agent', agent], stdin)
    const { body } = hub.requests.filter((q) => q.path === '/v1/hooks/post-tool-use').at(-1)!
    const asked = gated(hub).at(-1)
    assert.equal(path.relative(asked.cwd, asked.tool_input.file_path), 'src/a.ts', agent)
    assert.deepEqual(body.paths, ['src/a.ts'], agent)
    assert.deepEqual(body.commit?.files, ['src/a.ts'], agent)
  }
  await hub.close()
})

test('deleting a link asks about the link and the file behind it, and commits the link', async () => {
  const hub = await startMockHub(
    new Map([
      [GATE, {}],
      ['/v1/hooks/post-tool-use', {}],
    ]),
  )
  const repo = makeRepo(hub.url)
  writeFileSync(path.join(repo, 'real.ts'), 'a\n')
  symlinkSync('real.ts', path.join(repo, 'link.ts'))
  gitOut(repo, 'add', '.')
  gitOut(repo, 'commit', '-m', 'a')
  const stdin = {
    session_id: 's1',
    cwd: repo,
    tool_name: 'apply_patch',
    tool_input: { command: patchText('*** Delete File: link.ts') },
  }
  await runHook(repo, ['pre-tool-use', '--agent', 'codex'], stdin)
  assert.deepEqual(
    gated(hub)
      .map((b) => path.basename(b.tool_input.file_path))
      .sort(),
    ['link.ts', 'real.ts'],
  )
  rmSync(path.join(repo, 'link.ts'))
  await runHook(repo, ['post-tool-use', '--agent', 'codex'], stdin)
  const { body } = hub.requests.filter((q) => q.path === '/v1/hooks/post-tool-use').at(-1)!
  assert.deepEqual(body.commit?.files, ['link.ts'])
  await hub.close()
})

test('an edit whose files cannot be read goes ahead, and the agent or its user is told it was not checked', async () => {
  const hub = await startMockHub(new Map([[GATE, {}]]))
  const repo = makeRepo(hub.url)
  const pre = async (agent: string, tool_name: string, tool_input: unknown) => {
    const r = await runHook(repo, ['pre-tool-use', '--agent', agent], {
      session_id: 's1',
      cwd: repo,
      tool_name,
      tool_input,
    })
    return r.stdout === '' ? null : JSON.parse(r.stdout)
  }
  const strange = { command: '*** Begin Patch\n*** Rewrite File => a.ts\n+x\n*** End Patch' }
  const codex = await pre('codex', 'apply_patch', strange)
  assert.equal(codex.hookSpecificOutput.permissionDecision, undefined)
  assert.match(codex.hookSpecificOutput.additionalContext, /apply_patch.*not checked/s)
  assert.match((await pre('gemini', 'write_file', { target: 'a.ts' })).systemMessage, /write_file.*not checked/s)
  // Nothing to write, nothing to say.
  assert.equal(await pre('codex', 'apply_patch', { command: patchText() }), null)
  await hub.close()
})

/* -------------------------------- run ------------------------------------- */

test('kindFromCommand names only kinds the hub knows', () => {
  assert.equal(kindFromCommand('aider'), 'aider')
  assert.equal(kindFromCommand('/usr/local/bin/aider'), 'aider')
  assert.equal(kindFromCommand('codex'), 'codex')
  assert.equal(kindFromCommand('cursor-agent'), 'cursor')
  assert.equal(kindFromCommand('gemini'), 'gemini')
  assert.equal(kindFromCommand('opencode'), 'opencode')
  assert.equal(kindFromCommand('claude'), 'claude-code')
  assert.equal(kindFromCommand('some-script.sh'), 'other')
})

test("switchboard run: wraps a command in a session, reports the child's own commits, passes its exit code through", async () => {
  const hub = await startMockHub(
    new Map([
      ['/v1/hooks/session-start', {}],
      ['/v1/hooks/post-tool-use', {}],
      ['/v1/hooks/session-end', {}],
    ]),
  )
  const repo = makeRepo(hub.url)

  // The child plays aider: it COMMITS for itself (the sweep must notice the
  // moved HEAD, not a dirty tree) and exits 7 (the code must pass through).
  // The script itself is committed first so the tree is CLEAN when the child
  // runs — a dirty child.sh would put the sweep on its dirty-tree lane and the
  // test would no longer exercise the foreign-commit detector at all.
  const script = [
    '#!/bin/sh',
    'echo "made by child" > child.txt',
    'git add child.txt',
    'git commit -q --no-verify -m "feat: child commit" ',
    'exit 7',
  ].join('\n')
  writeFileSync(path.join(repo, 'child.sh'), script, { mode: 0o755 })
  gitOut(repo, 'add', 'child.sh')
  gitOut(repo, 'commit', '-q', '-m', 'child fixture')

  const r: RunResult = await new Promise((resolve) => {
    const child = spawn(process.execPath, [distCli, 'run', '--', 'sh', 'child.sh'], {
      cwd: repo,
      env: { ...process.env, SWITCHBOARD_SKIP_MCP: '1' },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()))
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()))
    const timer = setTimeout(() => child.kill('SIGKILL'), 30_000)
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ status: code, stdout, stderr })
    })
  })

  assert.equal(r.status, 7, `stdout: ${r.stdout}\nstderr: ${r.stderr}`)

  const reg = hub.requests.find((q) => q.path === '/v1/hooks/session-start')
  assert.ok(reg, 'session registered')
  assert.equal(reg.body.agentKind, 'other')
  assert.equal(reg.body.promptChannel, false)

  const post = hub.requests.find((q) => q.path === '/v1/hooks/post-tool-use')
  assert.ok(post, "the child's commit was reported")
  assert.deepEqual(post.body.paths, ['child.txt'])
  // The child's history is its own: reported as it stands, never rewritten.
  assert.equal(gitOut(repo, 'log', '-1', '--pretty=%s'), 'feat: child commit')

  const end = hub.requests.find((q) => q.path === '/v1/hooks/session-end')
  assert.ok(end, 'session ended when the child exited')

  killPidFile(repo, 'heartbeat.pid')
  await hub.close()
})
