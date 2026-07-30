// Small derived read-models the rail and the cards state as facts: the measured fast
// path, the denial log the hub keeps, and the ambient `progress` lane inside the notice
// stream. Pure — a sanitized snapshot in, plain data out, no React, no DOM, no ambient
// clock — so board.test.ts asserts every one of them without a browser, exactly the way
// it asserts graph.ts.

import type { BoardSnapshot } from '../../src/http/board.ts'
import type { ActivityEntry, DenialRecord, FastPathLatency, Notice, NoticeKind, NoticeSeverity } from '../../src/types.ts'

/** Milliseconds at the precision the number deserves: 0.21ms, 4.3ms, 51ms. */
export function fmtMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return 'unmeasured'
  if (ms >= 10) return `${Math.round(ms)}ms`
  if (ms >= 1) return `${ms.toFixed(1)}ms`
  return `${ms.toFixed(2)}ms`
}

/**
 * The rail's fast-path line. The spec's headline claim is a sub-50ms hub-side decision
 * (ARCHITECTURE §2), and until wave 2 nothing on the board said what it actually was;
 * this is that number, stated rather than promised.
 */
export type FastPathReadout = {
  /** False until the hub has decided at least one PreToolUse call. */
  measured: boolean
  /** The one-glance value on the rail. */
  value: string
  /** The rest of the distribution, for the rail item's title. */
  detail: string
}

export function fastPathReadout(stats: FastPathLatency): FastPathReadout {
  if (stats.count === 0) {
    return {
      measured: false,
      value: 'no decisions yet',
      detail: 'The hub has decided no PreToolUse calls since it started, so its latency window is empty.',
    }
  }
  return {
    measured: true,
    value: `p95 ${fmtMs(stats.p95)}`,
    detail: `Hub-side fast-path decision time: p50 ${fmtMs(stats.p50)}, p95 ${fmtMs(stats.p95)}, max ${fmtMs(
      stats.max,
    )} over the newest ${stats.count} of ${stats.total} decisions since hub start.`,
  }
}

/** One session's share of the denial log, from both ends of the refusal. */
export type DenialSummary = {
  /** Denials where this session was the one refused. */
  denied: number
  /** Denials where this session's lease was the reason another session was refused. */
  blocked: number
  /** Of all of them, the ones the slow-path adjudicator later judged co-located. */
  coLocated: number
  /** Most recent denial involving this session either way. */
  lastAt: number | null
}

export function denialsForSession(snapshot: BoardSnapshot, sessionId: string): DenialSummary {
  const summary: DenialSummary = { denied: 0, blocked: 0, coLocated: 0, lastAt: null }
  for (const d of snapshot.denials) {
    const mine = d.deniedSessionId === sessionId
    const theirs = d.holderSessionId === sessionId
    if (!mine && !theirs) continue
    if (mine) summary.denied += 1
    if (theirs) summary.blocked += 1
    if (d.adjudicationVerdict === 'co_located') summary.coLocated += 1
    if (summary.lastAt === null || d.at > summary.lastAt) summary.lastAt = d.at
  }
  return summary
}

/** Every denial the hub recorded on one path, newest first. */
export function denialsOnPath(snapshot: BoardSnapshot, repoPath: string): DenialRecord[] {
  return snapshot.denials.filter((d) => d.path === repoPath).sort((a, b) => b.at - a.at)
}

/**
 * The board-wide tally. `coLocated` is the honest half: a denial the adjudicator later
 * judged co-located refused work that would have been safe (spec Part VIII, open
 * problem 3), so the rail states it beside the total rather than hiding it.
 */
export function denialTally(snapshot: BoardSnapshot): { total: number; coLocated: number } {
  let coLocated = 0
  for (const d of snapshot.denials) if (d.adjudicationVerdict === 'co_located') coLocated += 1
  return { total: snapshot.denials.length, coLocated }
}

/**
 * Kinds the board states as ambient background rather than as news. `progress` is
 * inferred from edit counts and build signals, is dashboard-only by routing, and arrives
 * on a throttle — it is the hum of work happening, not an event anyone must read, so it
 * gets its own quiet lane instead of sitting in the stream as generic info (spec §18).
 */
const AMBIENT_KINDS: ReadonlySet<NoticeKind> = new Set<NoticeKind>(['progress'])

export function isAmbient(notice: Notice): boolean {
  return AMBIENT_KINDS.has(notice.kind)
}

/** Row classes for one notice: the severity lane plus the ambient marker. */
export function noticeRowClass(notice: Notice): string {
  return `notice-row ${notice.severity}${isAmbient(notice) ? ' ambient' : ''}`
}

/**
 * Severity as a shape, so a projector with a dead color channel and a colorblind room
 * both still read the stream (spec §24: state is never color alone). Ambient rows take
 * the progress caret instead — their kind is the point, not their severity.
 */
export const SEVERITY_MARK: Record<NoticeSeverity, string> = { block: '■', warn: '▲', info: '·' }
export const PROGRESS_MARK = '▸'

export function noticeMark(notice: Notice): string {
  return isAmbient(notice) ? PROGRESS_MARK : SEVERITY_MARK[notice.severity]
}

export function activityMark(entry: ActivityEntry): string {
  return SEVERITY_MARK[entry.severity]
}

/** How many of the dashboard's notices are the ambient progress lane. */
export function ambientCount(notices: Notice[]): number {
  let n = 0
  for (const notice of notices) if (isAmbient(notice)) n += 1
  return n
}
