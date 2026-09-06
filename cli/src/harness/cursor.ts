// The project-scope Cursor config `switchboard init --for cursor` commits:
// `.cursor/mcp.json` (MCP) and `.cursor/hooks.json` (hooks).
//
// Cursor's hook events are its OWN dialect — beforeShellExecution, afterFileEdit
// and friends, with payload shapes that differ from Claude's — so the commands
// invoke the cursor-* translator modes hookmain.ts already implements, one mode
// per event. Both files are COMMITTABLE: mcp.json carries a `${env:VAR}` header
// TEMPLATE (Cursor's interpolation syntax), never a token value. With the var
// unset it expands to an empty string, the hub reads the bare "Bearer " as no
// token at all, and identity degrades to the sessionId/sessionKey path — the
// same behavior as Claude's committed `.mcp.json`.

import { existsSync, rmSync, rmdirSync } from 'node:fs'
import path from 'node:path'

import { readJsonFile, writeJsonFile } from '../files.ts'
import type { SwitchboardConfig } from '../files.ts'
import { CLONE_TOKEN_ENV, MCP_SERVER_NAME, mcpEndpoint } from '../mcpjson.ts'

export type CursorMcpJson = Record<string, unknown> & { mcpServers?: Record<string, unknown> }
export type CursorHooksJson = Record<string, unknown> & { version?: unknown; hooks?: Record<string, unknown> }

export function cursorMcpJsonPath(root: string): string {
  return path.join(root, '.cursor', 'mcp.json')
}

export function cursorHooksJsonPath(root: string): string {
  return path.join(root, '.cursor', 'hooks.json')
}

/** One entry in Cursor's `mcpServers` map — url plus the env-template header. */
export function switchboardCursorMcpServer(hubUrl: string): { url: string; headers: Record<string, string> } {
  return {
    url: mcpEndpoint(hubUrl),
    headers: { Authorization: `Bearer \${env:${CLONE_TOKEN_ENV}}` },
  }
}

/**
 * Merge our server into an existing `.cursor/mcp.json` — mcpjson.ts semantics:
 * every other server and unrelated key survives, re-running init replaces ours.
 */
export function mergeCursorMcpJson(existing: CursorMcpJson | null, hubUrl: string): CursorMcpJson {
  const out: CursorMcpJson = { ...(existing ?? {}) }
  const servers: Record<string, unknown> = { ...(out.mcpServers ?? {}) }
  servers[MCP_SERVER_NAME] = switchboardCursorMcpServer(hubUrl)
  out.mcpServers = servers
  return out
}

/**
 * Inverse of mergeCursorMcpJson. Returns null when the file existed only for
 * us — the caller deletes it then, rather than leaving `{"mcpServers":{}}`.
 */
export function stripCursorMcpJson(existing: CursorMcpJson | null): CursorMcpJson | null {
  if (existing === null) return null
  const out: CursorMcpJson = { ...existing }
  const servers: Record<string, unknown> = { ...(out.mcpServers ?? {}) }
  delete servers[MCP_SERVER_NAME]
  if (Object.keys(servers).length > 0) out.mcpServers = servers
  else delete out.mcpServers
  return Object.keys(out).length === 0 ? null : out
}

type CursorHookEntry = { command: string; timeout: number }

/**
 * The hook wiring, one cursor-* translator mode per Cursor event. The commands
 * use RELATIVE paths on purpose: Cursor documents that project hook scripts run
 * from the PROJECT ROOT, so `.switchboard/hook.mjs` resolves without shelling
 * out to git the way the Codex commands must. Timeouts are SECONDS.
 */
export function switchboardCursorHooks(): Record<string, CursorHookEntry[]> {
  const entry = (mode: string, timeout: number): CursorHookEntry => ({
    command: `node .switchboard/hook.mjs ${mode}`,
    timeout,
  })
  return {
    sessionStart: [entry('cursor-session-start', 10)],
    beforeShellExecution: [entry('cursor-shell', 5)],
    afterFileEdit: [entry('cursor-edit', 8)],
    postToolUse: [entry('cursor-post', 8)],
    beforeSubmitPrompt: [entry('cursor-prompt', 5)],
    stop: [entry('cursor-stop', 8)],
    sessionEnd: [entry('cursor-session-end', 8)],
  }
}

/** Ownership by command content, same test as settings.ts: a foreign hook is never ours. */
function ownedBySwitchboard(entry: unknown): boolean {
  return JSON.stringify(entry).includes('.switchboard/hook.mjs')
}

/**
 * Merge our entries into an existing `.cursor/hooks.json`: the `"version"` key
 * and foreign entries survive, re-running init replaces ours in place.
 */
export function mergeCursorHooksJson(existing: CursorHooksJson | null): CursorHooksJson {
  const out: CursorHooksJson = { ...(existing ?? {}) }
  // Cursor's schema requires the version key; a file that already declares one
  // keeps it — the value is Cursor's contract with itself, not ours.
  if (typeof out.version !== 'number') out.version = 1
  const hooks: Record<string, unknown> = { ...(out.hooks ?? {}) }
  for (const [event, entries] of Object.entries(switchboardCursorHooks())) {
    const current = hooks[event]
    const kept = (Array.isArray(current) ? current : []).filter((e) => !ownedBySwitchboard(e))
    hooks[event] = [...kept, ...entries]
  }
  out.hooks = hooks
  return out
}

/**
 * Inverse of mergeCursorHooksJson. Returns null when nothing but scaffolding —
 * the `version` key over an empty hooks map — would remain; the caller deletes
 * the file then, because a version number alone configures nothing.
 */
export function stripCursorHooksJson(existing: CursorHooksJson | null): CursorHooksJson | null {
  if (existing === null) return null
  const out: CursorHooksJson = { ...existing }
  const hooks: Record<string, unknown> = {}
  for (const [event, value] of Object.entries(out.hooks ?? {})) {
    if (!Array.isArray(value)) {
      // A foreign shape under an event key is not ours to interpret or drop.
      hooks[event] = value
      continue
    }
    const kept = value.filter((e) => !ownedBySwitchboard(e))
    if (kept.length > 0) hooks[event] = kept
  }
  if (Object.keys(hooks).length > 0) out.hooks = hooks
  else delete out.hooks
  return Object.keys(out).every((k) => k === 'version') ? null : out
}

export function writeCursor(root: string, config: SwitchboardConfig): string[] {
  const mcpFile = cursorMcpJsonPath(root)
  writeJsonFile(mcpFile, mergeCursorMcpJson(readJsonFile<CursorMcpJson>(mcpFile), config.hubUrl))

  const hooksFile = cursorHooksJsonPath(root)
  writeJsonFile(hooksFile, mergeCursorHooksJson(readJsonFile<CursorHooksJson>(hooksFile)))
  return ['.cursor/mcp.json', '.cursor/hooks.json']
}

export function stripCursor(root: string): string[] {
  const touched: string[] = []

  const mcpFile = cursorMcpJsonPath(root)
  const mcpExisting = readJsonFile<CursorMcpJson>(mcpFile)
  if (mcpExisting !== null) {
    const stripped = stripCursorMcpJson(mcpExisting)
    if (stripped === null) {
      rmSync(mcpFile, { force: true })
      touched.push('.cursor/mcp.json')
    } else if (JSON.stringify(stripped) !== JSON.stringify(mcpExisting)) {
      writeJsonFile(mcpFile, stripped)
      touched.push('.cursor/mcp.json')
    }
  }

  const hooksFile = cursorHooksJsonPath(root)
  const hooksExisting = readJsonFile<CursorHooksJson>(hooksFile)
  if (hooksExisting !== null) {
    const stripped = stripCursorHooksJson(hooksExisting)
    if (stripped === null) {
      rmSync(hooksFile, { force: true })
      touched.push('.cursor/hooks.json')
    } else if (JSON.stringify(stripped) !== JSON.stringify(hooksExisting)) {
      writeJsonFile(hooksFile, stripped)
      touched.push('.cursor/hooks.json')
    }
  }

  // write() created .cursor/ when it was absent; an emptied one goes with the
  // files. rmdirSync refuses a non-empty directory, which is exactly the guard.
  try {
    rmdirSync(path.join(root, '.cursor'))
  } catch {
    // non-empty or absent — either way it is not ours to remove
  }
  return touched
}

export function cursorNotes(_config: SwitchboardConfig): string[] {
  return [
    `.cursor/mcp.json authenticates with a Bearer \${env:${CLONE_TOKEN_ENV}} template; unset, it expands empty and the hub falls back to sessionId/sessionKey identity.`,
    '.cursor/hooks.json commands run from the project root and use the cursor-* translator modes (Cursor speaks its own hook dialect, not Claude\'s).',
  ]
}
