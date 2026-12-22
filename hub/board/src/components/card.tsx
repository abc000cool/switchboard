// The floating node card — the "nodes pop up" surface. Hovering a node raises a
// translucent blurred panel of that node's live facts beside it; clicking pins the same
// panel and enables its controls. Position is clamped on both axes so the card flips
// side rather than leaving the viewport (spec §24: nothing important off-screen).
//
// Every control takes an operator token, and they show in two ranks. The §24 human
// controls (resync, revert) sit in the open on the pinned card, because the board is
// meant to offer them. The operator
// escape hatches — force-release and cancel — take another session's scope away, so they
// live folded behind one small line: the board stays a window that happens to have a
// hatch, not a control panel (spec §24). Both hatches ask for a typed reason and a
// second click, exactly as revert does.

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { GraphNode } from '../graph.ts'
import {
  divergenceLevel,
  fmtAgo,
  fmtClock,
  fmtCountdown,
  heldLeasesFor,
  laneColor,
  leaseOnPath,
  postAction,
  postOps,
  truncate,
  useServerNowUnlessFrozen,
  type BoardSnapshot,
} from '../model.ts'
import { CONTROL_HINT, type OperatorTier } from '../session.ts'
import {
  denialsForSession,
  denialsOnPath,
  overlapStatement,
  overlapVerdictStatement,
  overlapsAsEditor,
  overlapsForHolder,
  overlapsOnLease,
  type OverlapReadout,
  type OverlapViewpoint,
} from '../readouts.ts'
import { placeCard } from '../labels.ts'

/**
 * The card body scrolls, so anything a click reveals can open below the fold — a control
 * you have to go looking for is a control you did not offer. Whatever this ref is on
 * brings itself into the card's own scroll box the moment it appears.
 */
function useRevealed(open: boolean) {
  const ref = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    if (open) ref.current?.scrollIntoView({ block: 'nearest' })
  }, [open])
  return ref
}

function Row({ k, v, mono }: { k: string; v: string; mono?: boolean }) {
  return (
    <div className="card-row">
      <span className="card-k">{k}</span>
      <span className={mono ? 'card-v mono' : 'card-v'}>{v}</span>
    </div>
  )
}

function ResyncControl({ sessionId, humanName }: { sessionId: string; humanName: string }) {
  const [state, setState] = useState<'idle' | 'sending' | 'sent' | 'failed'>('idle')
  const [error, setError] = useState('')
  return (
    <div className="card-actions">
      <button
        className="btn"
        disabled={state === 'sending'}
        onClick={() => {
          setState('sending')
          void postAction({ kind: 'resync', sessionId }).then((res) => {
            setState(res.ok ? 'sent' : 'failed')
            setError(res.error ?? '')
          })
        }}
      >
        ⟳ pause and resync
      </button>
      {state === 'sent' && <span className="card-note ok">{humanName}'s next safe point pulls the live branch.</span>}
      {state === 'failed' && <span className="card-note bad">{error || 'The hub did not accept the resync.'}</span>}
    </div>
  )
}

/**
 * One irreversible action: a button, then a stated consequence plus a required reason,
 * then a confirm. Every destructive control on the board is an instance of this — the
 * reason is not optional because the hub quotes it verbatim into the activity feed and
 * into the notice the affected session reads.
 *
 * `requireReason={false}` is for the one action whose wire carries no reason field
 * (MULTIPLAYER §8's resume cancel): asking for words that the hub would then drop on the
 * floor is worse than not asking. The stated consequence and the second click stay.
 */
export function ConfirmAction({
  label,
  warning,
  confirmLabel,
  successText,
  run,
  requireReason = true,
}: {
  label: string
  warning: string
  confirmLabel: string
  successText: string
  run: (reason: string) => Promise<{ ok: boolean; detail?: string; error?: string }>
  requireReason?: boolean
}) {
  const [open, setOpen] = useState(false)
  const [reason, setReason] = useState('')
  const [state, setState] = useState<'idle' | 'sending' | 'done' | 'failed'>('idle')
  const [message, setMessage] = useState('')
  const confirmRef = useRevealed(open)

  if (!open) {
    return (
      <div className="card-actions">
        <button className="btn danger" onClick={() => setOpen(true)}>
          {label}
        </button>
        {state === 'done' && <span className="card-note ok">{message || successText}</span>}
        {state === 'failed' && <span className="card-note bad">{message}</span>}
      </div>
    )
  }
  return (
    <div className="card-confirm" ref={confirmRef}>
      <div className="card-note bad">{warning}</div>
      {requireReason && (
        <input
          type="text"
          autoFocus
          placeholder="reason (required)"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
        />
      )}
      <div className="card-actions">
        <button
          className="btn danger"
          disabled={(requireReason && reason.trim() === '') || state === 'sending'}
          onClick={() => {
            setState('sending')
            void run(reason.trim()).then((res) => {
              setState(res.ok ? 'done' : 'failed')
              setMessage(res.ok ? (res.detail ?? successText) : (res.error ?? 'The hub did not accept the action.'))
              if (res.ok) {
                setOpen(false)
                setReason('')
              }
            })
          }}
        >
          {confirmLabel}
        </button>
        <button
          className="btn"
          onClick={() => {
            setOpen(false)
            setState('idle')
          }}
        >
          cancel
        </button>
      </div>
    </div>
  )
}

function RevertControl({ taskId }: { taskId: string }) {
  return (
    <ConfirmAction
      label={`revert ${taskId}`}
      warning={`Confirming rolls ${taskId}'s commits out of the live branch through the build gate.`}
      confirmLabel="confirm revert"
      successText={`${taskId} is reverted out of the live branch.`}
      run={(reason) => postAction({ kind: 'revert', taskId, reason })}
    />
  )
}

/**
 * Force-release is a session-level action even when it is reached from a path: ops.ts
 * frees everything the holder holds, so the warning states that rather than implying the
 * one path under the cursor is all that moves.
 */
function ForceReleaseControl({
  sessionId,
  humanName,
  pathCount,
}: {
  sessionId: string
  humanName: string
  pathCount: number
}) {
  return (
    <ConfirmAction
      label="force-release lease"
      warning={`Confirming frees all ${pathCount} path(s) ${humanName}'s session holds, drains any edits queued behind them into sequencing notices, and returns an in-progress task to the open pool. ${humanName}'s agent learns this as a notice on its next hook.`}
      confirmLabel="confirm force-release"
      successText={`${humanName}'s lease is released.`}
      run={(reason) => postOps({ kind: 'force_release', sessionId, reason })}
    />
  )
}

function CancelTaskControl({ taskId }: { taskId: string }) {
  return (
    <ConfirmAction
      label={`cancel ${taskId}`}
      warning={`Confirming returns ${taskId} to the open pool and frees the leases tagged with it. No git runs: the micro-commits already on the session branch stay where they are.`}
      confirmLabel="confirm cancel"
      successText={`${taskId} is back in the open pool.`}
      run={(reason) => postOps({ kind: 'cancel_task', taskId, reason })}
    />
  )
}

/** The fold the escape hatches live behind — closed until an operator asks for it. */
function OperatorActions({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false)
  const ref = useRevealed(open)
  return (
    <div className="card-ops" ref={ref}>
      <button className="ops-toggle" onClick={() => setOpen((cur) => !cur)} aria-expanded={open}>
        <span className="ops-caret">{open ? '▾' : '▸'}</span> operator actions
      </button>
      {open && <div className="card-ops-body">{children}</div>}
    </div>
  )
}

/** The denial log, from both ends: refusals this session took and refusals it caused. */
function DenialBlock({ snapshot, sessionId }: { snapshot: BoardSnapshot; sessionId: string }) {
  const d = denialsForSession(snapshot, sessionId)
  if (d.denied + d.blocked === 0) return null
  return (
    <div className="card-denials">
      <b>{d.denied}</b> edit(s) refused here · <b>{d.blocked}</b> refused behind this lease
      {d.coLocated > 0 && (
        <div className="card-note bad">
          {d.coLocated} of them the adjudicator later judged co-located: that work would have been safe.
        </div>
      )}
    </div>
  )
}

/**
 * One overlap ledger entry as a stated fact (readouts.ts builds the words): who else is
 * editing, how much, and the adjudicator's verdict when one is recorded. An overlap
 * with no verdict is stated as an overlap and nothing more — whether an adjudication
 * ever arrives depends on this hub having a model, which the board does not know.
 */
function OverlapLine({ o, view, nowSrv }: { o: OverlapReadout; view: OverlapViewpoint; nowSrv: number }) {
  const verdict = overlapVerdictStatement(o, view)
  return (
    <div className={`card-note${o.verdict === 'incompatible' ? ' bad' : ''}`}>
      {overlapStatement(o, view)} ({o.editCount} edit{o.editCount === 1 ? '' : 's'}, last {fmtAgo(nowSrv - o.lastAt)}{' '}
      ago)
      {verdict !== null && <div>{verdict}</div>}
    </div>
  )
}

/** The overlap ledger from both ends: on leases this session holds, and on leases of
 *  others this session is recorded as editing under (the advisory ladder). */
function OverlapBlock({ snapshot, sessionId, nowSrv }: { snapshot: BoardSnapshot; sessionId: string; nowSrv: number }) {
  const held = overlapsForHolder(snapshot, sessionId, nowSrv)
  const editing = overlapsAsEditor(snapshot, sessionId, nowSrv)
  if (held.length === 0 && editing.length === 0) return null
  return (
    <>
      {held.map((o) => (
        <OverlapLine key={`h:${o.leaseId}:${o.otherSessionId}`} o={o} view="holder" nowSrv={nowSrv} />
      ))}
      {editing.map((o) => (
        <OverlapLine key={`e:${o.leaseId}:${o.otherSessionId}`} o={o} view="editor" nowSrv={nowSrv} />
      ))}
    </>
  )
}

/**
 * The session's facts and per-session controls. Rendered in two places: the hover card
 * (interactive=false, facts only) and the session drawer (interactive=true) — the drawer
 * replaced the pinned session card when the conversation pane arrived (MULTIPLAYER §§1–3).
 * Controls render at the control tier alone; the drawer states the view-tier fact once,
 * so this body stays silent about what it is not showing.
 */
export function SessionBody({
  snapshot,
  sessionId,
  nowSrv,
  interactive,
  tier,
  compact,
}: {
  snapshot: BoardSnapshot
  sessionId: string
  nowSrv: number
  interactive: boolean
  tier: OperatorTier
  /**
   * The drawer at control tier: the header already names the machine and the
   * conversation opens with the human's own prompt, so those two rows stand down and
   * the space goes to the facts nothing else carries (lease TTL, divergence).
   */
  compact?: boolean
}) {
  const s = snapshot.sessions[sessionId]
  if (!s) return <div className="card-empty">This session is no longer in the hub snapshot.</div>
  const leases = heldLeasesFor(snapshot, sessionId, nowSrv)
  const paths = leases.flatMap((l) => l.paths)
  const soonest = leases.reduce<number | null>(
    (acc, l) => (acc === null ? l.expiresAt : Math.min(acc, l.expiresAt)),
    null,
  )
  const task = s.currentTaskId ? snapshot.tasks[s.currentTaskId] : undefined
  const degraded = snapshot.hubHealth.degradedSessions.includes(sessionId)
  const level = divergenceLevel(s)
  const controls = interactive && tier.kind === 'control'
  return (
    <>
      {!compact && <Row k="machine" v={`${s.machine} · ${s.agentKind}`} />}
      <Row k="status" v={`${s.status} · ${s.health.state.replace(/_/g, '-')}`} />
      <Row k="task" v={task ? `${task.id} — ${task.title}` : 'none claimed'} />
      {/* The two alarm rows sit directly under the identity rows, ahead of the file list
          and the controls. In the drawer this block scrolls at a 720p projector height,
          and what falls below the fold has to be the inventory, never the warnings —
          divergence and refusals are the reason an operator opened the panel. */}
      <div className={`card-diverge ${level}`}>
        <b>{s.sync.behindLive}</b> commits behind live · {fmtAgo(nowSrv - s.sync.lastPullAt)} since last pull
        {!s.sync.lastPullOk && <div>the last safe-point pull failed</div>}
      </div>
      <DenialBlock snapshot={snapshot} sessionId={sessionId} />
      <OverlapBlock snapshot={snapshot} sessionId={sessionId} nowSrv={nowSrv} />
      {!compact && s.lastPrompt !== '' && <div className="card-quote">“{truncate(s.lastPrompt, 180)}”</div>}
      {paths.length > 0 ? (
        <>
          <Row k="holding" v={`${paths.length} file${paths.length === 1 ? '' : 's'} (leased)`} />
          <div className="card-paths">
            {paths.slice(0, 6).map((p) => (
              <div key={p} className="mono">
                {p}
              </div>
            ))}
            {paths.length > 6 && <div className="mono">+{paths.length - 6} more</div>}
          </div>
        </>
      ) : (
        <Row k="holding" v="no files (no live lease)" />
      )}
      {soonest !== null && <Row k="holds them for" v={`${fmtCountdown(soonest - nowSrv)} (lease TTL)`} />}
      {degraded && (
        <div className="card-note bad">
          No hook or heartbeat traffic for 90s+: L0 gating and the L1 snapshot are both failing open.
        </div>
      )}
      {s.health.lastError !== undefined && <div className="card-note bad">{truncate(s.health.lastError, 160)}</div>}
      {controls && <ResyncControl sessionId={sessionId} humanName={s.humanName} />}
      {controls && (
        <OperatorActions>
          {paths.length > 0 ? (
            <ForceReleaseControl sessionId={sessionId} humanName={s.humanName} pathCount={paths.length} />
          ) : (
            <div className="card-note">{s.humanName}'s session holds no lease to release.</div>
          )}
        </OperatorActions>
      )}
    </>
  )
}

function TaskBody({
  snapshot,
  taskId,
  interactive,
  tier,
}: {
  snapshot: BoardSnapshot
  taskId: string
  interactive: boolean
  tier: OperatorTier
}) {
  const t = snapshot.tasks[taskId]
  if (!t) return <div className="card-empty">This task is no longer in the hub snapshot.</div>
  const claimant = t.claimedBy ? snapshot.sessions[t.claimedBy] : undefined
  const control = tier.kind === 'control'
  return (
    <>
      <Row k="area" v={t.area} />
      <Row k="status" v={t.status.replace(/_/g, ' ')} />
      <Row k="claimed by" v={claimant ? `${claimant.humanName} · ${claimant.machine}` : 'unclaimed'} />
      {t.dependsOn.length > 0 && <Row k="depends on" v={t.dependsOn.join(', ')} />}
      {t.suggestedPaths.length > 0 && (
        <div className="card-paths">
          {t.suggestedPaths.slice(0, 5).map((p) => (
            <div key={p} className="mono">
              {p}
            </div>
          ))}
        </div>
      )}
      {t.liveSha !== undefined && <Row k="live sha" v={t.liveSha.slice(0, 10)} mono />}
      {t.summary !== undefined && <div className="card-quote">{truncate(t.summary, 220)}</div>}
      {t.handoffPacket !== undefined && (
        <div className="card-packet">
          <div className="card-k">handoff packet</div>
          <div>{truncate(t.handoffPacket, 420)}</div>
        </div>
      )}
      {/* Only a green-synced task has commits on live to revert (revert.ts's guard).
          Revert moved to the control tier with the operator token (MULTIPLAYER §5), so
          the view tier gets the stated fact where the button would be. */}
      {interactive &&
        t.status === 'done' &&
        t.liveSha !== undefined &&
        (control ? <RevertControl taskId={t.id} /> : <div className="card-note">{CONTROL_HINT}</div>)}
      {interactive && (
        <OperatorActions>
          {!control ? (
            <div className="card-note">{CONTROL_HINT}</div>
          ) : t.status === 'done' ? (
            <div className="card-note">
              {t.id} is done: its work is on {snapshot.repo.liveBranch}, so revert is what unmakes it — the revert
              commit goes through the build gate, and cancel touches no git at all.
            </div>
          ) : (
            <CancelTaskControl taskId={t.id} />
          )}
        </OperatorActions>
      )}
    </>
  )
}

function ContractBody({
  snapshot,
  contractId,
  nowSrv,
}: {
  snapshot: BoardSnapshot
  contractId: string
  nowSrv: number
}) {
  const c = snapshot.contracts[contractId]
  if (!c) return <div className="card-empty">This contract is no longer in the hub snapshot.</div>
  const changedBy = c.lastChangedBy ? snapshot.sessions[c.lastChangedBy]?.humanName : undefined
  return (
    <>
      <Row k="kind" v={c.kind.replace(/_/g, ' ')} />
      <Row k="lifecycle" v={`${c.lifecycle} · v${c.version}`} />
      <Row k="defined in" v={c.definedIn} mono />
      <Row k="consumers" v={c.consumedBy.length === 0 ? 'none recorded' : `${c.consumedBy.length}`} />
      {c.consumedBy.length > 0 && (
        <div className="card-paths">
          {c.consumedBy.slice(0, 5).map((p) => (
            <div key={p} className="mono">
              {p}
            </div>
          ))}
          {c.consumedBy.length > 5 && <div className="mono">+{c.consumedBy.length - 5} more</div>}
        </div>
      )}
      {changedBy !== undefined && <Row k="last changed by" v={changedBy} />}
      {c.parties.length > 0 && (
        <Row k="parties" v={c.parties.map((p) => snapshot.sessions[p]?.humanName ?? p.slice(0, 8)).join(', ')} />
      )}
      {c.proposedShape !== undefined && (
        <div className="card-packet">
          <div className="card-k">proposed shape</div>
          <div className="mono">{truncate(c.proposedShape, 300)}</div>
        </div>
      )}
      {c.settlesAt !== undefined && (
        <Row
          k="settling window"
          v={
            c.settlesAt > nowSrv ? `${fmtCountdown(c.settlesAt - nowSrv)} remaining` : `closed ${fmtClock(c.settlesAt)}`
          }
        />
      )}
    </>
  )
}

function PathBody({
  snapshot,
  repoPath,
  nowSrv,
  interactive,
  tier,
}: {
  snapshot: BoardSnapshot
  repoPath: string
  nowSrv: number
  interactive: boolean
  tier: OperatorTier
}) {
  const lease = leaseOnPath(snapshot, repoPath, nowSrv)
  const holder = lease ? snapshot.sessions[lease.sessionId] : undefined
  const defines = Object.values(snapshot.contracts).filter((c) => c.definedIn === repoPath)
  const consumes = Object.values(snapshot.contracts).filter((c) => c.consumedBy.includes(repoPath))
  const denials = denialsOnPath(snapshot, repoPath)
  const holderPaths = holder ? heldLeasesFor(snapshot, holder.id, nowSrv).flatMap((l) => l.paths).length : 0
  return (
    <>
      <div className="card-paths">
        <div className="mono">{repoPath}</div>
      </div>
      {lease && holder ? (
        <>
          <Row k="held by" v={`${holder.humanName} · ${holder.machine}`} />
          <Row k="until" v={`${fmtClock(lease.expiresAt)} · ${fmtCountdown(lease.expiresAt - nowSrv)} remaining`} />
          <Row k="edits" v={`${lease.editCount}`} />
          {lease.intent !== '' && <div className="card-quote">“{truncate(lease.intent, 160)}”</div>}
          {lease.deferredEdits.length > 0 && (
            <div className="card-note bad">{lease.deferredEdits.length} edit(s) queued behind this lease.</div>
          )}
          {overlapsOnLease(snapshot, lease).map((o) => (
            <OverlapLine key={o.otherSessionId} o={o} view="path" nowSrv={nowSrv} />
          ))}
        </>
      ) : (
        <Row k="held" v="free — nobody is editing it (no live lease)" />
      )}
      {denials.length > 0 && (
        <div className="card-denials">
          <b>{denials.length}</b> edit(s) refused on this path · last at {fmtClock(denials[0]!.at)}
        </div>
      )}
      {defines.length > 0 && <Row k="defines" v={defines.map((c) => c.name).join(', ')} />}
      {consumes.length > 0 && <Row k="consumes" v={consumes.map((c) => c.name).join(', ')} />}
      {interactive && lease && holder && (
        <OperatorActions>
          {tier.kind === 'control' ? (
            <ForceReleaseControl sessionId={holder.id} humanName={holder.humanName} pathCount={holderPaths} />
          ) : (
            <div className="card-note">{CONTROL_HINT}</div>
          )}
        </OperatorActions>
      )}
    </>
  )
}

export function FloatingCard({
  node,
  snapshot,
  clockOffset,
  frozenNow,
  sx,
  sy,
  sr,
  viewport,
  interactive,
  tier,
  onClose,
}: {
  node: GraphNode
  snapshot: BoardSnapshot
  /**
   * The card is where the board's per-second clock lives: a lease TTL and an ago-counter
   * have to age while a human reads them, and nothing else on the surface does. Ticking
   * here means one open card re-renders, not the graph behind it.
   */
  clockOffset: number
  /** In replay this is the frozen instant, and the clock above does not tick at all. */
  frozenNow: number | null
  /** Node centre in screen pixels. */
  sx: number
  sy: number
  /** Node radius in screen pixels — the card clears this, not the centre. */
  sr: number
  viewport: { w: number; h: number }
  interactive: boolean
  tier: OperatorTier
  onClose: () => void
}) {
  const ref = useRef<HTMLDivElement | null>(null)
  const [size, setSize] = useState({ w: 340, h: 220 })
  const nowSrv = useServerNowUnlessFrozen(clockOffset, frozenNow)

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const r = el.getBoundingClientRect()
    setSize((cur) =>
      Math.abs(cur.w - r.width) < 1 && Math.abs(cur.h - r.height) < 1 ? cur : { w: r.width, h: r.height },
    )
  })

  const { left, top } = placeCard({ sx, sy, sr, w: size.w, h: size.h, viewport })

  const accent = node.kind === 'session' ? laneColor(snapshot, node.refId) : node.color

  return (
    <div
      ref={ref}
      className={`float-card ${node.kind}${interactive ? ' pinned' : ''}`}
      style={{ left, top, borderColor: accent }}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div className="card-head">
        <span className="card-kind" style={{ background: accent }}>
          {node.kind}
        </span>
        <span className="card-title">{node.label}</span>
        <span className="card-badge">{node.badge}</span>
        {interactive && (
          <button className="card-x" title="close this card" onClick={onClose}>
            ✕
          </button>
        )}
      </div>
      <div className="card-body">
        {node.kind === 'session' && (
          <SessionBody
            snapshot={snapshot}
            sessionId={node.refId}
            nowSrv={nowSrv}
            interactive={interactive}
            tier={tier}
          />
        )}
        {node.kind === 'task' && (
          <TaskBody snapshot={snapshot} taskId={node.refId} interactive={interactive} tier={tier} />
        )}
        {node.kind === 'contract' && <ContractBody snapshot={snapshot} contractId={node.refId} nowSrv={nowSrv} />}
        {node.kind === 'path' && (
          <PathBody snapshot={snapshot} repoPath={node.refId} nowSrv={nowSrv} interactive={interactive} tier={tier} />
        )}
      </div>
    </div>
  )
}
