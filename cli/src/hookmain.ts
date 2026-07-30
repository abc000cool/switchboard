// Hook entry — bundled to dist/hook.mjs, installed as .switchboard/hook.mjs and
// invoked as `node .switchboard/hook.mjs <mode>` by Claude Code hooks, git's
// pre-commit, and its own detached spawns (heartbeat, bg-sync).
//
// Contract with the platform (spec §21): this process NEVER throws and NEVER
// blocks the agent on a dead hub — every hub call is a 2.5s fail-open fetch,
// and the top-level catch exits 0 silently.

import { spawn, spawnSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  bgSyncPidPath,
  heartbeatPidPath,
  PRE_COMMIT_MARKER,
  readCache,
  readConfig,
  readLocal,
  writeCache,
  writeLocal,
} from './files.ts'
import type { LocalState, SwitchboardConfig } from './files.ts'
import {
  currentBranch,
  git,
  gitTimed,
  gitUserName,
  hasStagedChanges,
  headContainedIn,
  headSha,
  mergeBaseWithLive,
  repoRelative,
  stagedFiles,
  stagedRenames,
} from './git.ts'
import { hubPost } from './hub.ts'
import { decidePreL1, stagedLeaseViolations } from './l1.ts'
import { mcpEndpoint, MCP_SERVER_NAME, projectMcpDeclaresHub } from './mcpjson.ts'
import { commitBlockedByLeases, mcpRegistrationIncomplete, mcpToolsFromNextSession } from './strings.ts'
import type { HookResponse, PostToolUseBody, SessionStartBody, StopBody } from './wire.ts'

/**
 * The Stop hook runs inside an 8s platform window (settings.ts); the fetch is
 * its one network git op, so it gets a budget that leaves room for the two hub
 * POSTs and the local rebase/reset. An overrun skips this pull — the hub's
 * advisory fires again at the next safe point.
 */
const STOP_FETCH_TIMEOUT_MS = 3_000

/** Heartbeat cadence; SWITCHBOARD_HEARTBEAT_MS overrides it for tests. */
const HEARTBEAT_INTERVAL_MS = (() => {
  const n = Number(process.env.SWITCHBOARD_HEARTBEAT_MS ?? '')
  return Number.isFinite(n) && n > 0 ? n : 20_000
})()

type HookStdin = {
  session_id?: string
  cwd?: string
  hook_event_name?: string
  tool_name?: string
  tool_input?: Record<string, unknown>
  tool_response?: unknown
}

/** Modes fed JSON on stdin by Claude Code; the others must not wait on stdin. */
const STDIN_MODES = new Set(['pre-l1', 'session-start', 'post-tool-use', 'stop', 'session-end'])

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    const timer = setTimeout(() => resolve(Buffer.concat(chunks).toString('utf8')), 2000)
    process.stdin.on('data', (c: Buffer) => chunks.push(c))
    process.stdin.on('end', () => {
      clearTimeout(timer)
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    process.stdin.on('error', () => {
      clearTimeout(timer)
      resolve('')
    })
  })
}

function parseStdin(raw: string): HookStdin {
  try {
    return JSON.parse(raw) as HookStdin
  } catch {
    return {}
  }
}

function resolveRoot(input: HookStdin): string {
  return process.env.CLAUDE_PROJECT_DIR ?? input.cwd ?? process.cwd()
}

/** stdout JSON then exit; the callback guarantees the pipe is flushed first. */
function emitAndExit(payload: unknown, code = 0): void {
  process.stdout.write(JSON.stringify(payload), () => process.exit(code))
}

function flag(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(`--${name}`)
  if (i < 0) return undefined
  return argv[i + 1]
}

function toolFilePath(input: HookStdin): string | null {
  const ti = input.tool_input ?? {}
  const p = ti.file_path ?? ti.notebook_path
  return typeof p === 'string' && p.length > 0 ? p : null
}

function ownSessionIds(stdinSessionId: string | undefined, local: LocalState | null): string[] {
  const ids: string[] = []
  if (stdinSessionId) ids.push(stdinSessionId)
  if (local?.lastSessionId) ids.push(local.lastSessionId)
  return ids
}

function hookCommon(sessionId: string, local: LocalState | null, now: number) {
  return {
    sessionId,
    cloneId: local?.cloneId ?? 'unknown',
    machine: os.hostname(),
    at: now,
  }
}

function spawnDetachedHook(root: string, args: string[]): number | null {
  const hookPath = path.join(root, '.switchboard', 'hook.mjs')
  if (!existsSync(hookPath)) return null
  try {
    const child = spawn(process.execPath, [hookPath, ...args], {
      cwd: root,
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, CLAUDE_PROJECT_DIR: root },
    })
    child.unref()
    return child.pid ?? null
  } catch {
    return null
  }
}

function readPid(file: string): number | null {
  try {
    const n = Number(readFileSync(file, 'utf8').trim())
    return Number.isInteger(n) && n > 0 ? n : null
  } catch {
    return null
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/* ------------------------------- pre-l1 (L1) ------------------------------- */

async function modePreL1(input: HookStdin): Promise<void> {
  const root = resolveRoot(input)
  const filePath = toolFilePath(input)
  const relPath = filePath === null ? null : repoRelative(root, filePath)
  const reason = decidePreL1({
    relPath,
    cache: readCache(root),
    now: Date.now(),
    ownSessionIds: ownSessionIds(input.session_id, readLocal(root)),
  })
  if (reason === null) process.exit(0)
  emitAndExit({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  })
}

/* ---------------------------- session-start ------------------------------- */

function ensureLocal(root: string, sessionId: string): LocalState {
  const existing = readLocal(root)
  const local: LocalState = existing ?? {
    cloneId: randomUUID(),
    machineToken: randomBytes(16).toString('hex'),
  }
  local.lastSessionId = sessionId
  writeLocal(root, local)
  return local
}

function ensureWorkBranch(root: string, config: SwitchboardConfig, sessionId: string): string {
  const branch = currentBranch(root)
  if (branch === null) return 'unknown'
  // 'HEAD' is rev-parse's spelling of a detached HEAD (a checked-out tag or
  // sha). Staying detached would strand every micro-commit — bg-sync only
  // pushes switchboard/ branches — so branch off here too; `checkout -b` from a
  // detached HEAD keeps the checked-out commit as the branch point.
  if (branch !== config.baseBranch && branch !== 'HEAD') return branch
  const work = `switchboard/${sessionId.slice(0, 8)}`
  if (!git(root, 'checkout', '-b', work).ok) {
    // The branch may exist from a previous session in this clone.
    if (!git(root, 'checkout', work).ok) return branch
  }
  return work
}

function installPreCommitGuard(root: string): void {
  const gitDir = git(root, 'rev-parse', '--git-dir')
  if (!gitDir.ok) return
  const hookFile = path.resolve(root, gitDir.out, 'hooks', 'pre-commit')
  if (existsSync(hookFile)) {
    const current = readFileSync(hookFile, 'utf8')
    if (!current.includes(PRE_COMMIT_MARKER)) return // somebody else's hook — leave it
  }
  const script = [
    '#!/bin/sh',
    PRE_COMMIT_MARKER,
    'exec node "$(git rev-parse --show-toplevel)/.switchboard/hook.mjs" pre-commit',
    '',
  ].join('\n')
  writeFileSync(hookFile, script, { mode: 0o755 })
}

function startHeartbeat(root: string, sessionId: string): void {
  const pidFile = heartbeatPidPath(root)
  const stale = readPid(pidFile)
  if (stale !== null && pidAlive(stale)) {
    try {
      process.kill(stale, 'SIGTERM')
    } catch {
      // raced its own exit
    }
  }
  rmSync(pidFile, { force: true })
  // process.ppid here is the Claude process that spawned this hook. The daemon
  // tethers to it so a crash/kill -9/closed terminal — the ends SessionEnd never
  // sees — still stops the heartbeats and lets the hub's liveness ladder run.
  const pid = spawnDetachedHook(root, [
    'heartbeat',
    '--session',
    sessionId,
    '--claude-pid',
    String(process.ppid),
  ])
  if (pid !== null) writeFileSync(pidFile, String(pid) + '\n')
}

/**
 * MCP availability for THIS session.
 *
 * 'project' is the primary path: `switchboard init` commits a project-scope
 * .mcp.json (mcpjson.ts), Claude Code reads it at startup, and the hub_* tools
 * are therefore present in the first session in a fresh clone. Nothing is
 * registered here and nothing is caveated — the tools are simply there.
 *
 * The `claude mcp add --scope local` below is now only the fallback for clones
 * initialised before that file existed. It cannot help the session that runs it:
 * Claude Code reads its MCP server list before any hook runs, so 'registered'
 * means the tools exist from the NEXT session in this clone. The caller states
 * that fact in the session's context.
 */
type McpRegistration = 'project' | 'already' | 'registered' | 'failed' | 'skipped'

function ensureMcpRegistered(root: string, config: SwitchboardConfig, local: LocalState): McpRegistration {
  // The committed file wins: a second, local-scope copy of the same server would
  // shadow it under a different identity for no gain.
  if (projectMcpDeclaresHub(root, config.hubUrl)) return 'project'
  if (local.mcpRegistered) return 'already'
  if (process.env.SWITCHBOARD_SKIP_MCP === '1') return 'skipped'
  const url = `${mcpEndpoint(config.hubUrl)}?t=${local.machineToken}`
  const r = spawnSync(
    'claude',
    ['mcp', 'add', '--transport', 'http', '--scope', 'local', MCP_SERVER_NAME, url],
    { cwd: root, timeout: 8000, stdio: 'ignore' },
  )
  // Only a confirmed success sets the once-marker, so a missing `claude` binary
  // retries at the next session start instead of never registering.
  if (!r.error && r.status === 0) {
    local.mcpRegistered = true
    writeLocal(root, local)
    return 'registered'
  }
  return 'failed'
}

async function modeSessionStart(input: HookStdin): Promise<void> {
  const root = resolveRoot(input)
  const config = readConfig(root)
  const sessionId = input.session_id
  if (config === null || !sessionId) process.exit(0)

  const local = ensureLocal(root, sessionId)
  const workBranch = ensureWorkBranch(root, config, sessionId)
  const baseSha = mergeBaseWithLive(root, config.liveBranch) ?? headSha(root) ?? 'unknown'
  local.baseSha = baseSha
  writeLocal(root, local)

  installPreCommitGuard(root)
  startHeartbeat(root, sessionId)
  const mcp = ensureMcpRegistered(root, config, local)

  const now = Date.now()
  const body: SessionStartBody = {
    ...hookCommon(sessionId, local, now),
    humanName: gitUserName(root) ?? os.userInfo().username,
    cwd: root,
    workBranch,
    baseSha,
    agentKind: 'claude-code',
    machineToken: local.machineToken,
  }
  const res = await hubPost<HookResponse>(config.hubUrl, '/v1/hooks/session-start', body, 4500)
  if (res?.leaseSnapshot) writeCache(root, { fetchedAt: Date.now(), leases: res.leaseSnapshot })

  // The hub's seed names the hub_* tools as the pull channel. On the project-scope
  // path that is already true in this session, so nothing is added. It is only the
  // local-scope fallback that needs a caveat, and only the CLI knows which ran.
  const mcpNote =
    mcp === 'registered' ? mcpToolsFromNextSession() : mcp === 'failed' ? mcpRegistrationIncomplete() : null
  const context = [res?.context, mcpNote].filter((s): s is string => typeof s === 'string' && s.length > 0).join('\n\n')
  if (context.length > 0) {
    emitAndExit({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: context } })
    return
  }
  process.exit(0)
}

/**
 * The hub reported it does not know this session (the SessionStart POST was
 * lost — hub down at start, hook timeout, wiped WAL). Rebuild the registration
 * from local.json + git state and re-POST it, so the session regains gating
 * within one hook/heartbeat of the hub returning (§21).
 */
async function reRegisterSession(root: string, config: SwitchboardConfig, sessionId: string): Promise<void> {
  const local = readLocal(root)
  const now = Date.now()
  const body: SessionStartBody = {
    ...hookCommon(sessionId, local, now),
    humanName: gitUserName(root) ?? os.userInfo().username,
    cwd: root,
    workBranch: currentBranch(root) ?? 'unknown',
    baseSha: mergeBaseWithLive(root, config.liveBranch) ?? headSha(root) ?? local?.baseSha ?? 'unknown',
    agentKind: 'claude-code',
    ...(local?.machineToken ? { machineToken: local.machineToken } : {}),
  }
  const res = await hubPost<HookResponse>(config.hubUrl, '/v1/hooks/session-start', body)
  if (res?.leaseSnapshot) writeCache(root, { fetchedAt: Date.now(), leases: res.leaseSnapshot })
}

/* ----------------------------- post-tool-use ------------------------------ */

function bashExitCode(toolResponse: unknown): number | undefined {
  if (typeof toolResponse !== 'object' || toolResponse === null) return undefined
  const r = toolResponse as Record<string, unknown>
  for (const key of ['exit_code', 'exitCode', 'code']) {
    if (typeof r[key] === 'number') return r[key]
  }
  if (r.is_error === true || r.interrupted === true) return 1
  return undefined
}

function microCommit(
  root: string,
  sessionId: string,
  toolName: string,
  relPath: string,
): { commit?: PostToolUseBody['commit']; renames?: PostToolUseBody['renames'] } {
  if (!git(root, 'add', '--', relPath).ok) return {}
  if (!hasStagedChanges(root)) return {}
  const renames = stagedRenames(root)
  const files = stagedFiles(root)
  const message = `[switchboard] session=${sessionId} ${toolName}: ${relPath}`
  // --no-verify: the edit was already gated by L0/L1 before it landed; the L2
  // guard exists for human `git commit`, not for recording what already happened.
  if (!git(root, 'commit', '--no-verify', '-m', message).ok) return {}
  const sha = headSha(root)
  const branch = currentBranch(root)
  if (sha === null || branch === null) return {}
  return {
    commit: { sha, files, branch },
    ...(renames.length > 0 ? { renames } : {}),
  }
}

/** All paths a sweep commit touched: staged names plus the from-side of renames. */
function sweptPaths(files: string[], renames: { from: string; to: string }[]): string[] {
  const paths = [...files]
  for (const r of renames) {
    if (!paths.includes(r.from)) paths.push(r.from)
  }
  return paths
}

/**
 * Bash edits are invisible to the path-gated fast path (§3): whatever the
 * command actually changed — modified, deleted, untracked, renamed files — is
 * micro-committed here and attributed to the session after the fact, so the
 * work reaches the session branch, the reported paths become leases hub-side,
 * and the working tree is clean again for safe-point pulls. A clean status is
 * the fast exit: no further git work.
 */
function microCommitSweep(root: string, sessionId: string): ReturnType<typeof microCommit> {
  const status = git(root, 'status', '--porcelain', '-z')
  if (!status.ok || status.out === '') return {}
  if (!git(root, 'add', '-A').ok) return {}
  if (!hasStagedChanges(root)) return {}
  const renames = stagedRenames(root)
  const files = stagedFiles(root)
  const message = `[switchboard] session=${sessionId} Bash: ${sweptPaths(files, renames).length} files`
  if (!git(root, 'commit', '--no-verify', '-m', message).ok) return {}
  const sha = headSha(root)
  const branch = currentBranch(root)
  if (sha === null || branch === null) return {}
  return {
    commit: { sha, files, branch },
    ...(renames.length > 0 ? { renames } : {}),
  }
}

async function modePostToolUse(input: HookStdin): Promise<void> {
  const root = resolveRoot(input)
  const config = readConfig(root)
  const sessionId = input.session_id
  if (config === null || !sessionId) process.exit(0)
  const local = readLocal(root)

  const toolName = input.tool_name ?? 'unknown'
  const filePath = toolFilePath(input)
  const relPath = filePath === null ? null : repoRelative(root, filePath)

  let commitInfo: ReturnType<typeof microCommit> = {}
  let paths: string[] = relPath !== null ? [relPath] : []
  if (toolName === 'Bash') {
    commitInfo = microCommitSweep(root, sessionId)
    if (commitInfo.commit) {
      paths = sweptPaths(commitInfo.commit.files, commitInfo.renames ?? [])
    }
  } else if (relPath !== null) {
    commitInfo = microCommit(root, sessionId, toolName, relPath)
  }

  const command =
    toolName === 'Bash' && typeof input.tool_input?.command === 'string' ? input.tool_input.command : undefined
  const exitCode = toolName === 'Bash' ? bashExitCode(input.tool_response) : undefined

  const now = Date.now()
  const body: PostToolUseBody = {
    ...hookCommon(sessionId, local, now),
    toolName,
    paths,
    ...commitInfo,
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(command !== undefined ? { command: command.slice(0, 500) } : {}),
    baseSha: mergeBaseWithLive(root, config.liveBranch) ?? local?.baseSha ?? undefined,
  }
  const res = await hubPost<HookResponse>(config.hubUrl, '/v1/hooks/post-tool-use', body)
  if (res?.leaseSnapshot) writeCache(root, { fetchedAt: Date.now(), leases: res.leaseSnapshot })
  if (res?.unknownSession) await reRegisterSession(root, config, sessionId)

  // Network git work (push session branch, fetch live) always happens detached —
  // the blocking hook's only network touch is the single hub POST above.
  spawnDetachedHook(root, ['bg-sync'])

  if (res?.context) {
    emitAndExit({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: res.context } })
    return
  }
  process.exit(0)
}

/* -------------------------------- bg-sync --------------------------------- */

async function modeBgSync(): Promise<void> {
  const root = resolveRoot({})
  const config = readConfig(root)
  if (config === null) process.exit(0)
  const pidFile = bgSyncPidPath(root)
  const running = readPid(pidFile)
  if (running !== null && running !== process.pid && pidAlive(running)) process.exit(0)
  writeFileSync(pidFile, String(process.pid) + '\n')
  try {
    const branch = currentBranch(root)
    if (branch !== null && branch.startsWith('switchboard/')) {
      git(root, 'push', '--set-upstream', 'origin', branch)
    }
    git(root, 'fetch', 'origin', config.liveBranch)
  } finally {
    rmSync(pidFile, { force: true })
  }
  process.exit(0)
}

/* ---------------------------------- stop ---------------------------------- */

async function modeStop(input: HookStdin): Promise<void> {
  const root = resolveRoot(input)
  const config = readConfig(root)
  const sessionId = input.session_id
  if (config === null || !sessionId) process.exit(0)
  const local = readLocal(root)

  const now = Date.now()
  const body: StopBody = {
    ...hookCommon(sessionId, local, now),
    baseSha: mergeBaseWithLive(root, config.liveBranch) ?? local?.baseSha ?? undefined,
  }
  const res = await hubPost<HookResponse>(config.hubUrl, '/v1/hooks/stop', body)

  if (res?.pullAdvised) {
    // Stop is a safe point (§5): the pull runs inline here, never mid-edit. The
    // fetch is bounded so a slow network degrades to a skipped pull, not a hook
    // killed mid-rebase; a skipped pull is re-advised at the next safe point.
    const fetched = gitTimed(root, STOP_FETCH_TIMEOUT_MS, 'fetch', 'origin', config.liveBranch).ok
    if (fetched) {
      // After this session's own squash merge, live already contains the branch
      // tip's net work (hub reports it as syncedTip). Rebasing would replay the
      // individual micro-commits onto their squashed result and self-conflict;
      // the correct pull is a hard reset onto live. Local commits made after the
      // synced tip keep the rebase path — a reset would discard them. So does a
      // dirty tracked tree (a tool interrupted before its micro-commit, a human
      // hand-edit): a hard reset would silently destroy the uncommitted edits,
      // while the rebase path refuses on a dirty tree without starting and
      // reports pullFailed — the pull is re-advised at the next safe point.
      const status = git(root, 'status', '--porcelain', '--untracked-files=no')
      const treeClean = status.ok && status.out === ''
      const resetSafe = treeClean && res.syncedTip !== undefined && headContainedIn(root, res.syncedTip)
      const pulled = resetSafe
        ? git(root, 'reset', '--hard', `origin/${config.liveBranch}`).ok
        : git(root, 'rebase', `origin/${config.liveBranch}`).ok
      if (!pulled) {
        if (!resetSafe) git(root, 'rebase', '--abort')
        await hubPost<HookResponse>(config.hubUrl, '/v1/hooks/stop', { ...body, pullFailed: true })
      } else {
        const baseSha = mergeBaseWithLive(root, config.liveBranch)
        if (local !== null && baseSha !== null) {
          local.baseSha = baseSha
          writeLocal(root, local)
        }
        // Success signal: the hub clears the degraded badge and stamps lastPullAt.
        await hubPost<HookResponse>(config.hubUrl, '/v1/hooks/stop', {
          ...body,
          ...(baseSha !== null ? { baseSha } : {}),
          pullOk: true,
        })
      }
    }
  }

  if (res?.context) {
    emitAndExit({ hookSpecificOutput: { hookEventName: 'Stop', additionalContext: res.context } })
    return
  }
  process.exit(0)
}

/* ------------------------------- session-end ------------------------------ */

async function modeSessionEnd(input: HookStdin): Promise<void> {
  const root = resolveRoot(input)
  const config = readConfig(root)
  const local = readLocal(root)
  const sessionId = input.session_id ?? local?.lastSessionId
  if (config !== null && sessionId) {
    await hubPost<HookResponse>(config.hubUrl, '/v1/hooks/session-end', hookCommon(sessionId, local, Date.now()))
  }
  const pidFile = heartbeatPidPath(root)
  const pid = readPid(pidFile)
  if (pid !== null) {
    try {
      process.kill(pid, 'SIGTERM')
    } catch {
      // already gone
    }
  }
  rmSync(pidFile, { force: true })
  process.exit(0)
}

/* -------------------------------- heartbeat ------------------------------- */

async function modeHeartbeat(argv: string[]): Promise<void> {
  const root = resolveRoot({})
  const config = readConfig(root)
  const sessionId = flag(argv, 'session')
  if (config === null || !sessionId) process.exit(0)
  const claudePid = Number(flag(argv, 'claude-pid') ?? '')
  const pidFile = heartbeatPidPath(root)
  // Self-register: identical value to what session-start writes, so the write
  // order between parent and child never matters.
  writeFileSync(pidFile, String(process.pid) + '\n')

  let consecutiveFailures = 0
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
  for (;;) {
    await sleep(HEARTBEAT_INTERVAL_MS)
    if (readPid(pidFile) !== process.pid) process.exit(0) // pidfile deleted or superseded
    // Tether: the Claude process this daemon serves is gone (crash, kill -9,
    // closed terminal — none of which fire SessionEnd). Stopping the heartbeats
    // lets the hub's idle→stale→gone ladder run for the dead session.
    if (Number.isInteger(claudePid) && claudePid > 0 && !pidAlive(claudePid)) {
      rmSync(pidFile, { force: true })
      process.exit(0)
    }
    const local = readLocal(root)
    const res = await hubPost<HookResponse>(
      config.hubUrl,
      '/v1/hooks/heartbeat',
      hookCommon(sessionId, local, Date.now()),
    )
    consecutiveFailures = res === null ? consecutiveFailures + 1 : 0
    if (res?.unknownSession) await reRegisterSession(root, config, sessionId)
    if (consecutiveFailures >= 20) {
      rmSync(pidFile, { force: true })
      process.exit(0)
    }
  }
}

/* ------------------------------- pre-commit ------------------------------- */

async function modePreCommit(): Promise<void> {
  const root = resolveRoot({})
  const violations = stagedLeaseViolations({
    staged: stagedFiles(root),
    cache: readCache(root),
    now: Date.now(),
    ownSessionIds: ownSessionIds(undefined, readLocal(root)),
  })
  if (violations.length === 0) process.exit(0)
  process.stderr.write(
    commitBlockedByLeases(
      violations.map((v) => ({ path: v.path, holderName: v.holderName, expiresAt: v.expiresAt })),
    ) + '\n',
    () => process.exit(1),
  )
}

/* ---------------------------------- main ---------------------------------- */

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  const mode = argv[0] ?? ''
  const input = STDIN_MODES.has(mode) ? parseStdin(await readStdin()) : {}

  switch (mode) {
    case 'pre-l1':
      return modePreL1(input)
    case 'session-start':
      return modeSessionStart(input)
    case 'post-tool-use':
      return modePostToolUse(input)
    case 'stop':
      return modeStop(input)
    case 'session-end':
      return modeSessionEnd(input)
    case 'heartbeat':
      return modeHeartbeat(argv)
    case 'bg-sync':
      return modeBgSync()
    case 'pre-commit':
      return modePreCommit()
    default:
      process.exit(0)
  }
}

main().catch(() => process.exit(0))
