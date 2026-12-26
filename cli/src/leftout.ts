// Files that are on disk but that no hook may commit. A hook commits after every
// tool call and the branch is pushed, so anything it stages is published without
// anybody having decided that. Two kinds of file stay out:
//
//  - files that were in no commit when the session started, those that git ignored
//    included. The person may never have meant to share them, and the session did not
//    make them;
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
import type { GitResult } from './git.ts'
import { abortOwnRebase, gitDir, isMidway, restoreIndex, setAside } from './heldindex.ts'
import { commitBlockedByConflicts, commitRefused, leftOutOfCommits, notStaged, pullSkipped } from './strings.ts'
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
    file.endsWith('.switchboard-backup') ||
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
  /** Only when asked for. A folder that is ignored as a whole ends in a slash and stands for all of it. */
  ignored: boolean
  /** Staged as another name for a file that is in a commit. */
  renamed: boolean
  /** Has conflicts that nobody has resolved yet. */
  unmerged: boolean
  /** Added with `git add -N`, so the index holds its name and no content. */
  intentOnly: boolean
  /** Gone from the working tree but still in the index. */
  deleted: boolean
  /** The working tree has something the index does not. */
  unstaged: boolean
}

/** One fork, whatever the tree looks like. Null when git cannot say. */
function readStatus(root: string, untracked: 'all' | 'no' = 'all', ignored: 'matching' | 'no' = 'no'): Entry[] | null {
  const which = [`--untracked-files=${untracked}`, `--ignored=${ignored}`]
  const r = gitRaw(root, ['status', '--porcelain', '-z', '--find-renames', ...which])
  if (!r.ok) return null
  const tokens = r.out.split('\0')
  const entries: Entry[] = []
  const isTheirs = otherSide(root)
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i] as string
    if (token.length < 4) continue
    const [x, y] = token
    const code = token.slice(0, 2)
    const unmerged = x === 'U' || y === 'U' || code === 'AA' || code === 'DD'
    const file = token.slice(3)
    const renamed = /[RC]/.test(code)
    entries.push({
      file,
      isNew: code === '??' || (!unmerged && (x === 'A' || y === 'A') && !isTheirs(file)),
      renamed: renamed && !isTheirs(file),
      ignored: code === '!!',
      unmerged,
      intentOnly: code === ' A',
      deleted: y === 'D',
      unstaged: y !== ' ' && code !== '!!',
    })
    if (renamed) i += 1 // the old name follows
  }
  return entries
}

/**
 * During a merge or a cherry-pick, whether a staged file is in the commit being brought
 * in. It looks new here, but somebody has committed it already. Costs a fork only when
 * one is under way and there is a file to ask about.
 */
function otherSide(root: string): (file: string) => boolean {
  const heads = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REBASE_HEAD'].flatMap((name) => {
    try {
      return readFileSync(path.join(gitDir(root), name), 'utf8')
        .split('\n')
        .filter(Boolean)
    } catch {
      return []
    }
  })
  let names: Set<string> | null = null
  return (file) => {
    if (heads.length === 0) return false
    names ??= new Set(heads.flatMap((sha) => [...filesIn(root, sha)]))
    return names.has(file)
  }
}

function filesIn(root: string, commit: string): Set<string> {
  const r = gitRaw(root, ['ls-tree', '-r', '-z', '--name-only', commit])
  return new Set(r.ok ? r.out.split('\0').filter(Boolean) : [])
}

/* -------------------------------- the record ------------------------------- */

/**
 * `files` maps every file left out so far to an identity that survives a rename.
 * `untold` holds the ones no message has named yet. `folders` holds when each of their
 * folders last changed, which is how a file replaced by an editor is noticed. `ignored` is what
 * git ignored at the start: nothing to report, unless it stops ignoring it.
 */
type LeftOutRecord = {
  files: Map<string, string>
  ignored: Set<string>
  untold: Map<string, LeftOutReason>
  folders: Map<string, number>
}
type StoredRecord = {
  v: 1
  files: Record<string, string>
  untold: Record<string, LeftOutReason>
  folders?: Record<string, number>
  ignored?: string[]
}

const RECORD_FILE = /^untracked-.*\.pid$/
const RECORD_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000
/** Filesystems record times in steps, so a folder that changed this recently may change again unseen. */
const FOLDER_SETTLED_MS = 50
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
    return {
      files: new Map(Object.entries(stored.files)),
      untold: new Map(Object.entries(stored.untold)),
      folders: new Map(Object.entries(stored.folders ?? {})),
      ignored: new Set(stored.ignored),
    }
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
    folders: Object.fromEntries(record.folders),
    ignored: [...record.ignored],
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

const onDisk = (root: string, file: string): Buffer =>
  Buffer.concat([Buffer.from(`${root}/`), Buffer.from(file, 'latin1')])

/** Inode, birth time, last change, size. Empty when the file is gone. */
function identity(root: string, file: string): string {
  try {
    const s = lstatSync(onDisk(root, file))
    return `${s.ino}:${s.birthtimeMs}:${s.mtimeMs}:${s.size}`
  } catch {
    return ''
  }
}

/**
 * The same file under another name. The inode alone is not enough, because some
 * filesystems reuse one as soon as it is free. The birth time settles it. Where there
 * is none it reads as 0, and then a reused inode is taken for the private file: wrong
 * in the direction that publishes nothing.
 */
function sameFile(a: string, b: string): boolean {
  const [ino, birth, mtime, size] = a.split(':')
  const [ino2, birth2, mtime2, size2] = b.split(':')
  if (ino === '' || ino !== ino2) return false
  return birth === birth2 || (mtime === mtime2 && size === size2)
}

/**
 * An editor that saves by replacing the file gives it a new inode, which has to be
 * known before the file is renamed. Replacing a file changes its folder, so this asks
 * only for the files in folders that changed: one stat per folder, not per file.
 */
function refreshIdentities(root: string, record: LeftOutRecord): boolean {
  const changed = new Set<string>()
  const seen = new Set<string>()
  const folderOf = (file: string) => file.slice(0, Math.max(0, file.lastIndexOf('/', file.length - 2)))
  for (const file of record.files.keys()) {
    const folder = folderOf(file)
    if (seen.has(folder)) continue
    seen.add(folder)
    let mtime = -1
    try {
      mtime = statSync(onDisk(root, folder)).mtimeMs
    } catch {
      // Gone, and its files with it. The old identities still say where they went.
    }
    if (mtime === record.folders.get(folder)) continue
    changed.add(folder)
    record.folders.set(folder, Date.now() - mtime < FOLDER_SETTLED_MS ? 0 : mtime)
  }
  if (changed.size === 0) return false
  for (const file of record.files.keys()) {
    if (!changed.has(folderOf(file))) continue
    const id = identity(root, file)
    if (id !== '') record.files.set(file, id)
  }
  return true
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

/** The file itself or the folder above it that git ignored when the session started. */
function ignoredAtStart(record: LeftOutRecord, file: string): string | null {
  if (record.ignored.size === 0) return null
  if (record.ignored.has(file)) return file
  for (let i = file.indexOf('/'); i >= 0; i = file.indexOf('/', i + 1)) {
    const folder = file.slice(0, i + 1)
    if (record.ignored.has(folder)) return folder
  }
  return null
}

const wasHere = (record: LeftOutRecord | null, file: string): boolean =>
  record !== null && (record.files.has(file) || ignoredAtStart(record, file) !== null)

/** Null, and no record, when git cannot list the files. No record beats a wrong one. */
function snapshot(
  root: string,
  sessionId: string,
  reason: 'before' | 'unsure',
  except: Set<string> = new Set(),
): LeftOutRecord | null {
  const entries = readStatus(root, 'all', 'matching')
  if (entries === null) {
    rmSync(recordPath(root, sessionId), { force: true })
    loaded = null
    return null
  }
  const known = load(root, sessionId)
  const record: LeftOutRecord = {
    files: new Map(known?.files),
    untold: new Map(known?.untold),
    folders: new Map(),
    ignored: new Set(known?.ignored),
  }
  const moved = movedBefore(root, entries)
  for (const { file, isNew, renamed, ignored } of entries) {
    if (ignored && !isOwnState(file)) record.ignored.add(file)
    const secret = looksSecret(file)
    if (!(isNew || (renamed && secret)) || isOwnState(file) || except.has(file) || moved.has(file)) continue
    if (!record.files.has(file)) record.untold.set(file, secret ? 'secret' : reason)
    record.files.set(file, '')
  }
  refreshIdentities(root, record)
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
  restoreIndex(root)
  if (source === 'compact' && load(root, sessionId) !== null) return
  forgetLeftOut(root, RECORD_MAX_AGE_MS)
  snapshot(root, sessionId, 'before')
}

/**
 * The message that names what has been left out and not yet reported, or null. Asking
 * marks it as told. It normally looks only at what this process has read, because a
 * record that was not needed holds nothing new. `fromEarlier` reads it anyway, for a
 * harness where the hook that leaves a file out has no way to say so.
 */
export function takeNotice(root: string, sessionId: string, fromEarlier = false): string | null {
  return [takeLeftOut(root, sessionId, fromEarlier), takeNotes(root, sessionId)].filter(Boolean).join('\n') || null
}

function takeLeftOut(root: string, sessionId: string, fromEarlier: boolean): string | null {
  const file = recordPath(root, sessionId)
  const record = fromEarlier ? load(root, sessionId) : loaded?.file === file ? loaded.record : null
  if (record === null || record.untold.size === 0) return null
  const text = leftOutOfCommits([...record.untold].map(([file, reason]) => ({ file: decode(file), reason })))
  record.untold.clear()
  save(root, sessionId, record)
  return text
}

/* ---------------------------- what did not happen --------------------------- */

/**
 * A commit or a pull that did not happen, one of each kind. A text is told once and
 * told again only if it changes; success clears it. The file sits next to the record
 * and is cleaned up with it.
 */
type Notes = Partial<Record<'stage' | 'commit' | 'pull', { text: string; told: boolean }>>

function notesPath(root: string, sessionId: string): string {
  return recordPath(root, sessionId).replace(/\.pid$/, '.notes.pid')
}

function readNotes(file: string): Notes {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Notes
  } catch {
    return {}
  }
}

function writeNotes(file: string, notes: Notes): void {
  try {
    writePrivate(file, JSON.stringify(notes))
  } catch {
    // Unwritable .switchboard: the note is lost, and nothing else is.
  }
}

export function setNote(root: string, sessionId: string, kind: keyof Notes, text: string | null): void {
  const file = notesPath(root, sessionId)
  if (text === null && !existsSync(file)) return
  const notes = readNotes(file)
  if (notes[kind]?.text === (text ?? undefined)) return
  if (text === null) delete notes[kind]
  else notes[kind] = { text, told: false }
  writeNotes(file, notes)
}

/** The notes nobody has heard yet, or null. Asking marks them as told. */
function takeNotes(root: string, sessionId: string): string | null {
  const file = notesPath(root, sessionId)
  if (!existsSync(file)) return null
  const notes = readNotes(file)
  const fresh = Object.values(notes).filter((n) => !n.told)
  if (fresh.length === 0) return null
  for (const note of fresh) note.told = true
  writeNotes(file, notes)
  return fresh.map((n) => n.text).join('\n')
}

/* -------------------------------- committing ------------------------------- */

/** Another git process has the index. The next hook finds the same changes. */
const isLocked = (out: string): boolean => /\.lock\b/.test(out)

/** At most this many tries to find the paths that cannot be staged. */
const STAGE_TRIES = 64

/**
 * Stages these paths. `git update-index` stops at the first one it cannot take and
 * stages nothing, so a failing list is split until the bad ones stand alone. Returns
 * those, or null when the index is locked.
 */
function stage(root: string, files: string[]): string[] | null {
  const failed: string[] = []
  const queue = [files]
  for (let tries = 0; queue.length > 0; tries += 1) {
    const part = queue.shift() as string[]
    if (part.length === 0) continue
    if (tries >= STAGE_TRIES) {
      failed.push(...part)
      continue
    }
    // A repository inside this one is listed with a slash that update-index refuses.
    const input = part.map((f) => `${f.replace(/\/$/, '')}\0`).join('')
    const r = gitRaw(root, ['update-index', '--add', '--remove', '--replace', '-z', '--stdin'], { input })
    if (r.ok) continue
    if (isLocked(r.out)) return null
    if (part.length === 1) failed.push(...part)
    else queue.push(part.slice(0, part.length >> 1), part.slice(part.length >> 1))
  }
  return failed
}

/** Commits the markers in a file with conflicts if it is staged, so nothing is until there are none. */
function blockedByConflicts(root: string, sessionId: string, entries: Entry[]): boolean {
  const files = entries.filter((e) => e.unmerged).map((e) => decode(e.file))
  if (files.length > 0) setNote(root, sessionId, 'commit', commitBlockedByConflicts(files))
  return files.length > 0
}

/** Which of these changes stay out. Adds new ones to the record. */
function findLeftOut(root: string, sessionId: string, entries: Entry[]): Set<string> | null {
  const record = load(root, sessionId) ?? snapshot(root, sessionId, 'unsure')
  if (record === null) return null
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
    const ignored = ignoredAtStart(record, file)
    if (isOwnState(file) || record.files.has(file)) out.add(file)
    else if (looksSecret(file)) add(file, 'secret', identity(root, file))
    else if (ignored === file && !file.endsWith('/')) add(file, 'ignored', identity(root, file))
    else if (ignored !== null) {
      // The folder is named and not its files, which can be all of node_modules.
      out.add(file)
      if (!record.files.has(ignored)) add(ignored, 'ignored', '')
    } else strangers.push(file)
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
  if (refreshIdentities(root, record) || changed) save(root, sessionId, record)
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
  restoreIndex(root)
  const entries = readStatus(root)
  if (entries === null) return null
  if (entries.length === 0) {
    // Nothing was here, so the next command's files are its own.
    if (!existsSync(recordPath(root, sessionId))) snapshot(root, sessionId, 'unsure')
    setNote(root, sessionId, 'stage', null)
    setNote(root, sessionId, 'commit', null)
    return null
  }
  const out = findLeftOut(root, sessionId, entries)
  if (out === null) return null
  if (blockedByConflicts(root, sessionId, entries)) return null
  const rest = entries.filter((e) => !out.has(e.file))
  const files = rest.filter((e) => e.unstaged).map((e) => e.file)
  const failed = files.length === 0 ? [] : stage(root, files)
  if (failed === null) return null
  setNote(root, sessionId, 'stage', failed.length === 0 ? null : notStaged(failed.map(decode)))
  if (rest.length === failed.length) {
    if (rest.length === 0) setNote(root, sessionId, 'commit', null)
    return null
  }
  const isTheirs = otherSide(root)
  return (file) => out.has(file) || ((looksSecret(file) || isOwnState(file)) && !isTheirs(file))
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
  restoreIndex(root)
  const named = new Set(relPaths.map(encode))
  const isTheirs = otherSide(root)
  const added: string[] = []
  const leaveOut: LeaveOut = (file) =>
    !named.has(file) &&
    (looksSecret(file) || isOwnState(file) || wasHere(load(root, sessionId), file)) &&
    !isTheirs(file)
  const noRecord = !existsSync(recordPath(root, sessionId))
  // `git add` marks a file with conflicts as resolved, markers or not. A stash that was
  // applied leaves no other trace than the markers.
  const mayConflict = isMidway(root) || relPaths.some((p) => hasMarkers(path.join(root, p)))
  if (noRecord || mayConflict) {
    if (noRecord) snapshot(root, sessionId, 'unsure', named)
    const entries = mayConflict ? readStatus(root) : null
    if (entries !== null && blockedByConflicts(root, sessionId, entries)) return { added, leaveOut }
  }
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
  // The commit takes the whole index, and the agent may have staged something else.
  return { added, leaveOut }
}

function hasMarkers(file: string): boolean {
  try {
    return /^<{7} /m.test(readFileSync(file, 'utf8'))
  } catch {
    return false
  }
}

/**
 * Commits the index except `held`, which stays staged exactly as it was: the index
 * belongs to the person or agent who staged it. The commit is made from a copy.
 */
export function commitIndex(root: string, sessionId: string, message: string, held: string[]): boolean {
  const r = commitWithout(root, message, held)
  if (r.ok) setNote(root, sessionId, 'commit', null)
  else if (!isLocked(r.out)) setNote(root, sessionId, 'commit', commitRefused(r.out))
  return r.ok
}

function commitWithout(root: string, message: string, held: string[]): GitResult {
  const commit = ['commit', '--no-verify', '-m', message]
  if (held.length === 0) return git(root, ...commit)
  const index = path.join(gitDir(root), 'index')
  const copy = `${index}.switchboard-${process.pid}`
  const env = { GIT_INDEX_FILE: copy }
  try {
    copyFileSync(index, copy)
    const input = held.map((f) => `${f}\0`).join('')
    const removed = gitRaw(root, ['update-index', '--force-remove', '-z', '--stdin'], { input, env })
    return removed.ok ? gitRaw(root, commit, { env }) : removed
  } catch (err) {
    return { ok: false, out: String(err) }
  } finally {
    rmSync(copy, { force: true })
  }
}

/* ---------------------------------- pulling -------------------------------- */

export type PullStart = {
  /** Nothing uncommitted that git would lose, once the left-out files are out of the way. */
  treeClean: boolean
  /** Why the pull cannot go ahead at all, already noted for the agent. */
  blocked: boolean
  /** Puts the index back. `failure` is git's output when the pull did not work. */
  finish(failure: string | null): void
}

/**
 * Prepares this clone for a rebase or reset onto `upstream`. Left-out files that are
 * staged would make git refuse, so they leave the index until `finish`. While they
 * are out of it git would overwrite one that is also ignored without asking, so a
 * file of the same name in the commits ahead stops the pull first.
 */
export function startPull(root: string, sessionId: string, upstream: string): PullStart {
  abortOwnRebase(root)
  restoreIndex(root)
  const live = upstream.replace(/^origin\//, '')
  const skip = (text: string | null) => setNote(root, sessionId, 'pull', text)
  // Somebody is in the middle of something, and git would refuse anyway.
  if (isMidway(root)) {
    skip(pullSkipped(live, 'midway'))
    return { treeClean: false, blocked: true, finish: () => undefined }
  }
  const entries = readStatus(root, 'no')
  const record = load(root, sessionId)
  const isHeld = (e: Entry) =>
    (e.isNew || e.renamed) && (wasHere(record, e.file) || looksSecret(e.file) || isOwnState(e.file))
  const held = entries?.filter(isHeld) ?? []
  const dirty = entries?.filter((e) => !isHeld(e)).map((e) => decode(e.file)) ?? []
  const treeClean = entries !== null && dirty.length === 0
  let setAsideNow = false
  if (held.length > 0 && treeClean) {
    const clash = clashes(
      root,
      upstream,
      held.map((e) => e.file),
    )
    setAsideNow = clash.length === 0 && setAside(root, held)
    if (!setAsideNow) {
      skip(pullSkipped(live, clash.length > 0 ? { clash } : { git: 'the index could not be changed' }))
      return { treeClean, blocked: true, finish: () => undefined }
    }
  }
  return {
    treeClean,
    blocked: false,
    finish(failure) {
      if (setAsideNow) restoreIndex(root)
      if (failure === null) return skip(null)
      if (dirty.length > 0) return skip(pullSkipped(live, { dirty }))
      const fresh = (readStatus(root) ?? []).filter((e) => e.isNew).map((e) => e.file)
      const clash = clashes(root, upstream, fresh)
      skip(pullSkipped(live, clash.length > 0 ? { clash } : /^CONFLICT/m.test(failure) ? 'conflict' : { git: failure }))
    },
  }
}

/** Macs and Windows open the same file whatever its case, and Macs whatever way its accents are written. */
function samePathKey(file: string): string {
  if (process.platform !== 'darwin' && process.platform !== 'win32') return file
  return decode(file).toUpperCase().toLowerCase().normalize('NFC')
}

/** Which of these files a pull would write to: a commit on either side has the same path, or a folder there. */
function clashes(root: string, upstream: string, files: string[]): string[] {
  if (files.length === 0) return []
  const taken = new Set([...filesIn(root, upstream)].map(samePathKey))
  // The commits that a rebase replays can hold a file that neither end has.
  const ours = gitRaw(root, ['log', '--name-only', '--pretty=format:', '-z', `${upstream}..HEAD`])
  for (const name of ours.ok ? ours.out.split(/[\0\n]/) : []) taken.add(samePathKey(name))
  const folders = new Set<string>()
  for (const name of taken) {
    for (let i = name.indexOf('/'); i > 0; i = name.indexOf('/', i + 1)) folders.add(name.slice(0, i))
  }
  const above = (file: string) => file.split('/').map((_, i, parts) => parts.slice(0, i + 1).join('/'))
  const isTaken = (key: string) => folders.has(key) || above(key).some((p) => taken.has(p))
  return files.filter((f) => isTaken(samePathKey(f))).map(decode)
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

/** Whether any session in this clone leaves this untracked or newly staged file out. */
export function leftOutBySomeSession(root: string): (relPath: string) => boolean {
  const dir = switchboardDir(root)
  const names = existsSync(dir) ? readdirSync(dir).filter((n) => RECORD_FILE.test(n)) : []
  const records = names.map((n) => parseRecord(path.join(dir, n)))
  const isTheirs = otherSide(root)
  return (relPath) => {
    const file = encode(relPath)
    return (looksSecret(file) || records.some((r) => wasHere(r, file))) && !isTheirs(file)
  }
}
