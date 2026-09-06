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
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtempSync } from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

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
    ['.switchboard/local.json', '.switchboard/*.pid', '.switchboard/cache.json', '.switchboard/transcript.lock', ''].join('\n'),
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
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify(responses.get(urlPath) ?? {}))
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

test('cursor-stop: delivery rides Claude\'s block shape, which Cursor parses as followup_message', async () => {
  const hub = await startMockHub(new Map([['/v1/hooks/stop', { stopBlockReason: 'The conductor suggests: claim T-03.' }]]))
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

test('switchboard run: wraps a command in a session, reports the child\'s own commits, passes its exit code through', async () => {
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
  assert.ok(post, 'the child\'s commit was reported')
  assert.deepEqual(post.body.paths, ['child.txt'])
  // The child's history is its own: reported as it stands, never rewritten.
  assert.equal(gitOut(repo, 'log', '-1', '--pretty=%s'), 'feat: child commit')

  const end = hub.requests.find((q) => q.path === '/v1/hooks/session-end')
  assert.ok(end, 'session ended when the child exited')

  killPidFile(repo, 'heartbeat.pid')
  await hub.close()
})
