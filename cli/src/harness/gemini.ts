// The project-scope Gemini CLI config `switchboard init --for gemini` commits:
// one file, `.gemini/settings.json`, because Gemini carries MCP servers, hooks
// AND the context-file list in the same settings document.
//
// The file is COMMITTABLE: the Authorization header holds a `${VAR}` TEMPLATE —
// Gemini expands env references settings-wide, headers included — never a token
// value. Unset, it expands empty, the hub reads the bare "Bearer " as no token,
// and identity degrades to the sessionId/sessionKey path. The hook commands use
// `$GEMINI_PROJECT_DIR`, which Gemini's docs guarantee for hook commands, and
// its hook events are their own dialect (BeforeTool/AfterTool/AfterAgent), so
// the commands invoke the CANONICAL modes with `--agent gemini` — the stdin
// fields are Claude-shaped enough for hookmain's normal parsing.

import { rmSync, rmdirSync } from 'node:fs'
import path from 'node:path'

import { readJsonFile, writeJsonFile } from '../files.ts'
import type { SwitchboardConfig } from '../files.ts'
import { CLONE_TOKEN_ENV, MCP_SERVER_NAME, mcpEndpoint } from '../mcpjson.ts'

export type GeminiSettingsJson = Record<string, unknown> & {
  mcpServers?: Record<string, unknown>
  hooks?: Record<string, unknown>
  context?: Record<string, unknown>
}

export function geminiSettingsPath(root: string): string {
  return path.join(root, '.gemini', 'settings.json')
}

/** What `context.fileName` is set to when the user has not set one: AGENTS.md
 *  (ours, shared with every other harness) plus GEMINI.md (Gemini's own default,
 *  restated so adding ours does not silently remove theirs). */
export const GEMINI_DEFAULT_CONTEXT_FILENAMES = ['AGENTS.md', 'GEMINI.md'] as const

/** Timeout is MILLISECONDS in Gemini's mcpServers entry, unlike its Claude cousin. */
export function switchboardGeminiMcpServer(hubUrl: string): {
  httpUrl: string
  headers: Record<string, string>
  timeout: number
} {
  return {
    httpUrl: mcpEndpoint(hubUrl),
    headers: { Authorization: `Bearer \${${CLONE_TOKEN_ENV}}` },
    timeout: 5000,
  }
}

const GEMINI_TOOL_MATCHER = 'write_file|replace|edit|run_shell_command'

function geminiCommand(mode: string): string {
  return `node "$GEMINI_PROJECT_DIR/.switchboard/hook.mjs" ${mode} --agent gemini`
}

type GeminiHookEntry = { name: string; type: 'command'; command: string; timeout: number }
type GeminiHookGroup = { matcher?: string; hooks: GeminiHookEntry[] }

/**
 * The hook wiring in Gemini's dialect. Timeouts are MILLISECONDS here — Gemini
 * differs from both Claude and Codex on the unit. The names are a convenience
 * for a human reading the file; ownership for merge/strip is decided by the
 * command content, not the name prefix.
 */
export function switchboardGeminiHooks(): Record<string, GeminiHookGroup[]> {
  const entry = (name: string, mode: string, timeout: number): GeminiHookEntry => ({
    name,
    type: 'command',
    command: geminiCommand(mode),
    timeout,
  })
  return {
    SessionStart: [{ hooks: [entry('switchboard-session-start', 'session-start', 10000)] }],
    BeforeTool: [{ matcher: GEMINI_TOOL_MATCHER, hooks: [entry('switchboard-gate', 'pre-tool-use', 5000)] }],
    AfterTool: [{ matcher: GEMINI_TOOL_MATCHER, hooks: [entry('switchboard-sweep', 'post-tool-use', 8000)] }],
    AfterAgent: [{ hooks: [entry('switchboard-sync', 'stop', 8000)] }],
    SessionEnd: [{ hooks: [entry('switchboard-end', 'session-end', 8000)] }],
  }
}

/** Ownership by command content — a foreign hook that happens to be named
 *  `switchboard-*` is inconvenient, but one that invokes our bundle is ours. */
function ownedBySwitchboard(group: unknown): boolean {
  return JSON.stringify(group).includes('.switchboard/hook.mjs')
}

/**
 * Merge our MCP server, hooks and context-file entry into an existing
 * `.gemini/settings.json`: every other server, hook group and unrelated key
 * survives, and re-running init replaces our entries rather than duplicating.
 */
export function mergeGeminiSettings(existing: GeminiSettingsJson | null, hubUrl: string): GeminiSettingsJson {
  const out: GeminiSettingsJson = { ...(existing ?? {}) }

  const servers: Record<string, unknown> = { ...(out.mcpServers ?? {}) }
  servers[MCP_SERVER_NAME] = switchboardGeminiMcpServer(hubUrl)
  out.mcpServers = servers

  const hooks: Record<string, unknown> = { ...(out.hooks ?? {}) }
  for (const [event, groups] of Object.entries(switchboardGeminiHooks())) {
    const current = hooks[event]
    const kept = (Array.isArray(current) ? current : []).filter((g) => !ownedBySwitchboard(g))
    hooks[event] = [...kept, ...groups]
  }
  out.hooks = hooks

  // context.fileName is how Gemini learns to read AGENTS.md at all — it defaults
  // to GEMINI.md alone. Absent, the key gets our default pair; a user's own value
  // is widened to include AGENTS.md, never narrowed or reordered beyond that.
  const context: Record<string, unknown> =
    typeof out.context === 'object' && out.context !== null && !Array.isArray(out.context) ? { ...out.context } : {}
  const fileName = context.fileName
  if (fileName === undefined) {
    context.fileName = [...GEMINI_DEFAULT_CONTEXT_FILENAMES]
  } else if (typeof fileName === 'string') {
    context.fileName = fileName === 'AGENTS.md' ? [fileName] : ['AGENTS.md', fileName]
  } else if (Array.isArray(fileName) && !fileName.includes('AGENTS.md')) {
    context.fileName = ['AGENTS.md', ...fileName]
  }
  out.context = context

  return out
}

/**
 * Inverse of mergeGeminiSettings. The context rule is deliberately narrow: the
 * fileName key is removed ONLY when it still equals our exact default — any
 * other value means the user has curated the list since (or had one before),
 * and a list we merely prepended to is theirs now; removing AGENTS.md from it
 * could silently drop context they rely on. Returns null when nothing remains.
 */
export function stripGeminiSettings(existing: GeminiSettingsJson | null): GeminiSettingsJson | null {
  if (existing === null) return null
  const out: GeminiSettingsJson = { ...existing }

  const servers: Record<string, unknown> = { ...(out.mcpServers ?? {}) }
  delete servers[MCP_SERVER_NAME]
  if (Object.keys(servers).length > 0) out.mcpServers = servers
  else delete out.mcpServers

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

  if (typeof out.context === 'object' && out.context !== null && !Array.isArray(out.context)) {
    const context: Record<string, unknown> = { ...out.context }
    if (JSON.stringify(context.fileName) === JSON.stringify(GEMINI_DEFAULT_CONTEXT_FILENAMES)) {
      delete context.fileName
    }
    if (Object.keys(context).length > 0) out.context = context
    else delete out.context
  }

  return Object.keys(out).length === 0 ? null : out
}

export function writeGemini(root: string, config: SwitchboardConfig): string[] {
  const file = geminiSettingsPath(root)
  writeJsonFile(file, mergeGeminiSettings(readJsonFile<GeminiSettingsJson>(file), config.hubUrl))
  return ['.gemini/settings.json']
}

export function stripGemini(root: string): string[] {
  const touched: string[] = []
  const file = geminiSettingsPath(root)
  const existing = readJsonFile<GeminiSettingsJson>(file)
  if (existing !== null) {
    const stripped = stripGeminiSettings(existing)
    if (stripped === null) {
      rmSync(file, { force: true })
      touched.push('.gemini/settings.json')
    } else if (JSON.stringify(stripped) !== JSON.stringify(existing)) {
      writeJsonFile(file, stripped)
      touched.push('.gemini/settings.json')
    }
  }
  // write() created .gemini/ when it was absent; an emptied one goes with the
  // file. rmdirSync refuses a non-empty directory, which is exactly the guard.
  try {
    rmdirSync(path.join(root, '.gemini'))
  } catch {
    // non-empty or absent — either way it is not ours to remove
  }
  return touched
}

export function geminiNotes(_config: SwitchboardConfig): string[] {
  return [
    `.gemini/settings.json carries the MCP server, the hook wiring, and context.fileName (so Gemini reads AGENTS.md) in one file.`,
    `The Authorization header is a Bearer \${${CLONE_TOKEN_ENV}} template Gemini expands settings-wide; unset, it expands empty and the hub falls back to sessionId/sessionKey identity.`,
  ]
}
