// What a sha or a branch name has to look like before it may reach git. Both arrive in
// hook bodies and both end up in an argument list, where `--output=<file>` is an option
// that truncates a file and a NUL byte is an exception out of child_process. Checked
// where a value enters state (sessions.ts, http/hooks.ts) and again where it becomes an
// argument (git.ts), because a hub.db written before the first check still holds
// whatever it was given.

const SHA = /^[0-9a-f]{7,64}$/i

/** A commit id, abbreviated or whole, SHA-1 or SHA-256. Never `HEAD`, never `a..b`. */
export function isSha(value: unknown): value is string {
  return typeof value === 'string' && SHA.test(value)
}

/**
 * The refusals of git-check-ref-format(1) for a branch, plus its rule that a branch
 * cannot open with a dash. The class is written out because it is the safety property: no
 * control character or space, none of `~ ^ : ? * [ \`.
 */
const BRANCH_REFUSED = /[\u0000-\u0020\u007f~^:?*[\\]|\.\.|@\{|\/\/|^[-/.]|\/\.|[/.]$|\.lock(\/|$)/

export function isBranchName(value: unknown): value is string {
  return (
    typeof value === 'string' && value.length > 0 && value.length <= 200 && value !== '@' && !BRANCH_REFUSED.test(value)
  )
}

/**
 * A branch name for comparing. The hub's own clone may sit on a file system that takes two
 * spellings for one name, and then both reach the same ref: letter case, composed and
 * decomposed accents, and characters that are ignored. Upper case first, because that is
 * what folds a long s to an s.
 */
export function foldBranch(branch: string): string {
  return branch
    .replace(/\p{Default_Ignorable_Code_Point}/gu, '')
    .normalize('NFC')
    .toUpperCase()
    .toLowerCase()
}

/** The CLI makes one of these per session; any other branch is shared, as it is in git. */
export function isPrivateBranch(branch: string): boolean {
  return foldBranch(branch).startsWith('switchboard/')
}
