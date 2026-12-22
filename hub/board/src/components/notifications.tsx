// Notifications panel (spec §24): the operational stream — every notice addressed
// to the dashboard, filterable by severity, with per-session drill-down driven by the
// focused graph node. Hosts the one-line note input (the third and last human control),
// for an operator: a note reaches every agent, so a view link gets the reason instead.
//
// Two lanes, not one. Event notices (a denial, a conflict, a sync) are news and read at
// full contrast; `progress` notices are inferred ambient status on a throttle (§18), so
// they take a quieter lane with their own caret and can be muted outright — that way an
// hour of "Maya's session: 14 edits" never buries the one denial that matters.

import { useState } from 'react'
import type { NoticeSeverity } from '../../../src/types.ts'
import { dashboardNotices, fmtClock, laneColor, postAction, type BoardSnapshot } from '../model.ts'
import { ambientCount, isAmbient, noticeMark, noticeRowClass } from '../readouts.ts'
import { noteGate, type OperatorTier } from '../session.ts'

const SEVERITIES: NoticeSeverity[] = ['block', 'warn', 'info']

export function NotificationsPanel({
  snapshot,
  sevFilter,
  onToggleSev,
  showProgress,
  onToggleProgress,
  drillId,
  onClearDrill,
  tier,
}: {
  snapshot: BoardSnapshot
  sevFilter: ReadonlySet<NoticeSeverity>
  onToggleSev: (sev: NoticeSeverity) => void
  showProgress: boolean
  onToggleProgress: () => void
  drillId: string | null
  onClearDrill: () => void
  tier: OperatorTier
}) {
  const [note, setNote] = useState('')
  const [sending, setSending] = useState(false)
  const [error, setError] = useState('')
  const gate = noteGate(tier)

  const all = dashboardNotices(snapshot)
  const counts = { block: 0, warn: 0, info: 0 } as Record<NoticeSeverity, number>
  for (const n of all) counts[n.severity] += 1
  const progress = ambientCount(all)
  const rows = all.filter(
    (n) =>
      sevFilter.has(n.severity) &&
      (showProgress || !isAmbient(n)) &&
      (drillId === null || n.relatedSessionId === drillId),
  )
  const drillName = drillId ? (snapshot.sessions[drillId]?.humanName ?? drillId.slice(0, 8)) : null

  const sendNote = async (): Promise<void> => {
    const text = note.trim()
    if (!text || sending) return
    setSending(true)
    setError('')
    const res = await postAction({ kind: 'note', text })
    setSending(false)
    if (res.ok) setNote('')
    else setError(res.error ?? 'The hub did not accept the note.')
  }

  return (
    <div className="panel notices float-panel">
      <div className="panel-title">
        notifications
        <span className="chip">{all.length}</span>
      </div>
      <div className="sev-filters">
        {SEVERITIES.map((sev) => (
          <button
            key={sev}
            className={`sev-btn ${sev}${sevFilter.has(sev) ? ' on' : ''}`}
            onClick={() => onToggleSev(sev)}
          >
            {sev} {counts[sev]}
          </button>
        ))}
        {progress > 0 && (
          <button
            className={`sev-btn progress${showProgress ? ' on' : ''}`}
            onClick={onToggleProgress}
            title="Progress notices are inferred from edit counts and build signals; the hub routes them to this board alone."
          >
            ▸ progress {progress}
          </button>
        )}
        {drillName && (
          <button className="drill-chip" onClick={onClearDrill}>
            focused: {drillName} ✕
          </button>
        )}
      </div>
      <div className="notice-rows">
        {/* An empty stream and a filtered-out stream are different facts. */}
        {rows.length === 0 && (
          <div className="empty">{all.length === 0 ? 'No notices yet.' : 'No notices match the current filters.'}</div>
        )}
        {rows.map((n) => (
          <div className={noticeRowClass(n)} key={n.id}>
            <div className="notice-head">
              {/* Shape first: severity never reaches the room as color alone. */}
              <span className={`notice-mark ${n.severity}`} title={n.severity}>
                {noticeMark(n)}
              </span>
              <span>{fmtClock(n.at)}</span>
              <span className="notice-kind">{n.kind.replace(/_/g, ' ')}</span>
              {n.relatedSessionId && (
                <span style={{ color: laneColor(snapshot, n.relatedSessionId) }}>
                  {snapshot.sessions[n.relatedSessionId]?.humanName ?? n.relatedSessionId.slice(0, 8)}
                </span>
              )}
            </div>
            <div className="notice-msg">{n.message}</div>
          </div>
        ))}
      </div>
      {error !== '' && <div className="card-note bad note-line">{error}</div>}
      {gate !== null ? (
        <div className="card-note note-line">{gate}</div>
      ) : (
        <div className="note-input">
          <input
            type="text"
            placeholder="note to the room…"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void sendNote()
            }}
          />
          <button className="btn" disabled={sending || note.trim() === ''} onClick={() => void sendNote()}>
            send
          </button>
        </div>
      )}
    </div>
  )
}
