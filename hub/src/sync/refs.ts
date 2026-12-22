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
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 200 &&
    value !== '@' &&
    !BRANCH_REFUSED.test(value)
  )
}
