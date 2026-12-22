// Files that are on disk but that no hook may commit. A hook commits after every
// tool call and the branch is pushed, so anything it stages is published without
// anybody having decided that. Two kinds of file stay out:
//
//  - files that were in no commit when the session started. The person may never
//    have meant to share them, and the session did not make them;
//  - new files whose name says they hold a secret, whoever made them.
//
// A file already in HEAD is the team's own decision and is never affected.
//
// Which files were here first is recorded per session, at session start, in
// .switchboard/untracked-<session>.pid. A session with no record (the hooks were
// upgraded under it, or its start was lost) takes everything untracked at its first
// commit as having been here, because the other guess publishes somebody's file.
//
// Inside this module a path is git's raw bytes, one character per byte (latin1), so
// a name that is not valid UTF-8 still survives the trip from git and back to git.

import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import path from 'node:path'

import { switchboardDir, writePrivate } from './files.ts'
import { git, gitRaw } from './git.ts'
import { leftOutOfCommits } from './strings.ts'
import type { LeftOutReason } from './strings.ts'

/* ------------------------------ what is secret ----------------------------- */

/** The whole list, matched against the file's name without regard to case. cli/README.md repeats it. */
const SECRET_NAMES = new Set([
  '.env',
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  '.netrc',
  '_netrc',
  '.npmrc',
  '.pypirc',
  '.pgpass',
  '.htpasswd',
  '.git-credentials',
  'credentials.json',
  'service-account.json',
])
const SECRET_EXTENSIONS = /\.(pem|key|p8|p12|pfx|jks|keystore|ppk|kdbx)$/
/** By their place as well as their name. The last two hold this clone's own token. */
const SECRET_PATHS = /(^|\/)(\.aws\/credentials|\.switchboard\/local\.json|\.claude\/settings\.local\.json)$/
/** `.env.example` and the like hold no values. */
const ENV_TEMPLATE = /\.(example|sample|template|dist)$/

export function looksSecret(file: string): boolean {
  const lower = file.toLowerCase()
  const name = lower.slice(lower.lastIndexOf('/') + 1)
  if (name.startsWith('.env.')) return !ENV_TEMPLATE.test(name)
  return SECRET_NAMES.has(name) || SECRET_EXTENSIONS.test(name) || SECRET_PATHS.test(lower)
}

/** This clone's own state. Every `init` ignores it; a repo without those lines still must not publish it. */
function isOwnState(file: string): boolean {
  return (
    file === '.claude/settings.local.json' ||
    (file.startsWith('.switchboard/') && file !== '.switchboard/config.json' && file !== '.switchboard/hook.mjs')
  )
}

/* -------------------------------- git status ------------------------------- */

const decode = (raw: string): string => Buffer.from(raw, 'latin1').toString('utf8')
/** Macs hand over either Unicode form of an accented letter; git reports the composed one. */
const encode = (text: string): string => Buffer.from(text.normalize('NFC'), 'utf8').toString('latin1')

type Entry = {
  file: string
  /** In no commit: untracked, or only staged. */
  isNew: boolean
  /** Staged as another name for a file that is in a commit. */
  renamed: boolean
  /** Gone from the working tree but still in the index. */
  deleted: boolean
  /** The working tree has something the index does not. */
  unstaged: boolean
}

/** One fork, whatever the tree looks like. Null when git cannot say. */
function readStatus(root: string): Entry[] | null {
  const r = gitRaw(root, ['status', '--porcelain', '-z', '--untracked-files=all', '--find-renames'])
  if (!r.ok) return null
  const tokens = r.out.split('\0')
  const entries: Entry[] = []
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i] as string
    if (token.length < 4) continue
    const [x, y] = token
    const code = token.slice(0, 2)
    const unmerged = x === 'U' || y === 'U' || code === 'AA' || code === 'DD'
    const renamed = /[RC]/.test(code)
    entries.push({
      file: token.slice(3),
      isNew: code === '??' || (!unmerged && (x === 'A' || y === 'A')),
      renamed,
      deleted: y === 'D',
      unstaged: y !== ' ',
    })
    if (renamed) i += 1 // the old name follows
  }
  return entries
}

/* -------------------------------- the record ------------------------------- */

/**
 * `files` maps every file left out so far to an identity that survives a rename.
 * `untold` holds the ones no message has named yet.
 */
type LeftOutRecord = { files: Map<string, string>; untold: Map<string, LeftOutReason> }
type StoredRecord = { v: 1; files: Record<string, string>; untold: Record<string, LeftOutReason> }

const RECORD_FILE = /^untracked-.*\.pid$/
const RECORD_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000
/** Above this many files the identities are not refreshed after the start: one lstat each, on every command. */
const REFRESH_MAX = 200
/** Above this many new files, a session start does not hash them to look for moved ones. */
const MOVED_MAX = 1000

/** The name ends in .pid because every .gitignore that `init` has written ignores those. */
function recordPath(root: string, sessionId: string): string {
  return path.join(switchboardDir(root), `untracked-${sessionId.replace(/[^\w-]/g, '_').slice(0, 80)}.pid`)
}

function parseRecord(file: string): LeftOutRecord | null {
  try {
    const stored = JSON.parse(readFileSync(file, 'utf8')) as StoredRecord
    if (stored.v !== 1) return null
    return { files: new Map(Object.entries(stored.files)), untold: new Map(Object.entries(stored.untold)) }
  } catch {
    return null
  }
}

/** The record this process last read or wrote, so that one hook parses it once. */
let loaded: { file: string; record: LeftOutRecord } | null = null

function save(root: string, sessionId: string, record: LeftOutRecord): void {
  const file = recordPath(root, sessionId)
  loaded = { file, record }
  // fromEntries defines each key, so a file named __proto__ is only a file name.
  const stored: StoredRecord = {
    v: 1,
    files: Object.fromEntries(record.files),
    untold: Object.fromEntries(record.untold),
  }
  try {
    mkdirSync(path.dirname(file), { recursive: true })
    writePrivate(file, JSON.stringify(stored))
  } catch {
    // Unwritable .switchboard: each hook then finds no record and leaves everything out.
  }
}

function load(root: string, sessionId: string): LeftOutRecord | null {
  const file = recordPath(root, sessionId)
  if (loaded?.file === file) return loaded.record
  const record = parseRecord(file)
  if (record !== null) loaded = { file, record }
  return record
}

/** Inode, birth time, last change, size. Empty when the file is gone. */
function identity(root: string, file: string): string {
  try {
    const s = lstatSync(Buffer.concat([Buffer.from(`${root}/`), Buffer.from(file, 'latin1')]))
    return `${s.ino}:${s.birthtimeMs}:${s.mtimeMs}:${s.size}`
  } catch {
    return ''
  }
}

/**
 * The same file under another name. The inode alone is not enough, because some
 * filesystems reuse one as soon as it is free. A birth time settles it where there
 * is one; elsewhere it reads as 0 or changes with the name, and then an unchanged
 * file still matches on its content's age and size.
 */
function sameFile(a: string, b: string): boolean {
  const [ino, birth, mtime, size] = a.split(':')
  const [ino2, birth2, mtime2, size2] = b.split(':')
  if (ino === '' || ino !== ino2) return false
  return (Number(birth) > 0 && birth === birth2) || (mtime === mtime2 && size === size2)
}

/**
 * New files that are only a committed file moved with plain `mv` before the session.
 * The deletion will be committed, so leaving the new name out would publish half of a
 * move. Git has the content already, which is also how they are recognised.
 */
function movedBefore(root: string, entries: Entry[]): Set<string> {
  const fresh = entries.filter((e) => e.isNew && !looksSecret(e.file) && !/[\n/]$|\n/.test(e.file)).map((e) => e.file)
  if (fresh.length === 0 || fresh.length > MOVED_MAX || !entries.some((e) => e.deleted)) return new Set()
  const deleted = gitRaw(root, ['ls-files', '--deleted', '--stage', '-z'])
  const hashes = gitRaw(root, ['hash-object', '--stdin-paths'], { input: fresh.map((f) => `${f}\n`).join('') })
  if (!deleted.ok || !hashes.ok) return new Set()
  const blobs = new Set(deleted.out.split('\0').map((line) => line.split(' ')[1]))
  const hash = hashes.out.split('\n')
  return new Set(fresh.filter((_, i) => blobs.has(hash[i])))
}

function snapshot(
  root: string,
  sessionId: string,
  entries: Entry[],
  reason: 'before' | 'unsure',
  except: Set<string> = new Set(),
): LeftOutRecord {
  const known = load(root, sessionId)
  const record: LeftOutRecord = { files: new Map(known?.files), untold: new Map(known?.untold) }
  const moved = movedBefore(root, entries)
  for (const { file, isNew, renamed } of entries) {
    const secret = looksSecret(file)
    if (!(isNew || (renamed && secret)) || isOwnState(file) || except.has(file) || moved.has(file)) continue
    if (!record.files.has(file)) record.untold.set(file, secret ? 'secret' : reason)
    record.files.set(file, identity(root, file))
  }
  save(root, sessionId, record)
  return record
}

/**
 * Called at every session start, before the agent's first tool call. A resumed
 * session adds to what it knew: its own files were committed as it made them, so
 * whatever is new here came from somebody else while it was away. Compaction is the
 * exception, because nothing stopped: a file from a command that is still running
 * would be taken for somebody else's.
 */
export function recordUntracked(root: string, sessionId: string, source?: string): void {
  if (source === 'compact' && load(root, sessionId) !== null) return
  forgetLeftOut(root, RECORD_MAX_AGE_MS)
  const entries = readStatus(root)
  if (entries === null) {
    // No record beats a wrong one: the next commit takes the safe side.
    rmSync(recordPath(root, sessionId), { force: true })
    loaded = null
    return
  }
  snapshot(root, sessionId, entries, 'before')
}

/**
 * The message that names what has been left out and not yet reported, or null. Asking
 * marks it as told. It normally looks only at what this process has read, because a
 * record that was not needed holds nothing new. `fromEarlier` reads it anyway, for a
 * harness where the hook that leaves a file out has no way to say so.
 */
export function takeLeftOutNotice(root: string, sessionId: string, fromEarlier = false): string | null {
  const file = recordPath(root, sessionId)
  const record = fromEarlier ? load(root, sessionId) : loaded?.file === file ? loaded.record : null
  if (record === null || record.untold.size === 0) return null
  const text = leftOutOfCommits([...record.untold].map(([file, reason]) => ({ file: decode(file), reason })))
  record.untold.clear()
  save(root, sessionId, record)
  return text
}

/* -------------------------------- committing ------------------------------- */

/** Which of these changes stay out. Adds new ones to the record. */
function findLeftOut(root: string, sessionId: string, entries: Entry[]): Set<string> {
  const record = load(root, sessionId) ?? snapshot(root, sessionId, entries, 'unsure')
  const out = new Set<string>()
  const strangers: string[] = []
  let changed = false
  const add = (file: string, reason: LeftOutReason, id: string) => {
    record.files.set(file, id)
    record.untold.set(file, reason)
    out.add(file)
    changed = true
  }
  for (const { file, isNew, renamed } of entries) {
    if (!isNew && !renamed) continue
    if (isOwnState(file) || record.files.has(file)) out.add(file)
    else if (looksSecret(file)) add(file, 'secret', identity(root, file))
    else strangers.push(file)
  }
  if (strangers.length > 0 && record.files.size > 0) {
    const byInode = new Map<string, string[]>()
    for (const id of record.files.values()) {
      const inode = id.slice(0, id.indexOf(':'))
      byInode.set(inode, [...(byInode.get(inode) ?? []), id])
    }
    for (const file of strangers) {
      const id = identity(root, file)
      if (byInode.get(id.slice(0, id.indexOf(':')))?.some((known) => sameFile(known, id))) add(file, 'moved', id)
    }
  }
  // An editor that saves by replacing the file gives it a new inode.
  if (record.files.size <= REFRESH_MAX) {
    for (const file of out) {
      const id = record.files.has(file) ? identity(root, file) : ''
      if (id === '' || id === record.files.get(file)) continue
      record.files.set(file, id)
      changed = true
    }
  }
  if (changed) save(root, sessionId, record)
  return out
}

/** Says whether a file that is staged and in no commit stays out of this one. */
export type LeaveOut = (rawPath: string) => boolean

/**
 * Stages what a command changed, by name: a bare `git add -A` would take what is
 * left out, and anything that appeared since the status was read. Null means there
 * is nothing to commit. A tree with no changes costs one fork, as does one where
 * only left-out files remain.
 */
export function stageSweep(root: string, sessionId: string): LeaveOut | null {
  const entries = readStatus(root)
  if (entries === null) return null
  if (entries.length === 0) {
    // Nothing was here, so the next command's files are its own.
    if (!existsSync(recordPath(root, sessionId))) snapshot(root, sessionId, entries, 'unsure')
    return null
  }
  const out = findLeftOut(root, sessionId, entries)
  const rest = entries.filter((e) => !out.has(e.file))
  if (rest.length === 0) return null
  // A repository inside this one is listed with a slash that update-index refuses.
  const files = rest.filter((e) => e.unstaged).map((e) => e.file.replace(/\/$/, ''))
  if (files.length > 0) {
    const input = files.map((f) => `${f}\0`).join('')
    const staged = gitRaw(root, ['update-index', '--add', '--remove', '--replace', '-z', '--stdin'], { input })
    if (!staged.ok) return null
  }
  return (file) => out.has(file) || looksSecret(file) || isOwnState(file)
}

/**
 * Stages the files an edit tool named. That is what lets a file that was here before
 * into a commit; a new file that looks like a secret still stays out.
 */
export function stageEdit(
  root: string,
  sessionId: string,
  relPaths: string[],
): { added: string[]; leaveOut: LeaveOut } {
  const named = new Set(relPaths.map(encode))
  if (!existsSync(recordPath(root, sessionId))) {
    const entries = readStatus(root)
    if (entries !== null) snapshot(root, sessionId, entries, 'unsure', named)
  }
  const added: string[] = []
  for (const relPath of relPaths) {
    const file = encode(relPath)
    if ((looksSecret(file) || isOwnState(file)) && !git(root, 'cat-file', '-e', `HEAD:${relPath}`).ok) {
      named.delete(file)
      // Git ignores it already, so nobody expects to see it in a commit.
      if (isOwnState(file) || git(root, 'check-ignore', '-q', '--', relPath).ok) continue
      const record = load(root, sessionId)
      if (record === null || record.files.has(file)) continue
      record.files.set(file, identity(root, file))
      record.untold.set(file, 'secret')
      save(root, sessionId, record)
      continue
    }
    // One `git add` per path: a patch may name a file git cannot stage (ignored, or
    // added and gone again), and in a single call that would leave out the others too.
    if (git(root, 'add', '--', relPath).ok) added.push(relPath)
  }
  return {
    added,
    // The commit takes the whole index, and the agent may have staged something else.
    leaveOut: (file) =>
      !named.has(file) && (looksSecret(file) || isOwnState(file) || (load(root, sessionId)?.files.has(file) ?? false)),
  }
}

/**
 * Commits the index except `held`, which stays staged exactly as it was: the index
 * belongs to the person or agent who staged it. The commit is made from a copy.
 */
export function commitIndex(root: string, message: string, held: string[]): boolean {
  const commit = ['commit', '--no-verify', '-m', message]
  if (held.length === 0) return git(root, ...commit).ok
  const paths = git(root, 'rev-parse', '--git-path', 'index', '--git-path', 'MERGE_HEAD').out.split('\n')
  const [index, mergeHead] = paths.map((p) => path.resolve(root, p))
  // In a merge the held file may be the other side's, and leaving it out would delete it.
  if (index === undefined || mergeHead === undefined || existsSync(mergeHead)) return false
  const copy = `${index}.switchboard-${process.pid}`
  const env = { GIT_INDEX_FILE: copy }
  try {
    copyFileSync(index, copy)
    const input = held.map((f) => `${f}\0`).join('')
    return (
      gitRaw(root, ['update-index', '--force-remove', '-z', '--stdin'], { input, env }).ok &&
      gitRaw(root, commit, { env }).ok
    )
  } catch {
    return false
  } finally {
    rmSync(copy, { force: true })
  }
}

/* ----------------------------------- reset --------------------------------- */

/** Deletes the records older than `maxAgeMs`, or all of them. */
export function forgetLeftOut(root: string, maxAgeMs = 0): void {
  const dir = switchboardDir(root)
  try {
    for (const name of readdirSync(dir)) {
      const file = path.join(dir, name)
      if (RECORD_FILE.test(name) && Date.now() - statSync(file).mtimeMs >= maxAgeMs) rmSync(file, { force: true })
    }
  } catch {
    // No .switchboard, or another process is cleaning it up too.
  }
}

/** Whether any session in this clone leaves this untracked file out. */
export function leftOutBySomeSession(root: string): (relPath: string) => boolean {
  const dir = switchboardDir(root)
  const names = existsSync(dir) ? readdirSync(dir).filter((n) => RECORD_FILE.test(n)) : []
  const records = names.map((n) => parseRecord(path.join(dir, n)))
  return (relPath) => {
    const file = encode(relPath)
    return looksSecret(file) || records.some((r) => r?.files.has(file))
  }
}
