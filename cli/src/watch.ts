// `switchboard watch` — presence, sync and awareness for ANY agent that edits through
// git (aider, Codex CLI, Cursor, a human). It registers a synthetic session through
// the same authenticated hook surface a real session uses, heartbeats, micro-commits
// detected edits through the same sweep, and PRINTS the room's facts (leases held by
// peers, denial-shaped notices) — it cannot gate a foreign agent and never pretends
// to. Unenrolled clones are refused: the watcher is a client of the closed hook
// surface, not a bypass of it.

import { randomUUID } from 'node:crypto'
import { rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'

import { bearerToken } from './auth.ts'
import { heartbeatPidPath, readConfig, readLocal, writeCache, writeLocal } from './files.ts'
import type { SwitchboardConfig } from './files.ts'
import { gitUserName, headSha, mergeBaseWithLive } from './git.ts'
import type { HookResponse, PostToolUseBody, SessionStartBody } from './wire.ts'

/** Sweep cadence when --interval is absent. */
const DEFAULT_INTERVAL_MS = 2_000

/** Below this the loop is mostly git forks; a human wanting faster has to say so twice. */
const MIN_INTERVAL_MS = 50

type Hookmain = typeof import('./hookmain.ts')

/**
 * hookmain.ts is the hook bundle's entrypoint: its mode dispatch runs at module
 * evaluation, and under this CLI's argv it would answer by exiting the whole
 * process. The global below is how an importer tells that dispatch to stand
 * down (see the guard at the bottom of hookmain.ts); the import is dynamic so
 * the sentinel is set strictly before the module evaluates — a static import
 * would run first.
 */
async function loadHookmain(): Promise<Hookmain> {
  ;(globalThis as Record<string, unknown>).__switchboardHookmainAsLibrary = true
  return import('./hookmain.ts')
}

function flagValue(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(`--${name}`)
  if (i < 0) return undefined
  const v = argv[i + 1]
  // `--name --interval 500` must not register a session called '--interval' on the
  // board: the next flag is not a value, it is the absence of one.
  return v !== undefined && !v.startsWith('--') ? v : undefined
}

/**
 * The registration a real session sends (hookmain modeSessionStart), rebuilt from
 * current git state so the same body serves both the initial POST and a
 * re-registration after the hub reports unknownSession. agentKind 'watch' is the
 * one honest difference: the board can say what kind of thing this session is.
 * Identity still rides the bearer token — every field here is a claim.
 */
function registrationBody(
  hm: Hookmain,
  root: string,
  config: SwitchboardConfig,
  sessionId: string,
  name: string,
  workBranch: string,
): SessionStartBody {
  const local = readLocal(root)
  return {
    ...hm.hookCommon(sessionId, local, Date.now()),
    humanName: name,
    cwd: root,
    workBranch,
    baseSha: mergeBaseWithLive(root, config.liveBranch) ?? headSha(root) ?? local?.baseSha ?? 'unknown',
    agentKind: 'watch',
    ...(local?.machineToken ? { machineToken: local.machineToken } : {}),
  }
}

/**
 * startHeartbeat's body (hookmain.ts), copied rather than called for one line:
 * that function tethers the daemon to process.ppid — the Claude process that
 * spawned the hook. Here there is no Claude process; the watcher itself is the
 * session's lifetime, so the daemon tethers to THIS pid and a killed watcher
 * (kill -9, a closed terminal — the ends the signal handlers never see) still
 * stops beating and lets the hub's liveness ladder run.
 */
function startWatchHeartbeat(hm: Hookmain, root: string, sessionId: string): void {
  const pidFile = heartbeatPidPath(root)
  const stale = hm.readPid(pidFile)
  if (stale !== null && hm.pidAlive(stale)) {
    try {
      process.kill(stale, 'SIGTERM')
    } catch {
      // raced its own exit
    }
  }
  rmSync(pidFile, { force: true })
  const pid = hm.spawnDetachedHook(root, [
    'heartbeat',
    '--session',
    sessionId,
    '--claude-pid',
    String(process.pid),
  ])
  if (pid !== null) writeFileSync(pidFile, String(pid) + '\n')
}

/**
 * One pass of the loop: the exact Bash-attribution sweep a real session runs,
 * reported through the same post-tool-use body, with the same response handling
 * (lease cache, re-register, detached bg-sync). The one difference is where the
 * hub's words land: a hook feeds them to an agent's context, this prints them —
 * awareness is stdout here, because the foreign agent cannot be gated and the
 * human driving it can still be told.
 */
async function sweepOnce(
  hm: Hookmain,
  root: string,
  config: SwitchboardConfig,
  sessionId: string,
  name: string,
  workBranch: string,
): Promise<void> {
  const commitInfo = hm.microCommitSweep(root, sessionId)
  // A clean tree already fast-exited inside the sweep on one git fork.
  if (!commitInfo.commit) return
  const paths = hm.sweptPaths(commitInfo.commit.files, commitInfo.renames ?? [])
  const local = readLocal(root)
  const body: PostToolUseBody = {
    ...hm.hookCommon(sessionId, local, Date.now()),
    toolName: 'watch',
    paths,
    ...commitInfo,
    baseSha: mergeBaseWithLive(root, config.liveBranch) ?? local?.baseSha ?? undefined,
  }
  const res = await hm.hubCall<HookResponse>({
    root,
    hubUrl: config.hubUrl,
    endpoint: '/v1/hooks/post-tool-use',
    body,
    local,
  })
  if (res?.leaseSnapshot) writeCache(root, { fetchedAt: Date.now(), leases: res.leaseSnapshot })
  if (res?.unknownSession) {
    // Missed or lost registration (hub restarted, hook timeout): re-POST it with
    // the watch identity — hookmain's reRegisterSession would restate this
    // session as agentKind 'claude-code' under the git user's name.
    await hm.hubCall<HookResponse>({
      root,
      hubUrl: config.hubUrl,
      endpoint: '/v1/hooks/session-start',
      body: registrationBody(hm, root, config, sessionId, name, workBranch),
    })
  }
  // Network git work stays detached, exactly as the hooks keep it.
  hm.spawnDetachedHook(root, ['bg-sync'])
  console.log(`swept ${paths.join(', ')} into ${commitInfo.commit.sha.slice(0, 8)}`)
  if (typeof res?.reason === 'string' && res.reason.length > 0) console.log(res.reason)
  if (typeof res?.context === 'string' && res.context.length > 0) console.log(res.context)
}

export async function watchCommand(argv: string[]): Promise<number> {
  const root = process.cwd()
  const config = readConfig(root)
  if (config === null) {
    console.error('no .switchboard/config.json here — run switchboard init first')
    return 1
  }
  if (bearerToken(readLocal(root)) === undefined) {
    console.error('this clone is not enrolled, so there is no credential to register a watch session with.')
    console.error('The watcher is a client of the same authenticated hook surface as every session, never')
    console.error('a bypass of it: run switchboard join --hub <url> --key <join-key> first.')
    return 1
  }
  const rawInterval = flagValue(argv, 'interval')
  if (argv.includes('--interval') && rawInterval === undefined) {
    console.error('--interval needs a value in milliseconds')
    return 1
  }
  const intervalMs = rawInterval === undefined ? DEFAULT_INTERVAL_MS : Number(rawInterval)
  if (!Number.isFinite(intervalMs) || intervalMs < MIN_INTERVAL_MS) {
    console.error(`--interval needs milliseconds, ${MIN_INTERVAL_MS} or more`)
    return 1
  }
  const rawName = flagValue(argv, 'name')
  if (argv.includes('--name') && rawName === undefined) {
    console.error('--name needs a value')
    return 1
  }
  const name = rawName ?? `watch:${gitUserName(root) ?? os.userInfo().username}`

  const hm = await loadHookmain()

  // One heartbeat daemon per clone (heartbeat.pid is per-clone, not per-session):
  // starting a watch here would SIGTERM a live Claude Code session's daemon and walk
  // that session to stale on the board. Refuse while one beats — a watcher is for
  // agents WITHOUT hooks, and a hooked session in the same clone already has presence.
  const standingPid = hm.readPid(heartbeatPidPath(root))
  if (standingPid !== null && hm.pidAlive(standingPid)) {
    const prior = readLocal(root)
    console.error(
      `a heartbeat daemon is already beating in this clone (pid ${standingPid}${prior?.lastSessionId ? `, session ${prior.lastSessionId.slice(0, 8)}` : ''}) — probably a live Claude Code session.`,
    )
    console.error('watch would displace it and the board would show that session going stale.')
    console.error('Run the watcher in its own clone, or end the hooked session first.')
    return 1
  }

  const sessionId = randomUUID()
  const local = hm.ensureLocal(root, sessionId)
  // The heartbeat daemon this command starts runs the transcript pump on every beat,
  // keyed by local.json's pointers. A transcriptPath left by an earlier Claude session
  // in this clone would be pumped again — an OLD conversation restated to the hub
  // under the WATCH session's id. There is no transcript here; the pointers go.
  delete local.transcriptPath
  delete local.transcriptTail
  const workBranch = hm.ensureWorkBranch(root, config, sessionId)
  const baseSha = mergeBaseWithLive(root, config.liveBranch) ?? headSha(root) ?? 'unknown'
  local.baseSha = baseSha
  writeLocal(root, local)

  const reply = await hm.hubCallRaw<HookResponse>({
    root,
    hubUrl: config.hubUrl,
    endpoint: '/v1/hooks/session-start',
    body: registrationBody(hm, root, config, sessionId, name, workBranch),
    timeoutMs: 4500,
  })
  // Hooks fail open on a 401 because they must never stall an agent's turn; this
  // command IS the turn, so the same answer is a refusal it can state plainly.
  if (reply?.status === 401) {
    console.error(`the hub at ${config.hubUrl} refused this clone's credential — re-enrol with switchboard join --hub <url> --key <join-key>`)
    return 1
  }
  // The same honesty for every other non-answer: hooks shrug these off because an
  // agent's turn must never stall, but this command IS the turn, and a watcher that
  // prints "registered" over a dead hub would loop invisibly for hours.
  if (reply === null) {
    console.error(`the hub at ${config.hubUrl} did not answer — is it running? \`switchboard status\` checks.`)
    return 1
  }
  if (reply.status < 200 || reply.status >= 300) {
    console.error(`the hub at ${config.hubUrl} answered ${reply.status} to the registration — see its log.`)
    return 1
  }
  const res = reply.body
  if (res?.leaseSnapshot) writeCache(root, { fetchedAt: Date.now(), leases: res.leaseSnapshot })

  startWatchHeartbeat(hm, root, sessionId)

  console.log(`registered as ${name} (session ${sessionId.slice(0, 8)}, branch ${workBranch}); sweeping every ${intervalMs}ms`)
  console.log('gating in this mode is advisory-print-only: the room\'s facts land here, not in the agent. Ctrl-C ends the session.')
  if (typeof res?.context === 'string' && res.context.length > 0) console.log(res.context)

  let ending = false
  const end = async (): Promise<void> => {
    if (ending) return
    ending = true
    // Same body a real SessionEnd sends (hookmain modeSessionEnd): the bare hook
    // common, then the heartbeat daemon is stopped through its pidfile.
    await hm.hubCall<HookResponse>({
      root,
      hubUrl: config.hubUrl,
      endpoint: '/v1/hooks/session-end',
      body: hm.hookCommon(sessionId, readLocal(root), Date.now()),
    })
    const pidFile = heartbeatPidPath(root)
    const pid = hm.readPid(pidFile)
    if (pid !== null) {
      try {
        process.kill(pid, 'SIGTERM')
      } catch {
        // already gone
      }
    }
    rmSync(pidFile, { force: true })
    console.log('watch session ended')
    process.exit(0)
  }
  process.on('SIGINT', () => {
    void end()
  })
  process.on('SIGTERM', () => {
    void end()
  })

  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
  for (;;) {
    await sleep(intervalMs)
    if (ending) return 0
    await sweepOnce(hm, root, config, sessionId, name, workBranch)
  }
}
