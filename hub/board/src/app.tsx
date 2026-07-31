// Board SPA root. One EventSource carries rev-throttled snapshots; the graph and every
// panel render from the latest frame. Client state is exactly: connection bookkeeping,
// panel toggles, severity filter, the focused node, and the flash queue (spec §24).
// The camera and node pins live inside the graph surface.
//
// Panels float over the graph; they never take layout width from it. What they do take is
// *attention*, so the graph is told which strip of the viewport each open panel covers and
// fits itself into what is left. Below WIDE_PANELS_PX there is not enough room for both,
// so the board opens graph-first and the panels wait for a toggle.

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { Notice, NoticeSeverity } from '../../src/types.ts'
import { boardKey, fetchWhoami, fmtClock, opToken, serverNow, useNow, type SnapshotFrame } from './model.ts'
import { buildGraph, sessionNodeId } from './graph.ts'
import { GraphSurface, type Insets } from './components/graph.tsx'
import { TopBar, type PanelKey } from './components/topbar.tsx'
import { Legend } from './components/legend.tsx'
import { ContractPanel } from './components/contracts.tsx'
import { ActivityFeed } from './components/feed.tsx'
import { NotificationsPanel } from './components/notifications.tsx'
import { FlashZone } from './components/flash.tsx'
import { RoomLine } from './components/roomline.tsx'
import { SessionDrawer } from './components/drawer.tsx'
import { latestActivity, roomSummary } from './readouts.ts'
import type { OperatorTier } from './session.ts'

const FLASH_KINDS = new Set<Notice['kind']>(['overlap_denied', 'semantic_conflict', 'contract_proposed'])
/** Total life of one flash, entrance and exit animations included (see .flash in board.css). */
const FLASH_MS = 3000
const DEFAULT_PANELS: PanelKey[] = ['feed', 'notices', 'contracts']
/** Narrower than this and the panels would leave the graph a column, so they start closed. */
const WIDE_PANELS_PX = 1400
/** The top rail and the hint pill are always there; the graph fits between them. */
const TOP_INSET = 62
const BOTTOM_INSET = 58
const PANEL_GAP = 14
/** What the room line adds to the top inset while there is a room to summarise. */
const ROOMLINE_INSET = 38
/** What the unreachable banner adds to the top inset while it is up. */
const BANNER_INSET = 38
/**
 * EventSource fires `error` on every reconnect attempt, including the ones it wins
 * immediately. A banner raised on the first of those would accuse a healthy hub, so the
 * board waits out one reconnect cycle before saying anything.
 */
const BANNER_GRACE_MS = 3500

const BARE_INSETS: Insets = { left: 0, right: 0, top: TOP_INSET, bottom: BOTTOM_INSET }

/**
 * How much of each edge the open panels cover, measured off the rendered panels rather
 * than duplicated from the stylesheet — a media query that narrows a panel is then
 * something the graph fit already knows about.
 */
function measureInsets(bannerUp: boolean, roomUp: boolean): Insets {
  const vw = window.innerWidth
  const top = TOP_INSET + (bannerUp ? BANNER_INSET : 0) + (roomUp ? ROOMLINE_INSET : 0)
  let left = 0
  let right = 0
  for (const el of document.querySelectorAll('.panel')) {
    const r = el.getBoundingClientRect()
    if (r.width === 0 || r.height === 0) continue
    if (r.left + r.width / 2 < vw / 2) left = Math.max(left, r.right + PANEL_GAP)
    else right = Math.max(right, vw - r.left + PANEL_GAP)
  }
  return { left, right, top, bottom: BOTTOM_INSET }
}

function sameInsets(a: Insets, b: Insets): boolean {
  return a.left === b.left && a.right === b.right && a.top === b.top && a.bottom === b.bottom
}

function App() {
  const [frame, setFrame] = useState<SnapshotFrame | null>(null)
  const [receivedAt, setReceivedAt] = useState(0)
  const [unreachableSince, setUnreachableSince] = useState<number | null>(null)
  const [flashes, setFlashes] = useState<Notice[]>([])
  const seenFlashIds = useRef<Set<string> | null>(null)
  const [sevFilter, setSevFilter] = useState<ReadonlySet<NoticeSeverity>>(new Set(['block', 'warn', 'info']))
  // The ambient `progress` lane starts visible — it is the hum that proves work is
  // happening — and mutes with one click when the room needs the event stream alone.
  const [showProgress, setShowProgress] = useState(true)
  const [focusNodeId, setFocusNodeId] = useState<string | null>(null)
  const [panels, setPanels] = useState<ReadonlySet<PanelKey>>(
    () => new Set(window.innerWidth >= WIDE_PANELS_PX ? DEFAULT_PANELS : []),
  )
  const [insets, setInsets] = useState<Insets>(BARE_INSETS)
  const [winW, setWinW] = useState(() => window.innerWidth)
  // MULTIPLAYER §1: the op token in the hash decides the tier. `checking` until the hub
  // answers whoami, so the drawer never claims control it has not proven.
  const [tier, setTier] = useState<OperatorTier>(() => (opToken() === null ? { kind: 'view' } : { kind: 'checking' }))

  useEffect(() => {
    if (tier.kind !== 'checking') return
    let stale = false
    void fetchWhoami().then((operator) => {
      if (stale) return
      setTier(operator === null ? { kind: 'invalid' } : { kind: 'control', operator })
    })
    return () => {
      stale = true
    }
  }, [tier.kind])

  useEffect(() => {
    const onResize = (): void => setWinW(window.innerWidth)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  const now = useNow()
  // The banner is only raised once the drop has outlasted a reconnect cycle; `frame` is
  // in the deps because a stream that reopens re-lays the panels under it.
  const bannerUp = unreachableSince !== null && now - unreachableSince >= BANNER_GRACE_MS
  // The room line only exists when there is a room: a hub nobody has joined states that
  // in the middle of the empty map instead, and the graph keeps the strip's height.
  const roomUp = frame !== null && Object.values(frame.snapshot.sessions).some((s) => s.status !== 'gone')

  // Measured after commit so the panels that just mounted are the ones being measured;
  // the equality guard is what stops measure → setState → measure from looping.
  // `focusNodeId` is a dependency because focusing a session mounts the drawer, which
  // is itself a `.panel` the graph must slide out from under.
  useLayoutEffect(() => {
    setInsets((cur) => {
      const next = measureInsets(bannerUp, roomUp)
      return sameInsets(cur, next) ? cur : next
    })
  }, [panels, winW, frame, bannerUp, roomUp, focusNodeId])

  useEffect(() => {
    // EventSource reconnects on its own after a drop; the hub answers every fresh
    // connection with a full snapshot, so a won reconnect clears the banner by itself
    // and only a hub that stays away keeps it up.
    const es = new EventSource(`/v1/board/stream?k=${encodeURIComponent(boardKey())}`)
    es.onopen = () => setUnreachableSince(null)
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

  const nowSrv = frame ? serverNow(frame, receivedAt, now) : now
  const snapshot = frame?.snapshot ?? null
  const graph = useMemo(() => (snapshot ? buildGraph(snapshot, nowSrv) : { nodes: [], edges: [] }), [snapshot, nowSrv])
  const room = useMemo(() => (snapshot ? roomSummary(snapshot, nowSrv) : null), [snapshot, nowSrv])

  if (!frame || !snapshot) {
    return (
      <div className="boot">
        {!bannerUp || unreachableSince === null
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

  // Focusing a session opens the session drawer (MULTIPLAYER §§1–3); it takes over the
  // right edge, so the right-docked panels stand down while it is up — their toggle
  // state survives and they return the moment the drawer closes.
  const drawerSessionId = focusNodeId !== null && focusNodeId.startsWith('s:') ? focusNodeId.slice(2) : null
  const drillId = drawerSessionId
  const drawerUp = drawerSessionId !== null

  return (
    <div className={`board${bannerUp ? ' banner-up' : ''}`}>
      <GraphSurface
        graph={graph}
        snapshot={snapshot}
        nowSrv={nowSrv}
        focusId={focusNodeId}
        insets={insets}
        tier={tier}
        showLatest={!panels.has('feed')}
        onFocus={setFocusNodeId}
        onToggleKey={() => togglePanel('legend')}
      />

      <TopBar
        snapshot={snapshot}
        graph={graph}
        open={panels}
        tier={tier}
        onToggle={togglePanel}
        onAllOff={() => setPanels(new Set())}
      />

      {bannerUp && unreachableSince !== null && (
        <div className="banner-down">hub unreachable since {fmtClock(unreachableSince)}</div>
      )}

      {roomUp && room !== null && (
        <RoomLine
          summary={room}
          width={Math.max(320, winW - insets.left - insets.right - 24)}
          left={insets.left + 12}
          right={insets.right + 12}
          top={TOP_INSET - 8 + (bannerUp ? BANNER_INSET : 0)}
          onFocusSession={setFocusNodeId}
        />
      )}

      {panels.has('contracts') && <ContractPanel snapshot={snapshot} onFocusContract={setFocusNodeId} />}
      {panels.has('feed') && <ActivityFeed snapshot={snapshot} onFocusSession={setFocusNodeId} />}
      {panels.has('notices') && !drawerUp && (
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
          showProgress={showProgress}
          onToggleProgress={() => setShowProgress((cur) => !cur)}
          drillId={drillId}
          onClearDrill={() => setFocusNodeId(null)}
        />
      )}
      {panels.has('legend') && !drawerUp && <Legend />}

      {drawerSessionId !== null && (
        <SessionDrawer
          snapshot={snapshot}
          sessionId={drawerSessionId}
          nowSrv={nowSrv}
          tier={tier}
          onClose={() => setFocusNodeId(null)}
        />
      )}

      <FlashZone notice={flashes[0] ?? null} />
    </div>
  )
}

const rootEl = document.getElementById('root')
if (rootEl) createRoot(rootEl).render(<App />)
