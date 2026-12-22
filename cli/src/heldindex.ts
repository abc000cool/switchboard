// Takes staged files out of the index for the length of a pull, and puts them back.
//
// A file the hooks leave out of commits can still be staged, by `git add -A` for one,
// and git refuses to rebase or reset while anything is staged. The entries are written
// to .switchboard/held-index.pid before they leave the index, so that a hook killed in
// between (Claude Code stops one that takes too long) loses nothing: every later hook
// looks for that file and finishes the job. The file on disk is not touched at all.
//
// Paths are git's raw bytes, one character per byte, as in leftout.ts.

import { existsSync, readFileSync, rmSync, statSync } from 'node:fs'
import path from 'node:path'

import { switchboardDir, writePrivate } from './files.ts'
import { gitRaw } from './git.ts'
import { pidAlive } from './pid.ts'

/** `lines` are index entries as `git update-index --index-info` reads them; `intent` are `git add -N` ones. */
type Journal = { pid: number; at: number; lines: string[]; intent: string[] }

/** After this long the pid in a journal belongs to something else. */
const OWNER_MAX_AGE_MS = 10 * 60 * 1000

function journalPath(root: string): string {
  return path.join(switchboardDir(root), 'held-index.pid')
}

/** The git folder of this checkout, without a fork. In a linked worktree `.git` is a file that names it. */
export function gitDir(root: string): string {
  const dotGit = path.join(root, '.git')
  try {
    if (statSync(dotGit).isDirectory()) return dotGit
    return path.resolve(
      root,
      readFileSync(dotGit, 'utf8')
        .replace(/^gitdir: /, '')
        .trim(),
    )
  } catch {
    return dotGit
  }
}

function isRebasing(root: string): boolean {
  return ['rebase-merge', 'rebase-apply'].some((name) => existsSync(path.join(gitDir(root), name)))
}

/** A merge, rebase, cherry-pick or revert that somebody still has to finish. */
export function isMidway(root: string): boolean {
  const heads = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD']
  return isRebasing(root) || heads.some((name) => existsSync(path.join(gitDir(root), name)))
}

function stagedLines(root: string): string[] | null {
  const r = gitRaw(root, ['ls-files', '--stage', '-z'])
  return r.ok ? r.out.split('\0').filter((line) => line.length > 0) : null
}

const pathOf = (line: string): string => line.slice(line.indexOf('\t') + 1)

/** False means nothing changed. `intentOnly` is a file added with `git add -N`, which has no content yet. */
export function setAside(root: string, files: { file: string; intentOnly: boolean }[]): boolean {
  if (!restoreIndex(root)) return false
  const lines = stagedLines(root)
  if (lines === null) return false
  const intent = files.filter((f) => f.intentOnly).map((f) => f.file)
  const staged = new Set(files.filter((f) => !f.intentOnly).map((f) => f.file))
  const journal: Journal = {
    pid: process.pid,
    at: Date.now(),
    lines: lines.filter((l) => staged.has(pathOf(l))),
    intent,
  }
  try {
    writePrivate(journalPath(root), JSON.stringify(journal))
  } catch {
    return false
  }
  const input = files.map((f) => `${f.file}\0`).join('')
  if (gitRaw(root, ['update-index', '--force-remove', '-z', '--stdin'], { input }).ok) return true
  rmSync(journalPath(root), { force: true })
  return false
}

/** Puts back what a pull set aside. True when nothing is left to put back; without a journal that costs one stat. */
export function restoreIndex(root: string): boolean {
  const file = journalPath(root)
  if (!existsSync(file)) return true
  let journal: Journal
  try {
    journal = JSON.parse(readFileSync(file, 'utf8')) as Journal
  } catch {
    return false
  }
  const ownerRuns = journal.pid !== process.pid && pidAlive(journal.pid) && Date.now() - journal.at < OWNER_MAX_AGE_MS
  // `git rebase --continue` would commit whatever is staged, so not before that is over.
  if (ownerRuns || isRebasing(root)) return false
  const current = stagedLines(root)
  if (current === null) return false
  // Staged again since: the newer content is the one somebody wants.
  const present = new Set(current.map(pathOf))
  const lines = journal.lines.filter((line) => !present.has(pathOf(line)))
  const intent = journal.intent.filter((f) => !present.has(f))
  if (lines.length > 0) {
    const input = lines.map((line) => `${line}\0`).join('')
    if (!gitRaw(root, ['update-index', '-z', '--index-info'], { input }).ok) return false
  }
  for (const f of intent) {
    // Fails only when the file is gone, and then there is nothing to intend.
    gitRaw(root, ['--literal-pathspecs', 'add', '-f', '-N', '--', Buffer.from(f, 'latin1').toString('utf8')])
  }
  rmSync(file, { force: true })
  return true
}
