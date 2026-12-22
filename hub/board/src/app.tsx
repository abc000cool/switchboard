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
  fetchConductorLive,
  boardKey,
  fetchLeaseMode,
  fetchReplayBounds,
  fetchReplaySlice,
  fetchWhoami,
  fmtClock,
  hubClockOffset,
  isTextEntry,
  opToken,
  type BoardSnapshot,
  type SnapshotFrame,
} from './model.ts'
import { fmtReplayStamp, readConductor } from './replaymodel.ts'
import { buildGraph, nextGraphChangeAt, type Graph } from './graph.ts'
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
/** What the REPLAY band adds to the top inset while the board is showing history. */
const REPLAY_INSET = 38
/**
 * How long a scrub position has to hold still before its slice is fetched. A drag emits
 * positions faster than any hub should be asked to rebuild history; the map follows the
 * settled instant, and the band's timestamp follows the thumb so nothing feels dropped.
 */
const SCRUB_DEBOUNCE_MS = 200

const BARE_INSETS: Insets = { left: 0, right: 0, top: TOP_INSET, bottom: BOTTOM_INSET }
const EMPTY_GRAPH: Graph = { nodes: [], edges: [] }

/**
 * Replay mode's whole client state. 'loading' is the bounds probe in flight; 'error' is
 * the hub's refusal, stated verbatim in the band; 'on' carries the scrub bounds, the
 * scrubbed instant `at`, and `shown` — the last slice that actually arrived, which is
 * what renders. The scrub position leads the shown slice by one debounce window, so the
 * map is always a real historical instant, never an old snapshot at a new timestamp.
 */
type ReplayUi =
  | { phase: 'loading' }
  | { phase: 'error'; error: string }
  | {
      phase: 'on'
      minAt: number
      maxAt: number
      at: number
      shown: { at: number; snapshot: BoardSnapshot } | null
      error: string | null
    }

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
function measureInsets(bannerUp: boolean, roomUp: boolean, replayUp: boolean): Insets {
  const vw = window.innerWidth
  const top = TOP_INSET + (bannerUp ? BANNER_INSET : 0) + (roomUp ? ROOMLINE_INSET : 0) + (replayUp ? REPLAY_INSET : 0)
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
  // /healthz's per-boot conductor fact — the snapshot's field is durable history and
  // lies after a restart without --conductor (replaymodel.ts readConductor's caveat).
  const [conductorLive, setConductorLive] = useState<'off' | 'running' | 'paused' | null>(null)
  // Replay (spec: feature 5). Null is live. Control tier only in practice: the toggle
  // renders at control tier and the endpoint demands the operator token regardless.
  const [replay, setReplay] = useState<ReplayUi | null>(null)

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
    const t = window.setTimeout(() => setBannerUp(true), Math.max(0, unreachableSince + BANNER_GRACE_MS - Date.now()))
    return () => window.clearTimeout(t)
  }, [unreachableSince])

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

  // What the board is looking at. Live, that is the latest frame at modelAt; in replay
  // it is the last fetched slice at the slice's OWN instant — the same pure derivations
  // with the clock frozen dead. The live frame keeps flowing into `frame` underneath
  // (the SSE handler never pauses), so leaving replay is nothing more than looking back.
  const replayView = replay !== null && replay.phase === 'on' && replay.shown !== null ? replay.shown : null
  const shownSnapshot = replayView !== null ? replayView.snapshot : snapshot
  const shownAt = replayView !== null ? replayView.at : modelAt
  const frozenNow = replayView !== null ? replayView.at : null
  const replayUp = replay !== null

  // The room line only exists when there is a room: a hub nobody has joined states that
  // in the middle of the empty map instead, and the graph keeps the strip's height.
  const roomUp = shownSnapshot !== null && Object.values(shownSnapshot.sessions).some((s) => s.status !== 'gone')

  // Measured after commit so the panels that just mounted are the ones being measured;
  // the equality guard is what stops measure → setState → measure from looping.
  // `focusNodeId` is a dependency because focusing a session mounts the drawer, which
  // is itself a `.panel` the graph must slide out from under.
  useLayoutEffect(() => {
    setInsets((cur) => {
      const next = measureInsets(bannerUp, roomUp, replayUp)
      return sameInsets(cur, next) ? cur : next
    })
  }, [panels, winW, frame, bannerUp, roomUp, replayUp, replayView, focusNodeId])

  useEffect(() => {
    // EventSource reconnects on its own after a drop; the hub answers every fresh
    // connection with a full snapshot, so a won reconnect clears the banner by itself
    // and only a hub that stays away keeps it up.
    // The operator token rides along when the link has one: without it the hub leaves out
    // what people typed to their agents (http/board.ts withholdWords).
    const op = opToken()
    const opQ = op !== null ? `&op=${encodeURIComponent(op)}` : ''
    const es = new EventSource(`/v1/board/stream?k=${encodeURIComponent(boardKey())}${opQ}`)
    let closed = false
    es.onopen = () => {
      setUnreachableSince(null)
      // The mode is fixed for a hub's lifetime (config.ts), and a restart — the only
      // thing that can change it — drops this stream. So each won (re)connection is
      // exactly when to ask, and no timer ever re-asks a hub that has not restarted.
      void fetchLeaseMode().then((mode) => {
        if (!closed) setLeaseMode(mode)
      })
      void fetchConductorLive().then((live) => {
        if (!closed) setConductorLive(live)
      })
    }
    es.addEventListener('snapshot', (ev) => {
      const next = JSON.parse((ev as MessageEvent<string>).data) as SnapshotFrame
      setUnreachableSince(null)
      setReceivedAt(Date.now())
      setFrame(next)
      setAgedAt(0)

      const flashable = next.snapshot.notices.filter((n) => n.toSessionId === 'dashboard' && FLASH_KINDS.has(n.kind))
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

  const graph = useMemo(
    () => (shownSnapshot ? buildGraph(shownSnapshot, shownAt) : EMPTY_GRAPH),
    [shownSnapshot, shownAt],
  )
  const room = useMemo(() => (shownSnapshot ? roomSummary(shownSnapshot, shownAt) : null), [shownSnapshot, shownAt])

  // The scrub → slice fetch, debounced. A fetch timer, not a model clock: it schedules
  // network work while the thumb moves and never advances a rendered instant — in
  // replay the model is static by law, and the ageing scheduler below is off entirely.
  const replayAt = replay !== null && replay.phase === 'on' ? replay.at : null
  useEffect(() => {
    if (replayAt === null) return
    const t = window.setTimeout(() => {
      void fetchReplaySlice(replayAt).then((r) => {
        setReplay((cur) => {
          // Only the answer to the instant still being asked for lands; a slow reply
          // to an abandoned scrub position is history nobody wants anymore.
          if (cur === null || cur.phase !== 'on' || cur.at !== replayAt) return cur
          return r.ok ? { ...cur, shown: { at: r.at, snapshot: r.snapshot }, error: null } : { ...cur, error: r.error }
        })
      })
    }, SCRUB_DEBOUNCE_MS)
    return () => window.clearTimeout(t)
  }, [replayAt])

  useEffect(() => {
    if (snapshot === null) return
    // A shown slice holds the scheduler entirely: the rendered model is a frozen
    // instant, and a wake would advance a clock nothing on screen consumes. But ONLY
    // a shown slice — in the loading and error phases the LIVE map is what renders,
    // and on a quiet hub (no fresh frames resetting agedAt) a held scheduler would
    // let its thresholds go stale under the band. Leaving replay re-runs this effect.
    if (replayView !== null) return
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
  }, [snapshot, modelAt, replayView])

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

  const toggleReplay = (): void => {
    if (replay !== null) {
      // Exit is reconciliation: `frame` went on receiving live snapshots the whole
      // time, so standing the replay state down re-reveals the present as it is now.
      setReplay(null)
      return
    }
    setReplay({ phase: 'loading' })
    void fetchReplayBounds().then((r) => {
      setReplay((cur) => {
        if (cur === null || cur.phase !== 'loading') return cur
        if (!r.ok) return { phase: 'error', error: r.error }
        // Open at the newest recorded instant: the scrub starts where "now" ends.
        return {
          phase: 'on',
          minAt: r.bounds.minAt,
          maxAt: r.bounds.maxAt,
          at: r.bounds.maxAt,
          shown: null,
          error: null,
        }
      })
    })
  }

  // After the boot guard both operands are non-null; the ?? is for the type checker —
  // replayView's snapshot came from a fetch, `snapshot` from the guard above.
  const viewSnapshot = shownSnapshot ?? snapshot
  // The catch-up compares "since you left" against the live room; under a replay band
  // that comparison is nonsense, so the panel stands down (its toggle state survives).
  const catchupUp = panels.has('catchup') && replayView === null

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
    <div className={`board${bannerUp ? ' banner-up' : ''}${replayUp ? ' replay-up' : ''}`}>
      <GraphSurface
        graph={graph}
        snapshot={viewSnapshot}
        clockOffset={clockOffset}
        frozenNow={frozenNow}
        focusId={focusNodeId}
        reveal={reveal}
        insets={insets}
        tier={tier}
        showLatest={!panels.has('feed')}
        onFocus={setFocusNodeId}
        onToggleKey={() => togglePanel('legend')}
      />

      <TopBar
        snapshot={viewSnapshot}
        graph={graph}
        open={panels}
        tier={tier}
        leaseMode={leaseMode}
        conductor={readConductor(snapshot)}
        conductorLive={conductorLive}
        onConductorSet={() => void fetchConductorLive().then(setConductorLive)}
        replayOn={replay !== null}
        onToggleReplay={toggleReplay}
        onToggle={togglePanel}
        onAllOff={() => setPanels(new Set())}
        onOpenPalette={() => setPalette(true)}
      />

      {bannerUp && unreachableSince !== null && (
        <div className="banner-down">hub unreachable since {fmtClock(unreachableSince)}</div>
      )}

      {/* The loud part of the false-map inversion: while any replay state is up, the
          band names what the wall is showing — history — and at which instant. The
          timestamp follows the scrub thumb; the map follows one debounce behind. */}
      {replay !== null && (
        <div className="replay-bar" style={{ top: 52 + (bannerUp ? BANNER_INSET : 0) }}>
          <span className="replay-mark">REPLAY</span>
          {replay.phase === 'loading' && <span className="replay-note">loading the recorded bounds…</span>}
          {replay.phase === 'error' && <span className="replay-note">▲ {replay.error}</span>}
          {replay.phase === 'on' && (
            <>
              <span className="replay-time">{fmtReplayStamp(replay.at)}</span>
              {replay.shown === null && replay.error === null && (
                <span className="replay-note">fetching that instant — the map below is still live</span>
              )}
              <input
                className="replay-scrub"
                type="range"
                min={replay.minAt}
                max={replay.maxAt}
                // Arrow keys move one step: over epoch millis a step of 1 is 86 million
                // presses per day of history. ~500 stops across the span, floored at 1s.
                step={Math.max(1000, Math.round((replay.maxAt - replay.minAt) / 500) || 1000)}
                value={replay.at}
                onChange={(e) => {
                  const at = Number(e.currentTarget.value)
                  setReplay((cur) => (cur !== null && cur.phase === 'on' ? { ...cur, at } : cur))
                }}
                title="scrub between the first and last recorded instants"
              />
              {replay.error !== null && <span className="replay-note">▲ {replay.error}</span>}
            </>
          )}
          <button className="replay-exit" onClick={toggleReplay} title="leave replay and return to the live room">
            return to live
          </button>
        </div>
      )}

      {roomUp && room !== null && (
        <RoomLine
          summary={room}
          width={Math.max(320, winW - insets.left - insets.right - 24)}
          left={insets.left + 12}
          right={insets.right + 12}
          top={TOP_INSET - 8 + (bannerUp ? BANNER_INSET : 0) + (replayUp ? REPLAY_INSET : 0)}
          onFocusSession={revealNode}
        />
      )}

      {/* The catch-up takes the top-left slot, so the contracts roster stands down while
          it is up — the same trade the notifications column makes for the drawer. */}
      {catchupUp && (
        <CatchUpPanel
          snapshot={viewSnapshot}
          clockOffset={clockOffset}
          since={catchSince}
          awayAt={awayAt}
          onSetSince={setCatchSince}
          onFocusSession={revealNode}
          onClose={() => togglePanel('catchup')}
        />
      )}
      {panels.has('contracts') && !catchupUp && <ContractPanel snapshot={viewSnapshot} onFocusContract={revealNode} />}
      {panels.has('feed') && <ActivityFeed snapshot={viewSnapshot} onFocusSession={revealNode} />}
      {panels.has('notices') && !drawerUp && (
        <NotificationsPanel
          snapshot={viewSnapshot}
          tier={tier}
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

      {/* The drawer is live steering — transcript ring, composer, resume controls — and
          none of that has an as-of-t answer, so it stands down while history is shown. */}
      {drawerSessionId !== null && replayView === null && (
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
          rows={paletteRows(graph, viewSnapshot)}
          tier={tier}
          onPick={(row, compose) => {
            setPalette(false)
            revealNode(row.nodeId)
            // Session NODE ids are prefixed (graph.ts); the drawer keys on the bare session
            // id, and the two must be the same thing here or the caret never arrives.
            // No composing at a historical instant: the drawer is down, and an armed
            // composeFor would grab the caret whenever replay exits, hours later.
            const composing = compose && replayView === null && row.nodeId.startsWith('s:')
            setComposeFor(composing ? row.nodeId.slice(2) : null)
            if (composing) setComposeSeq((n) => n + 1)
          }}
          onClose={() => setPalette(false)}
        />
      )}

      {replayView === null && <FlashZone notice={flashes.queue[0] ?? null} alsoWaiting={flashes.overflow} />}
    </div>
  )
}

const rootEl = document.getElementById('root')
if (rootEl) createRoot(rootEl).render(<App />)
