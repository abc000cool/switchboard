// The fast path (spec §2): synchronous, in-memory, no model, no disk, no awaits.
// Everything intelligent happens elsewhere; this file is deliberately dumb and instant.

import type { HubState, Task, TaskArea } from './types.ts'
import type { Store } from './state.ts'
import { activeLeases, ensureLease, findBlockingLease, freeSiblings, LEASE_TTL_MS } from './leases.ts'
import { recordDenial } from './denials.ts'
import { denialReason, deferReason } from './messages.ts'
import { toDashboard } from './routing.ts'

export type FastPathInput = {
  sessionId: string
  toolName: string
  paths: string[]
  now: number
  newId: () => string
}

export type FastPathResult = {
  decision: 'allow' | 'deny' | 'defer'
  reason?: string
  /** Session whose lease produced a deny/defer. This file stays pure and synchronous,
   *  so the collision is reported here and the hook endpoint enqueues the §2 slow-path
   *  adjudication job from it. */
  blockedBy?: string
}

/** Are these two tasks coupled — dependency edge either way, or linked through a contract? (§3 Tier 2) */
export function tasksCoupled(state: HubState, a: Task | null, b: Task | null): boolean {
  if (!a || !b) return false
  if (a.dependsOn.includes(b.id) || b.dependsOn.includes(a.id)) return true
  const touchesDefiner = (t: Task, definedIn: string) => t.suggestedPaths.includes(definedIn)
  const touchesConsumer = (t: Task, consumedBy: string[]) => t.suggestedPaths.some((p) => consumedBy.includes(p))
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
    const free = task.suggestedPaths.filter((p) => !leased.has(p)).length
    // A task suggesting no path at all is unblocked by construction, not blocked by all.
    if (task.suggestedPaths.length > 0 && free === 0) continue
    ranked.push({ task, rank: (free === task.suggestedPaths.length ? 0 : 2) + (task.area === area ? 0 : 1) })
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

    const deniedLine = `Denied: ${session.humanName}'s edit to ${path} — leased by ${holder.humanName}'s session.`
    // Part VIII open problem 3: every Tier-1 denial is logged with both intents so the
    // false-denial rate is measurable afterwards. The adjudication job this hook
    // enqueues attaches its verdict to this record (denials.ts attachVerdict).
    // The record is also the only trace that this session is waiting on the path: a
    // denial queues no deferred edit, so leases.ts reads the denial log when the
    // holder's lease ends and tells the denied session its path is free.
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
      reason: denialReason({
        path,
        holder,
        lease: blocker,
        freeSiblings: freeSiblings(state, repoTree, path, now),
        openTasks: openUnassignedTasks(state, now, requesterTask?.area ?? null),
        lastEditAt,
      }),
      blockedBy: holder.id,
    }
  }

  // No overlap anywhere: silent grant — create or refresh the session's lease.
  ensureLease(store, session, paths, session.lastPrompt, now, input.newId())
  if (session.health.state !== 'working') {
    store.mutate('session.health', { sessionId, state: 'working' }, now)
  }
  return { decision: 'allow' }
}
