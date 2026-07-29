// Two-audience routing (spec §19). The dashboard gets everything; agents get only
// what is actionable for their current task. Relevance is a deterministic lookup
// over held paths, claimed tasks, dependency edges, and consumed contracts — no
// model call, ever.

import type { HubState, Notice, NoticeKind, NoticeSeverity } from './types.ts'
import type { Store } from './state.ts'
import { queueNotice } from './notices.ts'

export type NoticeDraft = {
  id: string
  kind: NoticeKind
  severity: NoticeSeverity
  message: string
  relatedSessionId?: string
  contractName?: string
  relatedPaths?: string[]
  at: number
}

function materialize(draft: NoticeDraft, toSessionId: string, suffix?: string): Notice {
  return {
    ...draft,
    id: suffix ? `${draft.id}-${suffix}` : draft.id,
    toSessionId,
    delivered: false,
  }
}

/** Every notice lands on the dashboard; that copy costs no agent context (§19). */
export function toDashboard(store: Store, draft: NoticeDraft, now: number): void {
  queueNotice(store, materialize(draft, 'dashboard'), now)
}

/** Target one session (plus the dashboard copy). */
export function toSession(store: Store, sessionId: string, draft: NoticeDraft, now: number): void {
  queueNotice(store, materialize(draft, sessionId), now)
  queueNotice(store, materialize(draft, 'dashboard', 'dash'), now)
}

/**
 * Broadcast to the room: expanded at creation into one notice per live session
 * (delivery bookkeeping is per-notice) plus the dashboard copy.
 */
export function toRoom(store: Store, draft: NoticeDraft, now: number, excludeSessionId?: string): void {
  for (const session of Object.values(store.state.sessions)) {
    if (session.status === 'gone') continue
    if (session.id === excludeSessionId) continue
    queueNotice(store, materialize(draft, session.id, session.id.slice(0, 8)), now)
  }
  queueNotice(store, materialize(draft, 'dashboard', 'dash'), now)
}

/** Sessions whose current work depends on `sessionId`'s work (dependency edges + shared contracts). */
export function dependentSessionIds(state: HubState, sessionId: string): string[] {
  const source = state.sessions[sessionId]
  if (!source) return []
  const sourceTaskId = source.currentTaskId
  const sourceLeasePaths = new Set(
    Object.values(state.leases)
      .filter((l) => l.sessionId === sessionId && l.status === 'held')
      .flatMap((l) => l.paths),
  )
  const out: string[] = []
  for (const other of Object.values(state.sessions)) {
    if (other.id === sessionId || other.status === 'gone') continue
    const otherTask = other.currentTaskId ? state.tasks[other.currentTaskId] : undefined
    if (sourceTaskId && otherTask?.dependsOn.includes(sourceTaskId)) {
      out.push(other.id)
      continue
    }
    // Contract link: source holds a definer path of a contract the other's task consumes.
    for (const contract of Object.values(state.contracts)) {
      if (!sourceLeasePaths.has(contract.definedIn)) continue
      if (otherTask?.suggestedPaths.some((p) => contract.consumedBy.includes(p))) {
        out.push(other.id)
        break
      }
    }
  }
  return out
}

/** Route to the sessions that depend on `sessionId` (plus the dashboard). Used for disconnects, reverts. */
export function routeToDependents(store: Store, sessionId: string, draft: NoticeDraft, now?: number): void {
  const at = now ?? draft.at
  for (const dep of dependentSessionIds(store.state, sessionId)) {
    queueNotice(store, materialize(draft, dep, dep.slice(0, 8)), at)
  }
  queueNotice(store, materialize(draft, 'dashboard', 'dash'), at)
}

/** Sessions currently holding or tasked with any of these paths. */
export function sessionsTouchingPaths(state: HubState, paths: string[]): string[] {
  const wanted = new Set(paths)
  const out = new Set<string>()
  for (const lease of Object.values(state.leases)) {
    if (lease.status !== 'held') continue
    if (lease.paths.some((p) => wanted.has(p))) out.add(lease.sessionId)
  }
  for (const session of Object.values(state.sessions)) {
    if (session.status === 'gone' || !session.currentTaskId) continue
    const task = state.tasks[session.currentTaskId]
    if (task?.suggestedPaths.some((p) => wanted.has(p))) out.add(session.id)
  }
  return [...out]
}

/** Sessions party to a contract: definer-path holders + consumer-path holders/taskees. */
export function sessionsOnContract(state: HubState, contractId: string): string[] {
  const contract = state.contracts[contractId]
  if (!contract) return []
  return sessionsTouchingPaths(state, [contract.definedIn, ...contract.consumedBy])
}
