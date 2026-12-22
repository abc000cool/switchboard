// The resident-resumer registry (docs/MULTIPLAYER.md §3.3 and §7). One
// `switchboard serve` daemon per clone states what it is and what it can do on every
// poll of POST /v1/hooks/resumer, and this module is the hub's whole memory of that.
//
// Deliberately OUTSIDE HubState, for the same reason transcripts.ts is: this is
// liveness. It is rebuilt within one poll of a hub restart, it holds nothing anyone can
// act on later, and it expires 15 seconds after the last beat. In HubState it would be
// a WAL line per clone per 5 seconds for a fact with a 15-second life.
//
// Identity is NOT read from a beat. The caller passes the clone id the clone gate
// resolved from the token (http/clone-gate.ts); `ResumerBody.cloneId` is a claim, and
// honouring it would let any enrolled clone collect a peer's queued prompts and run
// them on its own disk.

import type { ResumeOutcome, ResumeReport, ResumerBody } from './types.ts'

/** Poll cadence the hub asks for; the daemon clamps it to [200, 60000] (cli/src/serve.ts). */
export const RESUMER_POLL_MS = 5_000
/** Beats a clone may miss before it stops counting as resident. */
export const RESUMER_MISSED_POLLS = 3
/** Hub-side ceiling on a report's detail; the CLI caps first, the hub is the boundary that holds. */
export const RESUME_DETAIL_CAP = 400
/** Reports one poll may carry; a daemon that has been away re-sends, it does not flood. */
const REPORTS_PER_POLL_CAP = 32
const MACHINE_CAP = 120
const ROOT_CAP = 1024
const ID_CAP = 200
const PROMPT_IDS_CAP = 64

/** What one clone's resident daemon last stated about itself. */
export type ResumerRecord = {
  cloneId: string
  machine: string
  pid: number
  /** The checkout it runs in; absent from a CLI that does not send it. */
  root?: string
  /** False when no `claude` resolved on the daemon's PATH: resident, and still not wakeable. */
  claudeAvailable: boolean
  /** The session this clone is resuming right now; never more than one at a time. */
  busySessionId?: string
  queued: number
  lastSeen: number
}

/**
 * A record plus the two derived facts its readers want: whether the daemon is still
 * beating at all (`resident` — what a cancel needs, since a daemon that is running a
 * resume plainly has a `claude` to have run), and whether a prompt for an ended session
 * in this clone has somewhere to go (`resumable`, the board's session rows).
 */
export type ResumerView = ResumerRecord & { resident: boolean; resumable: boolean }

export type ResumerBeat = {
  cloneId: string
  machine: string
  pid: number
  root?: string
  claudeAvailable: boolean
  busySessionId?: string
  queued: number
  at: number
}

export type ResumerRegistry = {
  /** The cadence this hub asks for, and therefore the base of the liveness window. */
  pollMs: number
  /**
   * Record a poll; returns the view of the clone's daemon, which is not always the one
   * that polled. While a daemon is beating it keeps the clone, and a poll from another
   * checkout holding a copy of the same token changes nothing: two of them running agents
   * for one clone is what this prevents. A new pid in the same checkout is that daemon
   * restarted, and takes over at once.
   */
  observe(beat: ResumerBeat): ResumerView
  view(cloneId: string, now: number): ResumerView | null
  /**
   * A beat inside the last 3 polls: the daemon is there to be spoken to. This is the test
   * a cancel uses (§8) — it needs a process that will poll again, not one that could
   * start a new run — and it is half of `resumable`.
   */
  resident(cloneId: string, now: number): boolean
  /**
   * The §7 rule, in one place: a beat inside the last 3 polls AND a `claude` the daemon
   * could actually run. A registered clone with no binary is reachable and not wakeable,
   * and a board that says "resumable" has to mean it.
   */
  resumable(cloneId: string, now: number): boolean
  list(now: number): ResumerView[]
  drop(cloneId: string): void
}

export function createResumerRegistry(pollMs: number = RESUMER_POLL_MS): ResumerRegistry {
  const records = new Map<string, ResumerRecord>()
  const windowMs = pollMs * RESUMER_MISSED_POLLS

  const beating = (record: ResumerRecord, now: number): boolean => now - record.lastSeen < windowMs

  /** A CLI that sends no root cannot be told from a restart, so it is taken for one. */
  const sameCheckout = (record: ResumerRecord, beat: ResumerBeat): boolean =>
    record.machine === beat.machine &&
    (record.root === beat.root || record.root === undefined || beat.root === undefined)

  const derive = (record: ResumerRecord, now: number): ResumerView => ({
    ...record,
    resident: beating(record, now),
    resumable: record.claudeAvailable && beating(record, now),
  })

  return {
    pollMs,

    observe(beat) {
      const current = records.get(beat.cloneId)
      if (current && beating(current, beat.at) && !sameCheckout(current, beat)) return derive(current, beat.at)
      const record: ResumerRecord = {
        cloneId: beat.cloneId,
        machine: beat.machine,
        pid: beat.pid,
        ...(beat.root !== undefined ? { root: beat.root } : {}),
        claudeAvailable: beat.claudeAvailable,
        ...(beat.busySessionId !== undefined ? { busySessionId: beat.busySessionId } : {}),
        queued: beat.queued,
        lastSeen: beat.at,
      }
      records.set(beat.cloneId, record)
      return derive(record, beat.at)
    },

    view(cloneId, now) {
      const record = records.get(cloneId)
      return record ? derive(record, now) : null
    },

    resident(cloneId, now) {
      const record = records.get(cloneId)
      return record !== undefined && beating(record, now)
    },

    resumable(cloneId, now) {
      const record = records.get(cloneId)
      return record !== undefined && record.claudeAvailable && beating(record, now)
    },

    list(now) {
      return [...records.values()].map((record) => derive(record, now))
    },

    drop(cloneId) {
      records.delete(cloneId)
    },
  }
}

// ---- reading the wire (cli/src/wire.ts is the authority on these shapes) ----

/** Control characters and ANSI runs out, capped: a report's detail is a resumed run's
 *  stderr, i.e. arbitrary bytes, and the board renders what it is handed. */
export function cleanDetail(text: string, cap = RESUME_DETAIL_CAP): string {
  const clean = text
    .replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return clean.length > cap ? `${clean.slice(0, cap - 1)}…` : clean
}

function str(value: unknown, cap: number): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length === 0 ? null : trimmed.slice(0, cap)
}

/** The wire's outcomes. `cancelling` is deliberately absent: it is the hub's own state
 *  (types.ts ResumeState), and a daemon that claimed it would be reporting the hub's
 *  intention back as a fact. */
const OUTCOMES = new Set<ResumeOutcome>(['started', 'finished', 'failed', 'cancelled'])

/** One report off the network; anything that is not the wire shape is dropped whole. */
export function readResumeReport(raw: unknown): ResumeReport | null {
  if (typeof raw !== 'object' || raw === null) return null
  const r = raw as Record<string, unknown>
  const sessionId = str(r.sessionId, ID_CAP)
  if (sessionId === null) return null
  if (typeof r.outcome !== 'string' || !OUTCOMES.has(r.outcome as ResumeOutcome)) return null
  if (!Array.isArray(r.promptIds)) return null
  const promptIds = r.promptIds
    .map((id) => str(id, ID_CAP))
    .filter((id): id is string => id !== null)
    .slice(0, PROMPT_IDS_CAP)
  if (promptIds.length === 0) return null
  const detail = typeof r.detail === 'string' ? cleanDetail(r.detail) : ''
  const resumedSessionId = str(r.resumedSessionId, ID_CAP)
  return {
    promptIds,
    sessionId,
    outcome: r.outcome as ResumeOutcome,
    ...(detail.length > 0 ? { detail } : {}),
    ...(typeof r.exitCode === 'number' && Number.isFinite(r.exitCode) ? { exitCode: r.exitCode } : {}),
    ...(resumedSessionId !== null ? { resumedSessionId } : {}),
    at: typeof r.at === 'number' && Number.isFinite(r.at) ? r.at : 0,
  }
}

/**
 * A poll body, read for the facts the registry keeps. `cloneId` is NOT among them: it
 * rides the body for symmetry with the other hook bodies and the hub takes identity from
 * the token the gate authenticated (see the module note).
 */
export function readResumerBeat(
  raw: unknown,
  args: { cloneId: string; at: number },
): { beat: ResumerBeat; results: ResumeReport[] } {
  const body = (typeof raw === 'object' && raw !== null ? raw : {}) as Partial<ResumerBody> & Record<string, unknown>
  const machine = str(body.machine, MACHINE_CAP)
  const root = str(body.root, ROOT_CAP)
  const busySessionId = str(body.busySessionId, ID_CAP)
  const queued =
    typeof body.queued === 'number' && Number.isFinite(body.queued) ? Math.max(0, Math.trunc(body.queued)) : 0
  const results = Array.isArray(body.results)
    ? body.results
        .slice(0, REPORTS_PER_POLL_CAP)
        .map(readResumeReport)
        .filter((r): r is ResumeReport => r !== null)
    : []
  return {
    beat: {
      cloneId: args.cloneId,
      machine: machine ?? 'unknown',
      pid: typeof body.pid === 'number' && Number.isFinite(body.pid) ? Math.trunc(body.pid) : 0,
      ...(root !== null ? { root } : {}),
      claudeAvailable: body.claudeAvailable === true,
      ...(busySessionId !== null ? { busySessionId } : {}),
      queued,
      at: args.at,
    },
    results,
  }
}
