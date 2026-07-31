// Wire types shared with the hub (hub/src/types.ts). Kept in lockstep by hand —
// the CLI package has zero runtime deps and never imports across packages.

export const PROTOCOL_VERSION = 2

export type AgentKind = 'claude-code' | 'codex' | 'other'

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
}

export type EnrollResponse = {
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
 * One projected conversation turn (docs/MULTIPLAYER.md §2). Projection keeps
 * role, capped text, and tool uses as name + target; thinking blocks and
 * tool_result contents never leave the machine.
 */
export type TranscriptTurn = {
  seq: number
  at: number
  role: 'user' | 'assistant'
  text: string
  tools: { name: string; target?: string }[]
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
