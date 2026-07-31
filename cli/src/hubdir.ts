// Locating the hub's own data dir on THIS machine, and reading a secret out of it.
//
// Two callers need this and both are single-machine conveniences: `status
// --sessions` reads board.key, and `init`/`join` read join.key. Neither ever
// reaches across machines — the files exist only where the hub runs.

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'

/**
 * Hub data dirs on THIS machine that could belong to this repo. The hub's own
 * repoKey is `<name>-<8 hex of the remote>` (hub/src/config.ts) while the CLI's
 * is the bare name (init.ts), so the match is by prefix. The single-candidate
 * fallback covers sanitiser drift between the two (the CLI keeps dots, the hub
 * does not) on a machine that hosts exactly one hub.
 *
 * `marker` is the file the caller is after: a dir that does not hold it is not a
 * candidate, so a hub predating join keys never answers a join-key lookup.
 */
export function hubDataDirCandidates(homeDir: string, repoKey: string, marker = 'board.key'): string[] {
  const base = path.join(homeDir, '.switchboard-hub')
  let names: string[] = []
  try {
    names = readdirSync(base, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
  } catch {
    return []
  }
  const withKey = names.filter((n) => existsSync(path.join(base, n, marker)))
  const prefixed = withKey.filter((n) => n === repoKey || n.startsWith(`${repoKey}-`))
  const chosen = prefixed.length > 0 ? prefixed : withKey.length === 1 ? withKey : []
  return chosen.map((n) => path.join(base, n))
}

/** Trimmed contents of a hub secret file, or null when absent/empty/unreadable. */
export function readKeyFile(file: string): string | null {
  try {
    const key = readFileSync(file, 'utf8').trim()
    return key.length > 0 ? key : null
  } catch {
    return null
  }
}
