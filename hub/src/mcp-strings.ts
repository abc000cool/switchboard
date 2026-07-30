// Agent-facing strings for the MCP surface — factual statements of state (spec §16),
// same discipline as src/messages.ts. The tone-lint test scans this module too.

import type { Contract, Task } from './types.ts'

function plural(n: number): string {
  return n === 1 ? '' : 's'
}

export function noTokenPresented(): string {
  return 'No machine token is present in the t query parameter. A registered machine token identifies the calling clone and its active session.'
}

export function unknownMachineToken(): string {
  return 'The presented machine token is not registered with this hub.'
}

export function noLiveSessionForToken(machine: string): string {
  return `No live session exists for the clone bound to this token (machine ${machine}). A session registers with the hub at SessionStart.`
}

export function sessionNotRegistered(sessionId: string): string {
  return `No session ${sessionId.slice(0, 8)} is registered with this hub.`
}

export function noUndeliveredNotices(): string {
  return 'No undelivered notices exist for this session.'
}

export function contractNotFound(name: string): string {
  return `No contract named ${name} is registered.`
}

export function contractFacts(contract: Contract, definer: string | null): string {
  const parts = [`Contract ${contract.name} v${contract.version} (${contract.kind}) is ${contract.lifecycle}.`]
  if (contract.proposedShape) parts.push(`Shape: ${contract.proposedShape}.`)
  if (contract.definedIn) parts.push(`Defined in ${contract.definedIn}.`)
  if (definer) parts.push(`Last changed by ${definer}.`)
  parts.push(
    contract.consumedBy.length > 0
      ? `Consumers: ${contract.consumedBy.join(', ')}.`
      : 'No consumers are registered.',
  )
  return parts.join(' ')
}

export function taskClaimedLine(task: Task, preLeasedPaths: string[]): string {
  const parts = [`${task.id} (${task.title}) is claimed by this session.`]
  if (preLeasedPaths.length > 0) parts.push(`Pre-leased paths: ${preLeasedPaths.join(', ')}.`)
  return parts.join(' ')
}

export function noHeldLease(): string {
  return 'No held lease exists under this session.'
}

export function leaseReleased(paths: string[], humanName: string): string {
  return `The lease on ${paths.join(', ')} held by ${humanName}'s session is released.`
}

export function syncGreenLine(liveBranch: string, sha?: string): string {
  return `The task-boundary sync completed green; the squashed work is on ${liveBranch}${sha ? ` at ${sha.slice(0, 8)}` : ''}.`
}

export function syncRedLine(): string {
  return `The task-boundary sync was held by the build gate; the failure output was delivered as a notice.`
}

export function syncNoopLine(): string {
  return `The task-boundary sync found no new commits to merge.`
}

export function syncErrorLine(reason: string): string {
  return `The task-boundary sync did not complete: ${reason}.`
}

/** Claim-next boundary sync (§5 step 1) came back red/error: the claim does not proceed. */
export function claimRefusedBySync(newTaskId: string, prevTaskId: string, syncLine: string): string {
  return `${newTaskId} was not claimed: claiming a task is a task boundary, so a sync for ${prevTaskId} ran first. ${syncLine} ${prevTaskId} remains in progress and its lease remains held.`
}

/** hub_resync's pull is delivered as an advisory the clone consumes at its next safe point. */
export function resyncPullQueued(liveBranch: string): string {
  return `A pull of ${liveBranch} is advised for this session; the clone performs it at its next safe point (the Stop hook).`
}

export function leaseRetained(paths: string[]): string {
  return paths.length > 0
    ? `The lease on ${paths.join(', ')} remains held and the task remains in progress (spec §6: red work stays with its author).`
    : `The task remains in progress.`
}

export function sequencingQueuedLine(count: number): string {
  return `${count} sequencing notice${plural(count)} ${count === 1 ? 'is' : 'are'} queued for edits deferred behind the released lease.`
}

export function releasedActivity(humanName: string, paths: string[]): string {
  return `${humanName}'s session released its lease on ${paths.join(', ')}.`
}

export function noteQueuedLine(recipients: number, room: boolean): string {
  return room
    ? `The note is queued for ${recipients} live session${plural(recipients)} and the dashboard.`
    : `The note is queued for ${recipients} session${plural(recipients)} and the dashboard.`
}

export function findingQueuedLine(recipients: number, room: boolean): string {
  return room
    ? `The finding is queued for ${recipients} live session${plural(recipients)} and the dashboard.`
    : `The finding is queued for ${recipients} session${plural(recipients)} and the dashboard.`
}

export function helpRoutedToSession(humanName: string): string {
  return `The help request is queued for ${humanName}'s session and the dashboard.`
}

export function helpRoutedToRoom(recipients: number): string {
  return `The help request is queued for ${recipients} live session${plural(recipients)} and the dashboard.`
}
