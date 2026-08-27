// Reaping departed sessions (§22 wind-down + §5 sync). A session that goes away
// without calling hub_release_scope leaves its micro-commits on its own
// switchboard/<session> branch and nothing on the live branch. The hub already
// noticed — windDownSession writes status 'gone' and frees the leases — but for the
// whole of the trial that transition landed nothing, so an agent that hit
// error_max_turns mid-edit lost every commit it had made while the uncoordinated
// control agent, whose branch a human merged, lost none. A coordination plane that
// makes a normal agent failure worse than no coordination is the defect this module
// exists to close.
//
// A reap is a normal sync with no author left to hold the result: same fetch, same
// candidate squash-merge, same build gate. Three properties keep it from being worse
// than the loss it repairs:
//
//   - It never bypasses the gate. Going 'gone' says nothing about whether the work is
//     good, so a red reap holds the merge exactly like a red release does; the
//     difference is only who hears about it (the room, not a session that is no longer
//     listening).
//   - It runs through the caller's git lock, one at a time, and is fired from the
//     sweep rather than awaited by it. The gate took ~22s in the trial against a 5s
//     tick, so a reap that blocked the sweep would stall liveness, lease expiry and
//     pruning for the whole team.
//   - Every terminal verdict is recorded here, so a session is reaped at most once per
//     time it is gone. That ledger is a scheduling guard, not the safety one: a 22s gate
//     re-run every 5s forever on a dead branch would be its own outage. What makes a
//     repeat merge safe is in the engine (alreadyLandedByHub), because this ledger is
//     process-local and a restarted hub starts with none of it. Ancestry plays no part in
//     either: squashMergeToLive squashes, so a landed branch is an ancestor of nothing.
//
// It also finishes the wind-down the departure skipped. The SessionEnd hook writes status
// 'gone' and deliberately leaves the lease held and the task claimed, on the theory that
// the TTL sweep will collect them — but landing the merge RELEASES that lease, and
// expireLeases over a held lease is the only thing that returns a task claimed by a dead
// session to the pool. Reaping without winding down therefore left the task in_progress
// under a session that had ended, with nothing left to expire, and pruneSessions skips
// rows holding an in_progress task, so the row leaked with it.

import type { Session } from '../types.ts'
import type { Store } from '../state.ts'
import { sessionsAwaitingReap, windDownSession } from '../sessions.ts'
import { toRoom } from '../routing.ts'
import type { SyncResult } from './engine.ts'

/**
 * What a reap settled on. 'nothing' is the silent case: the branch held nothing the
 * live branch did not already have, so there was no stranded work to report.
 */
export type ReapOutcome = 'landed' | 'held' | 'nothing' | 'unfinished'

/** Attempts in one round before a reap that never reached a verdict pauses and reports. */
export const MAX_REAP_ATTEMPTS = 3
/**
 * First retry delay after an attempt that reached no verdict; each further attempt in the
 * round doubles it, up to REAP_RETRY_MAX_MS.
 *
 * The sweep runs every 5s, and without a delay of its own the budget was three attempts
 * on three consecutive ticks: an origin that refused a connection for fifteen seconds
 * spent the lot, and the branch was then abandoned for the life of the process. A retry
 * schedule has to be measured against how long the fault it retries actually lasts —
 * a network blip, a push race, a restarting origin — not against the tick that noticed it.
 */
export const REAP_RETRY_BASE_MS = 30_000
export const REAP_RETRY_MAX_MS = 4 * 60_000
/**
 * How long a SessionEnd nudge waits before the sweep may act on it. The successor guard
 * in sessionsAwaitingReap reads current state, so at a sweep tick that lands between a
 * SessionEnd and its successor's SessionStart it sees a clone with no live session — and
 * a one-shot `claude -p` loop ends a session and registers the next one a few seconds
 * apart, with the 5s tick free to fire inside that gap. Measured by test rather than
 * assumed: with no grace, the successor-race test in sync.test.ts started the reap on
 * exactly that tick. Two sweep ticks give the successor a full tick to register; a
 * session with no successor still lands in seconds instead of after REAP_AFTER_MS.
 */
export const NUDGE_GRACE_MS = 10_000
/**
 * How long an exhausted round waits before the next one starts. 'unfinished' is a report
 * of where the work stands, not a decision to leave it there: the commits are intact on a
 * branch nobody is coming back to, so as long as the row survives retention the hub keeps
 * offering it to git. Long enough that a genuinely unreachable origin costs a handful of
 * attempts an hour rather than a gate run every tick.
 */
export const REAP_RETRY_ROUND_MS = 5 * 60_000

export type ReapDeps = {
  store: Store
  /**
   * The caller's git-locked sync entry point (index.ts `doSync`). Taking it as a
   * dependency rather than calling performSync directly is what keeps a reap behind
   * the same mutex as every release and revert: the hub's clone is shared, and a
   * checkout under a concurrent gate is how an un-gated tree reaches origin.
   */
  sync: (args: { sessionId: string; taskId: string | null; trigger: 'reap' }) => Promise<SyncResult>
  newId: () => string
  now: () => number
  maxAttempts?: number
}

export type Reaper = {
  /** Non-blocking: picks at most one candidate and lets it run in the background. */
  sweep: (now: number) => void
  /**
   * Marks one session immediately eligible, minus a short grace (NUDGE_GRACE_MS): a
   * clean SessionEnd is the platform stating the session is over, so its unmerged work
   * need not wait out the REAP_AFTER_MS silence window (http/hooks.ts calls this via
   * index.ts when config.landOnSessionEnd is on). The nudge skips that wait and changes
   * nothing else — the same sessionsAwaitingReap checks (a live successor in the same
   * clone inherits instead), the same single-flight, gate, ledger and outcome reporting
   * run at the next sweep, so a nudge for a session that is not 'gone', has a live
   * same-clone successor, or already carries a settled verdict does nothing.
   */
  nudge: (sessionId: string, at: number) => void
  /** True while this session's branch is mid-reap — its row must survive until the merge settles. */
  isReaping: (sessionId: string) => boolean
  /** Test seam: resolves when no reap is in flight. Never rejects. */
  settled: () => Promise<void>
  outcomeOf: (sessionId: string) => ReapOutcome | undefined
  /**
   * Lifetime outcome tallies, for /healthz. 'nothing' is deliberately silent on the
   * board — most sessions end clean — which left no way to tell "checked, nothing
   * stranded" from "never ran" from outside the process, and a correct reap was
   * misdiagnosed as the reaper failing on exactly that ambiguity.
   */
  counts: () => Record<ReapOutcome, number>
}

/** A gone session's stranded commits reached the live branch. */
function reapLanded(args: {
  session: Session
  branch: string
  liveBranch: string
  sha: string
  files: string[]
}): string {
  const { session, branch, liveBranch, files } = args
  const head = files.slice(0, 6).join(', ')
  return (
    `${session.humanName}'s session on ${session.machine} is gone with its scope never released, so the hub ran the sync it did not run for itself. ` +
    `The build gate was green on ${branch} and ${files.length} file${files.length === 1 ? '' : 's'} ` +
    `(${head}${files.length > 6 ? ', …' : ''}) are on ${liveBranch} at ${args.sha.slice(0, 8)}.`
  )
}

/** The abandoned branch and live disagree about named files: nothing landed, nothing lost. */
function reapHeldConflict(args: { session: Session; branch: string; liveBranch: string; files: string[] }): string {
  const { session, branch, liveBranch, files } = args
  return (
    `${session.humanName}'s session on ${session.machine} is gone with commits on ${branch} that are not on ${liveBranch}, ` +
    `and the two branches hold different changes to ${files.join(', ')}. Nothing landed: ${liveBranch} is unchanged and the work remains on ${branch}.`
  )
}

/** The gate said no on an abandoned branch: live is untouched and the work is still only on the branch. */
function reapHeldRed(args: { session: Session; branch: string; liveBranch: string; output: string }): string {
  const { session, branch, liveBranch, output } = args
  const tail = output.trim()
  return (
    `${session.humanName}'s session on ${session.machine} is gone with commits on ${branch} that are not on ${liveBranch}. ` +
    `A candidate merge of that branch failed the build gate, so nothing landed: ${liveBranch} is unchanged and the work remains on ${branch}${tail ? `. The gate reported: ${tail}` : '.'}`
  )
}

/** One attempt reached no verdict. Recorded per attempt, so the trace is the whole story. */
function reapAttemptStalled(args: {
  session: Session
  branch: string
  liveBranch: string
  attempt: number
  maxAttempts: number
  reason: string
  retryInMs: number
}): string {
  const { session, branch, liveBranch, attempt, maxAttempts, reason, retryInMs } = args
  return (
    `Attempt ${attempt} of ${maxAttempts} to land ${branch} for ${session.humanName}'s ended session did not complete (${reason}). ` +
    `${liveBranch} is unchanged, the commits are intact on ${branch}, and the next attempt is ${Math.round(retryInMs / 1000)}s away.`
  )
}

/** A round of attempts is spent — the branch is intact and unmerged, and nobody is coming back for it. */
function reapUnfinished(args: {
  session: Session
  branch: string
  liveBranch: string
  attempts: number
  reason: string
  retryInMs: number
}): string {
  const { session, branch, liveBranch, attempts, reason, retryInMs } = args
  return (
    `${session.humanName}'s session on ${session.machine} is gone with commits on ${branch} that are not on ${liveBranch}, ` +
    `and ${attempts} attempt${attempts === 1 ? '' : 's'} to land them did not complete (${reason}). ` +
    `${liveBranch} is unchanged and the work remains on ${branch}; the next round of attempts is ${Math.round(retryInMs / 60_000)} minutes away.`
  )
}

export function createReaper(deps: ReapDeps): Reaper {
  const maxAttempts = deps.maxAttempts ?? MAX_REAP_ATTEMPTS
  // Both ledgers are process-local on purpose: they are scheduling bookkeeping, not
  // facts about the repo. What a restart must not lose is the SAFETY answer, and that
  // does not live here — the durable sync log names every live commit this hub
  // published, and the engine reads it (alreadyLandedByHub) so a branch already landed
  // comes back 'noop' whether or not anything in this process remembers landing it.
  const attempts = new Map<string, { count: number; nextAt: number }>()
  const settledOutcome = new Map<string, ReapOutcome>()
  /**
   * SessionEnd nudges: sessionId → when its grace lapses. Process-local like the two
   * ledgers above and for the same reason — it is scheduling, not a fact about the
   * repo: a hub restarted mid-grace falls back to the timed window for that session,
   * which is the behavior every session had before nudges existed.
   */
  const nudges = new Map<string, number>()
  const tallies: Record<ReapOutcome, number> = { landed: 0, held: 0, nothing: 0, unfinished: 0 }
  let inFlight: string | null = null
  let running: Promise<void> = Promise.resolve()

  /** Doubling from REAP_RETRY_BASE_MS, capped — the wait between attempts in one round. */
  function backoffAfter(attemptCount: number): number {
    return Math.min(REAP_RETRY_BASE_MS * 2 ** (attemptCount - 1), REAP_RETRY_MAX_MS)
  }

  function report(session: Session, result: SyncResult, attemptCount: number): void {
    const at = deps.now()
    const branch = session.sync.workBranch
    const liveBranch = deps.store.state.repo.liveBranch

    if (result.result === 'noop') {
      // The live branch already contains everything this session pushed (or the branch
      // never reached origin at all): no work was stranded, so there is nothing to
      // state. A line here would put a departure notice on the board for every session
      // that finished cleanly, which is most of them.
      settledOutcome.set(session.id, 'nothing')
      tallies.nothing += 1
      return
    }

    if (result.result === 'green') {
      settledOutcome.set(session.id, 'landed')
      tallies.landed += 1
      const event = deps.store.state.syncLog.at(-1)
      const files = event && event.sha === result.sha ? event.files : []
      const message = reapLanded({ session, branch, liveBranch, sha: result.sha, files })
      // The engine suppresses its own room broadcast for this trigger (its line is
      // shaped around a task and a release neither of which happened here), so this is
      // the single statement peers get about files that moved under them.
      toRoom(
        deps.store,
        {
          id: deps.newId(),
          kind: 'sync_event',
          severity: 'info',
          message,
          relatedSessionId: session.id,
          relatedPaths: files,
          at,
        },
        at,
      )
      deps.store.mutate(
        'activity.add',
        { entry: { at, text: message, sessionId: session.id, severity: 'info', tag: 'reap.landed' } },
        at,
      )
      return
    }

    if (result.result === 'red' || result.result === 'conflict') {
      // Both are verdicts about the BRANCH — a failing gate, or history that disagrees
      // with live — so both are terminal: re-running the merge cannot change either, and
      // a retry loop against a dead branch is its own outage.
      settledOutcome.set(session.id, 'held')
      tallies.held += 1
      const message =
        result.result === 'conflict'
          ? reapHeldConflict({ session, branch, liveBranch, files: result.files })
          : reapHeldRed({ session, branch, liveBranch, output: result.output ?? '' })
      // Nobody is watching this branch — the author's session ended. Without a room
      // broadcast a red reap would be a silent decision not to merge someone's work,
      // which is the failure mode the whole plane is meant to make impossible.
      toRoom(
        deps.store,
        {
          id: deps.newId(),
          kind: 'sync_event',
          severity: 'block',
          message,
          relatedSessionId: session.id,
          at,
        },
        at,
      )
      deps.store.mutate('activity.add', { entry: { at, text: message, sessionId: session.id, severity: 'block' } }, at)
      return
    }

    // An error is a reap that got no verdict (fetch down, push refused, the row pruned
    // out from under it). Retryable — and now each attempt is a line, because the
    // attempts are spaced by backoffAfter rather than by the 5s tick that noticed the
    // fault. The single warn line this used to emit stated an outcome with no trace of
    // how it was reached: three identical failures and one flapping one read the same.
    const retryInMs = attemptCount < maxAttempts ? backoffAfter(attemptCount) : REAP_RETRY_ROUND_MS
    scheduleRetry(session.id, at + retryInMs)
    if (attemptCount < maxAttempts) {
      const line = reapAttemptStalled({
        session,
        branch,
        liveBranch,
        attempt: attemptCount,
        maxAttempts,
        reason: result.reason,
        retryInMs,
      })
      deps.store.mutate('activity.add', { entry: { at, text: line, sessionId: session.id, severity: 'warn' } }, at)
      return
    }
    settledOutcome.set(session.id, 'unfinished')
    tallies.unfinished += 1
    const message = reapUnfinished({
      session,
      branch,
      liveBranch,
      attempts: attemptCount,
      reason: result.reason,
      retryInMs,
    })
    deps.store.mutate('activity.add', { entry: { at, text: message, sessionId: session.id, severity: 'warn' } }, at)
  }

  function scheduleRetry(sessionId: string, nextAt: number): void {
    const entry = attempts.get(sessionId)
    if (entry) entry.nextAt = nextAt
  }

  async function reap(session: Session, attemptCount: number): Promise<void> {
    try {
      // taskId is deliberately null. A session going gone is not a claim that its task is
      // finished, so landing the code must not flip a task to done on the strength of an
      // agent that stopped mid-edit. The commits reach the live branch; the task stays
      // claimable — which is what the wind-down below is for.
      const result = await deps.sync({ sessionId: session.id, taskId: null, trigger: 'reap' })
      report(session, result, attemptCount)
    } finally {
      // The departure may never have been wound down: SessionEnd writes status 'gone' and
      // leaves the lease held and the task claimed for a successor in the same clone to
      // inherit, and by the time a session is eligible for reaping that successor has not
      // come. Worse, a green reap RELEASES that lease on its way out (performSync), and
      // expireLeases over a held lease is the only path that returns a task claimed by a
      // dead session to the open pool — so a reap without this leaves T-01 in_progress
      // under a session that ended, with nothing left to expire it, and the row unprunable
      // behind it. Runs on every outcome including the failures: a red gate and an
      // unreachable origin are facts about the code, not evidence that anyone is coming
      // back. Idempotent, so the retries cost nothing.
      const current = deps.store.state.sessions[session.id]
      if (current) windDownSession(deps.store, current, deps.now(), deps.newId)
    }
  }

  return {
    sweep(now: number): void {
      const state = deps.store.state
      // A session revived by a resume from its own clone is a live session again, and
      // whatever it does next may strand work again — so its verdict is dropped and it
      // is fully reapable the next time it goes away. Same for a pruned row.
      for (const id of [...attempts.keys()]) {
        const session = state.sessions[id]
        if (session && session.status === 'gone') continue
        attempts.delete(id)
        settledOutcome.delete(id)
      }
      // A nudge follows the same rule: a revived session is live again, and its NEXT
      // departure earns no acceleration from an end that no longer describes it.
      for (const id of [...nudges.keys()]) {
        const session = state.sessions[id]
        if (session && session.status === 'gone') continue
        nudges.delete(id)
      }
      // One reap at a time. They serialise behind the git lock regardless; queueing
      // every candidate on every 5s tick would just build an unbounded backlog of
      // 22s gate runs against the one clone.
      if (inFlight) return
      // sessionsAwaitingReap hands them back in reap order (newest departure first).
      // 'landed', 'held' and 'nothing' are answers about the branch and stand: re-running
      // a 22s gate against a branch that cannot change would be its own outage. Only
      // 'unfinished' is about the hub's own luck reaching origin, so it expires — the
      // scheduled time is when the next round starts.
      // A nudge past its grace stands in for the REAP_AFTER_MS wait and for nothing
      // else: sessionsAwaitingReap still applies every other check, so a nudged session
      // whose clone started a successor is skipped exactly like an un-nudged one.
      const nudgeLapsed = (id: string): boolean => {
        const readyAt = nudges.get(id)
        return readyAt !== undefined && now >= readyAt
      }
      const target = sessionsAwaitingReap(state, now, nudgeLapsed).find((s) => {
        const outcome = settledOutcome.get(s.id)
        if (outcome && outcome !== 'unfinished') return false
        const entry = attempts.get(s.id)
        return !entry || now >= entry.nextAt
      })
      if (!target) return
      if (settledOutcome.get(target.id) === 'unfinished') {
        // A fresh round: the previous one's verdict is superseded by whatever this one finds.
        settledOutcome.delete(target.id)
        attempts.delete(target.id)
      }
      const attemptCount = (attempts.get(target.id)?.count ?? 0) + 1
      // nextAt is provisional until report() schedules the real backoff: it keeps the
      // ticks that arrive while the gate runs from queueing a second attempt behind it.
      attempts.set(target.id, { count: attemptCount, nextAt: now + backoffAfter(attemptCount) })
      inFlight = target.id
      running = reap(target, attemptCount)
        .catch(() => undefined)
        .finally(() => {
          inFlight = null
        })
    },
    nudge(sessionId: string, at: number): void {
      // Every nudge in the same CLONE re-graces too. One-shot `claude -p` loops reuse
      // one branch across sessions, and a predecessor's nudge otherwise outlives its
      // grace while the successor runs — the first sweep tick after the successor ends,
      // before the NEXT prompt registers, then reaps the shared branch mid-loop,
      // carrying half-done work to live and returning the task to the pool. Confirmed
      // by repro against real git fixtures. A clone's grace is measured from its LATEST
      // SessionEnd, which is the only clock that means "the loop may be over".
      const cloneId = deps.store.state.sessions[sessionId]?.cloneId
      if (cloneId !== undefined) {
        for (const id of nudges.keys()) {
          if (deps.store.state.sessions[id]?.cloneId === cloneId) nudges.set(id, at + NUDGE_GRACE_MS)
        }
      }
      nudges.set(sessionId, at + NUDGE_GRACE_MS)
    },
    isReaping: (sessionId: string) => inFlight === sessionId,
    settled: () => running,
    outcomeOf: (sessionId: string) => settledOutcome.get(sessionId),
    counts: () => ({ ...tallies }),
  }
}
