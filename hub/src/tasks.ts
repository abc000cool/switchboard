// Task management (spec §25). Tasks carry suggestedPaths (pre-leased at claim so an
// agent's first edit is never its first contact with the hub), dependsOn edges that
// power defer-over-deny and handoff routing, and — once done — their handoff packet
// and micro-commit range.

import type { Session, Task, TaskArea } from './types.ts'
import type { Store } from './state.ts'
import { LEASE_TTL_MS, ownLease } from './leases.ts'
import { toSession } from './routing.ts'
import { taskReturnedToPool } from './messages.ts'
import { joinOpenProposals } from './contracts/lifecycle.ts'

export function createTask(
  store: Store,
  args: {
    id: string
    title: string
    area: TaskArea
    suggestedPaths?: string[]
    dependsOn?: string[]
  },
  now: number,
): Task {
  const task: Task = {
    id: args.id,
    title: args.title,
    area: args.area,
    suggestedPaths: args.suggestedPaths ?? [],
    dependsOn: (args.dependsOn ?? []).filter((d) => !!store.state.tasks[d]),
    status: 'open',
    claimedBy: null,
  }
  store.mutate('task.create', { task }, now)
  store.mutate(
    'activity.add',
    { entry: { at: now, text: `Task ${task.id} created: ${task.title} [${task.area}].`, severity: 'info' } },
    now,
  )
  return task
}

/** A task is claimable when open and every dependency is done. */
export function isClaimable(store: Store, task: Task): boolean {
  if (task.status !== 'open') return false
  return task.dependsOn.every((id) => store.state.tasks[id]?.status === 'done')
}

export type ClaimResult =
  | { ok: true; task: Task; preLeasedPaths: string[]; handoffPacket?: string }
  | { ok: false; state: 'not_found' | 'not_open' | 'blocked_by_dependencies' | 'paths_leased'; detail: string }

/**
 * Cheap claim validation, extracted so hub_claim_task can refuse BEFORE running the
 * task-boundary sync — a refused claim claims nothing (§5), so it must not
 * force-complete and publish the previous task. `assumeDone` names the caller's own
 * in-progress task, which the boundary sync completes first: its dependency edge
 * counts as satisfied here and claimTask re-checks it after the boundary lands.
 * Returns null when the claim can proceed.
 */
export function validateClaim(
  store: Store,
  sessionId: string,
  taskId: string,
  now: number,
  opts?: { assumeDone?: string },
): (ClaimResult & { ok: false }) | null {
  const state = store.state
  const task = state.tasks[taskId]
  const session = state.sessions[sessionId]
  if (!task || !session) return { ok: false, state: 'not_found', detail: `No task ${taskId} on the board.` }
  if (task.status !== 'open') {
    const holder = task.claimedBy ? state.sessions[task.claimedBy] : null
    return {
      ok: false,
      state: 'not_open',
      detail: `${task.id} is ${task.status}${holder ? `, claimed by ${holder.humanName}'s session` : ''}.`,
    }
  }
  const unmet = task.dependsOn.filter((id) => id !== opts?.assumeDone && state.tasks[id]?.status !== 'done')
  if (unmet.length > 0) {
    return {
      ok: false,
      state: 'blocked_by_dependencies',
      detail: `${task.id} depends on ${unmet.join(', ')}, which ${unmet.length === 1 ? 'is' : 'are'} not done.`,
    }
  }
  // Pre-leasing must not steal paths already held elsewhere.
  const conflicts: string[] = []
  for (const path of task.suggestedPaths) {
    for (const lease of Object.values(state.leases)) {
      if (lease.status === 'held' && lease.expiresAt > now && lease.sessionId !== sessionId && lease.paths.includes(path)) {
        conflicts.push(path)
      }
    }
  }
  if (conflicts.length > 0) {
    return {
      ok: false,
      state: 'paths_leased',
      detail: `Suggested paths for ${task.id} are currently leased: ${conflicts.join(', ')}.`,
    }
  }
  return null
}

/**
 * Claim a task for a session: validates dependencies, pre-leases suggestedPaths
 * (spec §1/§25), delivers any stored handoff packet from completed dependencies (§14).
 */
export function claimTask(
  store: Store,
  sessionId: string,
  taskId: string,
  now: number,
  newId: () => string,
): ClaimResult {
  const state = store.state
  const refusal = validateClaim(store, sessionId, taskId, now)
  if (refusal) return refusal
  const task = state.tasks[taskId] as Task
  const session = state.sessions[sessionId] as Session

  store.mutate('task.update', { taskId, patch: { status: 'in_progress', claimedBy: sessionId } }, now)
  store.mutate('session.task', { sessionId, taskId }, now)

  let preLeasedPaths: string[] = []
  if (task.suggestedPaths.length > 0) {
    const existing = ownLease(state, sessionId, now)
    if (existing) {
      store.mutate('lease.addPaths', { leaseId: existing.id, paths: task.suggestedPaths }, now)
      store.mutate('lease.refresh', { leaseId: existing.id, expiresAt: now + LEASE_TTL_MS }, now)
    } else {
      store.mutate(
        'lease.create',
        {
          lease: {
            id: newId(),
            sessionId,
            humanId: session.humanId,
            taskId,
            paths: [...task.suggestedPaths],
            status: 'held',
            grantedAt: now,
            expiresAt: now + LEASE_TTL_MS,
            intent: task.title,
            editCount: 0,
            deferredEdits: [],
          },
        },
        now,
      )
    }
    preLeasedPaths = [...task.suggestedPaths]
  }

  store.mutate(
    'activity.add',
    {
      entry: {
        at: now,
        text: `${session.humanName}'s session claimed ${task.id} (${task.title}).`,
        sessionId,
        severity: 'info',
      },
    },
    now,
  )

  // §11 late joiner: a claimed task touching an open proposal's definer or a
  // consumer makes this session a party mid-window, with the proposal notified.
  joinOpenProposals(store, { sessionId, paths: task.suggestedPaths, now, newId })

  // Dependencies' stored handoff packets arrive at claim time too (§14).
  const packets = task.dependsOn
    .map((id) => state.tasks[id]?.handoffPacket)
    .filter((p): p is string => !!p)
  const handoffPacket = packets.length > 0 ? packets.join('\n') : undefined
  if (handoffPacket) {
    toSession(
      store,
      sessionId,
      {
        id: newId(),
        kind: 'sequencing',
        severity: 'info',
        message: handoffPacket,
        at: now,
      },
      now,
    )
  }
  return { ok: true, task: state.tasks[taskId] as Task, preLeasedPaths, handoffPacket }
}

/** Return an in-progress task to the pool (disconnects, reverts, expiry). */
export function returnTaskToPool(store: Store, taskId: string, now: number, commitsPreserved: boolean): void {
  const task = store.state.tasks[taskId]
  if (!task) return
  if (task.claimedBy) {
    const session = store.state.sessions[task.claimedBy]
    if (session?.currentTaskId === taskId) {
      store.mutate('session.task', { sessionId: task.claimedBy, taskId: null }, now)
    }
  }
  store.mutate('task.update', { taskId, patch: { status: 'open', claimedBy: null } }, now)
  store.mutate(
    'activity.add',
    { entry: { at: now, text: taskReturnedToPool({ task, commitsPreserved }), severity: 'info' } },
    now,
  )
}
