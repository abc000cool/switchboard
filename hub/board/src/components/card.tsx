// The floating node card — the "nodes pop up" surface. Hovering a node raises a
// translucent blurred panel of that node's live facts beside it; clicking pins the same
// panel and enables its controls. Position is clamped on both axes so the card flips
// side rather than leaving the viewport (spec §24: nothing important off-screen).

import { useLayoutEffect, useRef, useState } from 'react'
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
  truncate,
  type BoardSnapshot,
} from '../model.ts'

const GAP = 20
const MARGIN = 10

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

function RevertControl({ taskId }: { taskId: string }) {
  const [open, setOpen] = useState(false)
  const [reason, setReason] = useState('')
  const [state, setState] = useState<'idle' | 'sending' | 'done' | 'failed'>('idle')
  const [error, setError] = useState('')
  if (!open) {
    return (
      <div className="card-actions">
        <button className="btn danger" onClick={() => setOpen(true)}>
          revert {taskId}
        </button>
        {state === 'done' && <span className="card-note ok">{taskId} is reverted out of the live branch.</span>}
        {state === 'failed' && <span className="card-note bad">{error}</span>}
      </div>
    )
  }
  return (
    <div className="card-confirm">
      <div className="card-note bad">
        Confirming rolls {taskId}'s commits out of the live branch through the build gate.
      </div>
      <input
        type="text"
        autoFocus
        placeholder="reason (required)"
        value={reason}
        onChange={(e) => setReason(e.target.value)}
      />
      <div className="card-actions">
        <button
          className="btn danger"
          disabled={reason.trim() === '' || state === 'sending'}
          onClick={() => {
            setState('sending')
            void postAction({ kind: 'revert', taskId, reason: reason.trim() }).then((res) => {
              setState(res.ok ? 'done' : 'failed')
              setError(res.error ?? 'The revert did not land.')
              if (res.ok) {
                setOpen(false)
                setReason('')
              }
            })
          }}
        >
          confirm revert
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

function SessionBody({
  snapshot,
  sessionId,
  nowSrv,
  interactive,
}: {
  snapshot: BoardSnapshot
  sessionId: string
  nowSrv: number
  interactive: boolean
}) {
  const s = snapshot.sessions[sessionId]
  if (!s) return <div className="card-empty">This session is no longer in the hub snapshot.</div>
  const leases = heldLeasesFor(snapshot, sessionId, nowSrv)
  const paths = leases.flatMap((l) => l.paths)
  const soonest = leases.reduce<number | null>((acc, l) => (acc === null ? l.expiresAt : Math.min(acc, l.expiresAt)), null)
  const task = s.currentTaskId ? snapshot.tasks[s.currentTaskId] : undefined
  const degraded = snapshot.hubHealth.degradedSessions.includes(sessionId)
  const level = divergenceLevel(s)
  return (
    <>
      <Row k="machine" v={`${s.machine} · ${s.agentKind}`} />
      <Row k="status" v={`${s.status} · ${s.health.state.replace(/_/g, '-')}`} />
      <Row k="task" v={task ? `${task.id} — ${task.title}` : 'no claimed task'} />
      {s.lastPrompt !== '' && <div className="card-quote">“{truncate(s.lastPrompt, 180)}”</div>}
      {paths.length > 0 ? (
        <div className="card-paths">
          {paths.slice(0, 6).map((p) => (
            <div key={p} className="mono">
              {p}
            </div>
          ))}
          {paths.length > 6 && <div className="mono">+{paths.length - 6} more</div>}
        </div>
      ) : (
        <Row k="paths" v="no paths leased" />
      )}
      {soonest !== null && <Row k="lease TTL" v={`${fmtCountdown(soonest - nowSrv)} remaining`} />}
      <div className={`card-diverge ${level}`}>
        <b>{s.sync.behindLive}</b> commits behind live · {fmtAgo(nowSrv - s.sync.lastPullAt)} since last pull
        {!s.sync.lastPullOk && <div>the last safe-point pull failed</div>}
      </div>
      {degraded && (
        <div className="card-note bad">
          No hook or heartbeat traffic for 90s+: L0 gating and the L1 snapshot are both failing open.
        </div>
      )}
      {s.health.lastError !== undefined && <div className="card-note bad">{truncate(s.health.lastError, 160)}</div>}
      {interactive && <ResyncControl sessionId={sessionId} humanName={s.humanName} />}
    </>
  )
}

function TaskBody({
  snapshot,
  taskId,
  interactive,
}: {
  snapshot: BoardSnapshot
  taskId: string
  interactive: boolean
}) {
  const t = snapshot.tasks[taskId]
  if (!t) return <div className="card-empty">This task is no longer in the hub snapshot.</div>
  const claimant = t.claimedBy ? snapshot.sessions[t.claimedBy] : undefined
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
      {/* Only a green-synced task has commits on live to revert (revert.ts's guard). */}
      {interactive && t.status === 'done' && t.liveSha !== undefined && <RevertControl taskId={t.id} />}
    </>
  )
}

function ContractBody({ snapshot, contractId, nowSrv }: { snapshot: BoardSnapshot; contractId: string; nowSrv: number }) {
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
        <Row
          k="parties"
          v={c.parties.map((p) => snapshot.sessions[p]?.humanName ?? p.slice(0, 8)).join(', ')}
        />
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
          v={c.settlesAt > nowSrv ? `${fmtCountdown(c.settlesAt - nowSrv)} remaining` : `closed ${fmtClock(c.settlesAt)}`}
        />
      )}
    </>
  )
}

function PathBody({ snapshot, repoPath, nowSrv }: { snapshot: BoardSnapshot; repoPath: string; nowSrv: number }) {
  const lease = leaseOnPath(snapshot, repoPath, nowSrv)
  const holder = lease ? snapshot.sessions[lease.sessionId] : undefined
  const defines = Object.values(snapshot.contracts).filter((c) => c.definedIn === repoPath)
  const consumes = Object.values(snapshot.contracts).filter((c) => c.consumedBy.includes(repoPath))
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
            <div className="card-note bad">
              {lease.deferredEdits.length} edit(s) queued behind this lease.
            </div>
          )}
        </>
      ) : (
        <Row k="lease" v="no live lease on this path" />
      )}
      {defines.length > 0 && <Row k="defines" v={defines.map((c) => c.name).join(', ')} />}
      {consumes.length > 0 && <Row k="consumes" v={consumes.map((c) => c.name).join(', ')} />}
    </>
  )
}

export function FloatingCard({
  node,
  snapshot,
  nowSrv,
  sx,
  sy,
  viewport,
  interactive,
  onClose,
}: {
  node: GraphNode
  snapshot: BoardSnapshot
  nowSrv: number
  sx: number
  sy: number
  viewport: { w: number; h: number }
  interactive: boolean
  onClose: () => void
}) {
  const ref = useRef<HTMLDivElement | null>(null)
  const [size, setSize] = useState({ w: 340, h: 220 })

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const r = el.getBoundingClientRect()
    setSize((cur) => (Math.abs(cur.w - r.width) < 1 && Math.abs(cur.h - r.height) < 1 ? cur : { w: r.width, h: r.height }))
  })

  const flipX = sx + GAP + size.w > viewport.w - MARGIN
  const rawLeft = flipX ? sx - GAP - size.w : sx + GAP
  const left = Math.min(Math.max(MARGIN, rawLeft), Math.max(MARGIN, viewport.w - size.w - MARGIN))
  const top = Math.min(Math.max(MARGIN, sy - size.h / 2), Math.max(MARGIN, viewport.h - size.h - MARGIN))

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
          <SessionBody snapshot={snapshot} sessionId={node.refId} nowSrv={nowSrv} interactive={interactive} />
        )}
        {node.kind === 'task' && <TaskBody snapshot={snapshot} taskId={node.refId} interactive={interactive} />}
        {node.kind === 'contract' && <ContractBody snapshot={snapshot} contractId={node.refId} nowSrv={nowSrv} />}
        {node.kind === 'path' && <PathBody snapshot={snapshot} repoPath={node.refId} nowSrv={nowSrv} />}
      </div>
    </div>
  )
}
