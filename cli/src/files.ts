// Reading/writing the .switchboard/* files. Everything here is best-effort:
// missing or corrupt files return null so the hook tiers fail open.

import {
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'

import type { TranscriptDetail } from './transcript.ts'
import type { LeaseSnapshot } from './wire.ts'

/** Committed, public-repo safe — carries no secrets. */
export type SwitchboardConfig = {
  hubUrl: string
  repoKey: string
  baseBranch: string
  liveBranch: string
  buildCmd: string
  testCmd: string
  /**
   * `false` disables transcript projection entirely (docs/MULTIPLAYER.md §2 opt-out).
   * Read through transcriptsEnabled — this file is hand-edited JSON, so `"false"`,
   * `0` and `null` all reach this field, and only `true` or absence keeps it on.
   */
  transcripts?: boolean
  /**
   * How much of a tool use reaches the board (docs/MULTIPLAYER.md §2 addendum).
   * `"summary"` (the default, and what any unrecognised value means) sends the
   * tool's name and target; `"verbose"` adds a capped excerpt of its result.
   * Read through readTranscriptDetail — this file is hand-edited JSON and the
   * type says nothing about what is actually in it.
   */
  transcriptDetail?: TranscriptDetail
  /**
   * `false` stops a session start from bringing up this clone's resident resumer
   * (`switchboard serve`, serve.ts). The daemon is what lets the board wake a
   * session that has ended, so the opt-out is the repo saying it does not want a
   * process that outlives its sessions. Default on.
   */
  resume?: boolean
}

/**
 * Gitignored per-clone state, written 0600 — it is the only file in the repo that
 * holds a credential. Nothing here leaves the machine except toward the hub.
 */
export type LocalState = {
  cloneId: string
  machineToken: string
  /**
   * The clone token (docs/AUTH.md): the durable credential every /v1/hooks/*
   * request presents as `Authorization: Bearer`. Written by `switchboard join`,
   * or by the hub upgrading a legacy machineToken in place on first contact.
   * Absent means this clone never enrolled — it is ungated and invisible, which
   * the SessionStart hook states.
   */
  cloneToken?: string
  /**
   * The hub this clone joined, when that is not the one the committed config.json
   * names (`switchboard join --hub <other>`). readConfig applies it. It lives here
   * because config.json is shared: writing it there would move every teammate.
   */
  hubUrl?: string
  lastSessionId?: string
  baseSha?: string
  mcpRegistered?: boolean
  /** Which harness registered the last session (hookmain `--agent`); a
   *  re-registration restates it rather than defaulting back to claude-code. */
  agentKind?: string
  /** The platform transcript JSONL for the last session, tailed by transcript pump passes. */
  transcriptPath?: string
  /**
   * Last hub-acknowledged tail position. Every pump pass resumes here and,
   * because seq assignment is deterministic over (acked state, file bytes),
   * regenerates identical seqs for anything re-tailed — the hub can drop what
   * it already holds instead of duplicating turns.
   */
  transcriptTail?: { sessionId: string; offset: number; seq: number }
}

/** L1 lease-snapshot cache; older than CACHE_MAX_AGE_MS it is untrustworthy and ignored. */
export type L1Cache = {
  fetchedAt: number
  leases: LeaseSnapshot
}

export function switchboardDir(root: string): string {
  return path.join(root, '.switchboard')
}

/**
 * Marker line in the .git/hooks/pre-commit file the session-start hook installs.
 * Install (hookmain) and removal (uninstall) both key on it, so a pre-commit
 * hook that belongs to somebody else is never overwritten or deleted.
 */
export const PRE_COMMIT_MARKER = '# installed by switchboard (L2 lease guard)'

export function readJsonFile<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T
  } catch {
    return null
  }
}

/**
 * Copy a config file next to itself before it is rewritten, and say so. An earlier
 * copy is never replaced: it can be the only original left, when init was stopped
 * halfway through a write or two of them ran at once. The copy is 0600 and ignored
 * by git (init.ts GITIGNORE_LINES): one of settings.local.json can hold the clone token.
 */
export function backUp(file: string, why: string): void {
  let backupFile = `${file}.switchboard-backup`
  for (let n = 2; ; n++) {
    try {
      copyFileSync(file, backupFile, constants.COPYFILE_EXCL)
      break
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
      backupFile = `${file}.${n}.switchboard-backup`
    }
  }
  try {
    chmodSync(backupFile, 0o600)
  } catch {
    // no POSIX modes here (Windows, some network mounts)
  }
  console.log(`${file} ${why}; the original was saved to ${backupFile} before it was rewritten.`)
}

/**
 * Read a config file that is about to be merged into and written back. null means
 * there is nothing to merge: the file is missing, or it does not parse (a comment,
 * a trailing comma) and has been backed up, because the write that follows replaces it.
 */
export function readJsonToMerge<T>(file: string): T | null {
  const existing = readJsonFile<T>(file)
  if (existing === null && existsSync(file)) backUp(file, 'is not parseable JSON')
  return existing
}

export function writeJsonFile(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n')
}

export function configPath(root: string): string {
  return path.join(switchboardDir(root), 'config.json')
}

export function hookPath(root: string): string {
  return path.join(switchboardDir(root), 'hook.mjs')
}

/** Machine-local Claude Code settings — where join records the clone-token env var
 *  the committed .mcp.json header template expands (settings.ts mergeLocalSettings).
 *  Gitignored by init alongside .switchboard/local.json: it carries the same secret. */
export function localSettingsPath(root: string): string {
  return path.join(root, '.claude', 'settings.local.json')
}

export function localPath(root: string): string {
  return path.join(switchboardDir(root), 'local.json')
}

export function cachePath(root: string): string {
  return path.join(switchboardDir(root), 'cache.json')
}

export function heartbeatPidPath(root: string): string {
  return path.join(switchboardDir(root), 'heartbeat.pid')
}

export function bgSyncPidPath(root: string): string {
  return path.join(switchboardDir(root), 'bgsync.pid')
}

/**
 * The resident resumer daemon's pidfile (`switchboard serve`, serve.ts). One per
 * clone, matched by `.switchboard/*.pid` in the .gitignore init writes.
 */
export function servePidPath(root: string): string {
  return path.join(switchboardDir(root), 'serve.pid')
}

/** Serializes transcript pump passes; holds the running pump's pid (hookmain.ts). */
export function transcriptLockPath(root: string): string {
  return path.join(switchboardDir(root), 'transcript.lock')
}

/** How config.json is named in messages: the path a person in the repo root can act on. */
export const CONFIG_DISPLAY_PATH = '.switchboard/config.json'

/** How hook.mjs is named in messages, like CONFIG_DISPLAY_PATH. */
export const HOOK_DISPLAY_PATH = '.switchboard/hook.mjs'

/**
 * The committed setup files a clone joins WITH, named for messages, or [] when
 * both are there. config.json says where the hub is; hook.mjs is what a session
 * actually runs. Either one missing means the setup commit has not reached this
 * clone (never pushed, or not pulled yet), and enrolment would mint a token no
 * session ever presents: join checks this before anything is sent or written.
 * init writes both before it joins, so the first clone is unaffected.
 */
export function missingSetupFiles(root: string): string[] {
  const missing: string[] = []
  if (!existsSync(configPath(root))) missing.push(CONFIG_DISPLAY_PATH)
  if (!existsSync(hookPath(root))) missing.push(HOOK_DISPLAY_PATH)
  return missing
}

/**
 * What is in the committed config.json, told apart. readConfig returns null
 * for both a missing file and a broken one, which is what the hooks want
 * (fail open, say nothing) and what the commands must not do: a repo whose
 * committed config.json does not parse is initialized, and saying otherwise
 * sends the operator to `init`, which would not fix the file either. A
 * parsed value that is not an object counts as invalid, matching what
 * runInit already refuses ("is not a valid JSON object"). Callers that
 * need the config itself still use readConfig: it applies this clone's
 * hub override from local.json, which this state deliberately does not.
 */
export type ConfigState =
  { kind: 'missing' } | { kind: 'ok'; config: SwitchboardConfig } | { kind: 'invalid'; path: string }

export function readConfigState(root: string): ConfigState {
  const file = configPath(root)
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return { kind: 'missing' }
  }
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { kind: 'invalid', path: file }
    return { kind: 'ok', config: parsed as SwitchboardConfig }
  } catch {
    return { kind: 'invalid', path: file }
  }
}

/** The one line every command prints for a broken config.json before exiting 1. */
export function invalidConfigMessage(): string {
  return `${CONFIG_DISPLAY_PATH} is not valid JSON. Fix the file and try again.`
}

/** config.json exactly as committed, without this clone's hub override. */
export function readCommittedConfig(root: string): SwitchboardConfig | null {
  return readJsonFile<SwitchboardConfig>(configPath(root))
}

/** The config this clone runs on: the committed one, with the hub it joined if that differs. */
export function readConfig(root: string): SwitchboardConfig | null {
  const config = readCommittedConfig(root)
  const hubUrl = config === null ? undefined : readLocal(root)?.hubUrl
  return config !== null && typeof hubUrl === 'string' && hubUrl.length > 0 ? { ...config, hubUrl } : config
}

export function readLocal(root: string): LocalState | null {
  return readJsonFile<LocalState>(localPath(root))
}

/**
 * 0600 on every write, not just creation: `mode` in writeFileSync applies only
 * when the file is created, so a local.json that predates the clone token (mode
 * 0644 from writeJsonFile) is tightened the first time anything touches it.
 * chmod failures are swallowed — a filesystem without POSIX modes must not stop
 * a hook.
 *
 * Written to a temporary file and renamed into place: hooks and daemons read this
 * file while another process writes it, and a reader that catches a half-written
 * file takes the clone for unenrolled. The temporary file holds the token too, so
 * its name ends in .pid, which every .gitignore init has written already covers.
 */
export function writeLocal(root: string, state: LocalState): void {
  const file = localPath(root)
  mkdirSync(path.dirname(file), { recursive: true })
  writePrivate(file, JSON.stringify(state, null, 2) + '\n')
}

/** The write that writeLocal describes: 0600, in one step. The folder must exist. */
export function writePrivate(file: string, text: string): void {
  const temp = `${file}.${process.pid}.pid`
  try {
    writeFileSync(temp, text, { mode: 0o600 })
    renameSync(temp, file)
  } catch {
    // Windows refuses to replace a file another process has open.
    rmSync(temp, { force: true })
    writeFileSync(file, text, { mode: 0o600 })
  }
  try {
    chmodSync(file, 0o600)
  } catch {
    // no POSIX modes here (Windows, some network mounts)
  }
}

/**
 * Same posture as writeLocal, for .claude/settings.local.json: since join records
 * the clone token in its env map (enroll.ts), the file carries the same secret as
 * local.json and gets the same 0600 — knowing that Claude Code, which also writes
 * this file, may loosen the mode again on its own saves. The token's real
 * protections are the gitignore entry and per-session revocation (epoch bump),
 * not the mode bit; this just refuses to be the sloppier of the two copies.
 */
export function writeLocalSettings(root: string, value: unknown): void {
  const file = localSettingsPath(root)
  writeJsonFile(file, value)
  try {
    chmodSync(file, 0o600)
  } catch {
    // no POSIX modes here (Windows, some network mounts)
  }
}

export function readCache(root: string): L1Cache | null {
  return readJsonFile<L1Cache>(cachePath(root))
}

export function writeCache(root: string, cache: L1Cache): void {
  writeJsonFile(cachePath(root), cache)
}
