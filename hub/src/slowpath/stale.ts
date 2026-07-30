// Stale-context detection (spec §13). Runs after every sync/revert. Deterministic first:
// changed files ∩ contracts-whose-definer-changed, cross-referenced against each active
// session's consumed contracts (via its task's suggestedPaths) and an intent keyword
// match. The model pass is ONLY fuzzy intent-to-contract matching for sessions the graph
// could not resolve; with no provider the graph findings alone ship. Severity scales:
// one touched contract → warn; two or more, or a revert of built-on code → an auto-resync
// advisory notice plus membership in flaggedSessions, so the caller can trigger
// pause-and-resync (§9).

import type { Contract, SyncEvent } from '../types.ts'
import { activeSessions } from '../sessions.ts'
import { toSession } from '../routing.ts'
import { staleContext } from '../messages.ts'
import { heldPathsOf, sessionIntent, type SlowPathDeps } from './queue.ts'
import { resyncAdvisory, staleContractDetail } from './strings.ts'

export type StaleCheckPayload = { syncEventId: string }
export type StaleCheckResult = { flaggedSessions: string[] }

const FUZZY_SYSTEM =
  'Contracts changed by a code sync follow, plus sessions whose relation to them is unresolved. Identify ' +
  'sessions whose recorded intent depends on one of the changed contracts. Respond with JSON only: ' +
  '{"matches":[{"sessionId":"<id>","contractName":"<name>"}]}. The array is empty when none apply.'

export async function runStaleCheck(deps: SlowPathDeps, payload: StaleCheckPayload): Promise<StaleCheckResult> {
  const { store } = deps
  const state = store.state
  const event = state.syncLog.find((e) => e.id === payload.syncEventId)
  if (!event) return { flaggedSessions: [] }

  const changedFiles = new Set(event.files)
  const changedContracts = Object.values(state.contracts).filter((c) => changedFiles.has(c.definedIn))
  if (changedContracts.length === 0) return { flaggedSessions: [] }

  const flaggedSessions: string[] = []
  const unresolved: { id: string; human: string; intent: string }[] = []

  for (const session of activeSessions(state)) {
    if (session.id === event.sessionId) continue
    const now = deps.now()
    const intent = sessionIntent(state, session.id, now)
    const task = session.currentTaskId ? state.tasks[session.currentTaskId] : undefined
    // Held paths per §13: a live lease on a consumer file is the strongest signal a
    // session builds on the contract — task-less sessions (or tasks whose suggested
    // paths omit the file) are still covered. heldPathsOf excludes expired leases.
    const held = heldPathsOf(state, session.id, now)
    const consumes = (c: Contract) => task?.suggestedPaths.some((p) => c.consumedBy.includes(p)) ?? false
    const holds = (c: Contract) => held.some((p) => c.consumedBy.includes(p))
    const mentions = (c: Contract) => intent !== '' && intent.toLowerCase().includes(c.name.toLowerCase())
    const hits = changedContracts.filter((c) => consumes(c) || holds(c) || mentions(c))

    for (const contract of hits) queueStaleNotice(deps, event, session.id, contract)

    if (hits.length >= 2 || (event.kind === 'revert' && hits.length > 0)) {
      flaggedSessions.push(session.id)
      const at = deps.now()
      toSession(
        store,
        session.id,
        {
          id: deps.newId(),
          kind: 'info',
          severity: 'warn',
          message: resyncAdvisory({ count: hits.length, eventKind: event.kind }),
          relatedSessionId: event.sessionId,
          at,
        },
        at,
      )
    }

    if (hits.length === 0 && intent !== '') unresolved.push({ id: session.id, human: session.humanName, intent })
  }

  if (unresolved.length > 0) {
    const result = await deps.askJson<{ matches: { sessionId: string; contractName: string }[] }>({
      system: FUZZY_SYSTEM,
      prompt: JSON.stringify({
        changedContracts: changedContracts.map((c) => ({ name: c.name, kind: c.kind, definedIn: c.definedIn })),
        sessions: unresolved,
      }),
    })
    if (result && Array.isArray(result.matches)) {
      for (const match of result.matches) {
        if (!unresolved.some((u) => u.id === match.sessionId)) continue
        const contract = changedContracts.find((c) => c.name === match.contractName)
        if (!contract) continue
        queueStaleNotice(deps, event, match.sessionId, contract)
      }
    }
  }

  return { flaggedSessions }
}

function queueStaleNotice(deps: SlowPathDeps, event: SyncEvent, sessionId: string, contract: Contract): void {
  const at = deps.now()
  toSession(
    deps.store,
    sessionId,
    {
      id: deps.newId(),
      kind: 'stale_context',
      severity: 'warn',
      message: staleContext({
        changedFile: contract.definedIn,
        contract,
        detail: staleContractDetail(contract),
        secondsAgo: Math.max(0, Math.round((at - event.at) / 1000)),
      }),
      relatedSessionId: event.sessionId,
      contractName: contract.name,
      relatedPaths: [contract.definedIn],
      at,
    },
    at,
  )
}
