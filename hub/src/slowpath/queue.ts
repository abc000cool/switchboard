// In-process slow-path job queue (spec §2 slow path; ARCHITECTURE §2, §8). Jobs drain
// serially in FIFO order — one model call in flight at a time — and results land as
// pending notices delivered on the relevant session's next hook. Nothing here ever
// blocks a hook response, and nothing here is allowed to die: a handler throw is
// contained per-job, unknown kinds are logged to activity, and every handler is fully
// functional with provider 'none' via its deterministic fallback.

import { createHash } from 'node:crypto'
import type { HubState } from '../types.ts'
import type { Store } from '../state.ts'
import { isHeld, ownLease } from '../leases.ts'
import { requestResync } from '../sessions.ts'
import type { AskFn, AskJsonFn } from '../model/ask.ts'
import { runAdjudication, type AdjudicatePayload } from './adjudicate.ts'
import { runSemanticSweep } from './semantic.ts'
import { runStaleCheck, type StaleCheckPayload } from './stale.ts'
import { runHandoff, type HandoffPayload } from './handoff.ts'
import { runCompaction, type CompactPayload } from './compaction.ts'
import { runIntegrationCheck, type IntegrationPayload } from './integration.ts'
import { runContextPack, type ContextPackPayload } from './context-pack.ts'

export type SlowJob = { kind: string; payload?: unknown }

export type SlowPathDeps = {
  store: Store
  newId: () => string
  /** Clock source. Handlers read timestamps from here and pass them into mutations;
   *  mutators themselves never read clocks (replay safety). */
  now: () => number
  ask: AskFn
  askJson: AskJsonFn
  /** Hub-side clone path; carried for handlers that need to read the tree. */
  repoDir: string
}

export type SlowPath = {
  enqueue: (job: SlowJob) => void
  /** Resolves once every job queued so far has been processed. */
  idle: () => Promise<void>
  stop: () => void
}

export function createSlowPath(deps: SlowPathDeps): SlowPath {
  const queue: SlowJob[] = []
  let running = false
  let stopped = false
  let drainPromise: Promise<void> = Promise.resolve()

  async function drain(): Promise<void> {
    while (queue.length > 0 && !stopped) {
      const job = queue.shift() as SlowJob
      try {
        await dispatch(deps, job)
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err)
        const at = deps.now()
        deps.store.mutate(
          'activity.add',
          { entry: { at, text: `Slow path job ${job.kind} failed and was dropped: ${detail}`, severity: 'warn' } },
          at,
        )
      }
    }
    running = false
  }

  return {
    enqueue(job) {
      if (stopped) return
      queue.push(job)
      if (!running) {
        running = true
        drainPromise = drain()
      }
    },
    async idle() {
      while (running) await drainPromise
    },
    stop() {
      stopped = true
      queue.length = 0
    },
  }
}

async function dispatch(deps: SlowPathDeps, job: SlowJob): Promise<void> {
  switch (job.kind) {
    case 'adjudicate':
      return runAdjudication(deps, job.payload as AdjudicatePayload)
    case 'semantic_sweep':
      return runSemanticSweep(deps)
    case 'stale_check':
    case 'stale_context': {
      // 'stale_context' is the name the sync engine enqueues under. §13 severity
      // scaling: a heavily-invalidated session gets pause-and-resync advised, which
      // is only real once the pull advisory is set — the queued advisory notice
      // alone changes no hook response.
      const { flaggedSessions } = await runStaleCheck(deps, job.payload as StaleCheckPayload)
      for (const sessionId of flaggedSessions) requestResync(deps.store, sessionId, deps.now())
      return
    }
    case 'handoff':
      return runHandoff(deps, job.payload as HandoffPayload)
    case 'compact':
      return runCompaction(deps, job.payload as CompactPayload)
    case 'integration_check':
      return runIntegrationCheck(deps, job.payload as IntegrationPayload)
    case 'context_pack':
      return runContextPack(deps, job.payload as ContextPackPayload)
    default: {
      const at = deps.now()
      deps.store.mutate(
        'activity.add',
        {
          entry: {
            at,
            text: `Slow path received unknown job kind "${job.kind}"; the job was skipped.`,
            severity: 'info',
          },
        },
        at,
      )
    }
  }
}

// ---- Shared lookups for the slow-path handlers ----

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

/** A session's working intent: its held lease's intent, else its last prompt. */
export function sessionIntent(state: HubState, sessionId: string, now: number): string {
  const lease = ownLease(state, sessionId, now)
  const session = state.sessions[sessionId]
  return (lease?.intent || session?.lastPrompt || '').trim()
}

export function heldPathsOf(state: HubState, sessionId: string, now: number): string[] {
  const out: string[] = []
  for (const lease of Object.values(state.leases)) {
    if (lease.sessionId !== sessionId || !isHeld(lease, now)) continue
    out.push(...lease.paths)
  }
  return out
}
