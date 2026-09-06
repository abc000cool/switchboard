// `switchboard run -- <command...>` — the watch loop wrapped around a child
// command: register a session for it, sweep while it lives (its own commits
// included — aider commits every edit itself), end the session when it exits,
// exit with its code. The zero-config lane for any agent without an adapter:
//
//   switchboard run -- aider --model sonnet
//
// The room sees a session named for the tool, presence from the heartbeat, work
// synced from the sweep, and a registration that says plainly it cannot be
// steered (promptChannel false, watchcore). Harnesses WITH an adapter (codex,
// cursor, gemini, opencode) are better served by `switchboard init --for <x>` —
// hooks gate live and prompts deliver; run is presence-and-sync only.

import { spawn } from 'node:child_process'
import path from 'node:path'

import { openWatchSession, sweepOnce } from './watchcore.ts'
import type { AgentKind } from './wire.ts'

/** Sweep cadence while the child runs; a final sweep always follows its exit. */
const RUN_INTERVAL_MS = 2_000

/**
 * What is being wrapped, by binary name. Only kinds the hub's union knows are
 * claimed; an unrecognized tool is 'other' — never a guess that would dress a
 * shell script up as a harness on the board.
 */
export function kindFromCommand(cmd: string): AgentKind {
  const base = path.basename(cmd).toLowerCase()
  if (base === 'aider') return 'aider'
  if (base === 'codex') return 'codex'
  if (base === 'gemini') return 'gemini'
  if (base === 'opencode') return 'opencode'
  if (base === 'cursor-agent' || base === 'agent') return 'cursor'
  if (base === 'claude') return 'claude-code'
  return 'other'
}

/** Kinds whose native adapter gives strictly more than run's presence-and-sync. */
const ADAPTER_KINDS = new Set<AgentKind>(['codex', 'cursor', 'gemini', 'opencode', 'claude-code'])

export async function runCommand(argv: string[]): Promise<number> {
  const sep = argv.indexOf('--')
  const flags = sep < 0 ? argv : argv.slice(0, sep)
  const cmd = sep < 0 ? [] : argv.slice(sep + 1)
  if (cmd.length === 0 || cmd[0] === undefined) {
    console.error('usage: switchboard run [--name <label>] -- <command> [args...]')
    console.error('runs the command inside a switchboard session: presence, sweep, sync, advisory facts on stdout.')
    return 1
  }
  const nameIdx = flags.indexOf('--name')
  const rawName = nameIdx >= 0 ? flags[nameIdx + 1] : undefined
  if (nameIdx >= 0 && (rawName === undefined || rawName.startsWith('--'))) {
    console.error('--name needs a value')
    return 1
  }

  const kind = kindFromCommand(cmd[0])
  if (ADAPTER_KINDS.has(kind)) {
    console.log(
      `${path.basename(cmd[0])} has a native switchboard adapter — \`switchboard init --for ${kind === 'claude-code' ? 'claude' : kind}\` gates live and delivers prompts.`,
    )
    console.log('Running under `run` anyway: presence and sync only, no gating inside the agent.')
  }

  const opened = await openWatchSession({
    name: rawName,
    kind,
    namePrefix: path.basename(cmd[0]),
  })
  if (typeof opened === 'number') return opened
  const session = opened

  console.log(`registered as ${session.name} (session ${session.sessionId.slice(0, 8)}, branch ${session.workBranch})`)
  if (session.context !== null) console.log(session.context)

  // The child owns the terminal — stdio is inherited untouched, so an
  // interactive agent (aider's REPL) behaves exactly as if run bare. Ctrl-C
  // reaches the child through the shared terminal; this process only cleans up
  // AFTER the child is gone, so the session-end always states the truth.
  const child = spawn(cmd[0], cmd.slice(1), { stdio: 'inherit' })

  // Sweeps are strictly serial: two concurrent passes would both stage and
  // commit the same tree, and the interval keeps firing whether or not the
  // previous pass's git forks have finished.
  let inFlight: Promise<void> = Promise.resolve()
  let sweeping = false
  const sweepSerial = () => {
    if (sweeping) return
    sweeping = true
    inFlight = sweepOnce(session).finally(() => {
      sweeping = false
    })
  }

  const exitCode: number = await new Promise((resolve) => {
    let settled = false
    const settle = (code: number) => {
      if (!settled) {
        settled = true
        resolve(code)
      }
    }
    child.on('error', (err) => {
      console.error(`could not start ${cmd[0]}: ${err.message}`)
      settle(127)
    })
    child.on('exit', (code, signal) => settle(code ?? (signal ? 1 : 0)))

    const timer = setInterval(sweepSerial, RUN_INTERVAL_MS)
    timer.unref()
    child.on('exit', () => clearInterval(timer))
  })

  // The last edits may have landed between the final tick and the exit; one
  // closing sweep — after any pass still in flight — means the session never
  // ends with unreported work.
  await inFlight
  await sweepOnce(session)
  await session.end()
  console.log(`session ended (${cmd[0]} exited ${exitCode})`)
  return exitCode
}
