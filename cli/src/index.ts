// switchboard — the per-machine CLI (spec §§21–22, ARCHITECTURE §5).
// Commands: init | profile | status | uninstall. Hook execution lives in the
// separate hook.mjs bundle that `init` copies into the target repo.

import os from 'node:os'

import { readConfig } from './files.ts'
import { gitUserName } from './git.ts'
import { hubGet, hubPostRaw } from './hub.ts'
import { runInit, runUninstall } from './init.ts'

const USAGE = `switchboard — multi-machine agent coordination for one repo

usage:
  switchboard init --hub <url> [--base main] [--build "npm run build"] [--test "npm test"]
      Run at the target repo root. Installs the Claude Code hook config,
      the .switchboard/ hook bundle + config, and the .gitignore entries.

  switchboard task "<title>" [--area backend|frontend|infra|tests] [--paths a.ts,b.ts] [--depends T-01]
      Puts a task on the board; suggested paths are pre-leased at claim time.

  switchboard profile "<freeform text about yourself>"
      Sends your context-pack profile to the hub.

  switchboard status
      Hub reachability plus the local switchboard config.

  switchboard uninstall
      Removes the Switchboard hooks from .claude/settings.json and deletes .switchboard/.
`

function flagValue(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(`--${name}`)
  if (i < 0) return undefined
  const value = argv[i + 1]
  if (value === undefined || value.startsWith('--')) {
    console.error(`--${name} needs a value`)
    process.exit(1)
  }
  return value
}

async function cmdInit(argv: string[]): Promise<number> {
  const hubUrl = flagValue(argv, 'hub') ?? process.env.SWITCHBOARD_HUB
  if (!hubUrl) {
    console.error('init needs --hub <url> (or SWITCHBOARD_HUB in the environment)')
    return 1
  }
  return runInit({
    root: process.cwd(),
    hubUrl,
    baseBranch: flagValue(argv, 'base') ?? 'main',
    buildCmd: flagValue(argv, 'build') ?? 'npm run build',
    testCmd: flagValue(argv, 'test') ?? 'npm test',
  })
}

async function cmdProfile(argv: string[]): Promise<number> {
  const hubFlagAt = argv.indexOf('--hub')
  // Only exclude the flag-value index when --hub is actually present: with the
  // flag absent, hubFlagAt is -1 and `i !== hubFlagAt + 1` would drop index 0 —
  // the profile text itself.
  const positional = argv.filter((a, i) => !a.startsWith('--') && (hubFlagAt < 0 || i !== hubFlagAt + 1))
  const raw = positional.join(' ').trim()
  if (raw.length === 0) {
    console.error('profile needs the freeform text: switchboard profile "backend, owns the API layer, ..."')
    return 1
  }
  const root = process.cwd()
  const hubUrl = flagValue(argv, 'hub') ?? readConfig(root)?.hubUrl
  if (!hubUrl) {
    console.error('no hub configured here — run switchboard init first, or pass --hub <url>')
    return 1
  }
  const humanName = gitUserName(root) ?? os.userInfo().username
  const res = await hubPostRaw<{ ok?: boolean; detail?: string; error?: string }>(hubUrl, '/v1/profile', { humanName, raw }, 5000)
  if (res === null) {
    console.error(`the hub at ${hubUrl} is unreachable; the profile was not stored`)
    return 1
  }
  if (res.status < 200 || res.status >= 300) {
    const detail = res.body?.detail ?? res.body?.error
    console.error(detail ? `the hub did not accept the profile: ${detail}` : `the hub at ${hubUrl} did not accept the profile (HTTP ${res.status})`)
    return 1
  }
  console.log(`profile stored for ${humanName}`)
  return 0
}

async function cmdTask(argv: string[]): Promise<number> {
  const flagIndexes = new Set<number>()
  for (const name of ['hub', 'area', 'paths', 'depends']) {
    const i = argv.indexOf(`--${name}`)
    if (i >= 0) {
      flagIndexes.add(i)
      flagIndexes.add(i + 1)
    }
  }
  const title = argv
    .filter((_, i) => !flagIndexes.has(i))
    .join(' ')
    .trim()
  if (title.length === 0) {
    console.error('task needs a title: switchboard task "Add variantId to the cart API" [--area backend] [--paths api/cart.ts,api/types.ts] [--depends T-01]')
    return 1
  }
  const hubUrl = flagValue(argv, 'hub') ?? readConfig(process.cwd())?.hubUrl
  if (!hubUrl) {
    console.error('no hub configured here — run switchboard init first, or pass --hub <url>')
    return 1
  }
  const body = {
    title,
    area: flagValue(argv, 'area'),
    suggestedPaths: (flagValue(argv, 'paths') ?? '').split(',').map((p) => p.trim()).filter(Boolean),
    dependsOn: (flagValue(argv, 'depends') ?? '').split(',').map((p) => p.trim()).filter(Boolean),
  }
  const res = await hubPostRaw<{ ok?: boolean; taskId?: string; detail?: string; error?: string }>(hubUrl, '/v1/tasks', body, 5000)
  if (res === null) {
    console.error(`the hub at ${hubUrl} is unreachable; the task was not created`)
    return 1
  }
  if (res.status < 200 || res.status >= 300 || !res.body?.ok) {
    // The hub answers validation failures as 4xx with {ok:false, detail} — the
    // detail names what to fix (title length, area, unknown dependency).
    const detail = res.body?.detail ?? res.body?.error
    console.error(detail ?? `the hub at ${hubUrl} did not accept the task (HTTP ${res.status})`)
    return 1
  }
  console.log(`created ${res.body.taskId}: ${title}`)
  return 0
}

async function cmdStatus(): Promise<number> {
  const root = process.cwd()
  const config = readConfig(root)
  if (config === null) {
    console.log('no .switchboard/config.json here — this repo is not initialized')
    return 1
  }
  console.log(`hub:    ${config.hubUrl}`)
  console.log(`repo:   ${config.repoKey} (base ${config.baseBranch}, live ${config.liveBranch})`)
  console.log(`build:  ${config.buildCmd}`)
  console.log(`test:   ${config.testCmd}`)
  const health = await hubGet<Record<string, unknown>>(config.hubUrl, '/healthz', 3000)
  console.log(health !== null ? `health: reachable ${JSON.stringify(health)}` : 'health: unreachable')
  return health !== null ? 0 : 1
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2)
  switch (cmd) {
    case 'init':
      process.exit(await cmdInit(rest))
      break
    case 'profile':
      process.exit(await cmdProfile(rest))
      break
    case 'task':
      process.exit(await cmdTask(rest))
      break
    case 'status':
      process.exit(await cmdStatus())
      break
    case 'uninstall':
      process.exit(runUninstall(process.cwd()))
      break
    default:
      console.log(USAGE)
      process.exit(cmd ? 1 : 0)
  }
}

main().catch((err) => {
  console.error((err as Error).message)
  process.exit(1)
})
