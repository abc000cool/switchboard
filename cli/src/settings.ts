// Generation and merging of the .claude/settings.json hook configuration.
// Pure functions — the snapshot test in test/cli.test.ts asserts the exact shapes.

export const HOOK_MATCHER = 'Edit|Write|MultiEdit|NotebookEdit|Bash'

type HookEntry = { type: 'http'; url: string; timeout: number } | { type: 'command'; command: string; timeout: number }
type HookGroup = { matcher?: string; hooks: HookEntry[] }
export type HooksConfig = Record<string, HookGroup[]>
export type SettingsJson = Record<string, unknown> & { hooks?: HooksConfig }

const HOOK_CMD_PREFIX = 'node "$CLAUDE_PROJECT_DIR"/.switchboard/hook.mjs'

function command(mode: string, timeout: number): HookEntry {
  return { type: 'command', command: `${HOOK_CMD_PREFIX} ${mode}`, timeout }
}

function http(hubUrl: string, endpoint: string, timeout: number): HookEntry {
  return { type: 'http', url: `${hubUrl.replace(/\/$/, '')}${endpoint}`, timeout }
}

/** The exact hook config `switchboard init` installs (ARCHITECTURE §5, spec §§21–22). */
export function switchboardHookConfig(hubUrl: string): HooksConfig {
  return {
    PreToolUse: [
      {
        matcher: HOOK_MATCHER,
        hooks: [http(hubUrl, '/v1/hooks/pre-tool-use', 3), command('pre-l1', 3)],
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
        hooks: [http(hubUrl, '/v1/hooks/user-prompt-submit', 3)],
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

function isSwitchboardGroup(group: HookGroup): boolean {
  const text = JSON.stringify(group)
  return text.includes('.switchboard/hook.mjs') || text.includes('/v1/hooks/')
}

/**
 * Merge the Switchboard hooks into an existing settings.json object: every
 * unrelated key and every non-Switchboard hook group survives; re-running init
 * replaces prior Switchboard groups instead of duplicating them.
 */
export function mergeSettings(existing: SettingsJson | null, hubUrl: string): SettingsJson {
  const out: SettingsJson = { ...(existing ?? {}) }
  const hooks: HooksConfig = { ...(out.hooks ?? {}) }
  const ours = switchboardHookConfig(hubUrl)
  for (const [event, groups] of Object.entries(ours)) {
    const kept = (hooks[event] ?? []).filter((g) => !isSwitchboardGroup(g))
    hooks[event] = [...kept, ...groups]
  }
  out.hooks = hooks
  return out
}

/** Remove every Switchboard hook group; empty events and an empty hooks key are dropped. */
export function stripSwitchboardHooks(existing: SettingsJson | null): SettingsJson {
  const out: SettingsJson = { ...(existing ?? {}) }
  const hooks: HooksConfig = {}
  for (const [event, groups] of Object.entries(out.hooks ?? {})) {
    const kept = groups.filter((g) => !isSwitchboardGroup(g))
    if (kept.length > 0) hooks[event] = kept
  }
  if (Object.keys(hooks).length > 0) out.hooks = hooks
  else delete out.hooks
  return out
}
