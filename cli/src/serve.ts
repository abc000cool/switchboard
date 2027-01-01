// `switchboard serve` — the per-clone resident resumer (docs/MULTIPLAYER.md §3).
//
// Every other delivery path for an operator's prompt rides a hook of a LIVE
// session: the Stop hook's block reason at a turn boundary, or the next hook's
// additionalContext mid-turn. A session that has ended fires no hooks at all, so
// the board could state the end and print `claude --resume` for a human to run by
// hand, and nothing more. This daemon is the process that runs it.
//
// It outlives every session in its clone. One resident process per clone,
// registered with the hub as that clone's resumer, polling for prompts addressed
// to sessions with no live session to take them, and running
//
//   claude --resume <sessionId> -p "<the operator's words>" --permission-mode acceptEdits
//
// in the clone. The resumed process fires the ordinary hooks, so its registration,
// its leases and its transcript reach the hub through exactly the paths a live
// session uses — nothing here is a second transcript channel, and nothing here
// writes to the hub on the resumed session's behalf.
//
// Same posture as the hooks (spec §21): nothing here can brick a clone. A hub that
// is down, a hub too old to know the endpoint, a missing `claude`, a refused
// credential — each is stated once and polled through. No agent is blocked by any
// of them, because at the moment this daemon acts no agent is running.

import { spawn, spawnSync } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { accessSync, constants, existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { invalidConfigMessage, readConfig, readConfigState, readLocal, servePidPath } from './files.ts'
import { HUB_TIMEOUT_MS, hubPostRaw } from './hub.ts'
import { pidAlive, readPid } from './pid.ts'
import {
  resumeCancelled,
  resumeDirtyTree,
  resumeFailed,
  resumeFinished,
  resumeMidGitOperation,
  resumeNoClaudeBinary,
  resumeQueueFull,
  resumeRejectedPromptText,
  resumeRejectedSessionId,
  resumeSpawnFailed,
  resumeTimedOut,
  resumeTreeStateUnknown,
  resumeUnknownSession,
  resumerNotSole,
} from './strings.ts'
import type { ResumeJob, ResumeReport, ResumerBody, ResumerResponse } from './wire.ts'

/** The one endpoint this daemon speaks; clone-token authenticated like every /v1/hooks/*. */
export const RESUMER_ENDPOINT = '/v1/hooks/resumer'

function envMs(name: string, fallback: number): number {
  const n = Number(process.env[name] ?? '')
  return Number.isFinite(n) && n > 0 ? n : fallback
}

/** Poll cadence; SWITCHBOARD_SERVE_MS overrides it (tests, and a hub on a slow link). */
export const SERVE_POLL_MS = envMs('SWITCHBOARD_SERVE_MS', 5_000)
/** How long one resumed run may take before the daemon stops it and reports that. */
export const RESUME_TIMEOUT_MS = envMs('SWITCHBOARD_RESUME_TIMEOUT_MS', 900_000)
/**
 * How long a cancelled resume gets between SIGTERM and SIGKILL
 * (docs/MULTIPLAYER.md §8). Long enough for `claude` to finish the tool call it is
 * inside and write its transcript, short enough that an operator who pressed cancel
 * sees it happen.
 */
export const RESUME_KILL_GRACE_MS = envMs('SWITCHBOARD_RESUME_KILL_MS', 5_000)
/** Jobs held behind the one that is running. Beyond this a job is refused, never dropped. */
export const RESUME_QUEUE_MAX = 8

const POLL_MIN_MS = 200
const POLL_MAX_MS = 60_000
const DETAIL_CAP = 400
const OUTPUT_CAP = 8_000

/** The three variables that describe the Claude Code process which may have started
 *  THIS daemon (`switchboard serve` typed into a terminal inside a session). They are
 *  dropped from the resumed process's environment: a nested run that inherits its
 *  parent's entrypoint markers is not the process the operator asked for. */
const PARENT_CLAUDE_VARS = ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SSE_PORT']

/* ------------------------------- small helpers ----------------------------- */

export function clampPollMs(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(POLL_MAX_MS, Math.max(POLL_MIN_MS, Math.round(value)))
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

/**
 * The other process the hub regards as this clone's resumer, or null when there is
 * none to stand down for (docs/MULTIPLAYER.md §7 "One resume per clone").
 *
 * "One resumer per clone" is enforced by a pidfile in the checkout, and a pidfile
 * cannot see a SECOND checkout: `local.json` is gitignored but a `cp -R`, a
 * restored backup or a container image copies it, and two checkouts holding one
 * clone token are one clone as far as the hub is concerned. The hub's own record of
 * which process is resuming for this clone is the only place the second one is
 * visible, so the daemon reads it back on every poll.
 *
 * A record naming a pid on THIS machine that is no longer running is a stale record
 * — a daemon that was stopped or crashed and whose replacement is this process — and
 * is not stood down for; the alternative is a clone that can never be resumed again
 * until the hub's record expires. A record naming another machine is taken at face
 * value: liveness there is the hub's to judge, and it has a window for it.
 */
export function otherLiveResumer(
  record: unknown,
  self: { pid: number; machine: string },
  alive: (pid: number) => boolean = pidAlive,
): { pid: number; machine: string; root?: string | undefined } | null {
  if (typeof record !== 'object' || record === null) return null
  const r = record as Record<string, unknown>
  if (typeof r.pid !== 'number' || !Number.isInteger(r.pid) || r.pid <= 0) return null
  if (typeof r.machine !== 'string' || r.machine.length === 0) return null
  if (r.pid === self.pid && r.machine === self.machine) return null
  if (r.machine === self.machine && !alive(r.pid)) return null
  return {
    pid: r.pid,
    machine: r.machine,
    ...(typeof r.root === 'string' && r.root.length > 0 ? { root: r.root } : {}),
  }
}

/**
 * Stop a child: SIGTERM, then SIGKILL once the grace period is up
 * (docs/MULTIPLAYER.md §8). The escalation matters — a `claude` run wedged in a
 * tool call can outlive a SIGTERM, and a cancel that leaves the agent editing the
 * clone is not a cancel. Safe to call more than once and after the child is gone.
 */
export function stopChild(child: ChildProcess, graceMs: number): void {
  const gone = (): boolean => child.exitCode !== null || child.signalCode !== null
  if (gone()) return
  try {
    child.kill('SIGTERM')
  } catch {
    // already gone
  }
  const timer = setTimeout(() => {
    if (gone()) return
    try {
      child.kill('SIGKILL')
    } catch {
      // already gone
    }
  }, graceMs)
  // The daemon's own loop must never be held open by a grace timer.
  timer.unref()
  child.once('close', () => clearTimeout(timer))
}

/**
 * ANSI runs and control characters out, whitespace collapsed, capped with an
 * ellipsis. Every detail that reaches the hub passes through here: a resumed
 * run's stderr is arbitrary bytes, and the board renders what it is given.
 */
export function excerpt(text: string, cap = DETAIL_CAP): string {
  const clean = text
    .replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return clean.length > cap ? `${clean.slice(0, cap - 1)}…` : clean
}

function isExecutableFile(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false
    accessSync(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * PATH resolution done the way `spawn` without a shell does it, so what this
 * reports and what actually runs cannot disagree. A shell alias or function named
 * `claude` is deliberately not found: neither would be reachable from a spawn.
 */
export function resolveExecutable(name: string, env: NodeJS.ProcessEnv): string | null {
  if (name.includes(path.sep) || name.includes('/')) {
    return isExecutableFile(name) ? name : null
  }
  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    if (dir.length === 0) continue
    const candidate = path.join(dir, name)
    if (isExecutableFile(candidate)) return candidate
  }
  return null
}

/**
 * What this clone's git state is, as far as a resume is concerned. Four answers,
 * because "the tree is clean" and "whether the tree is clean could not be
 * established" are different facts and only one of them is safe to resume over. The
 * guard used to answer both with the empty list, so a corrupt index, a `git` that
 * is not on PATH, a dubious-ownership refusal or the 15s timeout on a large repo
 * all read as "nothing to protect" and a resume ran over a human's uncommitted
 * work. Same fail-closed posture `locateSessionTranscript` takes for `missing`.
 */
export type WorktreeState =
  | { state: 'clean' }
  | { state: 'dirty'; paths: string[] }
  /** Between the steps of a rebase, merge, cherry-pick, revert or bisect. */
  | { state: 'midway'; operation: string }
  | { state: 'unknown'; detail: string }

/** How long `git status` may take before the answer counts as unobtainable. */
const GIT_STATUS_TIMEOUT_MS = 15_000

/**
 * This clone's git directory: `.git` is a directory in an ordinary checkout and a
 * file holding `gitdir: <path>` in a linked worktree or a submodule. Null when
 * neither is readable — which is itself a fact the caller must not paper over,
 * since the in-progress markers live inside it.
 */
function gitDirOf(root: string): string | null {
  const dot = path.join(root, '.git')
  try {
    const st = statSync(dot)
    if (st.isDirectory()) return dot
    if (st.isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dot, 'utf8'))
      const target = m?.[1]?.trim()
      if (target !== undefined && target.length > 0) return path.resolve(root, target)
    }
  } catch {
    return null
  }
  return null
}

/**
 * The operation a human stopped in the middle of, named for the report, or null.
 * Every one of these can sit over a perfectly clean worktree, which is exactly why
 * the uncommitted-work rule does not see them: a resumed session's micro-commits
 * would land on a detached HEAD mid-rebase, or turn an unfinished merge into a
 * commit nobody wrote.
 */
export function gitOperationInProgress(gitDir: string): string | null {
  const markers: [string, string][] = [
    ['rebase-merge', 'a rebase'],
    ['rebase-apply', 'a rebase'],
    ['MERGE_HEAD', 'a merge'],
    ['CHERRY_PICK_HEAD', 'a cherry-pick'],
    ['REVERT_HEAD', 'a revert'],
    ['BISECT_LOG', 'a bisect'],
  ]
  for (const [name, operation] of markers) {
    if (existsSync(path.join(gitDir, name))) return operation
  }
  return null
}

/**
 * Uncommitted changes to TRACKED files, an unfinished git operation, or the fact
 * that neither could be established. Untracked files are deliberately not a
 * blocker: that is the same boundary the Stop hook's pull uses when it chooses
 * between a hard reset and a rebase (hookmain.ts), and it is the tracked tree that
 * a rebase replays over and a micro-commit absorbs. `--ignore-submodules=untracked`
 * is passed explicitly so the repo-level `diff.ignoreSubmodules=all` cannot hide a
 * submodule whose tracked content is modified, while keeping untracked content
 * ignorable at every level.
 */
export function worktreeState(root: string): WorktreeState {
  // spawnSync rather than git(), which trims: a porcelain entry's status field is
  // two columns wide and the first one is a space for an unstaged edit, so trimming
  // the stream shifts the very first path by a character (git.ts stagedRenames
  // takes the same route for the same reason).
  const r = spawnSync('git', ['status', '--porcelain', '--untracked-files=no', '--ignore-submodules=untracked', '-z'], {
    cwd: root,
    encoding: 'utf8',
    timeout: GIT_STATUS_TIMEOUT_MS,
  })
  const why = (detail: string): WorktreeState => ({ state: 'unknown', detail: excerpt(detail, 200) })
  if (r.error !== undefined && r.error !== null) {
    return why(`\`git status\` did not run: ${String((r.error as Error).message ?? r.error)}`)
  }
  if (r.signal !== null && r.signal !== undefined) {
    return why(`\`git status\` was stopped by ${r.signal} after ${Math.round(GIT_STATUS_TIMEOUT_MS / 1000)}s`)
  }
  if (r.status !== 0) {
    const said = excerpt(typeof r.stderr === 'string' ? r.stderr : '', 120)
    return why(`\`git status\` exited ${r.status}${said.length > 0 ? `: ${said}` : ''}`)
  }
  if (typeof r.stdout !== 'string') return why('`git status` produced no output to read')

  const gitDir = gitDirOf(root)
  if (gitDir === null) return why(`no git directory is readable at ${path.join(root, '.git')}`)
  const operation = gitOperationInProgress(gitDir)
  if (operation !== null) return { state: 'midway', operation }

  const tokens = r.stdout.split('\0').filter((t) => t.length > 0)
  const paths: string[] = []
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i]
    if (entry === undefined || entry.length < 4) continue
    paths.push(entry.slice(3))
    // `-z` puts a rename's source in the NEXT token; it is not its own entry.
    if (entry[0] === 'R' || entry[0] === 'C') i++
  }
  return paths.length > 0 ? { state: 'dirty', paths } : { state: 'clean' }
}

/**
 * Where this clone's session transcripts could live: the directory the last
 * SessionStart recorded (authoritative — the platform handed it to us), then the
 * platform's own default for this working directory under the configured or
 * default config dir.
 */
export function transcriptSearchDirs(args: {
  root: string
  recordedPath?: string | undefined
  env: NodeJS.ProcessEnv
  homeDir: string
}): string[] {
  const dirs: string[] = []
  const add = (dir: string): void => {
    if (dir.length > 0 && !dirs.includes(dir)) dirs.push(dir)
  }
  if (typeof args.recordedPath === 'string' && args.recordedPath.length > 0) add(path.dirname(args.recordedPath))
  const encoded = args.root.replace(/[^A-Za-z0-9]/g, '-')
  const configDir = args.env.CLAUDE_CONFIG_DIR
  if (typeof configDir === 'string' && configDir.trim().length > 0) {
    add(path.join(configDir.trim(), 'projects', encoded))
  }
  add(path.join(args.homeDir, '.claude', 'projects', encoded))
  return dirs
}

export type TranscriptLocation =
  | { state: 'found'; file: string }
  | { state: 'missing'; searched: string[] }
  | { state: 'unlocatable'; searched: string[] }

/**
 * Whether this clone knows the session at all. `missing` is a refusal: a directory
 * that exists and holds no transcript for this id means the id is not this clone's.
 * `unlocatable` — no candidate directory exists — is NOT a refusal: absence proves
 * nothing when the place to look cannot be found, so the resume goes ahead and
 * `claude` gets to answer for itself.
 */
export function locateSessionTranscript(args: {
  root: string
  sessionId: string
  recordedPath?: string | undefined
  env: NodeJS.ProcessEnv
  homeDir: string
}): TranscriptLocation {
  const dirs = transcriptSearchDirs(args)
  const existing: string[] = []
  for (const dir of dirs) {
    const file = path.join(dir, `${args.sessionId}.jsonl`)
    if (existsSync(file)) return { state: 'found', file }
    if (existsSync(dir)) existing.push(dir)
  }
  return existing.length > 0 ? { state: 'missing', searched: existing } : { state: 'unlocatable', searched: dirs }
}

/** The exact command line, in one place, so the docs and the tests can pin it. */
export function resumeArgv(sessionId: string, text: string): string[] {
  return [
    '--resume',
    sessionId,
    '-p',
    text,
    '--permission-mode',
    'acceptEdits',
    // The run's own report of what happened: exit code alone cannot tell a refusal
    // from a completed turn, and the board is owed the difference.
    '--output-format',
    'json',
  ]
}

/** The ambient environment plus CLAUDE_PROJECT_DIR (the hook bundle's spawn idiom),
 *  minus the markers of the Claude process that may have started this daemon. */
export function resumeEnv(base: NodeJS.ProcessEnv, root: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, CLAUDE_PROJECT_DIR: root }
  for (const name of PARENT_CLAUDE_VARS) delete env[name]
  return env
}

/* --------------------------------- the run --------------------------------- */

type ClaudeRun = {
  exitCode: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  spawnError: string | null
  ms: number
}

function tail(buffer: string, chunk: string): string {
  const joined = buffer + chunk
  return joined.length > OUTPUT_CAP ? joined.slice(joined.length - OUTPUT_CAP) : joined
}

function runClaude(args: {
  bin: string
  root: string
  argv: string[]
  env: NodeJS.ProcessEnv
  timeoutMs: number
  onSpawn: (child: ChildProcess) => void
}): Promise<ClaudeRun> {
  const startedAt = Date.now()
  return new Promise((resolve) => {
    let child: ChildProcess
    try {
      child = spawn(args.bin, args.argv, {
        cwd: args.root,
        env: args.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (err) {
      resolve({
        exitCode: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        spawnError: String((err as Error).message ?? err),
        ms: Date.now() - startedAt,
      })
      return
    }
    args.onSpawn(child)
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let spawnError: string | null = null
    child.stdout?.on('data', (c: Buffer) => (stdout = tail(stdout, c.toString('utf8'))))
    child.stderr?.on('data', (c: Buffer) => (stderr = tail(stderr, c.toString('utf8'))))
    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill('SIGTERM')
      } catch {
        // already gone
      }
    }, args.timeoutMs)
    child.on('error', (err) => {
      spawnError = String(err.message)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ exitCode: code, stdout, stderr, timedOut, spawnError, ms: Date.now() - startedAt })
    })
  })
}

/** The `--output-format json` result object, read for the two facts it adds. */
function readResultJson(stdout: string): { sessionId?: string; isError?: boolean; result?: string } {
  const trimmed = stdout.trim()
  if (trimmed.length === 0) return {}
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>
    const sessionId = typeof parsed.session_id === 'string' ? parsed.session_id : undefined
    const isError = typeof parsed.is_error === 'boolean' ? parsed.is_error : undefined
    const result = typeof parsed.result === 'string' ? parsed.result : undefined
    return {
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(isError !== undefined ? { isError } : {}),
      ...(result !== undefined ? { result } : {}),
    }
  } catch {
    return {}
  }
}

/* ------------------------------- the daemon -------------------------------- */

type ServeContext = {
  root: string
  hubUrl: string
  /** False when `--hub` pinned the address; otherwise it follows the clone's config. */
  followConfig: boolean
  pidFile: string
  env: NodeJS.ProcessEnv
  homeDir: string
  log: (line: string) => void
}

/** The bearer credential, re-read per poll: `switchboard join --force` can rotate it
 *  under a daemon that has been resident for days. */
function cloneCredential(root: string): { cloneId: string; token: string } | null {
  const local = readLocal(root)
  if (local === null || typeof local.cloneToken !== 'string' || local.cloneToken.length === 0) return null
  return { cloneId: local.cloneId, token: local.cloneToken }
}

function jobKey(job: { sessionId: string; promptIds: string[] }): string {
  return `${job.sessionId}:${[...job.promptIds].sort().join(',')}`
}

/**
 * The shape a session id must have before this daemon will put it in `claude`'s
 * argv. The installed binary declares `-r, --resume [value]` with an OPTIONAL value
 * and the prompt as a positional, so an id beginning with `-` is not parsed as the
 * id at all — it becomes a separate option OF the run, and `claude` accepts options
 * that change what the run is allowed to do (`--dangerously-skip-permissions`,
 * `--settings <json>`, which can define hooks). The same id is also joined onto a
 * path when the transcript is looked for, so the shape keeps it inside its own
 * directory. Nothing about either is established by trusting the sender: the hub
 * URL is plaintext HTTP in the documented deployment and nothing authenticates the
 * hub to this daemon (docs/AUTH.md names the clone token the CLI presents, not one
 * the hub presents back), so the last boundary before execution is here.
 */
export const RESUME_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

/**
 * What arrived in the hub's `work` array, and what can be done about it.
 * `malformed` carries no promptIds to answer for and is the one outcome that
 * cannot be reported; `refused` is reported through the ordinary path, exactly
 * like the other outcomes that never spawn anything, so nothing sits pending.
 */
export type JobCheck =
  | { state: 'ok'; job: ResumeJob }
  | { state: 'refused'; promptIds: string[]; sessionId: string; detail: string }
  | { state: 'malformed' }

export function checkJob(value: unknown): JobCheck {
  if (typeof value !== 'object' || value === null) return { state: 'malformed' }
  const j = value as Record<string, unknown>
  if (!Array.isArray(j.promptIds) || !j.promptIds.every((id) => typeof id === 'string')) return { state: 'malformed' }
  if (typeof j.sessionId !== 'string' || j.sessionId.length === 0) return { state: 'malformed' }
  const promptIds = j.promptIds as string[]
  const sessionId = j.sessionId
  if (!RESUME_SESSION_ID_RE.test(sessionId)) {
    return { state: 'refused', promptIds, sessionId, detail: resumeRejectedSessionId({ sessionId }) }
  }
  if (typeof j.text !== 'string' || j.text.trim().length === 0) return { state: 'malformed' }
  // Under an honest hub the text is the attributed relay and always begins with
  // `Operator <name> sent: `. That prefix is the only reason a leading `-` in an
  // operator's own words has never been an injection primitive, which makes it a
  // security control living in the hub's phrasing. It is stated as a rule here too.
  if (j.text.startsWith('-')) {
    return { state: 'refused', promptIds, sessionId, detail: resumeRejectedPromptText({ sessionId }) }
  }
  return { state: 'ok', job: value as ResumeJob }
}

/** The predicate form of the same rule: true only for a job this daemon will run. */
export function validJob(value: unknown): value is ResumeJob {
  return checkJob(value).state === 'ok'
}

/**
 * One job, start to finish. Every path out of it produces a report — including the
 * three that never spawn anything — because a prompt handed over and never spoken
 * of again is exactly the "pending forever" this whole feature exists to end.
 */
async function runJob(
  ctx: ServeContext,
  job: ResumeJob,
  report: (r: ResumeReport) => void,
  onSpawn: (child: ChildProcess | null) => void,
  /** Whether an operator cancelled THIS job while it was in flight (§8). */
  cancelled: () => boolean = () => false,
): Promise<void> {
  const base = { promptIds: job.promptIds, sessionId: job.sessionId }
  const fail = (detail: string, extra?: Partial<ResumeReport>): void => {
    ctx.log(`resume of ${job.sessionId} did not run: ${detail}`)
    report({ ...base, outcome: 'failed', detail: excerpt(detail), at: Date.now(), ...(extra ?? {}) })
  }
  const cancel = (detail: string, extra?: Partial<ResumeReport>): void => {
    ctx.log(`resume of ${job.sessionId} was cancelled`)
    report({ ...base, outcome: 'cancelled', detail: excerpt(detail), at: Date.now(), ...(extra ?? {}) })
  }

  const bin = resolveExecutable('claude', ctx.env)
  if (bin === null) return fail(resumeNoClaudeBinary())

  // The safety rule (docs/MULTIPLAYER.md §3): a resumed session micro-commits every
  // edit and rebases at its safe points, so uncommitted tracked work in this clone
  // would be absorbed into a commit attributed to that session, or replayed over.
  // Only `clean` proceeds — a state that could not be read is not a clean one.
  const tree = worktreeState(ctx.root)
  if (tree.state === 'dirty') return fail(resumeDirtyTree({ sessionId: job.sessionId, paths: tree.paths }))
  if (tree.state === 'midway') {
    return fail(resumeMidGitOperation({ sessionId: job.sessionId, operation: tree.operation }))
  }
  if (tree.state === 'unknown') return fail(resumeTreeStateUnknown({ sessionId: job.sessionId, detail: tree.detail }))

  const located = locateSessionTranscript({
    root: ctx.root,
    sessionId: job.sessionId,
    recordedPath: readLocal(ctx.root)?.transcriptPath,
    env: ctx.env,
    homeDir: ctx.homeDir,
  })
  if (located.state === 'missing') {
    return fail(resumeUnknownSession({ sessionId: job.sessionId, searched: located.searched }))
  }

  // A cancel that landed while the checks above ran has nothing to kill, and
  // spawning anyway would start the run an operator has already stopped.
  if (cancelled()) return cancel(resumeCancelled({ sessionId: job.sessionId, started: false }))

  // The operator name is the hub's string and reaches a terminal: excerpted like
  // every other borrowed string, so a control-character run cannot rewrite the log.
  ctx.log(`resuming ${job.sessionId} for operator ${excerpt(String(job.operator ?? ''), 80)}`)
  report({ ...base, outcome: 'started', at: Date.now() })
  const run = await runClaude({
    bin,
    root: ctx.root,
    argv: resumeArgv(job.sessionId, job.text),
    env: resumeEnv(ctx.env, ctx.root),
    timeoutMs: RESUME_TIMEOUT_MS,
    onSpawn: (child) => onSpawn(child),
  })
  onSpawn(null)

  // Before every other verdict: a killed child exits non-zero, and reporting a
  // cancel as a failure would put a failure on the board for something an
  // operator did on purpose.
  if (cancelled()) {
    return cancel(resumeCancelled({ sessionId: job.sessionId, started: true, ms: run.ms }), {
      ...(run.exitCode !== null ? { exitCode: run.exitCode } : {}),
    })
  }
  if (run.spawnError !== null) {
    return fail(resumeSpawnFailed({ sessionId: job.sessionId, detail: excerpt(run.spawnError, 200) }))
  }
  if (run.timedOut) {
    return fail(resumeTimedOut({ sessionId: job.sessionId, ms: RESUME_TIMEOUT_MS }), { exitCode: run.exitCode ?? -1 })
  }
  const result = readResultJson(run.stdout)
  const resumed = result.sessionId !== undefined ? { resumedSessionId: result.sessionId } : {}
  if (run.exitCode !== 0 || result.isError === true) {
    const detail = excerpt(run.stderr.length > 0 ? run.stderr : (result.result ?? run.stdout), 240)
    return fail(resumeFailed({ sessionId: job.sessionId, exitCode: run.exitCode, detail }), {
      exitCode: run.exitCode ?? -1,
      ...resumed,
    })
  }
  ctx.log(`resume of ${job.sessionId} completed in ${Math.round(run.ms / 1000)}s`)
  report({
    ...base,
    outcome: 'finished',
    detail: excerpt(resumeFinished({ sessionId: job.sessionId, ms: run.ms, ...resumed })),
    exitCode: 0,
    at: Date.now(),
    ...resumed,
  })
}

/**
 * The resident loop. It keeps polling while a resume runs — the beat is what tells
 * the hub this clone can be woken, and a clone that went quiet for the length of a
 * resume would read as one that cannot.
 */
async function serveLoop(ctx: ServeContext): Promise<number> {
  // Self-register, exactly as the heartbeat daemon does: the value is identical to
  // what a --detach parent wrote, so the write order between them never matters.
  writeFileSync(ctx.pidFile, String(process.pid) + '\n')

  let child: ChildProcess | null = null
  let stopping = false
  const shutdown = (): void => {
    stopping = true
    if (child !== null) {
      // An explicit stop stops the resumed run too: leaving an orphaned agent
      // editing the clone after its supervisor is gone is the worse outcome.
      try {
        child.kill('SIGTERM')
      } catch {
        // already gone
      }
    }
    if (readPid(ctx.pidFile) === process.pid) rmSync(ctx.pidFile, { force: true })
    process.exit(0)
  }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)

  const machine = os.hostname()
  let pollMs = SERVE_POLL_MS
  let pending: ResumeReport[] = []
  const queue: ResumeJob[] = []
  const seen = new Set<string>()
  let busy: string | null = null
  // Set for the duration of ONE job, by a hub cancel naming it; read by runJob
  // when the run ends so the outcome is `cancelled` rather than `failed`.
  let cancelling = false
  let stated = ''

  /** Each distinct unavailability is stated once, on the transition into it. */
  const state = (key: string, line: string): void => {
    if (stated === key) return
    stated = key
    ctx.log(line)
  }

  for (;;) {
    if (stopping) return 0
    if (readPid(ctx.pidFile) !== process.pid) {
      ctx.log('the serve pidfile no longer names this process; this daemon stopped')
      return 0
    }
    const config = readConfig(ctx.root)
    if (config === null) {
      ctx.log(
        readConfigState(ctx.root).kind === 'invalid'
          ? '.switchboard/config.json is not valid JSON in this clone; this daemon stopped'
          : '.switchboard/config.json is gone from this clone; this daemon stopped',
      )
      rmSync(ctx.pidFile, { force: true })
      return 0
    }
    // Read together with the token, for the same reason: `switchboard join --hub`
    // changes both, and one hub's token must never be sent to another.
    if (ctx.followConfig) ctx.hubUrl = config.hubUrl.replace(/\/$/, '')
    const credential = cloneCredential(ctx.root)
    if (credential === null) {
      state('unenrolled', 'this clone holds no clone token; the hub cannot be polled until it is enrolled')
      await sleep(pollMs)
      continue
    }

    const results = pending
    pending = []
    const body: ResumerBody = {
      cloneId: credential.cloneId,
      machine,
      at: Date.now(),
      pid: process.pid,
      // The checkout, not just the process: two checkouts holding one copied clone
      // token are one clone to the hub, and this is what tells them apart.
      root: ctx.root,
      claudeAvailable: resolveExecutable('claude', ctx.env) !== null,
      ...(busy !== null ? { busySessionId: busy } : {}),
      ...(queue.length > 0 ? { queued: queue.length } : {}),
      ...(results.length > 0 ? { results } : {}),
    }
    const reply = await hubPostRaw<ResumerResponse>(
      ctx.hubUrl,
      RESUMER_ENDPOINT,
      body,
      HUB_TIMEOUT_MS,
      credential.token,
    )

    if (reply === null) {
      pending = [...results, ...pending]
      state('unreachable', `the hub at ${ctx.hubUrl} is unreachable; this daemon keeps polling`)
    } else if (reply.status === 404) {
      pending = [...results, ...pending]
      state(
        'no-endpoint',
        `the hub at ${ctx.hubUrl} answers 404 to ${RESUMER_ENDPOINT}: it does not offer the resumer surface, so no ended session in this clone can be woken from the board`,
      )
    } else if (reply.status === 401 || reply.status === 403) {
      pending = [...results, ...pending]
      state(
        'refused',
        `the hub at ${ctx.hubUrl} answered ${reply.status} to this clone's token; nothing was recorded and this daemon keeps polling`,
      )
    } else if (reply.status < 200 || reply.status >= 300) {
      pending = [...results, ...pending]
      state('error', `the hub at ${ctx.hubUrl} answered HTTP ${reply.status} to ${RESUMER_ENDPOINT}`)
    } else {
      state('ok', `registered with ${ctx.hubUrl} as the resumer for clone ${credential.cloneId}`)
      pollMs = clampPollMs(reply.body?.pollMs, SERVE_POLL_MS)

      // The hub's record of this clone's resumer names somebody else, so this
      // checkout is not the only one holding this clone token and the hub is
      // distributing the clone's jobs between them. Two `--permission-mode
      // acceptEdits` runs in two working trees is what "one resume per clone at a
      // time" exists to prevent, and neither pidfile can see the other, so the
      // daemon that is not the record stands down rather than racing it.
      const other = otherLiveResumer(reply.body?.resumer, { pid: process.pid, machine })
      if (other !== null) {
        ctx.log(resumerNotSole({ holder: other, self: { pid: process.pid, machine, root: ctx.root } }))
        if (child !== null) {
          // The same reasoning as the shutdown path: a run left behind by the
          // supervisor that started it is an orphaned agent editing the clone.
          ctx.log(`the resume of ${busy ?? 'this clone'} was stopped with it`)
          stopChild(child, RESUME_KILL_GRACE_MS)
        }
        if (readPid(ctx.pidFile) === process.pid) rmSync(ctx.pidFile, { force: true })
        return 0
      }

      // An operator stopped a running resume from the board (docs/MULTIPLAYER.md
      // §8). The hub can only ask on the poll this daemon was already making, and
      // a cancel that names anything other than the job running here is a no-op:
      // a daemon with nothing of that session to stop has nothing to report and
      // nothing to refuse.
      const cancel = reply.body?.cancel
      if (typeof cancel === 'object' && cancel !== null && typeof cancel.sessionId === 'string') {
        // The hub repeats the cancel until it sees the report, so acting once per
        // job is deliberate: re-arming the grace timer every poll would keep
        // pushing the SIGKILL out of reach of a child that swallowed the SIGTERM.
        if (busy !== null && cancel.sessionId === busy && !cancelling) {
          cancelling = true
          ctx.log(`the hub cancelled the running resume of ${busy}; stopping it`)
          // Null while the job is between its pre-flight checks and its spawn:
          // runJob sees the flag before it spawns and reports without starting.
          if (child !== null) stopChild(child, RESUME_KILL_GRACE_MS)
        }
      }

      const work = Array.isArray(reply.body?.work) ? reply.body.work : []
      for (const candidate of work) {
        const checked = checkJob(candidate)
        // Nothing in it names a prompt to answer for, so there is nothing to report
        // and nothing to run: an entry this far from the wire shape came from a hub
        // that is not speaking it.
        if (checked.state === 'malformed') continue
        if (checked.state === 'refused') {
          const refusedKey = jobKey(checked)
          if (seen.has(refusedKey)) continue
          seen.add(refusedKey)
          ctx.log(`a resume job was refused before anything ran: ${checked.detail}`)
          pending.push({
            promptIds: checked.promptIds,
            sessionId: checked.sessionId,
            outcome: 'failed',
            detail: excerpt(checked.detail),
            at: Date.now(),
          })
          continue
        }
        const job = checked.job
        const key = jobKey(job)
        if (seen.has(key)) continue
        seen.add(key)
        // Never dropped, never run in parallel: a job that arrives while one is
        // running waits its turn, and one that arrives behind a full queue is
        // refused out loud so the board can say so.
        if (queue.length >= RESUME_QUEUE_MAX) {
          pending.push({
            promptIds: job.promptIds,
            sessionId: job.sessionId,
            outcome: 'failed',
            detail: excerpt(resumeQueueFull({ sessionId: job.sessionId, depth: queue.length })),
            at: Date.now(),
          })
          continue
        }
        queue.push(job)
      }
    }

    if (busy === null && queue.length > 0) {
      const job = queue.shift() as ResumeJob
      busy = job.sessionId
      cancelling = false
      void runJob(
        ctx,
        job,
        (r) => pending.push(r),
        (c) => {
          child = c
        },
        () => cancelling,
      )
        .catch((err) => {
          pending.push({
            promptIds: job.promptIds,
            sessionId: job.sessionId,
            outcome: 'failed',
            detail: excerpt(
              resumeSpawnFailed({ sessionId: job.sessionId, detail: String((err as Error).message ?? err) }),
            ),
            at: Date.now(),
          })
        })
        .finally(() => {
          busy = null
          cancelling = false
        })
    }

    await sleep(pollMs)
  }
}

/* ---------------------------------- entry ---------------------------------- */

function flagValue(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(`--${name}`)
  if (i < 0) return undefined
  const value = argv[i + 1]
  return value === undefined || value.startsWith('--') ? undefined : value
}

/** This bundle's own path, for the --detach re-spawn. */
function selfPath(): string {
  try {
    return fileURLToPath(import.meta.url)
  } catch {
    return process.argv[1] ?? ''
  }
}

function stopServe(pidFile: string): number {
  const pid = readPid(pidFile)
  if (pid === null) {
    console.log('no switchboard serve daemon is recorded for this clone; nothing was stopped')
    rmSync(pidFile, { force: true })
    return 0
  }
  if (!pidAlive(pid)) {
    console.log(`the recorded serve daemon (pid ${pid}) is not running; its pidfile was removed`)
    rmSync(pidFile, { force: true })
    return 0
  }
  try {
    process.kill(pid, 'SIGTERM')
  } catch {
    // raced its own exit
  }
  rmSync(pidFile, { force: true })
  console.log(`stopped the switchboard serve daemon (pid ${pid})`)
  return 0
}

export async function runServe(args: {
  root: string
  argv: string[]
  env?: NodeJS.ProcessEnv
  homeDir?: string
}): Promise<number> {
  const { root, argv } = args
  const env = args.env ?? process.env
  const homeDir = args.homeDir ?? os.homedir()
  const pidFile = servePidPath(root)

  if (readConfigState(root).kind === 'invalid') {
    console.error(invalidConfigMessage())
    return 1
  }
  const config = readConfig(root)
  if (config === null) {
    console.error('no .switchboard/config.json here. This repo is not initialized.')
    return 1
  }
  if (argv.includes('--stop')) return stopServe(pidFile)

  const running = readPid(pidFile)
  if (running !== null && running !== process.pid && pidAlive(running)) {
    console.error(
      `a switchboard serve daemon for this clone is already running as pid ${running}; this invocation started nothing.`,
    )
    console.error('`switchboard serve --stop` stops it.')
    return 1
  }
  // A pidfile whose process is gone belongs to a crashed daemon and is taken over.
  rmSync(pidFile, { force: true })

  const hubFlag = flagValue(argv, 'hub')
  const hubUrl = (hubFlag ?? config.hubUrl).replace(/\/$/, '')

  // Enrolment is not optional here, unlike in the hooks. A hook without a clone
  // token still does its local job and fails open; this daemon's ONLY job is the
  // authenticated poll, so an unenrolled clone would spin forever collecting 401s.
  const credential = cloneCredential(root)
  if (credential === null) {
    console.error(
      'this clone holds no clone token, so it cannot register as a resumer with the hub and nothing was started.',
    )
    console.error('`switchboard join --hub <url> --key <join-key>` enrols it; `switchboard status` reports the state.')
    return 1
  }

  if (argv.includes('--detach')) {
    const self = selfPath()
    if (self.length === 0) {
      console.error('the switchboard bundle path could not be resolved, so --detach started nothing')
      return 1
    }
    const child = spawn(process.execPath, [self, 'serve', ...argv.filter((a) => a !== '--detach')], {
      cwd: root,
      detached: true,
      stdio: 'ignore',
      env: { ...process.env },
    })
    child.unref()
    if (child.pid === undefined) {
      console.error('the detached serve daemon did not start')
      return 1
    }
    writeFileSync(pidFile, String(child.pid) + '\n')
    console.log(`switchboard serve is resident for clone ${credential.cloneId} (pid ${child.pid}, hub ${hubUrl}).`)
    console.log('Prompts sent from the board to an ended session in this clone are resumed by it.')
    console.log('`switchboard serve --stop` stops it.')
    return 0
  }

  console.log(`switchboard serve: clone ${credential.cloneId}, hub ${hubUrl}, polling every ${SERVE_POLL_MS}ms`)
  return serveLoop({
    root,
    hubUrl,
    followConfig: hubFlag === undefined,
    pidFile,
    env,
    homeDir,
    log: (line) => console.log(line),
  })
}
