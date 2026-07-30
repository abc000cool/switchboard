// Activity feed (spec §24): newest first, every row edged in its actor's session color —
// humans watch agents coordinate in real time. Docked bottom-left as a floating panel;
// clicking a row focuses that session's node on the map.

import { fmtClock, laneColor, type BoardSnapshot } from '../model.ts'
import { sessionNodeId } from '../graph.ts'

const MAX_ROWS = 60

export function ActivityFeed({
  snapshot,
  onFocusSession,
}: {
  snapshot: BoardSnapshot
  onFocusSession: (nodeId: string) => void
}) {
  const rows = snapshot.activity.slice(-MAX_ROWS).reverse()
  return (
    <div className="panel feed float-panel">
      <div className="panel-title">
        activity
        <span className="chip">{snapshot.activity.length}</span>
      </div>
      <div className="feed-rows">
        {rows.length === 0 && <div className="empty">No activity yet.</div>}
        {rows.map((a, i) => {
          const who = a.sessionId ? snapshot.sessions[a.sessionId]?.humanName : undefined
          const color = laneColor(snapshot, a.sessionId)
          return (
            <div
              className={`feed-row ${a.severity}`}
              key={`${a.at}-${i}`}
              style={{ borderLeftColor: color }}
              onClick={() => {
                if (a.sessionId) onFocusSession(sessionNodeId(a.sessionId))
              }}
            >
              <span className="t">{fmtClock(a.at)}</span>
              {who && (
                <span className="who" style={{ color }}>
                  {who}
                </span>
              )}
              <span className="txt" title={a.text}>
                {a.text}
              </span>
            </div>
          )
        })}
      </div>
    </div>
  )
}
