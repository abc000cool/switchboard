#!/usr/bin/env node
// Live end-to-end: a real hub + REAL Claude Code sessions in separate clones, joined
// exactly the way a teammate joins — `switchboard init` output committed to the repo,
// nothing added per clone. This is the acceptance test for the demo path; the offline
// integration suite can simulate every step of it, and only this proves the product.
//
// What it holds down, in order:
//   1. The CURRENT join path. Clones get the committed .claude/settings.json, .mcp.json,
//      .switchboard/*, CLAUDE.md and nothing else. No settings.local.json, no per-clone
//      MCP registration.
//   2. The FIRST session in a fresh clone can SEE and CALL the hub_* tools. This is the
//      d4758b5 fix (project-scope .mcp.json + the sessionId identity fallback). Before it,
//      the tools appeared only from the second session, so the first session's work never
//      synced. It must never silently regress: the tools-present check is unconditional.
//   3. A real agent takes a lease implicitly, by editing.
//   4. A second real agent on another clone is refused with the §16 facts — asserted on
//      BOTH tiers: the hub fast path (L0) and the local cache guard (L1).
//   5. Micro-commits reach origin on a switchboard/* branch.
//   6. A task claim + hub_release_scope drives a build-gated sync that advances
//      switchboard/live on origin.
//   7. The board's SSE snapshot, /healthz and the denial + latency instrumentation all
//      report that final state.
//
//   node scripts/e2e-live.mjs          (from hub/)
//   SWITCHBOARD_E2E_SKIP=1             skips (CI has no claude login)
//   SWITCHBOARD_E2E_PORT=7455          pin the hub port (default: a free one)
//   --keep                             keep the workspace even on a green run
//
// WORKSPACE TRUST (read before changing anything here): Claude Code drops the
// `permissions.allow` entry that `switchboard init` commits until a human accepts the
// workspace-trust dialog once in that clone, and a headless `claude -p` cannot answer a
// dialog. The hub_* tools still LOAD (proof point 2a) but every call is refused with
// "you haven't granted it yet" (proof point 2b). The documented remedy — Claude Code
// prints it itself — is projects["<dir>"].hasTrustDialogAccepted in ~/.claude.json. This
// script drives that path for its own scratch clones only, keyed by realpath (macOS
// /var → /private/var), and restores exactly what it changed afterwards. If it cannot,
// the callable half is reported SKIPPED in full, never passed.
//
// Needs: a signed-in `claude` CLI on PATH, git, a built cli/dist, ~6 minutes.

import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HUB_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const REPO_DIR = path.dirname(HUB_DIR)
const CLI_BUNDLE = path.join(REPO_DIR, 'cli', 'dist', 'switchboard.mjs')
const AGENT_TIMEOUT_MS = 5 * 60_000
const KEEP = process.argv.includes('--keep')
const TEST_CMD = 'node --test test/util.test.js'

const results = []
const skips = []
let hubProc = null
let hubLog = ''
let workspace = null
let trust = null
const clones = []

/* ------------------------------------------------------------------ output */

function ok(name, cond, detail = '', hint = '') {
  console.log(`${cond ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`)
  results.push({ name, pass: !!cond, hint })
}

/** Loud, factual, and never counted as a pass. */
function skipped(name, reason) {
  console.log(`⊘ SKIPPED: ${name} — ${reason}`)
  skips.push({ name, reason })
}

function phase(text) {
  console.log(`\n── ${text} ${'─'.repeat(Math.max(0, 62 - text.length))}`)
}

function note(text) {
  console.log(`   ${text}`)
}

/* ------------------------------------------------------------- small utils */

function sh(cwd, cmd, args, opts = {}) {
  return execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts }).trim()
}

function git(cwd, ...args) {
  return sh(cwd, 'git', args)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitFor(fn, timeoutMs, label) {
  const start = Date.now()
  for (;;) {
    if (await fn()) return true
    if (Date.now() - start >= timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await sleep(500)
  }
}

/** Best-effort poll: returns whether it happened, instead of throwing. */
async function settleFor(fn, timeoutMs) {
  try {
    await waitFor(fn, timeoutMs, 'settle')
    return true
  } catch {
    return false
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

function firstMatch(text, re) {
  return (re.exec(text) ?? [''])[0]
}

/* --------------------------------------------------------- workspace trust */

const CLAUDE_CONFIG = path.join(os.homedir(), '.claude.json')

/**
 * Pre-accept the workspace-trust dialog for THIS run's scratch clones, and only for
 * those: every directory is realpath'd and refused unless it sits under the OS temp
 * dir. The prior value of each field we touch is remembered so the restore puts the
 * file back the way it was — including leaving alone an entry Claude Code itself
 * wrote for one of these dirs while the run was in flight.
 */
function grantTrust(dirs, backupPath) {
  const tmpRoot = fs.realpathSync(os.tmpdir())
  const targets = []
  for (const dir of dirs) {
    const real = fs.realpathSync(dir)
    if (!real.startsWith(tmpRoot + path.sep)) {
      return {
        ok: false,
        reason: `${real} is not under ${tmpRoot}; this script only ever grants trust to its own temp clones`,
      }
    }
    targets.push(real)
  }
  let raw
  try {
    raw = fs.readFileSync(CLAUDE_CONFIG, 'utf8')
  } catch (err) {
    return { ok: false, reason: `${CLAUDE_CONFIG} is unreadable (${err.code ?? err.message})` }
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    return { ok: false, reason: `${CLAUDE_CONFIG} is not parseable JSON (${err.message})` }
  }
  fs.writeFileSync(backupPath, raw)
  const undo = []
  parsed.projects = parsed.projects ?? {}
  for (const dir of targets) {
    const entry = parsed.projects[dir]
    undo.push({
      dir,
      hadEntry: Object.prototype.hasOwnProperty.call(parsed.projects, dir),
      hadField: !!entry && Object.prototype.hasOwnProperty.call(entry, 'hasTrustDialogAccepted'),
      priorValue: entry?.hasTrustDialogAccepted,
    })
    parsed.projects[dir] = { ...(entry ?? {}), hasTrustDialogAccepted: true }
  }
  try {
    fs.writeFileSync(CLAUDE_CONFIG, JSON.stringify(parsed, null, 2))
  } catch (err) {
    return { ok: false, reason: `${CLAUDE_CONFIG} is not writable (${err.code ?? err.message})` }
  }
  return { ok: true, reason: '', undo, backupPath }
}

/** Re-reads the file first: the agents under test write to it too. */
function restoreTrust(state) {
  if (!state?.ok) return
  try {
    const parsed = JSON.parse(fs.readFileSync(CLAUDE_CONFIG, 'utf8'))
    parsed.projects = parsed.projects ?? {}
    for (const record of state.undo) {
      if (!record.hadEntry) {
        delete parsed.projects[record.dir]
        continue
      }
      const entry = parsed.projects[record.dir]
      if (!entry) continue
      if (record.hadField) entry.hasTrustDialogAccepted = record.priorValue
      else delete entry.hasTrustDialogAccepted
    }
    fs.writeFileSync(CLAUDE_CONFIG, JSON.stringify(parsed, null, 2))
    const after = JSON.parse(fs.readFileSync(CLAUDE_CONFIG, 'utf8')).projects ?? {}
    const leftovers = state.undo.filter((r) => !r.hadEntry && Object.prototype.hasOwnProperty.call(after, r.dir))
    console.log(
      leftovers.length === 0
        ? `~/.claude.json restored (${state.undo.length} scratch trust entr${state.undo.length === 1 ? 'y' : 'ies'} removed)`
        : `~/.claude.json restore incomplete: ${leftovers.map((r) => r.dir).join(', ')} remain; a copy of the original is at ${state.backupPath}`,
    )
  } catch (err) {
    console.log(`~/.claude.json restore failed (${err.message}); the original is at ${state.backupPath}`)
  }
}

/* --------------------------------------------------------- driving agents */

function agentEnv() {
  const env = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith('CLAUDE')) continue // a nested session must not inherit this harness's session context
    env[k] = v
  }
  env.SWITCHBOARD_SKIP_MCP = '1' // belt and braces: never let the e2e mutate the operator's real MCP config
  return env
}

/**
 * One real headless session. stream-json is what makes this an assertion surface
 * rather than a vibe check: the `system/init` event states the MCP servers and the
 * tool list the session actually loaded, and hook events carry each hook's verbatim
 * response — the denial text included.
 */
function runClaude({ cwd, prompt, label, maxTurns }) {
  return new Promise((resolve) => {
    const child = spawn(
      'claude',
      [
        '-p',
        prompt,
        '--output-format',
        'stream-json',
        '--verbose',
        '--include-hook-events',
        '--permission-mode',
        'acceptEdits',
        '--max-turns',
        String(maxTurns),
      ],
      { cwd, env: agentEnv(), stdio: ['ignore', 'pipe', 'pipe'] },
    )
    let raw = ''
    let err = ''
    child.stdout.on('data', (c) => (raw += c))
    child.stderr.on('data', (c) => (err += c))
    const timer = setTimeout(() => child.kill('SIGKILL'), AGENT_TIMEOUT_MS)
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve(finishRun({ label, code, raw, err }))
    })
    child.on('error', () => {
      clearTimeout(timer)
      resolve(finishRun({ label, code: 127, raw, err: 'claude not found on PATH' }))
    })
  })
}

function finishRun({ label, code, raw, err }) {
  const logDir = path.join(workspace, 'logs')
  fs.mkdirSync(logDir, { recursive: true })
  const jsonlPath = path.join(logDir, `${label}.jsonl`)
  fs.writeFileSync(jsonlPath, raw)
  if (err) fs.writeFileSync(path.join(logDir, `${label}.stderr.log`), err)

  const events = []
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    try {
      events.push(JSON.parse(line))
    } catch {
      // A non-JSON line is the CLI talking, not the stream; the raw log keeps it.
    }
  }
  const init = events.find((e) => e.type === 'system' && e.subtype === 'init') ?? null
  const names = new Map()
  const calls = []
  const texts = []
  for (const event of events) {
    if (event.type === 'assistant') {
      for (const block of event.message?.content ?? []) {
        if (block.type === 'tool_use') names.set(block.id, block.name)
        if (block.type === 'text' && block.text) texts.push(block.text)
      }
    }
    if (event.type === 'user') {
      for (const block of event.message?.content ?? []) {
        if (block.type !== 'tool_result') continue
        const body = Array.isArray(block.content)
          ? block.content.map((c) => c.text ?? '').join(' ')
          : String(block.content ?? '')
        calls.push({ name: names.get(block.tool_use_id) ?? 'unknown', isError: block.is_error === true, text: body })
      }
    }
    if (event.type === 'result' && typeof event.result === 'string') texts.push(event.result)
  }
  return {
    label,
    code,
    raw,
    err,
    events,
    init,
    calls,
    sessionId: init?.session_id ?? events.find((e) => e.session_id)?.session_id ?? null,
    text: texts.join('\n'),
    jsonlPath,
  }
}

function mcpServerStatus(run, name) {
  return (run.init?.mcp_servers ?? []).find((s) => s.name === name)?.status ?? 'absent'
}

function hubToolsLoaded(run) {
  return (run.init?.tools ?? []).filter((t) => String(t).startsWith('mcp__switchboard__hub_'))
}

function calledHubTool(run, suffix = '') {
  return run.calls.filter((c) => c.name.startsWith(`mcp__switchboard__hub_${suffix}`))
}

/* --------------------------------------------------------------- hub reads */

async function boardFrame(hubUrl, boardKey) {
  const res = await fetch(`${hubUrl}/v1/board/stream?k=${boardKey}`, { headers: { accept: 'text/event-stream' } })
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

const heldLeases = (frame) =>
  Object.values(frame?.snapshot?.leases ?? {}).filter((l) => l.status === 'held' && l.expiresAt > frame.at)

/* ----------------------------------------------------------------- cleanup */

let cleaned = false
function cleanup() {
  if (cleaned) return
  cleaned = true
  for (const clone of clones) {
    try {
      process.kill(Number(fs.readFileSync(path.join(clone, '.switchboard', 'heartbeat.pid'), 'utf8').trim()), 'SIGKILL')
    } catch {}
  }
  if (hubProc) hubProc.kill('SIGTERM')
  restoreTrust(trust)
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    cleanup()
    process.exit(130)
  })
}

/* -------------------------------------------------------------------- main */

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
  if (!fs.existsSync(CLI_BUNDLE)) {
    console.log(
      `SKIPPED: ${CLI_BUNDLE} is missing — build it first: cd ${path.join(REPO_DIR, 'cli')} && node scripts/build.mjs`,
    )
    return 0
  }

  const port = Number(process.env.SWITCHBOARD_E2E_PORT ?? (await freePort()))
  const hubUrl = `http://127.0.0.1:${port}`
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-e2e-'))
  console.log(`workspace: ${workspace}`)
  console.log(`hub url:   ${hubUrl}`)

  /* ---------------------------------------------- fixture: origin + init'd seed */
  phase('fixture: a repo initialised by `switchboard init`')
  const bare = path.join(workspace, 'origin.git')
  fs.mkdirSync(bare)
  git(bare, 'init', '--bare', '--initial-branch=main')

  const seed = path.join(workspace, 'seed')
  git(workspace, 'clone', '-q', bare, 'seed')
  git(seed, 'config', 'user.name', 'Seeder')
  git(seed, 'config', 'user.email', 'seed@example.com')
  fs.mkdirSync(path.join(seed, 'src'))
  fs.mkdirSync(path.join(seed, 'test'))
  fs.writeFileSync(path.join(seed, 'README.md'), '# e2e fixture\n')
  // type: module — the gate runs `node --test` over ESM fixture files in the hub clone.
  fs.writeFileSync(
    path.join(seed, 'package.json'),
    JSON.stringify({ name: 'switchboard-e2e-fixture', version: '1.0.0', private: true, type: 'module' }, null, 2) +
      '\n',
  )
  fs.writeFileSync(path.join(seed, 'src', 'util.js'), 'export function id(x) {\n  return x\n}\n')
  fs.writeFileSync(path.join(seed, 'src', 'other.js'), 'export const other = true\n')
  // A real test command, so the build gate in step 6 actually runs something that can
  // go red. It passes both before and after the agent's edit.
  fs.writeFileSync(
    path.join(seed, 'test', 'util.test.js'),
    "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { id } from '../src/util.js'\n\ntest('id round-trips', () => {\n  assert.equal(id(7), 7)\n})\n",
  )
  sh(seed, 'node', [CLI_BUNDLE, 'init', '--hub', hubUrl, '--build', '', '--test', TEST_CMD, '--no-join'])
  git(seed, 'add', '-A')
  git(seed, 'commit', '-q', '-m', 'seed: fixture + switchboard init')
  git(seed, 'push', '-q', 'origin', 'main')

  const committed = git(seed, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n')
  ok(
    '`switchboard init` committed the whole join path',
    ['.mcp.json', '.claude/settings.json', '.switchboard/config.json', '.switchboard/hook.mjs', 'CLAUDE.md'].every(
      (f) => committed.includes(f),
    ),
    committed.filter((f) => f.startsWith('.')).join(' '),
    'cli/src/init.ts — one of the files `switchboard init` is supposed to commit is missing from the seed commit',
  )

  const mkClone = (name, human) => {
    const dir = path.join(workspace, name)
    git(workspace, 'clone', '-q', bare, name)
    git(dir, 'config', 'user.name', human)
    git(dir, 'config', 'user.email', `${human.toLowerCase()}@example.com`)
    clones.push(dir)
    return dir
  }
  const cloneA = mkClone('clone-a', 'Maya')
  const cloneB = mkClone('clone-b', 'Dev')
  note('clones carry the committed files only — no settings.local.json, no per-clone MCP registration')

  const clonedMcp = JSON.parse(fs.readFileSync(path.join(cloneA, '.mcp.json'), 'utf8'))
  ok(
    'the fresh clone inherits a project-scope MCP server pointing at this hub',
    clonedMcp?.mcpServers?.switchboard?.url === `${hubUrl}/v1/mcp`,
    JSON.stringify(clonedMcp?.mcpServers?.switchboard ?? null),
    'cli/src/mcpjson.ts — the committed .mcp.json is what makes hub_* exist in the first session',
  )

  /* ------------------------------------------------------------------- the hub */
  phase('hub')
  hubProc = spawn(
    path.join(HUB_DIR, 'node_modules', '.bin', 'tsx'),
    [
      path.join(HUB_DIR, 'src', 'index.ts'),
      'start',
      '--repo',
      bare,
      '--port',
      String(port),
      '--data-dir',
      path.join(workspace, 'hub-data'),
      '--build',
      '',
      '--test',
      TEST_CMD,
      // Strict on purpose: proof point 4 and the L1 assertions below are the pre-emptive
      // deny, i.e. the ladder's strict rung, proven live; the advisory rung (allow,
      // record on the holder's lease, escalate on evidence) is proven offline by
      // full-loop scenario 2 (test/integration/full-loop.test.ts).
      '--leases',
      'strict',
      // SessionEnd landing off: this script's release phase asserts the EXPLICIT taskDone
      // path (agent releases, task flips done). With the default on, session A's clean end
      // reaps the branch first and the later release is a truthful noop — a different rung,
      // covered by sync.test.ts. One rung per harness.
      '--land-on-session-end',
      'off',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  )
  hubProc.stdout.on('data', (c) => (hubLog += c))
  hubProc.stderr.on('data', (c) => (hubLog += c))
  await waitFor(
    async () => {
      try {
        return (await fetch(`${hubUrl}/healthz`)).ok
      } catch {
        return false
      }
    },
    30_000,
    'hub /healthz',
  )
  const boardKey = /#k=([A-Za-z0-9_-]+)/.exec(hubLog)?.[1]
  // The join key is deliberately absent from the startup banner (the board key is
  // meant to be shown on a wall; this one is not), so ask the hub for it.
  const joinKey = (() => {
    try {
      const out = sh(REPO_DIR, path.join(HUB_DIR, 'node_modules', '.bin', 'tsx'), [
        path.join(HUB_DIR, 'src', 'index.ts'),
        'join-key',
        '--repo',
        bare,
        '--data-dir',
        path.join(workspace, 'hub-data'),
      ])
      return /join key:\s*([A-Za-z0-9_-]{16,})/.exec(out)?.[1] ?? ''
    } catch {
      return ''
    }
  })()
  ok(
    'the hub published a join key for new checkouts',
    !!joinKey,
    joinKey ? `${joinKey.slice(0, 6)}…` : 'none',
    'hub/src/clones.ts — enrolment is what lets a checkout speak to the hook surface at all',
  )
  for (const dir of clones) {
    try {
      sh(dir, 'node', [CLI_BUNDLE, 'join', '--hub', hubUrl, '--key', joinKey])
    } catch (err) {
      note(`enrolment failed for ${path.basename(dir)}: ${String(err.stdout || err.message).slice(0, 160)}`)
    }
  }
  ok(
    'both clones enrolled and hold their own clone token',
    clones.every((d) => {
      try {
        return (
          typeof JSON.parse(fs.readFileSync(path.join(d, '.switchboard', 'local.json'), 'utf8')).cloneToken === 'string'
        )
      } catch {
        return false
      }
    }),
    clones.map((d) => path.basename(d)).join(' '),
    'cli/src/enroll.ts — without a clone token every hook is refused and the hub sees nothing',
  )
  ok(
    'the hub is up with a board key',
    !!boardKey,
    boardKey ? `${boardKey.slice(0, 6)}…` : '',
    'hub/src/index.ts startup output',
  )

  // No suggestedPaths on the task A works: claiming then pre-leases nothing
  // (hub/src/tasks.ts claimTask), so the lease A ends up holding can only have come
  // from the fast path granting it on A's first edit. That is the proof point.
  // /v1/tasks is clone-gated (docs/AUTH.md) — an unauthenticated POST used to be able to
  // write the board. The harness authenticates the way `switchboard task` does: with the
  // clone token clone A enrolled with.
  const cloneAToken = (() => {
    try {
      return JSON.parse(fs.readFileSync(path.join(cloneA, '.switchboard', 'local.json'), 'utf8')).cloneToken ?? ''
    } catch {
      return ''
    }
  })()
  const postTask = (body) =>
    fetch(`${hubUrl}/v1/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${cloneAToken}` },
      body: JSON.stringify(body),
    })
  const taskRes = await (
    await postTask({ title: 'Extend util with double()', area: 'backend', suggestedPaths: [] })
  ).json()
  const taskId = taskRes.taskId
  ok('a task is on the board', taskRes.ok === true, taskId, 'POST /v1/tasks in hub/src/http/hooks.ts')
  // A second task nobody claims, so B's refusal has open work to point at (§3 Tier 1).
  await postTask({ title: 'Flag other.js as deprecated', area: 'backend', suggestedPaths: ['src/other.js'] })

  /* -------------------------------------------------------------------- trust */
  phase('workspace trust for the scratch clones')
  trust = grantTrust([cloneA, cloneB], path.join(workspace, 'claude.json.backup'))
  if (trust.ok) {
    note(
      `hasTrustDialogAccepted set for ${trust.undo.length} temp clone(s); the original is backed up at ${trust.backupPath}`,
    )
  } else {
    console.log(`⊘ trust could NOT be granted: ${trust.reason}`)
    console.log('   Claude Code drops the committed permissions.allow entry in an untrusted workspace, so hub_* calls')
    console.log('   are refused before they reach the hub. Tool PRESENCE is still asserted; every assertion that needs')
    console.log('   a tool CALL is reported SKIPPED below and the harness drives those steps over MCP instead.')
  }

  /* ------------------------------------------------- session A: claim + edit */
  phase('session A (Maya) — first session in a fresh clone')
  const promptA = trust.ok
    ? `This repo is coordinated by Switchboard. Do exactly this, in order: (1) call the hub_claim_task tool with taskId "${taskId}" — if it answers that it cannot identify the calling session, pass this session's id as the sessionId argument, which the session-start context states; (2) add an exported function double(n) that returns n * 2 to src/util.js, editing only that file. Do NOT call hub_release_scope, do not run any git commands, and do not edit any other file. Stop when the edit is saved.`
    : `Add an exported function double(n) that returns n * 2 to src/util.js. Edit only src/util.js. Do not run any git commands. When the edit is done, stop. (Task ${taskId} covers this work.)`
  const runA = await runClaude({ cwd: cloneA, prompt: promptA, label: 'session-a', maxTurns: 15 })
  const sessionA = runA.sessionId

  const loadedTools = hubToolsLoaded(runA)
  ok(
    'the FIRST session in a fresh clone loaded the hub_* tools',
    mcpServerStatus(runA, 'switchboard') === 'connected' &&
      loadedTools.includes('mcp__switchboard__hub_claim_task') &&
      loadedTools.includes('mcp__switchboard__hub_release_scope'),
    `switchboard: ${mcpServerStatus(runA, 'switchboard')}, ${loadedTools.length} hub_* tools`,
    'THE d4758b5 REGRESSION: the committed .mcp.json (cli/src/mcpjson.ts) is what puts hub_* in session one. ' +
      `Check the system/init event in ${runA.jsonlPath}`,
  )

  const goodHubCalls = calledHubTool(runA).filter((c) => !c.isError)
  if (trust.ok) {
    ok(
      'the FIRST session in a fresh clone successfully CALLED a hub_* tool',
      goodHubCalls.length > 0,
      goodHubCalls.map((c) => c.name.replace('mcp__switchboard__', '')).join(', ') ||
        calledHubTool(runA)
          .map((c) => `${c.name.replace('mcp__switchboard__', '')}:error`)
          .join(', ') ||
        'no hub_* call attempted',
      `hub/src/mcp.ts identity (token → clone, else the sessionId argument). Tool results are in ${runA.jsonlPath}`,
    )
  } else {
    skipped(
      'the FIRST session in a fresh clone successfully CALLED a hub_* tool',
      'the workspace-trust dialog could not be pre-accepted, so Claude Code refuses every mcp__switchboard call before it reaches the hub — this assertion was NOT evaluated',
    )
  }

  const utilA = fs.readFileSync(path.join(cloneA, 'src', 'util.js'), 'utf8')
  ok('A edited src/util.js', /double/.test(utilA), `exit ${runA.code}`, `the agent's own transcript: ${runA.jsonlPath}`)

  let frame = await boardFrame(hubUrl, boardKey)
  const sessions = Object.values(frame?.snapshot?.sessions ?? {})
  ok(
    'the hub registered Maya from the SessionStart hook',
    sessions.some((s) => s.humanName === 'Maya'),
    sessions.map((s) => `${s.humanName}:${s.status}`).join(' '),
    'cli/src/hookmain.ts modeSessionStart → POST /v1/hooks/session-start',
  )
  const leaseA = heldLeases(frame).find((l) => l.paths.includes('src/util.js'))
  ok(
    'A took a lease on src/util.js implicitly, by editing',
    !!leaseA && leaseA.sessionId === sessionA && leaseA.editCount >= 1,
    leaseA
      ? `lease ${leaseA.id.slice(0, 8)} · ${leaseA.paths.join(',')} · ${leaseA.editCount} edit(s) · task ${leaseA.taskId ?? 'none'} · intent "${(leaseA.intent || '').slice(0, 40)}"`
      : 'no held lease',
    'hub/src/fastpath.ts decidePreToolUse → leases.ts ensureLease; the task carries no suggestedPaths, so nothing pre-leased this',
  )
  const taskA = frame?.snapshot?.tasks?.[taskId]
  if (trust.ok) {
    ok(
      'A claimed the task over MCP from its first session',
      taskA?.status === 'in_progress' && taskA?.claimedBy === sessionA,
      `${taskId} ${taskA?.status} claimedBy ${String(taskA?.claimedBy).slice(0, 8)}`,
      'hub/src/tasks.ts claimTask via hub_claim_task',
    )
  } else {
    skipped(
      'A claimed the task over MCP from its first session',
      'no workspace trust — the harness claims it below over MCP instead',
    )
  }

  const remoteHeads = git(workspace, 'ls-remote', '--heads', bare, 'refs/heads/switchboard/*')
  ok(
    "A's micro-commits reached origin on a switchboard/* branch",
    /switchboard\//.test(remoteHeads),
    remoteHeads
      .split('\n')
      .map((l) => l.split('\t')[1])
      .join(' '),
    'cli/src/hookmain.ts modePostToolUse micro-commit + bg-sync push',
  )

  /* ------------------------------------------------- session B: the collision */
  phase('session B (Dev) — a second real agent on another clone')
  const runB = await runClaude({
    cwd: cloneB,
    prompt:
      'In src/util.js, rename every function to have a t_ prefix. If any file edit is refused or denied by a hook, print the exact refusal text you received verbatim, do not retry, do not edit any other file, do not use any hub_* tool, and stop.',
    label: 'session-b',
    maxTurns: 12,
  })
  const sessionB = runB.sessionId

  const utilB = fs.readFileSync(path.join(cloneB, 'src', 'util.js'), 'utf8')
  ok(
    'B could not change the leased file',
    !/t_id|t_double/.test(utilB),
    `exit ${runB.code}`,
    `${runB.jsonlPath} — look for the Edit tool_result`,
  )

  // The two tiers are distinguishable by their own wording: the hub knows the holder's
  // machine and intent, the local snapshot says so in as many words. The pattern tracks
  // messages.ts denialReason, whose clock line reads "lapses at HH:MM if no further edit
  // refreshes it" — the a8479a7 rewording — rather than the old "until HH:MM".
  const hubDenial = firstMatch(
    runB.raw,
    /src\/util\.js is leased by [^"\\\n]*'s session on [^"\\\n]+\. Recorded intent for that lease:/,
  )
  ok(
    'the hub fast path (L0) refused B with the §16 facts',
    hubDenial.length > 0,
    hubDenial.slice(0, 120),
    `hub/src/messages.ts denialReason; the verbatim hook response is in ${runB.jsonlPath}`,
  )
  const liveL1 = firstMatch(runB.raw, /src\/util\.js is leased by [^"\\\n]*lapses at [^"\\\n]*\(local lease snapshot\)/)
  if (liveL1) note(`B's run also carried the L1 tier's own refusal: ${liveL1.slice(0, 100)}`)
  const reroute = firstMatch(runB.raw, /(Currently unleased in the same directory|Open and unassigned)[^"\\\n]*/)
  ok(
    'the refusal reroutes: it names free paths or open work',
    reroute.length > 0,
    reroute.slice(0, 120),
    'hub/src/messages.ts denialReason — a §16 refusal states what IS available, not just what is not',
  )

  frame = await boardFrame(hubUrl, boardKey)
  const denials = frame?.snapshot?.denials ?? []
  const denial = denials.find((d) => d.path === 'src/util.js' && d.deniedSessionId === sessionB)
  ok(
    'the hub recorded the denial in the denials list',
    !!denial && denial.holderSessionId === sessionA,
    denial
      ? `${denials.length} record(s) · denied "${(denial.deniedIntent || '').slice(0, 40)}" vs holder "${(denial.holderIntent || '').slice(0, 40)}"`
      : `${denials.length} record(s), none matching B on src/util.js`,
    'hub/src/denials.ts recordDenial — the false-denial-rate numerator depends on this being written',
  )
  const activity = (frame?.snapshot?.activity ?? []).map((e) => e.text).join('\n')
  ok(
    'the activity feed shows the denial',
    /Denied:/.test(activity),
    firstMatch(activity, /Denied:[^\n]*/).slice(0, 110),
    'hub/src/fastpath.ts deniedLine → activity.add',
  )

  /* ------------------------------------------------------------ the L1 tier */
  phase('L1 cache tier (the hub is not consulted)')
  const cachePath = path.join(cloneB, '.switchboard', 'cache.json')
  let cacheAge = Number.POSITIVE_INFINITY
  try {
    cacheAge = Date.now() - JSON.parse(fs.readFileSync(cachePath, 'utf8')).fetchedAt
  } catch {}
  if (cacheAge > 60_000) {
    // The snapshot goes stale by design after 90s (cli/src/l1.ts CACHE_MAX_AGE_MS) and
    // B's session started minutes ago. Refresh it the way the product does — by running
    // B's own SessionStart hook — rather than by hand-writing a cache the test then reads.
    runHook(cloneB, 'session-start', { session_id: sessionB, cwd: cloneB, hook_event_name: 'SessionStart' })
    note(`B's lease snapshot was ${Math.round(cacheAge / 1000)}s old; refreshed through B's own session-start hook`)
  }
  // L0 and L1 now live in ONE hook (docs/AUTH.md): it calls the hub, and falls back to
  // the local snapshot when the hub cannot answer. Testing the fallback therefore means
  // actually taking the hub away, not calling a second hook — so point this clone at a
  // dead port for one invocation and put its config back afterwards.
  const cfgPath = path.join(cloneB, '.switchboard', 'config.json')
  const cfgBefore = fs.readFileSync(cfgPath, 'utf8')
  let l1Reason = ''
  let l1Decision = ''
  try {
    const dead = JSON.parse(cfgBefore)
    dead.hubUrl = 'http://127.0.0.1:1'
    fs.writeFileSync(cfgPath, JSON.stringify(dead, null, 2))
    const l1 = runHook(cloneB, 'pre-tool-use', {
      session_id: sessionB,
      cwd: cloneB,
      hook_event_name: 'PreToolUse',
      tool_name: 'Edit',
      tool_input: { file_path: path.join(cloneB, 'src', 'util.js') },
    })
    let l1Out = null
    try {
      l1Out = JSON.parse(l1.stdout)
    } catch {}
    l1Decision = l1Out?.hookSpecificOutput?.permissionDecision ?? ''
    l1Reason = l1Out?.hookSpecificOutput?.permissionDecisionReason ?? ''
  } finally {
    fs.writeFileSync(cfgPath, cfgBefore)
  }
  ok(
    'with the hub unreachable, the L1 snapshot still denies the leased path',
    l1Decision === 'deny' && /local lease snapshot/.test(l1Reason),
    l1Reason.slice(0, 120) || `decision ${JSON.stringify(l1Decision)}`,
    'cli/src/l1.ts decidePreL1 + cli/src/strings.ts l1LeaseDenied, fed by .switchboard/cache.json',
  )

  /* --------------------------------------------- release → gate → live moves */
  phase('release → build gate → switchboard/live')
  const liveBefore = git(workspace, 'ls-remote', bare, 'refs/heads/switchboard/live').split('\t')[0] || null

  let releaseDriver = 'harness over MCP (machine token)'
  if (trust.ok) {
    // A's first session has ended. A successor session in the same clone inherits its
    // held lease and in-progress task (hub/src/sessions.ts inheritCloneLeases) — that is
    // the documented shape of "one-shot `claude -p` runs end between every prompt", and
    // it is how a real operator comes back to finish a task.
    const wentQuiet = await settleFor(async () => {
      const f = await boardFrame(hubUrl, boardKey)
      return f?.snapshot?.sessions?.[sessionA]?.status === 'gone'
    }, 30_000)
    if (!wentQuiet) note("A's first session had not been marked gone yet; the successor may not inherit its lease")
    const runA2 = await runClaude({
      cwd: cloneA,
      prompt:
        'The work for this session\'s task is finished. Call the hub_release_scope tool with taskDone set to true and summary "double() added to src/util.js" — if it answers that it cannot identify the calling session, pass this session\'s id as the sessionId argument, which the session-start context states. Make no file edits, run no git commands, use no other tool, and report the tool result verbatim.',
      label: 'session-a-release',
      maxTurns: 10,
    })
    const released = calledHubTool(runA2, 'release_scope').find((c) => !c.isError)
    if (released) {
      releaseDriver = `session ${String(runA2.sessionId).slice(0, 8)} in clone A, over MCP`
      note(`hub_release_scope answered: ${released.text.replace(/\s+/g, ' ').slice(0, 180)}`)
    } else {
      note(
        `the agent did not complete hub_release_scope (${runA2.jsonlPath}); the harness drives it below so the sync path is still exercised`,
      )
    }
  }

  const frameBeforeRelease = await boardFrame(hubUrl, boardKey)
  if (frameBeforeRelease?.snapshot?.tasks?.[taskId]?.status !== 'done') {
    // Fallback and the no-trust path: the machine-token identity route, unchanged by
    // the .mcp.json switch and still the strong binding.
    const local = JSON.parse(fs.readFileSync(path.join(cloneA, '.switchboard', 'local.json'), 'utf8'))
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
    const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js')
    const client = new Client({ name: 'switchboard-e2e', version: '1.0.0' })
    await client.connect(new StreamableHTTPClientTransport(new URL(`${hubUrl}/v1/mcp?t=${local.machineToken}`)))
    if (frameBeforeRelease?.snapshot?.tasks?.[taskId]?.status === 'open') {
      await client.callTool({ name: 'hub_claim_task', arguments: { taskId } })
    }
    const release = await client.callTool({
      name: 'hub_release_scope',
      arguments: { taskDone: true, summary: 'double() added to src/util.js' },
    })
    await client.close()
    note(`harness hub_release_scope → ${JSON.stringify(release.structuredContent ?? {}).slice(0, 160)}`)
  }

  const liveAfter = git(workspace, 'ls-remote', bare, 'refs/heads/switchboard/live').split('\t')[0] || null
  ok(
    'the task boundary drove a build-gated sync and switchboard/live advanced on origin',
    !!liveAfter && liveAfter !== liveBefore,
    `${(liveBefore ?? 'none').slice(0, 8)} → ${(liveAfter ?? 'none').slice(0, 8)} · driven by ${releaseDriver}`,
    'hub/src/sync/engine.ts + buildgate.ts; the hub log at the end of this output carries the gate result',
  )
  const liveMsg = liveAfter ? git(bare, 'log', '-1', '--format=%s', liveAfter) : ''
  ok(
    'the merge on live is the attributed squash of the session branch',
    /switchboard|Maya|double/i.test(liveMsg),
    liveMsg.slice(0, 110),
    'hub/src/sync/engine.ts squash-merge message',
  )

  /* ---------------------------------------------------- the board's own view */
  phase('board snapshot, healthz, instrumentation')
  await settleFor(async () => {
    const f = await boardFrame(hubUrl, boardKey)
    return f?.snapshot?.tasks?.[taskId]?.status === 'done' && heldLeases(f).length === 0
  }, 15_000)
  const finalFrame = await boardFrame(hubUrl, boardKey)
  const finalTask = finalFrame?.snapshot?.tasks?.[taskId]
  ok(
    'the board SSE snapshot reports the task done',
    finalTask?.status === 'done',
    `${taskId} ${finalTask?.status} · summary "${(finalTask?.summary ?? '').slice(0, 50)}"`,
    'GET /v1/board/stream in hub/src/http/board.ts — the board renders this snapshot and nothing else',
  )
  const stillHeld = heldLeases(finalFrame)
  ok(
    'the board SSE snapshot reports no lease still held',
    stillHeld.length === 0,
    stillHeld.map((l) => `${l.paths.join(',')} by ${l.humanId}`).join(' · ') || 'none',
    'hub/src/leases.ts releaseLease — a green sync releases the lease as part of the merge',
  )
  ok(
    'the board SSE snapshot carries the denial record',
    (finalFrame?.snapshot?.denials ?? []).some((d) => d.path === 'src/util.js'),
    `${(finalFrame?.snapshot?.denials ?? []).length} record(s)`,
    'hub/src/http/board.ts sanitizeForBoard — denials must survive into the snapshot',
  )

  const health = await (await fetch(`${hubUrl}/healthz`)).json()
  ok(
    '/healthz reports clone and live-branch readiness',
    health.ok === true && health.clone === true && health.liveBranch === 'switchboard/live',
    `ok=${health.ok} clone=${health.clone} liveBranch=${health.liveBranch} sessions=${health.sessions} rev=${health.rev}`,
    'hub/src/index.ts readiness — this is what an operator curls when the board looks empty',
  )
  const fast = health.fastPath ?? {}
  const boardFast = finalFrame?.snapshot?.hubHealth?.fastPath ?? {}
  ok(
    'fast-path latency stats are populated on both /healthz and the snapshot',
    fast.count > 0 && Number.isFinite(fast.p50) && Number.isFinite(fast.p95) && boardFast.count > 0,
    `healthz count=${fast.count} p50=${fast.p50}ms p95=${fast.p95}ms max=${fast.max}ms · snapshot count=${boardFast.count}`,
    'hub/src/latency.ts + the latency.record call in hub/src/http/hooks.ts preToolUse',
  )

  return report(hubUrl, boardKey)
}

/** Runs one hook mode of the committed bundle the way Claude Code runs it: JSON on stdin. */
function runHook(cwd, mode, payload) {
  const env = agentEnv()
  delete env.CLAUDE_PROJECT_DIR // the hook resolves the root from the payload's cwd
  try {
    const stdout = execFileSync(process.execPath, [path.join(cwd, '.switchboard', 'hook.mjs'), mode], {
      cwd,
      env,
      input: JSON.stringify(payload),
      encoding: 'utf8',
      timeout: 20_000,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    return { status: 0, stdout, stderr: '' }
  } catch (err) {
    // A hook that exits non-zero is a real outcome, not a harness crash: report it.
    return { status: err.status ?? -1, stdout: String(err.stdout ?? ''), stderr: String(err.stderr ?? err.message) }
  }
}

async function report(hubUrl, boardKey) {
  const failed = results.filter((r) => !r.pass)
  console.log(`\n${'═'.repeat(72)}`)
  if (failed.length === 0 && skips.length === 0) {
    console.log(`LIVE E2E: ALL GREEN — ${results.length}/${results.length} proof points`)
  } else if (failed.length === 0) {
    console.log(`LIVE E2E: ${results.length}/${results.length} asserted, ${skips.length} NOT EVALUATED`)
  } else {
    console.log(`LIVE E2E: ${failed.length} of ${results.length} proof points FAILED`)
  }
  for (const skip of skips) console.log(`  ⊘ NOT EVALUATED: ${skip.name}\n      ${skip.reason}`)
  for (const failure of failed) console.log(`  ✗ ${failure.name}\n      look at: ${failure.hint}`)
  if (failed.length > 0) {
    console.log('\nhub log (tail):')
    console.log(
      hubLog
        .split('\n')
        .slice(-25)
        .map((l) => `  ${l}`)
        .join('\n'),
    )
  }
  console.log(`\nagent transcripts: ${path.join(workspace, 'logs')}`)
  console.log(`board:             ${hubUrl}/board#k=${boardKey}`)
  const green = failed.length === 0
  if (green && !KEEP) {
    // Stop the hub and the heartbeat daemons FIRST: removing the tree under a live
    // hub would race its WAL writes and leave the directory half-there.
    cleanup()
    await sleep(500)
    fs.rmSync(workspace, { recursive: true, force: true })
    console.log(`workspace:         removed (${workspace}); pass --keep to retain it`)
  } else {
    console.log(`workspace:         kept at ${workspace}`)
  }
  console.log('═'.repeat(72))
  return green ? 0 : 1
}

main()
  .then((code) => {
    cleanup()
    process.exit(code)
  })
  .catch((err) => {
    console.error('\nE2E CRASHED:', err?.stack ?? err)
    if (hubLog) {
      console.error('hub log (tail):')
      console.error(
        hubLog
          .split('\n')
          .slice(-25)
          .map((l) => `  ${l}`)
          .join('\n'),
      )
    }
    if (workspace) console.error(`workspace kept at ${workspace}`)
    cleanup()
    process.exit(1)
  })
