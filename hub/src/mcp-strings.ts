// Agent-facing strings for the MCP surface — factual statements of state (spec §16),
// same discipline as src/messages.ts. The tone-lint test scans this module too.

import type { Contract, Task } from './types.ts'

function plural(n: number): string {
  return n === 1 ? '' : 's'
}

export function noTokenPresented(): string {
  return 'No clone token is present in the Authorization header or the t query parameter. An enrolled clone token identifies the calling checkout and its active session.'
}

export function unknownMachineToken(): string {
  return 'The presented clone token matches no enrolment on this hub.'
}

export function noLiveSessionForToken(machine: string): string {
  return `No live session exists for the clone bound to this token (machine ${machine}). A session registers with the hub at SessionStart.`
}

/**
 * The token is enrolled, and a session belongs to its clone, but that session is bound
 * to a different token (identity.ts) — a checkout that re-enrolled, or a legacy record
 * whose clone id was self-declared. The binding is what decides, not the clone id.
 */
export function tokenNotBoundToSession(machine: string): string {
  return `The session registered for the clone bound to this token (machine ${machine}) was registered with a different clone token. A session resolves for the token its own clone authenticated with at SessionStart.`
}

export function sessionNotRegistered(sessionId: string): string {
  return `No session ${sessionId.slice(0, 8)} is registered with this hub.`
}

/**
 * The `sessionId` argument every hub_* tool accepts. It is the identity path for a
 * connection opened from the committed project-scope .mcp.json, which carries no
 * per-clone machine token (see the header of mcp.ts for the trust posture).
 */
export const SESSION_ID_ARGUMENT =
  "The calling session's id, as stated in the SessionStart context. It identifies the caller on a connection that carries no machine token, paired with sessionKey."

/**
 * The `sessionKey` argument that accompanies `sessionId`. A session id is readable —
 * the SessionStart seed hands each agent its own and hub_get_board reports peers' —
 * so the key is the half of the pair a caller has to possess rather than read.
 */
export const SESSION_KEY_ARGUMENT =
  "The calling session's key, as stated alongside its id in the SessionStart context. It is the half of the token-less identity that is not readable from the board."

/** Token-less connection with no sessionId argument: state both halves of the fact. */
export function sessionArgumentMissing(tokenReason: string): string {
  return `${tokenReason} No sessionId argument was presented either. Every hub_* tool accepts the calling session's id and key as optional sessionId and sessionKey arguments, and the SessionStart context of each session states both.`
}

/**
 * A named session whose key was absent or did not match. The same line covers both,
 * deliberately: a message that distinguishes "no key" from "wrong key" is an oracle,
 * and neither case tells the caller anything about the named session's state.
 */
export function sessionKeyUnmatched(sessionId: string): string {
  return `The sessionKey argument presented for session ${sessionId.slice(0, 8)} does not match the key that session holds. Each session's own key is stated in its SessionStart context, and a machine token in the t query parameter is the other identity path.`
}

/** A gone session holds no leases and drains no notices — it identifies nothing (§22). */
export function sessionIsGone(humanName: string): string {
  return `${humanName}'s session is recorded as gone. The hub_* tools act for sessions that are still live.`
}

export function noUndeliveredNotices(): string {
  return 'No undelivered notices exist for this session.'
}

export function contractNotFound(name: string): string {
  return `No contract named ${name} is registered.`
}

/** Contracts are keyed kind:name, so one name can be legitimately shared across kinds. */
export function contractNameShared(name: string, kinds: string[]): string {
  return `${kinds.length} contracts share the name ${name}: ${kinds.join(', ')}. The facts for each follow.`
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

/**
 * A conflict is a fact about the work, stated as one: which files, that nothing landed,
 * and that the branch still holds everything. The remedy (resync, then release again) is
 * in CLAUDE.md's standing guidance — this line's job is only to make the situation
 * unmistakable, where the raw git text it replaced read as a hub failure.
 */
export function syncConflictLine(liveBranch: string, files: string[]): string {
  return `The task-boundary sync did not merge: the session branch and ${liveBranch} hold different changes to ${files.join(', ')}. ${liveBranch} is unchanged; every commit remains on the session branch.`
}

export function syncErrorLine(reason: string): string {
  return `The task-boundary sync did not complete: ${reason}.`
}

/** Claim-next boundary sync (§5 step 1) came back red/error: the claim does not proceed. */
export function claimRefusedBySync(newTaskId: string, prevTaskId: string, syncLine: string): string {
  return `${newTaskId} was not claimed: claiming a task is a task boundary, so a sync for ${prevTaskId} ran first. ${syncLine} ${prevTaskId} remains in progress and its lease remains held.`
}

/** hub_revert_session_task error outcome: the engine's runtime reason as a factual line (§16). */
export function revertErrorLine(reason: string): string {
  return `The revert did not complete: ${reason}.`
}

/** hub_revert_session_task red outcome: the gate held the revert; the failure output ships as a notice. */
export function revertHeldLine(): string {
  return `The revert failed the build gate and is held; the live branch is unchanged and the failure output was delivered as a notice.`
}

/**
 * hub_revert_session_task on a task another session completed. The revert rewrites the
 * live branch and returns the task to the pool, which is more authority over a peer
 * than force-release or cancel-task — both of which live behind the board key and are
 * absent from the agent surface entirely (ops.ts). The line states whose task it is and
 * which control does run it.
 */
export function revertNotThisSessionsTask(taskId: string, claimantName: string | null): string {
  const owner = claimantName ? `${claimantName}'s session` : 'no session on this board'
  return `${taskId} is recorded as claimed by ${owner}, not by this session. hub_revert_session_task reverts a task this session itself completed; the revert of any other task runs from the board's revert control, which the capability key gates.`
}

/** Spec §7: the reason is a mandatory audit field — the room-wide finding reports what was reverted and why. */
export function revertReasonRequired(): string {
  return `The revert did not run: the reason given is empty. The room-wide revert finding reports what was reverted and why, so the revert proceeds only with a non-empty reason.`
}

/** A gone session drains no notices — no hook traffic, no MCP binding (§22). */
export function noteToGoneSession(humanName: string): string {
  return `${humanName}'s session is gone and no longer receives notices. The note is recorded on the dashboard only.`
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

/**
 * A released lease owes a sequencing notice to two populations: the sessions whose edits
 * it DEFERRED, and — since leases.ts releaseLease started answering them — the sessions
 * it DENIED on a path it has now freed. `count` names both, so it must be built from
 * both: leases.ts `sequencingRecipients` unions them, and callers that counted only the
 * deferred half said "0 sequencing notices are queued" with N sitting in N queues.
 */
export function sequencingQueuedLine(count: number): string {
  return `${count} sequencing notice${plural(count)} ${count === 1 ? 'is' : 'are'} queued for the sessions whose edits the released lease deferred or denied.`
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
