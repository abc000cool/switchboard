// `switchboard-hub demo` — the complete demo room from the published package: a
// fixture repo on a local bare origin, this hub started against it, N enrolled
// clones, and four overlapping tasks on the board. The point is that a stranger
// who has nothing but npm gets a live board in about a minute:
//
//   npx switchboard-hub demo                # 2 clones in a temp dir
//   npx switchboard-hub demo --clones 3 --dir ~/switchboard-demo
//   npx switchboard-hub demo --leases strict  # refuse the second edit to a held file
//   npx switchboard-hub demo --stop         # stop the hub a previous run started
//
// Nothing here touches real repos: everything lives under --dir, and --stop or a
// re-run cleans up after it.
//
// The self-invocation and agent-CLI seams live in demolib.ts, shared with `up` —
// the same machinery pointed at a real repo instead of this fixture.

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { agentCli, selfSpawn, sh, waitForBoardKey } from './demolib.ts'
import { shellArg } from './config.ts'
import type { LeaseMode } from './types.ts'

const git = (cwd: string, args: string[]): string =>
  sh(cwd, { cmd: 'git', args: [] }, args)

/** The demo's lease mode from its argv: advisory like the hub's own default, or null when unusable. */
export function demoLeases(argv: string[]): LeaseMode | null {
  const i = argv.indexOf('--leases')
  if (i < 0) return 'advisory'
  const value = argv[i + 1]
  return value === 'advisory' || value === 'strict' ? value : null
}

/**
 * What to try once the room is up, and what will happen: the two modes answer the same
 * second edit differently, and a demo that promises the other one's answer reads as broken.
 */
export function demoSteps(args: { leases: LeaseMode; selfName: string; dirArg: string }): string {
  const { leases, selfName, dirArg } = args
  const same = '  Then ask two of them to edit the SAME file, e.g.:\n    "add a variantId field to src/api/cart.js"'
  if (leases === 'strict') {
    return `${same}
  This hub runs with strict leases: the first edit takes the file, and the second agent's
  edit is refused with who holds it, since when, and what else is free.`
  }
  return `${same}
  This hub runs with advisory leases, the default: both edits go through, each agent is
  told about the other, and the overlap is judged. An edit is refused only on evidence:
  the two were judged incompatible, or that file just hit a merge conflict.
  To see the second edit refused outright, restart the demo with strict leases:
    ${selfName} demo --leases strict${dirArg}`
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

  // Before the rmSync below: a typo must not cost the demo that is already there.
  const leases = demoLeases(argv)
  if (leases === null) {
    console.error('--leases takes advisory or strict.')
    return 1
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
    [...self.args, 'start', '--repo', bare, '--port', String(port), '--data-dir', dataDir, '--test', 'npm test', '--leases', leases],
    { stdio, detached: true },
  )
  hub.unref()

  // The log is fresh — the rmSync above wiped the whole --dir — so what the wait
  // reads can only be this boot's output.
  const waited = await waitForBoardKey(path.join(dir, 'hub.log'))
  if (!waited.ok) {
    if (waited.fatalTail !== undefined) {
      console.error(waited.fatalTail)
      return 1
    }
    console.error(`the hub did not come up; see ${path.join(dir, 'hub.log')}`)
    return 1
  }
  const key = waited.key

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
  // A non-default --dir must ride the printed stop/reset lines: --stop finds the
  // state file through the same flag, and a bare `demo --stop` would look in the
  // default dir and report no running hub.
  const dirArg = dir === path.resolve(path.join(os.tmpdir(), 'switchboard-demo')) ? '' : ` --dir ${shellArg(dir)}`
  console.log(demoSteps({ leases, selfName, dirArg }))
  console.log(`\n  Hub log:   ${path.join(dir, 'hub.log')}`)
  console.log(`  Stop hub:  ${selfName} demo --stop${dirArg}`)
  console.log(`  Reset all: ${selfName} demo${leases === 'strict' ? ' --leases strict' : ''}${dirArg}   (wipes ${dir} and starts fresh)\n${line}\n`)
  return 0
}
