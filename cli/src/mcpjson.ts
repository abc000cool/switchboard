// The project-scope `.mcp.json` that `switchboard init` COMMITS into the repo.
//
// Why this file exists at all: Claude Code reads its MCP server list before any
// hook runs, so the `claude mcp add --scope local` the SessionStart hook used to
// perform could never reach the session that performed it. The very first session
// in a fresh clone — the one that has to claim a task and release scope for the
// work to ever sync — had no hub_* tools. A committed project-scope file is read
// at startup, so the tools are there from session one, and the workspace-trust
// dialog that already gates project hooks covers project MCP too (ARCHITECTURE
// §3b): no extra step for teammates.
//
// It holds NO secret, which is exactly why it can be committed: the per-clone
// clone token lives in the gitignored .switchboard/local.json, and this file
// carries only a `${SWITCHBOARD_CLONE_TOKEN:-}` header TEMPLATE. Claude Code
// expands it per machine from the env var `switchboard join` writes into the
// gitignored .claude/settings.local.json, so an enrolled clone's connection
// presents its own token as an Authorization bearer — the strong identity path
// (hub/src/mcp.ts) — from the very first session.
//
// The `:-` default is load-bearing (verified against a live session, 2026-08-11):
// `${VAR}` with the var unset makes Claude Code SKIP the server with a warning —
// a teammate who pulled this file but has not joined yet would lose the hub_*
// tools entirely. `${VAR:-}` expands to an empty value instead; the hub reads
// "Bearer " with nothing after it as no token at all (http/clone-gate.ts
// bearerFrom) and the connection degrades to the token-less path, where identity
// comes from the `sessionId` + `sessionKey` arguments every hub_* tool accepts
// (hub/src/mcp.ts identity note) — exactly the pre-header behavior.

import { spawnSync } from 'node:child_process'
import path from 'node:path'

import { readJsonFile } from './files.ts'

export const MCP_SERVER_NAME = 'switchboard'

/** The env var the committed header template references; `switchboard join` writes
 *  it into .claude/settings.local.json (settings.ts mergeLocalSettings). */
export const CLONE_TOKEN_ENV = 'SWITCHBOARD_CLONE_TOKEN'

/** One entry in the `mcpServers` map, in Claude Code's project-config shape. */
export type McpServerEntry = { type: 'http'; url: string; headers: Record<string, string> }
export type McpJson = Record<string, unknown> & { mcpServers?: Record<string, unknown> }

export function mcpJsonPath(root: string): string {
  return path.join(root, '.mcp.json')
}

export function mcpEndpoint(hubUrl: string): string {
  return `${hubUrl.replace(/\/$/, '')}/v1/mcp`
}

export function switchboardMcpServer(hubUrl: string): McpServerEntry {
  return {
    type: 'http',
    url: mcpEndpoint(hubUrl),
    headers: { Authorization: `Bearer \${${CLONE_TOKEN_ENV}:-}` },
  }
}

/**
 * Merge our server into an existing `.mcp.json`: every other server and every
 * unrelated key survives, and re-running init replaces our entry rather than
 * duplicating it. A repo may already have its own MCP servers committed here.
 */
export function mergeMcpJson(existing: McpJson | null, hubUrl: string): McpJson {
  const out: McpJson = { ...(existing ?? {}) }
  const servers: Record<string, unknown> = { ...(out.mcpServers ?? {}) }
  servers[MCP_SERVER_NAME] = switchboardMcpServer(hubUrl)
  out.mcpServers = servers
  return out
}

/**
 * Inverse of mergeMcpJson. Returns null when the file existed only for us — the
 * caller deletes it then, rather than leaving `{"mcpServers":{}}` behind.
 */
export function stripMcpJson(existing: McpJson | null): McpJson | null {
  if (existing === null) return null
  const out: McpJson = { ...existing }
  const servers: Record<string, unknown> = { ...(out.mcpServers ?? {}) }
  delete servers[MCP_SERVER_NAME]
  if (Object.keys(servers).length > 0) out.mcpServers = servers
  else delete out.mcpServers
  return Object.keys(out).length === 0 ? null : out
}

/** The URL the committed `.mcp.json` declares for our server, or null if it declares none. */
export function projectMcpUrl(root: string): string | null {
  const parsed = readJsonFile<McpJson>(mcpJsonPath(root))
  const entry = parsed?.mcpServers?.[MCP_SERVER_NAME]
  if (typeof entry !== 'object' || entry === null) return null
  const url = (entry as { url?: unknown }).url
  return typeof url === 'string' && url.length > 0 ? url : null
}

/** True when the committed file already points this clone at THIS hub's MCP endpoint. */
export function projectMcpDeclaresHub(root: string, hubUrl: string): boolean {
  return projectMcpUrl(root) === mcpEndpoint(hubUrl)
}

/**
 * Drop the local-scope registration a session start may have added (hookmain.ts
 * ensureMcpRegistered). It shadows the committed .mcp.json, so it has to go when it
 * no longer names the right hub. False when there was none, or no `claude` to ask.
 */
export function removeLocalMcpRegistration(root: string): boolean {
  const r = spawnSync('claude', ['mcp', 'remove', '--scope', 'local', MCP_SERVER_NAME], {
    cwd: root,
    timeout: 8000,
    stdio: 'ignore',
  })
  return !r.error && r.status === 0
}
