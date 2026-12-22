#!/usr/bin/env node
// What does Switchboard cost an agent per gated tool call?
//
//   node scripts/bench-hooks.mjs              # default 40 samples per hook
//   node scripts/bench-hooks.mjs --samples 80
//   node scripts/bench-hooks.mjs --keep       # leave the fixture and hub log in place
//
// Everything runs against a REAL hub with a REAL enrolled clone, because the numbers
// that matter are the ones an agent actually pays: process startup, the git work the
// micro-commit does, and the hub round trip — not a mocked subset of them.
//
// Read the output as a latency budget. A change that moves "per gated edit" upward is
// spending an agent's time, and spec §21 makes that a cost the coordination plane has
// to justify rather than a detail.

import { execFileSync, spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const CLI = path.join(REPO, 'cli', 'dist', 'switchboard.mjs')
const HUB = path.join(REPO, 'hub')
const TSX = path.join(HUB, 'node_modules/tsx/dist/cli.mjs')

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log(`usage: node scripts/bench-hooks.mjs [--samples <n>] [--port <n>] [--keep]

Times each hook against a real hub and an enrolled clone in a temp directory
(default: 40 samples, port 7742). --keep leaves the fixture and hub log in place.`)
  process.exit(0)
}

const argv = process.argv.slice(2)
const flag = (name, fallback) => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback
}
const SAMPLES = Number(flag('samples', 40))
const PORT = Number(flag('port', 7742))
const BASE = `http://127.0.0.1:${PORT}`
const KEEP = argv.includes('--keep')

const sh = (cwd, cmd, args) =>
  execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const ms = (n) => `${n.toFixed(1)}ms`
const stats = (xs) => {
  const s = [...xs].sort((a, b) => a - b)
  return { p50: s[Math.floor(s.length * 0.5)], p95: s[Math.floor(s.length * 0.95)] ?? s[s.length - 1] }
}

if (!fs.existsSync(TSX)) {
  console.error('Hub dependencies are missing (hub/node_modules). Run `npm run setup` at the repo root.')
  process.exit(1)
}
if (!fs.existsSync(CLI)) {
  console.error('The CLI build is missing (cli/dist/switchboard.mjs). Run `npm run setup` at the repo root.')
  process.exit(1)
}

const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-bench-'))
const bare = path.join(ws, 'origin.git')
fs.mkdirSync(bare)
sh(ws, 'git', ['init', '-q', '--bare', '--initial-branch=main', bare])
const clone = path.join(ws, 'work')
sh(ws, 'git', ['clone', '-q', bare, clone])
sh(clone, 'git', ['config', 'user.email', 'bench@switchboard.local'])
sh(clone, 'git', ['config', 'user.name', 'Bench'])
fs.mkdirSync(path.join(clone, 'src'), { recursive: true })
for (let i = 0; i < 30; i++) fs.writeFileSync(path.join(clone, 'src', `f${i}.ts`), `export const v${i} = ${i}\n`)
sh(clone, 'git', ['add', '-A'])
sh(clone, 'git', ['commit', '-qm', 'seed'])
sh(clone, 'git', ['push', '-q', 'origin', 'main'])
sh(clone, 'node', [CLI, 'init', '--hub', BASE, '--test', '', '--no-join'])

const dataDir = path.join(ws, 'hub-data')
const logPath = path.join(ws, 'hub.log')
const hubLog = fs.openSync(logPath, 'a')
const hub = spawn(
  process.execPath,
  [TSX, path.join(HUB, 'src/index.ts'), 'start', '--repo', bare, '--port', String(PORT), '--data-dir', dataDir],
  { stdio: ['ignore', hubLog, hubLog], detached: true },
)
hub.unref()

let up = false
for (let i = 0; i < 80; i++) {
  await sleep(250)
  try {
    if ((await fetch(`${BASE}/healthz`)).ok) {
      up = true
      break
    }
  } catch {
    /* the hub is still binding */
  }
}
if (!up) {
  console.error(`the hub did not come up; see ${logPath}`)
  process.exit(1)
}

// An unenrolled clone is refused on the hook surface (docs/AUTH.md), and a benchmark of
// the refusal path would measure the wrong thing entirely.
const joinKey = (() => {
  try {
    const out = sh(REPO, process.execPath, [
      TSX,
      path.join(HUB, 'src/index.ts'),
      'join-key',
      '--repo',
      bare,
      '--data-dir',
      dataDir,
    ])
    return /join key:\s*([A-Za-z0-9_-]{16,})/.exec(out)?.[1] ?? ''
  } catch {
    return ''
  }
})()
if (joinKey === '') {
  console.error('could not read the hub join key; the clone would be measured unenrolled')
  process.exit(1)
}
sh(clone, 'node', [CLI, 'join', '--hub', BASE, '--key', joinKey])

const SESSION = 'bench-session-0001'
const hookPath = path.join(clone, '.switchboard', 'hook.mjs')
const runHook = (mode, stdin) =>
  spawnSync('node', [hookPath, mode], {
    cwd: clone,
    input: stdin,
    encoding: 'utf8',
    env: { ...process.env, CLAUDE_PROJECT_DIR: clone },
    // Detached bookkeeping children (bg-sync, the transcript pump) inherit a piped
    // stdout and would keep it open past the hook's own exit, so the parent would time
    // the wrong thing. Claude Code does not wait on them either.
    stdio: ['pipe', 'ignore', 'ignore'],
  })

runHook('session-start', JSON.stringify({ session_id: SESSION, cwd: clone }))

const time = (fn) => {
  const t0 = performance.now()
  fn()
  return performance.now() - t0
}
const measure = (n, fn) => {
  for (let i = 0; i < 4; i++) fn(i)
  const out = []
  for (let i = 4; i < 4 + n; i++) out.push(time(() => fn(i)))
  return stats(out)
}

const editStdin = (i, withResponse) => {
  const file = path.join(clone, 'src', `f${i % 30}.ts`)
  return JSON.stringify({
    session_id: SESSION,
    cwd: clone,
    tool_name: 'Edit',
    tool_input: { file_path: file },
    ...(withResponse ? { tool_response: {} } : {}),
  })
}

const pre = measure(SAMPLES, (i) => runHook('pre-tool-use', editStdin(i, false)))
const post = measure(SAMPLES, (i) => {
  fs.appendFileSync(path.join(clone, 'src', `f${i % 30}.ts`), `// edit ${i}\n`)
  runHook('post-tool-use', editStdin(i, true))
})
const bashClean = measure(SAMPLES, () =>
  runHook(
    'post-tool-use',
    JSON.stringify({
      session_id: SESSION,
      cwd: clone,
      tool_name: 'Bash',
      tool_input: { command: 'ls' },
      tool_response: {},
    }),
  ),
)
const spawnFloor = measure(SAMPLES, () => spawnSync('node', ['-e', ''], { stdio: 'ignore' }))

const health = await fetch(`${BASE}/healthz`)
  .then((r) => r.json())
  .catch(() => ({}))

const line = '─'.repeat(74)
console.log(`\n${line}\n  SWITCHBOARD HOOK LATENCY — ${SAMPLES} samples per hook, real hub, enrolled clone\n${line}\n`)
const row = (name, s, note) =>
  console.log(`  ${name.padEnd(30)} p50 ${ms(s.p50).padStart(8)}   p95 ${ms(s.p95).padStart(8)}   ${note}`)
row('PreToolUse (the gate)', pre, 'blocks the edit')
row('PostToolUse (Edit)', post, 'micro-commit + report')
row('PostToolUse (Bash, clean tree)', bashClean, 'no files changed')
row('node spawn floor', spawnFloor, 'every command hook pays this')
console.log(`\n  per gated edit   ${ms(pre.p50 + post.p50)} p50, ${ms(pre.p95 + post.p95)} p95`)
console.log(`  of which node process startup is ${ms(spawnFloor.p50 * 2)} — the platform's floor, not ours`)
if (health.latency) {
  console.log(
    `\n  hub-side decision only: p50 ${health.latency.p50}ms p95 ${health.latency.p95}ms over ${health.latency.count} decisions`,
  )
  console.log('  (the coordination itself is microseconds; the cost is process startup and git)')
}
console.log(`\n${line}\n`)

try {
  process.kill(hub.pid, 'SIGTERM')
} catch {
  /* already gone */
}
if (KEEP) console.log(`fixture kept at ${ws} (hub log: ${logPath})`)
else fs.rmSync(ws, { recursive: true, force: true })
