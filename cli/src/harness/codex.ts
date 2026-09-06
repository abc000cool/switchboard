// The project-scope Codex config `switchboard init --for codex` commits:
// `.codex/config.toml` (MCP) and `.codex/hooks.json` (hooks), both read by
// Codex in trusted repos.
//
// Codex's hooks contract is Claude-compatible — same snake_case stdin fields,
// same hookSpecificOutput responses — so the commands invoke the CANONICAL hook
// modes with `--agent codex` rather than needing a translator dialect. Both
// files are COMMITTABLE: the TOML block carries the MCP url and a commented-out
// env-var NAME, never a token value. Without the token the hub identifies the
// connection by the sessionId/sessionKey arguments every hub_* tool accepts
// (the SessionStart context seeds them), the same degradation path as an
// un-joined clone's `.mcp.json`.

import { existsSync, mkdirSync, readFileSync, rmSync, rmdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { readJsonFile, writeJsonFile } from '../files.ts'
import type { SwitchboardConfig } from '../files.ts'
import { CLONE_TOKEN_ENV, mcpEndpoint } from '../mcpjson.ts'

// TOML has no dependency-free parser in this package, so config.toml is managed
// as a MARKED BLOCK appended at EOF — a table at end-of-file is valid TOML
// placement, and the markers make upsert/strip exact without parsing anything.
export const CODEX_TOML_START = '# switchboard:start'
export const CODEX_TOML_END = '# switchboard:end'

export function codexConfigTomlPath(root: string): string {
  return path.join(root, '.codex', 'config.toml')
}

export function codexHooksJsonPath(root: string): string {
  return path.join(root, '.codex', 'hooks.json')
}

/**
 * The managed TOML block, marker lines included. The bearer_token_env_var line
 * ships COMMENTED OUT on purpose: Codex's behavior when the referenced env var
 * is unset is unconfirmed, and a server entry that breaks Codex startup would
 * cost the tools entirely — the token-less sessionId/sessionKey path already
 * works, so the token header is optional hardening the operator opts into.
 */
export function codexTomlBlock(hubUrl: string): string {
  return [
    `${CODEX_TOML_START} — managed by \`switchboard init\`; edits inside are overwritten`,
    '[mcp_servers.switchboard]',
    `url = "${mcpEndpoint(hubUrl)}"`,
    `# Uncomment after \`export ${CLONE_TOKEN_ENV}=$(cat .switchboard/local.json | ...)\``,
    '# — optional hardening; without it the tools identify via sessionId/sessionKey args.',
    `# bearer_token_env_var = "${CLONE_TOKEN_ENV}"`,
    CODEX_TOML_END,
  ].join('\n')
}

/**
 * Replace an existing marked block, else append one at EOF. Same discipline as
 * claudemd.ts upsertClaudeMdText, with these TOML comment markers instead of
 * the HTML ones: a lone start marker (a human deleted the end marker) is not
 * treated as a block — replacing to end-of-file would eat their config.
 */
export function upsertCodexToml(current: string, hubUrl: string): string {
  const block = codexTomlBlock(hubUrl)
  const start = current.indexOf(CODEX_TOML_START)
  const end = current.indexOf(CODEX_TOML_END)
  if (start >= 0 && end > start) {
    return current.slice(0, start) + block + current.slice(end + CODEX_TOML_END.length)
  }
  if (current.trim().length === 0) return block + '\n'
  const sep = current.endsWith('\n\n') ? '' : current.endsWith('\n') ? '\n' : '\n\n'
  return current + sep + block + '\n'
}

/** Inverse of upsertCodexToml: drops the marked block, leaves everything else. */
export function stripCodexToml(current: string): string {
  const start = current.indexOf(CODEX_TOML_START)
  const end = current.indexOf(CODEX_TOML_END)
  if (start < 0 || end <= start) return current
  const before = current.slice(0, start).replace(/\n+$/, '')
  const after = current.slice(end + CODEX_TOML_END.length).replace(/^\n+/, '')
  if (before.length === 0) return after
  return after.length === 0 ? before + '\n' : `${before}\n\n${after}`
}

/**
 * Matches the tools whose calls the gate and sweep care about — Codex's shell
 * and edit tool names across versions, plus the Claude-compatible names its
 * hook layer also reports.
 */
export const CODEX_HOOK_MATCHER =
  '^(Bash|Shell|shell|local_shell|exec_command|apply_patch|write_file|edit|str_replace_editor|Edit|Write|MultiEdit)'

/**
 * Codex does not guarantee the hook's cwd, so the command resolves the repo
 * root itself. Its stdin does carry cwd and hook.mjs resolveRoot prefers that —
 * this is defense in depth for the spawn path, not the resolution path.
 */
function codexCommand(mode: string): string {
  return `node "$(git rev-parse --show-toplevel 2>/dev/null || pwd)/.switchboard/hook.mjs" ${mode} --agent codex`
}

type CodexHookEntry = { type: 'command'; command: string; timeout: number }
type CodexHookGroup = { matcher?: string; hooks: CodexHookEntry[] }
export type CodexHooksJson = Record<string, unknown> & { hooks?: Record<string, unknown> }

/** Timeouts are SECONDS — Codex documents `timeout = 30`, the same unit as Claude. */
export function switchboardCodexHooks(): Record<string, CodexHookGroup[]> {
  const entry = (mode: string, timeout: number): CodexHookEntry => ({
    type: 'command',
    command: codexCommand(mode),
    timeout,
  })
  return {
    SessionStart: [{ hooks: [entry('session-start', 10)] }],
    PreToolUse: [{ matcher: CODEX_HOOK_MATCHER, hooks: [entry('pre-tool-use', 5)] }],
    PostToolUse: [{ matcher: CODEX_HOOK_MATCHER, hooks: [entry('post-tool-use', 8)] }],
    UserPromptSubmit: [{ hooks: [entry('user-prompt-submit', 5)] }],
    Stop: [{ hooks: [entry('stop', 8)] }],
    SessionEnd: [{ hooks: [entry('session-end', 8)] }],
  }
}

/** Our entries are the ones whose command invokes the hook bundle — the same
 *  ownership test settings.ts uses, so a foreign hook is never ours by accident. */
function ownedBySwitchboard(group: unknown): boolean {
  return JSON.stringify(group).includes('.switchboard/hook.mjs')
}

/**
 * Merge our hook groups into an existing `.codex/hooks.json`: foreign groups
 * and unknown top-level keys survive, and re-running init replaces our entries
 * rather than duplicating them.
 */
export function mergeCodexHooksJson(existing: CodexHooksJson | null): CodexHooksJson {
  const out: CodexHooksJson = { ...(existing ?? {}) }
  const hooks: Record<string, unknown> = { ...(out.hooks ?? {}) }
  for (const [event, groups] of Object.entries(switchboardCodexHooks())) {
    const current = hooks[event]
    const kept = (Array.isArray(current) ? current : []).filter((g) => !ownedBySwitchboard(g))
    hooks[event] = [...kept, ...groups]
  }
  out.hooks = hooks
  return out
}

/**
 * Inverse of mergeCodexHooksJson. Returns null when nothing but the empty
 * `{"hooks":{}}` scaffolding would remain — the caller deletes the file then.
 */
export function stripCodexHooksJson(existing: CodexHooksJson | null): CodexHooksJson | null {
  if (existing === null) return null
  const out: CodexHooksJson = { ...existing }
  const hooks: Record<string, unknown> = {}
  for (const [event, value] of Object.entries(out.hooks ?? {})) {
    if (!Array.isArray(value)) {
      // A foreign shape under an event key is not ours to interpret or drop.
      hooks[event] = value
      continue
    }
    const kept = value.filter((g) => !ownedBySwitchboard(g))
    if (kept.length > 0) hooks[event] = kept
  }
  if (Object.keys(hooks).length > 0) out.hooks = hooks
  else delete out.hooks
  return Object.keys(out).length === 0 ? null : out
}

export function writeCodex(root: string, config: SwitchboardConfig): string[] {
  const tomlFile = codexConfigTomlPath(root)
  mkdirSync(path.dirname(tomlFile), { recursive: true })
  const current = existsSync(tomlFile) ? readFileSync(tomlFile, 'utf8') : ''
  writeFileSync(tomlFile, upsertCodexToml(current, config.hubUrl))

  const hooksFile = codexHooksJsonPath(root)
  writeJsonFile(hooksFile, mergeCodexHooksJson(readJsonFile<CodexHooksJson>(hooksFile)))
  return ['.codex/config.toml', '.codex/hooks.json']
}

export function stripCodex(root: string): string[] {
  const touched: string[] = []

  const tomlFile = codexConfigTomlPath(root)
  if (existsSync(tomlFile)) {
    const current = readFileSync(tomlFile, 'utf8')
    const stripped = stripCodexToml(current)
    if (stripped !== current) {
      // Delete only a file that was ours alone: whitespace-only remainder AND it
      // originally began with our block. A user's config that merely contained
      // our block keeps its file, even one stripped down to blank lines.
      if (stripped.trim().length === 0 && current.trimStart().startsWith(CODEX_TOML_START)) {
        rmSync(tomlFile, { force: true })
      } else {
        writeFileSync(tomlFile, stripped)
      }
      touched.push('.codex/config.toml')
    }
  }

  const hooksFile = codexHooksJsonPath(root)
  const existing = readJsonFile<CodexHooksJson>(hooksFile)
  if (existing !== null) {
    const stripped = stripCodexHooksJson(existing)
    if (stripped === null) {
      rmSync(hooksFile, { force: true })
      touched.push('.codex/hooks.json')
    } else if (JSON.stringify(stripped) !== JSON.stringify(existing)) {
      writeJsonFile(hooksFile, stripped)
      touched.push('.codex/hooks.json')
    }
  }

  // write() created .codex/ when it was absent; an emptied one goes with the
  // files. rmdirSync refuses a non-empty directory, which is exactly the guard.
  try {
    rmdirSync(path.join(root, '.codex'))
  } catch {
    // non-empty or absent — either way it is not ours to remove
  }
  return touched
}

export function codexNotes(_config: SwitchboardConfig): string[] {
  return [
    'Codex reads .codex/config.toml and .codex/hooks.json in trusted repos; the hooks speak the canonical modes with --agent codex.',
    `The MCP entry carries no token: tools identify via sessionId/sessionKey until ${CLONE_TOKEN_ENV} is exported and the bearer_token_env_var line in .codex/config.toml is uncommented (optional hardening).`,
  ]
}
