// switchboard — the per-machine CLI (spec §§21–22, ARCHITECTURE §5).
// Commands: init | join | task | profile | status | reset | uninstall. Hook
// execution lives in the separate hook.mjs bundle that `init` copies into the
// target repo.

import os from 'node:os'

import { fetchBoardSnapshot, formatSessionsTable, resolveBoardKey } from './board.ts'
import { runJoin } from './enroll.ts'
import { invalidConfigMessage, readCommittedConfig, readConfig, readConfigState, readLocal } from './files.ts'
import { gitUserName } from './git.ts'
import { bearerToken } from './auth.ts'
import { hubGet, hubPostRaw } from './hub.ts'
import { HARNESS_NAMES, parseForFlag } from './harness/index.ts'
import { runInit, runUninstall } from './init.ts'
import { unexpectedArgument, unknownOption } from './options.ts'
import { runReset } from './reset.ts'
import { runCommand } from './run.ts'
import { watchCommand } from './watch.ts'
import { runServe } from './serve.ts'
import { readTranscriptDetail, transcriptsEnabled } from './transcript.ts'

const USAGE = `switchboard: multi-machine agent coordination for one repo

usage:
  switchboard init --hub <url> [--key <join-key>] [--for codex,cursor,gemini,opencode|all] [--base main] [--build "npm run build"] [--test "npm test"]
      Run at the target repo root. On a repo that is set up already, a flag left
      out keeps the setting as it is. Installs the Claude Code hook config,
      the .switchboard/ hook bundle + config, and the .gitignore entries.
      --for adds other harnesses on top: committed hook + MCP config per
      harness (.codex/, .cursor/, .gemini/settings.json, opencode.json +
      plugin) and an AGENTS.md section they all read. No file written by
      --for carries a secret. Tokens ride env templates, filled per clone.
      --key also enrols this clone in the same pass; on the hub machine the
      key is read from the hub's own data dir when --key is absent.
      --no-join installs without enrolling.

  switchboard join [--hub <url>] [--key <join-key>] [--force]
      Exchanges the hub's join key for this clone's own token and stores it in
      .switchboard/local.json (mode 0600, gitignored). Every hook call from this
      clone presents it. Without it the clone is ungated and invisible: its hooks
      fail open, it holds no leases, and it appears nowhere on the board.
      Already-enrolled clones report that and send nothing; --force re-enrols.
      --hub is only needed to join a hub other than the one in the committed
      .switchboard/config.json. It applies to this clone alone; init --hub moves
      the repo.

  switchboard task "<title>" [--area backend|frontend|infra|tests] [--paths a.ts,b.ts] [--depends T-01]
      Puts a task on the board; suggested paths are pre-leased at claim time.

  switchboard profile "<freeform text about yourself>"
      Sends your context-pack profile to the hub.

  switchboard status [--sessions] [--key <board-key>]
      Hub reachability plus the local switchboard config. --sessions also prints the
      hub's live session table; it reads the key-gated board stream, so it needs
      --key, SWITCHBOARD_BOARD_KEY, or the hub's board.key on this machine.

  switchboard serve [--hub <url>] [--detach] [--stop]
      Runs this clone's resident resumer. It registers with the hub, beats so the
      hub knows this clone can be woken, and runs
      \`claude --resume <sessionId> -p "<the operator's words>" --permission-mode acceptEdits\`
      here whenever a prompt is sent from the board to a session in this clone that
      has ended. One per clone: a second invocation names
      the running pid and starts nothing. One resume at a time; a resume is refused
      when the clone has uncommitted changes to tracked files, when it is mid-rebase
      or mid-merge, and when its git state cannot be read at all, and every refusal
      is reported to the hub instead of leaving the prompt pending. An operator can
      cancel a running resume from the board; the daemon stops the run and reports it.
      Every session start in an enrolled clone starts this daemon if none is resident,
      so this command is for starting one by hand and for --stop; \`"resume": false\`
      in .switchboard/config.json turns the automatic start off.
      Details: https://github.com/abc000cool/switchboard/blob/main/docs/MULTIPLAYER.md

  switchboard watch [--name <label>] [--interval <ms>]
      Presence + sync + awareness for any agent that edits through git, in an
      enrolled clone: registers a session on the board, micro-commits and
      syncs detected edits (commits the agent makes for itself included)
      and prints the room's facts. It cannot gate a foreign agent and does
      not pretend to. Ctrl-C ends the session.

  switchboard run [--name <label>] -- <command> [args...]
      The watch loop wrapped around a command: registers a session named for
      the tool, runs it with the terminal untouched, sweeps while it lives,
      ends the session when it exits, exits with its code. The zero-config
      lane for agents without an adapter (aider, scripts, anything).

  switchboard reset [--yes]
      Clears this clone's switchboard state for a fresh run: local.json, cache.json,
      the heartbeat daemon, and the local switchboard/* branches. Refuses on a dirty
      tree. The hub's own data dir is not touched (it is printed instead).

  switchboard uninstall
      Removes the Switchboard hooks from .claude/settings.json and deletes .switchboard/.

docs: https://www.switchboardhq.us/docs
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
  const hubUrl = flagValue(argv, 'hub') ?? (process.env.SWITCHBOARD_HUB || undefined)
  const harnesses = parseForFlag(flagValue(argv, 'for'))
  if (harnesses === 'invalid') {
    console.error(
      `--for takes a comma list of harnesses (${HARNESS_NAMES.join(', ')}), or 'all'. Claude Code is always installed.`,
    )
    return 1
  }
  const root = process.cwd()
  const installed = runInit({
    root,
    hubUrl,
    baseBranch: flagValue(argv, 'base'),
    buildCmd: flagValue(argv, 'build'),
    testCmd: flagValue(argv, 'test'),
    harnesses,
  })
  if (installed !== 0) return installed
  if (argv.includes('--no-join')) return 0

  // Enrolment rides the same pass, because the single-machine case — hub and
  // first clone on one laptop — can find the join key itself and should not have
  // to be told it. The install itself already succeeded, so a missing or refused
  // key is reported and init still exits 0; only an EXPLICIT --key that the hub
  // refuses is an init failure, since that is the one case where the operator
  // stated an intent that did not happen.
  const explicitKey = flagValue(argv, 'key')
  console.log('')
  const joined = await runJoin({
    root,
    hubUrl: hubUrl ?? readCommittedConfig(root)?.hubUrl,
    joinKey: explicitKey,
    quiet: true,
  })
  if (joined.enrolled) return 0
  return explicitKey !== undefined ? joined.code : 0
}

async function cmdJoin(argv: string[]): Promise<number> {
  const result = await runJoin({
    root: process.cwd(),
    hubUrl: flagValue(argv, 'hub') ?? process.env.SWITCHBOARD_HUB,
    joinKey: flagValue(argv, 'key'),
    force: argv.includes('--force'),
  })
  return result.code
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
  if (flagValue(argv, 'hub') === undefined && readConfigState(root).kind === 'invalid') {
    console.error(invalidConfigMessage())
    return 1
  }
  const hubUrl = flagValue(argv, 'hub') ?? readConfig(root)?.hubUrl
  if (!hubUrl) {
    console.error('no hub configured here. Run switchboard init first, or pass --hub <url>')
    return 1
  }
  const humanName = gitUserName(root) ?? os.userInfo().username
  // /v1/profile is clone-gated (docs/AUTH.md): an unauthenticated POST used to be able
  // to overwrite any human's profile, and `owns[]` is what routes hub_request_help.
  const res = await hubPostRaw<{ ok?: boolean; detail?: string; error?: string }>(
    hubUrl,
    '/v1/profile',
    { humanName, raw },
    5000,
    bearerToken(readLocal(root)),
  )
  if (res === null) {
    console.error(`the hub at ${hubUrl} is unreachable; the profile was not stored`)
    return 1
  }
  if (res.status < 200 || res.status >= 300) {
    const detail = res.body?.detail ?? res.body?.error
    console.error(
      detail
        ? `the hub did not accept the profile: ${detail}`
        : `the hub at ${hubUrl} did not accept the profile (HTTP ${res.status})`,
    )
    return 1
  }
  console.log(`profile stored for ${humanName}`)
  return 0
}

const TASK_OPTIONS = new Set(['--hub', '--area', '--paths', '--depends'])

async function cmdTask(argv: string[]): Promise<number> {
  const titleParts: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === undefined) continue
    if (TASK_OPTIONS.has(arg)) {
      i++
      continue
    }
    if (arg.startsWith('--')) {
      console.error(`unknown option ${arg}. task takes --hub, --area, --paths and --depends.`)
      return 1
    }
    titleParts.push(arg)
  }
  const title = titleParts.join(' ').trim()
  if (title.length === 0) {
    console.error(
      'task needs a title: switchboard task "Add variantId to the cart API" [--area backend] [--paths api/cart.ts,api/types.ts] [--depends T-01]',
    )
    return 1
  }
  if (flagValue(argv, 'hub') === undefined && readConfigState(process.cwd()).kind === 'invalid') {
    console.error(invalidConfigMessage())
    return 1
  }
  const hubUrl = flagValue(argv, 'hub') ?? readConfig(process.cwd())?.hubUrl
  if (!hubUrl) {
    console.error('no hub configured here. Run switchboard init first, or pass --hub <url>')
    return 1
  }
  const body = {
    title,
    area: flagValue(argv, 'area'),
    suggestedPaths: (flagValue(argv, 'paths') ?? '')
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean),
    dependsOn: (flagValue(argv, 'depends') ?? '')
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean),
  }
  const res = await hubPostRaw<{ ok?: boolean; taskId?: string; detail?: string; error?: string }>(
    hubUrl,
    '/v1/tasks',
    body,
    5000,
    bearerToken(readLocal(process.cwd())),
  )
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

/**
 * Session view. The hub publishes board state on one surface only — the
 * key-gated SSE stream — and this CLI deliberately does not ask for a new
 * unauthenticated endpoint, so the key has to come from the operator or from the
 * hub's own board.key file, which exists only on the hub machine.
 */
async function printSessions(hubUrl: string, repoKey: string, explicitKey?: string): Promise<number> {
  const resolved = resolveBoardKey({ explicit: explicitKey, repoKey, env: process.env, homeDir: os.homedir() })
  if (resolved === null) {
    console.error('')
    console.error('--sessions reads the hub board stream, which is gated by the hub capability key.')
    console.error('No key was found on this machine: it lives in the hub data dir as board.key')
    console.error('(default ~/.switchboard-hub/<repoKey>-<hash>/board.key), readable only there.')
    console.error('Pass --key <key> (the k= value in the board URL the hub prints at start), or set')
    console.error('SWITCHBOARD_BOARD_KEY, or run this on the hub machine.')
    return 1
  }
  const snapshot = await fetchBoardSnapshot(hubUrl, resolved.key, 6000)
  if (!snapshot.ok) {
    // Every failure names the key source: on a machine hosting one hub for a
    // differently-named repo, board.key resolves by fallback, and the operator
    // can only tell a wrong-key from a down-hub if the source is on screen.
    console.error('')
    if (snapshot.reason === 'unauthorized')
      console.error(`the board key from ${resolved.from} was rejected by ${hubUrl}`)
    else if (snapshot.reason === 'unreachable') {
      console.error(`the board stream at ${hubUrl} is unreachable (board key from ${resolved.from})`)
    } else {
      console.error(
        `the board stream at ${hubUrl} sent no snapshot${snapshot.detail ? ` (${snapshot.detail})` : ''} (board key from ${resolved.from})`,
      )
    }
    return 1
  }
  console.log('')
  console.log(`sessions (board key from ${resolved.from}):`)
  for (const line of formatSessionsTable(snapshot.snapshot, Date.now())) console.log(line)
  return 0
}

async function cmdStatus(argv: string[]): Promise<number> {
  const root = process.cwd()
  if (readConfigState(root).kind === 'invalid') {
    console.log(invalidConfigMessage())
    return 1
  }
  const config = readConfig(root)
  if (config === null) {
    console.log('no .switchboard/config.json here. This repo is not initialized.')
    return 1
  }
  const committedHub = readCommittedConfig(root)?.hubUrl
  console.log(`hub:    ${config.hubUrl}`)
  if (committedHub !== undefined && committedHub !== config.hubUrl) {
    console.log(`        this clone only; the committed config.json names ${committedHub}`)
  }
  console.log(`repo:   ${config.repoKey} (base ${config.baseBranch}, live ${config.liveBranch})`)
  console.log(`build:  ${config.buildCmd}`)
  console.log(`test:   ${config.testCmd}`)
  // Enrolment is the difference between a gated clone and an invisible one, and
  // it is per-clone local state no board can show, so it is stated here.
  const local = readLocal(root)
  console.log(
    local?.cloneToken
      ? `clone:  enrolled as ${local.cloneId}`
      : local?.machineToken
        ? 'clone:  not enrolled. local.json holds only the legacy machine token, which the hub upgrades on first contact (switchboard join --key <join-key> enrols it now)'
        : 'clone:  not enrolled: hooks fail open, no leases are held, and this clone appears on no board (switchboard join --key <join-key>)',
  )
  // What this clone discloses while a session runs. `transcripts` and
  // `transcriptDetail` are repo-wide and committed, so a teammate inherits both by
  // cloning and is told by nothing at the time it happens; this is where the state
  // is nameable from inside the clone that is doing the sending.
  const detail = readTranscriptDetail(config.transcriptDetail)
  if (!transcriptsEnabled(config.transcripts)) {
    console.log('turns:  off. No conversation turns leave this clone ("transcripts" in .switchboard/config.json)')
  } else if (detail === 'verbose') {
    console.log('turns:  on, VERBOSE: role, capped text, tool names and targets, PLUS a 400-character')
    console.log('        excerpt of every tool result: command output and file contents leave this clone.')
    console.log('        Set repo-wide in the committed .switchboard/config.json; there is no per-clone override.')
  } else {
    console.log('turns:  on, summary: role, capped text and tool names with targets leave this clone;')
    console.log('        tool results, file contents and thinking blocks do not.')
  }
  const health = await hubGet<Record<string, unknown>>(config.hubUrl, '/healthz', 3000)
  console.log(health !== null ? `health: reachable ${JSON.stringify(health)}` : 'health: unreachable')
  if (!argv.includes('--sessions')) return health !== null ? 0 : 1
  const sessions = await printSessions(config.hubUrl, config.repoKey, flagValue(argv, 'key'))
  return health !== null && sessions === 0 ? 0 : 1
}

async function cmdReset(argv: string[]): Promise<number> {
  return runReset({ root: process.cwd(), yes: argv.includes('--yes') || argv.includes('-y') })
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2)
  // Answered before dispatch: `uninstall --help` must not uninstall. Arguments after
  // `--` belong to the command `run` wraps.
  const sep = rest.indexOf('--')
  const ownArgs = sep < 0 ? rest : rest.slice(0, sep)
  if (cmd === '--help' || cmd === '-h' || cmd === 'help' || ownArgs.includes('--help') || ownArgs.includes('-h')) {
    console.log(USAGE)
    process.exit(0)
  }
  const refusal = cmd === undefined ? null : (unknownOption(cmd, rest) ?? unexpectedArgument(cmd, rest))
  if (refusal !== null) {
    console.error(refusal)
    process.exit(1)
  }
  switch (cmd) {
    case 'init':
      process.exit(await cmdInit(rest))
      break
    case 'join':
      process.exit(await cmdJoin(rest))
      break
    case 'profile':
      process.exit(await cmdProfile(rest))
      break
    case 'task':
      process.exit(await cmdTask(rest))
      break
    case 'status':
      process.exit(await cmdStatus(rest))
      break
    case 'serve':
      process.exit(await runServe({ root: process.cwd(), argv: rest }))
      break
    case 'watch':
      process.exit(await watchCommand(rest))
    case 'run':
      process.exit(await runCommand(rest))
      break
    case 'reset':
      process.exit(await cmdReset(rest))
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
