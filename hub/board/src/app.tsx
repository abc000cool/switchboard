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
import type { LeaseMode, Notice, NoticeSeverity } from '../../src/types.ts'
import {
  boardKey,
  fetchLeaseMode,
  fetchWhoami,
  fmtClock,
  hubClockOffset,
  isTextEntry,
  opToken,
  type BoardSnapshot,
  type SnapshotFrame,
} from './model.ts'
import { buildGraph, nextGraphChangeAt, sessionNodeId, type Graph } from './graph.ts'
import { GraphSurface, type Insets, type Reveal } from './components/graph.tsx'
import { TopBar, type PanelKey } from './components/topbar.tsx'
import { Legend } from './components/legend.tsx'
import { ContractPanel } from './components/contracts.tsx'
import { ActivityFeed } from './components/feed.tsx'
import { NotificationsPanel } from './components/notifications.tsx'
import { FlashZone } from './components/flash.tsx'
import { RoomLine } from './components/roomline.tsx'
import { SessionDrawer } from './components/drawer.tsx'
import { CatchUpPanel, DEFAULT_SINCE, type CatchUpSince } from './components/catchup.tsx'
import { CommandPalette } from './components/palette.tsx'
import { nextRoomChangeAt, roomSummary } from './readouts.ts'
import { paletteRows } from './palette.ts'
import { admitFlashes, EMPTY_FLASH_QUEUE, retireFlash, type FlashQueue } from './flashqueue.ts'
import type { OperatorTier } from './session.ts'

const FLASH_KINDS = new Set<Notice['kind']>(['overlap_denied', 'semantic_conflict', 'contract_proposed'])
/** Total life of one flash, entrance and exit animations included (see .flash in board.css). */
const FLASH_MS = 3000
/**
 * How many flashes a single burst may take the projector down for. Each one dims the whole
 * map behind it for FLASH_MS, and the queue used to be unbounded — so six agents colliding
 * on one file, which is exactly the moment the room needs to read the map, blacked it out
 * for eighteen seconds. The ones past the cap are counted rather than dropped: the flash
 * says how many more there were, and every one of them is still in the notices panel.
 */
const FLASH_QUEUE_MAX = 3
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
/**
 * Slack added to every deadline the board sleeps on, so it wakes just *past* the moment it
 * is waiting for rather than a millisecond short of it and straight back to sleep. A
 * quarter second late is invisible on a wall; a loop of near-misses would not be.
 */
const DEADLINE_SLACK_MS = 250
/**
 * Longest the board will sleep in one hop. setTimeout takes a 32-bit delay, and anything
 * past 2^31-1 ms silently fires IMMEDIATELY — which would turn one far-future deadline into
 * a wake loop pegging the projector's main thread. A lease that far out needs only a hub
 * whose clock was wrong when it granted one; capping the hop costs a spare wake a day and
 * removes the failure entirely.
 */
const MAX_SLEEP_MS = 12 * 60 * 60 * 1000
/**
 * How long this tab has to have been in the background before the catch-up opens itself on
 * the way back. A flick to another window and back is not being away, and a panel that
 * covered the map every time somebody alt-tabbed would be closed on reflex.
 */
const AWAY_MIN_MS = 60_000

const BARE_INSETS: Insets = { left: 0, right: 0, top: TOP_INSET, bottom: BOTTOM_INSET }
const EMPTY_GRAPH: Graph = { nodes: [], edges: [] }

/** The soonest moment either derived model changes without a new snapshot arriving. */
function nextModelChangeAt(snapshot: BoardSnapshot, at: number): number | null {
  const graphAt = nextGraphChangeAt(snapshot, at)
  const roomAt = nextRoomChangeAt(snapshot, at)
  if (graphAt === null) return roomAt
  if (roomAt === null) return graphAt
  return Math.min(graphAt, roomAt)
}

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
  const [flashes, setFlashes] = useState<FlashQueue>(EMPTY_FLASH_QUEUE)
  const seenFlashIds = useRef<Set<string> | null>(null)
  const [sevFilter, setSevFilter] = useState<ReadonlySet<NoticeSeverity>>(new Set(['block', 'warn', 'info']))
  // The ambient `progress` lane starts visible — it is the hum that proves work is
  // happening — and mutes with one click when the room needs the event stream alone.
  const [showProgress, setShowProgress] = useState(true)
  const [focusNodeId, setFocusNodeId] = useState<string | null>(null)
  // The node something OTHER than a click on the map named, and therefore the one the
  // camera has to go and find; a click already landed on a glyph somebody could see.
  const [reveal, setReveal] = useState<Reveal | null>(null)
  const [palette, setPalette] = useState(false)
  // Bumped when a palette pick asked for the caret in that session's composer; the drawer
  // reads the bump, never the value.
  const [composeSeq, setComposeSeq] = useState(0)
  // The session that bump was FOR. Without it the bump is a standing order: once an
  // operator had used the palette's compose once, merely clicking a person on the wall put
  // the caret in that agent's prompt box and swallowed their next keystroke.
  const [composeFor, setComposeFor] = useState<string | null>(null)
  const [panels, setPanels] = useState<ReadonlySet<PanelKey>>(
    () => new Set(window.innerWidth >= WIDE_PANELS_PX ? DEFAULT_PANELS : []),
  )
  // When this tab last went to the background, on this browser's clock — the only span a
  // page can honestly claim to have missed. Null until it has been backgrounded once.
  const [awayAt, setAwayAt] = useState<number | null>(null)
  const awayAtRef = useRef<number | null>(null)
  awayAtRef.current = awayAt
  const [catchSince, setCatchSince] = useState<CatchUpSince>(DEFAULT_SINCE)
  const [insets, setInsets] = useState<Insets>(BARE_INSETS)
  const [winW, setWinW] = useState(() => window.innerWidth)
  // MULTIPLAYER §1: the op token in the hash decides the tier. `checking` until the hub
  // answers whoami, so the drawer never claims control it has not proven.
  const [tier, setTier] = useState<OperatorTier>(() => (opToken() === null ? { kind: 'view' } : { kind: 'checking' }))
  // The lease enforcement mode, from /healthz — config, not state, so the snapshot does
  // not carry it (readouts.ts readLeaseMode). Null until the hub states it; the rail
  // then shows the chip, and an older hub that never states a mode shows none.
  const [leaseMode, setLeaseMode] = useState<LeaseMode | null>(null)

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

  // The board's whole global keymap, deliberately two keys long.
  //
  // ⌘K / ctrl-K carries a modifier, so it is safe to take from anywhere including a
  // half-typed prompt. Escape does not, so it stands down the moment a text field has the
  // caret — the composer, the note line and every reason box are somebody mid-sentence,
  // and their Escape is theirs. Nothing else on this board is bound globally: the
  // palette's arrows and enter live on the palette's own input for exactly that reason.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setPalette((cur) => !cur)
        return
      }
      if (e.key !== 'Escape') return
      if (palette) {
        setPalette(false)
        return
      }
      if (isTextEntry(document.activeElement)) return
      setFocusNodeId(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [palette])

  // Being away is a thing the browser can actually report, so the catch-up is anchored to
  // it rather than to a guess about attention. Long absences only: see AWAY_MIN_MS.
  useEffect(() => {
    const onVisibility = (): void => {
      if (document.visibilityState === 'hidden') {
        setAwayAt(Date.now())
        return
      }
      const left = awayAtRef.current
      if (left === null || Date.now() - left < AWAY_MIN_MS) return
      setCatchSince({ kind: 'away', at: left })
      setPanels((cur) => (cur.has('catchup') ? cur : new Set(cur).add('catchup')))
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => document.removeEventListener('visibilitychange', onVisibility)
  }, [])

  // The banner is only raised once the drop has outlasted a reconnect cycle. One timer,
  // not a clock the whole tree watches: the grace window ends once, at a time already
  // known the moment the drop is noticed.
  const [bannerUp, setBannerUp] = useState(false)
  useEffect(() => {
    if (unreachableSince === null) {
      setBannerUp(false)
      return
    }
    const t = window.setTimeout(
      () => setBannerUp(true),
      Math.max(0, unreachableSince + BANNER_GRACE_MS - Date.now()),
    )
    return () => window.clearTimeout(t)
  }, [unreachableSince])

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
    let closed = false
    es.onopen = () => {
      setUnreachableSince(null)
      // The mode is fixed for a hub's lifetime (config.ts), and a restart — the only
      // thing that can change it — drops this stream. So each won (re)connection is
      // exactly when to ask, and no timer ever re-asks a hub that has not restarted.
      void fetchLeaseMode().then((mode) => {
        if (!closed) setLeaseMode(mode)
      })
    }
    es.addEventListener('snapshot', (ev) => {
      const next = JSON.parse((ev as MessageEvent<string>).data) as SnapshotFrame
      setUnreachableSince(null)
      setReceivedAt(Date.now())
      setFrame(next)
      setAgedAt(0)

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
        if (fresh.length > 0) setFlashes((cur) => admitFlashes(cur, fresh, FLASH_QUEUE_MAX))
      }
    })
    es.onerror = () => setUnreachableSince((cur) => cur ?? Date.now())
    return () => {
      closed = true
      es.close()
    }
  }, [])

  const currentFlashId = flashes.queue[0]?.id
  useEffect(() => {
    if (currentFlashId === undefined) return
    // Draining the last one ends the burst, and with it the count of what it stood for.
    const t = window.setTimeout(() => setFlashes(retireFlash), FLASH_MS)
    return () => window.clearTimeout(t)
  }, [currentFlashId])

  const clockOffset = frame ? hubClockOffset(frame, receivedAt) : 0
  const snapshot = frame?.snapshot ?? null

  // The two derived models read the clock only to cross thresholds — a lease expiring, a
  // conflict edge ageing out, a denial leaving the last minute — and every one of those
  // moments is known in advance. So they are derived at the frame's own hub timestamp and
  // re-derived at each threshold, rather than against a clock that ticks whether or not
  // anything is due. A board nobody is touching rebuilds nothing between two of them.
  // Reset by every frame (the SSE handler): a snapshot carries the hub's own timestamp,
  // which is a better clock than anything derived here, and clearing this is what stops a
  // single bad value outliving the frame that provoked it.
  const [agedAt, setAgedAt] = useState(0)
  const modelAt = frame === null ? 0 : Math.max(frame.at, agedAt)
  const graph = useMemo(() => (snapshot ? buildGraph(snapshot, modelAt) : EMPTY_GRAPH), [snapshot, modelAt])
  const room = useMemo(() => (snapshot ? roomSummary(snapshot, modelAt) : null), [snapshot, modelAt])

  useEffect(() => {
    if (snapshot === null) return
    const due = nextModelChangeAt(snapshot, modelAt)
    if (due === null) return
    // Advance to the threshold that just came due, NOT to this browser's idea of now.
    // `modelAt` is a running maximum, so a value from a client clock that is ahead — or an
    // offset taken from a frame that arrived late — would latch and never come down: every
    // lease would read expired, held paths would vanish from the map, and on a quiet hub
    // nextModelChangeAt would return null past that point and never schedule another wake.
    // The wall would show a false map and stay there. `due` is derived from hub-stamped
    // data and is exactly the moment being waited for, so it cannot run away.
    // The advance and the sleep are the SAME number, deliberately. Clamping only the sleep
    // and still advancing to `due` would hand back the latch this whole block exists to
    // remove: a deadline 30 days out would sleep the 12-hour cap and then jump the model
    // 30 days past the hub anyway, which is the false map again on the same precondition.
    // Capped, the model creeps forward one hop at a time and each hop re-derives the next.
    const target = Math.min(due + DEADLINE_SLACK_MS, modelAt + MAX_SLEEP_MS)
    const delay = Math.max(0, target - modelAt)
    const t = window.setTimeout(() => setAgedAt(target), delay)
    return () => window.clearTimeout(t)
  }, [snapshot, modelAt])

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

  /**
   * Focus a node named from somewhere other than the map: a palette pick, a row in the
   * feed, a name on the room line. Same dimming and same drawer a click gives — plus the
   * one thing a click never needs, which is the camera going to find the glyph.
   */
  const revealNode = (nodeId: string): void => {
    setFocusNodeId(nodeId)
    setReveal((cur) => ({ nodeId, seq: (cur?.seq ?? 0) + 1 }))
  }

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
        clockOffset={clockOffset}
        focusId={focusNodeId}
        reveal={reveal}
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
        leaseMode={leaseMode}
        onToggle={togglePanel}
        onAllOff={() => setPanels(new Set())}
        onOpenPalette={() => setPalette(true)}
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
          onFocusSession={revealNode}
        />
      )}

      {/* The catch-up takes the top-left slot, so the contracts roster stands down while
          it is up — the same trade the notifications column makes for the drawer. */}
      {panels.has('catchup') && (
        <CatchUpPanel
          snapshot={snapshot}
          clockOffset={clockOffset}
          since={catchSince}
          awayAt={awayAt}
          onSetSince={setCatchSince}
          onFocusSession={revealNode}
          onClose={() => togglePanel('catchup')}
        />
      )}
      {panels.has('contracts') && !panels.has('catchup') && (
        <ContractPanel snapshot={snapshot} onFocusContract={revealNode} />
      )}
      {panels.has('feed') && <ActivityFeed snapshot={snapshot} onFocusSession={revealNode} />}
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
          clockOffset={clockOffset}
          tier={tier}
          composeSeq={composeSeq}
          composeFor={composeFor}
          onClose={() => setFocusNodeId(null)}
        />
      )}

      {palette && (
        <CommandPalette
          rows={paletteRows(graph, snapshot)}
          tier={tier}
          onPick={(row, compose) => {
            setPalette(false)
            revealNode(row.nodeId)
            // Session NODE ids are prefixed (graph.ts); the drawer keys on the bare session
            // id, and the two must be the same thing here or the caret never arrives.
            setComposeFor(compose && row.nodeId.startsWith('s:') ? row.nodeId.slice(2) : null)
            if (compose) setComposeSeq((n) => n + 1)
          }}
          onClose={() => setPalette(false)}
        />
      )}

      <FlashZone notice={flashes.queue[0] ?? null} alsoWaiting={flashes.overflow} />
    </div>
  )
}

const rootEl = document.getElementById('root')
if (rootEl) createRoot(rootEl).render(<App />)
