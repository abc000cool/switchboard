#!/usr/bin/env node
// One command that stands up a complete Switchboard demo: a fixture repo on a local
// bare origin, the hub, and N initialised clones with tasks on the board. Prints the
// exact commands to run in each terminal.
//
//   node scripts/demo.mjs                 # 2 clones in a temp dir
//   node scripts/demo.mjs --clones 3 --dir ~/switchboard-demo
//   node scripts/demo.mjs --stop          # stop the hub started by a previous run
//
// Nothing here touches your real repos: everything lives under --dir.

import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const CLI = path.join(REPO, 'cli', 'dist', 'switchboard.mjs')
const HUB = path.join(REPO, 'hub')

const argv = process.argv.slice(2)
const flag = (name, fallback) => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback
}
const dir = path.resolve(flag('dir', path.join(os.tmpdir(), 'switchboard-demo')))
const clones = Number(flag('clones', 2))
const port = Number(flag('port', 7420))
const statePath = path.join(dir, '.demo-state.json')

const sh = (cwd, cmd, args) =>
  execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

if (argv.includes('--stop')) {
  try {
    const st = JSON.parse(fs.readFileSync(statePath, 'utf8'))
    process.kill(st.hubPid, 'SIGTERM')
    console.log(`stopped hub pid ${st.hubPid}`)
  } catch {
    console.log('no running demo hub recorded')
  }
  process.exit(0)
}

if (!fs.existsSync(CLI)) {
  console.error(`The CLI bundle is missing at ${CLI}\nBuild it first:  cd ${path.join(REPO, 'cli')} && npm install && npm run build`)
  process.exit(1)
}

// ---------------------------------------------------------------- fixture repo
fs.rmSync(dir, { recursive: true, force: true })
fs.mkdirSync(dir, { recursive: true })
const bare = path.join(dir, 'origin.git')
fs.mkdirSync(bare)
sh(dir, 'git', ['init', '-q', '--bare', '--initial-branch=main', bare])

const seed = path.join(dir, 'seed')
sh(dir, 'git', ['clone', '-q', bare, seed])
sh(seed, 'git', ['config', 'user.email', 'demo@switchboard.local'])
sh(seed, 'git', ['config', 'user.name', 'Demo Seed'])

const files = {
  'package.json': JSON.stringify({ name: 'cart-demo', version: '1.0.0', private: true, scripts: { test: 'node --test test/*.test.js' } }, null, 2) + '\n',
  'README.md': '# cart-demo\n\nA tiny cart service used to demo Switchboard.\n',
  'src/api/cart.js': `export function addToCart(items, item) {\n  return [...items, item]\n}\n\nexport function cartTotal(items) {\n  return items.reduce((n, i) => n + i.price * i.qty, 0)\n}\n`,
  'src/api/checkout.js': `import { cartTotal } from './cart.js'\n\nexport function checkout(items) {\n  return { total: cartTotal(items), placedAt: 0 }\n}\n`,
  'src/ui/CartWidget.js': `import { cartTotal } from '../api/cart.js'\n\nexport function renderCart(items) {\n  return \`items: \${items.length} · total: \${cartTotal(items)}\`\n}\n`,
  'src/ui/Button.js': `export function button(label) {\n  return \`[\${label}]\`\n}\n`,
  'test/cart.test.js': `import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { addToCart, cartTotal } from '../src/api/cart.js'\n\ntest('adds and totals', () => {\n  const items = addToCart([], { price: 3, qty: 2 })\n  assert.equal(cartTotal(items), 6)\n})\n`,
}
for (const [rel, content] of Object.entries(files)) {
  const full = path.join(seed, rel)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, content)
}

const hubUrl = `http://${flag('host', '127.0.0.1')}:${port}`
// --no-join: the seed is a staging checkout, not a working clone. It writes the
// committed hook config; each real clone enrols itself below, once the hub exists.
sh(seed, 'node', [CLI, 'init', '--hub', hubUrl, '--test', 'npm test', '--no-join'])
sh(seed, 'git', ['add', '-A'])
sh(seed, 'git', ['commit', '-qm', 'seed: cart demo + switchboard'])
sh(seed, 'git', ['push', '-q', 'origin', 'main'])
console.log(`fixture repo pushed to ${bare}`)

// ---------------------------------------------------------------------- hub
const dataDir = path.join(dir, 'hub-data')

// The board key alone is the view tier. The session drawer, the live conversation, the
// prompt composer, force-release, cancel and revert are control tier and verify an
// operator token (docs/MULTIPLAYER.md §1), so the demo mints one for whoever drives it.
// Minted before the hub starts so its startup summary names the operator; the registry
// re-reads the file on every verify, so the order is a convenience, not a requirement.
let opToken = ''
try {
  const out = sh(REPO, path.join(HUB, 'node_modules/.bin/tsx'), [
    path.join(HUB, 'src/index.ts'), 'operator', 'add', 'demo', '--repo', bare, '--data-dir', dataDir,
  ])
  const m = /token, shown once:\s*([A-Za-z0-9_-]{16,})/.exec(out)
  opToken = m ? m[1] : ''
} catch {
  opToken = ''
}
if (!opToken) console.error('  ! could not mint an operator token; the board will open view-only')

const hubLog = fs.openSync(path.join(dir, 'hub.log'), 'a')
const hub = spawn(
  path.join(HUB, 'node_modules/.bin/tsx'),
  [path.join(HUB, 'src/index.ts'), 'start', '--repo', bare, '--port', String(port), '--data-dir', dataDir, '--test', 'npm test'],
  { stdio: ['ignore', hubLog, hubLog], detached: true },
)
hub.unref()

let key = null
for (let i = 0; i < 80; i++) {
  await sleep(500)
  const log = fs.readFileSync(path.join(dir, 'hub.log'), 'utf8')
  const m = /#k=([A-Za-z0-9_-]+)/.exec(log)
  if (m) {
    key = m[1]
    break
  }
  if (/fatal/.test(log)) {
    console.error(log.slice(-1200))
    process.exit(1)
  }
}
if (!key) {
  console.error('the hub did not come up; see', path.join(dir, 'hub.log'))
  process.exit(1)
}

// The join key exists only once the hub has started; every clone enrols with it.
let joinKey = ''
try {
  const out = sh(REPO, path.join(HUB, 'node_modules/.bin/tsx'), [
    path.join(HUB, 'src/index.ts'), 'join-key', '--repo', bare, '--data-dir', dataDir,
  ])
  const m = /join key:\s*([A-Za-z0-9_-]{16,})/.exec(out)
  joinKey = m ? m[1] : ''
} catch {
  joinKey = ''
}
if (!joinKey) console.error('  ! could not read the hub join key; clones will start unenrolled')

// -------------------------------------------------------------------- clones
const names = ['maya', 'dev', 'ansh', 'sam', 'kai']
const madeClones = []
for (let i = 0; i < clones; i++) {
  const name = names[i] ?? `dev${i}`
  const cdir = path.join(dir, name)
  sh(dir, 'git', ['clone', '-q', bare, cdir])
  sh(cdir, 'git', ['config', 'user.email', `${name}@switchboard.local`])
  sh(cdir, 'git', ['config', 'user.name', name[0].toUpperCase() + name.slice(1)])
  // Each checkout enrols itself: the hook surface refuses unauthenticated callers,
  // so a clone that never joins is ungated and invisible (docs/AUTH.md).
  try {
    sh(cdir, 'node', [CLI, 'join', '--hub', hubUrl, '--key', joinKey])
  } catch (err) {
    console.error(`  ! ${name} could not enrol: ${String(err.stdout || err.message).slice(0, 200)}`)
  }
  madeClones.push({ name, dir: cdir })
}

// --------------------------------------------------------------------- tasks
const tasks = [
  { title: 'Add a variantId field to the cart API', area: 'backend', suggestedPaths: ['src/api/cart.js'] },
  { title: 'Show the variant name in the cart widget', area: 'frontend', suggestedPaths: ['src/ui/CartWidget.js'], dependsOn: ['T-01'] },
  { title: 'Add a loading state to the button', area: 'frontend', suggestedPaths: ['src/ui/Button.js'] },
  { title: 'Record placedAt on checkout', area: 'backend', suggestedPaths: ['src/api/checkout.js'] },
]
// /v1/tasks is clone-gated (docs/AUTH.md), so the seed tasks are posted with the first
// clone's token — the same credential `switchboard task` uses.
const firstToken = (() => {
  try {
    const f = path.join(madeClones[0]?.dir ?? '', '.switchboard', 'local.json')
    return JSON.parse(fs.readFileSync(f, 'utf8')).cloneToken ?? ''
  } catch {
    return ''
  }
})()
let tasksCreated = 0
for (const t of tasks) {
  const res = await fetch(`${hubUrl}/v1/tasks`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${firstToken}` },
    body: JSON.stringify(t),
  }).catch(() => null)
  if (res?.ok) tasksCreated += 1
}
if (tasksCreated !== tasks.length) {
  console.error(`  ! only ${tasksCreated}/${tasks.length} seed tasks were created`)
}

fs.writeFileSync(statePath, JSON.stringify({ hubPid: hub.pid, hubUrl, key, dir }, null, 2))

// -------------------------------------------------------------------- report
const line = '─'.repeat(72)
console.log(`\n${line}\n  SWITCHBOARD DEMO READY\n${line}`)
console.log(`\n  View link — the board key only. Safe on a projector or a screenshare:\n    ${hubUrl}/board#k=${key}\n`)
if (opToken) {
  console.log(`  Control link — operator "demo". Drives agents: session drawer, live conversation,`)
  console.log(`  prompt composer, force-release, cancel, revert. Keep it off the screen:`)
  console.log(`    ${hubUrl}/board#k=${key}&op=${opToken}\n`)
} else {
  console.log(`  There is no control link: minting an operator token failed, so the board opens`)
  console.log(`  view-only. This mints one — it is the command the demo just tried, and it does`)
  console.log(`  not need \`switchboard-hub\` to be on PATH, which a fresh clone has no reason to be:`)
  console.log(`    cd ${HUB} && npx tsx src/index.ts operator add demo --repo ${bare} --data-dir ${dataDir}\n`)
}
console.log(`  ${tasksCreated} tasks are on the board. Start an agent in each clone:\n`)
for (const c of madeClones) console.log(`    cd ${c.dir} && claude`)
console.log(`\n  Accept the workspace-trust dialog on first run in each clone.`)
console.log(`  Then ask two of them to edit the SAME file to show a denial, e.g.:`)
console.log(`    "add a variantId field to src/api/cart.js"`)
console.log(`\n  Hub log:   ${path.join(dir, 'hub.log')}`)
console.log(`  Stop hub:  node scripts/demo.mjs --stop`)
console.log(`  Reset all: node scripts/demo.mjs   (wipes ${dir} and starts fresh)\n${line}\n`)
