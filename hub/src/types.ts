// Switchboard v2 domain model — spec Part VII with the deltas in ARCHITECTURE.md §7.
// Everything the hub knows lives in HubState; every mutation bumps `rev` and lands in the WAL.

import type { SessionKeyBinding } from './identity.ts'

export type LeaseStatus = 'held' | 'released' | 'expired' | 'deferred'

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
}

export type SessionStatus = 'active' | 'idle' | 'stale' | 'gone'
export type AgentKind = 'claude-code' | 'codex' | 'other'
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
   * What this session's token-less MCP key is derived from (identity.ts): the
   * fingerprint of the CLONE TOKEN its clone authenticated with at registration, plus
   * the registration epoch that revokes the key when the session ends. Absent only for
   * a session registered with no clone identity at all (unit fixtures); such a session
   * has no key. The key itself is never stored, here or anywhere else in HubState.
   */
  keyBinding?: SessionKeyBinding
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
  buildResult: 'green' | 'red' | 'timeout'
  kind: 'merge' | 'revert'
  /** Resulting live-branch commit for this event (green merges and reverts). */
  sha?: string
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
  deliveredVia?: 'stop_block' | 'context'
}

/**
 * LEGACY, and the reason docs/AUTH.md §Compatibility exists: before enrolment, a clone
 * posted a self-generated `machineToken` at SessionStart and the hub kept it VERBATIM —
 * a raw secret in HubState and therefore in every WAL line. Clone tokens replace it and
 * live sha256-hashed in the data dir (clones.ts). Nothing writes this record any more;
 * the legacy exchange retires each surviving one.
 */
export type MachineToken = {
  token: string
  cloneId: string
  machine: string
  createdAt: number
}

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
  repoContext: string
  activity: ActivityEntry[]
  /** Operator prompt queue, newest last, capped (docs/MULTIPLAYER.md §3). */
  prompts: OperatorPrompt[]
  buildStatus: 'unknown' | 'passing' | 'failing'
  hubHealth: { lastAdjudicationMs: number; degradedSessions: string[]; fastPath: FastPathLatency }
  /** Tier-1 denial log, newest last, capped (spec Part VIII open problem 3). */
  denials: DenialRecord[]
  /** LEGACY, drained by the docs/AUTH.md §Compatibility exchange. See MachineToken. */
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

// ---- Fast path (§2, §3) ----

export type FastPathRequest = {
  sessionId: string
  toolName: string
  /** Repo-relative paths the tool call would modify; empty for non-edit tools. */
  paths: string[]
}

export type FastPathDecision = {
  decision: 'allow' | 'deny' | 'defer'
  /** Factual §16 reason; present iff decision is deny or defer. */
  reason?: string
  /** Notices drained for this session, already budget-trimmed (§17). */
  attachContext: string[]
}

// ---- Hook wire types (hub ⇄ cli) ----

export type HookEventName =
  | 'PreToolUse'
  | 'PostToolUse'
  | 'UserPromptSubmit'
  | 'SessionStart'
  | 'Stop'

export type HookCommon = {
  sessionId: string
  cloneId: string
  machine: string
  at: number
}

export type PreToolUseBody = HookCommon & {
  toolName: string
  paths: string[]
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
}

export type UserPromptSubmitBody = HookCommon & {
  prompt: string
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

export const PROTOCOL_VERSION = 2
