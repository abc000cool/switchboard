// Notifications panel (spec §24): the operational stream — every notice addressed
// to the dashboard, filterable by severity, with per-session drill-down driven by the
// focused graph node. Hosts the one-line note input (the third and last human control).

import { useState } from 'react'
import type { NoticeSeverity } from '../../../src/types.ts'
import { dashboardNotices, fmtClock, laneColor, postAction, type BoardSnapshot } from '../model.ts'

const SEVERITIES: NoticeSeverity[] = ['block', 'warn', 'info']

export function NotificationsPanel({
  snapshot,
  sevFilter,
  onToggleSev,
  drillId,
  onClearDrill,
}: {
  snapshot: BoardSnapshot
  sevFilter: ReadonlySet<NoticeSeverity>
  onToggleSev: (sev: NoticeSeverity) => void
  drillId: string | null
  onClearDrill: () => void
}) {
  const [note, setNote] = useState('')
  const [sending, setSending] = useState(false)

  const all = dashboardNotices(snapshot)
  const counts = { block: 0, warn: 0, info: 0 } as Record<NoticeSeverity, number>
  for (const n of all) counts[n.severity] += 1
  const rows = all.filter(
    (n) => sevFilter.has(n.severity) && (drillId === null || n.relatedSessionId === drillId),
  )
  const drillName = drillId ? (snapshot.sessions[drillId]?.humanName ?? drillId.slice(0, 8)) : null

  const sendNote = async (): Promise<void> => {
    const text = note.trim()
    if (!text || sending) return
    setSending(true)
    const res = await postAction({ kind: 'note', text })
    setSending(false)
    if (res.ok) setNote('')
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
        {drillName && (
          <button className="drill-chip" onClick={onClearDrill}>
            focused: {drillName} ✕
          </button>
        )}
      </div>
      <div className="notice-rows">
        {rows.length === 0 && <div className="empty">No notices match the current filters.</div>}
        {rows.map((n) => (
          <div className={`notice-row ${n.severity}`} key={n.id}>
            <div className="notice-head">
              <span>{fmtClock(n.at)}</span>
              <span>{n.kind}</span>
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
    </div>
  )
}
