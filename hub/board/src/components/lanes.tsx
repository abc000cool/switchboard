// Per-session lanes (spec §24): header with identity + badges, body with task /
// held paths / intent / TTL bar / last three events, side with rich status line
// and the §8 divergence meter. The header's ⟳ is one of the three human controls.

import { LEASE_TTL_MS } from '../../../src/leases.ts'
import type { Session } from '../../../src/types.ts'
import {
  divergenceLevel,
  fmtAgo,
  fmtClock,
  fmtCountdown,
  heldLease,
  postAction,
  truncate,
  type BoardSnapshot,
} from '../model.ts'

function TtlBar({ expiresAt, nowSrv }: { expiresAt: number; nowSrv: number }) {
  const remaining = Math.max(0, expiresAt - nowSrv)
  const frac = Math.min(1, remaining / LEASE_TTL_MS)
  const cls = frac < 0.1 ? 'ttl-fill crit' : frac < 0.25 ? 'ttl-fill low' : 'ttl-fill'
  return (
    <div className="ttl">
      <span>lease</span>
      <div className="ttl-track">
        <div className={cls} style={{ width: `${(frac * 100).toFixed(2)}%` }} />
      </div>
      <span>{fmtCountdown(remaining)}</span>
    </div>
  )
}

function Lane({
  snapshot,
  session,
  nowSrv,
  drilled,
  onDrill,
}: {
  snapshot: BoardSnapshot
  session: Session
  nowSrv: number
  drilled: boolean
  onDrill: (sessionId: string) => void
}) {
  const lease = heldLease(snapshot, session.id, nowSrv)
  const task = session.currentTaskId ? (snapshot.tasks[session.currentTaskId] ?? null) : null
  const degraded = snapshot.hubHealth.degradedSessions.includes(session.id)
  const acts = snapshot.activity.filter((a) => a.sessionId === session.id).slice(-3).reverse()
  const divLevel = divergenceLevel(session)
  const paths = lease?.paths ?? []

  return (
    <section className={`lane${session.status === 'gone' ? ' gone' : ''}`} style={{ borderLeftColor: session.color }}>
      <header className={`lane-head${drilled ? ' drilled' : ''}`} onClick={() => onDrill(session.id)}>
        <div className="lane-name">
          <span className="dot" style={{ background: session.color }} />
          {session.humanName}
          <button
            className="btn"
            title={`pause-and-resync ${session.humanName}'s session`}
            onClick={(e) => {
              e.stopPropagation()
              void postAction({ kind: 'resync', sessionId: session.id })
            }}
          >
            ⟳ resync
          </button>
        </div>
        <div className="lane-sub">
          {session.machine} · {session.agentKind}
        </div>
        <div className="badges">
          <span className="badge">{session.status}</span>
          {degraded && (
            <span
              className="badge warn"
              title="No hook or heartbeat traffic from this clone for 90s+: the hub is not gating its edits (L0) and its local lease snapshot is past the 90s trust window (L1). Both tiers fail open."
            >
              L0/L1 degraded
            </span>
          )}
          {!session.sync.lastPullOk && (
            <span
              className="badge alarm"
              title="The clone's last safe-point pull of the live branch failed; it retries at the next safe point. Divergence keeps counting until a pull succeeds."
            >
              sync failed
            </span>
          )}
        </div>
      </header>

      <div className="lane-body">
        <div className="lane-task">
          {task ? (
            <>
              <span className="task-id">{task.id}</span>
              {task.title}
            </>
          ) : (
            <span style={{ color: 'var(--ink-2)' }}>no claimed task</span>
          )}
        </div>
        {paths.length > 0 && (
          <div className="lane-paths" title={paths.join(', ')}>
            {paths.slice(0, 4).join('  ')}
            {paths.length > 4 ? `  +${paths.length - 4} more` : ''}
          </div>
        )}
        {session.lastPrompt && <div className="lane-intent">“{truncate(session.lastPrompt, 110)}”</div>}
        {lease && <TtlBar expiresAt={lease.expiresAt} nowSrv={nowSrv} />}
        <div className="lane-acts">
          {acts.map((a, i) => (
            <div key={`${a.at}-${i}`}>
              {fmtClock(a.at)} {a.text}
            </div>
          ))}
        </div>
      </div>

      <div className="lane-side">
        <div className="status-line">
          {session.health.state.replace('_', '-')} · {session.status}
          {session.health.lastError && <span className="err" title={session.health.lastError}>{truncate(session.health.lastError, 40)}</span>}
        </div>
        <div className={`divergence ${divLevel}`}>
          <b>{session.sync.behindLive}</b> behind live · {fmtAgo(nowSrv - session.sync.lastPullAt)} since pull
          {!session.sync.lastPullOk && <div>last pull failed</div>}
        </div>
      </div>
    </section>
  )
}

export function Lanes({
  snapshot,
  sessions,
  nowSrv,
  drillId,
  onDrill,
}: {
  snapshot: BoardSnapshot
  sessions: Session[]
  nowSrv: number
  drillId: string | null
  onDrill: (sessionId: string) => void
}) {
  return (
    <div className="lanes">
      {sessions.length === 0 && (
        <div className="panel">
          <div className="empty">No sessions have registered with this hub.</div>
        </div>
      )}
      {sessions.map((s) => (
        <Lane key={s.id} snapshot={snapshot} session={s} nowSrv={nowSrv} drilled={drillId === s.id} onDrill={onDrill} />
      ))}
    </div>
  )
}
