// Thin never-throw wrappers over the git CLI. Every caller treats a failure as
// "that fact is unavailable" — hook tiers must degrade, never crash.

import { spawnSync } from 'node:child_process'
import path from 'node:path'

export type GitResult = { ok: boolean; out: string }

/**
 * Like git() but with an explicit timeout — for network git ops that run inside
 * a platform hook window, where an overrun must degrade to a skip (§21), never
 * blow the whole hook. A timed-out spawn reports ok:false like any failure.
 */
export function gitTimed(root: string, timeoutMs: number, ...args: string[]): GitResult {
  const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', timeout: timeoutMs })
  if (r.error || r.status !== 0) return { ok: false, out: ((r.stderr ?? '') + (r.stdout ?? '')).trim() }
  return { ok: true, out: (r.stdout ?? '').trim() }
}

export function git(root: string, ...args: string[]): GitResult {
  return gitTimed(root, 15_000, ...args)
}

export function currentBranch(root: string): string | null {
  const r = git(root, 'rev-parse', '--abbrev-ref', 'HEAD')
  return r.ok ? r.out : null
}

export function headSha(root: string): string | null {
  const r = git(root, 'rev-parse', 'HEAD')
  return r.ok ? r.out : null
}

/**
 * headSha and currentBranch in one fork, for the post-tool-use path where both are
 * wanted together. `git rev-parse` takes several specs at once and answers one per
 * line, so this costs one process instead of two — and every process avoided here is
 * ~10ms an agent spends waiting after each edit it makes (§21's latency budget).
 * Either line missing means the pair is unusable, so the whole thing reports null.
 */
export function headShaAndBranch(root: string): { sha: string; branch: string } | null {
  const r = git(root, 'rev-parse', 'HEAD', '--abbrev-ref', 'HEAD')
  if (!r.ok) return null
  const [sha, branch] = r.out.split('\n')
  if (!sha || !branch) return null
  return { sha, branch }
}

export function remoteLiveExists(root: string, liveBranch: string): boolean {
  return git(root, 'rev-parse', '--verify', '--quiet', `origin/${liveBranch}`).ok
}

/**
 * The clone's base against live: merge-base with origin/<liveBranch> when that
 * ref exists locally (a local computation — no network), else null.
 */
export function mergeBaseWithLive(root: string, liveBranch: string): string | null {
  // No existence probe first: `merge-base` against a ref that was never fetched fails
  // exactly as it does when there is no common ancestor, and both mean the same thing
  // to every caller — "no base against live". One fork, same answer.
  const r = git(root, 'merge-base', 'HEAD', `origin/${liveBranch}`)
  return r.ok ? r.out : null
}

/**
 * True when HEAD is the given commit or an ancestor of it — i.e. every local
 * commit is already contained in that tip. An unknown sha (not fetched, garbage)
 * reports false so callers keep the conservative path.
 */
export function headContainedIn(root: string, sha: string): boolean {
  if (!git(root, 'cat-file', '-e', `${sha}^{commit}`).ok) return false
  const head = headSha(root)
  if (head === null) return false
  if (head === sha) return true
  return git(root, 'merge-base', '--is-ancestor', head, sha).ok
}

export function gitUserName(root: string): string | null {
  const r = git(root, 'config', 'user.name')
  return r.ok && r.out.length > 0 ? r.out : null
}

/** Repo-relative posix path, or null when the file lies outside the repo root. */
export function repoRelative(root: string, filePath: string): string | null {
  const abs = path.isAbsolute(filePath) ? filePath : path.resolve(root, filePath)
  const rel = path.relative(path.resolve(root), abs)
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return null
  return rel.split(path.sep).join('/')
}

export function stagedFiles(root: string): string[] {
  const r = git(root, 'diff', '--cached', '--name-only', '-z')
  if (!r.ok || r.out === '') return []
  return r.out.split('\0').filter((s) => s.length > 0)
}

export function hasStagedChanges(root: string): boolean {
  // --quiet exits 1 when the staged diff is nonempty.
  const r = spawnSync('git', ['diff', '--cached', '--quiet'], { cwd: root, timeout: 15_000 })
  return r.status === 1
}

/**
 * Everything the post-tool-use path needs to know about the index, in one fork:
 * whether anything is staged at all, which paths, and which of them are renames.
 * It replaces a `diff --cached --quiet` + `status --porcelain -z` + `diff --cached
 * --name-only -z` trio that asked git the same question three times.
 *
 * `--name-status -z` emits `STATUS\0path\0` per entry, except renames and copies,
 * which emit `R100\0from\0to\0` — so the walk has to consume a second path for those
 * and only those. `files` holds the post-image name, matching what `--name-only`
 * reported for a rename (the to-side alone) so the commit record is unchanged.
 *
 * Reads the index against HEAD, so unstaged worktree noise cannot appear here.
 */
export function stagedSummary(root: string): { files: string[]; renames: { from: string; to: string }[] } {
  const empty = { files: [], renames: [] }
  const r = git(root, 'diff', '--cached', '--name-status', '-z', '--find-renames')
  if (!r.ok || r.out === '') return empty
  const tokens = r.out.split('\0').filter((s) => s.length > 0)
  const files: string[] = []
  const renames: { from: string; to: string }[] = []
  for (let i = 0; i < tokens.length; i += 1) {
    const status = tokens[i] as string
    const isPair = status.startsWith('R') || status.startsWith('C')
    const from = tokens[i + 1]
    if (from === undefined) break
    if (isPair) {
      const to = tokens[i + 2]
      if (to === undefined) break
      renames.push({ from, to })
      files.push(to)
      i += 2
    } else {
      files.push(from)
      i += 1
    }
  }
  return { files, renames }
}

/** Staged renames from `git status --porcelain -z` (entries whose X status is R). */
export function stagedRenames(root: string): { from: string; to: string }[] {
  const r = spawnSync('git', ['status', '--porcelain', '-z'], { cwd: root, encoding: 'utf8', timeout: 15_000 })
  if (r.error || r.status !== 0 || !r.stdout) return []
  const tokens = r.stdout.split('\0')
  const renames: { from: string; to: string }[] = []
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i]
    if (!entry || entry.length < 4) continue
    const x = entry[0]
    const to = entry.slice(3)
    if (x === 'R' || x === 'C') {
      const from = tokens[i + 1]
      i++
      if (from) renames.push({ from, to })
    }
  }
  return renames
}
