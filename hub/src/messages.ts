// Every agent-facing string in the product is built here, and only here (spec §16):
// factual statements of state — no commands, no policy language, no second person.
// The tone-lint unit test scans this module; new agent-facing text belongs in it.

import type { Contract, HubState, ResumeOutcome, ScopeLease, Session, SyncEvent, Task } from './types.ts'

export function clock(at: number): string {
  const d = new Date(at)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

function list(items: string[]): string {
  return items.join(', ')
}

/**
 * `expiresAt` is when a lease LAPSES if nothing touches it — not when the holder's work
 * ends, and every edit under the lease pushes it later. A trial denial quoted it as
 * "until 19:27"; the reader armed a timer against 19:27 and the holder released at
 * 19:20. These two lines are the only sanctioned way to state a lease's clock to an
 * agent: the lapse named as a lapse, and the disclaimer that no end time is on offer.
 * The hub has no signal for when work finishes, so nothing here estimates one.
 *
 * No most-recent-edit time is stated, because no lease stores one. Callers derived it as
 * `expiresAt - LEASE_TTL_MS`, which names an edit only when an edit was the last thing to
 * set expiresAt — and two paths break that: tasks.ts pre-leases suggestedPaths at CLAIM
 * time with editCount 0 (the derivation then yields grantedAt, a moment at which nothing
 * was edited, and the denial read "0 gated edits are recorded under that lease, the most
 * recent at 20:32"), and a later claim refreshes the TTL without bumping editCount (the
 * derivation then yields the claim, not the edit). grantedAt and editCount are stored
 * fields; they are the whole of what this hub knows about a lease's history.
 */
function ttlFacts(lease: ScopeLease, path: string): string[] {
  const edits = `${lease.editCount} gated edit${lease.editCount === 1 ? ' is' : 's are'} recorded under it`
  return [
    `The lease was granted at ${clock(lease.grantedAt)} and ${edits}.`,
    `It states no end time for the work: it lapses at ${clock(lease.expiresAt)} if no further edit refreshes it, and a release can free ${path} before then.`,
  ]
}

export function denialReason(args: {
  path: string
  holder: Session
  lease: ScopeLease
  freeSiblings: string[]
  openTasks: Task[]
  /**
   * Accepted, never rendered. fastpath.ts derives this as `expiresAt - LEASE_TTL_MS`,
   * which is not an edit time for a claim-time lease (see ttlFacts). The field stays in
   * the signature only so this module could stop lying without a same-commit edit to a
   * file it does not own; it can be deleted here once fastpath.ts stops passing it.
   */
  lastEditAt?: number
}): string {
  const { path, holder, lease, freeSiblings, openTasks } = args
  const parts = [`${path} is leased by ${holder.humanName}'s session on ${holder.machine}.`]
  if (lease.intent) parts.push(`Recorded intent for that lease: ${lease.intent}.`)
  parts.push(...ttlFacts(lease, path))
  if (freeSiblings.length > 0) parts.push(`Currently unleased in the same directory: ${list(freeSiblings)}.`)
  if (openTasks.length > 0) {
    parts.push(`Open and unassigned: ${list(openTasks.map((t) => `${t.id} (${t.title})`))}.`)
  }
  return parts.join(' ')
}

/**
 * Advisory-mode escalated denial (the escalation ladder): the deny that needs evidence,
 * and cites it. 'verdict' means the adjudicator judged this exact pair of intents
 * incompatible; 'heat' means a merge onto the live branch conflicted on this path
 * recently (HubState.pathHeat). Either way the message states the observed fact, never
 * a policy — trials showed an evidence-free deny refused only work that merged cleanly.
 */
export function escalatedDenialReason(args: {
  path: string
  holder: Session
  lease: ScopeLease
  evidence: { kind: 'verdict' } | { kind: 'heat'; conflictAt: number; liveBranch: string }
}): string {
  const { path, holder, lease, evidence } = args
  const parts = [`${path} is held by ${holder.humanName}'s session on ${holder.machine}.`]
  parts.push(
    evidence.kind === 'verdict'
      ? `The recorded intents of the two sessions were adjudicated incompatible, so the path stays with the holder's session until that lease releases.`
      : `A merge onto ${evidence.liveBranch} conflicted on ${path} at ${clock(evidence.conflictAt)}, so the path stays with the holder's session while that conflict is recent.`,
  )
  if (lease.intent) parts.push(`Recorded intent for that lease: ${lease.intent}.`)
  parts.push(...ttlFacts(lease, path))
  return parts.join(' ')
}

/** The dashboard flash line for the same denial (§24): one sentence, evidence named. */
export function escalatedDenialLine(args: {
  denied: Session
  holder: Session
  path: string
  evidence: 'verdict' | 'heat'
}): string {
  const { denied, holder, path, evidence } = args
  const why =
    evidence === 'verdict'
      ? 'the recorded intents were adjudicated incompatible'
      : 'a recent merge conflict on the path is recorded'
  return `Denied: ${denied.humanName}'s edit to ${path}. The path is leased by ${holder.humanName}'s session; ${why}.`
}

/**
 * Advisory mode's first-overlap notice, queued once to each party. The overlap is a
 * fact, not a fault: separate clones are separate working trees, so nothing is being
 * overwritten — the lease protects the MERGE, and the merge is build-gated.
 */
export function overlapAllowed(args: { editor: Session; holder: Session; path: string }): string {
  const { editor, holder, path } = args
  // Only facts that hold on EVERY hub: an ungated hub merges unverified (its banner says
  // so), and provider 'none' never adjudicates — promising either here would state a
  // guarantee this hub may not be providing.
  return `${editor.humanName}'s and ${holder.humanName}'s sessions are both editing ${path}. Each session's work lands on its own branch; the merge is where the two meet.`
}

export function deferReason(args: {
  path: string
  holder: Session
  lease: ScopeLease
  holderTask: Task | null
  requesterTask: Task | null
  /** Accepted, never rendered — same derivation problem as denialReason's. */
  lastEditAt?: number
}): string {
  const { path, holder, lease, holderTask, requesterTask } = args
  const parts = [`${path} is leased by ${holder.humanName}'s session on ${holder.machine}.`]
  parts.push(...ttlFacts(lease, path))
  if (holderTask && requesterTask) {
    parts.push(`${requesterTask.id} depends on ${holderTask.id}, which is in progress.`)
  }
  parts.push(`This edit is queued behind that lease; a sequencing notice reports when the paths free.`)
  return parts.join(' ')
}

export function sequencingFreed(args: {
  path: string
  releasedBy: Session
  task: Task | null
  handoffPacket?: string
}): string {
  const { path, releasedBy, task, handoffPacket } = args
  const parts = [`The lease on ${path} held by ${releasedBy.humanName}'s session has been released.`]
  if (task) parts.push(`${task.id} (${task.title}) is ${task.status}.`)
  if (handoffPacket) parts.push(handoffPacket)
  return parts.join(' ')
}

/**
 * Sequencing notice for a deferred edit whose blocking lease EXPIRED (TTL lapse or
 * holder gone) rather than being released — "has been released" would be false here.
 * `paths` is the recipient's own deferred subset; `expiredAt` is the TTL expiry or
 * the sweep time that expired the lease.
 */
export function sequencingLeaseExpired(args: {
  paths: string[]
  holder: Session | null
  lease: ScopeLease
  task: Task | null
  expiredAt: number
}): string {
  const { paths, holder, lease, task, expiredAt } = args
  const who = holder ? `${holder.humanName}'s session` : `session ${lease.sessionId.slice(0, 8)}`
  const parts = [
    `The lease on ${list(paths)} held by ${who} expired at ${clock(expiredAt)} without a release; the deferred edit paths are unleased now.`,
  ]
  if (task) parts.push(`${task.id} (${task.title}) is ${task.status}.`)
  return parts.join(' ')
}

/**
 * The answer a denial owes: the path it refused is unleased again. A denial gives the
 * refused session no queue position — only defers are queued — so before this the
 * denied session heard the refusal in one synchronous hook response and nothing ever
 * after, while CLAUDE.md told agents a notice would arrive when the lease freed.
 * `paths` is this recipient's own denied subset of what the lease freed.
 */
export function deniedPathFreed(args: {
  paths: string[]
  holder: Session | null
  lease: ScopeLease
  task: Task | null
  ended: 'released' | 'expired'
  endedAt: number
}): string {
  const { paths, holder, lease, task, ended, endedAt } = args
  const who = holder ? `${holder.humanName}'s session` : `session ${lease.sessionId.slice(0, 8)}`
  const how =
    ended === 'released' ? `was released at ${clock(endedAt)}` : `lapsed at ${clock(endedAt)} without a release`
  const parts = [
    `An edit from this session to ${list(paths)} was denied while ${who} held the lease. That lease ${how}; ${list(paths)} ${paths.length === 1 ? 'is' : 'are'} unleased now.`,
  ]
  if (task) parts.push(`${task.id} (${task.title}) is ${task.status}.`)
  return parts.join(' ')
}

/**
 * A Bash micro-commit sweep changed files another session holds (§3: Bash is not
 * path-gated up front; the sweep attributes after the fact). The lease is not
 * stolen — the overlap is stated to both sides and the dashboard.
 */
export function bashOverlapFinding(args: {
  editor: Session
  holder: Session
  lease: ScopeLease
  paths: string[]
}): string {
  const { editor, holder, lease, paths } = args
  return `A Bash command in ${editor.humanName}'s session changed ${list(paths)}, leased by ${holder.humanName}'s session; that lease lapses at ${clock(lease.expiresAt)} if no further edit refreshes it. The lease is unchanged; the changes are micro-committed on ${editor.humanName}'s session branch.`
}

export function leaseExpired(args: { lease: ScopeLease; holder: Session | null; task: Task | null }): string {
  const { lease, holder, task } = args
  const who = holder ? `${holder.humanName}'s session` : `session ${lease.sessionId.slice(0, 8)}`
  const parts = [`The lease on ${list(lease.paths)} held by ${who} expired at ${clock(lease.expiresAt)}.`]
  if (task) parts.push(`${task.id} returned to the open pool.`)
  return parts.join(' ')
}

export function syncEventLine(args: { event: SyncEvent; bySession: Session | null; task: Task | null }): string {
  const { event, bySession, task } = args
  const who = bySession ? `${bySession.humanName}'s session` : `session ${event.sessionId.slice(0, 8)}`
  const what = event.kind === 'revert' ? 'reverted' : 'synced to switchboard/live'
  const parts = [
    `${task ? `${task.id} (${task.title})` : `Task ${event.taskId}`} from ${who} ${what}: ${event.files.length} file${event.files.length === 1 ? '' : 's'} (${list(event.files.slice(0, 6))}${event.files.length > 6 ? ', …' : ''}).`,
  ]
  if (event.contractsTouched.length > 0) parts.push(`Contracts touched: ${list(event.contractsTouched)}.`)
  return parts.join(' ')
}

export function buildGateRed(args: { taskId: string; output: string }): string {
  return `Build failed at sync point for ${args.taskId}: ${args.output} The task remains in progress and its lease is retained.`
}

export function buildGateTimeout(args: { taskId: string }): string {
  return `The build at sync point for ${args.taskId} timed out, with one automatic retry included. The merge is held; the task remains in progress and its lease is retained.`
}

export function contractProposed(args: { contract: Contract; proposer: Session; settleSeconds: number }): string {
  const { contract, proposer, settleSeconds } = args
  return `Contract ${contract.name} v${contract.version} proposed by ${proposer.humanName}'s session: ${contract.proposedShape ?? '(shape unspecified)'}. Settling window closes in ${settleSeconds} seconds.`
}

export function contractAgreed(args: { contract: Contract }): string {
  return `Contract ${args.contract.name} v${args.contract.version} is agreed: ${args.contract.proposedShape ?? '(shape as proposed)'}.`
}

export function contractImplemented(args: { contract: Contract }): string {
  return `Contract ${args.contract.name} v${args.contract.version} is implemented and pinned to the latest sync.`
}

export function contractDrift(args: {
  definerPath: string
  editor: Session
  contract: Contract
  consumerPath: string
  minutesAgo: number
}): string {
  const { definerPath, editor, contract, consumerPath, minutesAgo } = args
  const ago =
    minutesAgo < 1
      ? 'under a minute ago'
      : `${Math.round(minutesAgo)} minute${Math.round(minutesAgo) === 1 ? '' : 's'} ago`
  return `${definerPath} was modified by ${editor.humanName}'s session ${ago}. It defines ${contract.name}, which ${consumerPath} consumes.`
}

/**
 * One coalesced stale-context statement per (session, sync event): every invalidated
 * contract in a single message, one compact detail line each. The per-contract form
 * was the dominant notice category in trial 4 — a session with three hits read three
 * near-identical paragraphs about one merge.
 */
export function staleContext(args: {
  changedFiles: string[]
  contracts: Contract[]
  details: string[]
  secondsAgo: number
}): string {
  const { changedFiles, contracts, details, secondsAgo } = args
  const names = contracts.map((c) => c.name)
  const reference =
    names.length === 1
      ? `${names[0]}; its definition may have moved`
      : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}; their definitions may have moved`
  return `Files synced ${secondsAgo} seconds ago include ${list(changedFiles)}. This session's recorded intent references ${reference}. ${details.join(' ')}`
}

export function peerDisconnected(args: {
  peer: Session
  sinceSeconds: number
  task: Task | null
  leasePaths: string[]
  leaseFreesInSeconds: number | null
}): string {
  const { peer, sinceSeconds, task, leasePaths, leaseFreesInSeconds } = args
  const parts = [`${peer.humanName}'s session on ${peer.machine} went stale ${sinceSeconds}s ago.`]
  if (task) parts.push(`${task.id} is paused.`)
  if (leasePaths.length > 0 && leaseFreesInSeconds !== null) {
    // A stale session may yet come back and edit, which pushes the lapse out again —
    // so this is the TTL remaining, not a countdown to the paths being free.
    parts.push(`Its lease on ${list(leasePaths)} lapses in ${leaseFreesInSeconds}s if nothing refreshes it.`)
  }
  return parts.join(' ')
}

export function peerReconnected(args: { peer: Session }): string {
  return `${args.peer.humanName}'s session on ${args.peer.machine} is active again.`
}

/** Why a session is registered with no working branch: a release lands the whole branch. */
export function branchNotTaken(args: { branch: string; owner: Session | null }): string {
  const { branch, owner } = args
  const why = owner
    ? `${branch} belongs to ${owner.humanName}'s session on ${owner.machine}`
    : `${branch} is a branch the whole room starts from, not a session's working branch`
  return `${why}, so this session is registered without a working branch: its edits are leased as usual, and a release from it has no branch to land. The branch is looked at again when this session resumes.`
}

export function agentErrorLine(args: { session: Session; detail: string }): string {
  return `${args.session.humanName}'s session reported repeated tool failures: ${args.detail}.`
}

export function noteRelay(args: { from: Session; text: string }): string {
  return `Note from ${args.from.humanName}'s session: ${args.text}`
}

export function findingRelay(args: {
  from: Session
  text: string
  relatedPath?: string
  contractName?: string
}): string {
  const parts = [`Finding from ${args.from.humanName}'s session: ${args.text}`]
  if (args.relatedPath) parts.push(`Related path: ${args.relatedPath}.`)
  if (args.contractName) parts.push(`Related contract: ${args.contractName}.`)
  return parts.join(' ')
}

export function helpWanted(args: { from: Session; text: string }): string {
  return `${args.from.humanName}'s session reports itself blocked: ${args.text}`
}

export function overflowPointer(count: number): string {
  return `${count} additional notice${count === 1 ? '' : 's'} pending. hub_get_notices returns full detail.`
}

/** Overflow tail for the capped SessionStart seed lists (§11): the full board stays one tool call away. */
export function moreOnBoard(count: number, noun: string): string {
  return `+${count} more ${noun}${count === 1 ? '' : 's'} on the board (hub_get_board).`
}

/** A note typed on the board. It reaches agents, so it says who typed it. */
export function noteFromBoard(args: { text: string; operator: string }): string {
  return `Note from operator ${args.operator} on the board: ${args.text}`
}

/** The §24 board control fired for one session: what the hub did, stated as state. */
export function resyncRequestedFromBoard(args: { liveBranch: string; operator: string }): string {
  const { liveBranch, operator } = args
  return `Operator ${operator} requested a pause-and-resync for this session from the board. A pull of ${liveBranch} is advised for this clone at its next safe point, and the hub_resync tool returns the compacted change summary.`
}

export function revertLanded(args: { task: Task; by: string; reason: string }): string {
  return `${args.task.id} (${args.task.title}) was reverted by ${args.by}. Reason given: ${args.reason}. The task returned to the open pool and its paths are free.`
}

export function taskReturnedToPool(args: { task: Task; commitsPreserved: boolean }): string {
  return `${args.task.id} (${args.task.title}) returned to the open pool.${args.commitsPreserved ? ' Its micro-commits are preserved on the session branch for the next claimant.' : ''}`
}

/**
 * Inferred task progress (§18 `progress`): edit counts and the recorded build signal,
 * never a self-report. Dashboard-only by routing, so this text never spends an agent's
 * push budget (§19).
 */
export function taskProgress(args: {
  task: Task
  session: Session
  editCount: number
  paths: string[]
  buildStatus: HubState['buildStatus']
  since: number
}): string {
  const { task, session, editCount, paths, buildStatus, since } = args
  const parts = [
    `${task.id} (${task.title}) in ${session.humanName}'s session: ${editCount} gated edit${editCount === 1 ? '' : 's'} across ${paths.length} path${paths.length === 1 ? '' : 's'} since ${clock(since)}.`,
  ]
  parts.push(
    buildStatus === 'unknown'
      ? 'No build or test exit code has been recorded on this board yet.'
      : `The most recent build signal recorded on this board is ${buildStatus}.`,
  )
  return parts.join(' ')
}

// ---- Operator control actions (§24 controls + docs/MULTIPLAYER.md §1; control-tier
// authenticated, never agent-callable). Every one names the operator: a session whose
// scope a human moved learns which human moved it. ----

/** The holder's copy: its own lease was released by a named operator at the board. */
export function leaseForceReleasedToHolder(args: {
  paths: string[]
  reason: string
  operator: string
  task: Task | null
  /** Sessions whose edits the lease DEFERRED. Sessions it merely denied queued no edit. */
  deferredWaiters: number
}): string {
  const { paths, reason, operator, task, deferredWaiters: sequencingNotices } = args
  const parts = [
    `The lease on ${list(paths)} held by this session was released from the board by operator ${operator}. Reason given: ${reason}.`,
  ]
  if (task) parts.push(`${task.id} (${task.title}) returned to the open pool.`)
  parts.push(`Those paths are unleased now.`)
  if (sequencingNotices > 0) {
    parts.push(
      `${sequencingNotices} session${sequencingNotices === 1 ? '' : 's'} with edits queued behind the lease received a sequencing notice.`,
    )
  }
  return parts.join(' ')
}

/** The room's copy of the same event. */
export function leaseForceReleasedToRoom(args: {
  paths: string[]
  holder: Session
  reason: string
  operator: string
  task: Task | null
}): string {
  const { paths, holder, reason, operator, task } = args
  const parts = [
    `The lease on ${list(paths)} held by ${holder.humanName}'s session was released from the board by operator ${operator}. Reason given: ${reason}.`,
  ]
  if (task) parts.push(`${task.id} (${task.title}) returned to the open pool.`)
  parts.push('Those paths are unleased now.')
  return parts.join(' ')
}

/**
 * A cancelled task returns to the open pool — the operator semantic is "unclaim and
 * free", never "mark done": nothing was merged, so no sync, no branch and no commit
 * is touched. The notice states exactly that.
 */
export function taskCancelled(args: {
  task: Task
  reason: string
  operator: string
  claimant: Session | null
  freedPaths: string[]
}): string {
  const { task, reason, operator, claimant, freedPaths } = args
  const parts = [
    `${task.id} (${task.title}) was cancelled from the board by operator ${operator}. Reason given: ${reason}.`,
  ]
  parts.push(
    claimant
      ? `The task returned to the open pool from ${claimant.humanName}'s session.`
      : 'The task is in the open pool.',
  )
  if (freedPaths.length > 0) parts.push(`Its lease on ${list(freedPaths)} was released.`)
  parts.push('No branch, commit or merge was changed by the cancellation; micro-commits stay on the session branch.')
  return parts.join(' ')
}

// ---- Operator prompts (docs/MULTIPLAYER.md §3) ----

/**
 * A prompt typed by a human operator, relayed verbatim. §16 forbids the HUB from
 * issuing imperatives; a human's instruction, attributed to that human by name, is that
 * human's statement rather than the hub's. The attribution prefix is what makes the
 * relay honest, so it rides every delivery path — stop-boundary and context alike —
 * and is never dropped.
 */
export function operatorPromptRelay(args: { operator: string; text: string }): string {
  // The conductor's dispatches ride this same channel under the literal sender
  // 'conductor' (conductor.ts) — never a human's name. "Operator conductor sent" would
  // dress the room's task queue as a person, so the honesty rule cuts the other way
  // here: machine advice must read as machine advice.
  if (args.operator === 'conductor') return `The conductor suggests: ${args.text}`
  return `Operator ${args.operator} sent: ${args.text}`
}

/** The session's own record that a human steered it; the text itself arrives via the relay. */
export function operatorPromptRecord(args: { operator: string; at: number }): string {
  // The conductor is the hub's own task queue speaking, and every line that names a
  // sender must say so — "Operator conductor" would dress the machine as a person.
  if (args.operator === 'conductor') {
    return `The conductor queued this session a task suggestion at ${clock(args.at)}. Its text is relayed in a hook response, attributed as the conductor.`
  }
  return `Operator ${args.operator} sent this session a prompt from the board at ${clock(args.at)}. Its text is relayed in a hook response, attributed by name.`
}

// ---- The other delivery path: an ended session's resident resumer (§7) ----

/**
 * Why a prompt for an ended session has nowhere to go. It names `switchboard serve` as
 * what is ABSENT from that machine — a statement of state — rather than instructing
 * anyone to start it (§16).
 */
/**
 * A prompt for a session that declared no delivery channel at registration. The
 * watcher keeps its own sentence (it predates the capability field and is what a
 * watch user learns to recognize); every other channel-less kind gets the fact
 * stated in terms of what its harness cannot render.
 */
export function noPromptChannelRefusal(session: Session): string {
  if (session.agentKind === 'watch') {
    return `${session.humanName}'s session is a watcher: it syncs and reports but runs no agent to steer, so prompts cannot be delivered to it.`
  }
  return `${session.humanName}'s session (${session.agentKind}) registered without a prompt channel: its harness has no way to render a delivered prompt into the agent, so steering it from the board would sit pending forever.`
}

export function promptToEndedSessionRefused(args: { session: Session }): string {
  const { session } = args
  return `${session.humanName}'s session on ${session.machine} has ended and its clone has no resident switchboard serve daemon registered with this hub, so a prompt for it has no delivery path: an ended session fires no hooks, and nothing on that machine is resident to resume it.`
}

/** The session's own record that its clone was woken to hear a prompt. */
export function promptQueuedForResume(args: { operator: string; at: number }): string {
  return `Operator ${args.operator} sent this session a prompt from the board at ${clock(args.at)} after it had ended. Its clone runs a resident switchboard serve daemon, which resumes the session with the operator's words.`
}

/** The room's copy of a hand-off: which clone was given which operator's words. */
export function resumeHandedOff(args: {
  session: Session
  operator: string
  prompts: number
  /** Prompts for that session the size ceiling left behind for the next poll (§7). */
  pending?: number
}): string {
  const { session, operator, prompts } = args
  const pending = args.pending ?? 0
  const remainder =
    pending > 0
      ? ` ${pending} further prompt${pending === 1 ? '' : 's'} for that session stayed pending; the hand-off carries at most 32 KB of text, and the rest ride the next poll.`
      : ''
  return `The resident switchboard serve daemon on ${session.machine} was handed ${prompts} prompt${prompts === 1 ? '' : 's'} from operator ${operator} for ${session.humanName}'s ended session, and resumes it with them.${remainder}`
}

/** What the daemon reported about that run, attributed to the operator whose words ran. */
export function resumeOutcomeLine(args: {
  session: Session | null
  sessionId: string
  operator: string
  outcome: ResumeOutcome
  detail?: string
  exitCode?: number
  resumedSessionId?: string
  /** §8: the operator whose cancel this outcome answers, when it answers one. */
  cancelledBy?: string
}): string {
  const { session, sessionId, operator, outcome, detail, exitCode, resumedSessionId, cancelledBy } = args
  const whose = session ? `${session.humanName}'s session` : `session ${sessionId.slice(0, 8)}`
  const where = session ? ` on ${session.machine}` : ''
  const head =
    outcome === 'started'
      ? `The resume of ${whose}${where} with operator ${operator}'s prompt started.`
      : outcome === 'finished'
        ? `The resume of ${whose}${where} with operator ${operator}'s prompt finished.`
        : outcome === 'cancelled'
          ? `The resume of ${whose}${where} with operator ${operator}'s prompt stopped${
              cancelledBy ? `, cancelled by operator ${cancelledBy}` : ''
            }.`
          : `The resume of ${whose}${where} with operator ${operator}'s prompt did not complete.`
  const parts = [head]
  if (detail) parts.push(detail)
  if (typeof exitCode === 'number' && exitCode !== 0) parts.push(`Exit code ${exitCode}.`)
  if (resumedSessionId && resumedSessionId !== sessionId) {
    parts.push(`The resumed run reported session id ${resumedSessionId}; its history is a separate row on this board.`)
  }
  return parts.join(' ')
}

// ---- Cancelling a running resume (§8) ----
//
// Every refusal below states what the hub observed about that clone's daemon. None of
// them tells anyone what to do about it: `switchboard serve --stop` on the machine is
// the other way to end a run, and §16 makes naming it a statement of what exists rather
// than an instruction.

/** Refusal: nothing on that clone has beaten recently enough to be spoken to. */
export function resumeCancelNoResumer(args: { session: Session }): string {
  const { session } = args
  return `The clone that runs ${session.humanName}'s session on ${session.machine} has no resident switchboard serve daemon beating with this hub, so there is no running resume here to stop: a cancel reaches a daemon on its own next poll, and this clone is not polling.`
}

/** Refusal: the daemon is there, and what it says it is running is not this session. */
export function resumeCancelNotRunning(args: { session: Session; running: string | null }): string {
  const { session, running } = args
  const doing = running
    ? `it reports it is resuming session ${running.slice(0, 8)} instead`
    : 'it reports it is running no resume at all'
  return `The resident switchboard serve daemon on ${session.machine} is not resuming ${session.humanName}'s session: ${doing}. A cancel names a resume that is running, and this one is not.`
}

/** Refusal: the clone is running it, and this hub handed it no prompt still in flight. */
export function resumeCancelNothingInFlight(args: { session: Session }): string {
  const { session } = args
  return `This hub has no prompt for ${session.humanName}'s session that is still in flight with the resumer on ${session.machine}: every prompt it was handed already carries an outcome, so there is nothing here to mark cancelling.`
}

/** The prompt's own detail while the cancel is in flight — what the panel reads. */
export function resumeCancelPending(args: { operator: string }): string {
  return `Operator ${args.operator} cancelled this resume; the cancel rides the clone's next resumer poll.`
}

/** Accepted, and the same cancel was already marked: stated rather than counted twice. */
export function resumeCancelAlreadyPending(args: { session: Session }): string {
  return `The resume of ${args.session.humanName}'s session is already marked cancelling; the cancel rides the clone's next resumer poll on ${args.session.machine}.`
}

/** Accepted: the detail the operator's own request answers with. */
export function resumeCancelAccepted(args: { session: Session; prompts: number }): string {
  const { session, prompts } = args
  return `Marked ${prompts} prompt${prompts === 1 ? '' : 's'} cancelling for ${session.humanName}'s session; the cancel reaches the resumer on ${session.machine} on its next poll, and the daemon reports what became of the run.`
}

/** §4: the session hears what a human did to it, operator named. */
export function resumeCancelRequestedToSession(args: { operator: string; at: number }): string {
  return `Operator ${args.operator} cancelled the resume of this session from the board at ${clock(args.at)}. The clone's resident switchboard serve daemon stops the run it started, and reports the outcome to this hub.`
}

/** The room's copy of the same act. */
export function resumeCancelActivity(args: { session: Session; operator: string }): string {
  const { session, operator } = args
  return `Operator ${operator} cancelled the running resume of ${session.humanName}'s session; the resident switchboard serve daemon on ${session.machine} takes the cancel on its next poll.`
}

/**
 * The way out of `cancelling` when the daemon that owed the answer stopped polling. It
 * says exactly what this hub observed and exactly what it did not: the run's fate is
 * unobserved, and claiming the cancel landed would be a claim about someone else's
 * machine that nothing here can support.
 */
export function resumeCancelUnanswered(args: {
  session: Session | null
  machine: string
  operator: string | null
}): string {
  const { session, machine, operator } = args
  const whose = session ? `${session.humanName}'s session` : 'this session'
  const who = operator ? `Operator ${operator}'s cancel` : 'The cancel'
  return `${who} of the resume of ${whose} was never collected: the resident switchboard serve daemon on ${machine} stopped beating with this hub before its next poll took the cancel, so whether the run stopped is not something this hub observed.`
}
