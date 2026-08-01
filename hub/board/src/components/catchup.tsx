// What changed while nobody was reading: the panel for the person who walks back to the
// wall after ten minutes, or alt-tabs back into a board that has been running without
// them. Every fact on it is read out of the ordinary snapshot against one mark in time
// (readouts.ts `catchUp`) — there is no catch-up endpoint and this asks for none.
//
// The mark is stated, never implied. `away` is the moment this tab actually went to the
// background, which is the only "while I was away" the browser can vouch for; the fixed
// windows are the honest fallback for a board on a projector that nobody ever backgrounds.
//
// When the hub's record does not reach back as far as the mark — a capped log has dropped
// it, or the hub was not running yet — the panel says so instead of reporting a quiet ten
// minutes: a catch-up that misses what it cannot see is worse than no catch-up at all.

import { fmtAgo, fmtClock, laneColor, useServerNow, type BoardSnapshot } from '../model.ts'
import { activityMark, catchUp, catchUpPhrases } from '../readouts.ts'
import { sessionNodeId } from '../graph.ts'

/** The fixed windows offered beside the away mark, longest last. */
const WINDOWS: { ms: number; label: string }[] = [
  { ms: 10 * 60_000, label: '10m' },
  { ms: 60 * 60_000, label: '1h' },
]

export type CatchUpSince = { kind: 'away'; at: number } | { kind: 'window'; ms: number }

/** What the panel opens on when a person asked for it rather than returning to it. */
export const DEFAULT_SINCE: CatchUpSince = { kind: 'window', ms: 10 * 60_000 }

export function CatchUpPanel({
  snapshot,
  clockOffset,
  since,
  awayAt,
  onSetSince,
  onFocusSession,
  onClose,
}: {
  snapshot: BoardSnapshot
  /** A window mark slides with the clock, so this panel keeps one of its own. */
  clockOffset: number
  since: CatchUpSince
  /** When this tab last went to the background; null while it never has. */
  awayAt: number | null
  onSetSince: (since: CatchUpSince) => void
  onFocusSession: (nodeId: string) => void
  onClose: () => void
}) {
  const nowSrv = useServerNow(clockOffset)
  // The away mark is stamped off this browser's clock and everything it is compared with
  // is stamped off the hub's, so it is carried across before anything is counted.
  const mark = since.kind === 'away' ? since.at + clockOffset : nowSrv - since.ms
  const c = catchUp(snapshot, mark)
  const phrases = catchUpPhrases(c)

  return (
    <div className="panel catchup">
      <div className="panel-title">
        catch-up
        <span className="chip">{fmtClock(mark)}</span>
        <button className="card-x" title="close the catch-up panel" onClick={onClose}>
          ✕
        </button>
      </div>

      <div className="catchup-since">
        {/* The mark's provenance, in the words that make it checkable. */}
        <span className="catchup-mark">
          {since.kind === 'away'
            ? `since this tab went to the background, ${fmtAgo(nowSrv - mark)} ago`
            : `the last ${fmtAgo(nowSrv - mark)}`}
        </span>
        <span className="catchup-windows">
          {awayAt !== null && (
            <button
              className={`sev-btn${since.kind === 'away' ? ' on' : ''}`}
              onClick={() => onSetSince({ kind: 'away', at: awayAt })}
              title="From the moment this browser tab went to the background — the only span this page can vouch for having missed."
            >
              away
            </button>
          )}
          {WINDOWS.map((w) => (
            <button
              key={w.label}
              className={`sev-btn${since.kind === 'window' && since.ms === w.ms ? ' on' : ''}`}
              onClick={() => onSetSince({ kind: 'window', ms: w.ms })}
            >
              {w.label}
            </button>
          ))}
        </span>
      </div>

      {c.quiet ? (
        <div className="empty">Nothing is recorded on this hub after {fmtClock(mark)}.</div>
      ) : (
        <>
          {phrases.length > 0 && <div className="catchup-counts">{phrases.join(' · ')}</div>}
          <div className="catchup-rows">
            {c.entries.map((a, i) => {
              const who = a.sessionId === undefined ? undefined : snapshot.sessions[a.sessionId]?.humanName
              const color = laneColor(snapshot, a.sessionId)
              return (
                <div
                  className={`feed-row ${a.severity}`}
                  key={`${a.at}-${i}`}
                  style={{ borderLeftColor: color }}
                  onClick={() => {
                    if (a.sessionId !== undefined) onFocusSession(sessionNodeId(a.sessionId))
                  }}
                >
                  <span className={`feed-mark ${a.severity}`} title={a.severity}>
                    {activityMark(a)}
                  </span>
                  <span className="t">{fmtClock(a.at)}</span>
                  {who !== undefined && (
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
            {c.moreEntries > 0 && (
              <div className="catchup-more">
                +{c.moreEntries} more in the activity log — the panel holds the loudest {c.entries.length}
              </div>
            )}
          </div>
        </>
      )}

      {/* The one thing this panel must never be silent about. */}
      {!c.complete && c.coversFrom !== null && (
        <div className="catchup-gap">
          This hub's record starts at {fmtClock(c.coversFrom)}. Anything between {fmtClock(mark)} and then either
          happened before the hub was recording or has aged out of its capped logs — it is not in this snapshot, so
          nothing above counts it.
        </div>
      )}
    </div>
  )
}
