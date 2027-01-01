// Hub-side hook endpoints. Two wire dialects arrive here:
//  - Native `http` hooks (PreToolUse, UserPromptSubmit) POST Claude Code's own stdin
//    JSON (session_id, tool_name, tool_input, cwd, ...) and expect hookSpecificOutput.
//  - Command hooks (hook.mjs) POST our wire types from types.ts and get HookResponse.
// The PreToolUse handler is the fast path: in-memory work only, nothing awaited.

import path from 'node:path'
import type { Store } from '../state.ts'
import { dict, isStringList, stringsOf } from '../maps.ts'
import { factLine, oneLine } from '../sanitize.ts'
import { isSha } from '../sync/refs.ts'
import type {
  FastPathLatency,
  HookResponse,
  LeaseMode,
  PostToolUseBody,
  ResumerResponse,
  ScopeLease,
  Session,
  SessionStartBody,
  StopBody,
} from '../types.ts'
import { activeHeat, decidePreToolUse } from '../fastpath.ts'
import { createLatencyWindow } from '../latency.ts'
import { drainForSession, needsCompaction, type NoticeUrgency } from '../notices.ts'
import { createProgressTracker } from '../progress.ts'
import { activeLeases, ensureLease, findBlockingLease, ownLease } from '../leases.ts'
import { capturePrompt, registerSession, revokeSessionKey, touchSession } from '../sessions.ts'
import { deliverPrompts, pendingResumeCancel, recordResumeOutcome, takeResumeJob } from '../prompts.ts'
import { createResumerRegistry, readResumerBeat, type ResumerRegistry } from '../resumers.ts'
import type { SessionIdentity } from '../identity.ts'
import type { CloneAuth } from './clone-gate.ts'
import { createTask } from '../tasks.ts'
import { toDashboard, toSession } from '../routing.ts'
import { agentErrorLine, bashOverlapFinding, moreOnBoard } from '../messages.ts'
import { joinOpenProposals } from '../contracts/lifecycle.ts'

export type HookDeps = {
  store: Store
  newId: () => string
  now: () => number
  /**
   * The conductor's turn-boundary hook (conductor.ts), present only when --conductor
   * is on. Called inside stop() before prompt delivery, wrapped in a catch: dispatch
   * is advisory, and the Stop response must be identical to a conductor-less hub when
   * anything about it fails.
   */
  conductor?: { onStop(sessionId: string, at: number): void }
  /** In-memory repo file list, refreshed by the sync engine after each sync. */
  repoTree: () => string[]
  liveTip: () => string | null
  enqueue: (job: { kind: string; payload: unknown }) => void
  /** Contract drift check on lease grant (§12); wired at integration. */
  onLeaseActivity?: (args: { lease: ScopeLease; now: number }) => void
  /**
   * Session-key identity (identity.ts). One job here now that the hook surface
   * authenticates: derive the key the SessionStart seed states back to the session's own
   * clone. The seed is the ONLY place a key is published — it is in no board snapshot,
   * no notice and no hub_get_board result, which is what makes it a credential rather
   * than a second name. Absent in unit fixtures that exercise no MCP surface; the seed
   * then states the id alone, exactly as it did before the key existed.
   */
  identity?: SessionIdentity
  /**
   * The resident-resumer registry (resumers.ts). Optional so a caller can share ONE
   * registry with the surfaces that read it (index.ts hands the same instance to
   * queuePrompt); absent, the handler set owns a private one, like the latency window
   * and the progress tracker beside it. Either way it lives outside HubState.
   */
  resumers?: ResumerRegistry
  /**
   * The lease enforcement mode (config.ts `leases`), as a thunk like repoTree/liveTip.
   * Absent means STRICT — the pre-ladder posture every fixture written before the
   * ladder assumes — while the product default is advisory; index.ts always passes
   * the configured mode, so the fallback is reachable only from tests that state none.
   */
  leases?: () => LeaseMode
  /**
   * The reaper's SessionEnd acceleration (sync/reap.ts `nudge`), wired in index.ts when
   * config.landOnSessionEnd is on. A clean SessionEnd is the platform stating the
   * session is over, so the reap that the timed REAP_AFTER_MS window would run anyway
   * becomes eligible after a short grace instead — same successor-inheritance guard,
   * same gate, same ledger. Absent (unit fixtures, or --land-on-session-end off), a
   * departure waits out the timed window, the pre-nudge behavior.
   */
  nudgeReap?: (sessionId: string, at: number) => void
}

// Platform stdin JSON for native http hooks (fields we consume).
type PlatformHookBody = {
  session_id?: string
  cwd?: string
  tool_name?: string
  tool_input?: { file_path?: string; notebook_path?: string; command?: string }
  prompt?: string
}

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])

/** Consecutive tool-failure counts per session (agent_error inference §18). Ephemeral by design. */
const failureStreaks = new Map<string, number>()

/** Both arguments come straight off the wire: anything but a string is not a path. */
function repoRelative(cwd: unknown, filePath: unknown): string | null {
  if (typeof filePath !== 'string' || filePath === '') return null
  if (typeof cwd !== 'string' || cwd === '') return filePath
  const rel = path.relative(cwd, filePath)
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null // outside the repo: not ours to gate
  return rel.split(path.sep).join('/')
}

/**
 * The L1 cache refresh that rides every hook response (§21). A path held by a PEER is
 * reported by the holder's human name and TTL and by nothing else: a peer's session id
 * is half of the token-less MCP identity, and this response goes to a DIFFERENT clone —
 * a snapshot that mapped paths → peers' session ids handed the whole roster to every
 * enrolled checkout, which is how the audited impersonation chain started. (When it was
 * written the endpoint was unauthenticated too, so the roster went to anyone who could
 * reach the port.) The VIEWER's own id stays: the L1 guard needs it to tell its own
 * lease from a peer's (cli/src/l1.ts), and the viewer already has it.
 *
 * This snapshot is what the CLI's offline L1 tier and pre-commit L2 tier deny from,
 * and those tiers are dumb on purpose: they compare a path against this map and never
 * hold policy of their own, so enforcement policy lives hub-side alone. That is why
 * the escalation ladder is applied HERE: in strict mode every active-lease path ships;
 * in advisory mode only the currently ENFORCEABLE paths do — a lease carrying an
 * 'incompatible' overlap verdict, or a path heat-escalated within HEAT_TTL_MS — and an
 * unescalated lease is advisory data the tiers rightly never see.
 */
function leaseSnapshot(
  store: Store,
  now: number,
  viewerSessionId: string,
  mode: LeaseMode,
): NonNullable<HookResponse['leaseSnapshot']> {
  const out: NonNullable<HookResponse['leaseSnapshot']> = dict()
  for (const lease of activeLeases(store.state, now)) {
    const holder = store.state.sessions[lease.sessionId]
    // Scoped to the VIEWER: the fast path escalates per pair, and a snapshot that ships
    // a lease armed against somebody else makes the offline tier deny an edit the hub
    // itself allows — the exact false-denial class the ladder removes. Verified by repro:
    // a third session's L1 denied on Maya's lease over a verdict that named only Dev.
    const verdictEscalated =
      lease.overlaps?.some((o) => o.verdict === 'incompatible' && o.sessionId === viewerSessionId) ?? false
    for (const p of lease.paths) {
      if (mode === 'advisory' && !verdictEscalated && activeHeat(store.state, p, now) === undefined) continue
      out[p] = {
        ...(lease.sessionId === viewerSessionId ? { sessionId: lease.sessionId } : {}),
        humanName: holder?.humanName ?? lease.humanId,
        expiresAt: lease.expiresAt,
      }
    }
  }
  return out
}

/** How long a hook drain waits for an enqueued compact job before the budget-rules
 *  fallback delivers the pile verbatim (§17). Covers provider 'none', where the
 *  job no-ops — notices are never held past this window. */
const COMPACT_GRACE_MS = 5_000

function pullAdvice(
  deps: HookDeps,
  sessionId: string,
): { pullAdvised?: boolean; liveTip?: string; syncedTip?: string } {
  const tip = deps.liveTip()
  const session = deps.store.state.sessions[sessionId]
  if (!tip || !session) return {}
  const requested = session.sync.pullRequested === true
  const behind = !!session.sync.baseSha && session.sync.baseSha !== tip
  if (!requested && !behind) return {}
  if (requested) {
    // hub_resync's one-shot advisory: consumed by this response, then cleared.
    deps.store.mutate('session.divergence', { sessionId, pullRequested: false }, deps.now())
  }
  return {
    pullAdvised: true,
    liveTip: tip,
    // After this session's own squash merge, the clone's pull is a reset onto live
    // (rebasing already-squashed micro-commits self-conflicts); syncedTip rides
    // every advisory until the clone reports a baseSha equal to the live tip.
    ...(session.sync.syncedTip ? { syncedTip: session.sync.syncedTip } : {}),
  }
}

/** The clone caught up to live: the post-sync reset marker has served its purpose. */
function clearSyncedTipIfCaughtUp(deps: HookDeps, sessionId: string, baseSha: string, at: number): void {
  const session = deps.store.state.sessions[sessionId]
  if (!session?.sync.syncedTip) return
  if (deps.liveTip() === baseSha) {
    deps.store.mutate('session.divergence', { sessionId, syncedTip: null }, at)
  }
}

export function createHookHandlers(deps: HookDeps) {
  const { store, newId, now } = deps

  /** Sessions with a compact job in flight: sessionId → enqueue time. Ephemeral by
   *  design — after a hub restart the next pile-up simply re-enqueues. */
  const compactInFlight = new Map<string, number>()

  // Fast-path instrumentation and the §18 progress inference both live for the life of
  // the handler set: neither is state anyone can act on, so neither touches HubState.
  const latency = createLatencyWindow()
  const progress = createProgressTracker()
  const resumers = deps.resumers ?? createResumerRegistry()
  /** See HookDeps.leases: absent means strict, the pre-ladder fixture posture. */
  const leaseMode = (): LeaseMode => deps.leases?.() ?? 'strict'

  /** Notices first, then operator prompt relays: undefined when both are empty. */
  function joinContext(drained: string | undefined, promptLines: string[]): string | undefined {
    const joined = [drained, ...promptLines].filter(Boolean).join('\n')
    return joined || undefined
  }

  /**
   * Drain this session's pending notices, letting §17 compaction precede delivery:
   * a pile over the threshold is held for one hook while the compact job runs, and
   * the compacted paragraph ships on the next drain. If the job never lands
   * (no provider, model failure), the grace window expires and the pile falls
   * through to drainForSession's documented budget rules.
   *
   * `urgency` is delivery timing (notices.ts NoticeUrgency): post-tool-use drains
   * 'urgent' — a mid-task interruption has to earn itself, and trial 4 measured
   * each info notice on a PostToolUse response costing a pure-latency reasoning
   * turn — while the turn boundaries (Stop, UserPromptSubmit) and PreToolUse
   * (whose context rides the edit decision itself, first-overlap FYI included)
   * drain 'all'. needsCompaction sees the same filter, so an info pile that
   * cannot ship on a drain neither compacts from it nor holds an urgent notice
   * behind a compact job it is not part of.
   */
  function drainWithCompaction(sessionId: string, urgency: NoticeUrgency): string | undefined {
    const at = now()
    if (!needsCompaction(store.state, sessionId, urgency)) {
      // The in-flight marker tracks the FULL pile; only an 'all' drain can observe
      // that pile shrinking below the threshold, so only an 'all' drain clears it —
      // a mid-task 'urgent' drain leaving it alone keeps a boundary-enqueued
      // compact job's grace window intact.
      if (urgency === 'all') compactInFlight.delete(sessionId)
      return drainForSession(store, sessionId, at, urgency).context
    }
    const enqueuedAt = compactInFlight.get(sessionId)
    if (enqueuedAt === undefined) {
      compactInFlight.set(sessionId, at)
      deps.enqueue({ kind: 'compact', payload: { sessionId } })
      return undefined
    }
    if (at - enqueuedAt <= COMPACT_GRACE_MS) return undefined
    compactInFlight.delete(sessionId)
    return drainForSession(store, sessionId, at, urgency).context
  }

  return {
    /** Rolling hub-side fast-path decision latency (ARCHITECTURE §2), for /healthz and the board. */
    latency(): FastPathLatency {
      return latency.stats()
    },

    /** The live resumer registry, for the surfaces that read it (queuePrompt, the panel). */
    resumers,

    /**
     * POST /v1/hooks/resumer — the resident resumer's registration, liveness beat and
     * poll for work, in one request (docs/MULTIPLAYER.md §7).
     *
     * `auth` is the enrolment the clone gate already verified, and `auth.cloneId` is the
     * ONLY identity read here. `body.cloneId` is a claim: honouring it would let any
     * enrolled clone collect another clone's queued prompts and execute them on its own
     * disk — the same class of hole the auth pass closed for leases. The body names no
     * session, so the gate's ownership check found nothing to check, which is correct:
     * this request acts for a CLONE, not a session.
     *
     * `auth` is null only where no clone identity is wired at all (unit fixtures). Such
     * a request registers nothing and is answered as what it is: unidentified.
     */
    resumer(body: unknown, auth: CloneAuth | null = null): ResumerResponse {
      const at = now()
      if (!auth) {
        return {
          ok: false,
          error:
            'This request proved no clone, so no resumer was registered for one. A resumer poll presents its clone token as an Authorization bearer header, exactly as every other /v1/hooks/* call does.',
          pollMs: resumers.pollMs,
        }
      }
      const { beat, results } = readResumerBeat(body, { cloneId: auth.cloneId, at })
      const { pid, machine, root } = resumers.observe(beat)
      const holds = pid === beat.pid && machine === beat.machine && root === beat.root
      // Reports first: a poll that both reports a finished resume and collects the next
      // job leaves the board consistent in that order, never the other way round. It also
      // means a `cancelled` report in THIS body clears the cancelling state before the
      // cancel below is computed, so a taken cancel is never handed back a second time.
      //
      // `auth.cloneId` rides every report for the same reason it is the only identity read
      // above: a report is a WRITE to a prompt's resume state, and the prompt ids in the
      // body are a claim. Reports were the one thing here still taken at their word, and
      // that is what made a forged `cancelled` from any enrolled clone able to defeat an
      // operator's cancel of a run on someone else's laptop (prompts.ts).
      for (const report of results) recordResumeOutcome(store, { report, at, cloneId: auth.cloneId })
      // The cancel outranks new work (docs/MULTIPLAYER.md §8): takeResumeJob already
      // skips a session with a cancel in flight, so the two can ride one response without
      // the daemon being told to start and stop the same session at once.
      //
      // Both go only to the clone's own daemon. A second checkout with a copied token still
      // has its reports recorded above, and is told below whose clone this is.
      const cancel = holds ? pendingResumeCancel(store.state, auth.cloneId) : null
      const job = holds ? takeResumeJob(store, { cloneId: auth.cloneId, at }) : null
      return {
        ok: true,
        ...(job ? { work: [job] } : {}),
        ...(cancel ? { cancel } : {}),
        resumer: { pid, machine, ...(root !== undefined ? { root } : {}) },
        pollMs: resumers.pollMs,
      }
    },

    /** Fast path. Returns the platform hookSpecificOutput JSON. */
    preToolUse(body: PlatformHookBody): Record<string, unknown> {
      // Monotonic either side of the decision; wall time can step backwards.
      const startedAt = performance.now()
      const at = now()
      const sessionId = body.session_id ?? ''
      touchSession(store, sessionId, at)

      const rel = EDIT_TOOLS.has(body.tool_name ?? '')
        ? repoRelative(body.cwd, body.tool_input?.file_path ?? body.tool_input?.notebook_path)
        : null
      const before = ownLease(store.state, sessionId, at)
      const beforePaths = before ? before.paths.length : -1
      const result = decidePreToolUse(store, deps.repoTree(), {
        sessionId,
        toolName: body.tool_name ?? '',
        paths: rel ? [rel] : [],
        now: at,
        newId,
        leases: leaseMode(),
      })

      if (result.decision !== 'allow' && result.blockedBy && rel) {
        // §2 slow path: the Tier-1 decision already shipped in this response.
        // Adjudication reads both intents afterwards and reports whether the two
        // workstreams are genuinely incompatible or merely co-located; its verdict
        // reaches both sessions on their next hooks.
        deps.enqueue({
          kind: 'adjudicate',
          payload: { sessionA: sessionId, sessionB: result.blockedBy, path: rel },
        })
      }
      // Regardless of the decision: a deny for one path in the input can ride alongside a
      // fresh overlap on another, and that pair still needs its adjudication.
      if (result.overlapFirst && rel) {
        // Advisory mode's first overlap of a (lease, session) pair: the same
        // adjudication job a deny enqueues, from an edit that proceeded. Its verdict
        // lands on the holder's lease (slowpath/adjudicate.ts), and 'incompatible'
        // is what arms escalation for this session's next edit to the path.
        deps.enqueue({
          kind: 'adjudicate',
          // The overlap's OWN path, not this edit's: on a multi-path input the deny that
          // carried this overlapFirst names a different file.
          payload: {
            sessionA: sessionId,
            sessionB: result.overlapFirst.holderSessionId,
            path: result.overlapFirst.path,
          },
        })
      }

      if (result.decision === 'allow' && rel) {
        const lease = ownLease(store.state, sessionId, at)
        // Drift + Tier-3 fire on lease GRANT (creation or path accretion), never on a
        // plain TTL refresh — otherwise consumers hear drift on every keystroke (§12).
        if (lease && lease.paths.length !== beforePaths) {
          deps.onLeaseActivity?.({ lease, now: at })
          deps.enqueue({ kind: 'semantic_sweep', payload: {} })
        }
      }

      // This drain stays 'all': the advisory first-overlap FYI the decision above just
      // queued for THIS session (fastpath.ts) is info-severity and delivers on this
      // very response — the moment the facts are about. The measured mid-task noise
      // (trial 4) was info on POST-tool-use responses, and that is where the 'urgent'
      // filter sits.
      const additionalContext = drainWithCompaction(sessionId, 'all')
      const out: Record<string, unknown> = { hookEventName: 'PreToolUse' }
      if (result.decision !== 'allow') {
        // Spec-defer ships as deny with the queue-behind-lease facts (ARCHITECTURE §3b).
        out.permissionDecision = 'deny'
        // The reason quotes the holder's recorded intent and task title: a peer's words.
        out.permissionDecisionReason = factLine(result.reason ?? '')
      }
      if (additionalContext) out.additionalContext = additionalContext
      latency.record(performance.now() - startedAt)
      return Object.keys(out).length > 1 ? { hookSpecificOutput: out } : {}
    },

    /** Native http hook: intent capture. */
    userPromptSubmit(body: PlatformHookBody): Record<string, unknown> {
      const at = now()
      const sessionId = body.session_id ?? ''
      touchSession(store, sessionId, at)
      if (typeof body.prompt === 'string' && body.prompt !== '') capturePrompt(store, sessionId, body.prompt, at)
      // A submitted prompt IS a turn boundary: everything queued drains here.
      const additionalContext = drainWithCompaction(sessionId, 'all')
      return additionalContext ? { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext } } : {}
    },

    /**
     * Registration, and the one place a session key is ever published. The endpoint
     * requires a clone token (docs/AUTH.md), so `auth` is the enrolment the request
     * proved and every identity fact about the session comes from it: which clone it
     * belongs to, and the fingerprint its key derives from. A request that authenticated
     * as some OTHER clone never reaches here — the gate answers 403 — and if it did, it
     * would still get the board seed minus the key and re-bind nothing.
     *
     * `auth` is null only where no clone identity is wired (unit fixtures with no MCP or
     * auth surface); the session then has no binding and the seed states no key.
     */
    sessionStart(body: SessionStartBody, auth: CloneAuth | null = null): HookResponse {
      const at = now()
      // A registration that names no session registers none; without this it would be
      // stored under the key 'undefined', and every such clone would share it.
      if (typeof body.sessionId !== 'string' || body.sessionId === '') {
        return auth?.enrolment ? { enrolment: auth.enrolment } : {}
      }
      const { session, authenticated, created, branchRefused } = registerSession(store, body, at, auth)
      // §11 late joiner: a session registering mid-window becomes a party to open
      // greenfield proposals (their parties are the whole room); its copy of the
      // proposal quotes the remaining window and drains into the context below.
      // A POST that could not prove it is this session's clone speaks for nobody, so
      // it neither joins proposals in the session's name nor consumes its pull advisory.
      const ownCall = created || authenticated
      if (ownCall) {
        joinOpenProposals(store, { sessionId: session.id, paths: [], newSession: true, now: at, newId })
      }
      const context = [
        buildSessionSeed(deps, session.id, authenticated),
        branchRefused ? factLine(branchRefused) : '',
        ownCall ? drainForSession(store, session.id, at).context : '',
      ]
        .filter(Boolean)
        .join('\n\n')
      return {
        context: context || undefined,
        leaseSnapshot: leaseSnapshot(store, at, session.id, leaseMode()),
        ...(ownCall ? pullAdvice(deps, session.id) : {}),
        // The §Compatibility exchange states the new clone token exactly once, here.
        ...(auth?.enrolment ? { enrolment: auth.enrolment } : {}),
      }
    },

    postToolUse(body: PostToolUseBody): HookResponse {
      const at = now()
      const session = store.state.sessions[body.sessionId]
      if (!session) {
        // A missed SessionStart POST (hub down at start, hook timeout) must not
        // leave the session ungated for life: the CLI re-POSTs session-start on
        // this flag. No ghost session is created server-side.
        return { unknownSession: true }
      }
      touchSession(store, body.sessionId, at)

      // Bash retro-grant (§3): Bash commands are not path-gated up front, so the
      // micro-commit sweep's paths are attributed after the fact — added to this
      // session's lease so the files are leased like any edit. Paths held by
      // ANOTHER session are never stolen; the overlap is stated as a finding to
      // both sessions and the dashboard.
      const paths = stringsOf(body.paths)
      if (body.toolName === 'Bash' && paths.length > 0) {
        const grantable: string[] = []
        const overlaps = new Map<string, { holder: Session; lease: ScopeLease; paths: string[] }>()
        for (const p of paths) {
          const blocker = findBlockingLease(store.state, p, body.sessionId, at)
          const holder = blocker ? store.state.sessions[blocker.sessionId] : undefined
          if (!blocker || !holder) {
            // No live blocker (or a ghost holder the sweep will expire): grant.
            grantable.push(p)
            continue
          }
          const entry = overlaps.get(blocker.id) ?? { holder, lease: blocker, paths: [] }
          entry.paths.push(p)
          overlaps.set(blocker.id, entry)
        }
        if (grantable.length > 0) {
          ensureLease(store, session, grantable, session.lastPrompt, at, newId())
        }
        for (const { holder, lease, paths } of overlaps.values()) {
          const message = bashOverlapFinding({ editor: session, holder, lease, paths })
          const base = { kind: 'finding' as const, severity: 'warn' as const, message, relatedPaths: paths, at }
          toSession(store, body.sessionId, { ...base, id: newId(), relatedSessionId: holder.id }, at)
          toSession(store, holder.id, { ...base, id: newId(), relatedSessionId: body.sessionId }, at)
          // The ladder sees Bash collisions too: without this, a pair that only ever
          // met through Bash sweeps stayed off the overlap ledger, so no adjudication
          // ran and escalation could never arm — an advisory hub was blind to exactly
          // the edits its gate is most nervous about. Same first-per-pair gating as
          // the fast path's overlapFirst.
          const firstForPair = !lease.overlaps?.some((o) => o.sessionId === body.sessionId)
          store.mutate(
            'lease.overlap',
            { leaseId: lease.id, sessionId: body.sessionId, humanId: session.humanId, at },
            at,
          )
          if (firstForPair && paths[0]) {
            deps.enqueue({
              kind: 'adjudicate',
              payload: { sessionA: body.sessionId, sessionB: holder.id, path: paths[0] },
            })
          }
        }
      }

      // A sha that is not one is ignored rather than refused: it becomes a git argument at
      // the next sync (sync/refs.ts), and nothing else in this request depends on it.
      const committed = isSha(body.commit?.sha) ? body.commit.sha : null
      if (committed) {
        const lease = ownLease(store.state, body.sessionId, at)
        if (lease) {
          store.mutate(
            'lease.commitRange',
            {
              leaseId: lease.id,
              commitRange: {
                from: lease.commitRange?.from ?? committed,
                to: committed,
              },
            },
            at,
          )
        }
      }
      // Renames/deletes count as edits to both old and new paths (§5 edge rules).
      // Bash sweeps already carry both sides in body.paths and went through the
      // no-steal retro-grant above, so only non-Bash renames add paths here.
      const renamed = Array.isArray(body.renames)
        ? body.renames
            .map((r) => [r?.from, r?.to])
            .filter(isStringList)
            .flat()
        : []
      if (renamed.length > 0 && body.toolName !== 'Bash') {
        const lease = ownLease(store.state, body.sessionId, at)
        if (lease) {
          store.mutate('lease.addPaths', { leaseId: lease.id, paths: renamed }, at)
        }
      }
      if (isSha(body.baseSha)) {
        store.mutate('session.divergence', { sessionId: body.sessionId, baseSha: body.baseSha }, at)
        clearSyncedTipIfCaughtUp(deps, body.sessionId, body.baseSha, at)
      }

      // Integration signal (§2): Bash exit codes feed build status + agent_error inference.
      if (body.toolName === 'Bash' && typeof body.exitCode === 'number') {
        const command = typeof body.command === 'string' ? body.command.slice(0, 120) : undefined
        const buildish = /\b(test|build|tsc|typecheck|lint|vitest|jest|pytest)\b/.test(String(body.command ?? ''))
        if (buildish) {
          store.mutate('build.status', { status: body.exitCode === 0 ? 'passing' : 'failing', source: 'session' }, at)
        }
        const streak = body.exitCode === 0 ? 0 : (failureStreaks.get(body.sessionId) ?? 0) + 1
        failureStreaks.set(body.sessionId, streak)
        if (streak === 3) {
          const session = store.state.sessions[body.sessionId]
          if (session) {
            store.mutate('session.health', { sessionId: body.sessionId, state: 'erroring', lastError: command }, at)
            toDashboard(
              store,
              {
                id: newId(),
                kind: 'agent_error',
                severity: 'warn',
                message: agentErrorLine({
                  session,
                  detail: `3 consecutive non-zero exits, latest: ${command ?? 'command unavailable'}`,
                }),
                relatedSessionId: body.sessionId,
                at,
              },
              at,
            )
          }
        }
      }

      // §18 progress: derived here, after the edit's lease bookkeeping and the build
      // signal above have landed, from edit counts and the recorded build status alone.
      // Throttled per task and routed to the dashboard only — never into a hook response.
      progress.observe(store, { sessionId: body.sessionId, now: at, newId })

      return {
        // 'urgent' only: this response interrupts the agent's current move, so a
        // mid-task delivery has to earn itself — a denial or a stale warning does,
        // an FYI does not (trial 4: each mid-task info notice cost a reasoning
        // turn of pure latency). Info waits, undropped, for the Stop drain below.
        context: drainWithCompaction(body.sessionId, 'urgent'),
        leaseSnapshot: leaseSnapshot(store, at, body.sessionId, leaseMode()),
        ...pullAdvice(deps, body.sessionId),
      }
    },

    stop(body: StopBody): HookResponse {
      const at = now()
      touchSession(store, body.sessionId, at)
      if (isSha(body.baseSha)) {
        store.mutate('session.divergence', { sessionId: body.sessionId, baseSha: body.baseSha }, at)
        clearSyncedTipIfCaughtUp(deps, body.sessionId, body.baseSha, at)
      }
      if (body.pullOk) {
        // A safe-point pull succeeded: the degraded badge clears and lastPullAt
        // records the last SUCCESSFUL pull (§8 — the meter recovers).
        store.mutate('session.divergence', { sessionId: body.sessionId, lastPullOk: true, lastPullAt: at }, at)
      }
      if (body.pullFailed) {
        // Safe-point pull failed on the clone (§5 edge rules): degraded sync badge,
        // human notified. lastPullAt is untouched — it means last successful pull.
        store.mutate('session.divergence', { sessionId: body.sessionId, lastPullOk: false }, at)
        const session = store.state.sessions[body.sessionId]
        if (session) {
          store.mutate(
            'activity.add',
            {
              entry: {
                at,
                text: `${session.humanName}'s clone could not rebase onto ${store.state.repo.liveBranch}; the rebase was aborted. The session keeps working on its held paths.`,
                sessionId: body.sessionId,
                severity: 'warn',
              },
            },
            at,
          )
        }
      }
      deps.enqueue({ kind: 'semantic_sweep', payload: {} }) // §3 Tier 3 fires on Stop
      // The conductor's moment, BEFORE delivery: a dispatch it enqueues here rides this
      // very response like any operator prompt. The catch is the fail-open guarantee —
      // the conductor is advisory intelligence, and no error of its may touch a hook.
      try {
        deps.conductor?.onStop(body.sessionId, at)
      } catch {
        // stated policy, not an oversight: the Stop response proceeds as if no conductor existed
      }
      // Turn boundary: the primary prompt-delivery point (docs/MULTIPLAYER.md §3).
      // stop_hook_active true means this stop was already blocked once, so the prompt
      // rides context instead — the consecutive-block cap stays unreachable from here.
      const delivery = deliverPrompts(store, {
        sessionId: body.sessionId,
        stopHookActive: body.stopHookActive,
        at,
      })
      return {
        ...(delivery.stopBlockReason ? { stopBlockReason: delivery.stopBlockReason } : {}),
        // The turn boundary: everything queued — info included — drains here.
        context: joinContext(drainWithCompaction(body.sessionId, 'all'), delivery.contextLines),
        leaseSnapshot: leaseSnapshot(store, at, body.sessionId, leaseMode()),
        ...pullAdvice(deps, body.sessionId),
      }
    },

    heartbeat(body: { sessionId: string }): HookResponse {
      if (!store.state.sessions[body.sessionId]) {
        // Missed SessionStart: the CLI re-registers on this flag (§21 — degradation
        // resumes when the hub returns). No ghost session is created server-side.
        return { unknownSession: true }
      }
      touchSession(store, body.sessionId, now())
      return {}
    },

    sessionEnd(body: { sessionId: string }): HookResponse {
      const at = now()
      const session = store.state.sessions[body.sessionId]
      if (session) {
        // Clean end: mark gone so the liveness sweep (which only walks active/idle/
        // stale) never fires a false peer_disconnected warning — but leases keep
        // their natural TTL and tasks stay claimed. One-shot `claude -p` sessions
        // end after every prompt; a successor session in the same clone inherits the
        // leases at its SessionStart, and true abandonment is what the TTL sweep and
        // the 5-minute-quiet gone path (windDownSession) are for.
        store.mutate('session.status', { sessionId: body.sessionId, status: 'gone' }, at)
        // The key stated in this session's seed dies with the registration: the epoch
        // walks forward, so a key that leaked out of the context window authorises
        // nothing afterwards, and only a resume from this session's own clone (which
        // states the new key) brings the session back (identity.ts, sessions.ts).
        revokeSessionKey(store, session, at)
        store.mutate(
          'activity.add',
          {
            entry: {
              at,
              text: `${session.humanName}'s session on ${session.machine} ended.`,
              sessionId: session.id,
              severity: 'info',
            },
          },
          at,
        )
        // A SessionEnd with unmerged work no longer waits out REAP_AFTER_MS: the nudge
        // marks this session eligible after a short grace, and everything above — gone,
        // lease kept, task claimed — is untouched. A successor session in the same
        // clone still wins: the reaper's eligibility check skips a clone with a live
        // session, so inheritance proceeds exactly as before (sync/reap.ts).
        deps.nudgeReap?.(session.id, at)
      }
      return {}
    },

    /**
     * `switchboard profile` — the freeform text a context pack is built from. Behind the
     * clone gate (http/server.ts CLONE_GATED), because the pack it produces sets that
     * human's `owns[]`, and `owns[]` is what routing.ts reads to decide where
     * hub_request_help goes. Unauthenticated, an upsert keyed by the body's humanName
     * could redirect a stranger's help requests by overwriting the profile of anyone.
     *
     * What the credential does NOT establish is that the caller IS the named human: any
     * enrolled clone can still write any name. Binding the name to the clone's own
     * sessions was considered and left out — `switchboard profile` is run on a fresh
     * checkout before that checkout has ever started a session, so the hub has no name to
     * compare against at the moment it is used most.
     */
    profile(body: { humanName?: unknown; raw?: unknown }): { ok?: boolean; detail?: string } {
      if (typeof body.humanName !== 'string' || oneLine(body.humanName) === '' || typeof body.raw !== 'string') {
        return { ok: false, detail: 'A profile carries humanName and raw, both strings.' }
      }
      deps.enqueue({
        kind: 'context_pack',
        payload: { humanId: body.humanName.toLowerCase(), name: body.humanName, raw: body.raw },
      })
      return {}
    },

    /** Task creation (spec §25 assumes tasks exist but names no creator; the CLI and
     *  operators use this). Not an agent surface — agents claim, they don't create.
     *  Behind the clone gate (http/server.ts CLONE_GATED): it writes a task and an
     *  activity entry, and an unauthenticated writer to state is the thing
     *  docs/AUTH.md exists to end. */
    taskCreate(body: { title?: unknown; area?: unknown; suggestedPaths?: unknown; dependsOn?: unknown }): {
      ok: boolean
      taskId?: string
      detail?: string
    } {
      const at = now()
      const title = typeof body.title === 'string' ? oneLine(body.title) : ''
      if (title.length < 3 || title.length > 200) {
        return { ok: false, detail: 'A task title is 3-200 characters.' }
      }
      const { suggestedPaths = [], dependsOn = [], area: requestedArea = 'backend' } = body
      if (!isStringList(suggestedPaths)) {
        return { ok: false, detail: 'suggestedPaths is a list of repo-relative path strings.' }
      }
      const tidyPaths: string[] = []
      for (const raw of suggestedPaths) {
        const tidy = path.posix.normalize(raw.trim())
        if (path.posix.isAbsolute(raw.trim())) {
          return { ok: false, detail: `${oneLine(raw)} is absolute; give a repo-relative path.` }
        }
        if (tidy === '.' || tidy === './') {
          return { ok: false, detail: `${oneLine(raw) || 'An empty path'} is the whole repository; name the files.` }
        }
        if (tidy === '..' || tidy.startsWith('../')) {
          return { ok: false, detail: `${oneLine(raw)} leaves the repository; give a repo-relative path.` }
        }
        tidyPaths.push(tidy)
      }
      if (!isStringList(dependsOn)) return { ok: false, detail: 'dependsOn is a list of task id strings.' }
      for (const dependency of dependsOn) {
        if (!store.state.tasks[dependency]) {
          return { ok: false, detail: `No task ${oneLine(dependency) || '(empty)'} is on the board.` }
        }
      }
      const areas = ['frontend', 'backend', 'infra', 'tests'] as const
      const area = areas.find((candidate) => candidate === requestedArea)
      if (!area) return { ok: false, detail: `Valid task areas are ${areas.join(', ')}.` }
      const id = `T-${String(Object.keys(store.state.tasks).length + 1).padStart(2, '0')}`
      const task = createTask(
        store,
        {
          id,
          title,
          area,
          suggestedPaths: [...new Set(tidyPaths)].slice(0, 40),
          dependsOn,
        },
        at,
      )
      return { ok: true, taskId: task.id }
    },
  }
}

/** Seed list caps: the seed is injected into EVERY joining session's context, so it
 *  must stay bounded on a busy board (it grew linearly before). Overflow is stated
 *  factually and points at hub_get_board — the unlimited pull channel (§17 rule 4). */
const SEED_MAX_OPEN_TASKS = 12
const SEED_MAX_IN_PROGRESS = 12
const SEED_MAX_SESSIONS = 10
const SEED_MAX_SETTLED = 15
const SEED_MAX_PROPOSALS = 10

/** Board-state seed for SessionStart stdout (§11, §22): the late-joiner inheritance text.
 *  `sessionId` is the joining session's own id and, when `keyed`, its own key: the hub_*
 *  tools accept the pair as their sessionId/sessionKey arguments, which is the only
 *  identity a connection opened from the committed project-scope .mcp.json has (mcp.ts
 *  identity note). One line, because the seed is charged against every session's context
 *  budget — and one line per SESSION, never per peer: a seed that named another
 *  session's key would hand over that session's whole authority.
 *
 *  `keyed` is the registration's own answer to "did this POST come from this session's
 *  clone" (sessions.ts). False states the id alone: naming a session is not being it,
 *  so a caller that only knows the name learns only the name. */
export function buildSessionSeed(deps: HookDeps, sessionId?: string, keyed = false): string {
  const state = deps.store.state
  const at = deps.now()
  const lines: string[] = ['Board state at session start:']

  const open = Object.values(state.tasks).filter((t) => t.status === 'open')
  const inProgress = Object.values(state.tasks).filter((t) => t.status === 'in_progress')
  if (open.length > 0) {
    const shown = open.slice(0, SEED_MAX_OPEN_TASKS)
    const tail = open.length > shown.length ? ` ${moreOnBoard(open.length - shown.length, 'open task')}` : ''
    lines.push(`Open tasks: ${shown.map((t) => `${t.id} (${t.title})`).join(', ')}.${tail}`)
  }
  for (const t of inProgress.slice(0, SEED_MAX_IN_PROGRESS)) {
    const who = t.claimedBy ? state.sessions[t.claimedBy]?.humanName : null
    lines.push(`${t.id} (${t.title}) is in progress${who ? ` with ${who}'s session` : ''}.`)
  }
  if (inProgress.length > SEED_MAX_IN_PROGRESS) {
    lines.push(moreOnBoard(inProgress.length - SEED_MAX_IN_PROGRESS, 'in-progress task'))
  }

  const sessionLines: string[] = []
  for (const session of Object.values(state.sessions)) {
    if (session.status === 'gone') continue
    const held = activeLeases(state, at).filter((l) => l.sessionId === session.id)
    const paths = held.flatMap((l) => l.paths)
    if (paths.length > 0 || session.lastPrompt) {
      sessionLines.push(
        `${session.humanName}'s session on ${session.machine} is ${session.status}${paths.length ? `, holding ${paths.join(', ')}` : ''}${session.lastPrompt ? `; recorded intent: ${session.lastPrompt.slice(0, 140)}` : ''}.`,
      )
    }
  }
  lines.push(...sessionLines.slice(0, SEED_MAX_SESSIONS))
  if (sessionLines.length > SEED_MAX_SESSIONS) {
    lines.push(moreOnBoard(sessionLines.length - SEED_MAX_SESSIONS, 'session'))
  }

  const contracts = Object.values(state.contracts)
  const settled = contracts.filter((c) => c.lifecycle === 'agreed' || c.lifecycle === 'implemented')
  const openProposals = contracts.filter((c) => c.lifecycle === 'proposed')
  if (settled.length > 0) {
    const tail =
      settled.length > SEED_MAX_SETTLED ? ` ${moreOnBoard(settled.length - SEED_MAX_SETTLED, 'settled contract')}` : ''
    lines.push(
      `Settled contracts: ${settled
        .slice(0, SEED_MAX_SETTLED)
        .map(
          (c) =>
            `${c.name} v${c.version} (${c.lifecycle}${c.proposedShape ? `: ${c.proposedShape.slice(0, 80)}` : ''})`,
        )
        .join('; ')}.${tail}`,
    )
  }
  for (const c of openProposals.slice(0, SEED_MAX_PROPOSALS)) {
    lines.push(
      `Contract ${c.name} v${c.version} is proposed${c.proposedShape ? `: ${c.proposedShape.slice(0, 120)}` : ''}${c.settlesAt ? `; settling window closes at ${new Date(c.settlesAt).toISOString().slice(11, 16)}` : ''}.`,
    )
  }
  if (openProposals.length > SEED_MAX_PROPOSALS) {
    lines.push(moreOnBoard(openProposals.length - SEED_MAX_PROPOSALS, 'proposed contract'))
  }

  lines.push(
    'The switchboard MCP tools (hub_get_board, hub_claim_task, hub_release_scope, hub_send_note, …) are the pull channel; hook notices are the push channel.',
  )
  if (sessionId) {
    const key = keyed ? deps.identity?.keyFor(sessionId) : null
    lines.push(
      key
        ? `This session's id is ${sessionId} and its session key is ${key}. Each hub_* tool takes them as optional sessionId and sessionKey arguments, which identify the caller when a tool reports no bound session. The key belongs to this session alone and appears in no board snapshot.`
        : `This session's id is ${sessionId}. Each hub_* tool takes it as an optional sessionId argument, which identifies the caller when a tool reports no bound session.`,
    )
  }
  // Titles, intents, names, paths and shapes are other people's words: one line each.
  return lines.map(factLine).join('\n')
}
