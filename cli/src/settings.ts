// Generation and merging of the .claude/settings.json hook configuration.
// Pure functions — the snapshot test in test/cli.test.ts asserts the exact shapes.

import { CLONE_TOKEN_ENV, MCP_SERVER_NAME } from './mcpjson.ts'

export const HOOK_MATCHER = 'Edit|Write|MultiEdit|NotebookEdit|Bash'

/**
 * Pre-approval for the committed project-scope `.mcp.json` (mcpjson.ts): the
 * server is enabled without the "new MCP server found" prompt, and its tools are
 * allowed without a per-tool prompt. Both keys live in the same committed project
 * settings as the hooks and are gated by the same one-time workspace-trust dialog
 * (ARCHITECTURE §3b) — an untrusted workspace ignores them, and Claude Code says
 * so on stderr. The grant covers exactly the team's own hub and nothing else.
 */
const MCP_PERMISSION_RULE = `mcp__${MCP_SERVER_NAME}`

type HookEntry = { type: 'command'; command: string; timeout: number }
type HookGroup = { matcher?: string; hooks: HookEntry[] }
export type HooksConfig = Record<string, HookGroup[]>
export type SettingsJson = Record<string, unknown> & {
  hooks?: HooksConfig
  enabledMcpjsonServers?: string[]
  permissions?: Record<string, unknown> & { allow?: string[] }
  env?: Record<string, unknown>
}

/** Append `value` to a string list without duplicating it or reordering what is there. */
function withEntry(current: unknown, value: string): string[] {
  const list = Array.isArray(current) ? current.filter((v): v is string => typeof v === 'string') : []
  return list.includes(value) ? list : [...list, value]
}

/** Inverse of withEntry; returns null when nothing of the caller's is left. */
function withoutEntry(current: unknown, value: string): string[] | null {
  const list = Array.isArray(current) ? current.filter((v): v is string => typeof v === 'string') : []
  const kept = list.filter((v) => v !== value)
  return kept.length > 0 ? kept : null
}

const HOOK_CMD_PREFIX = 'node "$CLAUDE_PROJECT_DIR"/.switchboard/hook.mjs'

function command(mode: string, timeout: number): HookEntry {
  return { type: 'command', command: `${HOOK_CMD_PREFIX} ${mode}`, timeout }
}

/**
 * The exact hook config `switchboard init` installs (ARCHITECTURE §5, spec §§21–22).
 *
 * Every entry is a `command` hook, and that is the whole point (docs/AUTH.md
 * "The PreToolUse hook has to change shape"). A native `http` hook cannot carry
 * the clone token — this file is committed — so the L0 hub call and the L1 cache
 * guard merged into one process that does both in precedence order. There is no
 * hub URL in here any more either: it lives only in .switchboard/config.json, so
 * re-pointing a team at another hub no longer edits committed Claude Code config.
 *
 * PreToolUse gets 5s rather than the old 3s so the process always survives long
 * enough to run its fallback: the hub call inside it caps at 2s (hookmain.ts),
 * and a hook killed mid-fallback would drop a cache deny it had already decided.
 */
export function switchboardHookConfig(): HooksConfig {
  return {
    PreToolUse: [
      {
        matcher: HOOK_MATCHER,
        hooks: [command('pre-tool-use', 5)],
      },
    ],
    PostToolUse: [
      {
        matcher: HOOK_MATCHER,
        hooks: [command('post-tool-use', 8)],
      },
    ],
    UserPromptSubmit: [
      {
        hooks: [command('user-prompt-submit', 5)],
      },
    ],
    SessionStart: [
      {
        hooks: [command('session-start', 10)],
      },
    ],
    Stop: [
      {
        hooks: [command('stop', 8)],
      },
    ],
    SessionEnd: [
      {
        hooks: [command('session-end', 5)],
      },
    ],
  }
}

/**
 * `/v1/hooks/` still matches here on purpose: it is how a settings.json written
 * before the merge — a native http PreToolUse hook and a separate `pre-l1`
 * command hook — is recognised, so re-running init MIGRATES it (the old groups
 * are replaced, not appended to) and uninstall removes it.
 */
function isSwitchboardGroup(group: HookGroup): boolean {
  const text = JSON.stringify(group)
  return text.includes('.switchboard/hook.mjs') || text.includes('/v1/hooks/')
}

/** True when mergeSettings would replace something of the user's: one of our events holds a value that is not a list. */
export function replacesHookEvent(existing: SettingsJson | null): boolean {
  const hooks: Record<string, unknown> = existing?.hooks ?? {}
  return Object.keys(switchboardHookConfig()).some((event) => !Array.isArray(hooks[event] ?? []))
}

/**
 * Merge the Switchboard hooks into an existing settings.json object: every
 * unrelated key and every non-Switchboard hook group survives; re-running init
 * replaces prior Switchboard groups instead of duplicating them.
 */
export function mergeSettings(existing: SettingsJson | null): SettingsJson {
  const out: SettingsJson = { ...(existing ?? {}) }
  const hooks: HooksConfig = { ...(out.hooks ?? {}) }
  const ours = switchboardHookConfig()
  for (const [event, groups] of Object.entries(ours)) {
    // Hand-edited JSON: the type says a list, the file may not.
    const current: unknown = hooks[event]
    const kept = (Array.isArray(current) ? current : []).filter((g) => !isSwitchboardGroup(g))
    hooks[event] = [...kept, ...groups]
  }
  out.hooks = hooks
  out.enabledMcpjsonServers = withEntry(out.enabledMcpjsonServers, MCP_SERVER_NAME)
  out.permissions = { ...(out.permissions ?? {}), allow: withEntry(out.permissions?.allow, MCP_PERMISSION_RULE) }
  return out
}

/**
 * .claude/settings.local.json — the machine-local, gitignored sibling of the
 * committed settings.json. The join step records the clone token here as an env
 * var: a session applies this file's `env` map to its environment, and the
 * committed .mcp.json's Authorization header template (mcpjson.ts CLONE_TOKEN_ENV)
 * expands against exactly that env at connection time — verified against a live
 * session, 2026-08-11. Everything else in the file is the teammate's own and
 * survives untouched; re-joining overwrites just the one var.
 */
export function mergeLocalSettings(existing: SettingsJson | null, cloneToken: string): SettingsJson {
  const out: SettingsJson = { ...(existing ?? {}) }
  out.env = { ...(out.env ?? {}), [CLONE_TOKEN_ENV]: cloneToken }
  return out
}

/** Inverse of mergeLocalSettings; returns null when nothing of anyone's is left. */
export function stripLocalSettings(existing: SettingsJson | null): SettingsJson | null {
  if (existing === null) return null
  const out: SettingsJson = { ...existing }
  const env = { ...(out.env ?? {}) }
  delete env[CLONE_TOKEN_ENV]
  if (Object.keys(env).length > 0) out.env = env
  else delete out.env
  return Object.keys(out).length === 0 ? null : out
}

/** Remove every Switchboard hook group and MCP pre-approval; anything emptied is dropped. */
export function stripSwitchboardHooks(existing: SettingsJson | null): SettingsJson {
  const out: SettingsJson = { ...(existing ?? {}) }
  const hooks: HooksConfig = {}
  for (const [event, groups] of Object.entries(out.hooks ?? {})) {
    if (!Array.isArray(groups)) {
      // A foreign shape under an event key is not ours to interpret or drop.
      hooks[event] = groups
      continue
    }
    const kept = groups.filter((g) => !isSwitchboardGroup(g))
    if (kept.length > 0) hooks[event] = kept
  }
  if (Object.keys(hooks).length > 0) out.hooks = hooks
  else delete out.hooks

  const enabled = withoutEntry(out.enabledMcpjsonServers, MCP_SERVER_NAME)
  if (enabled) out.enabledMcpjsonServers = enabled
  else delete out.enabledMcpjsonServers

  if (out.permissions) {
    const permissions: Record<string, unknown> = { ...out.permissions }
    const allow = withoutEntry(out.permissions.allow, MCP_PERMISSION_RULE)
    if (allow) permissions.allow = allow
    else delete permissions.allow
    if (Object.keys(permissions).length > 0) out.permissions = permissions
    else delete out.permissions
  }
  return out
}
