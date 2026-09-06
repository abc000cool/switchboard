// The project-scope OpenCode config `switchboard init --for opencode` commits:
// `opencode.json` at the repo root (MCP) and the `.opencode/plugins/switchboard.js`
// plugin (hooks — OpenCode has no hooks.json; plugins are its extension surface).
//
// opencode.json is COMMITTABLE: the Authorization header holds a `{env:VAR}`
// TEMPLATE (OpenCode's substitution syntax), never a token value. Unset, it
// substitutes an empty string, the hub reads the bare "Bearer " as no token,
// and identity degrades to the sessionId/sessionKey path. The plugin holds no
// credential either — it shells out to `.switchboard/hook.mjs`, which attaches
// the clone token from the gitignored local.json itself.

import { existsSync, mkdirSync, readFileSync, rmSync, rmdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { readJsonFile, writeJsonFile } from '../files.ts'
import type { SwitchboardConfig } from '../files.ts'
import { CLONE_TOKEN_ENV, MCP_SERVER_NAME, mcpEndpoint } from '../mcpjson.ts'

export const OPENCODE_SCHEMA_URL = 'https://opencode.ai/config.json'

/**
 * The plugin's first-line marker. Overwrite and delete both key on it, so a
 * user's own plugin that happens to be named switchboard.js is never clobbered
 * — the same posture as the PRE_COMMIT_MARKER on the L2 git hook (files.ts).
 */
export const OPENCODE_PLUGIN_MARKER = '// switchboard:plugin'

export type OpencodeJson = Record<string, unknown> & { $schema?: unknown; mcp?: Record<string, unknown> }

export function opencodeJsonPath(root: string): string {
  return path.join(root, 'opencode.json')
}

export function opencodePluginPath(root: string): string {
  return path.join(root, '.opencode', 'plugins', 'switchboard.js')
}

/** One entry in OpenCode's `mcp` map — remote server, url, env-template header. */
export function switchboardOpencodeMcpServer(hubUrl: string): {
  type: 'remote'
  url: string
  headers: Record<string, string>
} {
  return {
    type: 'remote',
    url: mcpEndpoint(hubUrl),
    headers: { Authorization: `Bearer {env:${CLONE_TOKEN_ENV}}` },
  }
}

/**
 * Merge our server into an existing `opencode.json` — mcpjson.ts semantics
 * under the `mcp` key: every other server and unrelated key survives, and
 * re-running init replaces ours. The `$schema` key is added only when the file
 * is created fresh: an existing file's schema (or its absence) is the user's.
 */
export function mergeOpencodeJson(existing: OpencodeJson | null, hubUrl: string): OpencodeJson {
  const out: OpencodeJson = existing === null ? { $schema: OPENCODE_SCHEMA_URL } : { ...existing }
  const mcp: Record<string, unknown> = { ...(out.mcp ?? {}) }
  mcp[MCP_SERVER_NAME] = switchboardOpencodeMcpServer(hubUrl)
  out.mcp = mcp
  return out
}

/**
 * Inverse of mergeOpencodeJson. Returns null when nothing but our own
 * scaffolding remains — an empty object, or the exact `$schema` we added on a
 * fresh create. A different $schema value means the file predates us (or the
 * user re-pointed it) and stays.
 */
export function stripOpencodeJson(existing: OpencodeJson | null): OpencodeJson | null {
  if (existing === null) return null
  const out: OpencodeJson = { ...existing }
  const mcp: Record<string, unknown> = { ...(out.mcp ?? {}) }
  delete mcp[MCP_SERVER_NAME]
  if (Object.keys(mcp).length > 0) out.mcp = mcp
  else delete out.mcp
  const keys = Object.keys(out)
  if (keys.length === 0) return null
  if (keys.length === 1 && keys[0] === '$schema' && out.$schema === OPENCODE_SCHEMA_URL) return null
  return out
}

/**
 * The plugin source, written VERBATIM. It translates OpenCode's plugin events
 * onto the Switchboard hook surface: the hub wire is identical to every other
 * harness — node .switchboard/hook.mjs <mode>, canonical JSON on stdin,
 * Claude-shaped JSON out — so hookmain.ts needs no opencode-* dialect.
 */
export function opencodePluginSource(): string {
  return `// switchboard:plugin — managed by \`switchboard init\`; edits are overwritten.
// Translates OpenCode plugin events onto the Switchboard hook surface. The hub
// wire is identical to every other harness: node .switchboard/hook.mjs <mode>,
// canonical JSON on stdin, Claude-shaped JSON out. Identity rides the clone
// token that hook.mjs attaches — nothing here is a credential.
import { spawn } from "node:child_process"

const HOOK_TIMEOUT_MS = 8000

function runHook(root, mode, payload) {
  return new Promise((resolve) => {
    let settled = false
    const done = (v) => { if (!settled) { settled = true; resolve(v) } }
    let child
    try {
      child = spawn(process.execPath, [\`\${root}/.switchboard/hook.mjs\`, mode, "--agent", "opencode"], {
        cwd: root,
        stdio: ["pipe", "pipe", "ignore"],
      })
    } catch {
      return done(null)
    }
    let out = ""
    child.stdout.on("data", (c) => { out += c })
    child.on("error", () => done(null))
    child.on("close", () => {
      try { done(out.trim() ? JSON.parse(out) : null) } catch { done(null) }
    })
    const timer = setTimeout(() => { try { child.kill("SIGKILL") } catch {} done(null) }, HOOK_TIMEOUT_MS)
    if (typeof timer.unref === "function") timer.unref()
    try { child.stdin.end(JSON.stringify(payload)) } catch { done(null) }
  })
}

export const SwitchboardPlugin = async ({ client, directory }) => {
  const root = directory
  const registered = new Set()

  async function ensureSession(sessionID) {
    if (!sessionID || registered.has(sessionID)) return
    registered.add(sessionID)
    const res = await runHook(root, "session-start", { session_id: sessionID, cwd: root })
    const ctx = res && res.hookSpecificOutput && res.hookSpecificOutput.additionalContext
    if (typeof ctx === "string" && ctx.length > 0) {
      // noReply: context lands in the conversation without triggering a turn.
      await client.session.prompt({ path: { id: sessionID }, body: { noReply: true, parts: [{ type: "text", text: ctx }] } }).catch(() => {})
    }
  }

  return {
    "tool.execute.before": async (input, output) => {
      await ensureSession(input.sessionID)
      const res = await runHook(root, "pre-tool-use", {
        session_id: input.sessionID, cwd: root, tool_name: input.tool, tool_input: output.args,
      })
      const hso = res && res.hookSpecificOutput
      if (hso && hso.permissionDecision === "deny") {
        // Throwing is OpenCode's block; the reason reaches the model as the tool error.
        throw new Error(typeof hso.permissionDecisionReason === "string" && hso.permissionDecisionReason.length > 0
          ? hso.permissionDecisionReason
          : "switchboard denied this tool call")
      }
    },
    "tool.execute.after": async (input, _output) => {
      const res = await runHook(root, "post-tool-use", {
        session_id: input.sessionID, cwd: root, tool_name: input.tool, tool_input: input.args,
      })
      const ctx = res && res.hookSpecificOutput && res.hookSpecificOutput.additionalContext
      if (typeof ctx === "string" && ctx.length > 0) {
        await client.session.prompt({ path: { id: input.sessionID }, body: { noReply: true, parts: [{ type: "text", text: ctx }] } }).catch(() => {})
      }
    },
    event: async ({ event }) => {
      if (!event || typeof event.type !== "string") return
      const props = event.properties || {}
      const id = props.sessionID || props.sessionId || (props.info && props.info.id)
      if (event.type === "session.created") { await ensureSession(id); return }
      if (event.type === "session.idle") {
        if (!id) return
        const res = await runHook(root, "stop", { session_id: id, cwd: root })
        if (res && res.decision === "block" && typeof res.reason === "string" && res.reason.length > 0) {
          // A delivered prompt STARTS a turn — that is delivery, the same contract
          // as Claude's stop decision:block. The hub marks it delivered, so the
          // idle that follows this turn cannot re-deliver the same words.
          await client.session.prompt({ path: { id }, body: { parts: [{ type: "text", text: res.reason }] } }).catch(() => {})
        }
        return
      }
      if (event.type === "session.deleted") {
        if (!id) return
        await runHook(root, "session-end", { session_id: id, cwd: root })
        registered.delete(id)
      }
    },
  }
}
`
}

/**
 * Writes both surfaces. The plugin is overwritten only when the existing file
 * carries our marker; a foreign file of the same name is left alone and the
 * refusal is stated in `notes` — silently skipping it would leave the operator
 * believing the hooks are wired when they are not.
 */
export function writeOpencode(root: string, config: SwitchboardConfig): { written: string[]; notes: string[] } {
  const written: string[] = []
  const notes: string[] = []

  const jsonFile = opencodeJsonPath(root)
  writeJsonFile(jsonFile, mergeOpencodeJson(readJsonFile<OpencodeJson>(jsonFile), config.hubUrl))
  written.push('opencode.json')

  const pluginFile = opencodePluginPath(root)
  if (existsSync(pluginFile) && !readFileSync(pluginFile, 'utf8').includes(OPENCODE_PLUGIN_MARKER)) {
    notes.push(
      `.opencode/plugins/switchboard.js already exists without the "${OPENCODE_PLUGIN_MARKER}" marker; it was left untouched and the switchboard plugin (session registration, the gate, the sweep) is NOT installed.`,
    )
  } else {
    mkdirSync(path.dirname(pluginFile), { recursive: true })
    writeFileSync(pluginFile, opencodePluginSource())
    written.push('.opencode/plugins/switchboard.js')
  }

  return { written, notes }
}

export function stripOpencode(root: string): string[] {
  const touched: string[] = []

  const jsonFile = opencodeJsonPath(root)
  const existing = readJsonFile<OpencodeJson>(jsonFile)
  if (existing !== null) {
    const stripped = stripOpencodeJson(existing)
    if (stripped === null) {
      rmSync(jsonFile, { force: true })
      touched.push('opencode.json')
    } else if (JSON.stringify(stripped) !== JSON.stringify(existing)) {
      writeJsonFile(jsonFile, stripped)
      touched.push('opencode.json')
    }
  }

  // The marker decides deletion exactly as it decided overwrite: a foreign
  // switchboard.js survives uninstall untouched.
  const pluginFile = opencodePluginPath(root)
  if (existsSync(pluginFile) && readFileSync(pluginFile, 'utf8').includes(OPENCODE_PLUGIN_MARKER)) {
    rmSync(pluginFile, { force: true })
    touched.push('.opencode/plugins/switchboard.js')
  }
  // write() created these directories when absent; emptied ones go with the
  // plugin. rmdirSync refuses a non-empty directory, which is exactly the guard.
  for (const dir of [path.join(root, '.opencode', 'plugins'), path.join(root, '.opencode')]) {
    try {
      rmdirSync(dir)
    } catch {
      // non-empty or absent — either way it is not ours to remove
    }
  }
  return touched
}

export function opencodeNotes(_config: SwitchboardConfig): string[] {
  return [
    `opencode.json registers the remote MCP server with a Bearer {env:${CLONE_TOKEN_ENV}} template; unset, it substitutes empty and the hub falls back to sessionId/sessionKey identity.`,
    '.opencode/plugins/switchboard.js translates OpenCode plugin events onto the hook surface (deny by throw; board prompts delivered via client.session.prompt).',
  ]
}
