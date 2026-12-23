// `switchboard-hub up` — the solo one-command path: stand at a real repo's root, get a
// hub for THIS repo (its origin remote) plus this clone enrolled, board link printed.
// It is demo.ts's machinery (demolib.ts) pointed at reality instead of a fixture:
//
//   cd ~/code/widget && npx switchboard-hub up
//   npx switchboard-hub up --port 7421 --build "npm run build" --test "npm test"
//   npx switchboard-hub up --stop        # run at the same repo root
//
// `up` is for the machine the hub runs on. It enrols THIS clone by reading the join
// key out of the hub's own data dir, which exists only here; a clone of the same repo
// on another machine cannot be detected from this side and enrols with the printed
// join line instead (docs/OPERATIONS.md).

import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { INSTANCE_ENV, lanAddresses, repoKeyFrom, SAVED_LOG_ENV } from './config.ts'
import { ensurePrivateDir } from './private-files.ts'
import { agentCli, commandOf, selfSpawn, sh, waitForBoardKey } from './demolib.ts'

export type UpTarget = { ok: true; remote: string; dataDir: string } | { ok: false; refusal: string }

/**
 * The gate in front of the boot: where the hub would point, and where its state
 * lives. Refusals are complete sentences naming what is missing and what to do,
 * because `up` is the first command a stranger runs and a bare error here is the
 * whole first impression.
 *
 * A repo with no origin is refused rather than defaulted: the hub could only point
 * at this working clone, and pushing to a checked-out branch is a git failure the
 * user would meet mid-session instead of now. Origin-based sync needs an origin.
 */
export function resolveUpTarget(cwd: string, homeDir: string = os.homedir()): UpTarget {
  // A plain existence check, not `git rev-parse`: a worktree's .git is a file and
  // still passes, while a SUBDIRECTORY of a repo does not — `up` must stand where
  // the enrolment (init's own .git check) will stand.
  if (!fs.existsSync(path.join(cwd, '.git'))) {
    return {
      ok: false,
      refusal: `${cwd} is not a git repository root. \`up\` runs at the root of the repo the hub should coordinate — the directory that holds .git.`,
    }
  }
  let remote = ''
  try {
    remote = sh(cwd, { cmd: 'git', args: [] }, ['remote', 'get-url', 'origin'])
  } catch {
    remote = ''
  }
  if (remote === '') {
    return {
      ok: false,
      refusal:
        'this repo has no origin remote. Switchboard syncs every clone through origin, and the hub cannot point at this working clone itself — git refuses pushes to a checked-out branch. Create a host repo and `git remote add origin <url>`, then re-run `up`; or run the demo, which builds its own fixture origin.',
    }
  }
  // No --data-dir anywhere in `up`: the default derivation from the remote is the
  // one join-key/operator resolve by --repo, and a divergent dir would strand them.
  return { ok: true, remote, dataDir: path.join(homeDir, '.switchboard-hub', repoKeyFrom(remote)) }
}

/** What `up` records for its own --stop and second run — the demo's .demo-state.json
 *  pattern, kept under the hub's data dir because the repo itself is not ours to
 *  write into (a stray untracked file gets swept into a session's micro-commit). */
export type UpState = {
  hubPid: number
  hubUrl: string
  key: string
  remote: string
  /** Where the hub listens on this machine: hubUrl can be a public address. */
  port?: number
  /** What this start of the hub answers as `instance` on /healthz. */
  instance?: string
  // Hub 2.3.2 and older recorded neither of the last two.
}

export const UP_STATE_FILE = 'up-state.json'

/** 0600 like board.key itself: the state file carries the BOARD KEY. Mode applies
 *  only on creation, so an existing 0644 file from an older build is re-clamped. */
export function writeUpState(statePath: string, state: UpState): void {
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2), { mode: 0o600 })
  fs.chmodSync(statePath, 0o600)
}

export function readUpState(statePath: string): UpState | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8')) as Partial<UpState>
    const pid = parsed.hubPid
    // pid > 0 is load-bearing: kill(0)/kill(-1) signal process GROUPS, so a corrupt
    // or hand-edited record must never reach the SIGTERM in `--stop`.
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return null
    if (typeof parsed.hubUrl !== 'string' || parsed.hubUrl.length === 0) return null
    return {
      hubPid: pid,
      hubUrl: parsed.hubUrl,
      key: typeof parsed.key === 'string' ? parsed.key : '',
      remote: typeof parsed.remote === 'string' ? parsed.remote : '',
      ...(typeof parsed.port === 'number' ? { port: parsed.port } : {}),
      ...(typeof parsed.instance === 'string' && parsed.instance ? { instance: parsed.instance } : {}),
    }
  } catch {
    return null
  }
}

export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const startArgs = (remote: string, port: number | ''): string[] => ['start', '--repo', remote, '--port', String(port)]

/**
 * Whether the recorded pid is still the hub `up` started. A pid alone does not say: after
 * a reboot or a crash the system gives it to another program, and `--stop` would end that.
 *
 * The hub's own answer on /healthz settles it. No answer does not settle the opposite: a
 * hub that is still cloning, or one an older version recorded, cannot confirm an id. Those
 * are told by the command line `up` started them with. 'unknown' is a live process that
 * neither says anything about, where `ps` is missing for example; nobody may signal it.
 */
export async function recordedHub(
  state: UpState,
  read: (pid: number) => string | null = commandOf,
): Promise<'running' | 'gone' | 'unknown'> {
  if (!pidAlive(state.hubPid)) return 'gone'
  if (state.port !== undefined && state.instance !== undefined) {
    const answer = await fetch(`http://127.0.0.1:${state.port}/healthz`, { signal: AbortSignal.timeout(1500) })
      .then((r) => r.json() as Promise<{ instance?: unknown } | null>)
      .catch(() => null)
    if (answer?.instance === state.instance) return 'running'
  }
  const command = read(state.hubPid)
  if (!command) return pidAlive(state.hubPid) ? 'unknown' : 'gone'
  // The space ends the port, so that 7420 is not found in 74200.
  const started = startArgs(state.remote, state.port ?? '')
    .join(' ')
    .trimEnd()
  return `${command} `.includes(`${started} `) ? 'running' : 'gone'
}

/** The flags `up` forwards verbatim to `start` (default) or to the agent CLI's
 *  `init` (pass ['build','test']); everything else on the argv is up's own. */
export function passthroughArgs(
  argv: string[],
  names: readonly string[] = ['build', 'test', 'leases', 'public-url'],
): string[] {
  const out: string[] = []
  for (const name of names) {
    const i = argv.indexOf(`--${name}`)
    const v = i >= 0 ? argv[i + 1] : undefined
    if (v !== undefined && !v.startsWith('--')) out.push(`--${name}`, v)
  }
  return out
}

function readJoinKey(cwd: string, remote: string): string {
  try {
    const out = sh(cwd, selfSpawn(), ['join-key', '--repo', remote])
    return /join key:\s*([A-Za-z0-9_-]{16,})/.exec(out)?.[1] ?? ''
  } catch {
    return ''
  }
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]'])

/**
 * Where OTHER machines reach a hub that is at `base` on this one, or [] when nothing is
 * known to work. A --public-url is that answer already; a loopback address names whichever
 * machine reads it, so it is replaced by this machine's LAN addresses, as `start` prints.
 */
export function teammateUrls(base: string, lan: string[] = lanAddresses()): string[] {
  const url = new URL(base)
  if (!LOOPBACK.has(url.hostname)) return [base]
  return lan.map((address) => {
    url.hostname = address
    return url.origin
  })
}

/** What `up` prints once the hub answers. Pure, so what a person is told can be tested. */
export function upReport(args: {
  selfName: string
  base: string
  /** teammateUrls(base) */
  teammates: string[]
  remote: string
  boardKey: string
  joinKey: string
  logPath: string
}): string {
  const line = '─'.repeat(72)
  const [reach, ...others] = args.teammates
  const out = [`\n${line}\n  SWITCHBOARD IS UP — ${args.remote}\n${line}`]
  out.push(`\n  Board (view link):\n    ${args.base}/board#k=${args.boardKey}`)
  if (reach !== undefined && reach !== args.base)
    out.push(`  From another machine:\n    ${reach}/board#k=${args.boardKey}`)
  if (reach === undefined) {
    out.push(
      `\n  Teammates cannot reach this hub yet: this machine has no network address besides`,
      `  loopback. Start it with --public-url <url> (a tunnel, a Tailscale name, a proxy) to`,
      `  get a join line that works from another machine.`,
    )
  } else if (args.joinKey) {
    out.push(`\n  Teammates enrol their clones with:\n    switchboard join --hub ${reach} --key ${args.joinKey}`)
    if (others.length > 0) out.push(`  This machine also answers at: ${others.join(', ')}`)
    if (reach !== args.base) {
      out.push(`  That address works on this network and can change; --public-url <url> states a lasting one.`)
    }
  }
  if (!args.joinKey) {
    out.push(`\n  Teammates need the join key; this prints it:\n    ${args.selfName} join-key --repo ${args.remote}`)
  }
  out.push(`\n  Control link (session drawer, prompts, force-release) needs an operator token:`)
  out.push(`    ${args.selfName} operator add <name> --repo ${args.remote}\n`)
  out.push(`  Hub log:   ${args.logPath}`)
  out.push(`  Stop hub:  ${args.selfName} up --stop   (at this repo root)\n${line}\n`)
  return out.join('\n')
}

export async function upCommand(argv: string[], selfName: string): Promise<number> {
  const flag = (name: string, fallback: string): string => {
    const i = argv.indexOf(`--${name}`)
    const v = i >= 0 ? argv[i + 1] : undefined
    return v && !v.startsWith('--') ? v : fallback
  }
  const cwd = process.cwd()
  const target = resolveUpTarget(cwd)
  if (!target.ok) {
    console.error(target.refusal)
    return 1
  }
  const { remote, dataDir } = target
  const statePath = path.join(dataDir, UP_STATE_FILE)
  const logPath = path.join(dataDir, 'hub.log')

  const existing = readUpState(statePath)
  const found = existing === null ? 'gone' : await recordedHub(existing)
  if (existing !== null && found === 'unknown') {
    console.error(
      `cannot tell whether pid ${existing.hubPid} is this repo's hub: it does not answer as the hub, and its command line cannot be read. Nothing was stopped or started. If it is not the hub, delete ${statePath} and run this again; if it is, stop it yourself first.`,
    )
    return 1
  }
  // The pid is dead or somebody else's now, so the record says nothing any more.
  if (found === 'gone') fs.rmSync(statePath, { force: true })

  if (argv.includes('--stop')) {
    if (existing === null) {
      console.log('no running hub is recorded for this repo')
      return 0
    }
    if (found === 'gone') {
      console.log(`no hub is running for this repo: the recorded one (pid ${existing.hubPid}) has ended`)
      return 0
    }
    try {
      process.kill(existing.hubPid, 'SIGTERM')
      console.log(`stopped hub pid ${existing.hubPid}`)
    } catch {
      console.log(`the recorded hub (pid ${existing.hubPid}) was already gone`)
    }
    fs.rmSync(statePath, { force: true })
    return 0
  }

  const port = Number(flag('port', '7420'))
  const publicBase = flag('public-url', '').replace(/\/+$/, '')
  const localUrl = `http://127.0.0.1:${port}`
  const base = publicBase || localUrl

  // Idempotence: a hub this command already started and still alive is a success to
  // restate, not a failure — re-running `up` is how people find their links again.
  if (existing !== null && found === 'running') {
    console.log(`a hub for this repo is already running (pid ${existing.hubPid})`)
    // A record with no key is a run interrupted between spawn and banner; the banner
    // exists by now and says where the key is — read it back and repair the record.
    let boardKey = existing.key
    if (boardKey === '') {
      const waited = await waitForBoardKey(logPath)
      if (waited.ok) {
        boardKey = waited.key
        writeUpState(statePath, { ...existing, key: boardKey })
      }
    }
    console.log(
      upReport({
        selfName,
        base: existing.hubUrl,
        teammates: teammateUrls(existing.hubUrl),
        remote,
        boardKey,
        joinKey: readJoinKey(cwd, remote),
        logPath,
      }),
    )
    return 0
  }

  // A hub can be listening with no state file recording it — started by hand with
  // `start`, or the file was deleted. Spawning anyway would fail after truncating the
  // RUNNING hub's own log ('w' below) and waiting 40s on output that never comes.
  const answering = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(1500) })
    .then((r) => r.ok)
    .catch(() => false)
  if (answering) {
    console.error(
      `something already answers on :${port} — if it is this repo's hub, its banner (or \`${selfName} join-key --repo ${remote}\`) has the links; a different --port starts a second hub.`,
    )
    return 1
  }

  const self = selfSpawn()
  const cli = agentCli()

  // ---------------------------------------------------------------------- hub
  ensurePrivateDir(dataDir)
  // 'w', not 'a': the data dir persists across runs, and a stale banner (or a stale
  // `fatal`) from an earlier boot would answer the wait below for the new process.
  // 0600 like every other file beside it, and the mode argument only applies on
  // creation, so an older 0644 file is re-clamped.
  const hubLog = fs.openSync(logPath, 'w', 0o600)
  fs.chmodSync(logPath, 0o600)
  const stdio: Array<'ignore' | number> = ['ignore', hubLog, hubLog]
  const instance = crypto.randomUUID()
  const hub = spawn(self.cmd, [...self.args, ...startArgs(remote, port), ...passthroughArgs(argv)], {
    stdio,
    detached: true,
    env: { ...process.env, [SAVED_LOG_ENV]: '1', [INSTANCE_ENV]: instance },
  })
  hub.unref()

  // Recorded the moment it exists: a wait that fails (timeout, fatal, Ctrl-C between
  // here and success) must leave `up --stop` able to find the pid, never an orphaned
  // hub no state file names. The key is filled in once the banner states it.
  if (typeof hub.pid === 'number' && hub.pid > 0) {
    writeUpState(statePath, { hubPid: hub.pid, hubUrl: base, key: '', remote, port, instance })
  }

  const waited = await waitForBoardKey(logPath)
  if (!waited.ok) {
    if (waited.fatalTail !== undefined) console.error(waited.fatalTail)
    console.error(`the hub did not come up; see ${logPath}`)
    // The failed spawn is reaped here, not left running unrecorded: SIGTERM lands on
    // the pid the state file just recorded, and the record goes with it.
    if (typeof hub.pid === 'number' && hub.pid > 0) {
      try {
        process.kill(hub.pid, 'SIGTERM')
      } catch {
        // already gone
      }
    }
    fs.rmSync(statePath, { force: true })
    return 1
  }
  const boardKey = waited.key

  // The join key exists only once the hub has started; the enrolment below and the
  // printed join line both use it.
  const joinKey = readJoinKey(cwd, remote)
  if (!joinKey)
    console.error(`  ! could not read the hub join key; \`${selfName} join-key --repo ${remote}\` prints it`)

  // ------------------------------------------------------------- enrol this clone
  // A clone whose repo already carries the committed hook config only needs to join;
  // a bare one gets init, which writes that config and joins in the same pass. init's
  // --hub is baked into the COMMITTED config every teammate inherits, so it is an address
  // teammates can reach; loopback goes in only when this machine has no other.
  const teammates = teammateUrls(base)
  const hasConfig = fs.existsSync(path.join(cwd, '.switchboard', 'config.json'))
  let enrolFailed: string | null = null
  try {
    // The key rides an env var the cli reads as --key's fallback, never argv: an
    // argument is visible to every local user in `ps` for the child's lifetime.
    const keyEnv = joinKey ? { SWITCHBOARD_JOIN_KEY: joinKey } : undefined
    if (hasConfig) {
      sh(cwd, cli, ['join', '--hub', localUrl], keyEnv)
    } else {
      sh(cwd, cli, ['init', '--hub', teammates[0] ?? base, ...passthroughArgs(argv, ['build', 'test'])], keyEnv)
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    enrolFailed = detail.slice(0, 300)
  }

  if (typeof hub.pid === 'number' && hub.pid > 0) {
    writeUpState(statePath, { hubPid: hub.pid, hubUrl: base, key: boardKey, remote, port, instance })
  }

  // -------------------------------------------------------------------- report
  console.log(upReport({ selfName, base, teammates, remote, boardKey, joinKey, logPath }))
  if (enrolFailed !== null) {
    console.error(`  ! this clone could not enrol (${cli.cmd} ${cli.args.join(' ')}): ${enrolFailed}`)
    console.error(
      `  ! the hub is up regardless; enrol by hand with: switchboard ${hasConfig ? 'join' : 'init'} --hub ${localUrl}${joinKey ? ` --key ${joinKey}` : ''}`,
    )
  } else if (!hasConfig) {
    console.log(`  The hook config was written into this clone — commit .claude/settings.json, .mcp.json,`)
    console.log(`  .switchboard/config.json, .switchboard/hook.mjs, CLAUDE.md and .gitignore so teammates inherit it.`)
    if (teammates.length === 0) {
      console.log(`  Before committing: .switchboard/config.json names ${base}, which is only this machine.`)
    }
  }
  return 0
}
