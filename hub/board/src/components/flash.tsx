// Flash zone (spec §24): a denial, semantic conflict, or contract proposal takes
// over a large region for three seconds in its severity color, in full, readable
// from the back of the room. Queueing and seen-id bookkeeping live in app.tsx.
//
// Two pieces, not one. The panel states the event; the scrim behind it takes the rest of
// the screen down for the same three seconds. Without the scrim the flash competes with a
// map full of colour and wins by a margin nobody at the back of a room can be sure of —
// with it, the refusal is unambiguously the only thing on the projector.

import type { Notice } from '../../../src/types.ts'
import { SEVERITY_MARK } from '../readouts.ts'

export function FlashZone({ notice, alsoWaiting = 0 }: { notice: Notice | null; alsoWaiting?: number }) {
  if (!notice) return null
  return (
    <div className="flash-layer" key={notice.id}>
      <div className={`flash-scrim ${notice.severity}`} />
      <div className={`flash ${notice.severity}`}>
        <div className="flash-kind">
          {/* Severity as a shape first: the flash colour is a second opinion, never the
              only one (spec §24). */}
          <span className="flash-mark">{SEVERITY_MARK[notice.severity]}</span>
          {notice.kind.replace(/_/g, ' ')}
        </div>
        <div className="flash-msg">{notice.message}</div>
        {/* A burst larger than the queue is stated, not swallowed. Showing each one in turn
            would hold the scrim over the map for as long as the burst lasted, which is the
            moment the room most needs to see it; the notices panel still lists them all. */}
        {alsoWaiting > 0 && (
          <div className="flash-more">
            {alsoWaiting} more in this burst, in the notices panel
          </div>
        )}
      </div>
    </div>
  )
}
