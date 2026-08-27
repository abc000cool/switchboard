// The top bar: what repo this is, the live build status (spec §24), the measured fast
// path, the population of the graph, and the panel toggles that let the map go full-bleed
// for a demo.
//
// One line, never two — the panels below it are positioned against a fixed rail height.
// Everything on it is therefore nowrap and unshrinkable, and the pieces carry a priority
// class so the stylesheet can drop the least useful ones as the viewport narrows instead
// of letting them clip or collide. `prio-3` goes first, then `prio-2`; the brand, the
// build status, the fast-path readout and the panel toggles survive to the narrowest
// supported width — the sub-50ms hub decision is the product's headline claim, so the
// number that either proves or disproves it outranks every count beside it.

import { useState } from 'react'
import { metaKeyLabel, postConductorSet, type BoardSnapshot } from '../model.ts'
import type { LeaseMode } from '../../../src/types.ts'
import type { Graph } from '../graph.ts'
import type { OperatorTier } from '../session.ts'
import { denialTally, fastPathReadout, leaseModeTitle } from '../readouts.ts'
import { conductorState, type ConductorRead, type ConductorState } from '../replaymodel.ts'

export type PanelKey = 'feed' | 'notices' | 'contracts' | 'catchup' | 'legend'

/**
 * Which credential this page is running on (MULTIPLAYER §1), always stated: a control
 * link names its operator — every action is attributed to that name — and a view link
 * says it is one, so nobody discovers the difference by pressing a dead control.
 */
function TierChip({ tier }: { tier: OperatorTier }) {
  if (tier.kind === 'control') {
    return (
      <span
        className="chip tier-control"
        title="This link carries your operator token. Prompts and controls act in this name, and the affected session is told it."
      >
        controlling as <b>{tier.operator}</b>
      </span>
    )
  }
  if (tier.kind === 'invalid') {
    return (
      <span
        className="chip tier-invalid"
        title="The &op= token in this URL is not one this hub recognises, so this page has view access only."
      >
        ▲ op token rejected
      </span>
    )
  }
  return (
    <span
      className="chip tier-view prio-2"
      title="This link carries the board key alone: the live map, without conversations or controls. An operator token (&op= in the URL) adds them."
    >
      view-only
    </span>
  )
}

const CONDUCTOR_FACTS: Record<ConductorState, string> = {
  off: 'This hub was started without --conductor: open tasks wait to be claimed; nothing dispatches them.',
  running: 'The conductor dispatches open tasks to idle sessions.',
  paused: 'The conductor is paused: open tasks stay queued until it resumes.',
}

/**
 * The conductor's posture, from the snapshot. A hub that predates the field states
 * nothing, so the chip is not rendered — absent until stated, like the leases chip.
 * View tier reads it; control tier clicks it to pause/resume, and the POST carries
 * only the wish {enabled} — the hub attributes the change to the token's operator.
 * The next SSE frame is what flips the label: no optimistic state to roll back.
 */
function ConductorChip({
  conductor,
  live,
  tier,
  onSet,
}: {
  conductor: ConductorRead | null
  /** /healthz's per-boot fact; the snapshot's conductor field is durable history. */
  live: 'off' | 'running' | 'paused' | null
  tier: OperatorTier
  onSet: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (conductor === null) return null
  // The snapshot outlives the subsystem: a hub that once ran --conductor replays
  // {configured: true} forever, restarts without the flag included. /healthz says what
  // THIS process constructed — 'off' hides the chip no matter what history streams.
  // (null = healthz not answered yet; the snapshot is then the only voice there is.)
  if (live === 'off') return null
  const state = conductorState(conductor)
  // An unconfigured conductor has nothing to pause: POSTing would only earn a 404,
  // so the chip is a plain statement unless there is both a token and a conductor.
  if (tier.kind !== 'control' || !conductor.configured) {
    return (
      <span className={`chip conductor-${state} prio-2`} title={CONDUCTOR_FACTS[state]}>
        conductor: {state}
      </span>
    )
  }
  const wish = !conductor.enabled
  return (
    <button
      className={`chip conductor-${state} prio-2`}
      disabled={busy}
      title={error ?? `${CONDUCTOR_FACTS[state]} Click to ${wish ? 'resume' : 'pause'} it.`}
      onClick={() => {
        setBusy(true)
        void postConductorSet(wish).then((r) => {
          setBusy(false)
          setError(r.ok ? null : (r.error ?? 'The hub refused the conductor change.'))
          // Re-ask /healthz either way: a 404 here IS the restarted-without-the-flag
          // case, and the refetch is what retires the chip instead of the error.
          onSet()
        })
      }}
    >
      {error !== null && '▲ '}conductor: {state}
    </button>
  )
}

const PANEL_LABELS: Record<PanelKey, string> = {
  feed: 'activity',
  notices: 'notices',
  contracts: 'contracts',
  catchup: 'catch-up',
  legend: 'key',
}

export function TopBar({
  snapshot,
  graph,
  open,
  tier,
  leaseMode,
  conductor,
  conductorLive,
  onConductorSet,
  replayOn,
  onToggleReplay,
  onToggle,
  onAllOff,
  onOpenPalette,
}: {
  snapshot: BoardSnapshot
  graph: Graph
  open: ReadonlySet<PanelKey>
  tier: OperatorTier
  /**
   * The enforcement mode this hub reported at /healthz, or null when it reported none
   * (app.tsx fetches it per SSE connection). Null renders nothing: an unknown mode is
   * not stated, the same discipline as the unmeasured fast path.
   */
  leaseMode: LeaseMode | null
  /**
   * Read from the LIVE snapshot even in replay (app.tsx): the chip is chrome that can
   * pause a live dispatcher, and a wish computed off a historical enabled bit would
   * invert against the present. Null — the hub never stated one — renders nothing.
   */
  conductor: ConductorRead | null
  /** /healthz's per-boot conductor fact; 'off' hides the chip whatever history streams. */
  conductorLive: 'off' | 'running' | 'paused' | null
  /** Called after any chip POST so app.tsx re-asks /healthz. */
  onConductorSet: () => void
  replayOn: boolean
  onToggleReplay: () => void
  onToggle: (key: PanelKey) => void
  onAllOff: () => void
  /** The palette's shortcut is the fast way in; this is the way anyone finds out it exists. */
  onOpenPalette: () => void
}) {
  const counts = { session: 0, task: 0, contract: 0, path: 0 }
  for (const n of graph.nodes) counts[n.kind] += 1
  const live = Object.values(snapshot.sessions).filter((s) => s.status === 'active').length
  const fast = fastPathReadout(snapshot.hubHealth.fastPath)
  const denials = denialTally(snapshot)

  return (
    <header className="topbar">
      <div className="topbar-left">
        <span className="brand">switchboard</span>
        <span className="repo mono prio-2">{snapshot.repo.name}</span>
        <span className="repo mono dimmed prio-3">{snapshot.repo.liveBranch}</span>
        <span className={`chip build-${snapshot.buildStatus}`}>build: {snapshot.buildStatus}</span>
        {/* Same honesty discipline as the hub's own start banner: a guarantee that can
            differ per hub is stated, not assumed. Absent until this hub states one. */}
        {leaseMode !== null && (
          <span className={`chip leases-${leaseMode} prio-2`} title={leaseModeTitle(leaseMode)}>
            leases: {leaseMode}
          </span>
        )}
        <ConductorChip conductor={conductor} live={conductorLive} tier={tier} onSet={onConductorSet} />
        {/* Calm by construction: a label, a number, no border, no color until it is slow. */}
        <span className={`metric${fast.measured ? '' : ' unmeasured'}`} title={fast.detail}>
          <span className="metric-k">fast path</span>
          <b className="metric-v">{fast.value}</b>
        </span>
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
        {/* Only there once there is something to state, and unprioritised because a
            refusal is the one thing on this rail a room actually reacts to. The
            co-located half is the honest one: those denials refused work that would
            have been safe. */}
        {denials.total > 0 && (
          <span
            className="count"
            title={`Tier-1 denials recorded since hub start: ${denials.total}. Later judged co-located by the adjudicator: ${denials.coLocated}.`}
          >
            <b>{denials.total}</b> {denials.total === 1 ? 'denial' : 'denials'}
            {denials.coLocated > 0 && <> · {denials.coLocated} co-located</>}
          </span>
        )}
        <span className="count prio-3">
          <b>{counts.path}</b> paths
        </span>
        <span className="count prio-3">
          rev <b>{snapshot.rev}</b>
        </span>
      </div>
      <div className="topbar-right">
        {tier.kind !== 'checking' && <TierChip tier={tier} />}
        {/* Control tier only, because the endpoint is: the replay slice rides the
            operator token, so a view link would only ever earn a 401 from this. */}
        {tier.kind === 'control' && (
          <button
            className={`toggle replay${replayOn ? ' on' : ''}`}
            onClick={onToggleReplay}
            title={
              replayOn
                ? 'leave replay and return to the live room'
                : "scrub the room's recorded history — the map freezes at the instant you pick"
            }
          >
            replay
          </button>
        )}
        <button
          className="toggle jump prio-2"
          onClick={onOpenPalette}
          title="Jump to any person, task, contract or leased file by typing its name."
        >
          jump <kbd>{metaKeyLabel()}K</kbd>
        </button>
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
