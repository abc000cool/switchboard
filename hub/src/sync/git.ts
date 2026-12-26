// Hub-side clone operations (ARCHITECTURE §6). All git runs through execFile in
// the clone at <dataDir>/repo — never a working tree humans touch. Every method
// resolves (never throws) with a typed result, and every mutating op that fails
// hard-resets the clone back to origin/<liveBranch> before reporting, so a failed
// sync can never leave conflict state behind for the next one.

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { ensurePrivateDir } from '../private-files.ts'
import { isBranchName, isSha } from './refs.ts'
import { hideRemotePassword } from './remote-url.ts'
import { withoutHubSecrets } from './buildgate.ts'

export type HubRepoConfig = {
  remote: string
  /** Hub data directory for this repo; the clone lives at <dataDir>/repo. */
  dataDir: string
  baseBranch: string
  liveBranch: string
  /** Ceiling for LOCAL plumbing (rev-parse, ls-tree, diff, checkout, commit). */
  gitTimeoutMs?: number
  /** Ceiling for the network verbs: clone, fetch, push. */
  gitNetworkTimeoutMs?: number
  /** Ceiling for merge and revert, which read and rewrite the whole tree. */
  gitMergeTimeoutMs?: number
}

/**
 * Three ceilings, because the three classes of git call have nothing in common.
 * 20s is a generous cap on local plumbing and a hostile one on a clone: a large
 * monorepo, a cold GitHub or a slow uplink exceeds it routinely, and the clone is on
 * the hub's startup path (a failure there exits before the hub ever listens) while
 * the push is on every task-boundary sync (a failure there retains the lease and
 * leaves the task in progress, on every retry). All three are overridable from
 * HubConfig — flag or env — so no ceiling here is a wall.
 */
export const DEFAULT_GIT_TIMEOUT_MS = 20_000
export const DEFAULT_GIT_NETWORK_TIMEOUT_MS = 5 * 60_000
export const DEFAULT_GIT_MERGE_TIMEOUT_MS = 60_000

/**
 * Credentials are never entered interactively on the hub: a prompt would hold the
 * single git lock until a human that is not there answers it. With these set, a repo
 * needing credentials fails immediately with git's own "could not read Username"
 * instead of hanging the whole demo.
 */
const NON_INTERACTIVE_GIT_ENV = {
  GIT_TERMINAL_PROMPT: '0',
  GIT_ASKPASS: '',
  GCM_INTERACTIVE: 'never',
}

/**
 * Stated on every call, where they outrank the user's git config and this clone's own. The
 * clone's is not to be trusted: the build gate runs branch code in it, which can write a
 * setting (husky does, on `npm ci`) that this process would then act on.
 *
 * The first two stop git running a program at a moment nobody chose. The rest are settings a
 * person keeps for their own commits, and each of them made a hub merge fail or come out
 * differently. Everything about reaching the remote (credential helpers, ssh, proxies, url
 * rewrites) stays the user's, and so do filters and merge drivers, because a repo that names
 * one in .gitattributes, as Git LFS does, needs it to run.
 */
const HUB_GIT_CONFIG = [
  'core.hooksPath=/dev/null',
  'core.fsmonitor=false',
  'core.attributesFile=/dev/null',
  'diff.ignoreSubmodules=none',
  'commit.gpgSign=false',
  'push.gpgSign=false',
  'push.recurseSubmodules=no',
  'merge.ff=true',
  'merge.verifySignatures=false',
  'merge.default=text',
  'merge.renames=true',
  'merge.directoryRenames=conflict',
  'merge.renormalize=false',
].flatMap((setting) => ['-c', setting])

/**
 * The program git starts at the other end, which for a local path is this machine. These
 * have to be arguments: for this setting git keeps the first value it reads, the clone's.
 */
const FETCH_PROGRAM = '--upload-pack=git-upload-pack'
const PUSH_PROGRAM = '--receive-pack=git-receive-pack'

/** squashMergeToLive failure reason when the branch adds nothing over live. */
export const NO_CHANGES = 'no_changes'

export type CommitResult =
  { ok: true; sha: string; files: string[] } | { ok: false; reason: string; conflictFiles?: string[] }

type ExecResult = { ok: boolean; stdout: string; stderr: string }

/**
 * The files a failed merge reported as conflicted, from git's own
 * "CONFLICT (…): Merge conflict in <path>" lines (the rename/delete variants put the
 * path after " in " too). Empty for any failure that is not a content conflict, which is
 * what lets a caller tell "these two branches disagree about these files" — a fact worth
 * stating to an agent — from plumbing failures that are not.
 */
export function conflictFilesOf(r: { stdout: string; stderr: string }): string[] {
  const out: string[] = []
  for (const line of lines(r.stdout + '\n' + r.stderr)) {
    if (!line.startsWith('CONFLICT (')) continue
    // Two phrasings cover git's conflict families: "Merge conflict in <path>" for
    // content/add-add, and "<path> deleted|modified|renamed[ to <new>]|added in <ref>…" for the
    // modify/delete and rename shapes (including rename/rename), where the path leads.
    const m =
      /Merge conflict in (.+)$/.exec(line) ??
      /^CONFLICT \([^)]+\): (.+?) (?:deleted|modified|renamed(?: to .+?)?|added) in /.exec(line)
    if (m?.[1] && !out.includes(m[1])) out.push(m[1])
  }
  return out
}

function reasonOf(r: ExecResult): string {
  return (r.stderr.trim() || r.stdout.trim() || 'git command failed').slice(0, 400)
}

function lines(text: string): string[] {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
}

export class HubRepo {
  /** Absolute path of the hub-side clone; also the build gate's cwd. */
  readonly dir: string
  readonly liveBranch: string
  private readonly remote: string
  private readonly baseBranch: string
  private readonly dataDir: string
  private readonly timeoutMs: number
  private readonly networkTimeoutMs: number
  private readonly mergeTimeoutMs: number

  constructor(cfg: HubRepoConfig) {
    this.remote = cfg.remote
    this.dataDir = cfg.dataDir
    this.dir = path.join(cfg.dataDir, 'repo')
    this.baseBranch = cfg.baseBranch
    this.liveBranch = cfg.liveBranch
    this.timeoutMs = cfg.gitTimeoutMs ?? DEFAULT_GIT_TIMEOUT_MS
    // A caller that raises only the plumbing ceiling means the network ceiling too:
    // a network verb is never allowed less time than local plumbing gets.
    this.networkTimeoutMs = Math.max(cfg.gitNetworkTimeoutMs ?? DEFAULT_GIT_NETWORK_TIMEOUT_MS, this.timeoutMs)
    this.mergeTimeoutMs = cfg.gitMergeTimeoutMs ?? DEFAULT_GIT_MERGE_TIMEOUT_MS
  }

  /** The ceiling a network verb runs under; read by tests and by the startup banner. */
  get networkTimeout(): number {
    return this.networkTimeoutMs
  }

  /**
   * Every git call in the hub goes through here: bounded by a timeout and unable to
   * ask a human anything. A timeout is a plain failure result like any other — the
   * never-throw contract holds, so the git lock is always released. execFile THROWS on an
   * argument it cannot pass (a NUL byte), so that is turned into a failure result too.
   *
   * Refs and shas that came off the wire are shape-checked by the methods below and then
   * passed after `--end-of-options`. checkout is the exception: git 2.34 reads the
   * marker as a pathspec there, and the only branches it is given are the hub's own
   * configuration.
   *
   * Whatever git itself starts (a filter, a merge driver, an ssh command) gets this
   * environment too, so it is the one the build gate gets: without the hub's keys.
   */
  private exec(args: string[], cwd = this.dir, timeoutMs = this.timeoutMs): Promise<ExecResult> {
    return new Promise((resolve) => {
      try {
        execFile(
          'git',
          [...HUB_GIT_CONFIG, ...args],
          {
            cwd,
            maxBuffer: 16 * 1024 * 1024,
            timeout: timeoutMs,
            killSignal: 'SIGKILL',
            env: { ...withoutHubSecrets(process.env), ...NON_INTERACTIVE_GIT_ENV },
          },
          (err, stdout, stderr) => {
            const timedOut = !!err && (err as { killed?: boolean }).killed === true
            const timeoutLine = `git ${args[0] ?? 'command'} exceeded its ${Math.round(timeoutMs / 1000)}s hub timeout and was stopped.`
            const said = hideRemotePassword(String(stderr), this.remote)
            const detail = said.trim()
            resolve({
              ok: !err,
              stdout: String(stdout),
              stderr: timedOut ? [detail, timeoutLine].filter(Boolean).join(' ') : said,
            })
          },
        )
      } catch (err) {
        resolve({ ok: false, stdout: '', stderr: err instanceof Error ? err.message : String(err) })
      }
    })
  }

  /** Commits are authored in this clone (squash merges, reverts); identity is local config. */
  private async ensureIdentity(): Promise<void> {
    await this.exec(['config', 'user.name', 'switchboard-hub'])
    await this.exec(['config', 'user.email', 'hub@switchboard.invalid'])
  }

  async ensureClone(): Promise<{ ok: true } | { ok: false; reason: string }> {
    if (fs.existsSync(path.join(this.dir, '.git'))) {
      await this.ensureIdentity()
      const f = await this.exec(['fetch', FETCH_PROGRAM, 'origin', '--prune'], this.dir, this.networkTimeoutMs)
      return f.ok ? { ok: true } : { ok: false, reason: reasonOf(f) }
    }
    ensurePrivateDir(this.dataDir)
    const clone = await this.exec(['clone', this.remote, this.dir], this.dataDir, this.networkTimeoutMs)
    if (!clone.ok) return { ok: false, reason: reasonOf(clone) }
    await this.ensureIdentity()
    return { ok: true }
  }

  async fetch(): Promise<boolean> {
    const r = await this.exec(['fetch', FETCH_PROGRAM, 'origin', '--prune'], this.dir, this.networkTimeoutMs)
    return r.ok
  }

  /** Tip sha of a branch: the remote-tracking ref (post-fetch truth) first, local head as fallback. */
  async tipOf(branch: string): Promise<string | null> {
    if (!isBranchName(branch)) return null
    const remote = await this.exec(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`])
    if (remote.ok) return remote.stdout.trim()
    const local = await this.exec(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])
    return local.ok ? local.stdout.trim() : null
  }

  /** Create liveBranch from baseBranch and push -u if origin doesn't have it yet. */
  async ensureLiveBranch(): Promise<{ ok: true; sha: string; created: boolean } | { ok: false; reason: string }> {
    await this.fetch()
    const live = await this.exec(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${this.liveBranch}`])
    if (live.ok) {
      const co = await this.exec(['checkout', '-B', this.liveBranch, `origin/${this.liveBranch}`])
      if (!co.ok) return { ok: false, reason: reasonOf(co) }
      return { ok: true, sha: live.stdout.trim(), created: false }
    }
    const base = await this.exec(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${this.baseBranch}`])
    if (!base.ok) {
      const refs = await this.exec(['for-each-ref', '--format=%(refname)', 'refs/remotes/origin'])
      if (refs.ok && lines(refs.stdout).length === 0) {
        return {
          ok: false,
          reason: `origin has no commits yet. Push a first commit to ${this.baseBranch}, then run this again.`,
        }
      }
      return { ok: false, reason: `origin/${this.baseBranch} not found` }
    }
    const co = await this.exec(['checkout', '-B', this.liveBranch, `origin/${this.baseBranch}`])
    if (!co.ok) return { ok: false, reason: reasonOf(co) }
    const push = await this.exec(
      ['push', PUSH_PROGRAM, '-u', 'origin', this.liveBranch],
      this.dir,
      this.networkTimeoutMs,
    )
    if (!push.ok) return { ok: false, reason: reasonOf(push) }
    return { ok: true, sha: base.stdout.trim(), created: true }
  }

  /** Commits on live not reachable from baseSha — the §8 divergence number. */
  async countBehind(baseSha: string): Promise<number | null> {
    if (!isSha(baseSha)) return null
    const liveTip = await this.tipOf(this.liveBranch)
    if (!liveTip) return null
    const r = await this.exec(['rev-list', '--count', '--end-of-options', `${baseSha}..${liveTip}`])
    if (!r.ok) return null
    const n = Number.parseInt(r.stdout.trim(), 10)
    return Number.isFinite(n) ? n : null
  }

  /** True when `ancestor` is reachable from `descendant` (cheap already-merged test). */
  async isAncestor(ancestor: string, descendant: string): Promise<boolean> {
    if (!isSha(ancestor) || !isSha(descendant)) return false
    const r = await this.exec(['merge-base', '--is-ancestor', '--end-of-options', ancestor, descendant])
    return r.ok
  }

  /** True when the sha names a commit present in the clone's object store (fetched at some point). */
  async hasCommit(sha: string): Promise<boolean> {
    if (!isSha(sha)) return false
    const r = await this.exec(['cat-file', '-e', '--end-of-options', `${sha}^{commit}`])
    return r.ok
  }

  /** Repo-relative paths at the live tip. */
  async listTree(): Promise<string[]> {
    const tip = await this.tipOf(this.liveBranch)
    if (!tip) return []
    const r = await this.exec(['ls-tree', '-r', '--name-only', tip])
    return r.ok ? lines(r.stdout) : []
  }

  async changedFiles(fromSha: string, toSha: string): Promise<string[]> {
    if (!isSha(fromSha) || !isSha(toSha)) return []
    // --no-renames: a rename reports as delete(old)+add(new), so contracts defined
    // in the old path stay flagged (ARCHITECTURE §3 treats renames as edits to both).
    const r = await this.exec(['diff', '--no-renames', '--name-only', '--end-of-options', fromSha, toSha])
    return r.ok ? lines(r.stdout) : []
  }

  /**
   * Candidate squash-merge of origin/<sessionBranch> onto the local live branch.
   * Commits locally only — the caller gates the build, then pushes or resets.
   */
  async squashMergeToLive(args: { sessionBranch: string; message: string }): Promise<CommitResult> {
    if (!isBranchName(args.sessionBranch)) return { ok: false, reason: 'the session has no usable working branch name' }
    // The merge starts from a pristine tree, not a bare checkout. A checkout keeps
    // untracked files, and an untracked file the branch tracks fails the merge with
    // "untracked working tree files would be overwritten" — which is how a package-lock
    // written into this clone by a gate run blocked a release in the trial. This clone is
    // the hub's own bookkeeping (docs/OPERATIONS.md); nothing human lives here to lose.
    if (!(await this.resetToRemote(this.liveBranch))) return this.fail('could not reset the hub clone')
    const merge = await this.exec(
      ['merge', '--squash', '--end-of-options', `origin/${args.sessionBranch}`],
      this.dir,
      this.mergeTimeoutMs,
    )
    if (!merge.ok) {
      const conflictFiles = conflictFilesOf(merge)
      const failed = await this.fail(reasonOf(merge))
      return conflictFiles.length > 0 ? { ...failed, conflictFiles } : failed
    }
    const staged = await this.exec(['diff', '--cached', '--quiet'])
    if (staged.ok) {
      await this.resetToRemote(this.liveBranch)
      return { ok: false, reason: NO_CHANGES }
    }
    const commit = await this.exec(['commit', '-m', args.message])
    if (!commit.ok) return this.fail(reasonOf(commit))
    return this.headCommit()
  }

  /** Revert the given live commits as one commit (locally; caller gates then pushes or resets). */
  async revertShas(args: { shas: string[]; message: string }): Promise<CommitResult> {
    if (!args.shas.every(isSha)) return { ok: false, reason: 'a commit to revert is not a sha' }
    const co = await this.exec(['checkout', '-B', this.liveBranch, `origin/${this.liveBranch}`])
    if (!co.ok) return this.fail(reasonOf(co))
    const revert = await this.exec(
      ['revert', '--no-commit', '--no-edit', '--end-of-options', ...args.shas],
      this.dir,
      this.mergeTimeoutMs,
    )
    if (!revert.ok) {
      await this.exec(['revert', '--abort']) // clears sequencer state if any; harmless otherwise
      return this.fail(reasonOf(revert))
    }
    const commit = await this.exec(['commit', '-m', args.message])
    await this.exec(['revert', '--quit']) // best-effort sequencer cleanup after --no-commit
    if (!commit.ok) return this.fail(reasonOf(commit))
    return this.headCommit()
  }

  async push(branch: string): Promise<boolean> {
    if (!isBranchName(branch)) return false
    const r = await this.exec(
      ['push', PUSH_PROGRAM, '--end-of-options', 'origin', branch],
      this.dir,
      this.networkTimeoutMs,
    )
    return r.ok
  }

  /** Force the clone back to origin's view of `branch`: clears conflicts, stray commits, untracked files. */
  async resetToRemote(branch: string): Promise<boolean> {
    // Bare `reset --hard` first: clears a conflicted index/tree without moving any branch ref,
    // so the follow-up checkout cannot fail on unmerged entries.
    const clear = await this.exec(['reset', '--hard'])
    const co = await this.exec(['checkout', '-f', '-B', branch, `origin/${branch}`])
    const clean = await this.exec(['clean', '-fd'])
    return clear.ok && co.ok && clean.ok
  }

  private async fail(reason: string): Promise<{ ok: false; reason: string }> {
    await this.resetToRemote(this.liveBranch)
    return { ok: false, reason }
  }

  private async headCommit(): Promise<CommitResult> {
    const sha = await this.exec(['rev-parse', 'HEAD'])
    if (!sha.ok) return this.fail(reasonOf(sha))
    // --no-renames: both sides of a rename enter the commit's file list (see changedFiles).
    const files = await this.exec(['show', '--no-renames', '--pretty=format:', '--name-only', 'HEAD'])
    return { ok: true, sha: sha.stdout.trim(), files: files.ok ? lines(files.stdout) : [] }
  }
}
