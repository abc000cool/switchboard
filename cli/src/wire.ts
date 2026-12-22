// Wire types shared with the hub (hub/src/types.ts). Kept in lockstep by hand —
// the CLI package has zero runtime deps and never imports across packages.

export const PROTOCOL_VERSION = 2

export type AgentKind = 'claude-code' | 'codex' | 'cursor' | 'gemini' | 'opencode' | 'aider' | 'watch' | 'other'

export type HookCommon = {
  sessionId: string
  cloneId: string
  machine: string
  at: number
}

/**
 * POST /v1/enroll (docs/AUTH.md "Wire"). The join key is the shared, hub-printed
 * enrolment secret; the clone token that comes back is unique to this checkout
 * and is what every later /v1/hooks/* request presents. 401 means the join key
 * is wrong — the hub records nothing.
 */
export type EnrollBody = {
  joinKey: string
  machine: string
  cloneHint?: string
  /** The clone token this checkout held until now, for the hub to retire. Only ever sent to the hub that issued it. */
  replaces?: string
}

export type EnrollResponse = {
  /** The hub retired the enrolment named by `replaces`. */
  replaced?: boolean
  cloneId?: string
  cloneToken?: string
  ok?: boolean
  error?: string
  detail?: string
}

/**
 * The platform's own PreToolUse / UserPromptSubmit stdin JSON, projected to the
 * fields the hub consumes (hub/src/http/hooks.ts PlatformHookBody). The merged
 * command hook forwards this in place of the native `http` hook's verbatim
 * payload, so the hub's wire dialect is unchanged and strictly less leaves the
 * machine than before (the platform's transcript_path no longer does).
 */
export type PlatformHookBody = {
  session_id?: string
  cwd?: string
  hook_event_name?: string
  tool_name?: string
  tool_input?: Record<string, unknown>
  prompt?: string
}

export type PostToolUseBody = HookCommon & {
  toolName: string
  paths: string[]
  commit?: { sha: string; files: string[]; branch: string }
  renames?: { from: string; to: string }[]
  exitCode?: number
  command?: string
  baseSha?: string
}

export type SessionStartBody = HookCommon & {
  humanName: string
  cwd: string
  workBranch: string
  baseSha: string
  agentKind: AgentKind
  /**
   * Whether this session's harness can render a delivered prompt into the agent
   * (Claude Code's Stop decision:block, Cursor's followup_message, Codex's Stop
   * additionalContext). The hub refuses board steering for sessions without one,
   * with the reason, instead of queueing prompts that could never land.
   */
  promptChannel?: boolean
  /** Registers this clone's MCP identity with the hub (token → clone → session). */
  machineToken?: string
}

export type StopBody = HookCommon & {
  baseSha?: string
  /** CLI-side extension: set on the follow-up Stop POST after a failed auto-pull rebase. */
  pullFailed?: boolean
  /** Set after a safe-point pull succeeded: hub clears the degraded badge, updates lastPullAt. */
  pullOk?: boolean
  /**
   * The platform's `stop_hook_active`, passed through verbatim: true when this
   * stop was already blocked once, in which case the hub delivers a queued
   * operator prompt as context instead of another block (docs/MULTIPLAYER.md §3).
   */
  stopHookActive?: boolean
}

/**
 * One tool use inside a projected turn (hub/src/transcripts.ts sanitizeTurn,
 * hub/board/src/session.ts ToolUse — the field names are theirs).
 *
 * `excerpt` exists only when the repo asked for it with
 * `"transcriptDetail": "verbose"` (docs/MULTIPLAYER.md §2 addendum). In the
 * default `summary` detail the field is simply absent, which is what keeps a
 * summary clone, an old clone and a new hub interoperating.
 */
export type ToolUse = {
  name: string
  target?: string
  /** verbose only: ≤400 chars, elided in the middle, control characters stripped. */
  excerpt?: string
}

/**
 * One projected conversation turn (docs/MULTIPLAYER.md §2). Projection keeps
 * role, capped text, and tool uses as name + target; thinking blocks never
 * leave the machine in either detail level, and tool_result contents leave only
 * as the capped `ToolUse.excerpt` a verbose repo opted into.
 */
export type TranscriptTurn = {
  seq: number
  at: number
  role: 'user' | 'assistant'
  text: string
  tools: ToolUse[]
  truncated?: boolean
}

/**
 * POST /v1/hooks/transcript. Authenticated by the clone's machine token — the
 * same credential SessionStart proves — so a session's transcript can only be
 * written by its own clone.
 */
export type TranscriptBody = {
  sessionId: string
  cloneId: string
  machineToken: string
  turns: TranscriptTurn[]
}

/**
 * POST /v1/hooks/resumer — the resident resumer's registration, its liveness beat
 * and its poll for work, in one request (docs/MULTIPLAYER.md §3). It presents the
 * same credential every other /v1/hooks/* call does: the clone token as
 * `Authorization: Bearer`. No second credential exists for this.
 *
 * `cloneId` rides along for symmetry with the other hook bodies and is a CLAIM:
 * the hub reads the clone identity from the token it authenticated, exactly as it
 * does for a session's registration, and never from this field.
 */
export type ResumerBody = {
  cloneId: string
  machine: string
  at: number
  /** The daemon's own pid on that machine, so the clone's resident process is nameable. */
  pid: number
  /**
   * The checkout this daemon is resident in. `machine` + `pid` name the process;
   * this names the working tree, and the two together are what let the hub tell one
   * clone's resumer from a second checkout holding a copy of the same clone token
   * (docs/MULTIPLAYER.md §7 "One resume per clone"). No new disclosure: SessionStart
   * already sends this clone's `cwd`.
   */
  root: string
  /**
   * False when no `claude` executable resolves on the daemon's PATH: the clone is
   * registered and reachable, and still cannot be woken. The distinction is the
   * whole point of registering — a board that says "resumable" has to mean it.
   */
  claudeAvailable: boolean
  /** The session this clone is resuming right now. Never more than one at a time. */
  busySessionId?: string
  /** How many jobs are waiting behind it, when any are. */
  queued?: number
  /** Outcomes of resume attempts since the previous poll; re-sent until a poll succeeds. */
  results?: ResumeReport[]
}

/**
 * `cancelled` is the §8 outcome: an operator stopped a running resume from the
 * board, the daemon killed its child, and the hub records that as the prompt's
 * resume `state` (hub/src/prompts.ts maps `state: report.outcome`). It is a
 * distinct outcome from `failed` because the run did not fail — it was stopped.
 */
export type ResumeOutcome = 'started' | 'finished' | 'failed' | 'cancelled'

/**
 * What became of one resume. A prompt handed to a resumer and never spoken of
 * again is a prompt that looks pending forever, so every path out of a job —
 * including the three that never spawn anything — reports one of these.
 */
export type ResumeReport = {
  promptIds: string[]
  sessionId: string
  outcome: ResumeOutcome
  /** A factual statement of what happened (cli/src/strings.ts), ≤400 chars. */
  detail?: string
  /** Present on a run that actually spawned and exited. */
  exitCode?: number
  /** The session id the resumed run reported, when the platform forked a new one. */
  resumedSessionId?: string
  at: number
}

/**
 * One unit of work: every prompt pending for one ended session, joined by the hub
 * into the text the resumed run receives. `text` is already the attributed relay
 * ("Operator <name> sent: …") — the CLI passes it to `-p` verbatim and words
 * nothing itself, which is what keeps §16 true of the CLI and §3's attribution
 * true of the delivery.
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
  /** Work for this clone. The daemon runs one at a time and queues the rest. */
  work?: ResumeJob[]
  /** Hub-requested poll cadence in ms; the daemon clamps it to [200, 60000]. */
  pollMs?: number
  /**
   * An operator cancelled a running resume (docs/MULTIPLAYER.md §8). The daemon
   * is already polling, so the cancel rides the poll rather than needing an
   * inbound connection to somebody's laptop. Naming the session this daemon is
   * running kills that child (SIGTERM, then SIGKILL after a grace period) and
   * reports `cancelled` through the ordinary report path; naming anything else
   * is a no-op, because a daemon that is not running that job has nothing to stop.
   */
  cancel?: { sessionId: string }
  /**
   * The process the hub currently regards as this clone's resumer
   * (docs/MULTIPLAYER.md §7, hub-side requirement 6). The hub echoes its own record
   * on every poll; a daemon that reads a record naming a process other than itself
   * knows what its own pidfile cannot — that a second checkout holds the same clone
   * token — and stops rather than competing for the same clone's jobs. Absent from a
   * hub that has not shipped the record, in which case the daemon carries on exactly
   * as before.
   */
  resumer?: { pid: number; machine: string; root?: string }
  error?: string
}

/** `sessionId` is present only where the holder is THIS session: the hub reports a
 *  peer's held path by the holder's human name and never by the peer's session id,
 *  which is half of the token-less MCP identity (hub/src/http/hooks.ts). */
export type LeaseSnapshotEntry = { sessionId?: string; humanName: string; expiresAt: number }
export type LeaseSnapshot = Record<string, LeaseSnapshotEntry>

export type HookResponse = {
  decision?: 'allow' | 'deny'
  reason?: string
  context?: string
  leaseSnapshot?: LeaseSnapshot
  pullAdvised?: boolean
  liveTip?: string
  /** Session-branch tip already landed on live via this session's own squash merge. */
  syncedTip?: string
  /** The hub does not know this session (missed SessionStart); the CLI re-registers. */
  unknownSession?: boolean
  /**
   * docs/AUTH.md "Compatibility": this request presented a legacy machineToken and
   * the hub exchanged it, in place, for a clone token. Stated exactly once, in the
   * SessionStart response; the CLI stores it and presents it from then on
   * (auth.ts). Never present for an already-enrolled clone.
   */
  enrolment?: { cloneId: string; cloneToken: string }
  /**
   * An operator's queued prompt, relayed at the turn boundary: the Stop hook
   * answers with {"decision":"block","reason":<this text>} and the session
   * continues with the operator's words (docs/MULTIPLAYER.md §3).
   */
  stopBlockReason?: string
}
