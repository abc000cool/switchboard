// Small derived read-models the rail and the cards state as facts: the measured fast
// path, the denial log the hub keeps, and the ambient `progress` lane inside the notice
// stream. Pure — a sanitized snapshot in, plain data out, no React, no DOM, no ambient
// clock — so board.test.ts asserts every one of them without a browser, exactly the way
// it asserts graph.ts.

import type { BoardSnapshot } from '../../src/http/board.ts'
import type {
  ActivityEntry,
  DenialRecord,
  FastPathLatency,
  Notice,
  NoticeKind,
  NoticeSeverity,
  SessionStatus,
} from '../../src/types.ts'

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

/**
 * The most recent thing that happened, for the corner readout that answers "what just
 * changed?" when the activity panel is closed. Null when nothing has happened yet —
 * the readout is then absent rather than inventing a first event.
 */
export function latestActivity(snapshot: BoardSnapshot): ActivityEntry | null {
  let latest: ActivityEntry | null = null
  for (const a of snapshot.activity) if (latest === null || a.at >= latest.at) latest = a
  return latest
}

// ---- the room line ----
//
// A graph answers "what is coupled to what" better than anything else on this board, and
// worse than a list at "who is working on what". Tracing a claims edge from a disc to a
// square takes a few seconds per session; a person walking up to the projector has about
// three seconds for the whole room. So one line above the map states the same facts the
// graph draws — a name, the task in their hands, and whether anything is wrong right now.
// It is derived here, purely, rather than assembled in the component, so board.test.ts
// pins every word of it.

/** A denial older than this is history the rail's tally already carries, not news. */
export const RECENT_DENIAL_MS = 60_000

/** The line never runs longer than this many trouble phrases; the panels hold the rest. */
export const MAX_TROUBLES = 3

export type CrewMember = {
  sessionId: string
  human: string
  color: string
  status: SessionStatus
  /** The in-progress task in this session's hands, or null when it holds none. */
  taskId: string | null
  taskTitle: string | null
}

export type RoomSummary = {
  /** Sessions still in contact, task-holders first. */
  crew: CrewMember[]
  /** How many of them hold an in-progress task. */
  working: number
  /** Everything wrong right now as noun phrases, most alarming first; empty when nothing is. */
  troubles: string[]
  /** The trouble phrases joined, or the statement that stands in when there are none. */
  state: string
  /** False the moment any trouble phrase exists — the line's alarm styling hangs off this. */
  ok: boolean
}

const STATUS_RANK: Record<SessionStatus, number> = { active: 0, idle: 1, stale: 2, gone: 3 }

/** Roughly what a chip costs: a dot, a name and a task id. */
const CHIP_PX = 152
/** ...and the same chip carrying the task's title as well. */
const CHIP_TITLED_PX = 290
/** Room kept at the right end for the "is anything wrong" statement. */
const STATE_RESERVE_PX = 230
/** ...and for the "+N more" count, once there is one. */
const MORE_PX = 92

/**
 * How much of the room fits on one line at this width.
 *
 * Titles are the first thing spent. A twelve-person board that shows four names and
 * truncates every title to "Curr…" has spent its pixels on nothing: the title is the least
 * of the three facts, so either every shown chip carries a readable one or none does, and
 * the width goes to names instead. Pure, so board.test.ts pins the trade rather than a
 * screenshot having to.
 */
export function crewFit(width: number, crewCount: number): { shown: number; withTitles: boolean } {
  const avail = Math.max(0, width - STATE_RESERVE_PX)
  const withTitles = crewCount * CHIP_TITLED_PX <= avail
  const per = withTitles ? CHIP_TITLED_PX : CHIP_PX
  const all = Math.floor(avail / per)
  if (all >= crewCount) return { shown: crewCount, withTitles }
  return { shown: Math.max(1, Math.floor((avail - MORE_PX) / per)), withTitles }
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`
}

/**
 * Who is working on what, and whether anything is wrong — from one snapshot, no clock of
 * its own. `nowSrv` is the hub-clock estimate the rest of the board already animates
 * against, so "in the last minute" means the hub's minute rather than the projector's.
 */
export function roomSummary(snapshot: BoardSnapshot, nowSrv: number): RoomSummary {
  const crew: CrewMember[] = []
  let outOfContact = 0
  let failedPull = 0
  for (const id of Object.keys(snapshot.sessions).sort()) {
    const s = snapshot.sessions[id]
    if (s === undefined) continue
    if (s.status === 'gone') {
      outOfContact += 1
      continue
    }
    if (s.status === 'stale') outOfContact += 1
    if (!s.sync.lastPullOk) failedPull += 1
    const task = s.currentTaskId === null ? undefined : snapshot.tasks[s.currentTaskId]
    const holding = task !== undefined && task.status === 'in_progress' ? task : undefined
    crew.push({
      sessionId: id,
      human: s.humanName,
      color: s.color,
      status: s.status,
      taskId: holding?.id ?? null,
      taskTitle: holding?.title ?? null,
    })
  }
  // Whoever has work in their hands is the answer to the question, so they lead.
  crew.sort(
    (a, b) =>
      Number(b.taskId !== null) - Number(a.taskId !== null) ||
      (a.taskId ?? '').localeCompare(b.taskId ?? '') ||
      STATUS_RANK[a.status] - STATUS_RANK[b.status] ||
      a.human.localeCompare(b.human),
  )

  let blocked = 0
  for (const t of Object.values(snapshot.tasks)) if (t.status === 'blocked') blocked += 1
  let recentDenials = 0
  for (const d of snapshot.denials) if (nowSrv - d.at <= RECENT_DENIAL_MS) recentDenials += 1

  const troubles: string[] = []
  if (recentDenials > 0) troubles.push(`${plural(recentDenials, 'denial', 'denials')} in the last minute`)
  if (snapshot.buildStatus === 'failing') troubles.push('build failing')
  if (blocked > 0) troubles.push(`${plural(blocked, 'task', 'tasks')} blocked`)
  if (outOfContact > 0) troubles.push(`${plural(outOfContact, 'session', 'sessions')} out of contact`)
  if (failedPull > 0) troubles.push(`${plural(failedPull, 'clone', 'clones')} behind live`)
  const shown = troubles.slice(0, MAX_TROUBLES)

  return {
    crew,
    working: crew.filter((c) => c.taskId !== null).length,
    troubles: shown,
    state: shown.length > 0 ? shown.join(' · ') : 'nothing blocked',
    ok: shown.length === 0,
  }
}
