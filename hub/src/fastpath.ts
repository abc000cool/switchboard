// The fast path (spec §2): synchronous, in-memory, no model, no disk, no awaits.
// Everything intelligent happens elsewhere; this file is deliberately dumb and instant.

import type { HubState, LeaseMode, Task, TaskArea } from './types.ts'
import type { Store } from './state.ts'
import { stringsOf } from './maps.ts'
import { activeLeases, ensureLease, findBlockingLease, freeSiblings, LEASE_TTL_MS } from './leases.ts'
import { recordDenial } from './denials.ts'
import { denialReason, deferReason, escalatedDenialLine, escalatedDenialReason, overlapAllowed } from './messages.ts'
import { toDashboard, toSession } from './routing.ts'

/**
 * How long a merge conflict keeps a path heat-escalated (HubState.pathHeat): within
 * this window an advisory cross-clone overlap on the path is denied on that evidence;
 * past it, the conflict is history and the ladder drops back to allow-and-adjudicate.
 */
import { HEAT_TTL_MS } from './types.ts'
export { HEAT_TTL_MS }

/** The recorded conflict time for `path` if it is still within HEAT_TTL_MS of `now`. */
export function activeHeat(state: HubState, path: string, now: number): number | undefined {
  const at = state.pathHeat[path]
  return at !== undefined && at + HEAT_TTL_MS > now ? at : undefined
}

export type FastPathInput = {
  sessionId: string
  toolName: string
  paths: string[]
  now: number
  newId: () => string
  /** The configured enforcement mode (config.ts `leases`); every caller states it. */
  leases: LeaseMode
}

export type FastPathResult = {
  decision: 'allow' | 'deny' | 'defer'
  reason?: string
  /** Session whose lease produced a deny/defer. This file stays pure and synchronous,
   *  so the collision is reported here and the hook endpoint enqueues the §2 slow-path
   *  adjudication job from it. */
  blockedBy?: string
  /**
   * Set on an advisory allow that recorded the FIRST overlap of a (lease, session)
   * pair — the one moment adjudication for the pair is worth a job. The hook endpoint
   * enqueues it exactly as it does for a deny; repeat edits refresh the overlap entry
   * and carry nothing, so the queue never fills with re-judgements.
   */
  overlapFirst?: { leaseId: string; holderSessionId: string; path: string }
}

/** Are these two tasks coupled — dependency edge either way, or linked through a contract? (§3 Tier 2) */
export function tasksCoupled(state: HubState, a: Task | null, b: Task | null): boolean {
  if (!a || !b) return false
  // stringsOf, though state.ts normalizes tasks on the way in: this decision runs on every
  // edit, and a record that made it throw would switch enforcement off for the room.
  if (stringsOf(a.dependsOn).includes(b.id) || stringsOf(b.dependsOn).includes(a.id)) return true
  const touchesDefiner = (t: Task, definedIn: string) => stringsOf(t.suggestedPaths).includes(definedIn)
  const touchesConsumer = (t: Task, consumedBy: string[]) =>
    stringsOf(t.suggestedPaths).some((p) => consumedBy.includes(p))
  for (const contract of Object.values(state.contracts)) {
    const aDefines = touchesDefiner(a, contract.definedIn)
    const bDefines = touchesDefiner(b, contract.definedIn)
    const aConsumes = touchesConsumer(a, contract.consumedBy)
    const bConsumes = touchesConsumer(b, contract.consumedBy)
    if ((aDefines && bConsumes) || (bDefines && aConsumes)) return true
  }
  return false
}

/**
 * Open, unclaimed tasks that a denial can name as available work. A task whose every
 * suggested path is already under a held lease is not available — naming it would
 * answer one blocked path with another — so it is left out, and tasks with some free
 * path rank below tasks with no leased path at all, the denied session's own area
 * first within each. "Free" here is freeSiblings' notion, a path under no held lease,
 * so both lists in one denial mean the same thing by unleased.
 */
function openUnassignedTasks(state: HubState, now: number, area: TaskArea | null, cap = 3): Task[] {
  const leased = new Set(activeLeases(state, now).flatMap((l) => l.paths))
  const ranked: { task: Task; rank: number }[] = []
  for (const task of Object.values(state.tasks)) {
    if (task.status !== 'open' || task.claimedBy) continue
    const suggested = stringsOf(task.suggestedPaths)
    const free = suggested.filter((p) => !leased.has(p)).length
    // A task suggesting no path at all is unblocked by construction, not blocked by all.
    if (suggested.length > 0 && free === 0) continue
    ranked.push({ task, rank: (free === suggested.length ? 0 : 2) + (task.area === area ? 0 : 1) })
  }
  return ranked
    .sort((a, b) => a.rank - b.rank) // stable: equal ranks keep board order, as before
    .slice(0, cap)
    .map((e) => e.task)
}

/**
 * Decide one PreToolUse edit. Mutates state (lease create/refresh, defer records,
 * session health) through the store; attaches no agent-facing notices — the hook
 * endpoint drains those separately so every response shape shares one code path.
 * The deny branch queues one dashboard-only overlap_denied notice (spec §24 flash);
 * dashboard notices never enter hook responses, so the push budget is untouched.
 */
export function decidePreToolUse(store: Store, repoTree: string[], input: FastPathInput): FastPathResult {
  const { sessionId, paths, now } = input
  const state = store.state
  const session = state.sessions[sessionId]

  // Unknown session: SessionStart never reached the hub. Enforcement fails open by
  // design (spec §21) — the edit proceeds; the gap is visible on the board.
  if (!session) {
    store.mutate(
      'activity.add',
      {
        entry: {
          at: now,
          text: `Edit from unregistered session ${sessionId.slice(0, 8)} passed ungated (no SessionStart seen).`,
          severity: 'warn',
        },
      },
      now,
    )
    return { decision: 'allow' }
  }

  if (paths.length === 0) return { decision: 'allow' }

  /** Paths an allowed advisory overlap left with the holder's lease (not granted below). */
  const contested = new Set<string>()
  let overlapFirst: FastPathResult['overlapFirst']

  for (const path of paths) {
    const blocker = findBlockingLease(state, path, sessionId, now)
    if (!blocker) continue

    const holder = state.sessions[blocker.sessionId]
    const holderTask = blocker.taskId ? (state.tasks[blocker.taskId] ?? null) : null
    const requesterTask = session.currentTaskId ? (state.tasks[session.currentTaskId] ?? null) : null
    // A lease carries no last-edit timestamp; every refresh sets expiresAt to
    // now + TTL, so the last edit under it is exactly one TTL back from that.
    const lastEditAt = blocker.expiresAt - LEASE_TTL_MS

    if (!holder) continue // holder session evaporated; sweep will expire the lease — do not block on a ghost

    if (holder.cloneId === session.cloneId) {
      // Same working tree: a clone can never conflict with itself (§5). The
      // predecessor looked live at SessionStart (crash without SessionEnd, or a
      // straggler heartbeat resurrecting a gone session), so lease inheritance
      // was skipped there; hand the lease — and any in-progress task claim —
      // over now instead of blocking the successor on its own clone's files.
      store.mutate('lease.reassign', { leaseId: blocker.id, sessionId: session.id, humanId: session.humanId }, now)
      if (blocker.taskId) {
        const task = state.tasks[blocker.taskId]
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
            text: `${session.humanName}'s new session took over the lease on ${blocker.paths.join(', ')} from this clone's previous session.`,
            sessionId,
            severity: 'info',
          },
        },
        now,
      )
      continue
    }

    if (tasksCoupled(state, requesterTask, holderTask)) {
      store.mutate(
        'lease.defer',
        { leaseId: blocker.id, edit: { sessionId, path, toolName: input.toolName, at: now } },
        now,
      )
      store.mutate('session.health', { sessionId, state: 'blocked' }, now)
      store.mutate(
        'activity.add',
        {
          entry: {
            at: now,
            text: `Deferred: ${session.humanName}'s edit to ${path} queued behind ${holder.humanName}'s lease (coupled tasks).`,
            sessionId,
            severity: 'info',
          },
        },
        now,
      )
      return {
        decision: 'defer',
        reason: deferReason({ path, holder, lease: blocker, holderTask, requesterTask, lastEditAt }),
        blockedBy: holder.id,
      }
    }

    // ---- Cross-clone, uncoupled: the escalation ladder ----
    //
    // Why allow-by-default is safe HERE (three controlled trials): separate clones are
    // separate working trees, so a concurrent edit overwrites nothing — a lease
    // protects the MERGE, and every merge is build-gated (sync/engine.ts). In the
    // trials, 100% of pre-emptively denied edits merged cleanly under git while each
    // denial cost ~4x in wall-clock and dollars, and the live adjudicator
    // discriminated incompatible from co-located correctly. So in advisory mode a
    // deny needs evidence — an incompatible verdict on this exact (lease, session)
    // pair, or a merge conflict on the path within HEAT_TTL_MS — and strict mode
    // keeps the pre-emptive posture for the operator who opts back into it.
    const overlapEntry = blocker.overlaps?.find((o) => o.sessionId === sessionId)
    const heatAt = input.leases === 'advisory' ? activeHeat(state, path, now) : undefined
    const escalated: 'strict' | 'verdict' | 'heat' | null =
      input.leases === 'strict'
        ? 'strict'
        : overlapEntry?.verdict === 'incompatible'
          ? 'verdict'
          : heatAt !== undefined
            ? 'heat'
            : null

    if (escalated === null) {
      // Advisory, no evidence: the edit proceeds. The path stays with the holder's
      // lease — one lease per path keeps the blocker lookup, the overlap ledger and
      // the snapshot filter all reading one record — and this session is recorded on
      // it as an overlapper, refreshed per edit.
      store.mutate('lease.overlap', { leaseId: blocker.id, sessionId, humanId: session.humanId, at: now }, now)
      if (!overlapEntry) {
        // First overlap of this (lease, session) pair: the hook endpoint enqueues
        // adjudication from this, and each party hears the facts exactly once —
        // repeat edits refresh the entry above and re-notify nobody.
        overlapFirst ??= { leaseId: blocker.id, holderSessionId: holder.id, path }
        const message = overlapAllowed({ editor: session, holder, path })
        const draft = { kind: 'info' as const, severity: 'info' as const, message, relatedPaths: [path], at: now }
        toSession(store, sessionId, { ...draft, id: input.newId(), relatedSessionId: holder.id }, now)
        toSession(store, holder.id, { ...draft, id: input.newId(), relatedSessionId: sessionId }, now)
      }
      contested.add(path)
      continue
    }

    const deniedLine =
      escalated === 'strict'
        ? `Denied: ${session.humanName}'s edit to ${path}. The path is leased by ${holder.humanName}'s session.`
        : escalatedDenialLine({ denied: session, holder, path, evidence: escalated })
    // Part VIII open problem 3: every Tier-1 denial is logged with both intents so the
    // false-denial rate is measurable afterwards. The adjudication job this hook
    // enqueues attaches its verdict to this record (denials.ts attachVerdict).
    // The record is also the only trace that this session is waiting on the path: a
    // denial queues no deferred edit, so leases.ts reads the denial log when the
    // holder's lease ends and tells the denied session its path is free.
    // In advisory mode every denial reaching here is evidence-backed, so the record —
    // and the §24 flash below — now only ever mean "a deny with a reason", which is
    // the point of the ladder.
    recordDenial(store, {
      id: input.newId(),
      at: now,
      denied: session,
      holder,
      holderLease: blocker,
      path,
    })
    store.mutate('session.health', { sessionId, state: 'replanning' }, now)
    store.mutate(
      'activity.add',
      {
        entry: {
          at: now,
          text: deniedLine,
          sessionId,
          severity: 'block',
        },
      },
      now,
    )
    // §24: a denial takes over the board's flash zone and the notifications panel.
    // queueNotice's (kind, relatedSessionId) dedup collapses rapid repeat denials
    // from the same session; newest wins.
    toDashboard(
      store,
      {
        id: input.newId(),
        kind: 'overlap_denied',
        severity: 'block',
        message: deniedLine,
        relatedSessionId: sessionId,
        relatedPaths: [path],
        at: now,
      },
      now,
    )
    return {
      decision: 'deny',
      // An overlap recorded for an EARLIER path in this same input must still reach
      // adjudication even though a later path denied: dropping it here left the pair
      // permanently unjudged — the recorded entry suppressed every future first-overlap
      // signal while no verdict could ever arm. Unreachable from today's hooks (one path
      // per edit) and cheap to make impossible.
      ...(overlapFirst !== undefined ? { overlapFirst } : {}),
      reason:
        escalated === 'strict'
          ? denialReason({
              path,
              holder,
              lease: blocker,
              freeSiblings: freeSiblings(state, repoTree, path, now),
              openTasks: openUnassignedTasks(state, now, requesterTask?.area ?? null),
              lastEditAt,
            })
          : escalatedDenialReason({
              path,
              holder,
              lease: blocker,
              evidence:
                escalated === 'verdict'
                  ? { kind: 'verdict' }
                  : { kind: 'heat', conflictAt: heatAt as number, liveBranch: state.repo.liveBranch },
            }),
      blockedBy: holder.id,
    }
  }

  // Grant (create or refresh) the session's lease over every path it is not merely
  // overlapping; a run of purely-contested paths still counts as working.
  const granted = contested.size === 0 ? paths : paths.filter((p) => !contested.has(p))
  if (granted.length > 0) {
    ensureLease(store, session, granted, session.lastPrompt, now, input.newId())
  }
  if (session.health.state !== 'working') {
    store.mutate('session.health', { sessionId, state: 'working' }, now)
  }
  return { decision: 'allow', ...(overlapFirst !== undefined ? { overlapFirst } : {}) }
}
