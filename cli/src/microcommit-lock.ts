// Serialize the index/HEAD transaction of overlapping edit and sweep hooks.
// This is our own lock, not Git's index.lock (which may belong to a human).
import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { gitDir } from './heldindex.ts'

const WAIT_MS = 2_000
const POLL_MS = 20
const sleeper = new Int32Array(new SharedArrayBuffer(4))

/** A process with unknown liveness stays protected, rather than risking two writers. */
function dead(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

function release(dir: string, owner: string): void {
  try {
    unlinkSync(path.join(dir, owner))
    rmdirSync(dir)
  } catch {
    // A concurrent cleanup may have removed the old owner. Never recursively
    // remove the directory: another hook could now own it.
  }
}

function clearDeadOwner(dir: string): void {
  try {
    if (!lstatSync(dir).isDirectory()) return
    const entries = readdirSync(dir)
    const owner = entries.length === 1 ? entries[0] : undefined
    const match = owner?.match(/^(\d+)-[0-9a-f-]{36}$/)
    if (owner && match && Number(match[1]) > 0 && dead(Number(match[1]))) release(dir, owner)
  } catch {
    // The holder may have just finished.
  }
}

/**
 * Rename a prepared nonempty directory into place atomically. An occupied
 * nonempty directory cannot be replaced, and the unique owner filename makes
 * stale cleanup safe even when several hooks see the same dead process.
 * A live holder is never broken by age. An empty directory left by a crash
 * during release can be replaced. The uncontended path does not sleep.
 */
export function withMicroCommitLock<T>(root: string, fallback: T, run: () => T): T {
  const dir = path.join(gitDir(root), 'switchboard-microcommit.lock')
  const owner = `${process.pid}-${randomUUID()}`
  const candidate = `${dir}-${owner}`
  const deadline = performance.now() + WAIT_MS
  try {
    mkdirSync(candidate, { mode: 0o700 })
    writeFileSync(path.join(candidate, owner), '', { flag: 'wx', mode: 0o600 })
    for (;;) {
      try {
        renameSync(candidate, dir)
        break
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code !== 'EEXIST' && code !== 'ENOTEMPTY') return fallback
      }
      clearDeadOwner(dir)
      const remaining = deadline - performance.now()
      if (remaining <= 0) return fallback
      Atomics.wait(sleeper, 0, 0, Math.min(POLL_MS, remaining))
    }
  } catch {
    return fallback // an unwritable git directory must not block the agent
  } finally {
    release(candidate, owner)
  }
  try {
    return run()
  } finally {
    release(dir, owner)
  }
}
