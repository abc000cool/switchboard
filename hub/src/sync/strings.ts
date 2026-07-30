// Sync-engine agent-facing strings, same contract as hub/src/messages.ts (spec §16):
// factual statements of state — no commands, no policy language, no second person.
// The tone-lint unit test scans this module too.

export function revertHeldRed(args: { taskId: string; liveBranch: string; output: string }): string {
  return `The revert of ${args.taskId} failed the build gate: ${args.output} The revert is held; ${args.liveBranch} is unchanged.`
}

export function revertHeldTimeout(args: { taskId: string; liveBranch: string }): string {
  return `The revert build for ${args.taskId} timed out, with one automatic retry included. The revert is held; ${args.liveBranch} is unchanged.`
}

export function mergedSummary(args: { fileCount: number; liveBranch: string; sha: string }): string {
  return `${args.fileCount} file${args.fileCount === 1 ? '' : 's'} merged to ${args.liveBranch} at ${args.sha.slice(0, 8)}.`
}

/** The reported micro-commit is in the hub clone yet origin's ref no longer contains it (§5): rewritten history. */
export function branchHistoryRewritten(args: { branch: string; reportedSha: string; tipSha: string }): string {
  return `the history of origin/${args.branch} changed: the last reported micro-commit ${args.reportedSha.slice(0, 8)} is no longer contained in the fetched tip ${args.tipSha.slice(0, 8)}. The lease and the task are unchanged; the next release attempt syncs from the fetched tip`
}

/** The reported micro-commit is absent from origin after re-fetches (§5): a lagging push or a rewritten branch — indistinguishable from the hub side. */
export function reportedShaMissing(args: { branch: string; reportedSha: string; tipSha: string }): string {
  return `origin/${args.branch} does not contain the last reported micro-commit ${args.reportedSha.slice(0, 8)} after repeated fetches: the session-branch push has not reached origin, or the branch history changed. The lease and the task are unchanged; the next release attempt syncs from the fetched tip ${args.tipSha.slice(0, 8)}`
}

/**
 * Task summary after a landed revert (§7). The summary a green sync wrote ("1 file
 * merged to switchboard/live at badffa97.") is a statement about the branch, and the
 * revert made it false — the card, the seed and every handoff read it, so it is
 * replaced rather than left standing next to `status: open`.
 */
export function revertedSummary(args: { liveBranch: string; revertedSha: string; revertSha: string }): string {
  return `The squash ${args.revertedSha.slice(0, 8)} was reverted out of ${args.liveBranch} by ${args.revertSha.slice(0, 8)}; none of this task's work is on the branch.`
}

/** git revert came back empty (§7): the commit's changes are already absent from live. */
export function revertAlreadyUndone(args: { taskId: string; sha: string; liveBranch: string }): string {
  return `commit ${args.sha.slice(0, 8)} (the ${args.taskId} squash) was already reverted on ${args.liveBranch}, so a new revert produces no changes. ${args.liveBranch} is unchanged, and ${args.taskId} deliberately remains done — its sync landed and stays on the record`
}

/** git revert conflicted (§7): later commits on live build on the reverted work. */
export function revertConflictsWithLaterWork(args: { taskId: string; sha: string; liveBranch: string }): string {
  return `later commits on ${args.liveBranch} build on commit ${args.sha.slice(0, 8)} (the ${args.taskId} squash), and reverting it conflicts with them. The hub clone was reset clean; ${args.liveBranch} is unchanged, and ${args.taskId} deliberately remains done`
}
