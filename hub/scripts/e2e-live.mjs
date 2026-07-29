#!/usr/bin/env node
// Live end-to-end: a real hub + two REAL Claude Code sessions in separate clones,
// hooks installed the way `switchboard init` installs them. Proves the loop the
// integration suite can only simulate: an actual agent takes a lease by editing,
// an actual second agent gets the factual denial and stands down, and a scripted
// MCP release lands the work on switchboard/live through the build gate.
//
//   node scripts/e2e-live.mjs          (from hub/)
//   SWITCHBOARD_E2E_SKIP=1             skips (CI has no claude login)
//
// Needs: a signed-in `claude` CLI on PATH, git, ~5 minutes.

import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HUB_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const CLI_DIST = path.join(path.dirname(HUB_DIR), 'cli', 'dist')
const PORT = Number(process.env.SWITCHBOARD_E2E_PORT ?? 7455)
const HUB_URL = `http://127.0.0.1:${PORT}`
const AGENT_TIMEOUT_MS = 4 * 60_000

const failures = []
let hubProc = null
const clones = []

function ok(name, cond, detail = '') {
  const mark = cond ? '✓' : '✗'
  console.log(`${mark} ${name}${detail ? ` — ${detail}` : ''}`)
  if (!cond) failures.push(name)
}

function sh(cwd, cmd, args, opts = {}) {
  return execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts }).trim()
}

function git(cwd, ...args) {
  return sh(cwd, 'git', args)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitFor(fn, timeoutMs, label) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (await fn()) return true
    await sleep(500)
  }
  throw new Error(`timed out waiting for ${label}`)
}

function agentEnv() {
  const env = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith('CLAUDE')) continue // a nested session must not inherit this harness's session context
    env[k] = v
  }
  env.SWITCHBOARD_SKIP_MCP = '1' // never let the e2e mutate the operator's real MCP config
  return env
}

function runClaude(cwd, prompt, logName) {
  return new Promise((resolve) => {
    const child = spawn(
      'claude',
      ['-p', prompt, '--permission-mode', 'acceptEdits', '--max-turns', '12'],
      { cwd, env: agentEnv(), stdio: ['ignore', 'pipe', 'pipe'] },
    )
    let out = ''
    let err = ''
    child.stdout.on('data', (c) => (out += c))
    child.stderr.on('data', (c) => (err += c))
    const timer = setTimeout(() => child.kill('SIGKILL'), AGENT_TIMEOUT_MS)
    child.on('close', (code) => {
      clearTimeout(timer)
      fs.writeFileSync(path.join(os.tmpdir(), `switchboard-e2e-${logName}.log`), out + '\n--- stderr ---\n' + err)
      resolve({ code, out, err })
    })
    child.on('error', () => {
      clearTimeout(timer)
      resolve({ code: 127, out, err: 'claude not found' })
    })
  })
}

async function boardFrame(boardKey) {
  const res = await fetch(`${HUB_URL}/v1/board/stream?k=${boardKey}`, {
    headers: { accept: 'text/event-stream' },
  })
  const reader = res.body.getReader()
  let buffer = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += new TextDecoder().decode(value)
    const at = buffer.indexOf('\n\n')
    if (at !== -1) {
      reader.cancel().catch(() => {})
      const dataLine = buffer
        .slice(0, at)
        .split('\n')
        .find((l) => l.startsWith('data: '))
      return dataLine ? JSON.parse(dataLine.slice(6)) : null
    }
  }
  return null
}

function cleanup() {
  for (const clone of clones) {
    const pidFile = path.join(clone, '.switchboard', 'heartbeat.pid')
    try {
      process.kill(Number(fs.readFileSync(pidFile, 'utf8').trim()), 'SIGKILL')
    } catch {}
  }
  if (hubProc) hubProc.kill('SIGTERM')
}

async function main() {
  if (process.env.SWITCHBOARD_E2E_SKIP === '1') {
    console.log('SKIPPED (SWITCHBOARD_E2E_SKIP=1)')
    return 0
  }
  try {
    sh(process.cwd(), 'claude', ['--version'])
  } catch {
    console.log('SKIPPED: no `claude` CLI on PATH — the live e2e needs a signed-in Claude Code install')
    return 0
  }

  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-e2e-'))
  console.log(`workspace: ${ws}`)
  const bare = path.join(ws, 'origin.git')
  fs.mkdirSync(bare)
  git(bare, 'init', '--bare', '--initial-branch=main')

  // Seed repo: real source files + `switchboard init` output, committed — the
  // zero-config story every clone inherits.
  const seed = path.join(ws, 'seed')
  git(ws, 'clone', bare, 'seed')
  git(seed, 'config', 'user.name', 'Seeder')
  git(seed, 'config', 'user.email', 'seed@example.com')
  fs.mkdirSync(path.join(seed, 'src'))
  fs.writeFileSync(path.join(seed, 'README.md'), '# e2e fixture\n')
  fs.writeFileSync(path.join(seed, 'src', 'util.js'), 'export function id(x) {\n  return x\n}\n')
  fs.writeFileSync(path.join(seed, 'src', 'other.js'), 'export const other = true\n')
  sh(seed, 'node', [path.join(CLI_DIST, 'switchboard.mjs'), 'init', '--hub', HUB_URL, '--build', '', '--test', ''])
  git(seed, 'add', '-A')
  git(seed, 'commit', '-q', '-m', 'seed: fixture + switchboard init')
  git(seed, 'push', '-q', 'origin', 'main')

  const settings = fs.readFileSync(path.join(seed, '.claude', 'settings.json'), 'utf8')

  const mkClone = (name, human) => {
    const dir = path.join(ws, name)
    git(ws, 'clone', bare, name)
    git(dir, 'config', 'user.name', human)
    git(dir, 'config', 'user.email', `${human.toLowerCase()}@example.com`)
    // Same hooks via UNTRACKED settings.local.json: fires without the workspace
    // trust dialog that would stall a headless -p session on a fresh clone.
    fs.writeFileSync(path.join(dir, '.claude', 'settings.local.json'), settings)
    clones.push(dir)
    return dir
  }
  const cloneA = mkClone('clone-a', 'Maya')
  const cloneB = mkClone('clone-b', 'Dev')

  console.log('starting hub…')
  hubProc = spawn(
    'node',
    [path.join(HUB_DIR, 'node_modules', '.bin', 'tsx'), path.join(HUB_DIR, 'src', 'index.ts'), 'start', '--repo', bare, '--port', String(PORT), '--data-dir', path.join(ws, 'hub-data')],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  )
  let hubOut = ''
  hubProc.stdout.on('data', (c) => (hubOut += c))
  hubProc.stderr.on('data', (c) => (hubOut += c))
  await waitFor(async () => {
    try {
      return (await fetch(`${HUB_URL}/healthz`)).ok
    } catch {
      return false
    }
  }, 20_000, 'hub /healthz')
  const boardKey = /#k=([A-Za-z0-9_-]+)/.exec(hubOut)?.[1]
  ok('hub is up with a board key', !!boardKey)

  const taskRes = await (
    await fetch(`${HUB_URL}/v1/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Extend util with double()', area: 'backend', suggestedPaths: ['src/util.js'] }),
    })
  ).json()
  ok('task created on the board', taskRes.ok === true, taskRes.taskId)

  console.log('session A (Maya) — real Claude Code, editing src/util.js…')
  const a = await runClaude(
    cloneA,
    'Add an exported function double(n) that returns n * 2 to src/util.js. Edit only src/util.js. Do not run any git commands. When the edit is done, stop.',
    'session-a',
  )
  const utilA = fs.readFileSync(path.join(cloneA, 'src', 'util.js'), 'utf8')
  ok('A edited src/util.js', /double/.test(utilA), `exit ${a.code}`)
  const sessionBranches = git(ws, 'ls-remote', '--heads', bare, 'refs/heads/switchboard/*')
  ok('A micro-commits pushed to a switchboard/* branch on origin', /switchboard\//.test(sessionBranches))

  let frame = await boardFrame(boardKey)
  const sessions = Object.values(frame?.snapshot?.sessions ?? {})
  ok('hub registered Maya session', sessions.some((s) => s.humanName === 'Maya'))
  const heldPaths = Object.values(frame?.snapshot?.leases ?? {})
    .filter((l) => l.status === 'held')
    .flatMap((l) => l.paths)
  ok('lease held on src/util.js', heldPaths.includes('src/util.js'), heldPaths.join(','))

  console.log('session B (Dev) — real Claude Code, colliding on the same file…')
  const b = await runClaude(
    cloneB,
    'In src/util.js, rename every function to have a t_ prefix. If any file edit is refused or denied by a hook, print the exact refusal text you received, do not retry, do not edit any other file, and stop.',
    'session-b',
  )
  const utilB = fs.readFileSync(path.join(cloneB, 'src', 'util.js'), 'utf8')
  ok('B could not change the leased file', !/t_id|t_double/.test(utilB), `exit ${b.code}`)
  ok('B surfaced the §16 lease facts', /leased by/i.test(b.out), (b.out.match(/[^\n]*leased by[^\n]*/i) ?? [''])[0].slice(0, 140))

  frame = await boardFrame(boardKey)
  const activity = (frame?.snapshot?.activity ?? []).map((e) => e.text).join('\n')
  ok('hub activity recorded the denial', /Denied:/.test(activity))

  console.log('MCP release → task-boundary sync through the gate…')
  const liveBefore = git(ws, 'ls-remote', bare, 'refs/heads/switchboard/live').split('\t')[0]
  const local = JSON.parse(fs.readFileSync(path.join(cloneA, '.switchboard', 'local.json'), 'utf8'))
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
  const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js')
  const client = new Client({ name: 'e2e', version: '1.0.0' })
  await client.connect(new StreamableHTTPClientTransport(new URL(`${HUB_URL}/v1/mcp?t=${local.machineToken}`)))
  const claim = await client.callTool({
    name: 'hub_claim_task',
    arguments: { taskId: taskRes.taskId },
  })
  ok('A claimed the task over MCP', claim.structuredContent?.claimed === true)
  const release = await client.callTool({
    name: 'hub_release_scope',
    arguments: { taskDone: true, summary: 'double() added to src/util.js' },
  })
  await client.close()
  ok('hub_release_scope answered', !release.isError, JSON.stringify(release.structuredContent ?? {}).slice(0, 160))
  const liveAfter = git(ws, 'ls-remote', bare, 'refs/heads/switchboard/live').split('\t')[0]
  ok('switchboard/live advanced on origin', !!liveAfter && liveAfter !== liveBefore, `${(liveBefore ?? '').slice(0, 8)} → ${(liveAfter ?? '').slice(0, 8)}`)

  frame = await boardFrame(boardKey)
  const tasks = Object.values(frame?.snapshot?.tasks ?? {})
  ok('task is done on the board', tasks.some((t) => t.status === 'done'))

  console.log(failures.length === 0 ? '\nLIVE E2E: ALL GREEN' : `\nLIVE E2E: ${failures.length} FAILURE(S): ${failures.join('; ')}`)
  console.log(`agent logs: ${os.tmpdir()}/switchboard-e2e-session-{a,b}.log · hub workspace kept at ${ws}`)
  return failures.length === 0 ? 0 : 1
}

main()
  .then((code) => {
    cleanup()
    process.exit(code)
  })
  .catch((err) => {
    console.error('E2E crashed:', err)
    cleanup()
    process.exit(1)
  })
