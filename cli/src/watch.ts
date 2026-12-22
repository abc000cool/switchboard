// `switchboard watch` — presence, sync and awareness for ANY agent that edits through
// git (aider, a human, anything without an adapter). It registers a synthetic session
// through the same authenticated hook surface a real session uses, heartbeats,
// micro-commits detected edits through the same sweep — and reports commits the
// foreign agent makes for itself — and PRINTS the room's facts (leases held by
// peers, denial-shaped notices). It cannot gate a foreign agent and never pretends
// to. Unenrolled clones are refused: the watcher is a client of the closed hook
// surface, not a bypass of it. The machinery lives in watchcore.ts, shared with
// `switchboard run`, which is this loop wrapped around a child command.

import { openWatchSession, sweepOnce } from './watchcore.ts'

/** Sweep cadence when --interval is absent. */
const DEFAULT_INTERVAL_MS = 2_000

/** Below this the loop is mostly git forks; a human wanting faster has to say so twice. */
const MIN_INTERVAL_MS = 50

function flagValue(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(`--${name}`)
  if (i < 0) return undefined
  const v = argv[i + 1]
  // `--name --interval 500` must not register a session called '--interval' on the
  // board: the next flag is not a value, it is the absence of one.
  return v !== undefined && !v.startsWith('--') ? v : undefined
}

export async function watchCommand(argv: string[]): Promise<number> {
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

  const opened = await openWatchSession({ name: rawName, kind: 'watch', namePrefix: 'watch' })
  if (typeof opened === 'number') return opened
  const session = opened

  console.log(
    `registered as ${session.name} (session ${session.sessionId.slice(0, 8)}, branch ${session.workBranch}); sweeping every ${intervalMs}ms`,
  )
  console.log(
    "gating in this mode is advisory-print-only: the room's facts land here, not in the agent. Ctrl-C ends the session.",
  )
  if (session.context !== null) console.log(session.context)

  let ending: Promise<void> | null = null
  const end = (): Promise<void> => {
    ending ??= session.end().then(() => {
      console.log('watch session ended')
      process.exit(0)
    })
    return ending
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
    // A signal arrived mid-sleep: end() owns the shutdown, and it exits the
    // process itself. Returning here instead would hand control back to the
    // dispatcher's process.exit, which races end()'s teardown and can kill the
    // process between the session-end POST and the pidfile removal.
    if (ending !== null) {
      await ending
      return 0
    }
    await sweepOnce(session)
  }
}
