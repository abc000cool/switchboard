// `switchboard init` / `switchboard uninstall` — install/remove the hook tiers
// in the repo at cwd. Run once per repo by whoever sets Switchboard up (§5).

import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { configPath, heartbeatPidPath, readJsonFile, switchboardDir, writeJsonFile } from './files.ts'
import type { SwitchboardConfig } from './files.ts'
import { git } from './git.ts'
import { mergeSettings, stripSwitchboardHooks } from './settings.ts'
import type { SettingsJson } from './settings.ts'

const GITIGNORE_LINES = ['.switchboard/local.json', '.switchboard/*.pid', '.switchboard/cache.json']

function settingsPath(root: string): string {
  return path.join(root, '.claude', 'settings.json')
}

function deriveRepoKey(root: string): string {
  const remote = git(root, 'remote', 'get-url', 'origin')
  const source = remote.ok && remote.out.length > 0 ? remote.out : root
  const last = source
    .replace(/\.git$/, '')
    .split(/[/:\\]/)
    .filter((s) => s.length > 0)
    .pop()
  return (last ?? 'repo').replace(/[^A-Za-z0-9._-]/g, '-')
}

/** The hook bundle ships next to the CLI bundle (dist/); in dev it lives in ../dist. */
function findBundledHook(): string | null {
  const candidates = [
    fileURLToPath(new URL('./hook.mjs', import.meta.url)),
    fileURLToPath(new URL('../dist/hook.mjs', import.meta.url)),
  ]
  for (const c of candidates) if (existsSync(c)) return c
  return null
}

function appendGitignore(root: string): void {
  const file = path.join(root, '.gitignore')
  const current = existsSync(file) ? readFileSync(file, 'utf8') : ''
  const have = new Set(current.split('\n').map((l) => l.trim()))
  const missing = GITIGNORE_LINES.filter((l) => !have.has(l))
  if (missing.length === 0) return
  const sep = current.length === 0 || current.endsWith('\n') ? '' : '\n'
  writeFileSync(file, current + sep + missing.join('\n') + '\n')
}

export function runInit(args: {
  root: string
  hubUrl: string
  baseBranch: string
  buildCmd: string
  testCmd: string
}): number {
  const { root, hubUrl, baseBranch, buildCmd, testCmd } = args
  if (!existsSync(path.join(root, '.git'))) {
    console.error(`${root} is not a git repository root. switchboard init runs at the target repo root.`)
    return 1
  }
  const hookBundle = findBundledHook()
  if (hookBundle === null) {
    console.error('The hook bundle (hook.mjs) is missing from this switchboard installation. `npm run build` produces it.')
    return 1
  }

  const config: SwitchboardConfig = {
    hubUrl: hubUrl.replace(/\/$/, ''),
    repoKey: deriveRepoKey(root),
    baseBranch,
    liveBranch: 'switchboard/live',
    buildCmd,
    testCmd,
  }
  writeJsonFile(configPath(root), config)

  mkdirSync(switchboardDir(root), { recursive: true })
  copyFileSync(hookBundle, path.join(switchboardDir(root), 'hook.mjs'))

  const existing = readJsonFile<SettingsJson>(settingsPath(root))
  writeJsonFile(settingsPath(root), mergeSettings(existing, config.hubUrl))

  appendGitignore(root)

  console.log(`switchboard installed in ${root}`)
  console.log(`  hub:        ${config.hubUrl}`)
  console.log(`  repoKey:    ${config.repoKey}`)
  console.log(`  base:       ${config.baseBranch}  (live: ${config.liveBranch})`)
  console.log(`  build/test: ${config.buildCmd}  /  ${config.testCmd}`)
  console.log('')
  console.log('Next steps:')
  console.log('  1. Commit .claude/settings.json, .switchboard/config.json, .switchboard/hook.mjs, .gitignore.')
  console.log('  2. Teammates: clone the repo, run `claude`, accept the workspace trust dialog.')
  console.log('     Session registration, the pre-commit guard, the heartbeat and MCP wiring are automatic.')
  return 0
}

export function runUninstall(root: string): number {
  const file = settingsPath(root)
  const existing = readJsonFile<SettingsJson>(file)
  if (existing !== null) writeJsonFile(file, stripSwitchboardHooks(existing))

  // Stop a live heartbeat daemon before removing its pidfile with the directory.
  const pid = Number(readPidRaw(heartbeatPidPath(root)))
  if (Number.isInteger(pid) && pid > 0) {
    try {
      process.kill(pid, 'SIGTERM')
    } catch {
      // already gone
    }
  }
  rmSync(switchboardDir(root), { recursive: true, force: true })

  console.log(`switchboard hooks removed from ${file}; ${switchboardDir(root)} deleted.`)
  console.log('The .gitignore entries and any switchboard/* git branches were left in place.')
  return 0
}

function readPidRaw(file: string): string {
  try {
    return readFileSync(file, 'utf8').trim()
  } catch {
    return ''
  }
}
