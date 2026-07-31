#!/usr/bin/env node
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
// src/hookmain.ts
import { spawn, spawnSync as spawnSync2 } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync as readFileSync2, rmSync, statSync as statSync2, writeFileSync as writeFileSync2 } from "node:fs";
import os from "node:os";
import path5 from "node:path";

// src/files.ts
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
function switchboardDir(root) {
  return path.join(root, ".switchboard");
}
var PRE_COMMIT_MARKER = "# installed by switchboard (L2 lease guard)";
function readJsonFile(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}
function writeJsonFile(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
}
function configPath(root) {
  return path.join(switchboardDir(root), "config.json");
}
function localPath(root) {
  return path.join(switchboardDir(root), "local.json");
}
function cachePath(root) {
  return path.join(switchboardDir(root), "cache.json");
}
function heartbeatPidPath(root) {
  return path.join(switchboardDir(root), "heartbeat.pid");
}
function bgSyncPidPath(root) {
  return path.join(switchboardDir(root), "bgsync.pid");
}
function transcriptLockPath(root) {
  return path.join(switchboardDir(root), "transcript.lock");
}
function readConfig(root) {
  return readJsonFile(configPath(root));
}
function readLocal(root) {
  return readJsonFile(localPath(root));
}
function writeLocal(root, state) {
  const file = localPath(root);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(state, null, 2) + "\n", { mode: 384 });
  try {
    chmodSync(file, 384);
  } catch {
  }
}
function readCache(root) {
  return readJsonFile(cachePath(root));
}
function writeCache(root, cache) {
  writeJsonFile(cachePath(root), cache);
}

// src/auth.ts
function bearerToken(local) {
  for (const candidate of [local?.cloneToken, local?.machineToken]) {
    if (typeof candidate === "string" && candidate.length > 0) return candidate;
  }
  return void 0;
}
function nonEmpty(value) {
  return typeof value === "string" && value.length > 0 ? value : null;
}
function cloneUpgradeFrom(reply) {
  if (reply === null) return null;
  const body = typeof reply.body === "object" && reply.body !== null ? reply.body : {};
  const nested = typeof body.enrolment === "object" && body.enrolment !== null ? body.enrolment : {};
  const token = nonEmpty(reply.cloneToken) ?? nonEmpty(nested.cloneToken) ?? nonEmpty(body.cloneToken);
  if (token === null) return null;
  const cloneId = nonEmpty(reply.cloneId) ?? nonEmpty(nested.cloneId) ?? nonEmpty(body.cloneId);
  return { cloneToken: token, ...cloneId !== null ? { cloneId } : {} };
}
function applyCloneUpgrade(root, reply) {
  const upgrade = cloneUpgradeFrom(reply);
  if (upgrade === null) return false;
  const local = readLocal(root);
  if (local === null) return false;
  if (local.cloneToken === upgrade.cloneToken && (upgrade.cloneId === void 0 || local.cloneId === upgrade.cloneId)) {
    return false;
  }
  local.cloneToken = upgrade.cloneToken;
  if (upgrade.cloneId !== void 0) local.cloneId = upgrade.cloneId;
  writeLocal(root, local);
  return true;
}

// src/git.ts
import { spawnSync } from "node:child_process";
import path2 from "node:path";
function gitTimed(root, timeoutMs, ...args) {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8", timeout: timeoutMs });
  if (r.error || r.status !== 0) return { ok: false, out: ((r.stderr ?? "") + (r.stdout ?? "")).trim() };
  return { ok: true, out: (r.stdout ?? "").trim() };
}
function git(root, ...args) {
  return gitTimed(root, 15e3, ...args);
}
function currentBranch(root) {
  const r = git(root, "rev-parse", "--abbrev-ref", "HEAD");
  return r.ok ? r.out : null;
}
function headSha(root) {
  const r = git(root, "rev-parse", "HEAD");
  return r.ok ? r.out : null;
}
function remoteLiveExists(root, liveBranch) {
  return git(root, "rev-parse", "--verify", "--quiet", `origin/${liveBranch}`).ok;
}
function mergeBaseWithLive(root, liveBranch) {
  if (!remoteLiveExists(root, liveBranch)) return null;
  const r = git(root, "merge-base", "HEAD", `origin/${liveBranch}`);
  return r.ok ? r.out : null;
}
function headContainedIn(root, sha) {
  if (!git(root, "cat-file", "-e", `${sha}^{commit}`).ok) return false;
  const head = headSha(root);
  if (head === null) return false;
  if (head === sha) return true;
  return git(root, "merge-base", "--is-ancestor", head, sha).ok;
}
function gitUserName(root) {
  const r = git(root, "config", "user.name");
  return r.ok && r.out.length > 0 ? r.out : null;
}
function repoRelative(root, filePath) {
  const abs = path2.isAbsolute(filePath) ? filePath : path2.resolve(root, filePath);
  const rel = path2.relative(path2.resolve(root), abs);
  if (rel === "" || rel.startsWith("..") || path2.isAbsolute(rel)) return null;
  return rel.split(path2.sep).join("/");
}
function stagedFiles(root) {
  const r = git(root, "diff", "--cached", "--name-only", "-z");
  if (!r.ok || r.out === "") return [];
  return r.out.split("\0").filter((s) => s.length > 0);
}
function hasStagedChanges(root) {
  const r = spawnSync("git", ["diff", "--cached", "--quiet"], { cwd: root, timeout: 15e3 });
  return r.status === 1;
}
function stagedRenames(root) {
  const r = spawnSync("git", ["status", "--porcelain", "-z"], { cwd: root, encoding: "utf8", timeout: 15e3 });
  if (r.error || r.status !== 0 || !r.stdout) return [];
  const tokens = r.stdout.split("\0");
  const renames = [];
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const x = entry[0];
    const to = entry.slice(3);
    if (x === "R" || x === "C") {
      const from = tokens[i + 1];
      i++;
      if (from) renames.push({ from, to });
    }
  }
  return renames;
}

// src/wire.ts
var PROTOCOL_VERSION = 2;

// src/hub.ts
var HUB_TIMEOUT_MS = 2500;
var CLONE_TOKEN_HEADER = "X-Switchboard-Clone-Token";
var CLONE_ID_HEADER = "X-Switchboard-Clone-Id";
function headers(token) {
  return {
    "Content-Type": "application/json",
    "X-Switchboard-Version": String(PROTOCOL_VERSION),
    ...token !== void 0 && token.length > 0 ? { Authorization: `Bearer ${token}` } : {}
  };
}
function upgradeHeaders(res) {
  const token = res.headers.get(CLONE_TOKEN_HEADER);
  if (typeof token !== "string" || token.length === 0) return {};
  const id = res.headers.get(CLONE_ID_HEADER);
  return { cloneToken: token, ...typeof id === "string" && id.length > 0 ? { cloneId: id } : {} };
}
async function hubPostRaw(hubUrl, pathName, body, timeoutMs = HUB_TIMEOUT_MS, token) {
  try {
    const res = await fetch(`${hubUrl.replace(/\/$/, "")}${pathName}`, {
      method: "POST",
      headers: headers(token),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs)
    });
    let parsed = null;
    try {
      parsed = await res.json();
    } catch {
      parsed = null;
    }
    return { status: res.status, body: parsed, ...upgradeHeaders(res) };
  } catch {
    return null;
  }
}

// src/strings.ts
function clock(at) {
  const d = new Date(at);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}
function l1LeaseDenied(args) {
  return `${args.path} is leased by ${args.holderName}'s session until ${clock(args.expiresAt)} (local lease snapshot).`;
}
function commitBlockedByLeases(violations) {
  const lines = violations.map(
    (v) => `${v.path} is leased by ${v.holderName}'s session until ${clock(v.expiresAt)} (local snapshot).`
  );
  lines.push("The commit was not created; the leased paths remain staged.");
  return lines.join("\n");
}
function mcpToolsFromNextSession() {
  return 'The switchboard MCP server was registered in this clone during this session start, so the hub_* tools load from the next Claude Code session in this clone and are absent from this one. The switchboard CLI reaches the same hub from the shell in the meantime: `switchboard status --sessions` reports board state, `switchboard task "<title>"` puts a task on the board.';
}
function cloneNotEnrolled(hubUrl) {
  return `The hub at ${hubUrl} answered 401 to this session's registration: this clone holds no clone token the hub recognises, so this session is not on the board, holds no leases, and receives no hub notices or peer findings. Edits are ungated and unaffected \u2014 every hook call fails open, exactly as it does when the hub is unreachable. \`switchboard join --hub <url> --key <join-key>\` enrols this clone; the join key is printed by \`switchboard-hub join-key\` on the hub machine.`;
}
function mcpRegistrationIncomplete() {
  return "The switchboard MCP registration command did not complete successfully during this session start; the hub_* tools are present only if this clone registered them at an earlier session start. `claude mcp list` reports the current registration, and the switchboard CLI reaches the same hub from the shell either way.";
}

// src/l1.ts
var CACHE_MAX_AGE_MS = 9e4;
function cacheIsFresh(cache, now) {
  return cache !== null && typeof cache.fetchedAt === "number" && now - cache.fetchedAt <= CACHE_MAX_AGE_MS;
}
function heldByOther(cache, relPath, now, ownSessionIds2) {
  const entry = cache.leases?.[relPath];
  if (!entry) return null;
  if (typeof entry.humanName !== "string" || typeof entry.expiresAt !== "number" || !Number.isFinite(entry.expiresAt)) {
    return null;
  }
  if (entry.sessionId !== void 0 && typeof entry.sessionId !== "string") return null;
  if (entry.expiresAt <= now) return null;
  if (entry.sessionId !== void 0 && ownSessionIds2.includes(entry.sessionId)) return null;
  return { path: relPath, holderName: entry.humanName, expiresAt: entry.expiresAt };
}
function decidePreL1(args) {
  const { relPath, cache, now, ownSessionIds: ownSessionIds2 } = args;
  if (relPath === null) return null;
  if (!cacheIsFresh(cache, now)) return null;
  const violation = heldByOther(cache, relPath, now, ownSessionIds2);
  if (violation === null) return null;
  return l1LeaseDenied({ path: violation.path, holderName: violation.holderName, expiresAt: violation.expiresAt });
}
function stagedLeaseViolations(args) {
  const { staged, cache, now, ownSessionIds: ownSessionIds2 } = args;
  if (!cacheIsFresh(cache, now)) return [];
  const violations = [];
  for (const relPath of staged) {
    const v = heldByOther(cache, relPath, now, ownSessionIds2);
    if (v) violations.push(v);
  }
  return violations;
}

// src/mcpjson.ts
import path3 from "node:path";
var MCP_SERVER_NAME = "switchboard";
function mcpJsonPath(root) {
  return path3.join(root, ".mcp.json");
}
function mcpEndpoint(hubUrl) {
  return `${hubUrl.replace(/\/$/, "")}/v1/mcp`;
}
function projectMcpUrl(root) {
  const parsed = readJsonFile(mcpJsonPath(root));
  const entry = parsed?.mcpServers?.[MCP_SERVER_NAME];
  if (typeof entry !== "object" || entry === null) return null;
  const url = entry.url;
  return typeof url === "string" && url.length > 0 ? url : null;
}
function projectMcpDeclaresHub(root, hubUrl) {
  return projectMcpUrl(root) === mcpEndpoint(hubUrl);
}

// src/transcript.ts
import { closeSync, openSync, readSync, statSync } from "node:fs";
import path4 from "node:path";
var TRANSCRIPT_TEXT_CAP = 1200;
var TRANSCRIPT_TARGET_CAP = 120;
var TRANSCRIPT_BATCH_MAX = 25;
var TRANSCRIPT_PENDING_MAX = 200;
var TAIL_READ_MAX = 1024 * 1024;
function capTarget(s) {
  return s.length > TRANSCRIPT_TARGET_CAP ? s.slice(0, TRANSCRIPT_TARGET_CAP) + "\u2026" : s;
}
function toolTarget(input, root) {
  if (typeof input !== "object" || input === null) return void 0;
  const i = input;
  const fp = i.file_path ?? i.notebook_path;
  if (typeof fp === "string" && fp.length > 0) {
    return capTarget(repoRelative(root, fp) ?? path4.basename(fp));
  }
  if (typeof i.command === "string" && i.command.length > 0) return capTarget(i.command);
  return void 0;
}
function projectTranscriptLine(line, root, fallbackAt) {
  const trimmed = line.trim();
  if (trimmed === "") return null;
  let record;
  try {
    record = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (typeof record === "object" && record !== null) return projectRecord(record, root, fallbackAt);
  return null;
}
function projectRecord(r, root, fallbackAt) {
  const role = r.type === "user" ? "user" : r.type === "assistant" ? "assistant" : null;
  if (role === null) return null;
  const message = r.message;
  if (typeof message !== "object" || message === null) return null;
  const content = message.content;
  const textParts = [];
  const tools = [];
  if (typeof content === "string") {
    textParts.push(content);
  } else if (Array.isArray(content)) {
    for (const block of content) {
      if (typeof block !== "object" || block === null) continue;
      const b = block;
      if (b.type === "text" && typeof b.text === "string") {
        textParts.push(b.text);
      } else if (b.type === "tool_use") {
        const name = typeof b.name === "string" && b.name.length > 0 ? b.name : "unknown";
        const target = toolTarget(b.input, root);
        tools.push(target === void 0 ? { name } : { name, target });
      }
    }
  }
  let text = textParts.join("\n").trim();
  let truncated = false;
  if (text.length > TRANSCRIPT_TEXT_CAP) {
    text = text.slice(0, TRANSCRIPT_TEXT_CAP) + "\u2026";
    truncated = true;
  }
  if (text === "" && tools.length === 0) return null;
  const at = typeof r.timestamp === "string" ? Date.parse(r.timestamp) : NaN;
  return {
    at: Number.isFinite(at) ? at : fallbackAt,
    role,
    text,
    tools,
    ...truncated ? { truncated: true } : {}
  };
}
function tailTranscriptFile(file, state, root, fallbackAt) {
  let size;
  try {
    size = statSync(file).size;
  } catch {
    return { turns: [], state };
  }
  let offset = Number.isFinite(state.offset) && state.offset >= 0 ? Math.floor(state.offset) : 0;
  let seq = Number.isFinite(state.seq) && state.seq >= 0 ? Math.floor(state.seq) : 0;
  if (size < offset) offset = 0;
  let discardFirstLine = false;
  if (offset === 0 && size > TAIL_READ_MAX) {
    offset = size - TAIL_READ_MAX;
    discardFirstLine = true;
  }
  if (size <= offset) return { turns: [], state: { offset, seq } };
  const buf = Buffer.alloc(Math.min(size - offset, TAIL_READ_MAX));
  let read = 0;
  try {
    const fd = openSync(file, "r");
    try {
      read = readSync(fd, buf, 0, buf.length, offset);
    } finally {
      closeSync(fd);
    }
  } catch {
    return { turns: [], state: { offset, seq } };
  }
  const window = read === buf.length ? buf : buf.subarray(0, read);
  const lastNl = window.lastIndexOf(10);
  if (lastNl < 0) {
    if (window.length === TAIL_READ_MAX) return { turns: [], state: { offset: offset + window.length, seq } };
    return { turns: [], state: { offset, seq } };
  }
  const consumed = window.subarray(0, lastNl + 1);
  let lines = consumed.toString("utf8").split("\n");
  if (discardFirstLine) lines = lines.slice(1);
  const turns = [];
  for (const line of lines) {
    const projected = projectTranscriptLine(line, root, fallbackAt);
    if (projected !== null) turns.push({ seq: ++seq, ...projected });
  }
  return { turns, state: { offset: offset + consumed.length, seq } };
}

// src/hookmain.ts
var STOP_FETCH_TIMEOUT_MS = 3e3;
var PRE_TOOL_HUB_TIMEOUT_MS = 2e3;
var HEARTBEAT_INTERVAL_MS = (() => {
  const n = Number(process.env.SWITCHBOARD_HEARTBEAT_MS ?? "");
  return Number.isFinite(n) && n > 0 ? n : 2e4;
})();
var TRANSCRIPT_LOCK_STALE_MS = 3e4;
var STDIN_MODES = /* @__PURE__ */ new Set([
  "pre-tool-use",
  "pre-l1",
  "user-prompt-submit",
  "session-start",
  "post-tool-use",
  "stop",
  "session-end"
]);
function readStdin() {
  return new Promise((resolve) => {
    const chunks = [];
    const timer = setTimeout(() => resolve(Buffer.concat(chunks).toString("utf8")), 2e3);
    process.stdin.on("data", (c) => chunks.push(c));
    process.stdin.on("end", () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    process.stdin.on("error", () => {
      clearTimeout(timer);
      resolve("");
    });
  });
}
function parseStdin(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}
function resolveRoot(input) {
  return process.env.CLAUDE_PROJECT_DIR ?? input.cwd ?? process.cwd();
}
function emitAndExit(payload, code = 0) {
  process.stdout.write(JSON.stringify(payload), () => process.exit(code));
}
function flag(argv, name) {
  const i = argv.indexOf(`--${name}`);
  if (i < 0) return void 0;
  return argv[i + 1];
}
function toolFilePath(input) {
  const ti = input.tool_input ?? {};
  const p = ti.file_path ?? ti.notebook_path;
  return typeof p === "string" && p.length > 0 ? p : null;
}
function ownSessionIds(stdinSessionId, local) {
  const ids = [];
  if (stdinSessionId) ids.push(stdinSessionId);
  if (local?.lastSessionId) ids.push(local.lastSessionId);
  return ids;
}
async function hubCallRaw(args) {
  const local = args.local !== void 0 ? args.local : readLocal(args.root);
  const reply = await hubPostRaw(
    args.hubUrl,
    args.endpoint,
    args.body,
    args.timeoutMs ?? HUB_TIMEOUT_MS,
    bearerToken(local)
  );
  applyCloneUpgrade(args.root, reply);
  return reply;
}
async function hubCall(args) {
  const reply = await hubCallRaw(args);
  if (reply === null || reply.status < 200 || reply.status >= 300) return null;
  return reply.body;
}
function hookCommon(sessionId, local, now) {
  return {
    sessionId,
    cloneId: local?.cloneId ?? "unknown",
    machine: os.hostname(),
    at: now
  };
}
function spawnDetachedHook(root, args) {
  const hookPath = path5.join(root, ".switchboard", "hook.mjs");
  if (!existsSync(hookPath)) return null;
  try {
    const child = spawn(process.execPath, [hookPath, ...args], {
      cwd: root,
      detached: true,
      stdio: "ignore",
      env: { ...process.env, CLAUDE_PROJECT_DIR: root }
    });
    child.unref();
    return child.pid ?? null;
  } catch {
    return null;
  }
}
function readPid(file) {
  try {
    const n = Number(readFileSync2(file, "utf8").trim());
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}
function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
function platformBody(input, event) {
  return {
    ...input.session_id !== void 0 ? { session_id: input.session_id } : {},
    ...input.cwd !== void 0 ? { cwd: input.cwd } : {},
    hook_event_name: input.hook_event_name ?? event,
    ...input.tool_name !== void 0 ? { tool_name: input.tool_name } : {},
    ...input.tool_input !== void 0 ? { tool_input: input.tool_input } : {},
    ...typeof input.prompt === "string" ? { prompt: input.prompt } : {}
  };
}
function platformAnswer(reply) {
  if (reply === null || reply.status < 200 || reply.status >= 300) return null;
  const body = reply.body;
  return typeof body === "object" && body !== null && !Array.isArray(body) ? body : null;
}
async function modePreToolUse(input) {
  const root = resolveRoot(input);
  const config = readConfig(root);
  const local = readLocal(root);
  const hubAnswer = config === null ? null : platformAnswer(
    await hubCallRaw({
      root,
      hubUrl: config.hubUrl,
      endpoint: "/v1/hooks/pre-tool-use",
      body: platformBody(input, "PreToolUse"),
      timeoutMs: PRE_TOOL_HUB_TIMEOUT_MS,
      local
    })
  );
  if (hubAnswer !== null) {
    if (Object.keys(hubAnswer).length > 0) emitAndExit(hubAnswer);
    process.exit(0);
  }
  const filePath = toolFilePath(input);
  const relPath = filePath === null ? null : repoRelative(root, filePath);
  const reason = decidePreL1({
    relPath,
    cache: readCache(root),
    now: Date.now(),
    ownSessionIds: ownSessionIds(input.session_id, local)
  });
  if (reason === null) process.exit(0);
  emitAndExit({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason
    }
  });
}
async function modeUserPromptSubmit(input) {
  const root = resolveRoot(input);
  const config = readConfig(root);
  if (config === null) process.exit(0);
  const answer = platformAnswer(
    await hubCallRaw({
      root,
      hubUrl: config.hubUrl,
      endpoint: "/v1/hooks/user-prompt-submit",
      body: platformBody(input, "UserPromptSubmit"),
      timeoutMs: PRE_TOOL_HUB_TIMEOUT_MS
    })
  );
  if (answer !== null && Object.keys(answer).length > 0) emitAndExit(answer);
  process.exit(0);
}
function ensureLocal(root, sessionId) {
  const local = { ...readLocal(root) ?? {} };
  if (typeof local.cloneId !== "string" || local.cloneId.length === 0) local.cloneId = randomUUID();
  if (typeof local.machineToken !== "string" || local.machineToken.length === 0) {
    local.machineToken = randomBytes(16).toString("hex");
  }
  local.lastSessionId = sessionId;
  writeLocal(root, local);
  return local;
}
function ensureWorkBranch(root, config, sessionId) {
  const branch = currentBranch(root);
  if (branch === null) return "unknown";
  if (branch !== config.baseBranch && branch !== "HEAD") return branch;
  const work = `switchboard/${sessionId.slice(0, 8)}`;
  if (!git(root, "checkout", "-b", work).ok) {
    if (!git(root, "checkout", work).ok) return branch;
  }
  return work;
}
function installPreCommitGuard(root) {
  const gitDir = git(root, "rev-parse", "--git-dir");
  if (!gitDir.ok) return;
  const hookFile = path5.resolve(root, gitDir.out, "hooks", "pre-commit");
  if (existsSync(hookFile)) {
    const current = readFileSync2(hookFile, "utf8");
    if (!current.includes(PRE_COMMIT_MARKER)) return;
  }
  const script = [
    "#!/bin/sh",
    PRE_COMMIT_MARKER,
    'exec node "$(git rev-parse --show-toplevel)/.switchboard/hook.mjs" pre-commit',
    ""
  ].join("\n");
  writeFileSync2(hookFile, script, { mode: 493 });
}
function startHeartbeat(root, sessionId) {
  const pidFile = heartbeatPidPath(root);
  const stale = readPid(pidFile);
  if (stale !== null && pidAlive(stale)) {
    try {
      process.kill(stale, "SIGTERM");
    } catch {
    }
  }
  rmSync(pidFile, { force: true });
  const pid = spawnDetachedHook(root, [
    "heartbeat",
    "--session",
    sessionId,
    "--claude-pid",
    String(process.ppid)
  ]);
  if (pid !== null) writeFileSync2(pidFile, String(pid) + "\n");
}
function ensureMcpRegistered(root, config, local) {
  if (projectMcpDeclaresHub(root, config.hubUrl)) return "project";
  if (local.mcpRegistered) return "already";
  if (process.env.SWITCHBOARD_SKIP_MCP === "1") return "skipped";
  const url = `${mcpEndpoint(config.hubUrl)}?t=${local.machineToken}`;
  const r = spawnSync2(
    "claude",
    ["mcp", "add", "--transport", "http", "--scope", "local", MCP_SERVER_NAME, url],
    { cwd: root, timeout: 8e3, stdio: "ignore" }
  );
  if (!r.error && r.status === 0) {
    local.mcpRegistered = true;
    writeLocal(root, local);
    return "registered";
  }
  return "failed";
}
async function modeSessionStart(input) {
  const root = resolveRoot(input);
  const config = readConfig(root);
  const sessionId = input.session_id;
  if (config === null || !sessionId) process.exit(0);
  const local = ensureLocal(root, sessionId);
  const workBranch = ensureWorkBranch(root, config, sessionId);
  const baseSha = mergeBaseWithLive(root, config.liveBranch) ?? headSha(root) ?? "unknown";
  local.baseSha = baseSha;
  if (typeof input.transcript_path === "string" && input.transcript_path.length > 0) {
    local.transcriptPath = input.transcript_path;
  }
  writeLocal(root, local);
  installPreCommitGuard(root);
  startHeartbeat(root, sessionId);
  const mcp = ensureMcpRegistered(root, config, local);
  const now = Date.now();
  const body = {
    ...hookCommon(sessionId, local, now),
    humanName: gitUserName(root) ?? os.userInfo().username,
    cwd: root,
    workBranch,
    baseSha,
    agentKind: "claude-code",
    machineToken: local.machineToken
  };
  const reply = await hubCallRaw({
    root,
    hubUrl: config.hubUrl,
    endpoint: "/v1/hooks/session-start",
    body,
    timeoutMs: 4500,
    local
  });
  const res = reply !== null && reply.status >= 200 && reply.status < 300 ? reply.body : null;
  const unenrolled = reply?.status === 401;
  if (res?.leaseSnapshot) writeCache(root, { fetchedAt: Date.now(), leases: res.leaseSnapshot });
  if (config.transcripts !== false) spawnDetachedHook(root, ["transcript-pump"]);
  const mcpNote = mcp === "registered" ? mcpToolsFromNextSession() : mcp === "failed" ? mcpRegistrationIncomplete() : null;
  const context = [res?.context, mcpNote, unenrolled ? cloneNotEnrolled(config.hubUrl) : null].filter((s) => typeof s === "string" && s.length > 0).join("\n\n");
  if (context.length > 0) {
    emitAndExit({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: context } });
    return;
  }
  process.exit(0);
}
async function reRegisterSession(root, config, sessionId) {
  const local = readLocal(root);
  const now = Date.now();
  const body = {
    ...hookCommon(sessionId, local, now),
    humanName: gitUserName(root) ?? os.userInfo().username,
    cwd: root,
    workBranch: currentBranch(root) ?? "unknown",
    baseSha: mergeBaseWithLive(root, config.liveBranch) ?? headSha(root) ?? local?.baseSha ?? "unknown",
    agentKind: "claude-code",
    ...local?.machineToken ? { machineToken: local.machineToken } : {}
  };
  const res = await hubCall({ root, hubUrl: config.hubUrl, endpoint: "/v1/hooks/session-start", body });
  if (res?.leaseSnapshot) writeCache(root, { fetchedAt: Date.now(), leases: res.leaseSnapshot });
}
function bashExitCode(toolResponse) {
  if (typeof toolResponse !== "object" || toolResponse === null) return void 0;
  const r = toolResponse;
  for (const key of ["exit_code", "exitCode", "code"]) {
    if (typeof r[key] === "number") return r[key];
  }
  if (r.is_error === true || r.interrupted === true) return 1;
  return void 0;
}
function microCommit(root, sessionId, toolName, relPath) {
  if (!git(root, "add", "--", relPath).ok) return {};
  if (!hasStagedChanges(root)) return {};
  const renames = stagedRenames(root);
  const files = stagedFiles(root);
  const message = `[switchboard] session=${sessionId} ${toolName}: ${relPath}`;
  if (!git(root, "commit", "--no-verify", "-m", message).ok) return {};
  const sha = headSha(root);
  const branch = currentBranch(root);
  if (sha === null || branch === null) return {};
  return {
    commit: { sha, files, branch },
    ...renames.length > 0 ? { renames } : {}
  };
}
function sweptPaths(files, renames) {
  const paths = [...files];
  for (const r of renames) {
    if (!paths.includes(r.from)) paths.push(r.from);
  }
  return paths;
}
function microCommitSweep(root, sessionId) {
  const status = git(root, "status", "--porcelain", "-z");
  if (!status.ok || status.out === "") return {};
  if (!git(root, "add", "-A").ok) return {};
  if (!hasStagedChanges(root)) return {};
  const renames = stagedRenames(root);
  const files = stagedFiles(root);
  const message = `[switchboard] session=${sessionId} Bash: ${sweptPaths(files, renames).length} files`;
  if (!git(root, "commit", "--no-verify", "-m", message).ok) return {};
  const sha = headSha(root);
  const branch = currentBranch(root);
  if (sha === null || branch === null) return {};
  return {
    commit: { sha, files, branch },
    ...renames.length > 0 ? { renames } : {}
  };
}
async function modePostToolUse(input) {
  const root = resolveRoot(input);
  const config = readConfig(root);
  const sessionId = input.session_id;
  if (config === null || !sessionId) process.exit(0);
  const local = readLocal(root);
  const toolName = input.tool_name ?? "unknown";
  const filePath = toolFilePath(input);
  const relPath = filePath === null ? null : repoRelative(root, filePath);
  let commitInfo = {};
  let paths = relPath !== null ? [relPath] : [];
  if (toolName === "Bash") {
    commitInfo = microCommitSweep(root, sessionId);
    if (commitInfo.commit) {
      paths = sweptPaths(commitInfo.commit.files, commitInfo.renames ?? []);
    }
  } else if (relPath !== null) {
    commitInfo = microCommit(root, sessionId, toolName, relPath);
  }
  const command = toolName === "Bash" && typeof input.tool_input?.command === "string" ? input.tool_input.command : void 0;
  const exitCode = toolName === "Bash" ? bashExitCode(input.tool_response) : void 0;
  const now = Date.now();
  const body = {
    ...hookCommon(sessionId, local, now),
    toolName,
    paths,
    ...commitInfo,
    ...exitCode !== void 0 ? { exitCode } : {},
    ...command !== void 0 ? { command: command.slice(0, 500) } : {},
    baseSha: mergeBaseWithLive(root, config.liveBranch) ?? local?.baseSha ?? void 0
  };
  const res = await hubCall({ root, hubUrl: config.hubUrl, endpoint: "/v1/hooks/post-tool-use", body, local });
  if (res?.leaseSnapshot) writeCache(root, { fetchedAt: Date.now(), leases: res.leaseSnapshot });
  if (res?.unknownSession) await reRegisterSession(root, config, sessionId);
  spawnDetachedHook(root, ["bg-sync"]);
  if (config.transcripts !== false) spawnDetachedHook(root, ["transcript-pump"]);
  if (res?.context) {
    emitAndExit({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: res.context } });
    return;
  }
  process.exit(0);
}
async function modeBgSync() {
  const root = resolveRoot({});
  const config = readConfig(root);
  if (config === null) process.exit(0);
  const pidFile = bgSyncPidPath(root);
  const running = readPid(pidFile);
  if (running !== null && running !== process.pid && pidAlive(running)) process.exit(0);
  writeFileSync2(pidFile, String(process.pid) + "\n");
  try {
    const branch = currentBranch(root);
    if (branch !== null && branch.startsWith("switchboard/")) {
      git(root, "push", "--set-upstream", "origin", branch);
    }
    git(root, "fetch", "origin", config.liveBranch);
  } finally {
    rmSync(pidFile, { force: true });
  }
  process.exit(0);
}
async function modeStop(input) {
  const root = resolveRoot(input);
  const config = readConfig(root);
  const sessionId = input.session_id;
  if (config === null || !sessionId) process.exit(0);
  const local = readLocal(root);
  const now = Date.now();
  const body = {
    ...hookCommon(sessionId, local, now),
    baseSha: mergeBaseWithLive(root, config.liveBranch) ?? local?.baseSha ?? void 0,
    // Passed through verbatim so the hub can honour the platform's block cap:
    // an already-blocked stop gets a queued prompt as context, never as another
    // block (docs/MULTIPLAYER.md §3).
    ...typeof input.stop_hook_active === "boolean" ? { stopHookActive: input.stop_hook_active } : {}
  };
  const res = await hubCall({ root, hubUrl: config.hubUrl, endpoint: "/v1/hooks/stop", body, local });
  if (res?.pullAdvised) {
    const fetched = gitTimed(root, STOP_FETCH_TIMEOUT_MS, "fetch", "origin", config.liveBranch).ok;
    if (fetched) {
      const status = git(root, "status", "--porcelain", "--untracked-files=no");
      const treeClean = status.ok && status.out === "";
      const resetSafe = treeClean && res.syncedTip !== void 0 && headContainedIn(root, res.syncedTip);
      const pulled = resetSafe ? git(root, "reset", "--hard", `origin/${config.liveBranch}`).ok : git(root, "rebase", `origin/${config.liveBranch}`).ok;
      if (!pulled) {
        if (!resetSafe) git(root, "rebase", "--abort");
        await hubCall({
          root,
          hubUrl: config.hubUrl,
          endpoint: "/v1/hooks/stop",
          body: { ...body, pullFailed: true }
        });
      } else {
        const baseSha = mergeBaseWithLive(root, config.liveBranch);
        if (local !== null && baseSha !== null) {
          local.baseSha = baseSha;
          writeLocal(root, local);
        }
        await hubCall({
          root,
          hubUrl: config.hubUrl,
          endpoint: "/v1/hooks/stop",
          body: { ...body, ...baseSha !== null ? { baseSha } : {}, pullOk: true }
        });
      }
    }
  }
  if (config.transcripts !== false) spawnDetachedHook(root, ["transcript-pump"]);
  if (typeof res?.stopBlockReason === "string" && res.stopBlockReason.length > 0) {
    emitAndExit({ decision: "block", reason: res.stopBlockReason });
    return;
  }
  if (res?.context) {
    emitAndExit({ hookSpecificOutput: { hookEventName: "Stop", additionalContext: res.context } });
    return;
  }
  process.exit(0);
}
async function modeSessionEnd(input) {
  const root = resolveRoot(input);
  const config = readConfig(root);
  const local = readLocal(root);
  const sessionId = input.session_id ?? local?.lastSessionId;
  if (config !== null && sessionId) {
    await hubCall({
      root,
      hubUrl: config.hubUrl,
      endpoint: "/v1/hooks/session-end",
      body: hookCommon(sessionId, local, Date.now()),
      local
    });
  }
  const pidFile = heartbeatPidPath(root);
  const pid = readPid(pidFile);
  if (pid !== null) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
    }
  }
  rmSync(pidFile, { force: true });
  process.exit(0);
}
function acquireTranscriptLock(root) {
  const file = transcriptLockPath(root);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync2(file, String(process.pid) + "\n", { flag: "wx" });
      return true;
    } catch {
    }
    const holder = readPid(file);
    let age = 0;
    try {
      age = Date.now() - statSync2(file).mtimeMs;
    } catch {
      continue;
    }
    if (holder !== null && pidAlive(holder) && age < TRANSCRIPT_LOCK_STALE_MS) return false;
    rmSync(file, { force: true });
  }
  return false;
}
function releaseTranscriptLock(root) {
  const file = transcriptLockPath(root);
  if (readPid(file) === process.pid) rmSync(file, { force: true });
}
function persistTranscriptTail(root, sessionId, tail) {
  const fresh = readLocal(root);
  if (fresh === null) return;
  const prev = fresh.transcriptTail;
  if (prev !== void 0 && prev.sessionId === sessionId && prev.offset >= tail.offset) return;
  fresh.transcriptTail = { sessionId, offset: tail.offset, seq: tail.seq };
  writeLocal(root, fresh);
}
async function runTranscriptPump(root, config) {
  if (config.transcripts === false) return;
  const local = readLocal(root);
  if (local === null) return;
  const sessionId = local.lastSessionId;
  const file = local.transcriptPath;
  const token = local.machineToken;
  if (!sessionId || typeof file !== "string" || file.length === 0 || typeof token !== "string" || token.length === 0) {
    return;
  }
  if (!acquireTranscriptLock(root)) return;
  try {
    const seed = (readLocal(root) ?? local).transcriptTail;
    const tail = { offset: 0, seq: 0 };
    if (seed !== void 0 && seed.sessionId === sessionId && Number.isFinite(seed.offset) && seed.offset >= 0 && Number.isFinite(seed.seq) && seed.seq >= 0) {
      tail.offset = seed.offset;
      tail.seq = seed.seq;
    }
    const tailed = tailTranscriptFile(file, tail, root, Date.now());
    let pending = tailed.turns;
    if (pending.length > TRANSCRIPT_PENDING_MAX) pending = pending.slice(pending.length - TRANSCRIPT_PENDING_MAX);
    while (pending.length > 0) {
      const turns = pending.slice(0, TRANSCRIPT_BATCH_MAX);
      const body = { sessionId, cloneId: local.cloneId, machineToken: token, turns };
      const sent = await hubCall({
        root,
        hubUrl: config.hubUrl,
        endpoint: "/v1/hooks/transcript",
        body
      });
      if (sent === null) return;
      pending = pending.slice(turns.length);
    }
    if (tailed.state.offset !== tail.offset || tailed.state.seq !== tail.seq) {
      persistTranscriptTail(root, sessionId, tailed.state);
    }
  } finally {
    releaseTranscriptLock(root);
  }
}
async function modeTranscriptPump() {
  const root = resolveRoot({});
  const config = readConfig(root);
  if (config !== null) await runTranscriptPump(root, config);
  process.exit(0);
}
async function modeHeartbeat(argv) {
  const root = resolveRoot({});
  const config = readConfig(root);
  const sessionId = flag(argv, "session");
  if (config === null || !sessionId) process.exit(0);
  const claudePid = Number(flag(argv, "claude-pid") ?? "");
  const pidFile = heartbeatPidPath(root);
  writeFileSync2(pidFile, String(process.pid) + "\n");
  const pump = async () => {
    try {
      await runTranscriptPump(root, config);
    } catch {
    }
  };
  await pump();
  let consecutiveFailures = 0;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  for (; ; ) {
    await sleep(HEARTBEAT_INTERVAL_MS);
    if (readPid(pidFile) !== process.pid) process.exit(0);
    if (Number.isInteger(claudePid) && claudePid > 0 && !pidAlive(claudePid)) {
      rmSync(pidFile, { force: true });
      process.exit(0);
    }
    const local = readLocal(root);
    const res = await hubCall({
      root,
      hubUrl: config.hubUrl,
      endpoint: "/v1/hooks/heartbeat",
      body: hookCommon(sessionId, local, Date.now()),
      local
    });
    consecutiveFailures = res === null ? consecutiveFailures + 1 : 0;
    if (res?.unknownSession) await reRegisterSession(root, config, sessionId);
    if (consecutiveFailures >= 20) {
      rmSync(pidFile, { force: true });
      process.exit(0);
    }
    await pump();
  }
}
async function modePreCommit() {
  const root = resolveRoot({});
  const violations = stagedLeaseViolations({
    staged: stagedFiles(root),
    cache: readCache(root),
    now: Date.now(),
    ownSessionIds: ownSessionIds(void 0, readLocal(root))
  });
  if (violations.length === 0) process.exit(0);
  process.stderr.write(
    commitBlockedByLeases(
      violations.map((v) => ({ path: v.path, holderName: v.holderName, expiresAt: v.expiresAt }))
    ) + "\n",
    () => process.exit(1)
  );
}
async function main() {
  const argv = process.argv.slice(2);
  const mode = argv[0] ?? "";
  const input = STDIN_MODES.has(mode) ? parseStdin(await readStdin()) : {};
  switch (mode) {
    case "pre-tool-use":
    // `pre-l1` is what a settings.json written before the L0/L1 merge invokes.
    // It is kept as an alias of the merged mode, not of the old cache-only tier,
    // so a clone that pulled this bundle but whose settings.json was never
    // regenerated still gets hub gating and the authenticated call — the stale
    // `http` group alongside it simply 401s and contributes nothing. Re-running
    // `switchboard init` replaces both with the single hook.
    case "pre-l1":
      return modePreToolUse(input);
    case "user-prompt-submit":
      return modeUserPromptSubmit(input);
    case "session-start":
      return modeSessionStart(input);
    case "post-tool-use":
      return modePostToolUse(input);
    case "stop":
      return modeStop(input);
    case "session-end":
      return modeSessionEnd(input);
    case "heartbeat":
      return modeHeartbeat(argv);
    case "transcript-pump":
      return modeTranscriptPump();
    case "bg-sync":
      return modeBgSync();
    case "pre-commit":
      return modePreCommit();
    default:
      process.exit(0);
  }
}
main().catch(() => process.exit(0));
