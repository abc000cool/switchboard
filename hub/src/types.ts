// Switchboard v2 domain model — spec Part VII with the deltas in ARCHITECTURE.md §7.
// Everything the hub knows lives in HubState; every mutation bumps `rev` and lands in the WAL.

import type { SessionKeyBinding } from './identity.ts'

export type LeaseStatus = 'held' | 'released' | 'expired' | 'deferred'

/**
 * Lease enforcement mode (the escalation ladder). 'advisory' allows a cross-clone
 * overlap and adjudicates it, denying only on evidence; 'strict' is the pre-ladder
 * posture that denies every cross-clone overlap while the lease is held. Three
 * controlled trials produced the default: 100% of denied edits merged cleanly under
 * git and a denial cost ~4x in wall-clock and dollars, so pre-emptive denial is the
 * opt-in and evidence-gated denial is the baseline (config.ts).
 */
export type LeaseMode = 'advisory' | 'strict'

/**
 * One session observed editing a path this lease holds, under advisory mode. Recorded
 * on the BLOCKER lease (the holder's), refreshed per edit, and the anchor the
 * adjudicator's verdict lands on: verdict 'incompatible' is what escalates that
 * session's next edit to a deny (fastpath.ts).
 */
export type LeaseOverlap = {
  sessionId: string
  humanId: string
  firstAt: number
  lastAt: number
  editCount: number
  verdict?: AdjudicationVerdict
}

export type DeferredEdit = {
  sessionId: string
  path: string
  toolName: string
  at: number
}

export type ScopeLease = {
  id: string
  sessionId: string
  humanId: string
  taskId: string | null
  paths: string[]
  status: LeaseStatus
  grantedAt: number
  expiresAt: number
  intent: string
  editCount: number
  commitRange?: { from: string; to: string }
  /** Edits queued behind this lease (defer-over-deny); drained into sequencing notices on release. */
  deferredEdits: DeferredEdit[]
  /** Advisory-mode overlappers, one entry per session (LeaseOverlap). Absent on leases
   *  written before the ladder and on leases nothing has overlapped. */
  overlaps?: LeaseOverlap[]
}

export type SessionStatus = 'active' | 'idle' | 'stale' | 'gone'
export type AgentKind = 'claude-code' | 'codex' | 'cursor' | 'gemini' | 'opencode' | 'aider' | 'watch' | 'other'

/** Registration normalizes against this list — an unrecognized wire value renders as
 *  'other' rather than whatever string a client typed (sessions.ts normalizeAgentKind). */
export const AGENT_KINDS: readonly AgentKind[] = [
  'claude-code',
  'codex',
  'cursor',
  'gemini',
  'opencode',
  'aider',
  'watch',
  'other',
]
export type HealthState = 'working' | 'blocked' | 'waiting_sync' | 'erroring' | 'replanning'

export type Session = {
  id: string
  humanId: string
  humanName: string
  machine: string
  /**
   * Which repo clone this session runs in. Set from the ENROLMENT the SessionStart
   * request authenticated with, never from the request body: the body's clone id is a
   * claim, and the fast path hands a lease straight over between sessions that share a
   * clone id (§5 same-working-tree), so a claimed one is a lease-theft primitive.
   */
  cloneId: string
  agentKind: AgentKind
  /**
   * Whether this session has a channel prompts can actually be DELIVERED through —
   * a Stop hook whose response the harness renders into the agent's context.
   * Declared at registration (a capability, not an identity: the adapter knows
   * what its harness can render). Absent on sessions registered before the field
   * existed; readers use hasPromptChannel (sessions.ts), which defaults absence
   * to `agentKind === 'claude-code'` — exactly the set that could receive
   * prompts before this field, so an old WAL replays to the same answers.
   */
  promptChannel?: boolean
  /**
   * What this session's token-less MCP key is derived from (identity.ts): the
   * fingerprint of the CLONE TOKEN its clone authenticated with at registration, plus
   * the registration epoch that revokes the key when the session ends. Absent only for
   * a session registered with no clone identity at all (unit fixtures); such a session
   * has no key. The key itself is never stored, here or anywhere else in HubState.
   */
  keyBinding?: SessionKeyBinding
  /**
   * Which private branches are this session's besides the one it is on, and whose they are
   * (sessions.ts placeBranch). Never on a board snapshot: nothing there reads it.
   */
  branchClaim?: {
    /** Every other `switchboard/*` branch it has worked on. */
    held?: string[]
    /** The clone they belong to now: absent for its own, null once that clone is revoked. */
    owner?: string | null
  }
  status: SessionStatus
  lastSeen: number
  lastPrompt: string
  currentTaskId: string | null
  color: string
  sync: {
    workBranch: string
    /** Tip of switchboard/live this clone last successfully based itself on. */
    baseSha: string
    behindLive: number
    lastPullAt: number
    lastPullOk: boolean
    /** Session-branch tip whose content already landed on live via this session's own
     *  squash merge; rides hook responses so the clone's pull skips already-merged commits. */
    syncedTip?: string
    /** One-shot pull advisory set by hub_resync; consumed by the next hook response. */
    pullRequested?: boolean
  }
  health: {
    state: HealthState
    lastError?: string
  }
}

export type TaskArea = 'frontend' | 'backend' | 'infra' | 'tests'
export type TaskStatus = 'open' | 'in_progress' | 'blocked' | 'done'

export type Task = {
  id: string
  title: string
  area: TaskArea
  suggestedPaths: string[]
  dependsOn: string[]
  status: TaskStatus
  claimedBy: string | null
  /** Stored briefing for dependents; also delivered at claim time (§14). */
  handoffPacket?: string
  /** Set on completion; enables session-level revert (§7). */
  commitRange?: { from: string; to: string }
  summary?: string
  /** Squash commit this task landed as on the live branch (set on green sync); the §7 revert target. */
  liveSha?: string
}

export type ContractKind = 'http_route' | 'type' | 'component_prop' | 'env_var'
export type ContractLifecycle = 'proposed' | 'agreed' | 'implemented' | 'changed'

export type Contract = {
  id: string
  kind: ContractKind
  name: string
  definedIn: string
  consumedBy: string[]
  version: number
  lastChangedBy: string | null
  lifecycle: ContractLifecycle
  proposedShape?: string
  settlesAt?: number
  /** Session ids party to the open negotiation (§10–11). */
  parties: string[]
}

export const NOTICE_KINDS = [
  'overlap_denied',
  'semantic_conflict',
  'contract_proposed',
  'contract_changed',
  'sequencing',
  'sync_event',
  'stale_context',
  'peer_disconnected',
  'peer_reconnected',
  'agent_error',
  'finding',
  'help_wanted',
  'progress',
  'info',
] as const
export type NoticeKind = (typeof NOTICE_KINDS)[number]

export type NoticeSeverity = 'block' | 'warn' | 'info'

export type Notice = {
  id: string
  toSessionId: string | 'dashboard' | 'room'
  kind: NoticeKind
  severity: NoticeSeverity
  /** Factual statement of state — never imperative (§16). Enforced by the tone lint test. */
  message: string
  relatedSessionId?: string
  contractName?: string
  relatedPaths?: string[]
  at: number
  delivered: boolean
  /** Ids of notices collapsed into this one by slow-path compaction. */
  compactedFrom?: string[]
}

export type SyncEvent = {
  id: string
  rev: number
  sessionId: string
  taskId: string
  files: string[]
  contractsTouched: string[]
  /**
   * 'ungated' is not a softer 'green': it records that this hub ran no build and no test
   * command, so nothing verified the tree this event landed. The sync log is the record
   * of what was checked, and a merge nobody checked must not read as one that passed.
   */
  buildResult: 'green' | 'red' | 'timeout' | 'ungated'
  kind: 'merge' | 'revert'
  /** Resulting live-branch commit for this event (green merges and reverts). */
  sha?: string
  /**
   * The session-branch commit a merge squashed onto live. Recorded because it is the only
   * durable answer to "has this exact work already landed": a squash makes the branch an
   * ancestor of nothing, and comparing trees only works while live carries nothing else.
   * Absent on events written before this field existed, and on reverts.
   */
  sourceTip?: string
  at: number
}

export type TeamMemberProfile = {
  humanId: string
  name: string
  role: string
  strengths: string[]
  /** Areas/paths this human owns — powers help routing and adjudication (§26). */
  owns: string[]
  raw: string
}

export type ActivityEntry = {
  at: number
  text: string
  sessionId?: string
  severity: NoticeSeverity
  /**
   * Structured marker for entries whose TEXT downstream consumers would otherwise
   * have to pattern-match (webhook.ts, report.ts). A reap landing is the first: the
   * sentence is quotable inside other activity lines (prompt excerpts, task titles),
   * so a substring match over text is spoofable where a tag is not.
   */
  tag?: 'reap.landed'
}

/**
 * A prompt a human operator typed for one session (docs/MULTIPLAYER.md §3). Queued in
 * HubState so it is WAL-logged and visible in the board panel as pending; delivery is
 * decided hub-side and marked EXACTLY once — at a turn boundary via the Stop hook's
 * `stopBlockReason`, or mid-turn riding a hook response's `context`, always attributed
 * to the operator by name. The text is the operator's words, never the hub's.
 */
export type OperatorPrompt = {
  id: string
  sessionId: string
  at: number
  /** The verified operator name the token resolved to — attribution, not a claim. */
  operator: string
  text: string
  delivered: boolean
  deliveredAt?: number
  /**
   * 'resume' is the other path (docs/MULTIPLAYER.md §7): the prompt was handed to the
   * clone's resident `switchboard serve` daemon, which runs it through
   * `claude --resume`. It is marked delivered AT HAND-OFF, which is what stops the
   * resumed run's own SessionStart from delivering the same words again as context.
   */
  deliveredVia?: 'stop_block' | 'context' | 'resume'
  /**
   * What the daemon reported back about that run. Absent on a prompt delivered via
   * resume means the daemon has not reported yet — or died mid-resume, which the panel
   * states plainly rather than re-offering: nothing hub-side can tell whether the agent
   * already did the work.
   *
   * `cancelling` is the one state the HUB authors rather than the daemon
   * (docs/MULTIPLAYER.md §8): an operator asked for the run to stop, and the request
   * rides that clone's next resumer poll. It leaves that state when the daemon reports
   * `cancelled`, or when prompts.ts's sweep resolves a cancel the clone never collected.
   */
  resume?: {
    state: ResumeState
    detail?: string
    at: number
    /** The operator who asked for the stop (§8), kept across the daemon's own report so
     *  the outcome's activity entry can name who stopped the run. */
    cancelledBy?: string
  }
}

/**
 * LEGACY, and the reason docs/AUTH.md §Compatibility exists: before enrolment, a clone
 * posted a self-generated `machineToken` at SessionStart and the hub kept it VERBATIM —
 * a raw secret in HubState and therefore in every WAL line. Clone tokens replace it and
 * live sha256-hashed in the data dir (clones.ts). Nothing writes this record any more;
 * the legacy exchange retires each surviving one.
 *
 * `machineToken.add` is REPLAY-ONLY (state.ts): it is not a `MutationKind`, so no code
 * path can write a new one, and a pre-auth WAL still replays to the same state.
 */
export type MachineToken = {
  token: string
  cloneId: string
  machine: string
  createdAt: number
}

/**
 * How long a merge conflict keeps its path escalated (the ladder's heat rung). Lives
 * here rather than fastpath.ts so the state mutator can prune by it without importing
 * the fast path — the value is part of the state's meaning, not the decision's.
 */
export const HEAT_TTL_MS = 30 * 60_000

export type AdjudicationVerdict = 'incompatible' | 'co_located'

/**
 * One Tier-1 denial, kept with enough context to judge afterwards whether it was
 * necessary (spec Part VIII open problem 3 — the false-denial rate is the first
 * post-v2 measurement). The slow-path adjudicator's verdict for the same pair is
 * attached when it lands: 'co_located' marks a denial that refused work which
 * would have been safe.
 */
export type DenialRecord = {
  id: string
  at: number
  deniedSessionId: string
  holderSessionId: string
  path: string
  deniedIntent: string
  holderIntent: string
  taskIds: { denied: string | null; holder: string | null }
  adjudicationVerdict?: AdjudicationVerdict
  adjudicatedAt?: number
}

/** Rolling fast-path decision latency in hub-side milliseconds (ARCHITECTURE §2). */
export type FastPathLatency = {
  /** Samples in the rolling window. */
  count: number
  /** Decisions measured since hub start; the window holds only the newest `count`. */
  total: number
  p50: number
  p95: number
  max: number
}

export type HubState = {
  rev: number
  repo: { name: string; remote: string; baseBranch: string; liveBranch: string }
  sessions: Record<string, Session>
  leases: Record<string, ScopeLease>
  tasks: Record<string, Task>
  contracts: Record<string, Contract>
  notices: Notice[]
  syncLog: SyncEvent[]
  profiles: Record<string, TeamMemberProfile>
  activity: ActivityEntry[]
  /** Operator prompt queue, newest last, capped (docs/MULTIPLAYER.md §3). */
  prompts: OperatorPrompt[]
  /**
   * Newest `at` each delivered-first-trimmed log has ever dropped (0 = nothing yet).
   * `notices` and `prompts` trim the oldest DELIVERED entry, never the oldest — so an
   * old undelivered entry can pin log[0] while entries vanish from the middle, and no
   * reading of the surviving log can tell what a count is missing. The watermark is
   * that missing fact: the board's catch-up panel claims complete counts only for
   * windows that start after it (board/src/readouts.ts). The pure rings (activity,
   * denials, syncLog) need no watermark — their log[0] is an exact floor.
   */
  dropped: { notices: number; prompts: number }
  buildStatus: 'unknown' | 'passing' | 'failing'
  hubHealth: { lastAdjudicationMs: number; degradedSessions: string[]; fastPath: FastPathLatency }
  /** Tier-1 denial log, newest last, capped (spec Part VIII open problem 3). */
  denials: DenialRecord[]
  /**
   * Last merge-CONFLICT time per repo-relative path (sync/engine.ts writes it). A
   * conflict is the one hard signal that concurrent edits to a path did not stay
   * divergence-safe, so within HEAT_TTL_MS (fastpath.ts) it escalates an advisory
   * cross-clone overlap on that path to a deny.
   */
  pathHeat: Record<string, number>
  /**
   * The conductor's durable half (conductor.ts). `configured` records that some run of
   * this hub has constructed the conductor, which is what makes `enabled` history
   * rather than a default: first construction seeds {configured: true, enabled: true},
   * and every later boot keeps the replayed value — a pause survives restart. Rides
   * the board snapshot so the chip can render the state.
   */
  conductor: { configured: boolean; enabled: boolean }
  /**
   * Task id → the conductor's standing dispatch (conductor.ts). A record suppresses
   * re-dispatch of its task while the session it went to is still live, and stops
   * suppressing once that session has ended — the task is presumed acted on only
   * while someone who heard about it is around to act. WAL-logged so a hub restart
   * does not re-spam every open task.
   */
  dispatches: Record<string, { sessionId: string; at: number }>
  /**
   * LEGACY, drained by the docs/AUTH.md §Compatibility exchange. See MachineToken.
   *
   * It holds RAW tokens, so it is kept out of everything that leaves the hub: the board
   * snapshot omits it by name (http/board.ts `BoardSnapshot`), `hub_get_board`'s snapshot
   * is an allow-list that never mentions it (index.ts), and /healthz reports counters.
   * Reads are the two legacy paths alone — upgrade.ts's exchange and mcp.ts's `?t=`
   * fallback for a checkout that has not been through it.
   *
   * DROPPABLE — this field, `MachineToken`, both `machineToken.*` mutators, upgrade.ts
   * and mcp.ts's fallback, together — once no hub in service can be started on a WAL
   * written before the auth pass AND no checkout still holds a pre-enrolment
   * `machineToken` in its local.json. In practice that is the release that removes
   * `--no-legacy-upgrade` (config.ts `legacyCloneUpgrade`), because the flag exists only
   * to switch this path off: with the exchange gone there is nothing left to replay into
   * and nothing left to retire. Deleting it earlier would silently change what an old
   * WAL replays to, which is the one thing replay may not do.
   */
  machineTokens: Record<string, MachineToken>
  /** Slow-path result caches (spec §2/§15): key → stringified result. WAL-logged like all state. */
  caches: {
    adjudication: Record<string, string>
    semantic: Record<string, string>
    integration: Record<string, string>
  }
}

/** One WAL line: the mutation kind + payload that, replayed in order, rebuilds HubState. */
export type WalEntry = {
  rev: number
  at: number
  kind: string
  payload: unknown
}

// ---- Hook wire types (hub ⇄ cli) ----

export type HookCommon = {
  sessionId: string
  cloneId: string
  machine: string
  at: number
}

export type PostToolUseBody = HookCommon & {
  toolName: string
  paths: string[]
  /** Micro-commit made for this edit, when the tool changed files. */
  commit?: { sha: string; files: string[]; branch: string }
  /** Renames/deletes detected via git status: old and new paths both count (§5 edge rules). */
  renames?: { from: string; to: string }[]
  /** Bash exit code when toolName is Bash — the §2 integration signal. */
  exitCode?: number
  command?: string
  /** Clone's current live-base sha, for divergence bookkeeping. */
  baseSha?: string
}

export type SessionStartBody = HookCommon & {
  humanName: string
  cwd: string
  workBranch: string
  baseSha: string
  agentKind: AgentKind
  /** See Session.promptChannel. Absent (an older CLI) means claude-code semantics. */
  promptChannel?: boolean
}

export type StopBody = HookCommon & {
  baseSha?: string
  /** Set on the follow-up POST after a safe-point pull failed (rebase aborted). */
  pullFailed?: boolean
  /** Set after a safe-point pull succeeded: clears the degraded badge, updates lastPullAt. */
  pullOk?: boolean
  /**
   * Claude Code's stop_hook_active, relayed by the CLI: true when this stop was
   * already blocked once. A pending operator prompt then rides `context` instead of
   * `stopBlockReason`, so the hub can never walk toward the consecutive-block cap
   * (docs/MULTIPLAYER.md §3).
   */
  stopHookActive?: boolean
}

/** What the hub returns to every hook call; cli/hook.ts translates this to Claude Code stdout JSON. */
export type HookResponse = {
  decision?: 'allow' | 'deny'
  reason?: string
  /** Text to inject into the agent's context, already §17-budgeted. */
  context?: string
  /**
   * L1 lease-snapshot refresh: repo-relative path → {humanName, expiresAt}, plus
   * `sessionId` only where the holder is the session this response is answering.
   * A peer's session id is half of the token-less MCP identity, so peers' held paths
   * are reported by their HUMAN and never by their session id (http/hooks.ts).
   */
  leaseSnapshot?: Record<string, { sessionId?: string; humanName: string; expiresAt: number }>
  /** Set when the clone should fetch+rebase switchboard/live at its next safe point. */
  pullAdvised?: boolean
  liveTip?: string
  /** Session-branch tip that already landed on live via this session's own squash merge —
   *  the safe-point pull resets onto live instead of rebasing already-merged commits. */
  syncedTip?: string
  /** The hub does not know this session (missed SessionStart); the CLI re-registers. */
  unknownSession?: boolean
  /**
   * Only on a SessionStart response that exchanged a legacy machineToken for a clone
   * token (docs/AUTH.md §Compatibility). Stated exactly once — the old value stops
   * being a credential the moment this response is written — so a clone that receives
   * it and fails to store it re-joins with the join key like any other checkout.
   */
  enrolment?: { cloneId: string; cloneToken: string }
  /**
   * Only on Stop responses: a queued operator prompt delivered at this turn boundary.
   * The CLI answers the platform with {"decision":"block","reason":<this>} so the
   * session continues with the operator's words (docs/MULTIPLAYER.md §3). Already
   * attributed by name; never set when the request said stopHookActive.
   */
  stopBlockReason?: string
}

// ---- The resident resumer's wire (docs/MULTIPLAYER.md §7) ----
//
// Mirrors cli/src/wire.ts field for field, by hand: the two packages share no code, and
// the CLI half is the one that has actually run, so it is the authority on these shapes.
// POST /v1/hooks/resumer is registration, liveness and the poll for work in ONE request,
// on the clone token every other /v1/hooks/* call presents.

/** What a daemon reports about a run. `cancelled` is the §8 answer to a cancel it took. */
export type ResumeOutcome = 'started' | 'finished' | 'failed' | 'cancelled'

/**
 * A prompt's resume state as the hub holds it: every outcome a daemon can report, plus
 * the hub-authored `cancelling` that exists between an operator's cancel and the poll
 * that carries it. `cancelling` is never a wire value — no daemon sends it.
 */
export type ResumeState = ResumeOutcome | 'cancelling'

export type ResumerBody = {
  /**
   * A CLAIM, and read by nothing. The hub takes the clone identity from the token the
   * gate authenticated (http/clone-gate.ts, resumers.ts), exactly as a session's
   * registration does: honouring this field would let any enrolled clone collect a
   * peer's queued prompts and run them on its own disk.
   */
  cloneId: string
  machine: string
  at: number
  /** The daemon's own pid, so a clone's resident process is nameable. */
  pid: number
  /** The checkout it runs in: what tells a restarted daemon from a second checkout with a
   *  copy of the same token (resumers.ts). Absent from a CLI older than the field. */
  root?: string
  /** False when no `claude` resolved on the daemon's PATH: registered, and not wakeable. */
  claudeAvailable: boolean
  /** The session this clone is resuming right now; the beat continues throughout. */
  busySessionId?: string
  queued?: number
  /** Outcomes since the previous poll; re-sent until a poll succeeds, never dropped. */
  results?: ResumeReport[]
}

/**
 * What became of one resume. Every path out of a job reports one — including the ones
 * that never spawn anything — because a prompt handed over and never spoken of again is
 * the "pending forever" this feature exists to end.
 */
export type ResumeReport = {
  promptIds: string[]
  sessionId: string
  outcome: ResumeOutcome
  /** A factual statement of what happened (cli/src/strings.ts), ≤400 chars. */
  detail?: string
  exitCode?: number
  /** The id the resumed run reported, when the platform forked a new one. */
  resumedSessionId?: string
  at: number
}

/**
 * One unit of work: every prompt pending for one ended session, joined by the hub into
 * the text the resumed run receives. `text` is already the attributed relay
 * (messages.ts operatorPromptRelay) and the CLI passes it to `-p` verbatim.
 */
export type ResumeJob = {
  promptIds: string[]
  sessionId: string
  text: string
  operator: string
  at: number
}

export type ResumerResponse = {
  ok?: boolean
  /** At most one job per session; the daemon runs one at a time and queues the rest. */
  work?: ResumeJob[]
  /**
   * An operator asked for this clone's running resume to stop (docs/MULTIPLAYER.md §8).
   * The daemon kills the child it started for that session and reports `cancelled`
   * through the ordinary report path. It rides the poll the daemon already makes, so
   * cancelling opens no channel into anyone's laptop.
   *
   * Repeated on every poll while the prompt is `cancelling`: a response the daemon never
   * received would otherwise leave the cancel undeliverable, and a cancel for a session
   * the daemon is no longer running is a no-op on that side.
   */
  cancel?: { sessionId: string }
  /**
   * The daemon the hub regards as this clone's resumer, on every poll. One that reads a
   * process other than itself here is running from a second checkout that holds a copy of
   * the clone's token, and stops (cli/src/serve.ts). Work and cancels go only to this one.
   */
  resumer?: { pid: number; machine: string; root?: string }
  /** Hub-requested poll cadence in ms; the daemon clamps it to [200, 60000]. */
  pollMs?: number
  error?: string
}
