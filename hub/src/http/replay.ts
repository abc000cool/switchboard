// The board's replay surface: the room's state rebuilt as of a timestamp, projected
// through the SAME sanitizer the live SSE stream uses, served to the CONTROL tier
// only (prompt text rides the event log; a view key must never see history it cannot
// see live). The route arm and its operator-token check live in server.ts; this
// module owns the rebuild: from emptyState, apply every stored event with at <= t in
// rev order (storage.replay streams them), then sanitize with now frozen at t.

import { emptyState, Store } from '../state.ts'
import type { HubState, WalEntry } from '../types.ts'
import { sanitizeForBoard, type BoardSnapshot } from './board.ts'

export type ReplaySlice = {
  /** The instant the snapshot is frozen at; null on a bounds-only probe. */
  at: number | null
  /** First and last recorded event instants — what bounds the UI's scrub bar. */
  minAt: number
  maxAt: number
  /** Present only when `at` was asked for: the room as of that instant, board-sanitized. */
  snapshot?: BoardSnapshot
}

export type ReplayProvider = {
  /** at=null probes bounds only (snapshot omitted). Returns null when no history exists. */
  slice(at: number | null): Promise<ReplaySlice | null>
}

export type ReplayDeps = {
  /** The hub's event log; replay() streams every stored row in rev order. */
  storage: { replay(apply: (entry: WalEntry) => void, sinceRev: number): number }
  /** Injected the way boot injects it: the repo record is config, not history. */
  repoConfig: HubState['repo']
}

export function createReplay(deps: ReplayDeps): ReplayProvider {
  // The last rebuilt slice, keyed by its instant: a debounced scrub bar settles on one
  // t and then asks for it again, and that second ask answers from here instead of a
  // second full pass. Nothing invalidates it on purpose — events land append-only with
  // hub-stamped `at`s, so a rebuilt past can only change if the hub's wall clock
  // stepped backwards, and no cache policy makes that history honest anyway.
  let cached: { at: number; slice: ReplaySlice } | null = null

  return {
    slice: async (at: number | null): Promise<ReplaySlice | null> => {
      if (at !== null && cached !== null && cached.at === at) return cached.slice

      // One pass serves both questions. The bounds are the FIRST and LAST rows' stamps
      // in rev order, never a sort by `at` — rev is the ordering truth and `at` is not
      // monotonic across a wall-clock step. The rebuild applies into a FRESH store with
      // a null sink: the live store is never touched, and applyReplay never re-appends
      // or notifies, so a rebuild is invisible to every subscriber of the real one.
      // Filter by at, apply in rev (arrival) order — same rule, same reason.
      let minAt: number | null = null
      let maxAt: number | null = null
      const fresh = at !== null ? new Store(emptyState({ ...deps.repoConfig }), null) : null
      deps.storage.replay((e) => {
        if (minAt === null) minAt = e.at
        maxAt = e.at
        if (fresh !== null && at !== null && e.at <= at) fresh.applyReplay(e)
      }, 0)
      if (minAt === null || maxAt === null) return null

      if (at === null || fresh === null) return { at: null, minAt, maxAt }
      const slice: ReplaySlice = { at, minAt, maxAt, snapshot: sanitizeForBoard(fresh.state) }
      cached = { at, slice }
      return slice
    },
  }
}
