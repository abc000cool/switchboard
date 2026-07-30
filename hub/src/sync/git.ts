// Hub-side clone operations (ARCHITECTURE §6). All git runs through execFile in
// the clone at <dataDir>/repo — never a working tree humans touch. Every method
// resolves (never throws) with a typed result, and every mutating op that fails
// hard-resets the clone back to origin/<liveBranch> before reporting, so a failed
// sync can never leave conflict state behind for the next one.

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

export type HubRepoConfig = {
  remote: string
  /** Hub data directory for this repo; the clone lives at <dataDir>/repo. */
  dataDir: string
  baseBranch: string
  liveBranch: string
}

/** squashMergeToLive failure reason when the branch adds nothing over live. */
export const NO_CHANGES = 'no_changes'

export type CommitResult = { ok: true; sha: string; files: string[] } | { ok: false; reason: string }

type ExecResult = { ok: boolean; stdout: string; stderr: string }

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

  constructor(cfg: HubRepoConfig) {
    this.remote = cfg.remote
    this.dataDir = cfg.dataDir
    this.dir = path.join(cfg.dataDir, 'repo')
    this.baseBranch = cfg.baseBranch
    this.liveBranch = cfg.liveBranch
  }

  private exec(args: string[], cwd = this.dir): Promise<ExecResult> {
    return new Promise((resolve) => {
      execFile('git', args, { cwd, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
        resolve({ ok: !err, stdout: String(stdout), stderr: String(stderr) })
      })
    })
  }

  /** Commits are authored in this clone (squash merges, reverts); identity is local config. */
  private async ensureIdentity(): Promise<void> {
    await this.exec(['config', 'user.name', 'switchboard-hub'])
    await this.exec(['config', 'user.email', 'hub@switchboard.invalid'])
    await this.exec(['config', 'commit.gpgsign', 'false'])
  }

  async ensureClone(): Promise<{ ok: true } | { ok: false; reason: string }> {
    if (fs.existsSync(path.join(this.dir, '.git'))) {
      await this.ensureIdentity()
      const f = await this.exec(['fetch', 'origin', '--prune'])
      return f.ok ? { ok: true } : { ok: false, reason: reasonOf(f) }
    }
    fs.mkdirSync(this.dataDir, { recursive: true })
    const clone = await this.exec(['clone', this.remote, this.dir], this.dataDir)
    if (!clone.ok) return { ok: false, reason: reasonOf(clone) }
    await this.ensureIdentity()
    return { ok: true }
  }

  async fetch(): Promise<boolean> {
    const r = await this.exec(['fetch', 'origin', '--prune'])
    return r.ok
  }

  /** Tip sha of a branch: the remote-tracking ref (post-fetch truth) first, local head as fallback. */
  async tipOf(branch: string): Promise<string | null> {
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
    if (!base.ok) return { ok: false, reason: `origin/${this.baseBranch} not found` }
    const co = await this.exec(['checkout', '-B', this.liveBranch, `origin/${this.baseBranch}`])
    if (!co.ok) return { ok: false, reason: reasonOf(co) }
    const push = await this.exec(['push', '-u', 'origin', this.liveBranch])
    if (!push.ok) return { ok: false, reason: reasonOf(push) }
    return { ok: true, sha: base.stdout.trim(), created: true }
  }

  /** Commits on live not reachable from baseSha — the §8 divergence number. */
  async countBehind(baseSha: string): Promise<number | null> {
    if (!baseSha) return null
    const liveTip = await this.tipOf(this.liveBranch)
    if (!liveTip) return null
    const r = await this.exec(['rev-list', '--count', `${baseSha}..${liveTip}`])
    if (!r.ok) return null
    const n = Number.parseInt(r.stdout.trim(), 10)
    return Number.isFinite(n) ? n : null
  }

  /** True when `ancestor` is reachable from `descendant` (cheap already-merged test). */
  async isAncestor(ancestor: string, descendant: string): Promise<boolean> {
    const r = await this.exec(['merge-base', '--is-ancestor', ancestor, descendant])
    return r.ok
  }

  /** True when the sha names a commit present in the clone's object store (fetched at some point). */
  async hasCommit(sha: string): Promise<boolean> {
    const r = await this.exec(['cat-file', '-e', `${sha}^{commit}`])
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
    // --no-renames: a rename reports as delete(old)+add(new), so contracts defined
    // in the old path stay flagged (ARCHITECTURE §3 treats renames as edits to both).
    const r = await this.exec(['diff', '--no-renames', '--name-only', fromSha, toSha])
    return r.ok ? lines(r.stdout) : []
  }

  /**
   * Candidate squash-merge of origin/<sessionBranch> onto the local live branch.
   * Commits locally only — the caller gates the build, then pushes or resets.
   */
  async squashMergeToLive(args: { sessionBranch: string; message: string }): Promise<CommitResult> {
    const co = await this.exec(['checkout', '-B', this.liveBranch, `origin/${this.liveBranch}`])
    if (!co.ok) return this.fail(reasonOf(co))
    const merge = await this.exec(['merge', '--squash', `origin/${args.sessionBranch}`])
    if (!merge.ok) return this.fail(reasonOf(merge))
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
    const co = await this.exec(['checkout', '-B', this.liveBranch, `origin/${this.liveBranch}`])
    if (!co.ok) return this.fail(reasonOf(co))
    const revert = await this.exec(['revert', '--no-commit', '--no-edit', ...args.shas])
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
    const r = await this.exec(['push', 'origin', branch])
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
