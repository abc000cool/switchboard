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
  gitUserName,
  hasStagedChanges,
  headSha,
  mergeBaseWithLive,
  repoRelative,
  stagedFiles,
  stagedRenames,
} from './git.ts'
import { hubPost } from './hub.ts'
import { decidePreL1, stagedLeaseViolations } from './l1.ts'
import { commitBlockedByLeases } from './strings.ts'
import type { HookResponse, PostToolUseBody, SessionStartBody, StopBody } from './wire.ts'

const PRE_COMMIT_MARKER = '# installed by switchboard (L2 lease guard)'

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
  if (branch !== config.baseBranch) return branch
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
  const pid = spawnDetachedHook(root, ['heartbeat', '--session', sessionId])
  if (pid !== null) writeFileSync(pidFile, String(pid) + '\n')
}

function registerMcpOnce(root: string, config: SwitchboardConfig, local: LocalState): void {
  if (local.mcpRegistered) return
  if (process.env.SWITCHBOARD_SKIP_MCP === '1') return
  const url = `${config.hubUrl}/v1/mcp?t=${local.machineToken}`
  const r = spawnSync(
    'claude',
    ['mcp', 'add', '--transport', 'http', '--scope', 'local', 'switchboard', url],
    { cwd: root, timeout: 8000, stdio: 'ignore' },
  )
  // Only a confirmed success sets the once-marker, so a missing `claude` binary
  // retries at the next session start instead of never registering.
  if (!r.error && r.status === 0) {
    local.mcpRegistered = true
    writeLocal(root, local)
  }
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
  registerMcpOnce(root, config, local)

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
  if (res?.context) {
    emitAndExit({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: res.context } })
    return
  }
  process.exit(0)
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
  if (relPath !== null && toolName !== 'Bash') {
    commitInfo = microCommit(root, sessionId, toolName, relPath)
  }

  const command =
    toolName === 'Bash' && typeof input.tool_input?.command === 'string' ? input.tool_input.command : undefined
  const exitCode = toolName === 'Bash' ? bashExitCode(input.tool_response) : undefined

  const now = Date.now()
  const body: PostToolUseBody = {
    ...hookCommon(sessionId, local, now),
    toolName,
    paths: relPath !== null ? [relPath] : [],
    ...commitInfo,
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(command !== undefined ? { command: command.slice(0, 500) } : {}),
    baseSha: mergeBaseWithLive(root, config.liveBranch) ?? local?.baseSha ?? undefined,
  }
  const res = await hubPost<HookResponse>(config.hubUrl, '/v1/hooks/post-tool-use', body)
  if (res?.leaseSnapshot) writeCache(root, { fetchedAt: Date.now(), leases: res.leaseSnapshot })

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
    // Stop is a safe point (§5): the pull runs inline here, never mid-edit.
    const fetched = git(root, 'fetch', 'origin', config.liveBranch).ok
    const rebased = fetched && git(root, 'rebase', `origin/${config.liveBranch}`).ok
    if (fetched && !rebased) {
      git(root, 'rebase', '--abort')
      await hubPost<HookResponse>(config.hubUrl, '/v1/hooks/stop', { ...body, pullFailed: true })
    } else if (rebased && local !== null) {
      local.baseSha = mergeBaseWithLive(root, config.liveBranch) ?? local.baseSha
      writeLocal(root, local)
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
  const pidFile = heartbeatPidPath(root)
  // Self-register: identical value to what session-start writes, so the write
  // order between parent and child never matters.
  writeFileSync(pidFile, String(process.pid) + '\n')

  let consecutiveFailures = 0
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
  for (;;) {
    await sleep(20_000)
    if (readPid(pidFile) !== process.pid) process.exit(0) // pidfile deleted or superseded
    const local = readLocal(root)
    const ok = await hubPost<HookResponse>(
      config.hubUrl,
      '/v1/hooks/heartbeat',
      hookCommon(sessionId, local, Date.now()),
    )
    consecutiveFailures = ok === null ? consecutiveFailures + 1 : 0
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
