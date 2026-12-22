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

/**
 * git with its output untrimmed and unlimited, one character per byte (latin1), so
 * that a list of paths comes back exactly and can be sent back on stdin. git() trims,
 * which eats the first column of a porcelain line, and stops at 1 MB of names.
 */
export function gitRaw(
  root: string,
  args: string[],
  opts: { input?: string; env?: Record<string, string> } = {},
): GitResult {
  const r = spawnSync('git', args, {
    cwd: root,
    timeout: 15_000,
    maxBuffer: 1024 * 1024 * 1024,
    ...(opts.input !== undefined ? { input: Buffer.from(opts.input, 'latin1') } : {}),
    ...(opts.env !== undefined ? { env: { ...process.env, ...opts.env } } : {}),
  })
  if (r.error || r.status !== 0) return { ok: false, out: `${r.stderr ?? ''}${r.stdout ?? ''}`.trim() }
  return { ok: true, out: r.stdout.toString('latin1') }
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

/**
 * The result of pushing a session branch. `refused` is separated from every other
 * failure on purpose: it is the only one that does not heal on the next pass.
 * A timeout or a dead network is retried by the very next bg-sync and lands;
 * a refusal means origin holds commits this clone has never fetched, so the
 * identical push is refused again forever and the work stays on one machine.
 *
 * `enforcedIncludes` records whether git actually ran the --force-if-includes
 * check. On a git too old to know the option the lease alone decided, which is
 * a strictly weaker guarantee, and callers that act on a refusal gate on it.
 */
export type PushOutcome = {
  state: 'pushed' | 'refused' | 'unavailable'
  enforcedIncludes: boolean
  out: string
}

function classifyPush(r: GitResult, enforcedIncludes: boolean): PushOutcome {
  if (r.ok) return { state: 'pushed', enforcedIncludes, out: r.out }
  // git prints a per-ref `! [rejected]` line for every refusal it makes — stale
  // info, non-fast-forward, "remote ref updated since checkout". The failures
  // that are not refusals (no route to the host, no origin, a killed spawn)
  // never produce that line, so this separates "the remote said no" from
  // "the remote was not reached".
  return { state: /\[rejected\]/.test(r.out) ? 'refused' : 'unavailable', enforcedIncludes, out: r.out }
}

/**
 * Pushes a session branch to origin.
 *
 * The Stop hook rebases the session branch onto origin/<liveBranch>, which
 * REWRITES it, and a plain push cannot fast-forward past a rewrite: it is
 * rejected non-fast-forward, and every push after the first rebase fails. That
 * is how a clone came to hold nine session commits while origin's copy held
 * three — five turns of work that never left one machine.
 *
 * So the push has to be able to replace what is on the remote. The form is
 * `--force-with-lease --force-if-includes`, and never a bare `--force`:
 *
 *  - `--force-with-lease` refuses unless origin's ref is still exactly where
 *    this clone last saw it, so the push cannot land on a ref that moved since.
 *  - `--force-if-includes` refuses unless the tip this clone last saw is itself
 *    contained in the branch being pushed. This is not belt-and-braces. The
 *    lease compares against refs/remotes, and anything that fetches — this
 *    clone's own bg-sync, a human typing `git fetch` — moves refs/remotes onto
 *    a teammate's commits and thereby makes the lease MATCH. From that moment
 *    a bare `--force-with-lease` deletes their work off origin without a
 *    murmur; the includes check is the only thing still refusing.
 *
 * A bare `--force` has neither check and overwrites whatever origin holds. This
 * process sits in the write path of every edit every agent on the team makes,
 * and taking a teammate's commits off the remote is the worst thing it could
 * do; no gain in push reliability is worth buying at that price.
 *
 * A branch with no remote-tracking ref has never been pushed from this clone, so
 * there is no lease to hold: it goes as a plain push, and git's ordinary
 * non-fast-forward rule is what protects a branch of that name that already
 * exists on origin.
 */
export function pushSessionBranch(root: string, branch: string): PushOutcome {
  const upstream = ['--set-upstream', 'origin', branch]
  if (!git(root, 'rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`).ok) {
    return classifyPush(git(root, 'push', ...upstream), false)
  }
  const guarded = git(root, 'push', '--force-with-lease', '--force-if-includes', ...upstream)
  // git before 2.30 does not know --force-if-includes and fails on the option
  // rather than on the push. Falling back to the lease alone keeps those clones
  // pushing at all; the outcome carries the fact that the stronger check did not
  // run, because what a caller may safely do with a refusal depends on it.
  const unknownOption =
    /unknown option|unrecognized option/i.test(guarded.out) && guarded.out.includes('force-if-includes')
  if (!guarded.ok && unknownOption) {
    return classifyPush(git(root, 'push', '--force-with-lease', ...upstream), false)
  }
  return classifyPush(guarded, true)
}

// There is deliberately no ahead/behind helper here. A `rev-list --left-right
// --count <branch>...origin/<branch>` cannot answer the question a caller would
// want it for. Nonzero `behind` reads as "origin holds commits this clone
// lacks", but the Stop hook REWRITES the session branch (rebase onto live, or a
// hard reset onto it), and a rewrite orphans origin's pre-rewrite commits
// without refs/remotes moving at all: measured on plain git, 0/0 before the
// rebase and 4 ahead / 3 behind immediately after, with no fetch in between. So
// the ordinary post-rebase state is indistinguishable from a real divergence,
// and the counts alone cannot tell "this clone rewrote its own branch" from
// "another clone pushed to it". The fact that IS decidable is the push outcome:
// pushSessionBranch reports `refused` with enforcedIncludes, which is a refusal
// git itself made against the real remote.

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
  const { files, renames } = stagedChanges(root, () => false)
  return { files, renames }
}

/**
 * stagedSummary without the new files `leaveOut` names, which come back in `held`.
 * A held file that git paired with a deleted one leaves only the deletion. `leaveOut`
 * and `held` use git's raw path bytes (gitRaw).
 */
export function stagedChanges(
  root: string,
  leaveOut: (rawPath: string) => boolean,
): { files: string[]; renames: { from: string; to: string }[]; held: string[] } {
  const files: string[] = []
  const renames: { from: string; to: string }[] = []
  const held: string[] = []
  const r = gitRaw(root, ['diff', '--cached', '--name-status', '-z', '--find-renames'])
  if (!r.ok || r.out === '') return { files, renames, held }
  const text = (raw: string) => Buffer.from(raw, 'latin1').toString('utf8')
  const tokens = r.out.split('\0').filter((s) => s.length > 0)
  for (let i = 0; i < tokens.length; i += 1) {
    const status = tokens[i] as string
    const isPair = status.startsWith('R') || status.startsWith('C')
    const from = tokens[i + 1]
    if (from === undefined) break
    if (isPair) {
      const to = tokens[i + 2]
      if (to === undefined) break
      if (leaveOut(to)) {
        held.push(to)
        if (status.startsWith('R')) files.push(text(from))
      } else {
        renames.push({ from: text(from), to: text(to) })
        files.push(text(to))
      }
      i += 2
    } else {
      if (status === 'A' && leaveOut(from)) held.push(from)
      else files.push(text(from))
      i += 1
    }
  }
  return { files, renames, held }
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
