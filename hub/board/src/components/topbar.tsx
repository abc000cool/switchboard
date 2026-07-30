// The top rail: what repo this is, the live build status (spec §24), the population of
// the graph, and the panel toggles that let the map go full-bleed for a demo.
//
// One line, never two — the panels below it are positioned against a fixed rail height.
// Everything on it is therefore nowrap and unshrinkable, and the pieces carry a priority
// class so the stylesheet can drop the least useful ones as the viewport narrows instead
// of letting them clip or collide. `prio-3` goes first, then `prio-2`; the brand, the
// build status and the panel toggles survive to the narrowest supported width.

import type { BoardSnapshot } from '../model.ts'
import type { Graph } from '../graph.ts'

export type PanelKey = 'feed' | 'notices' | 'contracts' | 'legend'

const PANEL_LABELS: Record<PanelKey, string> = {
  feed: 'activity',
  notices: 'notices',
  contracts: 'contracts',
  legend: 'legend',
}

export function TopBar({
  snapshot,
  graph,
  open,
  onToggle,
  onAllOff,
}: {
  snapshot: BoardSnapshot
  graph: Graph
  open: ReadonlySet<PanelKey>
  onToggle: (key: PanelKey) => void
  onAllOff: () => void
}) {
  const counts = { session: 0, task: 0, contract: 0, path: 0 }
  for (const n of graph.nodes) counts[n.kind] += 1
  const live = Object.values(snapshot.sessions).filter((s) => s.status === 'active').length

  return (
    <header className="topbar">
      <div className="topbar-left">
        <span className="brand">switchboard</span>
        <span className="repo mono prio-2">{snapshot.repo.name}</span>
        <span className="repo mono dimmed prio-3">{snapshot.repo.liveBranch}</span>
        <span className={`chip build-${snapshot.buildStatus}`}>build: {snapshot.buildStatus}</span>
      </div>
      <div className="topbar-mid">
        <span className="count">
          <b>{live}</b>/{counts.session} active
        </span>
        <span className="count">
          <b>{counts.task}</b> tasks
        </span>
        <span className="count prio-2">
          <b>{counts.contract}</b> contracts
        </span>
        <span className="count prio-3">
          <b>{counts.path}</b> paths
        </span>
        <span className="count prio-3">
          rev <b>{snapshot.rev}</b>
        </span>
      </div>
      <div className="topbar-right">
        {(Object.keys(PANEL_LABELS) as PanelKey[]).map((key) => (
          <button
            key={key}
            className={`toggle${open.has(key) ? ' on' : ''}${key === 'legend' ? ' prio-2' : ''}`}
            onClick={() => onToggle(key)}
            title={`${open.has(key) ? 'collapse' : 'expand'} the ${PANEL_LABELS[key]} panel`}
          >
            {PANEL_LABELS[key]}
          </button>
        ))}
        <button
          className="toggle prio-3"
          onClick={onAllOff}
          title="collapse every panel — the graph goes full-bleed"
        >
          full-bleed
        </button>
      </div>
    </header>
  )
}
