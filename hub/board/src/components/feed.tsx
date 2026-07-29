// Activity feed (spec §24): newest first, every row colored by its actor's lane
// color — humans watch agents coordinate in real time.

import { fmtClock, laneColor, type BoardSnapshot } from '../model.ts'

export function ActivityFeed({ snapshot }: { snapshot: BoardSnapshot }) {
  const rows = snapshot.activity.slice().reverse()
  return (
    <div className="panel feed">
      <div className="panel-title">activity</div>
      <div className="feed-rows">
        {rows.length === 0 && <div className="empty">No activity yet.</div>}
        {rows.map((a, i) => {
          const who = a.sessionId ? snapshot.sessions[a.sessionId]?.humanName : undefined
          const color = laneColor(snapshot, a.sessionId)
          return (
            <div className="feed-row" key={`${a.at}-${i}`} style={{ borderLeftColor: color }}>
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
