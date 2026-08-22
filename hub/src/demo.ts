// `switchboard-hub demo` — the complete demo room from the published package: a
// fixture repo on a local bare origin, this hub started against it, N enrolled
// clones, and four overlapping tasks on the board. The point is that a stranger
// who has nothing but npm gets a live board in about a minute:
//
//   npx switchboard-hub demo                # 2 clones in a temp dir
//   npx switchboard-hub demo --clones 3 --dir ~/switchboard-demo
//   npx switchboard-hub demo --stop         # stop the hub a previous run started
//
// Nothing here touches real repos: everything lives under --dir, and --stop or a
// re-run cleans up after it.
//
// Two seams keep this runnable both from the published bundle and from a source
// checkout, without this file knowing which it is in:
//
// - The hub's own subcommands (start / operator add / join-key) are re-invocations
//   of THIS entry point: execPath + execArgv + argv[1] reproduces the bundle
//   (`node dist/switchboard-hub.mjs`) and the tsx form alike — under tsx the
//   loader rides execArgv, so the child inherits it.
// - The agent-side CLI is a different package (switchboard-agent). The published
//   path fetches it with npx — the same tool that fetched this hub — while
//   SWITCHBOARD_AGENT_CLI points at a local switchboard.mjs for repo development,
//   where the network round-trip would test npm instead of the demo.

import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

type Invocation = { cmd: string; args: string[] }

const sh = (cwd: string, inv: Invocation, args: string[]): string =>
  execFileSync(inv.cmd, [...inv.args, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const git = (cwd: string, args: string[]): string =>
  sh(cwd, { cmd: 'git', args: [] }, args)
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

function selfSpawn(): Invocation {
  return { cmd: process.execPath, args: [...process.execArgv, process.argv[1] ?? ''] }
}

function agentCli(): Invocation {
  const local = process.env.SWITCHBOARD_AGENT_CLI
  if (local) return { cmd: process.execPath, args: [local] }
  // npx resolves and caches switchboard-agent on first use — the one network
  // dependency of the demo, and the same one that delivered this hub.
  return {
    cmd: process.platform === 'win32' ? 'npx.cmd' : 'npx',
    args: ['--yes', '-p', 'switchboard-agent@^2', 'switchboard'],
  }
}

export async function demoCommand(argv: string[], selfName: string): Promise<number> {
  const flag = (name: string, fallback: string): string => {
    const i = argv.indexOf(`--${name}`)
    const v = i >= 0 ? argv[i + 1] : undefined
    return v && !v.startsWith('--') ? v : fallback
  }
  const dir = path.resolve(flag('dir', path.join(os.tmpdir(), 'switchboard-demo')))
  const clones = Number(flag('clones', '2'))
  const port = Number(flag('port', '7420'))
  const statePath = path.join(dir, '.demo-state.json')

  if (argv.includes('--stop')) {
    try {
      const st = JSON.parse(fs.readFileSync(statePath, 'utf8')) as { hubPid: number }
      process.kill(st.hubPid, 'SIGTERM')
      console.log(`stopped hub pid ${st.hubPid}`)
    } catch {
      console.log('no running demo hub recorded')
    }
    return 0
  }

  const self = selfSpawn()
  const cli = agentCli()

  // ---------------------------------------------------------------- fixture repo
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  const bare = path.join(dir, 'origin.git')
  fs.mkdirSync(bare)
  git(dir, ['init', '-q', '--bare', '--initial-branch=main', bare])

  const seed = path.join(dir, 'seed')
  git(dir, ['clone', '-q', bare, seed])
  git(seed, ['config', 'user.email', 'demo@switchboard.local'])
  git(seed, ['config', 'user.name', 'Demo Seed'])

  const files: Record<string, string> = {
    'package.json':
      JSON.stringify(
        { name: 'cart-demo', version: '1.0.0', private: true, scripts: { test: 'node --test test/*.test.js' } },
        null,
        2,
      ) + '\n',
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
  try {
    sh(seed, cli, ['init', '--hub', hubUrl, '--test', 'npm test', '--no-join'])
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    console.error(`the agent CLI could not run (${cli.cmd} ${cli.args.join(' ')}): ${detail.slice(0, 300)}`)
    console.error('the demo needs it to install the hook bundle — is npm able to reach the registry?')
    return 1
  }
  git(seed, ['add', '-A'])
  git(seed, ['commit', '-qm', 'seed: cart demo + switchboard'])
  git(seed, ['push', '-q', 'origin', 'main'])
  console.log(`fixture repo pushed to ${bare}`)

  // ---------------------------------------------------------------------- hub
  const dataDir = path.join(dir, 'hub-data')

  // The board key alone is the view tier. The session drawer, live conversation,
  // prompt composer, force-release, cancel and revert are control tier and verify
  // an operator token, so the demo mints one for whoever drives it.
  let opToken = ''
  try {
    const out = sh(dir, self, ['operator', 'add', 'demo', '--repo', bare, '--data-dir', dataDir])
    opToken = /token, shown once:\s*([A-Za-z0-9_-]{16,})/.exec(out)?.[1] ?? ''
  } catch {
    opToken = ''
  }
  if (!opToken) console.error('  ! could not mint an operator token; the board will open view-only')

  const hubLog = fs.openSync(path.join(dir, 'hub.log'), 'a')
  const stdio: Array<'ignore' | number> = ['ignore', hubLog, hubLog]
  const hub = spawn(
    self.cmd,
    [...self.args, 'start', '--repo', bare, '--port', String(port), '--data-dir', dataDir, '--test', 'npm test'],
    { stdio, detached: true },
  )
  hub.unref()

  let key = ''
  for (let i = 0; i < 80; i++) {
    await sleep(500)
    const log = fs.readFileSync(path.join(dir, 'hub.log'), 'utf8')
    key = /#k=([A-Za-z0-9_-]+)/.exec(log)?.[1] ?? ''
    if (key) break
    if (/fatal/.test(log)) {
      console.error(log.slice(-1200))
      return 1
    }
  }
  if (!key) {
    console.error(`the hub did not come up; see ${path.join(dir, 'hub.log')}`)
    return 1
  }

  // The join key exists only once the hub has started; every clone enrols with it.
  let joinKey = ''
  try {
    const out = sh(dir, self, ['join-key', '--repo', bare, '--data-dir', dataDir])
    joinKey = /join key:\s*([A-Za-z0-9_-]{16,})/.exec(out)?.[1] ?? ''
  } catch {
    joinKey = ''
  }
  if (!joinKey) console.error('  ! could not read the hub join key; clones will start unenrolled')

  // -------------------------------------------------------------------- clones
  const names = ['maya', 'dev', 'ansh', 'sam', 'kai']
  const madeClones: Array<{ name: string; dir: string }> = []
  for (let i = 0; i < clones; i++) {
    const name = names[i] ?? `dev${i}`
    const cdir = path.join(dir, name)
    git(dir, ['clone', '-q', bare, cdir])
    git(cdir, ['config', 'user.email', `${name}@switchboard.local`])
    git(cdir, ['config', 'user.name', name.charAt(0).toUpperCase() + name.slice(1)])
    // Each checkout enrols itself: the hook surface refuses unauthenticated
    // callers, so a clone that never joins is ungated and invisible.
    try {
      sh(cdir, cli, ['join', '--hub', hubUrl, '--key', joinKey])
    } catch (err) {
      const e = err as { stdout?: string; message?: string }
      console.error(`  ! ${name} could not enrol: ${String(e.stdout || e.message).slice(0, 200)}`)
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
  // /v1/tasks is clone-gated, so the seed tasks are posted with the first clone's
  // token — the same credential `switchboard task` uses.
  const firstToken = ((): string => {
    try {
      const f = path.join(madeClones[0]?.dir ?? '', '.switchboard', 'local.json')
      return (JSON.parse(fs.readFileSync(f, 'utf8')) as { cloneToken?: string }).cloneToken ?? ''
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
    console.log(`  view-only. This mints one:`)
    console.log(`    ${selfName} operator add demo --repo ${bare} --data-dir ${dataDir}\n`)
  }
  console.log(`  ${tasksCreated} tasks are on the board. Start an agent in each clone:\n`)
  for (const c of madeClones) console.log(`    cd ${c.dir} && claude`)
  console.log(`\n  Accept the workspace-trust dialog on first run in each clone.`)
  console.log(`  Then ask two of them to edit the SAME file to show a denial, e.g.:`)
  console.log(`    "add a variantId field to src/api/cart.js"`)
  // A non-default --dir must ride the printed stop/reset lines: --stop finds the
  // state file through the same flag, and a bare `demo --stop` would look in the
  // default dir and report no running hub.
  const dirArg = dir === path.resolve(path.join(os.tmpdir(), 'switchboard-demo')) ? '' : ` --dir ${dir}`
  console.log(`\n  Hub log:   ${path.join(dir, 'hub.log')}`)
  console.log(`  Stop hub:  ${selfName} demo --stop${dirArg}`)
  console.log(`  Reset all: ${selfName} demo${dirArg}   (wipes ${dir} and starts fresh)\n${line}\n`)
  return 0
}
