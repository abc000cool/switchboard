// Shared machinery for the commands that stand a hub up and enrol clones from the
// outside: `demo` (a fixture repo in a temp dir) and `up` (the real repo at cwd).
//
// Two seams keep both runnable from the published bundle and from a source checkout,
// without either caller knowing which it is in:
//
// - The hub's own subcommands (start / operator add / join-key) are re-invocations
//   of THIS entry point: execPath + execArgv + argv[1] reproduces the bundle
//   (`node dist/switchboard-hub.mjs`) and the tsx form alike — under tsx the
//   loader rides execArgv, so the child inherits it.
// - The agent-side CLI is a different package (switchboard-agent). The published
//   path fetches it with npx — the same tool that fetched this hub — while
//   SWITCHBOARD_AGENT_CLI points at a local switchboard.mjs for repo development,
//   where the network round-trip would test npm instead of the caller.

import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'

export type Invocation = { cmd: string; args: string[] }

export const sh = (cwd: string, inv: Invocation, args: string[], env?: Record<string, string>): string =>
  execFileSync(inv.cmd, [...inv.args, ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    // Merged, not replaced: the child still needs PATH; the extras carry what must
    // never ride argv (a join key is visible to every local user in `ps` there).
    ...(env ? { env: { ...process.env, ...env } } : {}),
  }).trim()

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** The command line of a running process: '' when there is none, null when it cannot be read. */
export function commandOf(pid: number): string | null {
  const r = spawnSync('ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' })
  return r.error ? null : r.stdout.trim()
}

export function selfSpawn(): Invocation {
  return { cmd: process.execPath, args: [...process.execArgv, process.argv[1] ?? ''] }
}

export function agentCli(): Invocation {
  const local = process.env.SWITCHBOARD_AGENT_CLI
  if (local) return { cmd: process.execPath, args: [local] }
  // npx resolves and caches switchboard-agent on first use — the one network
  // dependency of these commands, and the same one that delivered this hub.
  return {
    cmd: process.platform === 'win32' ? 'npx.cmd' : 'npx',
    args: ['--yes', '-p', 'switchboard-agent@^2', 'switchboard'],
  }
}

/**
 * Poll a just-spawned hub's log for the board lines of its startup banner. Their
 * appearing IS the readiness signal, and everything the caller prints next embeds the
 * key. The log names the file that holds the key and not the key itself
 * (boardLinkLines); a hub an older version started has it in the link. A `fatal` in the
 * log ends the wait early with the tail for the caller to show; the caller must hand
 * this a log that holds only THIS boot's output, or a stale banner (or stale fatal)
 * from a previous run answers for the new process.
 */
export async function waitForBoardKey(
  logPath: string,
): Promise<{ ok: true; key: string } | { ok: false; fatalTail?: string }> {
  for (let i = 0; i < 80; i++) {
    await sleep(500)
    let log = ''
    try {
      log = fs.readFileSync(logPath, 'utf8')
    } catch {
      log = ''
    }
    const keyFile = /^\[hub\] board key: .* kept in (.+)\n/m.exec(log)?.[1]
    const key = keyFile ? fs.readFileSync(keyFile, 'utf8').trim() : (/#k=([A-Za-z0-9_-]+)/.exec(log)?.[1] ?? '')
    if (key) return { ok: true, key }
    if (/fatal/.test(log)) return { ok: false, fatalTail: log.slice(-1200) }
  }
  return { ok: false }
}
