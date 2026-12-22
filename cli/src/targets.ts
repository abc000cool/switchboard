// Where an edit lands: the checkout a file belongs to, and its name there.
//
// A lease is a string, so the same file has to be spelled the same way by every
// clone that asks. The path an agent types is not that spelling: it can go through
// a symbolic link, use another case on a disk that ignores case, or be measured
// from a directory that is not the repo root. What git calls the file is, so each
// target is resolved on disk first and then named as this repo names it. The gate
// and the commit after the edit both come through here.
//
// This runs before every edit. The usual one, a tracked file named plainly, costs a
// few stats and one read of the index; git itself is only started when the index
// holds the name in another case, or cannot be searched here.

import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs'
import path from 'node:path'

import { configPath, readLocal } from './files.ts'
import { git } from './git.ts'

export type Target = {
  /** The checkout the file is in. */
  root: string
  /** Its name there: relative, with forward slashes, as git spells it. */
  relPath: string
}

/** Linux gives up on a chain of links at the same depth. */
const MAX_LINKS = 40

/**
 * The real path of a file that may not exist yet: links followed, and on a disk that
 * ignores case, every part that exists as the disk has it. The rest is kept as typed.
 */
export function realTarget(file: string, links = 0): string {
  try {
    return realpathSync.native(file)
  } catch {
    // Not there, or not readable. A link to a missing file still says where a write goes.
  }
  const parent = path.dirname(file)
  if (parent === file) return file
  try {
    if (links < MAX_LINKS && lstatSync(file).isSymbolicLink()) {
      return realTarget(path.resolve(parent, readlinkSync(file)), links + 1)
    }
  } catch {
    // No such file: its parent is as far as the disk can say.
  }
  return path.join(realTarget(parent, links), path.basename(file))
}

/**
 * The nearest directory at or above `dir` with an install, never looking past the
 * enclosing git repo.
 */
export function findInstallRoot(dir: string): string | null {
  for (let at = path.resolve(dir); ; at = path.dirname(at)) {
    if (existsSync(configPath(at))) return at
    if (existsSync(path.join(at, '.git')) || path.dirname(at) === at) return null
  }
}

/**
 * What a write to `file` touches. More than one only for a link: writing goes to the
 * file behind it, deleting or moving takes the link itself, and a call does not always
 * say which, so both are asked about.
 *
 * `root` is the session's own checkout. A file in another one belongs there, and is
 * nobody's to ask about unless that checkout is enrolled. `leased` lists the names the
 * hub last reported as held in a checkout, for files this disk and index do not have.
 */
export function targetsOf(root: string, file: string, leased: (root: string) => string[] = () => []): Target[] {
  const real = realTarget(file)
  const itself = path.join(realTarget(path.dirname(file)), path.basename(file))
  let isLink = false
  try {
    isLink = lstatSync(itself).isSymbolicLink()
  } catch {
    // Not there, so not a link.
  }
  return (isLink ? [real, itself] : [real]).flatMap((at) => {
    const target = locate(root, at, leased)
    return target === null ? [] : [target]
  })
}

function locate(root: string, real: string, leased: (root: string) => string[]): Target | null {
  const realRoot = realTarget(path.resolve(root))
  const install = findInstallRoot(path.dirname(real))
  if (install !== null && install !== realRoot) {
    if (!readLocal(install)?.cloneToken) return null
    return named(install, install, real, leased)
  }
  return named(root, realRoot, real, leased)
}

function named(root: string, realRoot: string, real: string, leased: (root: string) => string[]): Target | null {
  const rel = path.relative(realRoot, real)
  if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null
  const relPath = rel.split(path.sep).join('/')
  // A disk that tells case apart has already settled the name.
  if (!existsSync(path.join(realRoot, '.git')) || !existsSync(path.join(realRoot, '.GIT'))) return { root, relPath }
  const tracked = trackedName(realRoot, relPath)
  if (tracked !== null) return { root, relPath: tracked }
  const held = leased(root).find((p) => fold(p) === fold(relPath))
  // Git records composed characters whichever form the disk has (core.precomposeUnicode).
  return { root, relPath: held ?? relPath.normalize('NFC') }
}

const fold = (p: string) => p.normalize('NFC').toLowerCase()

/** The index's own spelling of a file, or null when it is not tracked under any. */
function trackedName(root: string, relPath: string): string | null {
  const index = readIndex(root)
  if (index !== null) {
    if (indexNames(index, relPath)) return relPath
    // Version 4 shortens names, a split index ("link") keeps them in another file, and
    // case outside ASCII is git's business. Otherwise a name missing here is a new file.
    const searchable = index.length > 8 && index.readUInt32BE(4) < 4 && !index.includes('link')
    // biome-ignore lint/suspicious/noControlCharactersInRegex: ASCII is the point
    if (searchable && /^[\x00-\x7f]*$/.test(relPath)) {
      if (!foldedIndex(root, index).includes(`${relPath.toLowerCase()}\0`)) return null
    }
  }
  const r = git(root, 'ls-files', '-z', '--', `:(icase,literal)${relPath}`)
  if (!r.ok) return null
  const names = r.out.split('\0').filter((p) => fold(p) === fold(relPath))
  return names.includes(relPath) ? relPath : (names[0] ?? null)
}

// Read once: a hook is one process per call, and a patch can name hundreds of files.
const indexes = new Map<string, Buffer | null>()
const foldedIndexes = new Map<string, string>()

function foldedIndex(root: string, index: Buffer): string {
  const folded = foldedIndexes.get(root) ?? index.toString('latin1').toLowerCase()
  foldedIndexes.set(root, folded)
  return folded
}

function readIndex(root: string): Buffer | null {
  const known = indexes.get(root)
  if (known !== undefined) return known
  const index = loadIndex(root)
  indexes.set(root, index)
  return index
}

function loadIndex(root: string): Buffer | null {
  try {
    let gitDir = path.join(root, '.git')
    if (lstatSync(gitDir).isFile()) {
      // A linked worktree: `.git` is a file that says where its git directory is.
      gitDir = path.resolve(
        root,
        readFileSync(gitDir, 'utf8')
          .replace(/^gitdir: /, '')
          .trim(),
      )
    }
    return readFileSync(path.join(gitDir, 'index'))
  } catch {
    return null
  }
}

/** Whether the index lists exactly this name: it follows two bytes that hold its length (gitformat-index). */
function indexNames(index: Buffer, relPath: string): boolean {
  const name = Buffer.from(`${relPath}\0`)
  for (let at = index.indexOf(name); at >= 2; at = index.indexOf(name, at + 1)) {
    if ((index.readUInt16BE(at - 2) & 0xfff) === name.length - 1) return true
  }
  return false
}
