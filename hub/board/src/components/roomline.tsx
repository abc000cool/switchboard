// The room line: the one always-visible summary on the board.
//
// The graph is the better answer to "what is coupled to what" and the worse answer to
// "who is working on what" — reading that off the map means tracing a claims edge per
// session, and a person walking up to a projector has about three seconds for the whole
// room. This line states it outright: a dot in each person's own colour, their name, the
// task in their hands, and — at the right end, in alarm styling the moment it is true —
// whatever is currently wrong.
//
// It stays one line at every width. Names that no longer fit collapse into a "+N more"
// count, and task titles are spent first, because a title is the least of the three facts.
// Everything it says is derived by `roomSummary` (readouts.ts), so the wording is pinned
// by board.test.ts rather than assembled here.

import { truncate } from '../model.ts'
import { crewFit, type RoomSummary } from '../readouts.ts'

export function RoomLine({
  summary,
  width,
  left,
  right,
  top,
  onFocusSession,
}: {
  summary: RoomSummary
  /** Pixels this line has between the open panels; `crewFit` decides how to spend them. */
  width: number
  left: number
  right: number
  top: number
  onFocusSession: (nodeId: string) => void
}) {
  const fit = crewFit(width, summary.crew.length)
  const shown = summary.crew.slice(0, fit.shown)
  const hidden = summary.crew.length - shown.length
  const withTitles = fit.withTitles

  return (
    <div className="roomline" style={{ left, right, top }}>
      <div className="roomline-crew">
        {shown.map((c) => (
          <button
            key={c.sessionId}
            className={`crew${c.taskId === null ? ' crew-free' : ''}`}
            onClick={() => onFocusSession(`s:${c.sessionId}`)}
            title={
              c.taskId === null
                ? `${c.human} · session ${c.status} · no task in progress`
                : `${c.human} · session ${c.status} · ${c.taskId} ${c.taskTitle ?? ''}`
            }
          >
            <span className="crew-dot" style={{ background: c.color }} />
            <span className="crew-name" style={{ color: c.color }}>
              {c.human}
            </span>
            {c.taskId === null ? (
              <span className="crew-none">no task</span>
            ) : (
              <>
                <span className="crew-task mono">{c.taskId}</span>
                {withTitles && c.taskTitle !== null && (
                  <span className="crew-title">{truncate(c.taskTitle, 30)}</span>
                )}
              </>
            )}
          </button>
        ))}
        {hidden > 0 && <span className="crew-more">+{hidden} more</span>}
      </div>
      <div className={`roomline-state${summary.ok ? ' ok' : ' bad'}`}>
        {!summary.ok && <span className="roomline-mark">■</span>}
        {summary.state}
      </div>
    </div>
  )
}
