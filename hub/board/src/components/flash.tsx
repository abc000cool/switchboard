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

export function FlashZone({ notice }: { notice: Notice | null }) {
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
      </div>
    </div>
  )
}
