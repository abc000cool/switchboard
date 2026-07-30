// Contract roster (spec §24): every registered contract with kind, version and
// lifecycle chip, so a live negotiation is readable as text as well as visible on the
// map. Clicking a row focuses that contract's node.

import { contractNodeId } from '../graph.ts'
import type { BoardSnapshot } from '../model.ts'

export function ContractPanel({
  snapshot,
  onFocusContract,
}: {
  snapshot: BoardSnapshot
  onFocusContract: (nodeId: string) => void
}) {
  const contracts = Object.values(snapshot.contracts).sort((a, b) => a.name.localeCompare(b.name))
  return (
    <div className="panel contracts float-panel">
      <div className="panel-title">
        contracts
        <span className="chip accent2">{contracts.length}</span>
      </div>
      <div className="contract-rows">
        {contracts.length === 0 && <div className="empty">No contracts registered.</div>}
        {contracts.map((c) => (
          <div className="contract-row" key={c.id} onClick={() => onFocusContract(contractNodeId(c.id))}>
            <div className="contract-name">
              {c.name}
              <span className="ver">v{c.version}</span>
              <span className={`lifecycle ${c.lifecycle}`}>{c.lifecycle}</span>
            </div>
            <div className="contract-meta mono" title={c.definedIn}>
              {c.kind} · {c.definedIn}
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}
