// Modes for what the hub leaves on disk. The event log holds prompt text, activity and,
// from before enrolment, raw machine tokens; the directory beside it holds credentials.
// On a shared machine the default umask makes all of it readable by every account.
//
// Every chmod is best-effort: Windows has no such modes, and some network and container
// mounts refuse the call. A hub that starts with looser files is the behaviour every
// earlier version had; a hub that will not start is worse.

import fs from 'node:fs'

const DIR_MODE = 0o700
const FILE_MODE = 0o600

function tighten(target: string, mode: number): void {
  try {
    fs.chmodSync(target, mode)
  } catch {
    // no such modes here, or not this user's file: stated policy above
  }
}

/** Create `dir` for this user alone; an existing one is tightened. Parents keep their modes. */
export function ensurePrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE })
  tighten(dir, DIR_MODE)
}

/** Tighten each of these files that exists. */
export function tightenFiles(...files: string[]): void {
  for (const file of files) if (fs.existsSync(file)) tighten(file, FILE_MODE)
}

/**
 * Make sure `file` exists with a private mode BEFORE something else opens it: SQLite
 * creates its database under the umask, and derives the modes of the -wal and -shm files
 * from the database's own.
 */
export function ensurePrivateFile(file: string): void {
  fs.closeSync(fs.openSync(file, 'a', FILE_MODE))
  tighten(file, FILE_MODE)
}
