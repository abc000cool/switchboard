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

/** The fetched session-branch tip is missing the last hook-reported micro-commit (§5). */
export function behindOrigin(args: { branch: string; reportedSha: string }): string {
  return `origin/${args.branch} does not contain the last reported micro-commit ${args.reportedSha.slice(0, 8)}; the session-branch push has not reached origin. The lease and the task are unchanged; a later release retries the sync`
}
