// Hook entry — bundled to dist/hook.mjs, installed as .switchboard/hook.mjs and
// invoked as `node .switchboard/hook.mjs <mode>` by Claude Code hooks, git's
// pre-commit, and its own detached spawns (heartbeat, bg-sync, transcript-pump).
//
// Contract with the platform (spec §21): this process NEVER throws and NEVER
// blocks the agent on a dead hub — every hub call is a 2.5s fail-open fetch,
// and the top-level catch exits 0 silently.
//
// Every hub call carries this clone's token as `Authorization: Bearer`
// (docs/AUTH.md). A 401 — an unenrolled or revoked clone — is handled exactly
// like an unreachable hub: fail open, never block an edit. The condition is
// stated once, at session start, so it is diagnosable rather than silent.

import { spawn, spawnSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { applyCloneUpgrade, bearerToken } from './auth.ts'
import {
  bgSyncPidPath,
  heartbeatPidPath,
  PRE_COMMIT_MARKER,
  readCache,
  readConfig,
  readConfigState,
  readLocal,
  servePidPath,
  transcriptLockPath,
  writeCache,
  writeLocal,
} from './files.ts'
import type { LocalState, SwitchboardConfig } from './files.ts'
import {
  currentBranch,
  git,
  gitTimed,
  gitUserName,
  headContainedIn,
  headSha,
  headShaAndBranch,
  mergeBaseWithLive,
  pushSessionBranch,
  stagedChanges,
  stagedFiles,
} from './git.ts'
import { translateEdit } from './harness/tooluse.ts'
import type { CanonicalEdit } from './harness/tooluse.ts'
import { abortOwnRebase, ownRebase } from './heldindex.ts'
import { HUB_TIMEOUT_MS, hubPostRaw } from './hub.ts'
import type { HubHttpReply } from './hub.ts'
import { decidePreL1, stagedLeaseViolations } from './l1.ts'
import { commitIndex, recordUntracked, setNote, stageEdit, stageSweep, startPull, takeNotice } from './leftout.ts'
import { withMicroCommitLock } from './microcommit-lock.ts'
import { mcpEndpoint, MCP_SERVER_NAME, projectMcpDeclaresHub } from './mcpjson.ts'
import { pidAlive, readPid } from './pid.ts'
import { runServe } from './serve.ts'
import { findInstallRoot, realTarget, targetsOf } from './targets.ts'
import type { Target } from './targets.ts'
import {
  cloneNotEnrolled,
  commitBlockedByLeases,
  configNotValidJson,
  editNotChecked,
  mcpRegistrationIncomplete,
  mcpToolsFromNextSession,
  pullSkipped,
} from './strings.ts'
import {
  readTranscriptDetail,
  tailTranscriptFile,
  TRANSCRIPT_BATCH_MAX,
  TRANSCRIPT_PENDING_MAX,
  transcriptsEnabled,
} from './transcript.ts'
import type { TailState } from './transcript.ts'
import type {
  HookResponse,
  PlatformHookBody,
  PostToolUseBody,
  SessionStartBody,
  StopBody,
  TranscriptBody,
} from './wire.ts'

/**
 * The Stop hook runs inside an 8s platform window (settings.ts); the fetch is
 * its one network git op, so it gets a budget that leaves room for the two hub
 * POSTs and the local rebase/reset. An overrun skips this pull — the hub's
 * advisory fires again at the next safe point.
 */
const STOP_FETCH_TIMEOUT_MS = 3_000

/**
 * The merged PreToolUse hook's own budget for the hub, well inside the 5s the
 * platform allows the hook (settings.ts). It is deliberately tighter than the
 * 3s the native http hook used to get: a hub that accepts the connection and
 * then hangs is the one case where merging could cost latency, and this caps
 * that at 2s before the local snapshot answers instead. Connection-refused and
 * DNS failures return in single-digit milliseconds and never reach it.
 */
const PRE_TOOL_HUB_TIMEOUT_MS = 2_000

/**
 * The same budget for a whole multi-file patch, which costs one hub call per
 * file. It leaves the rest of the 5s window for starting node and printing; the
 * files still unasked when it runs out get the local snapshot's answer.
 */
const PRE_TOOL_PATCH_BUDGET_MS = 3_500

/** Heartbeat cadence; SWITCHBOARD_HEARTBEAT_MS overrides it for tests. */
const HEARTBEAT_INTERVAL_MS = (() => {
  const n = Number(process.env.SWITCHBOARD_HEARTBEAT_MS ?? '')
  return Number.isFinite(n) && n > 0 ? n : 20_000
})()

/** A transcript lock older than this belongs to a crashed or wedged pump and is broken. */
const TRANSCRIPT_LOCK_STALE_MS = 30_000

type HookStdin = {
  session_id?: string
  cwd?: string
  hook_event_name?: string
  tool_name?: string
  tool_input?: Record<string, unknown>
  tool_response?: unknown
  /** SessionStart only: `startup`, `resume`, `clear` or `compact`, from the harnesses that say. */
  source?: string
  /** UserPromptSubmit only: the human's prompt text, forwarded for intent capture. */
  prompt?: string
  /** The session's own JSONL — present on every hook event; persisted at session start. */
  transcript_path?: string
  /** Stop only: true when this stop was already blocked once by a Stop hook. */
  stop_hook_active?: boolean
  /** PostToolUseFailure only: error message (first line `Exit code N` for failed Bash commands). */
  error?: string
  /** PostToolUseFailure only: true when the tool call was interrupted by the user. */
  is_interrupt?: boolean
}

/** Modes fed JSON on stdin by the harness; the others must not wait on stdin. */
const STDIN_MODES = new Set([
  'pre-tool-use',
  'pre-l1',
  'user-prompt-submit',
  'session-start',
  'post-tool-use',
  'post-tool-use-failure',
  'stop',
  'session-end',
  'cursor-session-start',
  'cursor-shell',
  'cursor-edit',
  'cursor-post',
  'cursor-prompt',
  'cursor-stop',
  'cursor-session-end',
])

/**
 * Which harness invoked this hook — `--agent <kind>` in the hooks config the
 * harness writer laid down (harness/*.ts). It changes three things and only
 * three: the agentKind the registration states, whether the registration
 * declares a prompt channel, and the SHAPE of what this process prints
 * (each harness parses its own hook-response dialect). The wire to the hub is
 * identical for every kind — adapters translate at the edges, never grow a
 * second surface.
 */
type CliAgent = 'claude-code' | 'codex' | 'cursor' | 'gemini' | 'opencode'

const CLI_AGENTS = new Set<CliAgent>(['claude-code', 'codex', 'cursor', 'gemini', 'opencode'])

export function agentFromArgv(argv: string[]): CliAgent {
  const v = flag(argv, 'agent')
  return CLI_AGENTS.has(v as CliAgent) ? (v as CliAgent) : 'claude-code'
}

/**
 * Can this harness render a Stop-delivered prompt into its agent?
 * claude-code: Stop `decision: block`. codex: Stop `additionalContext`
 * (its hooks parse the same contract). cursor: `followup_message`, and it
 * accepts Claude's block shape verbatim. opencode: the plugin injects via
 * `client.session.prompt`, which starts a real turn. gemini: its AfterAgent
 * hook has no injection channel — prompts would sit queued until a HUMAN
 * started the next turn, so the registration says so and the hub refuses
 * steering with the reason instead of queueing silently.
 */
const PROMPT_CHANNEL: Record<CliAgent, boolean> = {
  'claude-code': true,
  codex: true,
  cursor: true,
  gemini: false,
  opencode: true,
}

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    const timer = setTimeout(() => resolve(Buffer.concat(chunks).toString('utf8')), 2000)
    process.stdin.on('data', (c: Buffer) => chunks.push(c))
    process.stdin.on('end', () => {
      clearTimeout(timer)
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    process.stdin.on('error', () => {
      clearTimeout(timer)
      resolve('')
    })
  })
}

function parseStdin(raw: string): HookStdin {
  try {
    return JSON.parse(raw) as HookStdin
  } catch {
    return {}
  }
}

function resolveRoot(input: HookStdin): string {
  return process.env.CLAUDE_PROJECT_DIR ?? input.cwd ?? process.cwd()
}

/** stdout JSON then exit; the callback guarantees the pipe is flushed first. */
function emitAndExit(payload: unknown, code = 0): void {
  process.stdout.write(JSON.stringify(payload), () => process.exit(code))
}

function flag(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(`--${name}`)
  if (i < 0) return undefined
  return argv[i + 1]
}

function toolFilePath(input: HookStdin): string | null {
  const ti = input.tool_input ?? {}
  // Claude Code's spelling and Cursor's variants of it; the other harnesses are
  // translated by name (harness/tooluse.ts). First present wins; a command-shaped
  // input (a shell tool) has none of these and correctly yields null.
  const p = ti.file_path ?? ti.filePath ?? ti.notebook_path ?? ti.path ?? ti.absolute_path
  return typeof p === 'string' && p.length > 0 ? p : null
}

/** Shell-tool names across harnesses; the sweep and the hub's retro-grant key on 'Bash'. */
const SHELL_TOOL_NAMES = new Set([
  'Bash',
  'bash',
  'Shell',
  'shell',
  'local_shell',
  'run_shell_command', // gemini
  'run_terminal_cmd', // cursor's internal spelling
])

/**
 * The clone a foreign harness is working in: the one around `cwd`, or failing that the
 * one around the first file the call writes. Unlike Claude Code, which names its
 * project root in CLAUDE_PROJECT_DIR, these harnesses report where they happen to be:
 * a subdirectory when started in one, and in Codex's case the directory a single patch
 * was applied from, which can be outside the repo or in another one inside it.
 */
function foreignRoot(cwd: string, edit: CanonicalEdit | null): string | null {
  const around = findInstallRoot(cwd) ?? findInstallRoot(realTarget(path.resolve(cwd)))
  if (around !== null) return around
  for (const file of edit?.paths ?? []) {
    const root = findInstallRoot(path.dirname(realTarget(file)))
    if (root !== null) return root
  }
  return null
}

/**
 * One normalization pass at entry for a foreign harness's stdin: shell-tool
 * names become 'Bash' (the spelling the sweep and the hub's retro-grant path key
 * on), and an edit tool becomes its canonical name plus the files it writes
 * (harness/tooluse.ts). Paths are resolved before `cwd` is replaced by the repo
 * root, which is what the hub and git measure every path from.
 *
 * `edit` is null for a foreign call that edits nothing, and undefined for Claude
 * Code, whose stdin is already the canonical form and is passed on untouched.
 */
function normalizeHookStdin(
  agent: CliAgent,
  input: HookStdin,
): { input: HookStdin; edit: CanonicalEdit | null | undefined } {
  if (agent === 'claude-code') return { input, edit: undefined }
  const cwd = input.cwd ?? process.cwd()
  const edit = translateEdit({ agent, toolName: input.tool_name, toolInput: input.tool_input, cwd })
  const root = foreignRoot(cwd, edit)
  // Through the environment, so resolveRoot and every detached child agree on it.
  if (root !== null) process.env.CLAUDE_PROJECT_DIR = root
  const name = input.tool_name
  const isShell = typeof name === 'string' && SHELL_TOOL_NAMES.has(name)
  return {
    input: {
      ...input,
      ...(root !== null ? { cwd: root } : {}),
      ...(isShell ? { tool_name: 'Bash' } : edit !== null ? { tool_name: edit.toolName } : {}),
    },
    edit,
  }
}

/**
 * Every file a call writes, in whichever checkout it is (targets.ts). A file that is in
 * none is nobody's to lease and drops out here.
 */
function editTargets(
  root: string,
  input: HookStdin,
  edit: CanonicalEdit | null | undefined,
  leased?: (root: string) => string[],
): Target[] {
  const file = edit === undefined ? toolFilePath(input) : null
  const files = file === null ? (edit?.paths ?? []) : [path.resolve(input.cwd ?? root, file)]
  const targets = files.flatMap((f) => targetsOf(root, f, leased))
  return targets.filter((t, i) => targets.findIndex((u) => u.root === t.root && u.relPath === t.relPath) === i)
}

/** The names the last snapshot has as held: how a file this clone does not have yet is spelled. */
const leasedIn = (root: string): string[] => Object.keys(readCache(root)?.leases ?? {})

/** The wire's own edit tools (hub/src/http/hooks.ts EDIT_TOOLS). */
const WIRE_EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])

/**
 * Claude Code's payload is passed on as it is whenever the hub would read the right file
 * from it. The hub measures `file_path` from `cwd`, by text alone, and that is wrong once
 * Claude has changed directory, or when the path goes through a link or uses another
 * case. Such a call is asked about by the file's real name instead; null for the rest.
 */
function respelled(root: string, input: HookStdin, targets: Target[]): CanonicalEdit | null {
  const file = input.tool_input?.file_path ?? input.tool_input?.notebook_path
  if (!WIRE_EDIT_TOOLS.has(input.tool_name ?? '') || typeof file !== 'string' || file === '') return null
  const read = path
    .relative(input.cwd ?? '', file)
    .split(path.sep)
    .join('/')
  const only = targets.length === 1 ? targets[0] : undefined
  if (only !== undefined && only.root === root && only.relPath === read) return null
  if (targets.length === 0 && (read.startsWith('..') || path.isAbsolute(read))) return null
  return { toolName: input.tool_name as CanonicalEdit['toolName'], paths: [] }
}

function ownSessionIds(stdinSessionId: string | undefined, local: LocalState | null): string[] {
  const ids: string[] = []
  if (stdinSessionId) ids.push(stdinSessionId)
  if (local?.lastSessionId) ids.push(local.lastSessionId)
  return ids
}

/**
 * Every hub call the bundle makes goes through here: it attaches this clone's
 * bearer token and persists an upgrade the hub hands back (a legacy machineToken
 * traded for a clone token, docs/AUTH.md "Compatibility"). `local` is passed in
 * only where the caller already read it; otherwise it is read fresh, because the
 * token may have been written by another process since this one started.
 *
 * The raw reply is returned so callers can tell a 401 (unenrolled clone) from an
 * unreachable hub. Neither ever blocks anything — the difference is only what
 * the session is told.
 */
export async function hubCallRaw<T>(args: {
  root: string
  hubUrl: string
  endpoint: string
  body: unknown
  timeoutMs?: number
  local?: LocalState | null
}): Promise<HubHttpReply<T> | null> {
  const local = args.local !== undefined ? args.local : readLocal(args.root)
  const reply = await hubPostRaw<T>(
    args.hubUrl,
    args.endpoint,
    args.body,
    args.timeoutMs ?? HUB_TIMEOUT_MS,
    bearerToken(local),
  )
  applyCloneUpgrade(args.root, reply)
  return reply
}

/** hubCallRaw collapsed to the old hubPost contract: null for any non-2xx or failure. */
export async function hubCall<T>(args: {
  root: string
  hubUrl: string
  endpoint: string
  body: unknown
  timeoutMs?: number
  local?: LocalState | null
}): Promise<T | null> {
  const reply = await hubCallRaw<T>(args)
  if (reply === null || reply.status < 200 || reply.status >= 300) return null
  return reply.body
}

export function hookCommon(sessionId: string, local: LocalState | null, now: number) {
  return {
    sessionId,
    cloneId: local?.cloneId ?? 'unknown',
    machine: os.hostname(),
    at: now,
  }
}

export function spawnDetachedHook(root: string, args: string[]): number | null {
  const hookPath = path.join(root, '.switchboard', 'hook.mjs')
  if (!existsSync(hookPath)) return null
  try {
    const child = spawn(process.execPath, [hookPath, ...args], {
      cwd: root,
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, CLAUDE_PROJECT_DIR: root },
    })
    child.unref()
    return child.pid ?? null
  } catch {
    return null
  }
}

/* --------------------- pre-tool-use (the merged gate) --------------------- */

/**
 * The platform's stdin JSON, projected to what the hub consumes. The native
 * `http` hook used to POST the whole payload; this sends less — the session's
 * transcript path, for one, stays on the machine.
 */
function platformBody(input: HookStdin, event: string): PlatformHookBody {
  return {
    ...(input.session_id !== undefined ? { session_id: input.session_id } : {}),
    ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
    hook_event_name: input.hook_event_name ?? event,
    ...(input.tool_name !== undefined ? { tool_name: input.tool_name } : {}),
    ...(input.tool_input !== undefined ? { tool_input: input.tool_input } : {}),
    ...(typeof input.prompt === 'string' ? { prompt: input.prompt } : {}),
  }
}

/** A hub answer is usable only when it is a 2xx carrying a JSON object. */
function platformAnswer(reply: HubHttpReply<Record<string, unknown>> | null): Record<string, unknown> | null {
  if (reply === null || reply.status < 200 || reply.status >= 300) return null
  const body = reply.body
  return typeof body === 'object' && body !== null && !Array.isArray(body) ? body : null
}

/* ----------------- response dialects (one per harness) -------------------- */
//
// The hub always answers in Claude Code's hook-response shape — that is the
// wire dialect, unchanged. What each harness's hook runner can PARSE differs,
// so the translation lives here, at the last moment before stdout, and
// nowhere else. A shape a harness cannot parse is dropped rather than guessed:
// hooks fail open, and an unparseable print is worse than silence.

/** Harnesses whose tool hooks parse Claude Code's response shape, context included. */
const PARSES_CLAUDE_SHAPE = new Set<CliAgent>(['claude-code', 'codex', 'opencode'])

/** The deny a Claude-shaped hub answer carries, if any. */
function denyReasonFrom(answer: Record<string, unknown>): string | null {
  const hso = answer.hookSpecificOutput
  if (typeof hso !== 'object' || hso === null) return null
  const h = hso as Record<string, unknown>
  if (h.permissionDecision !== 'deny') return null
  return typeof h.permissionDecisionReason === 'string' ? h.permissionDecisionReason : ''
}

/** A pre-tool denial in the dialect the invoking harness parses. */
function renderPreToolDeny(agent: CliAgent, reason: string): unknown {
  switch (agent) {
    case 'gemini':
      // Gemini's BeforeTool contract: top-level decision/reason (its docs also
      // accept 'block' as an alias). Its BeforeTool has no context channel.
      return { decision: 'deny', reason }
    case 'cursor':
      // cursor-shell (beforeShellExecution): agent_message reaches the model,
      // user_message the human. Both get the same evidence-stating sentence.
      return { permission: 'deny', agent_message: reason, user_message: reason }
    default:
      // claude-code, codex and the opencode plugin all parse Claude's shape.
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: reason,
        },
      }
  }
}

/** Context injection at session start, per dialect (null = no channel: stay silent). */
function renderSessionStartContext(agent: CliAgent, context: string): unknown {
  if (agent === 'cursor') return { additional_context: context }
  return { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: context } }
}

/** Context injection after a tool, per dialect (null = no channel: stay silent). */
function renderPostToolContext(
  agent: CliAgent,
  context: string,
  hookEventName: 'PostToolUse' | 'PostToolUseFailure' = 'PostToolUse',
): unknown | null {
  if (agent === 'cursor') {
    // Only the postToolUse event can carry context back into a Cursor agent;
    // afterFileEdit has no output channel, and cursor-edit passes emit=false.
    return { additional_context: context }
  }
  // Claude Code, Codex (same contract) and Gemini (AfterTool) all inject this shape.
  return { hookSpecificOutput: { hookEventName, additionalContext: context } }
}

/** A delivered prompt at the turn boundary, per dialect (null = undeliverable). */
function renderStopDelivery(agent: CliAgent, reason: string): unknown | null {
  switch (agent) {
    case 'codex':
      // Codex's Stop hook parses additionalContext, not decision:block.
      return { hookSpecificOutput: { hookEventName: 'Stop', additionalContext: reason } }
    case 'gemini':
      // AfterAgent has no injection channel; registration declared no prompt
      // channel, so the hub never queues for us — this is defence in depth.
      return null
    default:
      // claude-code natively; cursor parses this exact shape as followup_message;
      // the opencode plugin reads it off our stdout and injects via its client.
      return { decision: 'block', reason }
  }
}

/** Passive context at the turn boundary, per dialect (null = no channel). */
function renderStopContext(agent: CliAgent, context: string): unknown | null {
  switch (agent) {
    case 'cursor':
      // Cursor's stop output is followup_message alone, and a followup SUBMITS
      // as the next user message — far too strong a channel for passive facts.
      return null
    case 'gemini':
      return null
    default:
      return { hookSpecificOutput: { hookEventName: 'Stop', additionalContext: context } }
  }
}

/**
 * L0 and L1 in one process (docs/AUTH.md). The hub tier and the cache tier used
 * to be two hooks running in parallel — a native `http` hook that could carry no
 * secret, and a command hook reading the local snapshot. They are merged here
 * because the hub call now needs the clone token, and .claude/settings.json is
 * committed.
 *
 * Precedence, unchanged from when it lived across two processes: the hub's
 * answer decides if there is one (its deny wins, and its context rides along);
 * only when the hub does not answer at all — unreachable, timed out, 401, or a
 * body that is not JSON — does the ≤90s local snapshot get to deny. Neither tier
 * can grant: a silent hub plus a silent cache is a silent allow, and this
 * process exits 0 in every one of those cases (spec §21).
 */
async function modePreToolUse(
  input: HookStdin,
  agent: CliAgent = 'claude-code',
  edit?: CanonicalEdit | null,
): Promise<void> {
  const root = resolveRoot(input)
  const config = readConfig(root)
  const local = readLocal(root)
  // Undoing it later would take the changes of this tool call with it.
  abortOwnRebase(root)
  const targets = editTargets(root, input, edit, leasedIn)
  const asked = edit ?? respelled(root, input, targets)
  if (asked) return gateTargets({ root, input, agent, edit: asked, targets })

  const hubAnswer =
    config === null
      ? null
      : platformAnswer(
          await hubCallRaw<Record<string, unknown>>({
            root,
            hubUrl: config.hubUrl,
            endpoint: '/v1/hooks/pre-tool-use',
            body: platformBody(input, 'PreToolUse'),
            timeoutMs: PRE_TOOL_HUB_TIMEOUT_MS,
            local,
          }),
        )
  if (hubAnswer !== null) {
    // The hub spoke, in Claude's shape. claude-code, codex and the opencode
    // plugin parse that verbatim; the other dialects get the DENIAL translated
    // and anything else dropped (their pre-tool hooks have no context channel).
    if (PARSES_CLAUDE_SHAPE.has(agent)) {
      if (Object.keys(hubAnswer).length > 0) emitAndExit(hubAnswer)
      process.exit(0)
    }
    const denyReason = denyReasonFrom(hubAnswer)
    if (denyReason !== null) emitAndExit(renderPreToolDeny(agent, denyReason))
    process.exit(0)
  }

  const reason = decidePreL1({
    relPath: targets[0]?.relPath ?? null,
    cache: readCache(root),
    now: Date.now(),
    ownSessionIds: ownSessionIds(input.session_id, local),
  })
  if (reason === null) process.exit(0)
  emitAndExit(renderPreToolDeny(agent, reason))
}

/** What one checkout brings to a decision, and whether its hub is still answering. */
type Checkout = {
  config: SwitchboardConfig | null
  local: LocalState | null
  cache: ReturnType<typeof readCache>
  answers: boolean
}

/**
 * The same two tiers for a translated edit, which may write several files (one
 * apply_patch). The wire takes one path per request, so each file is asked about
 * in turn, and one denial denies the whole edit with that file's reason: a patch
 * applies as a unit, so there is no allowing half of it.
 *
 * Files the snapshot already shows as someone else's go first, and the first
 * denial ends the asking, because every "allow" on the way is a lease taken. The
 * ones taken before a denial are kept: the agent was about to edit those files and
 * usually retries without the refused one, and an unused lease lapses on its own.
 *
 * Once the hub fails to answer it is not asked again; the snapshot answers for the
 * rest, exactly as it does for a single file.
 */
async function gateTargets(args: {
  root: string
  input: HookStdin
  agent: CliAgent
  edit: CanonicalEdit
  targets: Target[]
}): Promise<void> {
  const { root, input, agent, edit, targets } = args
  // Almost always one checkout. A patch that reaches into another is asked about there too.
  const checkouts = new Map<string, Checkout>()
  const checkout = (at: string): Checkout => {
    const known = checkouts.get(at)
    if (known !== undefined) return known
    const opened = { config: readConfig(at), local: readLocal(at), cache: readCache(at), answers: true }
    checkouts.set(at, opened)
    return opened
  }
  const snapshotReason = (t: Target) => {
    const { cache, local } = checkout(t.root)
    const ids = ownSessionIds(input.session_id, local)
    return decidePreL1({ relPath: t.relPath, cache, now: Date.now(), ownSessionIds: ids })
  }
  const deadline = Date.now() + PRE_TOOL_PATCH_BUDGET_MS
  const ask = async (at: string, relPath: string | null) => {
    const { config, local } = checkout(at)
    const timeoutMs = Math.min(PRE_TOOL_HUB_TIMEOUT_MS, deadline - Date.now())
    if (config === null || timeoutMs <= 0) return null
    // The path and nothing else: the hub reads no more of an edit than that, so
    // the patch text and the file contents stay on the machine.
    const tool_input = relPath === null ? {} : { file_path: path.join(at, relPath) }
    return platformAnswer(
      await hubCallRaw<Record<string, unknown>>({
        root: at,
        hubUrl: config.hubUrl,
        endpoint: '/v1/hooks/pre-tool-use',
        body: { ...platformBody({ ...input, cwd: at }, 'PreToolUse'), tool_name: edit.toolName, tool_input },
        timeoutMs,
        local,
      }),
    )
  }

  const held = targets.filter((t) => snapshotReason(t) !== null)
  const ordered: (Target | null)[] = [...held, ...targets.filter((t) => !held.includes(t))]
  // An edit entirely outside the repo still tells the hub the session is alive.
  if (ordered.length === 0) ordered.push(null)

  const context: string[] = []
  let denied: string | null = null
  for (const target of ordered) {
    const at = target?.root ?? root
    const answer = checkout(at).answers ? await ask(at, target?.relPath ?? null) : null
    if (answer === null) {
      checkout(at).answers = false
      denied = target === null ? null : snapshotReason(target)
    } else {
      const text = (answer.hookSpecificOutput as Record<string, unknown> | undefined)?.additionalContext
      if (typeof text === 'string' && text.length > 0) context.push(text)
      denied = denyReasonFrom(answer)
    }
    if (denied !== null) break
  }

  // A harness that changes its payload would otherwise lose its gate without a word. Not
  // a refusal: the hooks fail open, and most such calls are ones the harness rejects too.
  const unread = edit.unread ? editNotChecked(edit.unread) : null
  if (unread !== null) process.stderr.write(`[switchboard] ${unread}\n`)

  // As in modePreToolUse: the other dialects take a denial and have no context channel.
  if (!PARSES_CLAUDE_SHAPE.has(agent)) {
    if (denied !== null) return emitAndExit(renderPreToolDeny(agent, denied))
    // Gemini CLI shows this one to its user (docs/hooks/reference.md, common output fields).
    if (unread !== null) return emitAndExit({ systemMessage: unread })
    process.exit(0)
  }
  if (unread !== null) context.push(unread)
  if (denied === null && context.length === 0) process.exit(0)
  emitAndExit({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      ...(denied !== null ? { permissionDecision: 'deny', permissionDecisionReason: denied } : {}),
      ...(context.length > 0 ? { additionalContext: context.join('\n\n') } : {}),
    },
  })
}

/* ----------------------------- user-prompt-submit -------------------------- */

/**
 * Intent capture, moved off the native `http` hook for the same reason as the
 * gate: it has to present the clone token. There is no local tier behind it —
 * an unreachable hub means the prompt simply is not recorded, and the turn
 * proceeds untouched.
 */
async function modeUserPromptSubmit(input: HookStdin): Promise<void> {
  const root = resolveRoot(input)
  const config = readConfig(root)
  if (config === null) process.exit(0)
  abortOwnRebase(root)
  const answer = platformAnswer(
    await hubCallRaw<Record<string, unknown>>({
      root,
      hubUrl: config.hubUrl,
      endpoint: '/v1/hooks/user-prompt-submit',
      body: platformBody(input, 'UserPromptSubmit'),
      timeoutMs: PRE_TOOL_HUB_TIMEOUT_MS,
    }),
  )
  if (answer !== null && Object.keys(answer).length > 0) emitAndExit(answer)
  process.exit(0)
}

/* ---------------------------- session-start ------------------------------- */

/**
 * Field-by-field rather than all-or-nothing: `switchboard join` can write a
 * local.json that holds an enrolment and nothing else, and a hand-edited or
 * partially-written file must not leave the clone without the machine token the
 * MCP fallback URL and the transcript POSTs key on.
 */
export function ensureLocal(root: string, sessionId: string): LocalState {
  const local: LocalState = { ...(readLocal(root) ?? {}) } as LocalState
  if (typeof local.cloneId !== 'string' || local.cloneId.length === 0) local.cloneId = randomUUID()
  if (typeof local.machineToken !== 'string' || local.machineToken.length === 0) {
    local.machineToken = randomBytes(16).toString('hex')
  }
  local.lastSessionId = sessionId
  writeLocal(root, local)
  return local
}

export function ensureWorkBranch(root: string, config: SwitchboardConfig, sessionId: string): string {
  const branch = currentBranch(root)
  if (branch === null) return 'unknown'
  // 'HEAD' is rev-parse's spelling of a detached HEAD (a checked-out tag or
  // sha). Staying detached would strand every micro-commit — bg-sync only
  // pushes switchboard/ branches — so branch off here too; `checkout -b` from a
  // detached HEAD keeps the checked-out commit as the branch point.
  // The live branch counts as a base too: only the hub writes it, after the build
  // gate, and it starts with switchboard/, so bg-sync would push commits made on it.
  if (branch !== config.baseBranch && branch !== config.liveBranch && branch !== 'HEAD') return branch
  const work = `switchboard/${sessionId.slice(0, 8)}`
  if (!git(root, 'checkout', '-b', work).ok) {
    // The branch may exist from a previous session in this clone.
    if (!git(root, 'checkout', work).ok) return branch
  }
  return work
}

function installPreCommitGuard(root: string): void {
  const gitDir = git(root, 'rev-parse', '--git-dir')
  if (!gitDir.ok) return
  const hookFile = path.resolve(root, gitDir.out, 'hooks', 'pre-commit')
  if (existsSync(hookFile)) {
    const current = readFileSync(hookFile, 'utf8')
    if (!current.includes(PRE_COMMIT_MARKER)) return // somebody else's hook — leave it
  }
  const script = [
    '#!/bin/sh',
    PRE_COMMIT_MARKER,
    'exec node "$(git rev-parse --show-toplevel)/.switchboard/hook.mjs" pre-commit',
    '',
  ].join('\n')
  writeFileSync(hookFile, script, { mode: 0o755 })
}

function startHeartbeat(root: string, sessionId: string): void {
  const pidFile = heartbeatPidPath(root)
  const stale = readPid(pidFile)
  if (stale !== null && pidAlive(stale)) {
    try {
      process.kill(stale, 'SIGTERM')
    } catch {
      // raced its own exit
    }
  }
  rmSync(pidFile, { force: true })
  // process.ppid here is the Claude process that spawned this hook. The daemon
  // tethers to it so a crash/kill -9/closed terminal — the ends SessionEnd never
  // sees — still stops the heartbeats and lets the hub's liveness ladder run.
  const pid = spawnDetachedHook(root, ['heartbeat', '--session', sessionId, '--claude-pid', String(process.ppid)])
  if (pid !== null) writeFileSync(pidFile, String(pid) + '\n')
}

/**
 * The clone's resident resumer (`switchboard serve`, docs/MULTIPLAYER.md §7),
 * brought up the way the heartbeat daemon is: one detached spawn that nothing
 * waits on. Without it a clone goes dark the moment its session ends — the board
 * can only offer to wake a session whose machine has a daemon resident, and until
 * now nothing but a human typing the command ever started one.
 *
 * Unlike the heartbeat there is one per CLONE, not one per session, so a live
 * daemon is left exactly as it is: its pidfile is the same guard `switchboard
 * serve` itself uses, and the daemon that loses the pidfile stops itself.
 *
 * Two conditions skip it entirely, because in both the daemon has nothing it
 * could do: an unenrolled clone (its only job is an authenticated poll, so it
 * would spin collecting 401s) and `"resume": false` in the repo config.
 */
function startResumer(root: string, config: SwitchboardConfig, local: LocalState): void {
  if (config.resume === false) return
  if (typeof local.cloneToken !== 'string' || local.cloneToken.length === 0) return
  const pidFile = servePidPath(root)
  const running = readPid(pidFile)
  if (running !== null && pidAlive(running)) return
  // A pidfile whose process is gone belongs to a crashed daemon; `serve` takes it
  // over on its own, and clearing it here keeps the guard above honest meanwhile.
  rmSync(pidFile, { force: true })
  // The daemon writes the pidfile itself once it is up (serve.ts): if two session
  // starts race, both spawns reach the same check and the loser reports the
  // winner's pid and exits, which leaves exactly one daemon and one pidfile.
  spawnDetachedHook(root, ['serve'])
}

/**
 * MCP availability for THIS session.
 *
 * 'project' is the primary path: `switchboard init` commits a project-scope
 * .mcp.json (mcpjson.ts), Claude Code reads it at startup, and the hub_* tools
 * are therefore present in the first session in a fresh clone. Nothing is
 * registered here and nothing is caveated — the tools are simply there.
 *
 * The `claude mcp add --scope local` below is now only the fallback for clones
 * initialised before that file existed. It cannot help the session that runs it:
 * Claude Code reads its MCP server list before any hook runs, so 'registered'
 * means the tools exist from the NEXT session in this clone. The caller states
 * that fact in the session's context.
 */
type McpRegistration = 'project' | 'already' | 'registered' | 'failed' | 'skipped'

function ensureMcpRegistered(root: string, config: SwitchboardConfig, local: LocalState): McpRegistration {
  // The committed file wins: a second, local-scope copy of the same server would
  // shadow it under a different identity for no gain.
  if (projectMcpDeclaresHub(root, config.hubUrl)) return 'project'
  if (local.mcpRegistered) return 'already'
  if (process.env.SWITCHBOARD_SKIP_MCP === '1') return 'skipped'
  // An enrolled clone presents its clone token as a header — the same credential
  // and the same shape as every hook call, and never in a URL a proxy log keeps.
  // Only a clone that predates enrolment falls back to the `?t=` machineToken
  // URL, which is the sole credential a pre-auth hub can resolve.
  const credential = local.cloneToken
    ? ['--header', `Authorization: Bearer ${local.cloneToken}`, MCP_SERVER_NAME, mcpEndpoint(config.hubUrl)]
    : [MCP_SERVER_NAME, `${mcpEndpoint(config.hubUrl)}?t=${local.machineToken}`]
  const r = spawnSync('claude', ['mcp', 'add', '--transport', 'http', '--scope', 'local', ...credential], {
    cwd: root,
    timeout: 8000,
    stdio: 'ignore',
  })
  // Only a confirmed success sets the once-marker, so a missing `claude` binary
  // retries at the next session start instead of never registering.
  if (!r.error && r.status === 0) {
    local.mcpRegistered = true
    writeLocal(root, local)
    return 'registered'
  }
  return 'failed'
}

async function modeSessionStart(input: HookStdin, agent: CliAgent = 'claude-code'): Promise<void> {
  const root = resolveRoot(input)
  const sessionId = input.session_id
  // A config.json that does not parse gets one line, here and nowhere else:
  // every other hook treats it exactly like a missing file (silent, exit 0),
  // so without this the session would simply never reach the board.
  if (readConfigState(root).kind === 'invalid') {
    if (sessionId) emitAndExit(renderSessionStartContext(agent, configNotValidJson()))
    process.exit(0)
  }
  const config = readConfig(root)
  if (config === null || !sessionId) process.exit(0)

  // Before the branch is looked at: during a rebase there is none.
  abortOwnRebase(root)
  const local = ensureLocal(root, sessionId)
  // Re-registration (reRegisterSession) happens in a hook that no longer knows
  // which harness registered — the kind is a session fact, so it lives with the
  // session's other local facts.
  local.agentKind = agent
  const workBranch = ensureWorkBranch(root, config, sessionId)
  const baseSha = mergeBaseWithLive(root, config.liveBranch) ?? headSha(root) ?? 'unknown'
  local.baseSha = baseSha
  if (agent === 'claude-code') {
    // Captured before the heartbeat daemon spawns below: the daemon tails this
    // file and POSTs projected turns (docs/MULTIPLAYER.md §2, transcript.ts).
    if (typeof input.transcript_path === 'string' && input.transcript_path.length > 0) {
      local.transcriptPath = input.transcript_path
    }
  } else {
    // Foreign transcripts are other formats entirely (Codex rollouts, Cursor
    // store.db, Gemini chat JSONL) — the pump would mis-read them. Worse, a
    // POINTER LEFT BY AN EARLIER CLAUDE SESSION in this clone would be pumped
    // again, restating an old conversation under THIS session's id (the exact
    // identity leak `switchboard watch` scrubs). The pointers go.
    delete local.transcriptPath
    delete local.transcriptTail
  }
  writeLocal(root, local)

  recordUntracked(root, sessionId, input.source)

  installPreCommitGuard(root)
  startHeartbeat(root, sessionId)
  if (agent === 'claude-code') {
    // The resumer runs `claude --resume`; the MCP fallback runs `claude mcp add`.
    // Both are Claude-Code-specific machinery — other harnesses get their MCP
    // registration from the committed config their harness writer laid down.
    startResumer(root, config, local)
  }
  const mcp = agent === 'claude-code' ? ensureMcpRegistered(root, config, local) : 'skipped'

  const now = Date.now()
  const body: SessionStartBody = {
    ...hookCommon(sessionId, local, now),
    humanName: gitUserName(root) ?? os.userInfo().username,
    cwd: root,
    workBranch,
    baseSha,
    agentKind: agent,
    promptChannel: PROMPT_CHANNEL[agent],
    machineToken: local.machineToken,
  }
  const reply = await hubCallRaw<HookResponse>({
    root,
    hubUrl: config.hubUrl,
    endpoint: '/v1/hooks/session-start',
    body,
    timeoutMs: 4500,
    local,
  })
  const res = reply !== null && reply.status >= 200 && reply.status < 300 ? reply.body : null
  // 401 is the one hub answer this session is told about, and only here. Every
  // later hook fails open in silence, so without this line an unenrolled clone
  // would work normally and be invisible with no way to notice. An unreachable
  // hub says nothing: down is not the same as unenrolled and is not claimed to be.
  const unenrolled = reply?.status === 401
  if (res?.leaseSnapshot) writeCache(root, { fetchedAt: Date.now(), leases: res.leaseSnapshot })

  // Detached first pump: the session's opening turns reach the board within a
  // second of the start instead of one heartbeat interval later. Fire-and-forget
  // — no blocking hook ever waits on a pump.
  if (agent === 'claude-code' && transcriptsEnabled(config.transcripts)) {
    spawnDetachedHook(root, ['transcript-pump'])
  }

  // The hub's seed names the hub_* tools as the pull channel. On the project-scope
  // path that is already true in this session, so nothing is added. It is only the
  // local-scope fallback that needs a caveat, and only the CLI knows which ran.
  const mcpNote =
    mcp === 'registered' ? mcpToolsFromNextSession() : mcp === 'failed' ? mcpRegistrationIncomplete() : null
  const context = [
    res?.context,
    mcpNote,
    unenrolled ? cloneNotEnrolled(config.hubUrl) : null,
    takeNotice(root, sessionId),
  ]
    .filter((s): s is string => typeof s === 'string' && s.length > 0)
    .join('\n\n')
  if (context.length > 0) {
    emitAndExit(renderSessionStartContext(agent, context))
    return
  }
  process.exit(0)
}

/**
 * The hub reported it does not know this session (the SessionStart POST was
 * lost — hub down at start, hook timeout, wiped WAL). Rebuild the registration
 * from local.json + git state and re-POST it, so the session regains gating
 * within one hook/heartbeat of the hub returning (§21).
 */
async function reRegisterSession(root: string, config: SwitchboardConfig, sessionId: string): Promise<void> {
  const local = readLocal(root)
  const now = Date.now()
  // The kind the original registration stated, restated — a cursor session that
  // re-registers as claude-code would suddenly look steerable to the board.
  const kind =
    local?.agentKind !== undefined && CLI_AGENTS.has(local.agentKind as CliAgent)
      ? (local.agentKind as CliAgent)
      : 'claude-code'
  const body: SessionStartBody = {
    ...hookCommon(sessionId, local, now),
    humanName: gitUserName(root) ?? os.userInfo().username,
    cwd: root,
    workBranch: currentBranch(root) ?? 'unknown',
    baseSha: mergeBaseWithLive(root, config.liveBranch) ?? headSha(root) ?? local?.baseSha ?? 'unknown',
    agentKind: kind,
    promptChannel: PROMPT_CHANNEL[kind],
    ...(local?.machineToken ? { machineToken: local.machineToken } : {}),
  }
  const res = await hubCall<HookResponse>({ root, hubUrl: config.hubUrl, endpoint: '/v1/hooks/session-start', body })
  if (res?.leaseSnapshot) writeCache(root, { fetchedAt: Date.now(), leases: res.leaseSnapshot })
}

/* ----------------------------- post-tool-use ------------------------------ */

function bashExitCode(toolResponse: unknown): number | undefined {
  if (typeof toolResponse !== 'object' || toolResponse === null) return undefined
  const r = toolResponse as Record<string, unknown>
  for (const key of ['exit_code', 'exitCode', 'code']) {
    if (typeof r[key] === 'number') return r[key]
  }
  if (r.is_error === true || r.interrupted === true) return 1
  return undefined
}

function microCommit(
  root: string,
  sessionId: string,
  toolName: string,
  relPaths: string[],
): { commit?: PostToolUseBody['commit']; renames?: PostToolUseBody['renames'] } {
  return withMicroCommitLock(root, {}, () => {
    const { added, leaveOut } = stageEdit(root, sessionId, relPaths)
    if (added.length === 0) return {}
    const { files, renames, held } = stagedChanges(root, leaveOut)
    if (files.length === 0) return {}
    const what = added.length === 1 ? added[0] : `${added.length} files`
    const message = `[switchboard] session=${sessionId} ${toolName}: ${what}`
    // --no-verify: the edit was already gated by L0/L1 before it landed; the L2
    // guard exists for human `git commit`, not for recording what already happened.
    if (!commitIndex(root, sessionId, message, held)) return {}
    const head = headShaAndBranch(root)
    if (head === null) return {}
    return {
      commit: { sha: head.sha, files, branch: head.branch },
      ...(renames.length > 0 ? { renames } : {}),
    }
  })
}

/** All paths a sweep commit touched: staged names plus the from-side of renames. */
export function sweptPaths(files: string[], renames: { from: string; to: string }[]): string[] {
  const paths = [...files]
  for (const r of renames) {
    if (!paths.includes(r.from)) paths.push(r.from)
  }
  return paths
}

/**
 * Bash edits are invisible to the path-gated fast path (§3): whatever the
 * command actually changed — modified, deleted, untracked, renamed files — is
 * micro-committed here and attributed to the session after the fact, so the
 * work reaches the session branch, the reported paths become leases hub-side,
 * and the working tree is clean again for safe-point pulls. Files that were here
 * before the session, and new ones that look like secrets, are left out
 * (leftout.ts). When there is nothing to commit this exits after one fork.
 */
export function microCommitSweep(root: string, sessionId: string): ReturnType<typeof microCommit> {
  return withMicroCommitLock(root, {}, () => {
    const leaveOut = stageSweep(root, sessionId)
    if (leaveOut === null) return {}
    const { files, renames, held } = stagedChanges(root, leaveOut)
    if (files.length === 0) return {}
    const message = `[switchboard] session=${sessionId} Bash: ${sweptPaths(files, renames).length} files`
    if (!commitIndex(root, sessionId, message, held)) return {}
    const head = headShaAndBranch(root)
    if (head === null) return {}
    return {
      commit: { sha: head.sha, files, branch: head.branch },
      ...(renames.length > 0 ? { renames } : {}),
    }
  })
}

function failureExitCode(error: unknown): number | undefined {
  if (typeof error !== 'string') return undefined
  const firstLine = error.split(/\r?\n/, 1)[0] ?? ''
  const match = /^Exit code (\d+)\b/.exec(firstLine)
  return match ? Number(match[1]) : undefined
}

async function modePostToolUse(
  input: HookStdin,
  agent: CliAgent = 'claude-code',
  opts: { emit?: boolean; edit?: CanonicalEdit | null; failed?: boolean } = {},
): Promise<void> {
  if (opts.failed && input.is_interrupt === true) process.exit(0)
  const root = resolveRoot(input)
  const config = readConfig(root)
  const sessionId = input.session_id
  if (config === null || !sessionId) process.exit(0)
  const local = readLocal(root)

  const toolName = input.tool_name ?? 'unknown'

  let commitInfo: ReturnType<typeof microCommit> = {}
  // This session's checkout only: in another one it holds no lease and has no branch.
  let paths = editTargets(root, input, opts.edit)
    .filter((t) => t.root === root)
    .map((t) => t.relPath)
  if (toolName === 'Bash') {
    commitInfo = microCommitSweep(root, sessionId)
    if (commitInfo.commit) {
      paths = sweptPaths(commitInfo.commit.files, commitInfo.renames ?? [])
    }
  } else if (paths.length > 0) {
    commitInfo = microCommit(root, sessionId, toolName, paths)
  }

  const command =
    toolName === 'Bash' && typeof input.tool_input?.command === 'string' ? input.tool_input.command : undefined
  const exitCode =
    toolName === 'Bash'
      ? opts.failed
        ? (bashExitCode(input.tool_response) ?? failureExitCode(input.error))
        : (bashExitCode(input.tool_response) ?? (agent === 'claude-code' ? 0 : undefined))
      : undefined

  const now = Date.now()
  const body: PostToolUseBody = {
    ...hookCommon(sessionId, local, now),
    toolName,
    paths,
    ...commitInfo,
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(command !== undefined ? { command: command.slice(0, 500) } : {}),
    baseSha: mergeBaseWithLive(root, config.liveBranch) ?? local?.baseSha ?? undefined,
  }
  const res = await hubCall<HookResponse>({
    root,
    hubUrl: config.hubUrl,
    endpoint: '/v1/hooks/post-tool-use',
    body,
    local,
  })
  if (res?.leaseSnapshot) writeCache(root, { fetchedAt: Date.now(), leases: res.leaseSnapshot })
  if (res?.unknownSession) await reRegisterSession(root, config, sessionId)

  // Network git work (push session branch, fetch live) always happens detached —
  // the blocking hook's only network touch is the single hub POST above. The
  // transcript pump rides the same pattern so the turn that used this tool is
  // on the board before the next one starts.
  spawnDetachedHook(root, ['bg-sync'])
  if (transcriptsEnabled(config.transcripts)) spawnDetachedHook(root, ['transcript-pump'])

  // `emit: false` is cursor-edit's lane: afterFileEdit has no output channel,
  // so printing anything there would be noise Cursor never parses.
  const context =
    opts.emit === false
      ? ''
      : [res?.context, takeNotice(root, sessionId, agent === 'cursor')].filter(Boolean).join('\n\n')
  if (context !== '') {
    const rendered = renderPostToolContext(agent, context, opts.failed ? 'PostToolUseFailure' : 'PostToolUse')
    if (rendered !== null) {
      emitAndExit(rendered)
      return
    }
  }
  process.exit(0)
}

/* -------------------------------- bg-sync --------------------------------- */

/**
 * Where a bg-sync pass that could not run leaves its request for the pass that
 * is running (see modeBgSync). The name ends in `.pid` so init's `.switchboard/
 * *.pid` ignore rule already covers it — an untracked file in .switchboard is
 * swept into the next Bash micro-commit — and its contents are the requesting
 * pid, which is what a reader would want from it.
 */
function bgSyncRerunPath(root: string): string {
  return path.join(root, '.switchboard', 'bgsync-rerun.pid')
}

/**
 * The cap on consecutive passes one holder serves before handing off to a fresh
 * spawn. Each pass is a real push plus a fetch, so an uncapped loop under steady
 * tool use would pin one detached process on the network indefinitely; the
 * handoff at the end of the loop is what keeps the cap from dropping a request.
 */
const BG_SYNC_MAX_PASSES = 4

/** One pass: push this clone's session branch if it has one, then refresh live. */
function bgSyncPass(root: string, config: SwitchboardConfig): void {
  const branch = currentBranch(root)
  // Never the live branch: work reaches it only through the hub's build gate.
  if (branch !== null && branch.startsWith('switchboard/') && branch !== config.liveBranch) {
    const push = pushSessionBranch(root, branch)
    // A push that fails is not a fact this hook may shrug off the way it
    // shrugs off an unreadable sha: it leaves the turn's work on one machine,
    // which is precisely the failure this whole path exists to prevent. Most
    // failures self-heal — the next tool use runs bg-sync again and it lands.
    // A refusal does not: origin holds commits this clone has never fetched,
    // so the same push is refused on every later pass, forever, in silence.
    //
    // Fetching origin's copy is what puts those commits where a human's `git
    // status` and `git log origin/<branch>` can show them, so the refusal is
    // inspectable rather than invisible. It is only safe because the push above
    // enforced --force-if-includes: with that tip now in refs/remotes the lease
    // alone would match, and the includes check is the thing that keeps the next
    // push from deleting those commits off origin.
    if (push.state === 'refused' && push.enforcedIncludes) git(root, 'fetch', 'origin', branch)
  }
  git(root, 'fetch', 'origin', config.liveBranch)
}

/**
 * bg-sync is single-flight per clone, and a pass that finds the pidfile held
 * cannot simply exit: what it would have pushed is not what the holder is
 * pushing. The holder read the branch when IT started, and the Stop hook rewrites
 * the branch (rebase onto live, or a hard reset onto it) and only then spawns
 * bg-sync — so a bg-sync started just before that rewrite is pushing the
 * PRE-rewrite branch, and its success says nothing about the rewritten one.
 * Dropping the Stop request there leaves the rewritten branch unpushed until the
 * next tool use, and unpushed for good if the session ends at that stop.
 *
 * So a pass that cannot run leaves a request behind and the holder serves it.
 * The request is cleared BEFORE the work, not after: one arriving mid-pass is
 * about a branch state that pass may not have read, so it has to survive into
 * another one.
 */
async function modeBgSync(): Promise<void> {
  const root = resolveRoot({})
  const config = readConfig(root)
  if (config === null) process.exit(0)
  const pidFile = bgSyncPidPath(root)
  const rerunFile = bgSyncRerunPath(root)
  const running = readPid(pidFile)
  if (running !== null && running !== process.pid && pidAlive(running)) {
    try {
      writeFileSync(rerunFile, String(process.pid) + '\n')
    } catch {
      // Unwritable .switchboard: the holder's pass is all this clone gets, which
      // is the behaviour before the request file existed. Never a thrown hook.
    }
    process.exit(0)
  }
  writeFileSync(pidFile, String(process.pid) + '\n')
  let handoff = false
  try {
    for (let pass = 0; pass < BG_SYNC_MAX_PASSES; pass += 1) {
      rmSync(rerunFile, { force: true })
      bgSyncPass(root, config)
      if (!existsSync(rerunFile)) break
      handoff = pass === BG_SYNC_MAX_PASSES - 1
    }
  } finally {
    rmSync(pidFile, { force: true })
  }
  // A request still standing at the cap belongs to a process that has already
  // exited believing this one would serve it, so it is handed to a fresh spawn
  // (the pidfile is gone above, so that spawn becomes the holder) rather than
  // dropped. The pidfile is released first so the two cannot deadlock.
  if (handoff) spawnDetachedHook(root, ['bg-sync'])
  process.exit(0)
}

/* ---------------------------------- stop ---------------------------------- */

// A stop-time "your branch has diverged from origin" advisory used to live here.
// It was removed rather than softened, because both things it said were false on
// the path it actually fired on. It read local ahead/behind counts, and the Stop
// pull immediately above REWRITES the branch — so it fired on essentially every
// pull-advised stop, where the honest state is "rewritten, not yet pushed". It
// then claimed the background push had been "refused rather than forced" while
// that push had merely not run yet (it wins the race: one hub POST against
// spawning node and reaching the network), and it advised `git rebase
// origin/<branch>`, which replays the pre-rewrite commits back on top —
// duplicating them after a rebase, and after a reset restoring exactly the
// already-squashed micro-commits the reset existed to drop.
//
// Making it true would need a fact this process cannot read from refs: whether
// origin's copy moved under this clone, or this clone moved out from under it.
// The one place that fact exists is a push git actually refused
// (pushSessionBranch → 'refused' with enforcedIncludes), which happens in a
// detached bg-sync, not here. Until a stop can read that outcome, silence is
// what this hook can honestly say.

async function modeStop(input: HookStdin, agent: CliAgent = 'claude-code'): Promise<void> {
  const root = resolveRoot(input)
  const config = readConfig(root)
  const sessionId = input.session_id
  if (config === null || !sessionId) process.exit(0)
  const local = readLocal(root)

  const now = Date.now()
  const body: StopBody = {
    ...hookCommon(sessionId, local, now),
    baseSha: mergeBaseWithLive(root, config.liveBranch) ?? local?.baseSha ?? undefined,
    // Passed through verbatim so the hub can honour the platform's block cap:
    // an already-blocked stop gets a queued prompt as context, never as another
    // block (docs/MULTIPLAYER.md §3).
    ...(typeof input.stop_hook_active === 'boolean' ? { stopHookActive: input.stop_hook_active } : {}),
  }
  const res = await hubCall<HookResponse>({ root, hubUrl: config.hubUrl, endpoint: '/v1/hooks/stop', body, local })

  if (res?.pullAdvised) {
    // Stop is a safe point (§5): the pull runs inline here, never mid-edit. The
    // fetch is bounded so a slow network degrades to a skipped pull, not a hook
    // killed mid-rebase; a skipped pull is re-advised at the next safe point.
    const fetched = gitTimed(root, STOP_FETCH_TIMEOUT_MS, 'fetch', 'origin', config.liveBranch).ok
    if (!fetched) {
      const why = { git: `origin did not answer within ${STOP_FETCH_TIMEOUT_MS / 1000} seconds` }
      setNote(root, sessionId, 'pull', pullSkipped(config.liveBranch, why))
    } else {
      // After this session's own squash merge, live already contains the branch
      // tip's net work (hub reports it as syncedTip). Rebasing would replay the
      // individual micro-commits onto their squashed result and self-conflict;
      // the correct pull is a hard reset onto live. Local commits made after the
      // synced tip keep the rebase path — a reset would discard them. So does a
      // dirty tracked tree (a tool interrupted before its micro-commit, a human
      // hand-edit): a hard reset would silently destroy the uncommitted edits,
      // while the rebase path refuses on a dirty tree without starting and
      // reports pullFailed — the pull is re-advised at the next safe point.
      // Files left out of commits are not work in progress: startPull takes the
      // staged ones out of the index, and they are back in it afterwards.
      const pull = startPull(root, sessionId, `origin/${config.liveBranch}`)
      const resetSafe = pull.treeClean && res.syncedTip !== undefined && headContainedIn(root, res.syncedTip)
      const result = pull.blocked
        ? { ok: false, out: '' }
        : resetSafe
          ? // --keep is --hard for a clean tree, except that it stops before it would
            // overwrite an untracked file, and files left out of commits stay untracked.
            git(root, 'reset', '--keep', `origin/${config.liveBranch}`)
          : // No gc: it could drop the staged content of a file that is out of the index.
            git(
              root,
              ...['-c', 'gc.auto=0', '-c', 'maintenance.auto=false'],
              ...['rebase', ...ownRebase(), `origin/${config.liveBranch}`],
            )
      if (!result.ok) abortOwnRebase(root)
      if (!pull.blocked) pull.finish(result.ok ? null : result.out)
      if (!result.ok) {
        await hubCall<HookResponse>({
          root,
          hubUrl: config.hubUrl,
          endpoint: '/v1/hooks/stop',
          body: { ...body, pullFailed: true },
        })
      } else {
        // The pull just REWROTE this branch (rebase) or moved it wholesale
        // (reset), so origin's copy is now the pre-rewrite one and every commit
        // since diverges from it. Nothing else would push it until the agent's
        // next tool use, and a session that ends at this stop would never push
        // it at all — the branch would sit rewritten and unpushed for good.
        // Detached, like all network git: the 8s stop window stays untouched.
        // A bg-sync already running here started BEFORE the rewrite and is
        // therefore pushing the pre-rewrite branch, so this spawn must not be
        // swallowed by its single-flight guard: modeBgSync leaves a request
        // rather than exiting, and the holder runs another pass for it.
        spawnDetachedHook(root, ['bg-sync'])
        const baseSha = mergeBaseWithLive(root, config.liveBranch)
        if (local !== null && baseSha !== null) {
          local.baseSha = baseSha
          writeLocal(root, local)
        }
        // Success signal: the hub clears the degraded badge and stamps lastPullAt.
        await hubCall<HookResponse>({
          root,
          hubUrl: config.hubUrl,
          endpoint: '/v1/hooks/stop',
          body: { ...body, ...(baseSha !== null ? { baseSha } : {}), pullOk: true },
        })
      }
    }
  }

  // The turn just ended is the moment the board wants it; detached, so a slow
  // or dead hub can never hold the stop hook.
  if (transcriptsEnabled(config.transcripts)) spawnDetachedHook(root, ['transcript-pump'])

  // Prompt delivery at the turn boundary (docs/MULTIPLAYER.md §3): the hub
  // relays an operator's words as the block reason and the session continues
  // with them — rendered in whatever shape THIS harness's stop hook parses.
  // Anything else — hub error, timeout, a malformed or empty reason — is a
  // normal stop: fail-open, exactly like every other hub path.
  if (typeof res?.stopBlockReason === 'string' && res.stopBlockReason.length > 0) {
    const rendered = renderStopDelivery(agent, res.stopBlockReason)
    if (rendered !== null) {
      emitAndExit(rendered)
      return
    }
  }
  // A harness whose stop has no channel hears why a pull was skipped after its next tool.
  if (renderStopContext(agent, '') !== null) {
    const context = [res?.context, takeNotice(root, sessionId)].filter(Boolean).join('\n\n')
    if (context !== '') {
      emitAndExit(renderStopContext(agent, context))
      return
    }
  }
  process.exit(0)
}

/* ------------------------------- session-end ------------------------------ */

async function modeSessionEnd(input: HookStdin): Promise<void> {
  const root = resolveRoot(input)
  const config = readConfig(root)
  const local = readLocal(root)
  const sessionId = input.session_id ?? local?.lastSessionId
  if (config !== null && sessionId) {
    await hubCall<HookResponse>({
      root,
      hubUrl: config.hubUrl,
      endpoint: '/v1/hooks/session-end',
      body: hookCommon(sessionId, local, Date.now()),
      local,
    })
  }
  const pidFile = heartbeatPidPath(root)
  const pid = readPid(pidFile)
  if (pid !== null) {
    try {
      process.kill(pid, 'SIGTERM')
    } catch {
      // already gone
    }
  }
  rmSync(pidFile, { force: true })
  process.exit(0)
}

/* ----------------------------- transcript pump ---------------------------- */

/**
 * Pump passes overlap by design — heartbeat intervals plus the detached
 * prompt-time spawns — so one lockfile serializes them. A held lock is
 * respected only while its holder is alive AND fresh: a dead holder (crashed
 * pump) or one older than TRANSCRIPT_LOCK_STALE_MS (wedged, or a reused pid)
 * is broken, because a duplicate send is safe (the hub is idempotent on seq)
 * while a permanently held lock would end projection for the session.
 */
function acquireTranscriptLock(root: string): boolean {
  const file = transcriptLockPath(root)
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(file, String(process.pid) + '\n', { flag: 'wx' })
      return true
    } catch {
      // exists — fall through to the staleness check
    }
    const holder = readPid(file)
    let age = 0
    try {
      age = Date.now() - statSync(file).mtimeMs
    } catch {
      continue // vanished between the create attempt and the stat — retry the create
    }
    if (holder !== null && pidAlive(holder) && age < TRANSCRIPT_LOCK_STALE_MS) return false
    rmSync(file, { force: true })
  }
  return false
}

function releaseTranscriptLock(root: string): void {
  const file = transcriptLockPath(root)
  // Only the pass's own lock is removed: after a stale break, the file may
  // already belong to a newer pump.
  if (readPid(file) === process.pid) rmSync(file, { force: true })
}

/**
 * Called only under the transcript lock. Monotonic per session: the persisted
 * offset never moves backwards, so a late or duplicate pass can only re-send
 * turns (which the hub ignores by seq), never rewind the tail.
 */
function persistTranscriptTail(root: string, sessionId: string, tail: TailState): void {
  const fresh = readLocal(root)
  if (fresh === null) return
  const prev = fresh.transcriptTail
  if (prev !== undefined && prev.sessionId === sessionId && prev.offset >= tail.offset) return
  fresh.transcriptTail = { sessionId, offset: tail.offset, seq: tail.seq }
  writeLocal(root, fresh)
}

/**
 * One transcript pump pass (docs/MULTIPLAYER.md §2): tail the session's JSONL
 * from the last hub-acked position in local.json, POST the turns in batches,
 * and persist the new position only once every sent turn is acked — a failed
 * POST leaves the whole window to be re-tailed by a later pass, and because
 * seq assignment is deterministic over (acked state, file bytes), a re-send
 * carries identical seqs the hub already holds. Runs from the heartbeat daemon
 * each interval and as a detached one-shot at session start, after each tool
 * use and at stop, so turns reach the board within about a second instead of
 * one heartbeat interval later.
 */
async function runTranscriptPump(root: string, config: SwitchboardConfig): Promise<void> {
  // `"transcripts": false` in .switchboard/config.json switches the whole
  // projection path off (docs/MULTIPLAYER.md §2 opt-out).
  if (!transcriptsEnabled(config.transcripts)) return
  const local = readLocal(root)
  if (local === null) return
  const sessionId = local.lastSessionId
  const file = local.transcriptPath
  const token = local.machineToken
  if (!sessionId || typeof file !== 'string' || file.length === 0 || typeof token !== 'string' || token.length === 0) {
    return
  }
  if (!acquireTranscriptLock(root)) return
  try {
    // Seeded under the lock: a pump that just released may have advanced the
    // tail after this pass's first read of local.json.
    const seed = (readLocal(root) ?? local).transcriptTail
    const tail: TailState = { offset: 0, seq: 0 }
    if (
      seed !== undefined &&
      seed.sessionId === sessionId &&
      Number.isFinite(seed.offset) &&
      seed.offset >= 0 &&
      Number.isFinite(seed.seq) &&
      seed.seq >= 0
    ) {
      tail.offset = seed.offset
      tail.seq = seed.seq
    }
    // `"transcriptDetail": "verbose"` (docs/MULTIPLAYER.md §2 addendum) is the one
    // thing that changes what a projected tool use carries. Anything else in that
    // field — a typo, an old value, nothing at all — is `summary`.
    const detail = readTranscriptDetail(config.transcriptDetail)
    const tailed = tailTranscriptFile(file, tail, root, Date.now(), detail)
    let pending = tailed.turns
    if (pending.length > TRANSCRIPT_PENDING_MAX) pending = pending.slice(pending.length - TRANSCRIPT_PENDING_MAX)
    while (pending.length > 0) {
      const turns = pending.slice(0, TRANSCRIPT_BATCH_MAX)
      const body: TranscriptBody = { sessionId, cloneId: local.cloneId, machineToken: token, turns }
      const sent = await hubCall<unknown>({
        root,
        hubUrl: config.hubUrl,
        endpoint: '/v1/hooks/transcript',
        body,
      })
      if (sent === null) return
      pending = pending.slice(turns.length)
    }
    if (tailed.state.offset !== tail.offset || tailed.state.seq !== tail.seq) {
      persistTranscriptTail(root, sessionId, tailed.state)
    }
  } finally {
    releaseTranscriptLock(root)
  }
}

/** One detached pump pass, spawned fire-and-forget by the prompt-time hooks. */
async function modeTranscriptPump(): Promise<void> {
  const root = resolveRoot({})
  const config = readConfig(root)
  if (config !== null) await runTranscriptPump(root, config)
  process.exit(0)
}

/* -------------------------------- heartbeat ------------------------------- */

async function modeHeartbeat(argv: string[]): Promise<void> {
  const root = resolveRoot({})
  let config = readConfig(root)
  const sessionId = flag(argv, 'session')
  if (config === null || !sessionId) process.exit(0)
  const claudePid = Number(flag(argv, 'claude-pid') ?? '')
  const pidFile = heartbeatPidPath(root)
  // Self-register: identical value to what session-start writes, so the write
  // order between parent and child never matters.
  writeFileSync(pidFile, String(process.pid) + '\n')

  const pump = async (config: SwitchboardConfig): Promise<void> => {
    try {
      await runTranscriptPump(root, config)
    } catch {
      // Transcript projection must never stop the heartbeat daemon.
    }
  }
  // First pump before the first sleep: the prompt-time spawns usually beat it,
  // but a session's opening turns still reach the board now rather than one
  // interval in.
  await pump(config)

  let consecutiveFailures = 0
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
  for (;;) {
    await sleep(HEARTBEAT_INTERVAL_MS)
    if (readPid(pidFile) !== process.pid) process.exit(0) // pidfile deleted or superseded
    // Tether: the Claude process this daemon serves is gone (crash, kill -9,
    // closed terminal — none of which fire SessionEnd). Stopping the heartbeats
    // lets the hub's idle→stale→gone ladder run for the dead session.
    if (Number.isInteger(claudePid) && claudePid > 0 && !pidAlive(claudePid)) {
      rmSync(pidFile, { force: true })
      process.exit(0)
    }
    const local = readLocal(root)
    // Re-read with the token: `switchboard join --hub` changes both under a running
    // session, and one hub's token must never be sent to another.
    config = readConfig(root) ?? config
    const res = await hubCall<HookResponse>({
      root,
      hubUrl: config.hubUrl,
      endpoint: '/v1/hooks/heartbeat',
      body: hookCommon(sessionId, local, Date.now()),
      local,
    })
    consecutiveFailures = res === null ? consecutiveFailures + 1 : 0
    if (res?.unknownSession) await reRegisterSession(root, config, sessionId)
    if (consecutiveFailures >= 20) {
      rmSync(pidFile, { force: true })
      process.exit(0)
    }
    // Backstop pump: catches turns written between prompt-time spawns.
    await pump(config)
  }
}

/* --------------------------------- resumer -------------------------------- */

/**
 * `switchboard serve`, run from the hook bundle. The CLI bundle is not installed
 * into a clone — only `.switchboard/hook.mjs` is — so the session start that
 * brings the resumer up has this entry to spawn and no other. The daemon itself
 * is one implementation (serve.ts) reached two ways; its pidfile, its refusal to
 * run twice and `--stop` behave identically whichever entry started it.
 */
async function modeServe(argv: string[]): Promise<void> {
  const root = resolveRoot({})
  process.exit(await runServe({ root, argv: argv.slice(1) }))
}

/* ------------------------------- pre-commit ------------------------------- */

async function modePreCommit(): Promise<void> {
  const root = resolveRoot({})
  const violations = stagedLeaseViolations({
    staged: stagedFiles(root),
    cache: readCache(root),
    now: Date.now(),
    ownSessionIds: ownSessionIds(undefined, readLocal(root)),
  })
  if (violations.length === 0) process.exit(0)
  process.stderr.write(
    commitBlockedByLeases(violations.map((v) => ({ path: v.path, holderName: v.holderName, expiresAt: v.expiresAt }))) +
      '\n',
    () => process.exit(1),
  )
}

/* --------------------------- cursor translation ---------------------------- */
//
// Cursor's hooks speak their own dialect on stdin — conversation_id instead of
// session_id, per-event field names, tool_input sometimes JSON-stringified —
// and hooks.json maps EVENTS to commands, so each cursor-* mode is one event
// translated onto the shared mode it corresponds to. Identity note: the
// conversation id is only ever a SESSION NAME here; authority still rides the
// clone token every hubCall attaches.

type CursorStdin = Record<string, unknown>

/** The shared fields every Cursor agent-hook payload carries, canonicalized. */
export function cursorCommon(raw: CursorStdin): HookStdin {
  const sessionId = typeof raw.conversation_id === 'string' ? raw.conversation_id : raw.session_id
  const roots = Array.isArray(raw.workspace_roots) ? raw.workspace_roots : []
  const cwd = typeof raw.cwd === 'string' ? raw.cwd : typeof roots[0] === 'string' ? roots[0] : undefined
  return {
    ...(typeof sessionId === 'string' && sessionId.length > 0 ? { session_id: sessionId } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
  }
}

/** Cursor's tool_input arrives as an object OR a JSON string; either way, an object. */
export function cursorToolInput(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) return raw as Record<string, unknown>
  if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw)
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch {
      // an unparseable string is no input at all
    }
  }
  return undefined
}

/* ---------------------------------- main ---------------------------------- */

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  const mode = argv[0] ?? ''
  const agent = agentFromArgv(argv)
  const raw = STDIN_MODES.has(mode) ? parseStdin(await readStdin()) : {}
  const { input, edit } = normalizeHookStdin(agent, raw as HookStdin)

  switch (mode) {
    case 'pre-tool-use':
    // `pre-l1` is what a settings.json written before the L0/L1 merge invokes.
    // It is kept as an alias of the merged mode, not of the old cache-only tier,
    // so a clone that pulled this bundle but whose settings.json was never
    // regenerated still gets hub gating and the authenticated call — the stale
    // `http` group alongside it simply 401s and contributes nothing. Re-running
    // `switchboard init` replaces both with the single hook.
    case 'pre-l1':
      return modePreToolUse(input, agent, edit)
    case 'user-prompt-submit':
      return modeUserPromptSubmit(input)
    case 'session-start':
      return modeSessionStart(input, agent)
    case 'post-tool-use':
      return modePostToolUse(input, agent, { edit })
    case 'post-tool-use-failure':
      return modePostToolUse(input, agent, { edit, failed: true })
    case 'stop':
      return modeStop(input, agent)
    case 'session-end':
      return modeSessionEnd(input)
    case 'heartbeat':
      return modeHeartbeat(argv)
    case 'transcript-pump':
      return modeTranscriptPump()
    case 'serve':
      return modeServe(argv)
    case 'bg-sync':
      return modeBgSync()
    case 'pre-commit':
      return modePreCommit()
    /* Cursor's events, one per hooks.json entry (harness/cursor.ts writes it). */
    case 'cursor-session-start':
      return modeSessionStart({ ...cursorCommon(raw as CursorStdin) }, 'cursor')
    case 'cursor-shell': {
      // beforeShellExecution: {command, cwd} — the shell gate, our Bash lane.
      const c = raw as CursorStdin
      return modePreToolUse(
        {
          ...cursorCommon(c),
          tool_name: 'Bash',
          tool_input: typeof c.command === 'string' ? { command: c.command } : {},
        },
        'cursor',
      )
    }
    case 'cursor-edit': {
      // afterFileEdit: {file_path, edits} — micro-commit lane; NO output channel,
      // so the shared mode runs with emission off.
      const c = raw as CursorStdin
      return modePostToolUse(
        {
          ...cursorCommon(c),
          tool_name: 'Edit',
          tool_input: typeof c.file_path === 'string' ? { file_path: c.file_path } : {},
        },
        'cursor',
        { emit: false },
      )
    }
    case 'cursor-post': {
      // postToolUse: the one Cursor event that can hand context back to the
      // agent (additional_context). Shell tools sweep here — afterFileEdit
      // never fires for a shell edit. An edit tool's own path was already
      // committed by cursor-edit; the second microCommit finds nothing staged
      // and reports {}, which is the harmless no-op it looks like.
      const c = raw as CursorStdin
      return modePostToolUse(
        {
          ...cursorCommon(c),
          ...(typeof c.tool_name === 'string' ? { tool_name: c.tool_name } : {}),
          ...(cursorToolInput(c.tool_input) !== undefined ? { tool_input: cursorToolInput(c.tool_input) } : {}),
        },
        'cursor',
      )
    }
    case 'cursor-prompt': {
      // beforeSubmitPrompt: intent capture only; {continue: true} is implicit in
      // silence, and this hook never blocks a human's words.
      const c = raw as CursorStdin
      return modeUserPromptSubmit({
        ...cursorCommon(c),
        ...(typeof c.prompt === 'string' ? { prompt: c.prompt } : {}),
      })
    }
    case 'cursor-stop': {
      // stop: {status, loop_count}. loop_count > 0 plays the role of Claude's
      // stop_hook_active — the hub delivers as context, never as another block,
      // once a boundary has already been held open.
      const c = raw as CursorStdin
      return modeStop(
        {
          ...cursorCommon(c),
          ...(typeof c.loop_count === 'number' && c.loop_count > 0 ? { stop_hook_active: true } : {}),
        },
        'cursor',
      )
    }
    case 'cursor-session-end':
      return modeSessionEnd({ ...cursorCommon(raw as CursorStdin) })
    default:
      process.exit(0)
  }
}

// This module is the hook bundle's ENTRYPOINT: the dispatch above runs at
// evaluation, and dist/hook.mjs is only ever invoked as `node hook.mjs <mode>`.
// `switchboard watch` (watch.ts) imports the exported functions the modes are
// built from, and an importer must not trigger the dispatch — under the CLI's
// argv the switch would answer 'watch' by exiting the whole process. The
// importer states itself through this global before the import happens; a
// global rather than an env var, because spawnDetachedHook hands
// {...process.env} to every child and the daemons those spawns start (heartbeat,
// bg-sync) must still dispatch normally.
if (!('__switchboardHookmainAsLibrary' in globalThis)) main().catch(() => process.exit(0))
