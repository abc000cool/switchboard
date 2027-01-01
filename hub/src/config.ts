// Hub configuration: flags > env > defaults. One hub process serves one team+repo.

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DEFAULT_GIT_MERGE_TIMEOUT_MS, DEFAULT_GIT_NETWORK_TIMEOUT_MS, DEFAULT_GIT_TIMEOUT_MS } from './sync/git.ts'
import { numberProblem } from './options.ts'
import { HUB_DB_FILE } from './storage.ts'
import { ensurePrivateDir } from './private-files.ts'
import type { LeaseMode } from './types.ts'

/**
 * Load KEY=VALUE lines from an env file into process.env, without a dependency and
 * without ever throwing. Real environment variables always win, so an exported key
 * overrides the file. Model keys are the reason this exists: they must never be
 * committed, and `hub/.env` is gitignored.
 *
 * Looked for at SWITCHBOARD_ENV_FILE, else `.env` in the working directory.
 */
export function loadEnvFile(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): string | null {
  const candidate = env.SWITCHBOARD_ENV_FILE ?? path.join(cwd, '.env')
  let raw: string
  try {
    if (!fs.existsSync(candidate)) return null
    raw = fs.readFileSync(candidate, 'utf8')
  } catch {
    return null
  }
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    const key = trimmed
      .slice(0, eq)
      .trim()
      .replace(/^export\s+/, '')
    if (!key || key in env) continue // an exported variable outranks the file
    let value = trimmed.slice(eq + 1).trim()
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1)
    }
    env[key] = value
  }
  return candidate
}

export type HubConfig = {
  port: number
  /** Git remote URL (or local path) of the team repo the hub coordinates. */
  remote: string
  baseBranch: string
  liveBranch: string
  buildCmd?: string
  testCmd?: string
  gateTimeoutMs: number
  /** Ceiling for local git plumbing (rev-parse, ls-tree, diff, checkout). */
  gitTimeoutMs: number
  /** Ceiling for the network verbs (clone, fetch, push) — a cold monorepo is not a 20s job. */
  gitNetworkTimeoutMs: number
  /** Ceiling for merge and revert, which read and rewrite the whole tree. */
  gitMergeTimeoutMs: number
  repoKey: string
  dataDir: string
  /**
   * The conductor (conductor.ts): when on, the hub dispatches open tasks to sessions
   * that reach a turn boundary with nothing in flight, over the same queued-prompt
   * channel operators use. Off by default — a hub that never asked for orchestration
   * must never see a hub-authored prompt. The flag constructs the subsystem; the
   * control tier can pause/resume a constructed conductor live.
   */
  conductor: boolean
  /**
   * The board's replay endpoint (http/replay.ts): control-tier reads of the room's
   * history rebuilt as of a timestamp. On by default because it is read-only and
   * operator-gated; `--replay off` removes the route entirely.
   */
  replayEnabled: boolean
  /**
   * Room-event webhook (webhook.ts): absent = off. Present, the hub POSTs small
   * factual texts (task done, merge landed, gate red, contract proposed, denial)
   * to this URL, fire-and-forget — a dead webhook never touches the hub's paths.
   */
  webhookUrl?: string
  /**
   * The address teammates actually reach this hub at, when the LAN guess is wrong —
   * a Tailscale MagicDNS name, a reverse proxy, a tunnel (docs/OPERATIONS.md
   * §Remote teams). Only PRINTING changes: the board link and the join line state
   * this base instead of a LAN address the reader may not be on. The hub still
   * binds config.port on every interface; nothing routes differently.
   */
  publicUrl?: string
  /** Legacy JSONL WAL: the runtime-too-old fallback and the one-time import source (storage.ts). */
  walPath: string
  /** The SQLite event log + snapshots — the production store (SAAS_UPGRADE §1). */
  dbPath: string
  /** Path to the enrolment secret, created at startup so init can find it. */
  joinKeyFile: string
  clonePath: string
  boardKey: string
  /** HMAC secret behind per-session MCP keys (identity.ts). Never leaves the process. */
  sessionSecret: string
  /**
   * docs/AUTH.md §Compatibility: accept a pre-enrolment `machineToken` once and
   * exchange it for a clone token. Convenient, and exactly as trustworthy as the hub
   * was before the hook surface authenticated — a hub that ran exposed may hold planted
   * machineToken records, and `--no-legacy-upgrade` refuses the lot.
   */
  legacyCloneUpgrade: boolean
  /**
   * The escalation ladder (types.ts LeaseMode). 'advisory' is the default: three
   * controlled trials showed pre-emptive file-level denial cost ~4x wall-clock and
   * dollars and refused only work that merged cleanly under git, so a cross-clone
   * overlap is allowed and adjudicated, and a deny needs evidence — an incompatible
   * verdict or a recent merge conflict on the path. 'strict' (--leases strict /
   * SWITCHBOARD_LEASES=strict) preserves pre-emptive denial. The startup banner
   * states the active mode either way: a guarantee that can silently evaporate must
   * be stated.
   */
  leases: LeaseMode
  /**
   * Auto-settle contract proposals whose only change is added OPTIONAL members
   * (contracts/lifecycle.ts). On by default — the ceremony it removes was measured as
   * pure turn burn — and `--auto-agree off` / SWITCHBOARD_AUTO_AGREE=off restores the
   * full negotiation for teams that want every shape change windowed.
   */
  autoAgreeAdditive: boolean
  /**
   * Land a departed session's unmerged branch at its clean SessionEnd (sync/reap.ts
   * nudge) instead of only after the timed REAP_AFTER_MS window. On by default: a
   * SessionEnd is the platform stating the session is over, not silence to be measured,
   * and in the trial the timed window held stranded work for ten minutes that the same
   * gated, ledgered reap lands in seconds. `--land-on-session-end off` /
   * SWITCHBOARD_LAND_ON_SESSION_END=off restores the timed window as the only trigger;
   * crash-shaped departures (no SessionEnd) use the timed window either way.
   */
  landOnSessionEnd: boolean
}

/** The gate commands in run order — empty means neither --build nor --test was given. */
export function gateCommands(config: Pick<HubConfig, 'buildCmd' | 'testCmd'>): string[] {
  return [config.buildCmd, config.testCmd].filter((c): c is string => !!c && c.trim().length > 0)
}

/** Non-internal IPv4 addresses, so a printed URL is one another machine can use. */
export function lanAddresses(): string[] {
  const out: string[] = []
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const e of entries ?? []) {
      if (e.family === 'IPv4' && !e.internal) out.push(e.address)
    }
  }
  return out
}

/** Quoted for a shell unless it is already a bare word one would pass through unchanged. */
export function shellArg(value: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`
}

function onPath(name: string, pathEnv: string): boolean {
  for (const dir of pathEnv.split(path.delimiter)) {
    if (dir.length === 0) continue
    try {
      fs.accessSync(path.join(dir, name), fs.constants.X_OK)
      return true
    } catch {
      continue
    }
  }
  return false
}

/**
 * How to invoke this hub's own subcommands (`join-key`, `operator add`) from where it
 * stands, as a command prefix.
 *
 * `switchboard-hub` is the package's bin name and its target `hub/dist/` is gitignored,
 * so in a fresh clone that name resolves to nothing — printing it hands the teammate who
 * needs the join key a command that cannot run. Resolution, most-runnable first:
 *   0. `npx switchboard-hub` when npx is what ran this: npx puts its own cache on PATH
 *      for the child alone, so the bare name resolves in here and nowhere in the shell
 *      the printed command is pasted into,
 *   1. a real `switchboard-hub` on PATH (the package was built and linked),
 *   2. `npx tsx <entry>` from the package whose node_modules holds the tsx loader this
 *      process was launched with — the `cd` is what makes that npx resolve offline,
 *   3. this process's own argv verbatim, which covers the built bundle run by path.
 */
export function selfInvocation(
  argv: string[] = process.argv,
  execArgv: string[] = process.execArgv,
  pathEnv: string = process.env.PATH ?? '',
): string {
  const script = argv[1]
  if (script?.split(path.sep).includes('_npx')) return 'npx switchboard-hub'
  if (onPath('switchboard-hub', pathEnv)) return 'switchboard-hub'
  if (!script) return 'switchboard-hub'
  const loader = execArgv.find((a) => a.includes('/node_modules/tsx/'))
  // The loader reaches execArgv either as its own token (`--import <url>`) or fused to
  // its flag (`--import=<url>`); both are valid ways to start this process, and only the
  // fused form leaves the flag in the string. Stripping it is what stops the banner
  // printing `cd --import=file:///…`, which is the very failure this function exists to
  // avoid. The absolute-path check is what keeps a shape neither form produces from
  // reaching the banner as a plausible-looking directory.
  const loaderPath = loader?.replace(/^--[A-Za-z][\w-]*=/, '').replace(/^file:\/\//, '')
  const pkgDir = loaderPath?.startsWith('/') ? loaderPath.split('/node_modules/')[0] : undefined
  if (pkgDir) {
    const rel = path.relative(pkgDir, script)
    const entry = rel.length > 0 && !rel.startsWith('..') ? rel : script
    return `cd ${shellArg(pkgDir)} && npx tsx ${shellArg(entry)}`
  }
  return [argv[0] ?? 'node', ...execArgv, script].map(shellArg).join(' ')
}

function flagValue(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name)
  if (i === -1 || i + 1 >= argv.length) return undefined
  const v = argv[i + 1]
  return v && !v.startsWith('--') ? v : undefined
}

export function repoKeyFrom(remote: string): string {
  const base = remote.replace(/\/+$/, '').split('/').pop() ?? 'repo'
  const name = base.replace(/\.git$/, '').replace(/[^a-zA-Z0-9_-]/g, '-')
  const hash = crypto.createHash('sha256').update(remote).digest('hex').slice(0, 8)
  return `${name}-${hash}`
}

/**
 * A secret that survives restarts, kept at <data-dir>/<file> with mode 0600.
 *
 * A BLANK file counts as absent and is regenerated. An interrupted first write, a
 * full disk, a restored backup or an operator `: > board.key` all leave a zero-byte
 * file, and an empty key is not a weak key — it is the absence of a check at every
 * call site that compares against it. Regenerating costs a stale projector URL;
 * keeping the blank costs the gate.
 */
/**
 * Create the join key if it is absent and return its path. The VALUE is not held in
 * config: clones.ts re-reads the file on every enrolment so `join-key --rotate` lands
 * on a running hub. Creating it here is what lets `switchboard init` on the hub
 * machine enrol the first clone without anyone typing a key.
 */
export function ensureJoinKeyFile(dataDir: string): string {
  loadOrCreateSecret(dataDir, 'join.key')
  return path.join(dataDir, 'join.key')
}

export function loadOrCreateSecret(dataDir: string, file: string): string {
  const keyPath = path.join(dataDir, file)
  if (fs.existsSync(keyPath)) {
    let existing = ''
    try {
      existing = fs.readFileSync(keyPath, 'utf8').trim()
    } catch {
      existing = ''
    }
    if (existing.length > 0) return existing
  }
  const key = crypto.randomBytes(18).toString('base64url')
  ensurePrivateDir(dataDir)
  fs.writeFileSync(keyPath, key + '\n', { mode: 0o600 })
  return key
}

/**
 * A port or a limit from a flag, then an env var, else the default. A value that is not a
 * number is refused: `--gate-timeout-ms 5m` used to stop every gate after about 1 ms.
 */
function numberValue(argv: string[], flag: string, envName: string | null, fallback: number): number {
  const fromFlag = flagValue(argv, flag)
  const raw = fromFlag ?? (envName === null ? undefined : process.env[envName])
  if (raw === undefined || raw.trim() === '') return fallback
  const problem = numberProblem(flag, raw, fromFlag === undefined ? (envName ?? flag) : flag)
  if (problem) throw new Error(problem)
  return Number(raw)
}

/** Why the hub could not listen, in one line: a port somebody else has is the common case. */
export function listenProblem(err: NodeJS.ErrnoException, port: number): string {
  if (err.code === 'EADDRINUSE') return `port ${port} is already in use. --port <n> picks another one.`
  if (err.code === 'EACCES') return `this user is not allowed to open port ${port}. --port <n> picks another one.`
  return `cannot listen on port ${port}: ${err.message}`
}

/**
 * Normalize a --public-url value, or refuse it loudly. A mistyped scheme would not
 * fail anything at startup — it would print unreachable board links and bake a dead
 * URL into every clone that runs `switchboard init --hub <it>`, which is a far more
 * confusing failure than this error. Undefined stays undefined: the flag is optional.
 */
export function normalizePublicUrl(raw: string | undefined): string | undefined {
  const value = raw?.trim()
  if (value === undefined || value === '') return undefined
  if (!/^https?:\/\/[^\s/]+/.test(value)) {
    throw new Error(
      `--public-url must be a full http(s) base URL teammates can reach, e.g. https://hub.example.com or http://hub.tailnet-name.ts.net:7420 (got "${raw}")`,
    )
  }
  return value.replace(/\/+$/, '')
}

/** Same posture as --public-url: a mistyped webhook fails the start, not every delivery. */
export function normalizeWebhookUrl(raw: string | undefined): string | undefined {
  const value = raw?.trim()
  if (value === undefined || value === '') return undefined
  // The URL constructor is the validator — a regex passes shapes ('http://foo:99999',
  // 'http://[') that `new URL` inside createWebhook would then throw on, turning a
  // config typo into a stack trace out of start() instead of this sentence.
  try {
    const parsed = new URL(value)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('scheme')
  } catch {
    throw new Error(`--webhook must be a full http(s) URL (got "${raw}")`)
  }
  return value
}

export function loadConfig(argv: string[]): HubConfig {
  const remote = flagValue(argv, '--repo') ?? process.env.SWITCHBOARD_REPO
  if (!remote) {
    throw new Error(
      `A repo is required: ${selfInvocation()} start --repo <git-url-or-path> [--base main] [--port 7420] [--build "npm run build"] [--test "npm test"]`,
    )
  }
  // Read first: a bad number stops the start before it has made a folder or a key.
  const numbers = {
    port: numberValue(argv, '--port', 'SWITCHBOARD_PORT', 7420),
    gateTimeoutMs: numberValue(argv, '--gate-timeout-ms', null, 5 * 60_000),
    // The git ceilings are configuration, not constants: a 20s cap that covers the
    // clone makes a large monorepo or a cold uplink a fatal startup, and a 20s cap
    // over the live-branch push turns every task-boundary sync into an error that
    // retains the lease. Both are tunable, and the network verbs default high.
    gitTimeoutMs: numberValue(argv, '--git-timeout-ms', 'SWITCHBOARD_GIT_TIMEOUT_MS', DEFAULT_GIT_TIMEOUT_MS),
    gitNetworkTimeoutMs: numberValue(
      argv,
      '--git-network-timeout-ms',
      'SWITCHBOARD_GIT_NETWORK_TIMEOUT_MS',
      DEFAULT_GIT_NETWORK_TIMEOUT_MS,
    ),
    gitMergeTimeoutMs: numberValue(
      argv,
      '--git-merge-timeout-ms',
      'SWITCHBOARD_GIT_MERGE_TIMEOUT_MS',
      DEFAULT_GIT_MERGE_TIMEOUT_MS,
    ),
  }
  const repoKey = repoKeyFrom(remote)
  const dataDir =
    flagValue(argv, '--data-dir') ??
    process.env.SWITCHBOARD_DATA_DIR ??
    path.join(os.homedir(), '.switchboard-hub', repoKey)
  ensurePrivateDir(dataDir)
  return {
    ...numbers,
    remote,
    baseBranch: flagValue(argv, '--base') ?? 'main',
    liveBranch: flagValue(argv, '--live') ?? 'switchboard/live',
    buildCmd: flagValue(argv, '--build') ?? process.env.SWITCHBOARD_BUILD_CMD,
    testCmd: flagValue(argv, '--test') ?? process.env.SWITCHBOARD_TEST_CMD,
    repoKey,
    dataDir,
    publicUrl: normalizePublicUrl(flagValue(argv, '--public-url') ?? process.env.SWITCHBOARD_PUBLIC_URL),
    walPath: path.join(dataDir, 'wal.jsonl'),
    dbPath: path.join(dataDir, HUB_DB_FILE),
    clonePath: path.join(dataDir, 'repo'),
    boardKey: loadOrCreateSecret(dataDir, 'board.key'),
    sessionSecret: loadOrCreateSecret(dataDir, 'session.key'),
    joinKeyFile: ensureJoinKeyFile(dataDir),
    // The join key's VALUE is deliberately not read here — clones.ts re-reads it from
    // disk on every enrolment so `join-key --rotate` lands on a running hub. But the
    // file is created now, because `switchboard init` on the hub machine looks for it
    // to enrol the first clone without anyone typing a key, and a hub that never wrote
    // one turned that documented path into a confusing refusal.
    legacyCloneUpgrade: !argv.includes('--no-legacy-upgrade') && process.env.SWITCHBOARD_NO_LEGACY_UPGRADE !== '1',
    // 'strict' is the only value that opts in; anything else — including a typo — is
    // the advisory default rather than a third mode. The banner states the resolved
    // mode at every start, which is where a mistyped flag becomes visible.
    leases: (flagValue(argv, '--leases') ?? process.env.SWITCHBOARD_LEASES) === 'strict' ? 'strict' : 'advisory',
    // 'on' is the only value that opts in — same shape as the leases flag: a typo is
    // the safe default (off), and the banner states the resolved mode.
    conductor: (flagValue(argv, '--conductor') ?? process.env.SWITCHBOARD_CONDUCTOR) === 'on',
    replayEnabled: (flagValue(argv, '--replay') ?? process.env.SWITCHBOARD_REPLAY ?? 'on') !== 'off',
    webhookUrl: normalizeWebhookUrl(flagValue(argv, '--webhook') ?? process.env.SWITCHBOARD_WEBHOOK),
    autoAgreeAdditive: (flagValue(argv, '--auto-agree') ?? process.env.SWITCHBOARD_AUTO_AGREE ?? 'on') !== 'off',
    landOnSessionEnd:
      (flagValue(argv, '--land-on-session-end') ?? process.env.SWITCHBOARD_LAND_ON_SESSION_END ?? 'on') !== 'off',
  }
}

/**
 * Set by `up` and `demo`, which send the hub's output to a file: people attach that file to
 * bug reports, and the board key in it opens the board to whoever reads them. Both print the
 * full link in the terminal instead.
 */
export const SAVED_LOG_ENV = 'SWITCHBOARD_LOG_IS_SAVED'

/**
 * Set by `up` to an id it made for this one start and wrote in its state file. /healthz
 * returns it, which is how a later `up` tells that hub from anything else on its port.
 */
export const INSTANCE_ENV = 'SWITCHBOARD_HUB_INSTANCE'

/** The banner's lines about the board: where it is, and its key or where the key is kept. */
export function boardLinkLines(args: {
  port: number
  publicUrl?: string | undefined
  boardKey: string
  dataDir: string
  lan: string[]
  saved: boolean
}): string[] {
  const board = args.saved ? '/board' : `/board#k=${args.boardKey}`
  const local = `http://localhost:${args.port}${board}`
  const lines =
    args.publicUrl !== undefined
      ? [`board: ${args.publicUrl}${board}`, `  on this machine: ${local}`]
      : [`board: ${local}`, ...args.lan.map((a) => `  from another machine: http://${a}:${args.port}${board}`)]
  if (args.saved) lines.push(`board key: left out of this log, kept in ${path.join(args.dataDir, 'board.key')}`)
  return lines
}
