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
}

export type LeaseSnapshotEntry = { sessionId: string; humanName: string; expiresAt: number }
export type LeaseSnapshot = Record<string, LeaseSnapshotEntry>

export type HookResponse = {
  decision?: 'allow' | 'deny'
  reason?: string
  context?: string
  leaseSnapshot?: LeaseSnapshot
  pullAdvised?: boolean
  liveTip?: string
}
