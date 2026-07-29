// Sync-engine agent-facing strings, same contract as hub/src/messages.ts (spec §16):
// factual statements of state — no commands, no policy language, no second person.
// The tone-lint unit test scans this module too.

export function revertHeldRed(args: { taskId: string; liveBranch: string; output: string }): string {
  return `The revert of ${args.taskId} failed the build gate: ${args.output} The revert is held; ${args.liveBranch} is unchanged.`
}

export function revertHeldTimeout(args: { taskId: string; liveBranch: string }): string {
  return `The revert build for ${args.taskId} timed out once and again on retry. The revert is held; ${args.liveBranch} is unchanged.`
}

export function mergedSummary(args: { fileCount: number; liveBranch: string; sha: string }): string {
  return `${args.fileCount} file${args.fileCount === 1 ? '' : 's'} merged to ${args.liveBranch} at ${args.sha.slice(0, 8)}.`
}
