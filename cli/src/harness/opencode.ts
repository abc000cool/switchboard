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

import { readJsonFile, readJsonToMerge, writeJsonFile } from '../files.ts'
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
 * The plugin source, written VERBATIM. It carries OpenCode's plugin events to the
 * Switchboard hook surface and translates nothing: tool names and arguments go to
 * `.switchboard/hook.mjs --agent opencode` as OpenCode spells them, and the bundle
 * knows the dialect (tooluse.ts). So a fix to the translation ships with the
 * bundle and this file rarely changes.
 *
 * One file serves both major versions, which load plugins differently:
 *  - 1.x calls `default.server(input)`, or every exported function in releases
 *    before it knew the object form, and takes the hooks it returns
 *    (https://github.com/anomalyco/opencode/blob/v1.18.35/packages/opencode/src/plugin/index.ts)
 *  - 2.x requires a default export with `id` and `setup(ctx)` and refuses anything
 *    else (https://opencode.ai/docs/build/plugins/migrate-v1)
 */
export function opencodePluginSource(): string {
  return `// switchboard:plugin managed by \`switchboard init\`; edits are overwritten.
// Carries OpenCode plugin events to the Switchboard hook surface: node
// .switchboard/hook.mjs <mode>, JSON on stdin, Claude-shaped JSON out. Identity
// rides the clone token that hook.mjs attaches; nothing here is a credential.
import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { dirname, join } from "node:path"

const HOOK_TIMEOUT_MS = 8000

// OpenCode may be started in a subdirectory; the hook bundle is at the repo root.
function findRoot(directory) {
  for (let dir = directory; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".switchboard", "hook.mjs"))) return dir
    if (dirname(dir) === dir) return directory
  }
}

function runHook(root, mode, payload) {
  return new Promise((resolve) => {
    let settled = false
    const done = (v) => { if (!settled) { settled = true; resolve(v) } }
    let child
    try {
      // "node", not process.execPath: OpenCode is a compiled binary, so that is OpenCode itself.
      child = spawn("node", [join(root, ".switchboard", "hook.mjs"), mode, "--agent", "opencode"], {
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
    child.stdin.on("error", () => done(null))
    try { child.stdin.end(JSON.stringify(payload)) } catch { done(null) }
  })
}

// What both versions do. \`addContext\` puts text in the conversation without
// starting a turn; \`startTurn\` sends it as a prompt.
function bridge(directory, { addContext, startTurn }) {
  const root = findRoot(directory)
  const registered = new Map() // session id -> its registration, which parallel tool calls all wait for
  const hook = (mode, sessionID, more) => runHook(root, mode, { session_id: sessionID, cwd: directory, ...more })

  async function passContext(sessionID, res) {
    const text = res && res.hookSpecificOutput && res.hookSpecificOutput.additionalContext
    if (typeof text !== "string" || text.length === 0) return
    try { await addContext(sessionID, text) } catch {}
  }

  function start(sessionID) {
    if (!sessionID) return
    if (!registered.has(sessionID)) {
      registered.set(sessionID, hook("session-start", sessionID).then((res) => passContext(sessionID, res)))
    }
    return registered.get(sessionID)
  }

  return {
    registered,
    start,
    async beforeTool(sessionID, tool, args) {
      await start(sessionID)
      const res = await hook("pre-tool-use", sessionID, { tool_name: tool, tool_input: args })
      await passContext(sessionID, res)
      const hso = res && res.hookSpecificOutput
      if (hso && hso.permissionDecision === "deny") {
        // Throwing is OpenCode's block; the reason reaches the model as the tool error.
        throw new Error(typeof hso.permissionDecisionReason === "string" && hso.permissionDecisionReason.length > 0
          ? hso.permissionDecisionReason
          : "switchboard denied this tool call")
      }
    },
    async afterTool(sessionID, tool, args) {
      await passContext(sessionID, await hook("post-tool-use", sessionID, { tool_name: tool, tool_input: args }))
    },
    async idle(sessionID) {
      if (!sessionID) return
      const res = await hook("stop", sessionID)
      if (res && res.decision === "block" && typeof res.reason === "string" && res.reason.length > 0) {
        // A delivered prompt STARTS a turn. That is delivery, the same contract
        // as Claude's stop decision:block. The hub marks it delivered, so the
        // idle that follows this turn cannot re-deliver the same words.
        try { await startTurn(sessionID, res.reason) } catch {}
      }
    },
    async end(sessionID) {
      if (!sessionID) return
      registered.delete(sessionID)
      await hook("session-end", sessionID)
    },
  }
}

// OpenCode 1.x.
export const SwitchboardPlugin = async ({ client, directory }) => {
  const prompt = (id, body) => client.session.prompt({ path: { id }, body })
  const b = bridge(directory, {
    addContext: (id, text) => prompt(id, { noReply: true, parts: [{ type: "text", text }] }),
    startTurn: (id, text) => prompt(id, { parts: [{ type: "text", text }] }),
  })
  return {
    "tool.execute.before": (input, output) => b.beforeTool(input.sessionID, input.tool, output.args),
    "tool.execute.after": (input) => b.afterTool(input.sessionID, input.tool, input.args),
    event: async ({ event }) => {
      if (!event || typeof event.type !== "string") return
      const props = event.properties || {}
      const id = props.sessionID || props.sessionId || (props.info && props.info.id)
      if (event.type === "session.created") await b.start(id)
      else if (event.type === "session.idle") await b.idle(id)
      else if (event.type === "session.deleted") await b.end(id)
    },
  }
}

// OpenCode 2.x.
async function setup(ctx) {
  const directory = ctx.location.directory
  const b = bridge(directory, {
    addContext: (sessionID, text) => ctx.session.synthetic({ sessionID, text, resume: false }),
    startTurn: (sessionID, text) => ctx.session.prompt({ sessionID, text }),
  })
  await ctx.tool.hook("execute.before", (e) => b.beforeTool(e.sessionID, e.tool, e.input))
  await ctx.tool.hook("execute.after", (e) => b.afterTool(e.sessionID, e.tool, e.input))

  const stop = new AbortController()
  const types = ["session.created", "session.execution.succeeded", "session.deleted"]
  void (async () => {
    // The stream covers every project this server has open, so only our own sessions count.
    for await (const event of ctx.event.subscribe({ types, signal: stop.signal })) {
      const id = event.data && event.data.sessionID
      if (event.type === "session.created") {
        const at = event.data && event.data.location
        if (at && at.directory === directory) await b.start(id)
      } else if (!b.registered.has(id)) continue
      else if (event.type === "session.deleted") await b.end(id)
      else await b.idle(id)
    }
  })().catch(() => {})
  return () => stop.abort()
}

export default { id: "switchboard", server: SwitchboardPlugin, setup }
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
  writeJsonFile(jsonFile, mergeOpencodeJson(readJsonToMerge<OpencodeJson>(jsonFile), config.hubUrl))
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
    '.opencode/plugins/switchboard.js translates OpenCode plugin events onto the hook surface (deny by throw; board prompts delivered as a session prompt). It covers OpenCode 1.x and 2.x, and runs the hooks with the `node` on your PATH.',
  ]
}
