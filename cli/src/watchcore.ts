// The session machinery `switchboard watch` and `switchboard run` share: guard,
// register, heartbeat, sweep, end. A watcher and a wrapped command are the same
// thing to the hub — a synthetic session over the closed hook surface whose
// facts land on stdout because the foreign agent inside it cannot be gated.
// The one difference between the two commands is who owns the lifetime: watch
// runs until Ctrl-C, run runs until its child exits.

import { randomUUID } from 'node:crypto'
import { rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'

import { bearerToken } from './auth.ts'
import {
  heartbeatPidPath,
  invalidConfigMessage,
  readConfig,
  readConfigState,
  readLocal,
  writeCache,
  writeLocal,
} from './files.ts'
import type { SwitchboardConfig } from './files.ts'
import { currentBranch, git, gitUserName, headSha, mergeBaseWithLive } from './git.ts'
import { recordUntracked, takeNotice } from './leftout.ts'
import { pidAlive, readPid } from './pid.ts'
import type { AgentKind, HookResponse, PostToolUseBody, SessionStartBody } from './wire.ts'

export type Hookmain = typeof import('./hookmain.ts')

/**
 * hookmain.ts is the hook bundle's entrypoint: its mode dispatch runs at module
 * evaluation, and under this CLI's argv it would answer by exiting the whole
 * process. The global below is how an importer tells that dispatch to stand
 * down (see the guard at the bottom of hookmain.ts); the import is dynamic so
 * the sentinel is set strictly before the module evaluates — a static import
 * would run first.
 */
export async function loadHookmain(): Promise<Hookmain> {
  ;(globalThis as Record<string, unknown>).__switchboardHookmainAsLibrary = true
  return import('./hookmain.ts')
}

/** An open synthetic session: everything a sweep loop needs, plus how to end it. */
export type WatchSession = {
  hm: Hookmain
  root: string
  config: SwitchboardConfig
  sessionId: string
  name: string
  kind: AgentKind
  workBranch: string
  /** Sweep bookkeeping: the last HEAD this session accounted for (see sweepOnce). */
  state: { lastHead: string | null }
  /** First registration's context lines, for the caller to print. */
  context: string | null
  /** SessionEnd + heartbeat teardown; safe to call once. */
  end(): Promise<void>
}

/**
 * The registration a real session sends (hookmain modeSessionStart), rebuilt from
 * current git state so the same body serves both the initial POST and a
 * re-registration after the hub reports unknownSession. The kind states what is
 * actually running ('watch', 'aider', ...), and promptChannel is false in every
 * case: a wrapper has no way to render a delivered prompt into the foreign
 * agent, and saying so is what makes the board refuse steering with the reason.
 * Identity still rides the bearer token — every field here is a claim.
 */
export function registrationBody(
  hm: Hookmain,
  root: string,
  config: SwitchboardConfig,
  sessionId: string,
  name: string,
  kind: AgentKind,
  workBranch: string,
): SessionStartBody {
  const local = readLocal(root)
  return {
    ...hm.hookCommon(sessionId, local, Date.now()),
    humanName: name,
    cwd: root,
    workBranch,
    baseSha: mergeBaseWithLive(root, config.liveBranch) ?? headSha(root) ?? local?.baseSha ?? 'unknown',
    agentKind: kind,
    promptChannel: false,
    ...(local?.machineToken ? { machineToken: local.machineToken } : {}),
  }
}

/**
 * startHeartbeat's body (hookmain.ts), copied rather than called for one line:
 * that function tethers the daemon to process.ppid — the harness process that
 * spawned the hook. Here there is no such process; the watcher itself is the
 * session's lifetime, so the daemon tethers to THIS pid and a killed watcher
 * (kill -9, a closed terminal — the ends the signal handlers never see) still
 * stops beating and lets the hub's liveness ladder run.
 */
export function startWatchHeartbeat(hm: Hookmain, root: string, sessionId: string): void {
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
  const pid = hm.spawnDetachedHook(root, ['heartbeat', '--session', sessionId, '--claude-pid', String(process.pid)])
  if (pid !== null) writeFileSync(pidFile, String(pid) + '\n')
}

/**
 * The paths foreign commits changed since the sweep last looked. Only a strict
 * fast-forward is readable this way: after a rewrite (a rebase, a reset — ours
 * or a human's) `lastHead` is no longer an ancestor of HEAD and any diff against
 * it would attribute OTHER work to this session, so the caller resyncs its
 * bookmark and reports nothing. Over-reporting is the failure mode that turns
 * an advisory room's facts into fiction; silence for one tick is nothing.
 */
function foreignCommitPaths(root: string, lastHead: string, head: string): string[] | null {
  const anc = git(root, 'merge-base', '--is-ancestor', lastHead, head)
  if (!anc.ok) return null
  const diff = git(root, 'diff', '--name-only', `${lastHead}..${head}`)
  if (!diff.ok) return null
  return diff.out.split('\n').filter((l) => l.length > 0)
}

/**
 * One pass of the loop, two detectors:
 *
 *  1. A dirty tree — the exact Bash-attribution sweep a real session runs,
 *     reported through the same post-tool-use body.
 *  2. A moved HEAD with a clean tree — an agent that commits for itself (aider
 *     auto-commits every edit, with --no-verify). The sweep never sees its
 *     files dirty, so without this the room would learn about aider's work
 *     only when a human pushed it. The commits are reported as they stand;
 *     nothing is rewritten — a second committer's history is its own.
 *
 * The response handling is the hooks' own (lease cache, re-register, detached
 * bg-sync). The one difference is where the hub's words land: a hook feeds them
 * to an agent's context, this prints them — awareness is stdout here, because
 * the foreign agent cannot be gated and the human driving it can still be told.
 */
export async function sweepOnce(session: WatchSession): Promise<void> {
  const { hm, root, config, sessionId, state } = session
  const commitInfo = hm.microCommitSweep(root, sessionId)
  const leftOut = takeNotice(root, sessionId)
  if (leftOut !== null) console.log(leftOut)
  let body: PostToolUseBody | null = null
  let announced = ''
  if (commitInfo.commit) {
    const paths = hm.sweptPaths(commitInfo.commit.files, commitInfo.renames ?? [])
    // A dirty tree and a foreign commit can land in the same tick (aider commits
    // a file, then leaves another dirty). The sweep commit sits on top, so the
    // foreign commits are the span from the last bookmark to its PARENT — jump
    // the bookmark without reading them and their paths are never reported.
    if (state.lastHead !== null) {
      const parent = git(root, 'rev-parse', `${commitInfo.commit.sha}^`)
      if (parent.ok && parent.out !== state.lastHead) {
        for (const p of foreignCommitPaths(root, state.lastHead, parent.out) ?? []) {
          if (!paths.includes(p)) paths.push(p)
        }
      }
    }
    body = {
      ...hm.hookCommon(sessionId, readLocal(root), Date.now()),
      toolName: 'watch',
      paths,
      ...commitInfo,
      baseSha: mergeBaseWithLive(root, config.liveBranch) ?? readLocal(root)?.baseSha ?? undefined,
    }
    state.lastHead = commitInfo.commit.sha
    announced = `swept ${paths.join(', ')} into ${commitInfo.commit.sha.slice(0, 8)}`
  } else {
    const head = headSha(root)
    if (head === null) return
    if (state.lastHead === null || state.lastHead === head) {
      state.lastHead = head
      return
    }
    const paths = foreignCommitPaths(root, state.lastHead, head)
    state.lastHead = head
    if (paths === null) return // history rewritten under us: resynced, nothing to claim
    const branch = currentBranch(root) ?? 'unknown'
    body = {
      ...hm.hookCommon(sessionId, readLocal(root), Date.now()),
      toolName: 'watch',
      paths,
      commit: { sha: head, files: paths, branch },
      baseSha: mergeBaseWithLive(root, config.liveBranch) ?? readLocal(root)?.baseSha ?? undefined,
    }
    announced =
      paths.length > 0
        ? `reported ${paths.join(', ')} from ${head.slice(0, 8)} (committed by the agent itself)`
        : `reported ${head.slice(0, 8)} (committed by the agent itself)`
  }

  const res = await hm.hubCall<HookResponse>({
    root,
    hubUrl: config.hubUrl,
    endpoint: '/v1/hooks/post-tool-use',
    body,
    local: readLocal(root),
  })
  if (res?.leaseSnapshot) writeCache(root, { fetchedAt: Date.now(), leases: res.leaseSnapshot })
  if (res?.unknownSession) {
    // Missed or lost registration (hub restarted, hook timeout): re-POST it with
    // this session's own kind — hookmain's reRegisterSession would restate it
    // as whatever the last hooked session in this clone was.
    await hm.hubCall<HookResponse>({
      root,
      hubUrl: config.hubUrl,
      endpoint: '/v1/hooks/session-start',
      body: registrationBody(hm, root, config, sessionId, session.name, session.kind, session.workBranch),
    })
  }
  // Network git work stays detached, exactly as the hooks keep it.
  hm.spawnDetachedHook(root, ['bg-sync'])
  console.log(announced)
  if (typeof res?.reason === 'string' && res.reason.length > 0) console.log(res.reason)
  if (typeof res?.context === 'string' && res.context.length > 0) console.log(res.context)
}

/**
 * Guards, registration, heartbeat — everything up to the loop, shared verbatim
 * between watch and run. A string return is the refusal already printed; the
 * caller just exits 1 with it.
 */
export async function openWatchSession(args: {
  name?: string | undefined
  kind: AgentKind
  namePrefix: string
}): Promise<WatchSession | number> {
  const root = process.cwd()
  if (readConfigState(root).kind === 'invalid') {
    console.error(invalidConfigMessage())
    return 1
  }
  const config = readConfig(root)
  if (config === null) {
    console.error('no .switchboard/config.json here. Run switchboard init first.')
    return 1
  }
  if (bearerToken(readLocal(root)) === undefined) {
    console.error('this clone is not enrolled, so there is no credential to register a session with.')
    console.error('This command is a client of the same authenticated hook surface as every session, never')
    console.error('a bypass of it: run switchboard join --hub <url> --key <join-key> first.')
    return 1
  }
  const name = args.name ?? `${args.namePrefix}:${gitUserName(root) ?? os.userInfo().username}`

  const hm = await loadHookmain()

  // One heartbeat daemon per clone (heartbeat.pid is per-clone, not per-session):
  // starting one here would SIGTERM a live hooked session's daemon and walk that
  // session to stale on the board. Refuse while one beats — this command is for
  // agents WITHOUT hooks, and a hooked session in the same clone already has presence.
  const standingPid = readPid(heartbeatPidPath(root))
  if (standingPid !== null && pidAlive(standingPid)) {
    const prior = readLocal(root)
    console.error(
      `a heartbeat daemon is already beating in this clone (pid ${standingPid}${prior?.lastSessionId ? `, session ${prior.lastSessionId.slice(0, 8)}` : ''}), probably a live hooked session.`,
    )
    console.error('this command would displace it and the board would show that session going stale.')
    console.error('Run it in its own clone, or end the hooked session first.')
    return 1
  }

  const sessionId = randomUUID()
  const local = hm.ensureLocal(root, sessionId)
  // The heartbeat daemon this command starts runs the transcript pump on every beat,
  // keyed by local.json's pointers. A transcriptPath left by an earlier Claude session
  // in this clone would be pumped again — an OLD conversation restated to the hub
  // under THIS session's id. There is no transcript here; the pointers go.
  delete local.transcriptPath
  delete local.transcriptTail
  local.agentKind = args.kind
  const workBranch = hm.ensureWorkBranch(root, config, sessionId)
  const baseSha = mergeBaseWithLive(root, config.liveBranch) ?? headSha(root) ?? 'unknown'
  local.baseSha = baseSha
  writeLocal(root, local)
  recordUntracked(root, sessionId)

  const reply = await hm.hubCallRaw<HookResponse>({
    root,
    hubUrl: config.hubUrl,
    endpoint: '/v1/hooks/session-start',
    body: registrationBody(hm, root, config, sessionId, name, args.kind, workBranch),
    timeoutMs: 4500,
  })
  // Hooks fail open on a 401 because they must never stall an agent's turn; this
  // command IS the turn, so the same answer is a refusal it can state plainly.
  if (reply?.status === 401) {
    console.error(
      `the hub at ${config.hubUrl} refused this clone's credential. Re-enrol with switchboard join --hub <url> --key <join-key>`,
    )
    return 1
  }
  // The same honesty for every other non-answer: hooks shrug these off because an
  // agent's turn must never stall, but this command IS the turn, and a session that
  // prints "registered" over a dead hub would loop invisibly for hours.
  if (reply === null) {
    console.error(`the hub at ${config.hubUrl} did not answer. Is it running? \`switchboard status\` checks.`)
    return 1
  }
  if (reply.status < 200 || reply.status >= 300) {
    console.error(`the hub at ${config.hubUrl} answered ${reply.status} to the registration. See its log.`)
    return 1
  }
  const res = reply.body
  if (res?.leaseSnapshot) writeCache(root, { fetchedAt: Date.now(), leases: res.leaseSnapshot })

  startWatchHeartbeat(hm, root, sessionId)

  let ended = false
  const session: WatchSession = {
    hm,
    root,
    config,
    sessionId,
    name,
    kind: args.kind,
    workBranch,
    state: { lastHead: headSha(root) },
    context: [res?.context, takeNotice(root, sessionId)].filter(Boolean).join('\n\n') || null,
    async end() {
      if (ended) return
      ended = true
      // Local teardown FIRST, network second: the daemon and its pidfile are
      // ours to stop whether or not the hub answers, and the session-end POST
      // is the slow part — an exit racing it (a SIGTERM handler losing to the
      // main loop's own return) must never leave the pidfile behind.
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
      // Same body a real SessionEnd sends (hookmain modeSessionEnd).
      await hm.hubCall<HookResponse>({
        root,
        hubUrl: config.hubUrl,
        endpoint: '/v1/hooks/session-end',
        body: hm.hookCommon(sessionId, readLocal(root), Date.now()),
      })
    },
  }
  return session
}
