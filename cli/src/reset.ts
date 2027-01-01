// `switchboard reset` — return THIS clone to a pre-session state between demo
// runs: per-clone identity and cache gone, heartbeat stopped, back on the base
// branch with the local switchboard/* branches deleted.
//
// Deliberately out of scope: the hub's data dir (it lives on the hub machine and
// deleting it is the hub operator's call) and the remote switchboard/* branches
// (deleting those affects every other clone). Both are printed, not performed.

import { existsSync, readFileSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import readline from 'node:readline/promises'

import {
  bgSyncPidPath,
  cachePath,
  heartbeatPidPath,
  invalidConfigMessage,
  localPath,
  readConfig,
  readConfigState,
  readLocal,
  servePidPath,
  transcriptLockPath,
  writeLocal,
} from './files.ts'
import { currentBranch, git } from './git.ts'
import { GITIGNORE_LINES } from './init.ts'
import { forgetLeftOut, leftOutBySomeSession } from './leftout.ts'
import { removeLocalMcpRegistration } from './mcpjson.ts'

/**
 * The files `switchboard init` itself installs. A freshly-installed clone has all
 * of them uncommitted, and reset clears per-clone state only — local.json,
 * cache.json, the pidfiles, the local switchboard/* branches — so it never reads,
 * writes or deletes any of these. The dirty-tree refusal exists to protect a
 * human's uncommitted WORK from a command that moves the branch out from under
 * it; counting the installer's own output as that work made the recovery command
 * unusable at exactly the moment a fresh install might need it.
 */
const INSTALLED_FILES = ['.claude/settings.json', '.mcp.json', 'CLAUDE.md']

export function isInstalledPath(p: string): boolean {
  return p === '.switchboard' || p.startsWith('.switchboard/') || INSTALLED_FILES.includes(p)
}

const GITIGNORE = '.gitignore'

function lineSet(text: string): Set<string> {
  return new Set(
    text
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0),
  )
}

/**
 * `.gitignore` is the one install file `init` only APPENDS to — the rest of it is
 * the repo's own, and a human's uncommitted edit to it has to keep stopping a
 * reset. So it counts as switchboard's only when every line that differs from the
 * committed version is one of the entries init adds. An unreadable file or a git
 * that will not answer is treated as the human's, which is the refusing side.
 */
function gitignoreIsOnlyOurs(root: string): boolean {
  let now: Set<string>
  try {
    now = lineSet(readFileSync(path.join(root, GITIGNORE), 'utf8'))
  } catch {
    return false
  }
  const committed = git(root, 'show', `HEAD:${GITIGNORE}`)
  // No committed .gitignore (a fresh repo, or one where init created the file):
  // every line in it has to be one of ours.
  const head = committed.ok ? lineSet(committed.out) : new Set<string>()
  for (const line of now) if (!head.has(line) && !GITIGNORE_LINES.includes(line)) return false
  for (const line of head) if (!now.has(line)) return false
  return true
}

export type StatusEntry = { status: string; path: string; from?: string }

/**
 * `git status --porcelain -z` into entries. NUL-delimited rather than line-based
 * because a path with a space, a quote or a newline in it is a path git will
 * quote in the line format and hand over verbatim here; a rename's source is the
 * NEXT token, not part of the entry (the same shape serve.ts parses).
 */
export function parsePorcelainZ(out: string): StatusEntry[] {
  const tokens = out.split('\0').filter((t) => t.length > 0)
  const entries: StatusEntry[] = []
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i]
    if (entry === undefined || entry.length < 4) continue
    const status = entry.slice(0, 2)
    const to = entry.slice(3)
    if (entry[0] === 'R' || entry[0] === 'C') {
      const from = tokens[++i]
      entries.push(from === undefined ? { status, path: to } : { status, path: to, from })
    } else {
      entries.push({ status, path: to })
    }
  }
  return entries
}

/**
 * Split a dirty tree into switchboard's own installed files and everything else.
 * A rename counts as switchboard's only when BOTH ends are — moving CLAUDE.md
 * somewhere else is a human's edit to a human's file, whoever wrote it first.
 */
export function splitStatusEntries(
  entries: StatusEntry[],
  gitignoreIsOurs: (path: string) => boolean = () => false,
): { own: StatusEntry[]; foreign: StatusEntry[] } {
  const own: StatusEntry[] = []
  const foreign: StatusEntry[] = []
  for (const e of entries) {
    const installed = isInstalledPath(e.path) && (e.from === undefined || isInstalledPath(e.from))
    const mine = installed || (e.path === GITIGNORE && e.from === undefined && gitignoreIsOurs(e.path))
    ;(mine ? own : foreign).push(e)
  }
  return { own, foreign }
}

function describeEntry(e: StatusEntry): string {
  return e.from === undefined ? `${e.status} ${e.path}` : `${e.status} ${e.from} -> ${e.path}`
}

const CONFIRM_PROMPT =
  "reset clears this clone's .switchboard/local.json (keeping its enrolment) and cache.json,\n" +
  'stops the heartbeat, and deletes every local switchboard/* branch. Type y to continue: '

async function confirmInteractively(): Promise<boolean> {
  if (!process.stdin.isTTY) return false
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  try {
    const answer = await rl.question(CONFIRM_PROMPT)
    return /^y(es)?$/i.test(answer.trim())
  } catch {
    return false
  } finally {
    rl.close()
  }
}

function killPidFile(file: string): number | null {
  let pid: number
  try {
    pid = Number(readFileSync(file, 'utf8').trim())
  } catch {
    return null
  }
  if (!Number.isInteger(pid) || pid <= 0) {
    rmSync(file, { force: true })
    return null
  }
  try {
    process.kill(pid, 'SIGTERM')
  } catch {
    // already gone — the pidfile outlived its process
  }
  rmSync(file, { force: true })
  return pid
}

function localSwitchboardBranches(root: string): string[] {
  const r = git(root, 'branch', '--list', 'switchboard/*', '--format=%(refname:short)')
  if (!r.ok) return []
  return r.out
    .split('\n')
    .map((b) => b.trim())
    .filter((b) => b.length > 0)
}

export async function runReset(args: {
  root: string
  yes: boolean
  /** Injected by tests; production uses the interactive prompt. */
  confirm?: () => Promise<boolean>
}): Promise<number> {
  const { root } = args
  if (readConfigState(root).kind === 'invalid') {
    console.error(invalidConfigMessage())
    return 1
  }
  const config = readConfig(root)
  if (config === null) {
    console.error('no .switchboard/config.json here. This repo is not initialized.')
    return 1
  }
  if (!existsSync(path.join(root, '.git'))) {
    console.error(`${root} is not a git repository root. switchboard reset runs at the target repo root.`)
    return 1
  }

  // spawnSync rather than git(), which trims: a porcelain entry's status field is
  // two columns wide and the first is a space for an unstaged edit, so trimming
  // the stream shifts the very first path by a character (serve.ts's
  // worktreeState takes the same route for the same reason).
  //
  // --untracked-files=all: a wholly untracked directory is otherwise reported as
  // the directory (`?? .claude/`), which cannot be classified — `.claude/` holds
  // switchboard's settings.json and whatever else the human keeps there.
  const status = spawnSync('git', ['status', '--porcelain', '-z', '--untracked-files=all'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 15_000,
  })
  if (status.error || status.status !== 0) {
    console.error('git status failed here; reset needs a readable working tree and changed nothing')
    return 1
  }
  // A file the hooks left out is still untracked, or staged at most. A checkout carries
  // both along or refuses, and stopping for it would ask somebody to commit a file they were just protected from publishing.
  const isLeftOut = leftOutBySomeSession(root)
  const entries = parsePorcelainZ(status.stdout ?? '')
  const leftOut = entries.filter((e) => /^(\?\?|A[ MD]| A)$/.test(e.status) && isLeftOut(e.path))
  const { own, foreign } = splitStatusEntries(
    entries.filter((e) => !leftOut.includes(e)),
    () => gitignoreIsOnlyOurs(root),
  )
  if (foreign.length > 0) {
    console.error('the working tree has uncommitted changes, so reset stopped before touching anything:')
    for (const e of foreign.slice(0, 10)) console.error(`  ${describeEntry(e)}`)
    if (foreign.length > 10) console.error(`  ...and ${foreign.length - 10} more`)
    console.error('commit or discard them, then run reset again')
    if (own.length > 0) {
      // Naming them separately matters: "commit or discard them" is the wrong
      // advice for files reset does not touch and never blocked on.
      console.error(
        `switchboard's own installed files are uncommitted too (${own
          .map((e) => e.path)
          .slice(0, 5)
          .join(
            ', ',
          )}${own.length > 5 ? `, and ${own.length - 5} more` : ''}); reset leaves those alone and they are not what stopped it`,
      )
    }
    return 1
  }

  const confirmed = args.yes || (await (args.confirm ?? confirmInteractively)())
  if (!confirmed) {
    console.error('reset was not confirmed (--yes, or "y" at the prompt); nothing was changed')
    return 1
  }

  const problems: string[] = []

  if (own.length > 0) {
    const shown = own
      .map((e) => e.path)
      .slice(0, 5)
      .join(', ')
    const more = own.length > 5 ? `, and ${own.length - 5} more` : ''
    console.log(`uncommitted switchboard install files left alone (${shown}${more})`)
  }

  if (leftOut.length > 0) {
    const shown = leftOut
      .map((e) => e.path)
      .slice(0, 5)
      .join(', ')
    const more = leftOut.length > 5 ? `, and ${leftOut.length - 5} more` : ''
    console.log(`untracked files that Switchboard does not commit, left alone (${shown}${more})`)
  }

  const heartbeatPid = killPidFile(heartbeatPidPath(root))
  console.log(heartbeatPid !== null ? `stopped heartbeat daemon (pid ${heartbeatPid})` : 'no heartbeat pidfile')
  const bgSyncPid = killPidFile(bgSyncPidPath(root))
  if (bgSyncPid !== null) console.log(`stopped bg-sync process (pid ${bgSyncPid})`)
  // The resumer outlives every session by design (serve.ts), which is exactly why a
  // reset has to stop it: left resident it would keep polling for this clone and
  // could resume a session into a tree the reset just moved back to the base branch.
  const servePid = killPidFile(servePidPath(root))
  console.log(servePid !== null ? `stopped serve daemon (pid ${servePid})` : 'no serve pidfile')
  rmSync(transcriptLockPath(root), { force: true })
  forgetLeftOut(root)

  // The enrolment survives a reset. It is clone identity, not session state: this
  // checkout is still the same clone the hub minted a token for, and dropping it
  // would leave the next session ungated and invisible until somebody noticed and
  // re-joined. Everything session-shaped in the file — last session id, base sha,
  // transcript tail, the MCP marker — goes.
  const priorLocal = readLocal(root)
  for (const file of [localPath(root), cachePath(root)]) {
    const existed = existsSync(file)
    rmSync(file, { force: true })
    console.log(`${existed ? 'deleted' : 'absent'}  ${path.relative(root, file)}`)
  }
  if (priorLocal?.cloneToken) {
    writeLocal(root, {
      cloneId: priorLocal.cloneId,
      machineToken: priorLocal.machineToken,
      cloneToken: priorLocal.cloneToken,
      ...(priorLocal.hubUrl !== undefined ? { hubUrl: priorLocal.hubUrl } : {}),
    })
    console.log(`kept     ${path.relative(root, localPath(root))} enrolment only (clone ${priorLocal.cloneId})`)
  }

  // local.json carried the mcpRegistered marker; without dropping the local-scope
  // MCP entry too, the next session start would re-run `claude mcp add` against a
  // name that already exists and report the failure it cannot distinguish from a
  // missing binary. Best-effort: an absent `claude` is fine here.
  if (process.env.SWITCHBOARD_SKIP_MCP !== '1') {
    console.log(
      removeLocalMcpRegistration(root)
        ? 'removed the local-scope switchboard MCP registration'
        : 'no local-scope switchboard MCP registration was removed (claude unavailable or not registered)',
    )
  }

  const branch = currentBranch(root)
  if (branch !== config.baseBranch) {
    if (git(root, 'checkout', config.baseBranch).ok) {
      console.log(`checked out ${config.baseBranch}`)
    } else {
      problems.push(`could not check out ${config.baseBranch} (it may not exist locally); branches were left alone`)
    }
  } else {
    console.log(`already on ${config.baseBranch}`)
  }

  if (problems.length === 0) {
    const branches = localSwitchboardBranches(root)
    for (const b of branches) {
      if (git(root, 'branch', '-D', b).ok) console.log(`deleted local branch ${b}`)
      else problems.push(`could not delete local branch ${b}`)
    }
    if (branches.length === 0) console.log('no local switchboard/* branches')
  }

  console.log('')
  console.log('Left in place on purpose:')
  console.log('  .switchboard/config.json + hook.mjs + .claude/settings.json: the committed install')
  console.log("  this clone's enrolment (clone id + token): `switchboard uninstall` removes it with the directory")
  console.log(`  origin's switchboard/* branches (shared): \`git push origin --delete <branch>\` removes one`)
  console.log("  the hub's own state: it lives on the hub machine. A full hub reset there:")
  console.log('    1. stop switchboard-hub')
  console.log('    2. rm -rf <the --data-dir it was started with, default ~/.switchboard-hub/<repoKey>-<hash>>')
  console.log('    3. start switchboard-hub again (it re-clones and prints a fresh board key)')

  for (const p of problems) console.error(p)
  return problems.length === 0 ? 0 : 1
}
