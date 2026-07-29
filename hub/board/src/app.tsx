// Board SPA root. One EventSource carries rev-throttled snapshots; everything on
// screen renders from the latest frame. Client state is exactly: connection
// bookkeeping, severity filter, lane drill-down, and the flash queue (spec §24).

import { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { Notice, NoticeSeverity } from '../../src/types.ts'
import {
  boardKey,
  serverNow,
  sessionsSorted,
  fmtClock,
  useNow,
  type SnapshotFrame,
} from './model.ts'
import { Lanes } from './components/lanes.tsx'
import { TaskBoard } from './components/taskboard.tsx'
import { ContractPanel } from './components/contracts.tsx'
import { ActivityFeed } from './components/feed.tsx'
import { NotificationsPanel } from './components/notifications.tsx'
import { FlashZone } from './components/flash.tsx'

const FLASH_KINDS = new Set<Notice['kind']>(['overlap_denied', 'semantic_conflict', 'contract_proposed'])
const FLASH_MS = 3000

function App() {
  const [frame, setFrame] = useState<SnapshotFrame | null>(null)
  const [receivedAt, setReceivedAt] = useState(0)
  const [unreachableSince, setUnreachableSince] = useState<number | null>(null)
  const [flashes, setFlashes] = useState<Notice[]>([])
  const seenFlashIds = useRef<Set<string> | null>(null)
  const [sevFilter, setSevFilter] = useState<ReadonlySet<NoticeSeverity>>(new Set(['block', 'warn', 'info']))
  const [drillId, setDrillId] = useState<string | null>(null)

  useEffect(() => {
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

  if (!frame) {
    return (
      <div className="boot">
        {unreachableSince === null
          ? 'connecting to hub…'
          : `hub unreachable since ${fmtClock(unreachableSince)}`}
      </div>
    )
  }

  const snapshot = frame.snapshot
  const nowSrv = serverNow(frame, receivedAt, now)
  const sessions = sessionsSorted(snapshot)

  return (
    <div className="board">
      {unreachableSince !== null && (
        <div className="banner-down">hub unreachable since {fmtClock(unreachableSince)}</div>
      )}
      <Lanes
        snapshot={snapshot}
        sessions={sessions}
        nowSrv={nowSrv}
        drillId={drillId}
        onDrill={(id) => setDrillId((cur) => (cur === id ? null : id))}
      />
      <main className="center">
        <TaskBoard snapshot={snapshot} />
        <ContractPanel snapshot={snapshot} />
      </main>
      <ActivityFeed snapshot={snapshot} />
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
        onClearDrill={() => setDrillId(null)}
      />
      <FlashZone notice={flashes[0] ?? null} />
    </div>
  )
}

const rootEl = document.getElementById('root')
if (rootEl) createRoot(rootEl).render(<App />)
