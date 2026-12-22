// Session lifecycle (spec §22): registration via SessionStart, intent capture,
// heartbeat-driven liveness walking active → idle → stale → gone, and reconnection.
// Liveness comes from hook traffic plus the per-session heartbeat daemon (20s), so
// thresholds are generous enough that a long model think never false-positives.

import type { AgentKind, HubState, Session, SessionStartBody } from './types.ts'
import { AGENT_KINDS } from './types.ts'
import { branchOwner, type Store } from './state.ts'
import { constantTimeEquals, FIRST_KEY_EPOCH } from './identity.ts'
import { emitExpiredDeferredNotices, isHeld, LEASE_TTL_MS } from './leases.ts'
import { queueNotice } from './notices.ts'
import { routeToDependents } from './routing.ts'
import { branchNotTaken, leaseExpired, peerDisconnected, peerReconnected } from './messages.ts'
import { cleanLabel, cleanText, oneLine } from './sanitize.ts'
import { foldBranch, isBranchName, isPrivateBranch, isSha } from './sync/refs.ts'

/**
 * Caps on the identity strings a registration supplies. They are rendered on the graph,
 * in the drawer header, in the activity feed and in the view-tier notifications panel, so
 * they are bounded and cleaned HERE, where they enter state, rather than at each of the
 * places that shows them (sanitize.ts). A bidi override in a human name reordered a
 * filename on the projector; a 10 KB one would have made a node label the size of the
 * board.
 */
const SESSION_LABEL_CAP = 80

function label(value: unknown, cap: number): string {
  return typeof value === 'string' ? cleanLabel(value).slice(0, cap) : ''
}

export const IDLE_AFTER_MS = 45_000
export const STALE_AFTER_MS = 90_000
export const GONE_AFTER_MS = 5 * 60_000
/** How long a gone session stays in state before the sweep drops it. */
export const SESSION_RETENTION_MS = 30 * 60_000
/**
 * How long a session has to be gone AND silent before the hub tries to land its
 * branch (sync/reap.ts).
 *
 * The hard part is that 'gone' is not an ending and silence is not evidence. The
 * SessionEnd hook fires at the end of every one-shot `claude -p` run and takes the 20s
 * heartbeat daemon down with it, so `lastSeen` FREEZES the instant the run ends. From
 * the hub's side, a human reading the output and typing the next prompt and a human who
 * closed the laptop produce byte-identical state; only the LENGTH of the gap separates
 * them. The first value here was a minute, which is shorter than an ordinary turn gap:
 * it squash-merged half-written turns to live un-asked, on people who were still sitting
 * at the keyboard.
 *
 * There is no threshold that never reaps a live human, so the threshold is anchored to
 * the one thing the hub already treats as the end of a session's claim on the tree: the
 * scope lease TTL. Below it, the room has been told those paths belong to that human and
 * a successor in the same clone can still inherit the lease intact (inheritCloneLeases
 * requires status 'held'). At it, the lease has lapsed on its own clock, expireLeases
 * has already returned the task to the pool, and the hub has stopped promising anyone
 * that this session still holds anything — so landing the branch takes nothing away that
 * the TTL had not already taken. That makes it late rather than eager, which is the side
 * to err on: reaping work nobody asked to have reaped costs a human their turn, while
 * reaping late only costs the wait.
 *
 * It must also stay well under SESSION_RETENTION_MS, or the row would be pruned before
 * its branch was ever offered to git (sync.test.ts asserts both relations).
 *
 * A clean SessionEnd is not silence, though: it is the platform stating the session is
 * over, so on a hub with landOnSessionEnd on, the SessionEnd hook nudges the reaper past
 * this wait (sync/reap.ts). The timed window remains the backstop for every departure
 * that arrives without a SessionEnd — a crash, a lost network, a killed process — and
 * the whole story under --land-on-session-end off.
 */
export const REAP_AFTER_MS = LEASE_TTL_MS

// Per-human lane colors (board §24): deterministic from humanId so lanes are stable
// across restarts. Palette chosen for dark-background contrast.
const PALETTE = ['#35f096', '#3dc8f5', '#f5b83d', '#a78cf5', '#f58cd0', '#5eead4', '#b8f53d', '#74b8f5']

export function colorFor(humanId: string): string {
  let h = 0
  for (let i = 0; i < humanId.length; i++) h = (h * 31 + humanId.charCodeAt(i)) >>> 0
  return PALETTE[h % PALETTE.length] as string
}

export function activeSessions(state: HubState): Session[] {
  return Object.values(state.sessions).filter((s) => s.status === 'active' || s.status === 'idle')
}

/** The session MCP calls bind to for a clone: most recently seen non-gone session. */
export function sessionForClone(state: HubState, cloneId: string): Session | null {
  let best: Session | null = null
  let bestGone: Session | null = null
  for (const s of Object.values(state.sessions)) {
    if (s.cloneId !== cloneId) continue
    if (s.status === 'gone') {
      if (!bestGone || s.lastSeen > bestGone.lastSeen) bestGone = s
    } else {
      if (!best || s.lastSeen > best.lastSeen) best = s
    }
  }
  // A cleanly-ended session is still the clone's identity for MCP until a new one
  // starts — a human finishing up (release, revert, notes) after the agent exits is
  // a legitimate caller, and one-shot `claude -p` runs end between every prompt.
  return best ?? bestGone
}

export type Registration = {
  session: Session
  /**
   * The request authenticated as the clone this session's key binding was made from —
   * i.e. it came from that session's own clone. Only then does the caller learn the
   * session's MCP key (http/hooks.ts), and only then may a gone session be revived.
   */
  authenticated: boolean
  /** The request created the session rather than resuming a registered one. */
  created: boolean
  /** Set when the branch it named was refused: the statement of why, for its agent. */
  branchRefused?: string
}

/**
 * The one own-clone check: the presented token's fingerprint matches the binding this
 * session registered with. Registration resume shares it with the transcript write gate
 * (transcripts.ts) and the hook-surface gate (http/clone-gate.ts) — a second copy of
 * this comparison is how the impersonation regressions started, so every surface goes
 * through this function.
 */
export function tokenFpMatchesSession(session: Session, tokenFp: string | null): boolean {
  const binding = session.keyBinding ?? null
  return binding !== null && tokenFp !== null && constantTimeEquals(binding.tokenFp, tokenFp)
}

/**
 * Who a SessionStart request proved it was: the enrolment its clone token resolved to
 * (docs/AUTH.md). Both fields come from the CREDENTIAL, never from the request body —
 * the body's `cloneId` is a claim, and the fast path treats a shared clone id as a
 * shared working tree and hands leases straight over (§5), so an honoured claim is a
 * lease-theft primitive. Null only where no clone identity is wired at all (unit
 * fixtures that exercise no MCP or hook-auth surface); such a session gets no binding
 * and therefore no key.
 */
export type CloneIdentity = { cloneId: string; tokenFp: string }

/**
 * SessionStart registration. `/v1/hooks/session-start` now requires a clone token
 * (http/clone-gate.ts), so `identity` is the resolved enrolment and the question this
 * function answers is narrower than it used to be: is this the clone that owns the
 * named session?
 *
 *  - fresh session id: registered under the authenticated clone and BOUND to its token.
 *    A registration with no clone identity gets no binding and therefore no MCP key,
 *    which the seed states by omission rather than by handing out a derivable value.
 *  - known session id with the matching token: a resume. Status returns to active,
 *    including from gone, which is the one path that revives an ended session.
 *  - known session id belonging to another clone: not that clone. Nothing re-binds,
 *    nothing revives, and the response states no key. The gate refuses this case with a
 *    403 before it reaches here; the branch stays because defence in depth is what kept
 *    the earlier key disclosure to one surface instead of three.
 */
/** The wire value is a claim like any other body field: anything off the list renders
 *  as 'other' rather than as whatever string a client typed onto the board. */
function normalizeAgentKind(v: unknown): AgentKind {
  return (AGENT_KINDS as readonly string[]).includes(v as string) ? (v as AgentKind) : 'other'
}

/**
 * Can prompts actually be DELIVERED to this session? Absence of the field means the
 * session registered before promptChannel existed — and back then the only kind whose
 * Stop responses rendered into an agent was claude-code, so that default keeps an old
 * WAL replaying to the same refusals it produced live.
 */
export function hasPromptChannel(session: Session): boolean {
  return session.promptChannel ?? session.agentKind === 'claude-code'
}

/** What the CLI sends when it could not read a branch name; nobody's branch. */
const NO_BRANCH = new Set(['', 'unknown', 'HEAD'])

type BranchPlace = { workBranch: string; refused?: { branch: string; owner: Session | null } }

/**
 * The working branch a registration gets. The name in it is the caller's word, and a release
 * squash-merges everything on that branch.
 *
 * `switchboard/*` branches are private: the CLI makes one per session, so another clone
 * naming it would land work its owner has not finished. It stays with its owner for as long
 * as the hub keeps the owner's row, ended sessions included, because their work may still be
 * waiting to land. That goes for every private branch the owner has worked on, not only the
 * one it is on now. A session of the same clone takes it over: that is every one-shot run.
 * A revoked clone owns nothing, and one that enrolled again owns what it had (retireClone).
 *
 * Any other branch is shared, as it is in git, and people who work on one together each
 * register on it (docs/AUTH.md says what that means for a release). The base and live
 * branches are where everyone's work starts and lands, so no session works on them.
 */
function placeBranch(state: HubState, named: unknown, cloneId: string): BranchPlace {
  // Refused rather than cleaned: a name with a character removed is another branch.
  if (!isBranchName(named) || oneLine(named) !== named) return { workBranch: '' }
  if (NO_BRANCH.has(named)) return { workBranch: named }
  const folded = foldBranch(named)
  if (folded === foldBranch(state.repo.baseBranch) || folded === foldBranch(state.repo.liveBranch)) {
    return { workBranch: '', refused: { branch: named, owner: null } }
  }
  if (!isPrivateBranch(named)) return { workBranch: named }
  const owners = Object.values(state.sessions).filter(
    (s) =>
      branchOwner(s) !== null &&
      [s.sync.workBranch, ...(s.branchClaim?.held ?? [])].some((b) => foldBranch(b) === folded),
  )
  const owner = owners.some((s) => branchOwner(s) === cloneId) ? undefined : owners[0]
  return owner ? { workBranch: '', refused: { branch: named, owner } } : { workBranch: named }
}

export function registerSession(
  store: Store,
  body: SessionStartBody,
  now: number,
  identity: CloneIdentity | null = null,
): Registration {
  const tokenFp = identity?.tokenFp ?? null
  const cloneId = identity?.cloneId ?? body.cloneId
  const existing = store.state.sessions[body.sessionId]
  if (existing) {
    const authenticated = tokenFpMatchesSession(existing, tokenFp)
    if (!authenticated) {
      if (existing.status !== 'gone') {
        store.mutate('session.touch', { sessionId: body.sessionId, at: now }, now)
      }
      return { session: existing, authenticated: false, created: false }
    }
    // Resume from this session's own clone (`claude --resume`, a restart mid-session,
    // or a re-registration after the hub lost its liveness view).
    const wasGone = existing.status === 'gone'
    store.mutate('session.status', { sessionId: body.sessionId, status: 'active' }, now)
    store.mutate('session.touch', { sessionId: body.sessionId, at: now }, now)
    if (wasGone) {
      store.mutate(
        'activity.add',
        {
          entry: {
            at: now,
            text: `${existing.humanName}'s session on ${existing.machine} resumed from its own clone after it had ended.`,
            sessionId: existing.id,
            severity: 'info',
          },
        },
        now,
      )
    }
    // Asked again each time: a session refused a branch may have moved to another, or the
    // branch may have come free. A name the CLI could not read says nothing either way.
    const place = NO_BRANCH.has(body.workBranch) ? null : placeBranch(store.state, body.workBranch, existing.cloneId)
    if (place && place.workBranch !== existing.sync.workBranch) {
      store.mutate('session.branch', { sessionId: existing.id, workBranch: place.workBranch }, now)
    }
    return {
      session: store.state.sessions[body.sessionId] as Session,
      authenticated: true,
      created: false,
      ...(place?.refused ? { branchRefused: branchNotTaken(place.refused) } : {}),
    }
  }

  const twin = sessionForClone(store.state, cloneId)
  // Every rendered string off the body, cleaned and capped once, here. humanId derives
  // from the CLEANED name so the profile key and the displayed name cannot disagree —
  // two names differing only by a zero-width character used to be two humans.
  const humanName = label(body.humanName, SESSION_LABEL_CAP)
  const agentKind = normalizeAgentKind(body.agentKind)
  // It and the base sha reach git as arguments later (sync/git.ts), so neither is stored
  // unless it is one.
  const { workBranch, refused } = placeBranch(store.state, body.workBranch, cloneId)
  const session: Session = {
    id: body.sessionId,
    humanId: humanName.toLowerCase(),
    humanName,
    machine: label(body.machine, SESSION_LABEL_CAP),
    cloneId,
    agentKind,
    promptChannel: typeof body.promptChannel === 'boolean' ? body.promptChannel : agentKind === 'claude-code',
    ...(tokenFp ? { keyBinding: { epoch: FIRST_KEY_EPOCH, tokenFp } } : {}),
    status: 'active',
    lastSeen: now,
    lastPrompt: '',
    currentTaskId: null,
    color: colorFor(humanName.toLowerCase()),
    sync: {
      workBranch,
      baseSha: isSha(body.baseSha) ? body.baseSha : '',
      behindLive: 0,
      lastPullAt: now,
      lastPullOk: true,
    },
    health: { state: 'working' },
  }
  store.mutate('session.register', { session }, now)
  store.mutate(
    'activity.add',
    {
      entry: {
        at: now,
        text: `${session.humanName}'s session started on ${session.machine} (${session.sync.workBranch || 'no working branch'}).`,
        sessionId: session.id,
        severity: 'info',
      },
    },
    now,
  )
  if (refused) {
    store.mutate(
      'activity.add',
      {
        entry: {
          at: now,
          text: `${session.humanName}'s session on ${session.machine} named ${refused.branch}, ${refused.owner ? `which belongs to ${refused.owner.humanName}'s session` : "which is nobody's working branch"}; it is registered without a working branch.`,
          sessionId: session.id,
          severity: 'warn',
        },
      },
      now,
    )
  }
  if (twin && (twin.status === 'active' || twin.status === 'idle')) {
    // One-session-per-clone assumption violated: visible on the board, never blocking.
    store.mutate(
      'activity.add',
      {
        entry: {
          at: now,
          text: `Clone ${cloneId.slice(0, 8)} now has two live sessions (${twin.humanName}, ${session.humanName}). MCP identity follows the most recent.`,
          sessionId: session.id,
          severity: 'warn',
        },
      },
      now,
    )
  } else {
    inheritCloneLeases(store, session, now)
    inheritCloneSyncPoint(store, session, now)
  }
  return {
    session,
    authenticated: tokenFp !== null,
    created: true,
    ...(refused ? { branchRefused: branchNotTaken(refused) } : {}),
  }
}

/**
 * End of a registration: the session's key epoch walks forward, so every key stated
 * for it is dead from here (identity.ts). Recovery is a resume from the session's own
 * clone, which states the new key in the new seed; nothing else can re-arm the old one.
 */
export function revokeSessionKey(store: Store, session: Session, now: number): void {
  const binding = session.keyBinding
  if (!binding) return
  store.mutate('session.keyEpoch', { sessionId: session.id, epoch: binding.epoch + 1 }, now)
}

/**
 * A successor session in the same clone takes over its predecessor's held leases
 * and in-progress task: same working tree, so the §5 per-clone disjointness
 * invariant is untouched. Without this, every one-shot `claude -p` run would be
 * blocked for a lease TTL by its own clone's previous session.
 */
function inheritCloneLeases(store: Store, session: Session, now: number): void {
  for (const lease of Object.values(store.state.leases)) {
    if (lease.status !== 'held' || lease.expiresAt <= now) continue
    if (lease.sessionId === session.id) continue
    const holder = store.state.sessions[lease.sessionId]
    if (!holder || holder.cloneId !== session.cloneId) continue
    if (holder.status === 'active' || holder.status === 'idle') continue
    store.mutate('lease.reassign', { leaseId: lease.id, sessionId: session.id, humanId: session.humanId }, now)
    if (lease.taskId) {
      const task = store.state.tasks[lease.taskId]
      if (task && task.status === 'in_progress' && task.claimedBy === holder.id) {
        store.mutate('task.update', { taskId: task.id, patch: { claimedBy: session.id } }, now)
        store.mutate('session.task', { sessionId: session.id, taskId: task.id }, now)
      }
    }
    store.mutate(
      'activity.add',
      {
        entry: {
          at: now,
          text: `${session.humanName}'s new session inherited the lease on ${lease.paths.join(', ')} from this clone's previous session.`,
          sessionId: session.id,
          severity: 'info',
        },
      },
      now,
    )
  }
}

/**
 * The clone's post-merge reset marker follows the clone, not the session that earned it.
 *
 * A green sync writes syncedTip = the merged branch tip, and hooks.ts rides it on every
 * pull advisory so the clone RESETS onto live instead of rebasing its already-squashed
 * micro-commits onto their own squashed result (a guaranteed self-conflict). The session
 * that earned it may be gone before the clone next asks — the reaper lands a departed
 * session's branch, and a one-shot `claude -p` run ends between every prompt — and the
 * successor is a different session id on the same working tree, so without this it starts
 * with no marker and takes the rebase path into that conflict.
 *
 * Handing over the predecessor's tip is safe because the CLI checks it against the tree
 * it actually has (hookmain.ts: reset only on a clean tree whose HEAD the marker
 * contains, rebase otherwise). A marker that does not describe this clone is ignored
 * there rather than acted on.
 */
function inheritCloneSyncPoint(store: Store, session: Session, now: number): void {
  let donor: Session | null = null
  for (const other of Object.values(store.state.sessions)) {
    if (other.id === session.id || branchOwner(other) !== session.cloneId) continue
    if (!other.sync.syncedTip) continue
    if (!donor || other.lastSeen > donor.lastSeen) donor = other
  }
  if (!donor) return
  store.mutate('session.divergence', { sessionId: session.id, syncedTip: donor.sync.syncedTip }, now)
}

export function capturePrompt(store: Store, sessionId: string, prompt: string, now: number): void {
  // The recorded intent is rendered on the graph's hover card, quoted into every denial
  // reason and read by peers, so it is cleaned like the other body-supplied strings —
  // as text, because a prompt is prose and its line breaks are part of it (sanitize.ts).
  const trimmed = cleanText(prompt.length > 500 ? prompt.slice(0, 500) : prompt)
  store.mutate('session.prompt', { sessionId, prompt: trimmed }, now)
}

/** Any hook or heartbeat from a session lands here: touch + reconnect if it had gone quiet. */
export function touchSession(store: Store, sessionId: string, now: number): void {
  const session = store.state.sessions[sessionId]
  if (!session) return
  const wasQuiet = session.status === 'stale' || session.status === 'gone'
  store.mutate('session.touch', { sessionId, at: now }, now)
  if (session.status !== 'active') store.mutate('session.status', { sessionId, status: 'active' }, now)
  if (wasQuiet) {
    const message = peerReconnected({ peer: session })
    queueNotice(
      store,
      {
        id: `${sessionId.slice(0, 8)}-reconnect-${now}`,
        toSessionId: 'dashboard',
        kind: 'peer_reconnected',
        severity: 'info',
        message,
        relatedSessionId: sessionId,
        at: now,
        delivered: false,
      },
      now,
    )
    store.mutate('activity.add', { entry: { at: now, text: message, sessionId, severity: 'info' } }, now)
  }
}

/**
 * Hub restart: WAL replay leaves every session's lastSeen at registration time
 * (session.touch is volatile), which would walk live sessions straight to gone on
 * the first sweep tick. Clamping lastSeen to boot time restores the full liveness
 * ladder — genuinely dead sessions still walk down idle → stale → gone, with a
 * grace window (45s) longer than one heartbeat interval (20s) before any demotion.
 * The touch is volatile, so the clamp itself never lands in the WAL.
 */
export function clampLivenessToBoot(store: Store, bootAt: number): void {
  for (const session of Object.values(store.state.sessions)) {
    if (session.status === 'gone') continue
    store.mutate('session.touch', { sessionId: session.id, at: bootAt }, bootAt)
  }
}

/**
 * Terminal wind-down for a session — the gone path of the sweep and a clean
 * SessionEnd share it: status 'gone', held leases expired (draining deferred edits
 * into sequencing notices — the defer promise survives the holder disappearing),
 * in-progress tasks returned to the open pool with micro-commits preserved (§22).
 *
 * What it deliberately does NOT do is touch git. Landing the departed session's
 * branch is the reaper's job (sync/reap.ts), driven off the same sweep but
 * asynchronously: the build gate takes tens of seconds, and this function runs inside
 * a loop over every session on a 5s tick. Reaping keys off status 'gone' rather than
 * off a call from here so that it also covers the sessions that reach 'gone' through
 * the SessionEnd hook, which never comes through this function on its own — the reaper
 * calls this one at the end of the attempt instead, and the call is idempotent so the
 * sweep path (which came through here already) pays nothing for it.
 */
export function windDownSession(store: Store, session: Session, now: number, newId: () => string): void {
  if (session.status !== 'gone') {
    store.mutate('session.status', { sessionId: session.id, status: 'gone' }, now)
    revokeSessionKey(store, session, now)
  }
  for (const lease of Object.values(store.state.leases)) {
    if (lease.sessionId !== session.id || lease.status !== 'held') continue
    store.mutate('lease.status', { leaseId: lease.id, status: 'expired' }, now)
    const task = lease.taskId ? (store.state.tasks[lease.taskId] ?? null) : null
    if (task && task.status === 'in_progress') {
      store.mutate('task.update', { taskId: task.id, patch: { status: 'open', claimedBy: null } }, now)
    }
    if (lease.deferredEdits.length > 0) {
      emitExpiredDeferredNotices(store, newId, lease, session, task, now, now)
    }
    const message = leaseExpired({ lease, holder: session, task })
    queueNotice(
      store,
      {
        id: newId(),
        toSessionId: 'dashboard',
        kind: 'info',
        severity: 'info',
        message,
        relatedSessionId: session.id,
        relatedPaths: lease.paths,
        at: now,
        delivered: false,
      },
      now,
    )
    store.mutate('activity.add', { entry: { at: now, text: message, sessionId: session.id, severity: 'info' } }, now)
  }
  // An in-progress task claimed without a live lease (e.g. the lease already
  // TTL-expired) still returns to the pool, and the session's pointer clears.
  const current = session.currentTaskId ? store.state.tasks[session.currentTaskId] : undefined
  if (current && current.status === 'in_progress' && current.claimedBy === session.id) {
    store.mutate('task.update', { taskId: current.id, patch: { status: 'open', claimedBy: null } }, now)
  }
  if (session.currentTaskId) {
    store.mutate('session.task', { sessionId: session.id, taskId: null }, now)
  }
}

/**
 * End everything a clone has going: its enrolment was revoked, or replaced by a new one.
 * Its sessions stop holding the team's files, not merely their next hook: leases free,
 * in-progress tasks return to the pool, and the board says so. Without this its leases would
 * block peers for their full TTL with no one able to refresh or release them. Its private
 * branches go to the heir, the enrolment that replaced it, or with none to whoever asks
 * first. Returns how many sessions were still open.
 */
export function retireClone(
  store: Store,
  args: { cloneId: string; heir: string | null; at: number; newId: () => string },
): number {
  const { cloneId, heir, at, newId } = args
  let wound = 0
  for (const session of Object.values(store.state.sessions)) {
    if (session.cloneId !== cloneId || session.status === 'gone') continue
    windDownSession(store, session, at, newId)
    wound += 1
  }
  releaseBranches(store, cloneId, heir, at)
  return wound
}

/** Quiet when the clone owns nothing, so a boot can ask it of every revoked enrolment. */
export function releaseBranches(store: Store, cloneId: string, heir: string | null, at: number): void {
  if (!Object.values(store.state.sessions).some((s) => branchOwner(s) === cloneId)) return
  store.mutate('clone.branches', { cloneId, owner: heir }, at)
}

/**
 * Sessions whose branch the hub should try to land, newest departure first
 * (sync/reap.ts owns the attempt; this owns the eligibility and the order).
 *
 * Three conditions, and the third is the interesting one. A session in a clone that
 * still has a live session is skipped: the successor inherited its predecessor's
 * leases and works the same tree from a branch cut off the predecessor's tip, so
 * reaping under it would land a fraction of work that is still being written and that
 * the successor's own release will land in full. When that successor departs too, its
 * branch carries both.
 *
 * Newest first for the same reason: the last branch cut in a clone usually carries its
 * predecessors' commits too, so landing it leaves the earlier branches holding nothing
 * live does not already have and they come back 'noop' instead of a second gate run over
 * the same commits. Not because they become ancestors of live — squashMergeToLive
 * squashes, so a landed branch is an ancestor of nothing — but because their content is
 * already there. It is an ordering, never an assumption: every candidate is still
 * offered to git on its own.
 *
 * Whether a branch actually holds anything unmerged is NOT decided here. Only git
 * knows that, the answer changes with every push, and reading it costs a fetch — so
 * the reaper asks the sync engine, which comes back 'noop' when there was nothing.
 *
 * `nudged` is the one carve-out a SessionEnd nudge buys (sync/reap.ts): it stands in
 * for the REAP_AFTER_MS wait alone. Every other condition — gone, a recorded branch,
 * no live session in the clone — applies to a nudged session unchanged, which is what
 * lets a nudge for a session with a live successor fall through to inheritance.
 */
export function sessionsAwaitingReap(
  state: HubState,
  now: number,
  nudged: (sessionId: string) => boolean = () => false,
): Session[] {
  const clonesWithLiveSession = new Set<string | null>()
  const privateInUse = new Set<string>()
  for (const session of Object.values(state.sessions)) {
    if (session.status === 'gone') continue
    clonesWithLiveSession.add(session.cloneId)
    if (isPrivateBranch(session.sync.workBranch)) privateInUse.add(foldBranch(session.sync.workBranch))
  }
  const out: Session[] = []
  for (const session of Object.values(state.sessions)) {
    if (session.status !== 'gone') continue
    // No branch recorded is a session that never reached the work-branch hook: there
    // is no ref to merge and no name to state one by.
    if (!session.sync.workBranch) continue
    if (now - session.lastSeen < REAP_AFTER_MS && !nudged(session.id)) continue
    // The successor may be in another clone: one that replaced this enrolment, or took up a
    // branch a revoked one let go of.
    if (clonesWithLiveSession.has(branchOwner(session))) continue
    if (privateInUse.has(foldBranch(session.sync.workBranch))) continue
    out.push(session)
  }
  out.sort((a, b) => b.lastSeen - a.lastSeen)
  return out
}

/**
 * Drop sessions gone for longer than the retention window that still hold nothing:
 * no held lease, no in_progress task claimed in their name, and no reap of their
 * branch in flight. What a departed session did stays in the tasks, the sync log and
 * the activity feed — its own row is bookkeeping, and unbounded bookkeeping costs
 * every board payload, every SSE frame and every WAL replay. Returns the pruned ids.
 *
 * `retain` is how the reaper keeps a row alive across its own merge: performSync
 * resolves the branch and the human name from the session, so pruning mid-reap turns
 * a landing merge into `no session <id>` and strands the work it was rescuing.
 */
export function pruneSessions(
  store: Store,
  now: number,
  retain: (sessionId: string) => boolean = () => false,
): string[] {
  const state = store.state
  const ids: string[] = []
  for (const session of Object.values(state.sessions)) {
    if (session.status !== 'gone') continue
    if (now - session.lastSeen <= SESSION_RETENTION_MS) continue
    if (retain(session.id)) continue
    if (Object.values(state.leases).some((l) => l.sessionId === session.id && isHeld(l, now))) continue
    const claims = Object.values(state.tasks).some((t) => t.status === 'in_progress' && t.claimedBy === session.id)
    if (claims) continue
    ids.push(session.id)
  }
  if (ids.length > 0) store.mutate('session.prune', { sessionIds: ids }, now)
  return ids
}

/**
 * Pause-and-resync advisory for one session (§9, §13, §24). Two facts of state: the
 * lane reads waiting_sync, and the next hook response for this session carries the
 * one-shot pull advisory that actually makes the clone pull.
 */
export function requestResync(store: Store, sessionId: string, now: number): void {
  if (!store.state.sessions[sessionId]) return
  store.mutate('session.health', { sessionId, state: 'waiting_sync' }, now)
  store.mutate('session.divergence', { sessionId, pullRequested: true }, now)
}

/**
 * Liveness sweep (call every ~5s). Walks statuses down; at stale, dependents hear
 * about it (§18 routing); at gone, leases free and in-progress tasks return to the
 * pool with micro-commits preserved (§22).
 */
export function livenessSweep(store: Store, now: number, newId: () => string): void {
  for (const session of Object.values(store.state.sessions)) {
    const quiet = now - session.lastSeen
    if (session.status === 'active' && quiet > IDLE_AFTER_MS) {
      store.mutate('session.status', { sessionId: session.id, status: 'idle' }, now)
    }
    if ((session.status === 'active' || session.status === 'idle') && quiet > STALE_AFTER_MS) {
      store.mutate('session.status', { sessionId: session.id, status: 'stale' }, now)
      const task = session.currentTaskId ? (store.state.tasks[session.currentTaskId] ?? null) : null
      const lease = Object.values(store.state.leases).find((l) => l.sessionId === session.id && l.status === 'held')
      const message = peerDisconnected({
        peer: session,
        sinceSeconds: Math.round(quiet / 1000),
        task,
        leasePaths: lease?.paths ?? [],
        leaseFreesInSeconds: lease ? Math.max(0, Math.round((lease.expiresAt - now) / 1000)) : null,
      })
      routeToDependents(store, session.id, {
        id: newId(),
        kind: 'peer_disconnected',
        severity: 'warn',
        message,
        relatedSessionId: session.id,
        at: now,
      })
      store.mutate('activity.add', { entry: { at: now, text: message, sessionId: session.id, severity: 'warn' } }, now)
    }
    if (session.status === 'stale' && quiet > GONE_AFTER_MS) {
      windDownSession(store, session, now, newId)
    }
  }
}
