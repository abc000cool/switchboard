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
  localPath,
  readConfig,
  readLocal,
  servePidPath,
  transcriptLockPath,
  writeLocal,
} from './files.ts'
import { currentBranch, git } from './git.ts'

const CONFIRM_PROMPT =
  'reset clears this clone\'s .switchboard/local.json (keeping its enrolment) and cache.json,\n' +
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
  const config = readConfig(root)
  if (config === null) {
    console.error('no .switchboard/config.json here — this repo is not initialized')
    return 1
  }
  if (!existsSync(path.join(root, '.git'))) {
    console.error(`${root} is not a git repository root. switchboard reset runs at the target repo root.`)
    return 1
  }

  const status = git(root, 'status', '--porcelain')
  if (!status.ok) {
    console.error('git status failed here; reset needs a readable working tree and changed nothing')
    return 1
  }
  if (status.out !== '') {
    const lines = status.out.split('\n')
    console.error('the working tree has uncommitted changes, so reset stopped before touching anything:')
    for (const l of lines.slice(0, 10)) console.error(`  ${l}`)
    if (lines.length > 10) console.error(`  ...and ${lines.length - 10} more`)
    console.error('commit or discard them, then run reset again')
    return 1
  }

  const confirmed = args.yes || (await (args.confirm ?? confirmInteractively)())
  if (!confirmed) {
    console.error('reset was not confirmed (--yes, or "y" at the prompt); nothing was changed')
    return 1
  }

  const problems: string[] = []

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
    })
    console.log(`kept     ${path.relative(root, localPath(root))} enrolment only (clone ${priorLocal.cloneId})`)
  }

  // local.json carried the mcpRegistered marker; without dropping the local-scope
  // MCP entry too, the next session start would re-run `claude mcp add` against a
  // name that already exists and report the failure it cannot distinguish from a
  // missing binary. Best-effort: an absent `claude` is fine here.
  if (process.env.SWITCHBOARD_SKIP_MCP !== '1') {
    const r = spawnSync('claude', ['mcp', 'remove', '--scope', 'local', 'switchboard'], {
      cwd: root,
      timeout: 8000,
      stdio: 'ignore',
    })
    console.log(
      !r.error && r.status === 0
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
  console.log('  .switchboard/config.json + hook.mjs + .claude/settings.json — the committed install')
  console.log('  this clone\'s enrolment (clone id + token) — `switchboard uninstall` removes it with the directory')
  console.log(`  origin's switchboard/* branches — shared; \`git push origin --delete <branch>\` removes one`)
  console.log('  the hub\'s own state — it lives on the hub machine. A full hub reset there:')
  console.log('    1. stop switchboard-hub')
  console.log('    2. rm -rf <the --data-dir it was started with, default ~/.switchboard-hub/<repoKey>-<hash>>')
  console.log('    3. start switchboard-hub again (it re-clones and prints a fresh board key)')

  for (const p of problems) console.error(p)
  return problems.length === 0 ? 0 : 1
}
