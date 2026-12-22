// The conductor: when constructed (--conductor on) and not paused, the hub dispatches
// open, unblocked tasks to sessions that reach a turn boundary with nothing in flight.
// Dispatch is one queued prompt through the SAME attributed channel operators use
// (prompts.ts queuePrompt, operator 'conductor'), delivered by the Stop hook exactly
// like an operator's words. The conductor is advisory intelligence, not control flow:
// it reads state and enqueues — no network, no git, no model — and the call site in
// http/hooks.ts wraps it so a conductor error can never touch a hook response.

import type { Store } from './state.ts'
import type { Task } from './types.ts'
import { ownLease } from './leases.ts'
import { queuePrompt } from './prompts.ts'
import { hasPromptChannel } from './sessions.ts'
import { oneLine } from './sanitize.ts'

export type ConductorStatus = 'off' | 'running' | 'paused'

export type ConductorDeps = {
  store: Store
  now: () => number
  newId: () => string
}

export type Conductor = {
  /** Turn boundary: decide and (at most once) enqueue a dispatch for this session. */
  onStop(sessionId: string, at: number): void
  /** Control tier pause/resume; `operator` is the verified name, for attribution. */
  setEnabled(enabled: boolean, operator: string): { ok: true } | { ok: false; error: string }
  status(): ConductorStatus
}

/**
 * The dispatched words. A suggestion stated as one — the prompt names the MCP tools by
 * name and says outright that no human sent it; the relay line (messages.ts
 * operatorPromptRelay) prefixes "The conductor suggests:" on top.
 */
function dispatchText(task: Task): string {
  const suggested = task.suggestedPaths.length > 0 ? ` Suggested paths: ${task.suggestedPaths.join(', ')}.` : ''
  // One line: the title and the paths are a peer's words inside a prompt that is delivered
  // verbatim (sanitize.ts oneLine).
  return oneLine(
    `Task ${task.id} is open and unblocked: ${task.title}.${suggested} Claim it over MCP (hub_claim_task), ` +
      `do the work, then release with hub_release_scope. If you are mid-something, finish that first — ` +
      `this is the room's task queue speaking, not a human operator.`,
  )
}

/** T-<n> ids compare by n; anything else falls back to numeric-aware string order. */
export function taskIdOrder(a: string, b: string): number {
  const na = /^T-(\d+)$/.exec(a)
  const nb = /^T-(\d+)$/.exec(b)
  if (na && nb) return Number(na[1]) - Number(nb[1])
  return a.localeCompare(b, 'en', { numeric: true })
}

export function createConductor(deps: ConductorDeps): Conductor {
  const { store, now, newId } = deps

  // Construction is the flag's opt-in. The first construction EVER seeds the room
  // enabled; afterwards the replayed value stands, so a pause SURVIVES a restart —
  // the control toggle is a pause switch, not a second opt-in a reboot re-arms.
  if (!store.state.conductor.configured) {
    const at = now()
    store.mutate('conductor.set', { configured: true, enabled: true, by: '--conductor', at }, at)
  }

  // Failure posture: the first internal fault is logged, later ones stay quiet (a
  // broken conductor must not turn the hub log into a per-Stop stack-trace feed), and
  // every fault leaves the Stop response exactly as if no conductor existed — the seam
  // in http/hooks.ts catches too, so that guarantee holds twice over.
  let faultLogged = false

  // The per-Stop decision. Runs on EVERY Stop of every session, so it is pure state
  // reads plus at most one enqueue: one pass over prompts, one over leases, one over
  // tasks — no sorting, no intermediate lists.
  function dispatch(sessionId: string, at: number): void {
    const state = store.state
    if (!state.conductor.enabled) return
    const session = state.sessions[sessionId]
    if (!session) return
    // Dispatch is a prompt: a session whose harness cannot render one gets none.
    // (queuePrompt would refuse anyway — returning here skips the whole scan.)
    if (!hasPromptChannel(session)) return
    // Operator words outrank the conductor: a session with ANY undelivered prompt gets
    // nothing stacked behind or in front of a human's instruction.
    for (const p of state.prompts) if (p.sessionId === sessionId && !p.delivered) return
    // A held lease is work in flight even without a claimed task (implicit first-edit
    // leases) — the session is mid-something, and the prompt says to finish that first.
    if (ownLease(state, sessionId, at) !== null) return

    let pick: Task | null = null
    for (const task of Object.values(state.tasks)) {
      // The session's own claim is the strongest in-flight signal; seeing one ends the
      // whole decision, not just this candidate.
      if (task.status === 'in_progress' && task.claimedBy === sessionId) return
      if (task.status !== 'open' || task.claimedBy !== null) continue
      // Smallest id wins — stable, explainable ordering; a standing smaller pick also
      // spares the larger candidate its dependency scan. Numeric-aware: the hub pads
      // ids to two digits, so plain string order would put T-100 before T-99.
      if (pick && taskIdOrder(pick.id, task.id) <= 0) continue
      // The dependsOn gate, claim-time semantics (tasks.ts validateClaim): a dep that
      // is missing from the board counts as unmet, not as satisfied.
      let blocked = false
      for (const id of task.dependsOn) {
        if (state.tasks[id]?.status !== 'done') {
          blocked = true
          break
        }
      }
      if (blocked) continue
      // Never re-spam a task an agent is presumably acting on: a standing dispatch
      // suppresses until the session it went to has ended (gone, or pruned entirely).
      const record = state.dispatches[task.id]
      if (record) {
        const target = state.sessions[record.sessionId]
        if (target && target.status !== 'gone') continue
      }
      pick = task
    }
    if (!pick) return

    // queuePrompt owns the enqueue rules (unregistered/gone sessions, caps); a refusal
    // is not an error — the task simply stays eligible for a later boundary.
    const queued = queuePrompt(store, {
      sessionId,
      text: dispatchText(pick),
      taskId: pick.id,
      operator: 'conductor',
      at,
      newId,
    })
    if (!queued.ok) return
    // One feed line per dispatch, and queuePrompt already writes it (its activity text
    // special-cases the conductor) — a second entry here would say the same thing twice.
    store.mutate('conductor.dispatch', { taskId: pick.id, sessionId, at }, at)
  }

  return {
    onStop(sessionId: string, at: number): void {
      try {
        dispatch(sessionId, at)
      } catch (err) {
        if (!faultLogged) {
          faultLogged = true
          console.error('[hub] conductor: dispatch failed (advisory only — hooks are unaffected):', err)
        }
      }
    },
    setEnabled(enabled: boolean, operator: string): { ok: true } | { ok: false; error: string } {
      const at = now()
      store.mutate('conductor.set', { enabled, by: operator, at }, at)
      store.mutate(
        'activity.add',
        {
          entry: {
            at,
            text: enabled
              ? `Operator ${operator} resumed the conductor: open, unblocked tasks dispatch at turn boundaries again.`
              : `Operator ${operator} paused the conductor: open tasks stay on the board until an operator resumes it.`,
            severity: 'info',
          },
        },
        at,
      )
      return { ok: true }
    },
    status(): ConductorStatus {
      return store.state.conductor.enabled ? 'running' : 'paused'
    },
  }
}
