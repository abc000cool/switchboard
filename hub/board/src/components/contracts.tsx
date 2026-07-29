// Contract panel (spec §24): every registered contract with kind, version,
// lifecycle chip (proposed pulses so a live negotiation is visible to the room)
// and where it is defined.

import type { BoardSnapshot } from '../model.ts'

export function ContractPanel({ snapshot }: { snapshot: BoardSnapshot }) {
  const contracts = Object.values(snapshot.contracts).sort((a, b) => a.name.localeCompare(b.name))
  return (
    <div className="panel contracts">
      <div className="panel-title">
        contracts
        <span className="chip accent2">{contracts.length}</span>
      </div>
      {contracts.length === 0 && <div className="empty">No contracts registered.</div>}
      {contracts.map((c) => (
        <div className="contract-row" key={c.id}>
          <div className="contract-name">
            {c.name}
            <span className="ver">v{c.version}</span>
            <span className={`lifecycle ${c.lifecycle}`}>{c.lifecycle}</span>
          </div>
          <div className="contract-meta" title={c.definedIn}>
            {c.kind} · {c.definedIn}
          </div>
        </div>
      ))}
    </div>
  )
}
