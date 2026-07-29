// Flash zone (spec §24): a denial, semantic conflict, or contract proposal takes
// over a large region for three seconds in its severity color, in full, readable
// from the back of the room. Queueing and seen-id bookkeeping live in app.tsx.

import type { Notice } from '../../../src/types.ts'

export function FlashZone({ notice }: { notice: Notice | null }) {
  if (!notice) return null
  return (
    <div className={`flash ${notice.severity}`} key={notice.id}>
      <div className="flash-kind">{notice.kind.replace(/_/g, ' ')}</div>
      <div className="flash-msg">{notice.message}</div>
    </div>
  )
}
