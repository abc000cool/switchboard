// Contract graph reconciliation: the parser's fresh view of the repo merged with the
// negotiation state the lifecycle machinery is holding open. A re-parse never resets a
// negotiation (spec §10) — code appearing or disappearing is orthogonal to agreement.

import type { Contract, HubState } from '../types.ts'
import type { Store } from '../state.ts'
import { parseContracts } from './parser.ts'

/**
 * Re-parse the repo and replace the registry, preserving lifecycle fields of every
 * contract the hub already knows: a `proposed` contract keeps its proposal (shape,
 * window, parties) across re-parses; agreed/implemented contracts keep their version
 * history. Brand-new contracts arrive `implemented`. Disappeared contracts are dropped
 * unless `proposed` — a proposal ahead of code is the handshake's whole point.
 */
export function refreshContracts(store: Store, repoDir: string, tree: string[], now: number): Contract[] {
  const parsed = parseContracts(repoDir, tree)
  const prev = store.state.contracts
  const next: Record<string, Contract> = {}
  for (const c of parsed) {
    const existing = prev[c.id]
    next[c.id] = existing
      ? {
          ...c,
          version: existing.version,
          lastChangedBy: existing.lastChangedBy,
          lifecycle: existing.lifecycle,
          proposedShape: existing.proposedShape,
          settlesAt: existing.settlesAt,
          parties: existing.parties,
        }
      : c
  }
  for (const existing of Object.values(prev)) {
    if (!next[existing.id] && existing.lifecycle === 'proposed') next[existing.id] = existing
  }
  store.mutate('contract.replaceAll', { contracts: next }, now)
  return Object.values(next)
}

/** Contracts whose defining file is among `files`. */
export function contractsTouchedBy(state: HubState, files: string[]): Contract[] {
  const set = new Set(files)
  return Object.values(state.contracts).filter((c) => set.has(c.definedIn))
}
