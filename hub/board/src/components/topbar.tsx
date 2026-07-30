// The top rail: what repo this is, the live build status (spec §24), the population of
// the graph, and the panel toggles that let the map go full-bleed for a demo.

import type { BoardSnapshot } from '../model.ts'
import type { Graph } from '../graph.ts'

export type PanelKey = 'feed' | 'notices' | 'contracts' | 'legend'

const PANEL_LABELS: Record<PanelKey, string> = {
  feed: 'activity',
  notices: 'notifications',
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
        <span className="repo mono">{snapshot.repo.name}</span>
        <span className="repo mono dimmed">{snapshot.repo.liveBranch}</span>
        <span className={`chip build-${snapshot.buildStatus}`}>build: {snapshot.buildStatus}</span>
      </div>
      <div className="topbar-mid">
        <span className="count">
          <b>{live}</b>/{counts.session} sessions active
        </span>
        <span className="count">
          <b>{counts.task}</b> tasks
        </span>
        <span className="count">
          <b>{counts.contract}</b> contracts
        </span>
        <span className="count">
          <b>{counts.path}</b> paths
        </span>
        <span className="count">
          rev <b>{snapshot.rev}</b>
        </span>
      </div>
      <div className="topbar-right">
        {(Object.keys(PANEL_LABELS) as PanelKey[]).map((key) => (
          <button
            key={key}
            className={`toggle${open.has(key) ? ' on' : ''}`}
            onClick={() => onToggle(key)}
            title={`${open.has(key) ? 'collapse' : 'expand'} the ${PANEL_LABELS[key]} panel`}
          >
            {PANEL_LABELS[key]}
          </button>
        ))}
        <button className="toggle" onClick={onAllOff} title="collapse every panel — the graph goes full-bleed">
          full-bleed
        </button>
      </div>
    </header>
  )
}
