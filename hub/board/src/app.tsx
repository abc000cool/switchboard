// Board SPA root. One EventSource carries rev-throttled snapshots; the graph and every
// panel render from the latest frame. Client state is exactly: connection bookkeeping,
// panel toggles, severity filter, the focused node, and the flash queue (spec §24).
// The camera and node pins live inside the graph surface.

import { useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { Notice, NoticeSeverity } from '../../src/types.ts'
import { boardKey, serverNow, fmtClock, useNow, type SnapshotFrame } from './model.ts'
import { buildGraph } from './graph.ts'
import { GraphSurface } from './components/graph.tsx'
import { TopBar, type PanelKey } from './components/topbar.tsx'
import { Legend } from './components/legend.tsx'
import { ContractPanel } from './components/contracts.tsx'
import { ActivityFeed } from './components/feed.tsx'
import { NotificationsPanel } from './components/notifications.tsx'
import { FlashZone } from './components/flash.tsx'

const FLASH_KINDS = new Set<Notice['kind']>(['overlap_denied', 'semantic_conflict', 'contract_proposed'])
const FLASH_MS = 3000
const DEFAULT_PANELS: PanelKey[] = ['feed', 'notices', 'contracts']

function App() {
  const [frame, setFrame] = useState<SnapshotFrame | null>(null)
  const [receivedAt, setReceivedAt] = useState(0)
  const [unreachableSince, setUnreachableSince] = useState<number | null>(null)
  const [flashes, setFlashes] = useState<Notice[]>([])
  const seenFlashIds = useRef<Set<string> | null>(null)
  const [sevFilter, setSevFilter] = useState<ReadonlySet<NoticeSeverity>>(new Set(['block', 'warn', 'info']))
  const [focusNodeId, setFocusNodeId] = useState<string | null>(null)
  const [panels, setPanels] = useState<ReadonlySet<PanelKey>>(new Set(DEFAULT_PANELS))

  useEffect(() => {
    // EventSource reconnects on its own after a drop; the banner stays up until the
    // next frame lands, so an unreachable hub is never mistaken for a quiet one.
    const es = new EventSource(`/v1/board/stream?k=${encodeURIComponent(boardKey())}`)
    es.addEventListener('snapshot', (ev) => {
      const next = JSON.parse((ev as MessageEvent<string>).data) as SnapshotFrame
      setUnreachableSince(null)
      setReceivedAt(Date.now())
      setFrame(next)

      const flashable = next.snapshot.notices.filter(
        (n) => n.toSessionId === 'dashboard' && FLASH_KINDS.has(n.kind),
      )
      if (seenFlashIds.current === null) {
        // First frame is history, not news: seed the seen set without flashing.
        seenFlashIds.current = new Set(flashable.map((n) => n.id))
      } else {
        const seen = seenFlashIds.current
        const fresh = flashable.filter((n) => !seen.has(n.id))
        for (const n of fresh) seen.add(n.id)
        if (fresh.length > 0) setFlashes((q) => [...q, ...fresh])
      }
    })
    es.onerror = () => setUnreachableSince((cur) => cur ?? Date.now())
    return () => es.close()
  }, [])

  const currentFlashId = flashes[0]?.id
  useEffect(() => {
    if (currentFlashId === undefined) return
    const t = window.setTimeout(() => setFlashes((q) => q.slice(1)), FLASH_MS)
    return () => window.clearTimeout(t)
  }, [currentFlashId])

  const now = useNow()
  const nowSrv = frame ? serverNow(frame, receivedAt, now) : now
  const snapshot = frame?.snapshot ?? null
  const graph = useMemo(() => (snapshot ? buildGraph(snapshot, nowSrv) : { nodes: [], edges: [] }), [snapshot, nowSrv])

  if (!frame || !snapshot) {
    return (
      <div className="boot">
        {unreachableSince === null
          ? 'connecting to hub…'
          : `hub unreachable since ${fmtClock(unreachableSince)}`}
      </div>
    )
  }

  const togglePanel = (key: PanelKey): void =>
    setPanels((cur) => {
      const next = new Set(cur)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })

  const drillId = focusNodeId !== null && focusNodeId.startsWith('s:') ? focusNodeId.slice(2) : null

  return (
    <div className="board">
      <GraphSurface
        graph={graph}
        snapshot={snapshot}
        nowSrv={nowSrv}
        focusId={focusNodeId}
        onFocus={setFocusNodeId}
      />

      <TopBar
        snapshot={snapshot}
        graph={graph}
        open={panels}
        onToggle={togglePanel}
        onAllOff={() => setPanels(new Set())}
      />

      {unreachableSince !== null && (
        <div className="banner-down">hub unreachable since {fmtClock(unreachableSince)}</div>
      )}

      {panels.has('contracts') && <ContractPanel snapshot={snapshot} onFocusContract={setFocusNodeId} />}
      {panels.has('feed') && <ActivityFeed snapshot={snapshot} onFocusSession={setFocusNodeId} />}
      {panels.has('notices') && (
        <NotificationsPanel
          snapshot={snapshot}
          sevFilter={sevFilter}
          onToggleSev={(sev) =>
            setSevFilter((cur) => {
              const next = new Set(cur)
              if (next.has(sev)) next.delete(sev)
              else next.add(sev)
              return next
            })
          }
          drillId={drillId}
          onClearDrill={() => setFocusNodeId(null)}
        />
      )}
      {panels.has('legend') && <Legend />}

      <FlashZone notice={flashes[0] ?? null} />
    </div>
  )
}

const rootEl = document.getElementById('root')
if (rootEl) createRoot(rootEl).render(<App />)
