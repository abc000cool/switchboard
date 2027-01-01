// `switchboard init` / `switchboard uninstall` — install/remove the hook tiers
// in the repo at cwd. Run once per repo by whoever sets Switchboard up (§5).

import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { claudeMdPath, removeClaudeMd, writeClaudeMd } from './claudemd.ts'
import { removeAgentsMd, writeAgentsMd } from './harness/agentsmd.ts'
import { HARNESS_NAMES, HARNESSES } from './harness/index.ts'
import type { HarnessName } from './harness/index.ts'
import {
  backUp,
  configPath,
  heartbeatPidPath,
  localSettingsPath,
  PRE_COMMIT_MARKER,
  readJsonFile,
  readJsonToMerge,
  readLocal,
  servePidPath,
  switchboardDir,
  writeJsonFile,
  readCommittedConfig,
} from './files.ts'
import type { SwitchboardConfig } from './files.ts'
import { git } from './git.ts'
import { mcpJsonPath, mergeMcpJson, removeLocalMcpRegistration, stripMcpJson } from './mcpjson.ts'
import type { McpJson } from './mcpjson.ts'
import { mergeSettings, replacesHookEvent, stripLocalSettings, stripSwitchboardHooks } from './settings.ts'
import type { SettingsJson } from './settings.ts'
import { readTranscriptDetail, transcriptsEnabled } from './transcript.ts'

// .mcp.json is deliberately NOT here: it is meant to be committed (mcpjson.ts —
// it holds no secret, and a clone that does not have it has no hub_* tools in
// its first session). Only per-clone state is ignored. .claude/settings.local.json
// is per-clone state of ours since join started writing the clone token into its
// env map (enroll.ts): committed, it would hand every teammate the same identity.
// A *.switchboard-backup (files.ts readJsonToMerge) can be a copy of that file.
export const GITIGNORE_LINES = [
  '.switchboard/local.json',
  '.switchboard/*.pid',
  '.switchboard/cache.json',
  '.switchboard/transcript.lock',
  '.claude/settings.local.json',
  '*.switchboard-backup',
]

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

/** Exported for `join`: a clone token must never be committable, even in a repo
 *  whose .gitignore predates the entry (enroll.ts calls this before writing). */
export function appendGitignore(root: string): void {
  const file = path.join(root, '.gitignore')
  const current = existsSync(file) ? readFileSync(file, 'utf8') : ''
  const have = new Set(current.split('\n').map((l) => l.trim()))
  const missing = GITIGNORE_LINES.filter((l) => !have.has(l))
  if (missing.length === 0) return
  const sep = current.length === 0 || current.endsWith('\n') ? '' : '\n'
  writeFileSync(file, current + sep + missing.join('\n') + '\n')
}

/** Where each harness writer puts its hooks. aider has none. */
const HARNESS_HOOK_FILES: Partial<Record<HarnessName, string>> = {
  codex: '.codex/hooks.json',
  cursor: '.cursor/hooks.json',
  gemini: '.gemini/settings.json',
  opencode: '.opencode/plugins/switchboard.js',
}

function isSetUp(root: string, name: HarnessName): boolean {
  const file = HARNESS_HOOK_FILES[name]
  if (file === undefined) return false
  try {
    return readFileSync(path.join(root, file), 'utf8').includes('.switchboard')
  } catch {
    return false
  }
}

export function runInit(args: {
  root: string
  /** Each of these is undefined when its flag was not given: the repo keeps what it has. */
  hubUrl?: string | undefined
  baseBranch?: string | undefined
  buildCmd?: string | undefined
  testCmd?: string | undefined
  /** Extra harnesses to write committed config for (`--for`, parseForFlag).
   *  Claude Code is not listable here — its config is always installed above. */
  harnesses?: HarnessName[]
}): number {
  const { root } = args
  const harnesses = args.harnesses ?? []
  if (!existsSync(path.join(root, '.git'))) {
    console.error(`${root} is not a git repository root. switchboard init runs at the target repo root.`)
    return 1
  }
  const hookBundle = findBundledHook()
  if (hookBundle === null) {
    console.error(
      'The hook bundle (hook.mjs) is missing from this switchboard installation. `npm run build` produces it.',
    )
    return 1
  }

  // Upgrading means running init again, so whatever the team has set stays unless a flag
  // changes it, keys this version does not know included. Rebuilding the file from
  // defaults once turned conversation sharing back on for teams that had it off.
  const before = readCommittedConfig(root)
  if (existsSync(configPath(root)) && (typeof before !== 'object' || before === null || Array.isArray(before))) {
    console.error(
      `${configPath(root)} is not a valid JSON object, so its settings cannot be kept. Nothing was changed.\n` +
        'Fix the file, or delete it to start with the defaults, and run init again.',
    )
    return 1
  }
  const kept = (value: unknown): string | undefined =>
    typeof value === 'string' && value.length > 0 ? value : undefined
  // A repo with nothing to build or test says so with an empty command.
  const keptCommand = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined)
  const hubUrl = args.hubUrl ?? kept(before?.hubUrl)
  if (hubUrl === undefined) {
    console.error('init needs --hub <url> (or SWITCHBOARD_HUB in the environment)')
    return 1
  }
  const config: SwitchboardConfig = {
    ...before,
    hubUrl: hubUrl.replace(/\/$/, ''),
    repoKey: kept(before?.repoKey) ?? deriveRepoKey(root),
    baseBranch: args.baseBranch ?? kept(before?.baseBranch) ?? 'main',
    liveBranch: kept(before?.liveBranch) ?? 'switchboard/live',
    buildCmd: args.buildCmd ?? keptCommand(before?.buildCmd) ?? 'npm run build',
    testCmd: args.testCmd ?? keptCommand(before?.testCmd) ?? 'npm test',
  }
  const earlier = HARNESS_NAMES.filter((name) => !harnesses.includes(name) && isSetUp(root, name))
  writeJsonFile(configPath(root), config)

  mkdirSync(switchboardDir(root), { recursive: true })
  copyFileSync(hookBundle, path.join(switchboardDir(root), 'hook.mjs'))

  // Before the first merge: a backup has to be ignored by the time it exists.
  appendGitignore(root)

  const settingsFile = settingsPath(root)
  const existing = readJsonToMerge<SettingsJson>(settingsFile)
  if (replacesHookEvent(existing)) backUp(settingsFile, 'has a hook event that is not a list')
  // Also the migration point for a settings.json written before the L0/L1 merge:
  // mergeSettings recognises the old `http` + `pre-l1` PreToolUse groups as ours
  // and replaces them with the single authenticated command hook (settings.ts).
  writeJsonFile(settingsFile, mergeSettings(existing))

  // Project-scope MCP: the only registration that reaches the FIRST session in a
  // fresh clone (mcpjson.ts). Merged, so a repo's own committed MCP servers survive.
  const mcpFile = mcpJsonPath(root)
  writeJsonFile(mcpFile, mergeMcpJson(readJsonToMerge<McpJson>(mcpFile), config.hubUrl))

  // A repo that ignores .mcp.json (a common default) would commit everything else
  // and still leave teammates without the tools — silently. Stated, not fixed:
  // the ignore rule is the repo owner's.
  const ignoredMcp = git(root, 'check-ignore', '-q', '.mcp.json').ok

  // Nothing else tells the agent WHEN to call the tools, and the sync engine has
  // no timer: without hub_release_scope{taskDone} or hub_claim_task, finished
  // work never merges. The section is committed, so every clone inherits it.
  const claudeMd = writeClaudeMd(root, { hubUrl: config.hubUrl, baseBranch: config.baseBranch })

  // The other harnesses, when asked for. AGENTS.md is written once, not per
  // harness: it is the cross-harness twin of the CLAUDE.md section — every
  // selected harness reads it natively (or is pointed at it by its own config;
  // gemini.ts context.fileName), while Claude Code alone does not, which is why
  // CLAUDE.md stays a separate file.
  let agentsMd: 'created' | 'updated' | null = null
  const harnessBlocks: { name: HarnessName; files: string[]; notes: string[] }[] = []
  if (harnesses.length > 0) {
    agentsMd = writeAgentsMd(root, { hubUrl: config.hubUrl, baseBranch: config.baseBranch })
    for (const name of harnesses) {
      const files = HARNESSES[name].write(root, config)
      harnessBlocks.push({ name, files, notes: HARNESSES[name].notes(config) })
    }
  }

  console.log(`switchboard installed in ${root}`)
  const moved = kept(before?.hubUrl) !== undefined && before?.hubUrl !== config.hubUrl
  console.log(`  hub:        ${config.hubUrl}${moved ? `  (was ${before?.hubUrl})` : ''}`)
  console.log(`  repoKey:    ${config.repoKey}`)
  console.log(`  base:       ${config.baseBranch}  (live: ${config.liveBranch})`)
  console.log(`  build/test: ${config.buildCmd}  /  ${config.testCmd}`)
  console.log(`  CLAUDE.md:  ${claudeMd} (${path.relative(root, claudeMdPath(root))})`)
  if (agentsMd !== null) {
    console.log(`  AGENTS.md:  ${agentsMd}, the harness-neutral twin of the CLAUDE.md section, read by`)
    console.log('              the harnesses below (Claude Code keeps reading CLAUDE.md)')
  }
  console.log(`  MCP:        .mcp.json -> ${config.hubUrl}/v1/mcp (project scope, committed, no secret;`)
  console.log('              the Authorization header is a ${SWITCHBOARD_CLONE_TOKEN:-} template each')
  console.log('              clone fills from .claude/settings.local.json after `switchboard join`)')
  if (transcriptsEnabled(config.transcripts)) {
    console.log(
      `  transcripts: on${readTranscriptDetail(config.transcriptDetail) === 'verbose' ? ', with excerpts of tool results' : ''}`,
    )
    console.log('              while a session runs, projected conversation turns (role, capped text,')
    console.log('              tool names + targets) stream to the hub for the operator view. Tool')
    console.log('              results and file contents stay on the machine unless you turn on')
    console.log('              "verbose" below. Thinking blocks never leave it.')
    console.log('              A target is a file path (repo-relative, or its basename when it is')
    console.log('              outside the repo) or a COMMAND LINE, whose absolute paths are reduced')
    console.log('              the same way and whose remaining arguments are sent as written.')
    console.log('              `"transcripts": false` in .switchboard/config.json disables all of it;')
    console.log('              so does any value other than `true`. Leaving the key out means on.')
    console.log('              `"transcriptDetail": "verbose"` there adds a 400-character, middle-elided')
    console.log('              excerpt of each tool RESULT to those turns: command output and file')
    console.log('              contents then leave the machine, capped. The default, `"summary"`, sends')
    console.log('              none. Thinking blocks are dropped at both levels. Both settings live in')
    console.log('              the committed config, so they apply to every clone of this repo and')
    console.log('              there is no per-clone override; `switchboard status` states the current')
    console.log('              one from inside any clone.')
  } else {
    console.log('  transcripts: off, as set in .switchboard/config.json. No conversation is sent to the hub.')
  }
  if (config.resume !== false) {
    console.log('  resume:     on')
    console.log("              a session start brings up this clone's resident resumer, which runs")
    console.log('              `claude --resume` here for prompts the board sends to a session that has')
    console.log('              ended. One per clone, outliving its sessions; `switchboard serve --stop`')
    console.log('              stops it and `"resume": false` in .switchboard/config.json opts out.')
  } else {
    console.log('  resume:     off, as set in .switchboard/config.json. The board cannot wake an ended session.')
  }
  for (const block of harnessBlocks) {
    console.log('')
    console.log(`  ${block.name}:`)
    for (const file of block.files) console.log(`    wrote ${file}`)
    for (const note of block.notes) console.log(`    ${note}`)
  }

  if (earlier.length > 0) {
    console.log('')
    console.log(`  Also set up earlier, and not changed by this run: ${earlier.join(', ')}.`)
    console.log(`  \`--for ${[...harnesses, ...earlier].join(',')}\` updates their files too.`)
  }

  // Only files actually written appear in the commit line: a harness that wrote
  // nothing (aider), or a file its writer refused (a foreign opencode plugin),
  // must not be committed on this line's say-so.
  const commitFiles = [
    '.claude/settings.json',
    '.mcp.json',
    '.switchboard/config.json',
    '.switchboard/hook.mjs',
    'CLAUDE.md',
  ]
  if (agentsMd !== null) commitFiles.push('AGENTS.md')
  for (const block of harnessBlocks) {
    for (const file of block.files) if (!commitFiles.includes(file)) commitFiles.push(file)
  }
  commitFiles.push('.gitignore')

  console.log('')
  console.log('Next steps:')
  console.log(`  1. Commit ${commitFiles.join(', ')}.`)
  console.log('  2. Teammates: clone the repo, then enrol the clone, once per clone:')
  console.log('       switchboard join --key <join-key>')
  console.log('     `switchboard-hub join-key` prints the key on the hub machine. A clone that skips this')
  console.log('     still works, but nothing gates it and the board does not show it.')
  console.log(
    `  3. Start ${harnesses.length === 0 ? '`claude`' : 'your agent'} in the clone and accept its trust prompt.`,
  )
  console.log('     Session registration, the pre-commit guard, the heartbeat and MCP wiring are automatic.')
  if (ignoredMcp) {
    console.log('')
    console.log('  .mcp.json matches a .gitignore rule in this repo. It carries no secret and is')
    console.log('  the only registration the FIRST session in a fresh clone can see, so a clone')
    console.log('  without it starts with no hub_* tools. `git add -f .mcp.json` commits it anyway.')
  }
  return 0
}

export function runUninstall(root: string): number {
  const file = settingsPath(root)
  const existing = readJsonFile<SettingsJson>(file)
  if (existing !== null) {
    const stripped = stripSwitchboardHooks(existing)
    if (Object.keys(stripped).length === 0) rmSync(file, { force: true })
    else writeJsonFile(file, stripped)
  }

  // The clone-token env var goes with the install; the rest of the teammate's
  // local settings file is not ours to remove.
  const localFile = localSettingsPath(root)
  const localExisting = readJsonFile<SettingsJson>(localFile)
  if (localExisting !== null) {
    const stripped = stripLocalSettings(localExisting)
    if (stripped === null) rmSync(localFile, { force: true })
    else writeJsonFile(localFile, stripped)
  }

  // The project MCP registration goes the same way as the hooks. Another team's
  // servers in the same file survive; a file that held only ours is removed.
  const mcpFile = mcpJsonPath(root)
  const mcpExisting = readJsonFile<McpJson>(mcpFile)
  let mcpRemoved = false
  if (mcpExisting !== null) {
    const stripped = stripMcpJson(mcpExisting)
    if (stripped === null) rmSync(mcpFile, { force: true })
    else writeJsonFile(mcpFile, stripped)
    mcpRemoved = true
  }

  // Stop the live daemons before removing their pidfiles with the directory: the
  // heartbeat one, and the resumer, which is resident across sessions by design and
  // would otherwise keep polling for a clone that no longer has an install.
  for (const pidFile of [heartbeatPidPath(root), servePidPath(root)]) {
    const pid = Number(readPidRaw(pidFile))
    if (Number.isInteger(pid) && pid > 0) {
      try {
        process.kill(pid, 'SIGTERM')
      } catch {
        // already gone
      }
    }
  }
  // Remove the local-scope MCP registration before deleting .switchboard/local.json,
  // which records whether session start added it. Best-effort when claude is absent.
  const localState = readLocal(root)
  const localMcpRemoved =
    localState?.mcpRegistered && process.env.SWITCHBOARD_SKIP_MCP !== '1' ? removeLocalMcpRegistration(root) : false

  rmSync(switchboardDir(root), { recursive: true, force: true })

  // The session-start hook installs an L2 pre-commit guard that exec's
  // .switchboard/hook.mjs — left behind it would fail every later git commit.
  // The marker check mirrors installPreCommitGuard: a hook that belongs to
  // somebody else is left alone.
  let guardRemoved = false
  const gitDir = git(root, 'rev-parse', '--git-dir')
  if (gitDir.ok) {
    const hookFile = path.resolve(root, gitDir.out, 'hooks', 'pre-commit')
    try {
      if (readFileSync(hookFile, 'utf8').includes(PRE_COMMIT_MARKER)) {
        rmSync(hookFile, { force: true })
        guardRemoved = true
      }
    } catch {
      // no pre-commit hook installed — nothing to remove
    }
  }

  const sectionRemoved = removeClaudeMd(root)

  // Which harnesses init was run with is recorded nowhere — the files ARE the
  // record — so every harness's strip runs unconditionally. Each one is a safe
  // no-op when its files are absent, and each removes exactly what its write
  // added: foreign servers, hooks and keys in the same files survive.
  const harnessRemoved: string[] = []
  for (const name of HARNESS_NAMES) harnessRemoved.push(...HARNESSES[name].strip(root))
  const agentsRemoved = removeAgentsMd(root)

  console.log(`switchboard hooks removed from ${file}; ${switchboardDir(root)} deleted.`)
  if (mcpRemoved) console.log(`The switchboard MCP server was removed from ${mcpFile}.`)
  if (localMcpRemoved) console.log('The local-scope switchboard MCP registration was removed.')
  if (guardRemoved) console.log('The switchboard pre-commit guard was removed from .git/hooks/.')
  if (sectionRemoved) console.log('The switchboard section was removed from CLAUDE.md.')
  if (agentsRemoved) console.log('The switchboard section was removed from AGENTS.md.')
  if (harnessRemoved.length > 0) console.log(`Harness config removed: ${harnessRemoved.join(', ')}.`)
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
