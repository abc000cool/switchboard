// Small derived read-models the rail and the cards state as facts: the measured fast
// path, the denial log the hub keeps, and the ambient `progress` lane inside the notice
// stream. Pure — a sanitized snapshot in, plain data out, no React, no DOM, no ambient
// clock — so board.test.ts asserts every one of them without a browser, exactly the way
// it asserts graph.ts.

import type { BoardSnapshot } from '../../src/http/board.ts'
import { ACTIVITY_CAP, DENIAL_CAP, SYNC_LOG_CAP } from '../../src/state.ts'
import type {
  ActivityEntry,
  AdjudicationVerdict,
  DenialRecord,
  FastPathLatency,
  LeaseMode,
  Notice,
  NoticeKind,
  NoticeSeverity,
  ScopeLease,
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

// ---- the overlap ledger (the escalation ladder, hub/src/fastpath.ts) ----
//
// Under advisory leases a cross-clone overlap is allowed and recorded on the HOLDER's
// lease: one LeaseOverlap entry per (lease, session) pair, refreshed per edit, with the
// adjudicator's verdict attached when one arrives. The ledger is per LEASE, not per
// path — a lease holding three files records only "that session edited under this
// lease" — so every sentence built here is phrased against the lease's paths and never
// names a file the record does not name. Pure, so the wording is pinned by tests
// rather than read off a browser.

/** One overlap entry, resolved against the snapshot's sessions for display. */
export type OverlapReadout = {
  leaseId: string
  holderSessionId: string
  holderName: string
  /** The session recorded as also editing under the lease. */
  otherSessionId: string
  otherName: string
  /** Every path the lease holds; the ledger does not say which of them was edited. */
  paths: string[]
  editCount: number
  firstAt: number
  lastAt: number
  verdict: AdjudicationVerdict | undefined
}

/** The surface an overlap sentence is read on; it decides how the file is referred to. */
export type OverlapViewpoint = 'path' | 'holder' | 'editor'

/** The ledger of one lease as readouts, most recent edit first. */
export function overlapsOnLease(snapshot: BoardSnapshot, lease: ScopeLease): OverlapReadout[] {
  const holderName = snapshot.sessions[lease.sessionId]?.humanName ?? lease.humanId
  return (lease.overlaps ?? [])
    .map((o) => ({
      leaseId: lease.id,
      holderSessionId: lease.sessionId,
      holderName,
      otherSessionId: o.sessionId,
      otherName: snapshot.sessions[o.sessionId]?.humanName ?? o.humanId,
      paths: lease.paths,
      editCount: o.editCount,
      firstAt: o.firstAt,
      lastAt: o.lastAt,
      verdict: o.verdict,
    }))
    .sort((a, b) => b.lastAt - a.lastAt)
}

/** Live leases only — the same notion of live the rest of the board uses. */
function liveLeases(snapshot: BoardSnapshot, nowSrv: number): ScopeLease[] {
  return Object.keys(snapshot.leases)
    .sort()
    .map((id) => snapshot.leases[id])
    .filter((l): l is ScopeLease => l !== undefined && l.status === 'held' && l.expiresAt > nowSrv)
}

/** Overlaps recorded on the live leases `sessionId` holds, most recent edit first. */
export function overlapsForHolder(snapshot: BoardSnapshot, sessionId: string, nowSrv: number): OverlapReadout[] {
  return liveLeases(snapshot, nowSrv)
    .filter((l) => l.sessionId === sessionId)
    .flatMap((l) => overlapsOnLease(snapshot, l))
    .sort((a, b) => b.lastAt - a.lastAt)
}

/** Live leases of OTHER sessions on which `sessionId` is the recorded overlapper. */
export function overlapsAsEditor(snapshot: BoardSnapshot, sessionId: string, nowSrv: number): OverlapReadout[] {
  return liveLeases(snapshot, nowSrv)
    .filter((l) => l.sessionId !== sessionId)
    .flatMap((l) => overlapsOnLease(snapshot, l))
    .filter((o) => o.otherSessionId === sessionId)
    .sort((a, b) => b.lastAt - a.lastAt)
}

/**
 * The overlap as one factual sentence. Single-path leases can honestly say "this
 * file"; a multi-path lease's ledger only supports "under this lease", and that is
 * what gets said.
 */
export function overlapStatement(o: OverlapReadout, view: OverlapViewpoint): string {
  const only = o.paths.length === 1 ? o.paths[0] : undefined
  if (view === 'path') {
    return only !== undefined
      ? `${o.otherName}'s session is also editing this file.`
      : `${o.otherName}'s session is also editing under the lease that holds this file.`
  }
  if (view === 'holder') {
    return only !== undefined
      ? `${o.otherName}'s session is also editing ${only}.`
      : `${o.otherName}'s session is also editing under this session's lease on ${o.paths.length} files.`
  }
  return only !== undefined
    ? `This session is also editing ${only}, held by ${o.holderName}'s session.`
    : `This session is also editing under ${o.holderName}'s lease on ${o.paths.length} files.`
}

/**
 * The verdict, when one is recorded; null says only that no verdict is on the ledger —
 * a hub with no model never writes one. "Next edit is refused" is a fact about a live
 * lease carrying an incompatible verdict in either mode: advisory denies on exactly
 * that evidence (fastpath.ts), and strict denies the cross-clone edit regardless.
 */
export function overlapVerdictStatement(o: OverlapReadout, view: OverlapViewpoint): string | null {
  if (o.verdict === undefined) return null
  if (o.verdict === 'co_located') return 'adjudicated: co-located.'
  const only = o.paths.length === 1 ? o.paths[0] : undefined
  if (view === 'path') return `adjudicated: incompatible — ${o.otherName}'s next edit here is refused.`
  if (view === 'holder') {
    return only !== undefined
      ? `adjudicated: incompatible — ${o.otherName}'s next edit to ${only} is refused.`
      : `adjudicated: incompatible — ${o.otherName}'s next edit under this lease is refused.`
  }
  return only !== undefined
    ? `adjudicated: incompatible — this session's next edit to ${only} is refused.`
    : `adjudicated: incompatible — this session's next edit under ${o.holderName}'s lease is refused.`
}

// ---- the lease mode ----
//
// The mode is config, not state: it is absent from HubState and therefore from the
// snapshot, and /healthz is where the hub states it (hub/src/http/server.ts HubHealth).
// The board reads it from there — same origin, no credential — and shows nothing when
// the answer does not carry it, because an older hub that never said its mode is not a
// hub whose mode this board knows.

/** /healthz's `leases` member, or null when the body does not state one. */
export function readLeaseMode(body: unknown): LeaseMode | null {
  if (body === null || typeof body !== 'object') return null
  const v = (body as { leases?: unknown }).leases
  return v === 'advisory' || v === 'strict' ? v : null
}

/** The chip's hover text: what the reported mode means, in the hub banner's own terms. */
export function leaseModeTitle(mode: LeaseMode): string {
  return mode === 'strict'
    ? 'This hub reports strict leases at /healthz: a cross-clone edit to a leased path is denied pre-emptively while the lease is held.'
    : "This hub reports advisory leases at /healthz: a cross-clone overlap is allowed and recorded on the holder's lease, and an edit is denied only on recorded evidence — an incompatible adjudication verdict for the pair, or a recent merge conflict on the path."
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

// ---- the catch-up ----
//
// Somebody looks away from the wall for ten minutes and looks back. Everything they
// missed is already in the snapshot — the hub's activity log, its denial log, the sync
// log, the notice stream, the prompt queue — but as five streams in four panels, ordered
// by when rather than by what. This reads them once against a mark in time and states
// what moved.
//
// It claims nothing the snapshot does not carry. Task status changes have no timestamp in
// HubState, so nothing here says a task moved except where the hub's own activity log
// says so in the hub's own words. And every one of those logs is capped hub-side
// (state.ts), so when the oldest record the snapshot still holds is NEWER than the mark,
// the window asked for is longer than the record that survives: `coversFrom` says so, and
// the panel states it, rather than reporting a quiet ten minutes that nobody can vouch
// for.

/** Rows the panel carries; the counts above them account for the rest. */
export const CATCHUP_ENTRIES = 8

export type CatchUp = {
  since: number
  /** Earliest moment from which EVERY log read here is whole, or null when they are all empty. */
  coversFrom: number | null
  /** False when a log read here starts after `since` — the record is shorter than the window. */
  complete: boolean
  denials: number
  /** Of those, the ones the adjudicator later judged co-located: refusals that cost nothing but time. */
  coLocatedDenials: number
  /** Green syncs that landed on the live branch. */
  merged: number
  reverted: number
  /** Syncs the build gate held. */
  /** Of `merged` + `reverted`, the ones that landed with no gate to verify them. */
  ungated: number
  /** Operator prompts queued from any board, this one included. */
  prompts: number
  blocks: number
  /** Info-severity notices — a room note is a thing that happened, not silence. */
  notes: number
  warns: number
  /** Names of sessions that were in contact at the mark and are not now. */
  droppedOut: string[]
  /** The hub's own account of what happened, most alarming first, then newest. */
  entries: ActivityEntry[]
  /** Activity entries after the mark that `entries` did not have room for. */
  moreEntries: number
  /** True when nothing at all is recorded after the mark. */
  quiet: boolean
}

const SEVERITY_RANK: Record<NoticeSeverity, number> = { block: 0, warn: 1, info: 2 }

/**
 * The oldest moment a newest-last pure ring still holds, or null when it constrains no
 * window.
 *
 * A log only constrains one once it has actually dropped something, which is to say once
 * it is at its cap. Treating any non-empty log as a floor made the youngest log on the hub
 * win the Math.max below, so the first denial ever recorded announced that "this hub's
 * record starts 30 seconds ago" and disowned counts that were in fact complete — on a
 * fresh hub, permanently, and it is the one sentence this panel exists to get right.
 *
 * Pure rings only: `prompts` and `notices` trim the oldest DELIVERED entry and never an
 * undelivered one (hub/src/state.ts), so one old undelivered entry can pin `log[0]` in
 * the past while entries inside the window vanish from the middle — no reading of the
 * surviving log bounds what was lost. Their floor is the hub-recorded drop watermark
 * instead (`snapshot.dropped`, dropWatermark below).
 */
function oldestAt(log: readonly { at: number }[], cap: number): number | null {
  return log.length < cap ? null : ((log[0] as { at: number }).at ?? null)
}

/** The newest moment a delivered-first-trimmed log dropped, or null while it has dropped
 *  nothing. `?? 0` covers a snapshot from a hub older than the field: no watermark means
 *  no floor, which is the pre-watermark reading, not a new claim. */
function dropWatermark(at: number | undefined): number | null {
  return at !== undefined && at > 0 ? at : null
}

export function catchUp(snapshot: BoardSnapshot, since: number): CatchUp {
  const entries = snapshot.activity.filter((a) => a.at > since)
  // Most alarming first, then newest: a person who reads two rows and walks off has read
  // the two that mattered, and the clock on each row is what puts them back in order.
  const ranked = [...entries].sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || b.at - a.at)

  let denials = 0
  let coLocatedDenials = 0
  for (const d of snapshot.denials) {
    if (d.at <= since) continue
    denials += 1
    if (d.adjudicationVerdict === 'co_located') coLocatedDenials += 1
  }

  let merged = 0
  let reverted = 0
  let ungated = 0
  for (const s of snapshot.syncLog) {
    if (s.at <= since) continue
    // A sync the gate HELD never reaches this log: both writers (hub/src/sync/engine.ts,
    // revert.ts) run only after the gate passed and the push succeeded. So a non-green
    // entry here is never a hold — it is 'ungated', a merge that landed on live with no
    // build and no test command to verify it. Reading it as a hold said the opposite of
    // what happened, and suppressed the true "merges to live" line while doing so.
    if (s.kind === 'revert') reverted += 1
    else merged += 1
    if (s.buildResult === 'ungated') ungated += 1
  }

  let blocks = 0
  let warns = 0
  let notes = 0
  for (const n of snapshot.notices) {
    if (n.at <= since || isAmbient(n)) continue
    // A denial is one event with two records: the DenialRecord counted above, and the
    // dashboard flash notice fastpath.ts queues for the same refusal. Counting the
    // notice again said "3 refusals · 3 blocking notices" about three denials — six
    // claims about three events, on the one line that exists to be arithmetic.
    if (n.kind === 'overlap_denied') continue
    if (n.severity === 'block') blocks += 1
    else if (n.severity === 'warn') warns += 1
    // Info-severity notices were counted by nothing, so a window holding only these was
    // reported as one in which nothing was recorded at all — with the note sitting in the
    // notices panel beside that sentence. Several arrive with no activity entry to stand
    // in for them: the board's own note line and resync request, hub_note between agents,
    // and hub_report findings.
    else notes += 1
  }

  const droppedOut: string[] = []
  for (const id of Object.keys(snapshot.sessions).sort()) {
    const s = snapshot.sessions[id]
    // Heard from after the mark and out of contact now: in contact when they looked away,
    // not in contact when they looked back. Strictly after — every other count in this
    // panel reads `at > since`, and one inclusive boundary meant an event landing exactly
    // at the mark was "missed" here and already-seen everywhere else.
    if (s !== undefined && (s.status === 'stale' || s.status === 'gone') && s.lastSeen > since) {
      droppedOut.push(s.humanName)
    }
  }

  const prompts = snapshot.prompts.filter((p) => p.at > since).length

  const floors = [
    oldestAt(snapshot.activity, ACTIVITY_CAP),
    oldestAt(snapshot.denials, DENIAL_CAP),
    oldestAt(snapshot.syncLog, SYNC_LOG_CAP),
    dropWatermark(snapshot.dropped?.notices),
    dropWatermark(snapshot.dropped?.prompts),
  ].filter((f): f is number => f !== null)
  const coversFrom = floors.length === 0 ? null : Math.max(...floors)

  return {
    since,
    coversFrom,
    complete: coversFrom === null || coversFrom <= since,
    denials,
    coLocatedDenials,
    merged,
    reverted,
    ungated,
    prompts,
    blocks,
    warns,
    notes,
    droppedOut,
    entries: ranked.slice(0, CATCHUP_ENTRIES),
    moreEntries: Math.max(0, ranked.length - CATCHUP_ENTRIES),
    quiet:
      entries.length === 0 &&
      denials === 0 &&
      merged + reverted === 0 &&
      blocks + warns + notes === 0 &&
      prompts === 0 &&
      droppedOut.length === 0,
  }
}

/**
 * The counts, as the phrases the panel prints. Only the non-zero ones: a row of zeroes is
 * a wall of nothing to read past, and "nothing happened" is a sentence the panel already
 * has for that case.
 */
export function catchUpPhrases(c: CatchUp): string[] {
  const out: string[] = []
  if (c.denials > 0) {
    out.push(
      `${plural(c.denials, 'refusal', 'refusals')}${c.coLocatedDenials > 0 ? ` (${c.coLocatedDenials} later judged co-located)` : ''}`,
    )
  }
  if (c.blocks > 0) out.push(`${plural(c.blocks, 'blocking notice', 'blocking notices')}`)
  if (c.warns > 0) out.push(`${plural(c.warns, 'warning', 'warnings')}`)
  if (c.notes > 0) out.push(`${plural(c.notes, 'note', 'notes')}`)
  if (c.merged > 0) out.push(`${plural(c.merged, 'merge', 'merges')} to live`)
  if (c.reverted > 0) out.push(`${plural(c.reverted, 'revert', 'reverts')}`)
  if (c.ungated > 0) out.push(`${plural(c.ungated, 'of them', 'of them')} unverified — this hub runs no build gate`)
  if (c.droppedOut.length > 0) out.push(`${c.droppedOut.join(', ')} out of contact`)
  if (c.prompts > 0) out.push(`${plural(c.prompts, 'operator prompt', 'operator prompts')} queued`)
  return out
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

/**
 * The next moment the room line changes on the clock alone — the oldest denial still
 * inside the recent window leaving it — or null when none is inside it. The graph's
 * counterpart is `nextGraphChangeAt`; between the two of them the board knows every time
 * it has a reason to re-derive anything, and can sleep the rest.
 */
export function nextRoomChangeAt(snapshot: BoardSnapshot, nowSrv: number): number | null {
  let soonest: number | null = null
  for (const d of snapshot.denials) {
    const leaves = d.at + RECENT_DENIAL_MS
    if (leaves > nowSrv && (soonest === null || leaves < soonest)) soonest = leaves
  }
  return soonest
}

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
