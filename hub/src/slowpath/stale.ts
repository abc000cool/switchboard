// Stale-context detection (spec §13). Runs after every sync/revert. Deterministic first:
// contracts in the merge's files WHOSE OWN DECLARATION MOVED (per the shape book),
// cross-referenced against each active session's consumed contracts (via its task's
// suggestedPaths), held leases, and an intent keyword match. All of a session's hits for
// one sync event coalesce into ONE notice — trial 4 measured per-contract, file-based
// notices as the dominant notice category (8 of 26), most of them about contracts that
// merely shared a file with the change. The model pass is ONLY fuzzy intent-to-contract
// matching for sessions the graph could not resolve, and emits the same coalesced shape;
// with no provider the graph findings alone ship. Severity scales unchanged: one hit
// contract → warn; two or more, or a revert of built-on code → an auto-resync advisory
// notice plus membership in flaggedSessions, so the caller can trigger
// pause-and-resync (§9).

import type { Contract, SyncEvent } from '../types.ts'
import type { Store } from '../state.ts'
import { activeSessions } from '../sessions.ts'
import { toSession } from '../routing.ts'
import { staleContext } from '../messages.ts'
import { contractShape, parsedMoved, shapeMoved } from '../contracts/registry.ts'
import { heldPathsOf, sessionIntent, type SlowPathDeps } from './queue.ts'
import { resyncAdvisory, staleContractDetail } from './strings.ts'

export type StaleCheckPayload = { syncEventId: string }
export type StaleCheckResult = { flaggedSessions: string[] }

const FUZZY_SYSTEM =
  'Contracts changed by a code sync follow, plus sessions whose relation to them is unresolved. Identify ' +
  'sessions whose recorded intent depends on one of the changed contracts. Respond with JSON only: ' +
  '{"matches":[{"sessionId":"<id>","contractName":"<name>"}]}. The array is empty when none apply.'

/**
 * The contracts this sync event actually changed: co-located in the merged files AND
 * their own declaration moved, per the shape book (registry.ts, read-only here).
 * refreshContracts runs before this check on every green sync (index.ts doSync), so the
 * book's shapes are the post-merge truth when this reads them. The dogfood run measured
 * the file-based set as the amplifier: one field added to one type in a six-type file
 * implicated all six, five of which had not changed shape.
 *
 * shapeMoved is "unstated change" semantics, not "this parse touched it": a change
 * announced via a §12 drift notice before the merge lands reads unmoved (the room was
 * already told), and an unannounced change stays moved across later unrelated merges
 * to the same file (it errs toward notifying; §17 newest-wins dedup absorbs repeats).
 *
 * A revert keeps the file-based set: a revert moves shapes BACK, so after its re-parse
 * shapeMoved is false for exactly the contracts whose on-disk truth just changed under
 * every session that built on the reverted work. The file list is the honest signal
 * there, and §13 already treats a revert as the severe case.
 *
 * Unbaselined fallback: on a hub whose repo has not been parsed yet (fresh hub, or a
 * WAL replay ahead of the first parse) the book holds no shapes — contractShape is ''
 * for every touched contract — and shapeMoved would silently filter everything out.
 * The file-based set is the honest answer until a baseline exists.
 */
function movedContracts(store: Store, event: SyncEvent, touched: Contract[]): Contract[] {
  if (event.kind === 'revert') return touched
  if (touched.every((c) => contractShape(store, c.id) === '')) return touched
  // Either signal counts. shapeMoved is "unstated change" (survives unrelated parses,
  // dedups what the room already heard); parsedMoved is "THIS parse changed it", which
  // catches the two shapes shapeMoved cannot: a change announced via drift before the
  // merge, and a merge that RESTORES the stated shape — a hand revert landing as an
  // ordinary merge, invalidating exactly the sessions that built on the middle state.
  // Confirmed by executed repro before this line existed.
  return touched.filter((c) => shapeMoved(store, c.id) || parsedMoved(store, c.id))
}

export async function runStaleCheck(deps: SlowPathDeps, payload: StaleCheckPayload): Promise<StaleCheckResult> {
  const { store } = deps
  const state = store.state
  const event = state.syncLog.find((e) => e.id === payload.syncEventId)
  if (!event) return { flaggedSessions: [] }

  const changedFiles = new Set(event.files)
  const touched = Object.values(state.contracts).filter((c) => changedFiles.has(c.definedIn))
  const changedContracts = movedContracts(store, event, touched)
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

    // One notice per (session, sync event), naming every hit contract — the dogfood
    // stream had a session reading six notices for one merge.
    queueStaleNotice(deps, event, session.id, hits)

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
      // Same coalesced shape as the deterministic pass: matches collect per session
      // first, then one notice names them all.
      const perSession = new Map<string, Contract[]>()
      for (const match of result.matches) {
        if (!unresolved.some((u) => u.id === match.sessionId)) continue
        const contract = changedContracts.find((c) => c.name === match.contractName)
        if (!contract) continue
        const hits = perSession.get(match.sessionId) ?? []
        if (!hits.includes(contract)) hits.push(contract)
        perSession.set(match.sessionId, hits)
      }
      for (const [sessionId, hits] of perSession) queueStaleNotice(deps, event, sessionId, hits)
    }
  }

  return { flaggedSessions }
}

/**
 * One coalesced stale_context notice for everything this sync event invalidated for
 * this session. contractName carries the FIRST hit only — the §17 newest-wins dedup key
 * and the board group on a single name — while the full hit list rides in the message
 * and relatedPaths. toSession mirrors the same single draft to the dashboard, so the
 * board also carries one line per (session, sync event).
 */
function queueStaleNotice(deps: SlowPathDeps, event: SyncEvent, sessionId: string, contracts: Contract[]): void {
  const [first] = contracts
  if (!first) return
  const at = deps.now()
  // Union with any undelivered stale notice this replacement would overwrite. The §17
  // newest-wins dedup keys on (kind, relatedSessionId, contractName), and a coalesced
  // notice puts several contracts behind ONE key — so a second sync event replacing the
  // first would silently destroy warnings about contracts only the first one named.
  // Confirmed by executed repro: sync E1 moves Item and Order, the victim drains
  // nothing, sync E2 moves Item alone — Order's invalidation vanished from the queue,
  // the MCP pull and the dashboard. Carrying the survivors into the replacement keeps
  // newest-wins for what it is for (literal repeats) without the destruction.
  const overwritten = deps.store.state.notices.find(
    (n) =>
      !n.delivered &&
      n.kind === 'stale_context' &&
      n.toSessionId === sessionId &&
      n.relatedSessionId === event.sessionId &&
      n.contractName === first.name,
  )
  if (overwritten) {
    for (const c of Object.values(deps.store.state.contracts)) {
      if (contracts.some((k) => k.id === c.id)) continue
      if (overwritten.relatedPaths?.includes(c.definedIn) && overwritten.message.includes(c.name)) contracts.push(c)
    }
  }
  const files = [...new Set(contracts.map((c) => c.definedIn))]
  toSession(
    deps.store,
    sessionId,
    {
      id: deps.newId(),
      kind: 'stale_context',
      severity: 'warn',
      message: staleContext({
        changedFiles: files,
        contracts,
        details: contracts.map(staleContractDetail),
        secondsAgo: Math.max(0, Math.round((at - event.at) / 1000)),
      }),
      relatedSessionId: event.sessionId,
      contractName: first.name,
      relatedPaths: files,
      at,
    },
    at,
  )
}
