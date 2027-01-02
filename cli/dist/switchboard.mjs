#!/usr/bin/env node
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
var __defProp = Object.defineProperty;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __esm = (fn, res, err) => function __init() {
  if (err) throw err[0];
  try {
    return fn && (res = (0, fn[__getOwnPropNames(fn)[0]])(fn = 0)), res;
  } catch (e) {
    throw err = [e], e;
  }
};
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};

// src/wire.ts
var PROTOCOL_VERSION;
var init_wire = __esm({
  "src/wire.ts"() {
    "use strict";
    PROTOCOL_VERSION = 2;
  }
});

// src/files.ts
import {
  chmodSync,
  constants,
  copyFileSync,
  existsSync as existsSync2,
  mkdirSync,
  readFileSync as readFileSync2,
  renameSync,
  rmSync,
  writeFileSync
} from "node:fs";
import path3 from "node:path";
function switchboardDir(root) {
  return path3.join(root, ".switchboard");
}
function readJsonFile(file) {
  try {
    return JSON.parse(readFileSync2(file, "utf8"));
  } catch {
    return null;
  }
}
function backUp(file, why) {
  let backupFile = `${file}.switchboard-backup`;
  for (let n = 2; ; n++) {
    try {
      copyFileSync(file, backupFile, constants.COPYFILE_EXCL);
      break;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      backupFile = `${file}.${n}.switchboard-backup`;
    }
  }
  try {
    chmodSync(backupFile, 384);
  } catch {
  }
  console.log(`${file} ${why}; the original was saved to ${backupFile} before it was rewritten.`);
}
function readJsonToMerge(file) {
  const existing = readJsonFile(file);
  if (existing === null && existsSync2(file)) backUp(file, "is not parseable JSON");
  return existing;
}
function writeJsonFile(file, value) {
  mkdirSync(path3.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
}
function configPath(root) {
  return path3.join(switchboardDir(root), "config.json");
}
function hookPath(root) {
  return path3.join(switchboardDir(root), "hook.mjs");
}
function localSettingsPath(root) {
  return path3.join(root, ".claude", "settings.local.json");
}
function localPath(root) {
  return path3.join(switchboardDir(root), "local.json");
}
function cachePath(root) {
  return path3.join(switchboardDir(root), "cache.json");
}
function heartbeatPidPath(root) {
  return path3.join(switchboardDir(root), "heartbeat.pid");
}
function bgSyncPidPath(root) {
  return path3.join(switchboardDir(root), "bgsync.pid");
}
function servePidPath(root) {
  return path3.join(switchboardDir(root), "serve.pid");
}
function transcriptLockPath(root) {
  return path3.join(switchboardDir(root), "transcript.lock");
}
function missingSetupFiles(root) {
  const missing = [];
  if (!existsSync2(configPath(root))) missing.push(CONFIG_DISPLAY_PATH);
  if (!existsSync2(hookPath(root))) missing.push(HOOK_DISPLAY_PATH);
  return missing;
}
function readConfigState(root) {
  const file = configPath(root);
  let text;
  try {
    text = readFileSync2(file, "utf8");
  } catch {
    return { kind: "missing" };
  }
  try {
    const parsed = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { kind: "invalid", path: file };
    return { kind: "ok", config: parsed };
  } catch {
    return { kind: "invalid", path: file };
  }
}
function invalidConfigMessage() {
  return `${CONFIG_DISPLAY_PATH} is not valid JSON. Fix the file and try again.`;
}
function readCommittedConfig(root) {
  return readJsonFile(configPath(root));
}
function readConfig(root) {
  const config = readCommittedConfig(root);
  const hubUrl = config === null ? void 0 : readLocal(root)?.hubUrl;
  return config !== null && typeof hubUrl === "string" && hubUrl.length > 0 ? { ...config, hubUrl } : config;
}
function readLocal(root) {
  return readJsonFile(localPath(root));
}
function writeLocal(root, state) {
  const file = localPath(root);
  mkdirSync(path3.dirname(file), { recursive: true });
  writePrivate(file, JSON.stringify(state, null, 2) + "\n");
}
function writePrivate(file, text) {
  const temp = `${file}.${process.pid}.pid`;
  try {
    writeFileSync(temp, text, { mode: 384 });
    renameSync(temp, file);
  } catch {
    rmSync(temp, { force: true });
    writeFileSync(file, text, { mode: 384 });
  }
  try {
    chmodSync(file, 384);
  } catch {
  }
}
function writeLocalSettings(root, value) {
  const file = localSettingsPath(root);
  writeJsonFile(file, value);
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
var PRE_COMMIT_MARKER, CONFIG_DISPLAY_PATH, HOOK_DISPLAY_PATH;
var init_files = __esm({
  "src/files.ts"() {
    "use strict";
    PRE_COMMIT_MARKER = "# installed by switchboard (L2 lease guard)";
    CONFIG_DISPLAY_PATH = ".switchboard/config.json";
    HOOK_DISPLAY_PATH = ".switchboard/hook.mjs";
  }
});

// src/git.ts
import { spawnSync } from "node:child_process";
import path4 from "node:path";
function gitTimed(root, timeoutMs, ...args) {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8", timeout: timeoutMs });
  if (r.error || r.status !== 0) return { ok: false, out: ((r.stderr ?? "") + (r.stdout ?? "")).trim() };
  return { ok: true, out: (r.stdout ?? "").trim() };
}
function git(root, ...args) {
  return gitTimed(root, 15e3, ...args);
}
function gitRaw(root, args, opts = {}) {
  const r = spawnSync("git", args, {
    cwd: root,
    timeout: 15e3,
    maxBuffer: 1024 * 1024 * 1024,
    ...opts.input !== void 0 ? { input: Buffer.from(opts.input, "latin1") } : {},
    ...opts.env !== void 0 ? { env: { ...process.env, ...opts.env } } : {}
  });
  if (r.error || r.status !== 0) return { ok: false, out: `${r.stderr ?? ""}${r.stdout ?? ""}`.trim() };
  return { ok: true, out: r.stdout.toString("latin1") };
}
function currentBranch(root) {
  const r = git(root, "rev-parse", "--abbrev-ref", "HEAD");
  return r.ok ? r.out : null;
}
function headSha(root) {
  const r = git(root, "rev-parse", "HEAD");
  return r.ok ? r.out : null;
}
function headShaAndBranch(root) {
  const r = git(root, "rev-parse", "HEAD", "--abbrev-ref", "HEAD");
  if (!r.ok) return null;
  const [sha, branch] = r.out.split("\n");
  if (!sha || !branch) return null;
  return { sha, branch };
}
function mergeBaseWithLive(root, liveBranch) {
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
function classifyPush(r, enforcedIncludes) {
  if (r.ok) return { state: "pushed", enforcedIncludes, out: r.out };
  return { state: /\[rejected\]/.test(r.out) ? "refused" : "unavailable", enforcedIncludes, out: r.out };
}
function pushSessionBranch(root, branch) {
  const upstream = ["--set-upstream", "origin", branch];
  if (!git(root, "rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`).ok) {
    return classifyPush(git(root, "push", ...upstream), false);
  }
  const guarded = git(root, "push", "--force-with-lease", "--force-if-includes", ...upstream);
  const unknownOption2 = /unknown option|unrecognized option/i.test(guarded.out) && guarded.out.includes("force-if-includes");
  if (!guarded.ok && unknownOption2) {
    return classifyPush(git(root, "push", "--force-with-lease", ...upstream), false);
  }
  return classifyPush(guarded, true);
}
function gitUserName(root) {
  const r = git(root, "config", "user.name");
  return r.ok && r.out.length > 0 ? r.out : null;
}
function repoRelative(root, filePath) {
  const abs = path4.isAbsolute(filePath) ? filePath : path4.resolve(root, filePath);
  const rel = path4.relative(path4.resolve(root), abs);
  if (rel === "" || rel.startsWith("..") || path4.isAbsolute(rel)) return null;
  return rel.split(path4.sep).join("/");
}
function stagedFiles(root) {
  const r = git(root, "diff", "--cached", "--name-only", "-z");
  if (!r.ok || r.out === "") return [];
  return r.out.split("\0").filter((s) => s.length > 0);
}
function stagedChanges(root, leaveOut) {
  const files = [];
  const renames = [];
  const held = [];
  const r = gitRaw(root, ["diff", "--cached", "--name-status", "-z", "--find-renames"]);
  if (!r.ok || r.out === "") return { files, renames, held };
  const text = (raw) => Buffer.from(raw, "latin1").toString("utf8");
  const tokens = r.out.split("\0").filter((s) => s.length > 0);
  for (let i = 0; i < tokens.length; i += 1) {
    const status = tokens[i];
    const isPair = status.startsWith("R") || status.startsWith("C");
    const from = tokens[i + 1];
    if (from === void 0) break;
    if (isPair) {
      const to = tokens[i + 2];
      if (to === void 0) break;
      if (leaveOut(to)) {
        held.push(to);
        if (status.startsWith("R")) files.push(text(from));
      } else {
        renames.push({ from: text(from), to: text(to) });
        files.push(text(to));
      }
      i += 2;
    } else {
      if (status === "A" && leaveOut(from)) held.push(from);
      else files.push(text(from));
      i += 1;
    }
  }
  return { files, renames, held };
}
var init_git = __esm({
  "src/git.ts"() {
    "use strict";
  }
});

// src/hub.ts
import http from "node:http";
function headers(token) {
  return {
    "Content-Type": "application/json",
    "X-Switchboard-Version": String(PROTOCOL_VERSION),
    ...token !== void 0 && token.length > 0 ? { Authorization: `Bearer ${token}` } : {}
  };
}
function headerValue(headers2, name) {
  const raw = headers2[name.toLowerCase()];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === "string" && value.length > 0 ? value : null;
}
function upgradeHeaders(headers2) {
  const token = headerValue(headers2, CLONE_TOKEN_HEADER);
  if (token === null) return {};
  const id = headerValue(headers2, CLONE_ID_HEADER);
  return { cloneToken: token, ...id !== null ? { cloneId: id } : {} };
}
async function postOnce(url, payload, headerBag, timeoutMs) {
  const isTls = url.protocol === "https:";
  const agent = isTls ? (await import("node:https")).default : http;
  return await new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const req = agent.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port === "" ? isTls ? 443 : 80 : Number(url.port),
        path: `${url.pathname}${url.search}`,
        method: "POST",
        headers: { ...headerBag, "Content-Length": String(Buffer.byteLength(payload)) }
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => text += chunk);
        res.on("end", () => done({ status: res.statusCode ?? 0, headers: res.headers, text }));
        res.on("error", () => done(null));
      }
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      done(null);
    });
    req.on("error", () => done(null));
    req.end(payload);
  });
}
async function hubPostRaw(hubUrl, pathName, body, timeoutMs = HUB_TIMEOUT_MS, token) {
  try {
    const url = new URL(`${hubUrl.replace(/\/$/, "")}${pathName}`);
    const reply = await postOnce(url, JSON.stringify(body), headers(token), timeoutMs);
    if (reply === null) return null;
    let parsed = null;
    try {
      parsed = JSON.parse(reply.text);
    } catch {
      parsed = null;
    }
    return { status: reply.status, body: parsed, ...upgradeHeaders(reply.headers) };
  } catch {
    return null;
  }
}
async function hubGet(hubUrl, pathName, timeoutMs = HUB_TIMEOUT_MS) {
  try {
    const res = await fetch(`${hubUrl.replace(/\/$/, "")}${pathName}`, {
      method: "GET",
      headers: { "X-Switchboard-Version": String(PROTOCOL_VERSION) },
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}
var envHubTimeout, HUB_TIMEOUT_MS, CLONE_TOKEN_HEADER, CLONE_ID_HEADER;
var init_hub = __esm({
  "src/hub.ts"() {
    "use strict";
    init_wire();
    envHubTimeout = Number(process.env.SWITCHBOARD_HUB_TIMEOUT_MS ?? "");
    HUB_TIMEOUT_MS = Number.isFinite(envHubTimeout) && envHubTimeout > 0 ? envHubTimeout : 2500;
    CLONE_TOKEN_HEADER = "X-Switchboard-Clone-Token";
    CLONE_ID_HEADER = "X-Switchboard-Clone-Id";
  }
});

// src/mcpjson.ts
import { spawnSync as spawnSync2 } from "node:child_process";
import path7 from "node:path";
function mcpJsonPath(root) {
  return path7.join(root, ".mcp.json");
}
function mcpEndpoint(hubUrl) {
  return `${hubUrl.replace(/\/$/, "")}/v1/mcp`;
}
function switchboardMcpServer(hubUrl) {
  return {
    type: "http",
    url: mcpEndpoint(hubUrl),
    headers: { Authorization: `Bearer \${${CLONE_TOKEN_ENV}:-}` }
  };
}
function mergeMcpJson(existing, hubUrl) {
  const out = { ...existing ?? {} };
  const servers = { ...out.mcpServers ?? {} };
  servers[MCP_SERVER_NAME] = switchboardMcpServer(hubUrl);
  out.mcpServers = servers;
  return out;
}
function stripMcpJson(existing) {
  if (existing === null) return null;
  const out = { ...existing };
  const servers = { ...out.mcpServers ?? {} };
  delete servers[MCP_SERVER_NAME];
  if (Object.keys(servers).length > 0) out.mcpServers = servers;
  else delete out.mcpServers;
  return Object.keys(out).length === 0 ? null : out;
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
function removeLocalMcpRegistration(root) {
  const r = spawnSync2("claude", ["mcp", "remove", "--scope", "local", MCP_SERVER_NAME], {
    cwd: root,
    timeout: 8e3,
    stdio: "ignore"
  });
  return !r.error && r.status === 0;
}
var MCP_SERVER_NAME, CLONE_TOKEN_ENV;
var init_mcpjson = __esm({
  "src/mcpjson.ts"() {
    "use strict";
    init_files();
    MCP_SERVER_NAME = "switchboard";
    CLONE_TOKEN_ENV = "SWITCHBOARD_CLONE_TOKEN";
  }
});

// src/transcript.ts
import { closeSync, openSync, readSync, statSync } from "node:fs";
import path12 from "node:path";
function readTranscriptDetail(value) {
  return value === "verbose" ? "verbose" : "summary";
}
function transcriptsEnabled(value) {
  return value === void 0 || value === true;
}
function elideMiddle(text, cap = TRANSCRIPT_EXCERPT_CAP) {
  if (text.length <= cap) return text;
  const room = Math.max(0, cap - ELISION.length);
  const head = Math.ceil(room / 2);
  return text.slice(0, head) + ELISION + (room - head > 0 ? text.slice(text.length - (room - head)) : "");
}
function stripFormatControls(s) {
  return s.replace(FORMAT_CONTROLS, "");
}
function excerptText(raw) {
  const cleaned = stripFormatControls(raw).replace(ANSI_RUNS, "").replace(/\r\n?/g, "\n").replace(C0_C1_CONTROLS, "");
  return elideMiddle(cleaned);
}
function toolResultText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (typeof block !== "object" || block === null) continue;
    const b = block;
    if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
  }
  return parts.join("\n");
}
function capTarget(s) {
  const flat = stripFormatControls(s).replace(ANSI_RUNS, "").replace(/\s+/g, " ").replace(C0_C1_CONTROLS, "").trim();
  return flat.length > TRANSCRIPT_TARGET_CAP ? flat.slice(0, TRANSCRIPT_TARGET_CAP) + "\u2026" : flat;
}
function scrubCommandPaths(command2, root) {
  return command2.replace(/(?<![A-Za-z0-9._~:/-])\/[^\s'"`|;&<>()]+/g, (match) => {
    const rel = repoRelative(root, match);
    if (rel !== null) return rel;
    const base = path12.basename(match);
    return base.length > 0 ? base : match;
  });
}
function toolTarget(input, root) {
  if (typeof input !== "object" || input === null) return void 0;
  const i = input;
  const fp = i.file_path ?? i.notebook_path;
  if (typeof fp === "string" && fp.length > 0) {
    return capTarget(repoRelative(root, fp) ?? path12.basename(fp));
  }
  if (typeof i.command === "string" && i.command.length > 0) return capTarget(scrubCommandPaths(i.command, root));
  return void 0;
}
function projectTranscriptRecord(line, root, fallbackAt, detail = "summary") {
  const trimmed = line.trim();
  if (trimmed === "") return EMPTY_RECORD;
  let record;
  try {
    record = JSON.parse(trimmed);
  } catch {
    return EMPTY_RECORD;
  }
  if (typeof record === "object" && record !== null) {
    return projectRecord(record, root, fallbackAt, detail);
  }
  return EMPTY_RECORD;
}
function projectRecord(r, root, fallbackAt, detail) {
  const role = r.type === "user" ? "user" : r.type === "assistant" ? "assistant" : null;
  if (role === null) return EMPTY_RECORD;
  const message = r.message;
  if (typeof message !== "object" || message === null) return EMPTY_RECORD;
  const content = message.content;
  const textParts = [];
  const tools = [];
  const toolUseIds = [];
  const results = [];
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
        if (detail === "verbose") toolUseIds.push(typeof b.id === "string" ? b.id : void 0);
      } else if (detail === "verbose" && b.type === "tool_result" && typeof b.tool_use_id === "string") {
        const excerpt2 = excerptText(toolResultText(b.content));
        if (excerpt2.trim() !== "") results.push({ toolUseId: b.tool_use_id, excerpt: excerpt2 });
      }
    }
  }
  let text = stripFormatControls(textParts.join("\n")).trim();
  let truncated = false;
  if (text.length > TRANSCRIPT_TEXT_CAP) {
    text = text.slice(0, TRANSCRIPT_TEXT_CAP) + "\u2026";
    truncated = true;
  }
  if (text === "" && tools.length === 0) return { turn: null, toolUseIds: [], results };
  const at = typeof r.timestamp === "string" ? Date.parse(r.timestamp) : NaN;
  return {
    turn: {
      at: Number.isFinite(at) ? at : fallbackAt,
      role,
      text,
      tools,
      ...truncated ? { truncated: true } : {}
    },
    toolUseIds,
    results
  };
}
function tailTranscriptFile(file, state, root, fallbackAt, detail = "summary") {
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
  const awaitingResult = /* @__PURE__ */ new Map();
  for (const line of lines) {
    const projected = projectTranscriptRecord(line, root, fallbackAt, detail);
    if (projected.turn !== null) turns.push({ seq: ++seq, ...projected.turn });
    if (detail !== "verbose") continue;
    if (projected.turn !== null) {
      projected.turn.tools.forEach((tool, i) => {
        const id = projected.toolUseIds[i];
        if (id === void 0) return;
        awaitingResult.set(id, tool);
        if (awaitingResult.size > EXCERPT_JOIN_MAX) {
          const oldest = awaitingResult.keys().next();
          if (!oldest.done) awaitingResult.delete(oldest.value);
        }
      });
    }
    for (const result of projected.results) {
      const tool = awaitingResult.get(result.toolUseId);
      if (tool === void 0) continue;
      tool.excerpt = result.excerpt;
      awaitingResult.delete(result.toolUseId);
    }
  }
  return { turns, state: { offset: offset + consumed.length, seq } };
}
var TRANSCRIPT_TEXT_CAP, TRANSCRIPT_TARGET_CAP, TRANSCRIPT_EXCERPT_CAP, EXCERPT_JOIN_MAX, ELISION, TRANSCRIPT_BATCH_MAX, TRANSCRIPT_PENDING_MAX, TAIL_READ_MAX, FORMAT_CONTROLS, ANSI_RUNS, C0_C1_CONTROLS, EMPTY_RECORD;
var init_transcript = __esm({
  "src/transcript.ts"() {
    "use strict";
    init_git();
    TRANSCRIPT_TEXT_CAP = 1200;
    TRANSCRIPT_TARGET_CAP = 120;
    TRANSCRIPT_EXCERPT_CAP = 400;
    EXCERPT_JOIN_MAX = 32;
    ELISION = " \u2026 ";
    TRANSCRIPT_BATCH_MAX = 25;
    TRANSCRIPT_PENDING_MAX = 200;
    TAIL_READ_MAX = 1024 * 1024;
    FORMAT_CONTROLS = new RegExp("[\\u061C\\u200B-\\u200F\\u202A-\\u202E\\u2060-\\u2064\\u2066-\\u2069\\uFEFF]", "g");
    ANSI_RUNS = /\u001b\[[0-9;?]*[ -\/]*[@-~]|\u001b[@-Z\\-_]/g;
    C0_C1_CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
    EMPTY_RECORD = { turn: null, toolUseIds: [], results: [] };
  }
});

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
var init_auth = __esm({
  "src/auth.ts"() {
    "use strict";
    init_files();
  }
});

// src/pid.ts
import { readFileSync as readFileSync8 } from "node:fs";
function readPid(file) {
  try {
    const n = Number(readFileSync8(file, "utf8").trim());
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
var init_pid = __esm({
  "src/pid.ts"() {
    "use strict";
  }
});

// src/heldindex.ts
import { existsSync as existsSync8, readFileSync as readFileSync9, rmSync as rmSync9, statSync as statSync2 } from "node:fs";
import path15 from "node:path";
function journalPath(root) {
  return path15.join(switchboardDir(root), "held-index.pid");
}
function gitDir(root) {
  const dotGit = path15.join(root, ".git");
  try {
    if (statSync2(dotGit).isDirectory()) return dotGit;
    return path15.resolve(
      root,
      readFileSync9(dotGit, "utf8").replace(/^gitdir: /, "").trim()
    );
  } catch {
    return dotGit;
  }
}
function isRebasing(root) {
  return ["rebase-merge", "rebase-apply"].some((name) => existsSync8(path15.join(gitDir(root), name)));
}
function isMidway(root) {
  const traces = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "sequencer"];
  return isRebasing(root) || traces.some((name) => existsSync8(path15.join(gitDir(root), name)));
}
function stagedLines(root) {
  const r = gitRaw(root, ["ls-files", "--stage", "-z"]);
  return r.ok ? r.out.split("\0").filter((line) => line.length > 0) : null;
}
function setAside(root, files) {
  if (!restoreIndex(root)) return false;
  const lines = stagedLines(root);
  if (lines === null) return false;
  const intent = files.filter((f) => f.intentOnly).map((f) => f.file);
  const staged = new Set(files.filter((f) => !f.intentOnly).map((f) => f.file));
  const journal = {
    pid: process.pid,
    at: Date.now(),
    lines: lines.filter((l) => staged.has(pathOf(l))),
    intent
  };
  try {
    writePrivate(journalPath(root), JSON.stringify(journal));
  } catch {
    return false;
  }
  const input = files.map((f) => `${f.file}\0`).join("");
  if (gitRaw(root, ["update-index", "--force-remove", "-z", "--stdin"], { input }).ok) return true;
  rmSync9(journalPath(root), { force: true });
  return false;
}
function restoreIndex(root) {
  const file = journalPath(root);
  if (!existsSync8(file)) return true;
  let journal;
  try {
    journal = JSON.parse(readFileSync9(file, "utf8"));
  } catch {
    return false;
  }
  const ownerRuns = journal.pid !== process.pid && pidAlive(journal.pid) && Date.now() - journal.at < OWNER_MAX_AGE_MS;
  if (ownerRuns || isRebasing(root)) return false;
  const current = stagedLines(root);
  if (current === null) return false;
  const present = new Set(current.map(pathOf));
  const lines = journal.lines.filter((line) => !present.has(pathOf(line)));
  const intent = journal.intent.filter((f) => !present.has(f));
  if (lines.length > 0) {
    const input = lines.map((line) => `${line}\0`).join("");
    if (!gitRaw(root, ["update-index", "-z", "--index-info"], { input }).ok) return false;
  }
  for (const f of intent) {
    gitRaw(root, ["--literal-pathspecs", "add", "-f", "-N", "--", Buffer.from(f, "latin1").toString("utf8")]);
  }
  rmSync9(file, { force: true });
  return true;
}
function ownRebase(pid = process.pid) {
  const seconds = Math.floor(Date.now() / 1e3);
  return ["-X", `rename-threshold=50.000000${String(pid).padStart(10, "0")}${String(seconds).padStart(10, "0")}%`];
}
function abortOwnRebase(root) {
  let options;
  try {
    options = readFileSync9(path15.join(gitDir(root), "rebase-merge", "strategy_opts"), "utf8");
  } catch {
    return;
  }
  const mark = /rename-threshold=50\.000000(\d{10})(\d{10})%/.exec(options);
  if (mark === null) return;
  const pid = Number(mark[1]);
  const ownerRuns = pid !== process.pid && pidAlive(pid) && Date.now() - Number(mark[2]) * 1e3 < OWNER_MAX_AGE_MS;
  if (!ownerRuns) gitRaw(root, ["rebase", "--abort"]);
}
var OWNER_MAX_AGE_MS, pathOf;
var init_heldindex = __esm({
  "src/heldindex.ts"() {
    "use strict";
    init_files();
    init_git();
    init_pid();
    OWNER_MAX_AGE_MS = 10 * 60 * 1e3;
    pathOf = (line) => line.slice(line.indexOf("	") + 1);
  }
});

// src/strings.ts
function clock(at) {
  const d = new Date(at);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}
function l1LeaseDenied(args) {
  return `${args.path} is leased by ${args.holderName}'s session; that lease lapses at ${clock(args.expiresAt)} if no further edit refreshes it (local lease snapshot).`;
}
function editNotChecked(toolName) {
  return `Switchboard could not tell which files this ${toolName} call writes, so they were not checked against other sessions' work. The agent may have changed its tool format since this adapter was written.`;
}
function commitBlockedByLeases(violations) {
  const lines = violations.map(
    (v) => `${v.path} is leased by ${v.holderName}'s session; that lease lapses at ${clock(v.expiresAt)} if no further edit refreshes it (local snapshot).`
  );
  lines.push("The commit was not created; the leased paths remain staged.");
  return lines.join("\n");
}
function quoted(name) {
  const plain = name.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029`]/g, "?");
  return `\`${plain.length > 120 ? `${plain.slice(0, 117)}...` : plain}\``;
}
function nameSome(names) {
  const more = names.length - LEFT_OUT_NAMED;
  const rest = more > 0 ? ` and ${more.toLocaleString("en-US")} more` : "";
  return names.slice(0, LEFT_OUT_NAMED).map(quoted).join(", ") + rest;
}
function commitBlockedByConflicts(files) {
  return `Switchboard has not committed the latest changes: ${nameSome(files)} ${files.length === 1 ? "has" : "have"} unresolved merge conflicts. Commits resume once git lists no conflicts; \`git add\` marks a file as resolved.`;
}
function gitReason(out) {
  const lines = out.split("\n").filter((l) => l.trim().length > 0);
  return quoted(lines.find((l) => /^(fatal|error):/.test(l)) ?? lines[0] ?? "no reason given");
}
function commitRefused(out) {
  return `The latest changes were not committed, so nobody else has them yet. Git's reason: ${gitReason(out)}.`;
}
function notStaged(files) {
  return `Git could not add ${nameSome(files)}, so ${files.length === 1 ? "it is" : "they are"} not in Switchboard's commits. The usual causes are a file that cannot be read and a folder that is a git repository with no commits.`;
}
function pullSkipped(live, why) {
  const reason = why === "midway" ? "a merge, rebase, cherry-pick or revert is unfinished here." : why === "conflict" ? `commits in this clone conflict with ${live}.` : "dirty" in why ? `uncommitted changes in ${nameSome(why.dirty)}.` : "clash" in why ? `${live} has a file at the same path as ${nameSome(why.clash)}, which ${why.clash.length === 1 ? "is" : "are"} in no commit here and would be overwritten.` : `${gitReason(why.git)}.`;
  return `The team's latest work on ${live} was not pulled into this clone: ${reason} The pull is tried again at a later stop.`;
}
function leftOutOfCommits(files) {
  const part = (reason, why) => {
    const names = files.filter((f) => f.reason === reason).map((f) => f.file);
    if (names.length === 0) return null;
    return `Left out of Switchboard's automatic commits: ${nameSome(names)}. ${why(names.length === 1)}`;
  };
  const byName = "A file like this is committed from the moment an edit tool changes it by name.";
  return [
    part("before", (one) => `${one ? "It was" : "They were"} not in any commit when this session started. ${byName}`),
    part(
      "unsure",
      (one) => `${one ? "It was" : "They were"} in no commit when Switchboard began to keep track in this session, so ${one ? "it" : "they"} may be older than the session. ${byName}`
    ),
    part("ignored", (one) => `Git ignored ${one ? "it" : "them"} when this session started. ${byName}`),
    part(
      "moved",
      (one) => (one ? "It is the new name of a file" : "They are the new names of files") + " left out earlier."
    ),
    part(
      "secret",
      (one) => `${one ? "Its name looks like that of a file" : "Their names look like those of files"} holding a secret. Commits made with git directly are not affected.`
    )
  ].filter((s) => s !== null).join("\n");
}
function mcpToolsFromNextSession() {
  return 'The switchboard MCP server was registered in this clone during this session start, so the hub_* tools load from the next Claude Code session in this clone and are absent from this one. The switchboard CLI reaches the same hub from the shell in the meantime: `switchboard status --sessions` reports board state, `switchboard task "<title>"` puts a task on the board.';
}
function cloneNotEnrolled(hubUrl) {
  return `The hub at ${hubUrl} answered 401 to this session's registration: this clone holds no clone token the hub recognises, so this session is not on the board, holds no leases, and receives no hub notices or peer findings. Edits are ungated and unaffected. Every hook call fails open, exactly as it does when the hub is unreachable. \`switchboard join --hub <url> --key <join-key>\` enrols this clone; the join key is printed by \`switchboard-hub join-key\` on the hub machine.`;
}
function configNotValidJson() {
  return "Switchboard is off in this repo: .switchboard/config.json is not valid JSON.";
}
function resumeNoClaudeBinary() {
  return "No `claude` executable resolved on the PATH of the switchboard serve daemon in this clone, so the resume did not start and the session is unchanged.";
}
function resumeUnknownSession(args) {
  return `The switchboard serve daemon found no transcript for session ${args.sessionId} in this clone (searched ${args.searched.join(", ")}), so \`claude --resume\` had nothing to pick up and the resume did not start.`;
}
function resumeDirtyTree(args) {
  const shown = args.paths.slice(0, 5).join(", ");
  const more = args.paths.length > 5 ? `, and ${args.paths.length - 5} more` : "";
  const plural = args.paths.length === 1 ? "file" : "files";
  return `The clone holds uncommitted changes to ${args.paths.length} tracked ${plural} (${shown}${more}). A resumed session micro-commits each edit and rebases at its safe points, which would absorb or replay over them, so the resume of session ${args.sessionId} did not start and the uncommitted work is untouched.`;
}
function resumeMidGitOperation(args) {
  return `This clone is in the middle of ${args.operation}: the operation's own state is on disk and HEAD is where it left it. A resumed session micro-commits each edit and rebases at its safe points, which would land its commits inside that operation, so the resume of session ${args.sessionId} did not start and the clone is untouched.`;
}
function resumeTreeStateUnknown(args) {
  return `The switchboard serve daemon could not read this clone's git state (${args.detail}), so whether a resume would run over uncommitted work is unknown; the resume of session ${args.sessionId} did not start and the clone is untouched.`;
}
function resumeRejectedSessionId(args) {
  const shown = args.sessionId.length > 60 ? `${args.sessionId.slice(0, 60)}\u2026` : args.sessionId;
  return `The switchboard serve daemon was handed "${shown}" as the session to resume in this clone. A session id becomes an argument of \`claude --resume\` and a filename under the transcript directory, and this one is not of that shape (letters and digits, then letters, digits, dots, underscores or hyphens, up to 128 characters), so nothing was started and the clone is untouched.`;
}
function resumeRejectedPromptText(args) {
  return `The text handed to the switchboard serve daemon for session ${args.sessionId} begins with "-", which \`claude\` reads as an option of the run rather than as the prompt after \`-p\`, so the resume did not start and the clone is untouched.`;
}
function resumerNotSole(args) {
  const where = args.holder.root === void 0 ? "" : ` in ${args.holder.root}`;
  return `The hub records pid ${args.holder.pid} on ${args.holder.machine}${where} as the resumer for this clone, and this process is pid ${args.self.pid} on ${args.self.machine} in ${args.self.root}: two checkouts hold the same clone token, so the hub distributes this clone's resume jobs between them and two \`claude --resume\` runs could edit in parallel. This daemon stopped; the resumer the hub records is unaffected.`;
}
function resumeQueueFull(args) {
  return `The switchboard serve daemon in this clone is resuming one session and already holds ${args.depth} more, so the resume of session ${args.sessionId} did not start.`;
}
function resumeSpawnFailed(args) {
  return `\`claude --resume ${args.sessionId}\` did not start in this clone: ${args.detail}.`;
}
function resumeTimedOut(args) {
  return `\`claude --resume ${args.sessionId}\` was still running after ${Math.round(args.ms / 1e3)}s and was stopped by the switchboard serve daemon; whatever it had already committed remains in the clone.`;
}
function resumeFailed(args) {
  const how = args.exitCode === null ? "ended without an exit code" : `exited ${args.exitCode}`;
  return `\`claude --resume ${args.sessionId}\` ${how}${args.detail.length > 0 ? `: ${args.detail}` : "."}`;
}
function resumeCancelled(args) {
  if (!args.started) {
    return `The resume of session ${args.sessionId} was cancelled from the board before \`claude --resume\` started, so the clone is unchanged.`;
  }
  const ran = args.ms === void 0 ? "" : ` after ${Math.round(args.ms / 1e3)}s`;
  return `\`claude --resume ${args.sessionId}\` was cancelled from the board${ran} and stopped by the switchboard serve daemon; whatever it had already committed remains in the clone.`;
}
function resumeFinished(args) {
  const forked = args.resumedSessionId !== void 0 && args.resumedSessionId !== args.sessionId ? ` The resumed run reported session id ${args.resumedSessionId}.` : "";
  return `\`claude --resume ${args.sessionId}\` completed in ${Math.round(args.ms / 1e3)}s.${forked}`;
}
function mcpRegistrationIncomplete() {
  return "The switchboard MCP registration command did not complete successfully during this session start; the hub_* tools are present only if this clone registered them at an earlier session start. `claude mcp list` reports the current registration, and the switchboard CLI reaches the same hub from the shell either way.";
}
var LEFT_OUT_NAMED;
var init_strings = __esm({
  "src/strings.ts"() {
    "use strict";
    LEFT_OUT_NAMED = 5;
  }
});

// src/leftout.ts
import { copyFileSync as copyFileSync3, existsSync as existsSync9, lstatSync, mkdirSync as mkdirSync5, readdirSync as readdirSync2, readFileSync as readFileSync10, rmSync as rmSync10, statSync as statSync3 } from "node:fs";
import path16 from "node:path";
function looksSecret(file) {
  const lower = file.toLowerCase();
  const name = lower.slice(lower.lastIndexOf("/") + 1);
  if (name.startsWith(".env.")) return !ENV_TEMPLATE.test(name);
  return SECRET_NAMES.has(name) || SECRET_EXTENSIONS.test(name) || SECRET_PATHS.test(lower);
}
function isOwnState(file) {
  return file === ".claude/settings.local.json" || file.endsWith(".switchboard-backup") || file.startsWith(".switchboard/") && file !== ".switchboard/config.json" && file !== ".switchboard/hook.mjs";
}
function readStatus(root, untracked = "all", ignored = "no") {
  const which = [`--untracked-files=${untracked}`, `--ignored=${ignored}`];
  const r = gitRaw(root, ["status", "--porcelain", "-z", "--find-renames", ...which]);
  if (!r.ok) return null;
  const tokens = r.out.split("\0");
  const entries = [];
  const isTheirs = otherSide(root);
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.length < 4) continue;
    const [x, y] = token;
    const code = token.slice(0, 2);
    const unmerged = x === "U" || y === "U" || code === "AA" || code === "DD";
    const file = token.slice(3);
    const renamed = /[RC]/.test(code);
    entries.push({
      file,
      isNew: code === "??" || !unmerged && (x === "A" || y === "A") && !isTheirs(file),
      renamed: renamed && !isTheirs(file),
      ignored: code === "!!",
      unmerged,
      intentOnly: code === " A",
      deleted: y === "D",
      unstaged: y !== " " && code !== "!!"
    });
    if (renamed) i += 1;
  }
  return entries;
}
function otherSide(root) {
  const heads = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REBASE_HEAD"].flatMap((name) => {
    try {
      return readFileSync10(path16.join(gitDir(root), name), "utf8").split("\n").filter(Boolean);
    } catch {
      return [];
    }
  });
  let names = null;
  return (file) => {
    if (heads.length === 0) return false;
    names ??= new Set(heads.flatMap((sha) => [...filesIn(root, sha)]));
    return names.has(file);
  };
}
function filesIn(root, commit) {
  const r = gitRaw(root, ["ls-tree", "-r", "-z", "--name-only", commit]);
  return new Set(r.ok ? r.out.split("\0").filter(Boolean) : []);
}
function recordPath(root, sessionId) {
  return path16.join(switchboardDir(root), `untracked-${sessionId.replace(/[^\w-]/g, "_").slice(0, 80)}.pid`);
}
function parseRecord(file) {
  try {
    const stored = JSON.parse(readFileSync10(file, "utf8"));
    if (stored.v !== 1) return null;
    return {
      files: new Map(Object.entries(stored.files)),
      untold: new Map(Object.entries(stored.untold)),
      folders: new Map(Object.entries(stored.folders ?? {})),
      ignored: new Set(stored.ignored)
    };
  } catch {
    return null;
  }
}
function save(root, sessionId, record) {
  const file = recordPath(root, sessionId);
  loaded = { file, record };
  const stored = {
    v: 1,
    files: Object.fromEntries(record.files),
    untold: Object.fromEntries(record.untold),
    folders: Object.fromEntries(record.folders),
    ignored: [...record.ignored]
  };
  try {
    mkdirSync5(path16.dirname(file), { recursive: true });
    writePrivate(file, JSON.stringify(stored));
  } catch {
  }
}
function load(root, sessionId) {
  const file = recordPath(root, sessionId);
  if (loaded?.file === file) return loaded.record;
  const record = parseRecord(file);
  if (record !== null) loaded = { file, record };
  return record;
}
function identity(root, file) {
  try {
    const s = lstatSync(onDisk(root, file));
    return `${s.ino}:${s.birthtimeMs}:${s.mtimeMs}:${s.size}`;
  } catch {
    return "";
  }
}
function sameFile(a, b) {
  const [ino, birth, mtime, size] = a.split(":");
  const [ino2, birth2, mtime2, size2] = b.split(":");
  if (ino === "" || ino !== ino2) return false;
  return birth === birth2 || mtime === mtime2 && size === size2;
}
function refreshIdentities(root, record) {
  const changed = /* @__PURE__ */ new Set();
  const seen = /* @__PURE__ */ new Set();
  const folderOf = (file) => file.slice(0, Math.max(0, file.lastIndexOf("/", file.length - 2)));
  for (const file of record.files.keys()) {
    const folder = folderOf(file);
    if (seen.has(folder)) continue;
    seen.add(folder);
    let mtime = -1;
    try {
      mtime = statSync3(onDisk(root, folder)).mtimeMs;
    } catch {
    }
    if (mtime === record.folders.get(folder)) continue;
    changed.add(folder);
    record.folders.set(folder, Date.now() - mtime < FOLDER_SETTLED_MS ? 0 : mtime);
  }
  if (changed.size === 0) return false;
  for (const file of record.files.keys()) {
    if (!changed.has(folderOf(file))) continue;
    const id = identity(root, file);
    if (id !== "") record.files.set(file, id);
  }
  return true;
}
function movedBefore(root, entries) {
  const fresh = entries.filter((e) => e.isNew && !looksSecret(e.file) && !/[\n/]$|\n/.test(e.file)).map((e) => e.file);
  if (fresh.length === 0 || fresh.length > MOVED_MAX || !entries.some((e) => e.deleted)) return /* @__PURE__ */ new Set();
  const deleted = gitRaw(root, ["ls-files", "--deleted", "--stage", "-z"]);
  const hashes = gitRaw(root, ["hash-object", "--stdin-paths"], { input: fresh.map((f) => `${f}
`).join("") });
  if (!deleted.ok || !hashes.ok) return /* @__PURE__ */ new Set();
  const blobs = new Set(deleted.out.split("\0").map((line) => line.split(" ")[1]));
  const hash = hashes.out.split("\n");
  return new Set(fresh.filter((_, i) => blobs.has(hash[i])));
}
function ignoredAtStart(record, file) {
  if (record.ignored.size === 0) return null;
  if (record.ignored.has(file)) return file;
  for (let i = file.indexOf("/"); i >= 0; i = file.indexOf("/", i + 1)) {
    const folder = file.slice(0, i + 1);
    if (record.ignored.has(folder)) return folder;
  }
  return null;
}
function snapshot(root, sessionId, reason, except = /* @__PURE__ */ new Set()) {
  const entries = readStatus(root, "all", "matching");
  if (entries === null) {
    rmSync10(recordPath(root, sessionId), { force: true });
    loaded = null;
    return null;
  }
  const known = load(root, sessionId);
  const record = {
    files: new Map(known?.files),
    untold: new Map(known?.untold),
    folders: /* @__PURE__ */ new Map(),
    ignored: new Set(known?.ignored)
  };
  const moved = movedBefore(root, entries);
  for (const { file, isNew, renamed, ignored } of entries) {
    if (ignored && !isOwnState(file)) record.ignored.add(file);
    const secret = looksSecret(file);
    if (!(isNew || renamed && secret) || isOwnState(file) || except.has(file) || moved.has(file)) continue;
    if (!record.files.has(file)) record.untold.set(file, secret ? "secret" : reason);
    record.files.set(file, "");
  }
  refreshIdentities(root, record);
  save(root, sessionId, record);
  return record;
}
function recordUntracked(root, sessionId, source) {
  restoreIndex(root);
  if (source === "compact" && load(root, sessionId) !== null) return;
  forgetLeftOut(root, RECORD_MAX_AGE_MS);
  snapshot(root, sessionId, "before");
}
function takeNotice(root, sessionId, fromEarlier = false) {
  return [takeLeftOut(root, sessionId, fromEarlier), takeNotes(root, sessionId)].filter(Boolean).join("\n") || null;
}
function takeLeftOut(root, sessionId, fromEarlier) {
  const file = recordPath(root, sessionId);
  const record = fromEarlier ? load(root, sessionId) : loaded?.file === file ? loaded.record : null;
  if (record === null || record.untold.size === 0) return null;
  const text = leftOutOfCommits([...record.untold].map(([file2, reason]) => ({ file: decode(file2), reason })));
  record.untold.clear();
  save(root, sessionId, record);
  return text;
}
function notesPath(root, sessionId) {
  return recordPath(root, sessionId).replace(/\.pid$/, ".notes.pid");
}
function readNotes(file) {
  try {
    return JSON.parse(readFileSync10(file, "utf8"));
  } catch {
    return {};
  }
}
function writeNotes(file, notes) {
  try {
    writePrivate(file, JSON.stringify(notes));
  } catch {
  }
}
function setNote(root, sessionId, kind, text) {
  const file = notesPath(root, sessionId);
  if (text === null && !existsSync9(file)) return;
  const notes = readNotes(file);
  if (notes[kind]?.text === (text ?? void 0)) return;
  if (text === null) delete notes[kind];
  else notes[kind] = { text, told: false };
  writeNotes(file, notes);
}
function takeNotes(root, sessionId) {
  const file = notesPath(root, sessionId);
  if (!existsSync9(file)) return null;
  const notes = readNotes(file);
  const fresh = Object.values(notes).filter((n) => !n.told);
  if (fresh.length === 0) return null;
  for (const note of fresh) note.told = true;
  writeNotes(file, notes);
  return fresh.map((n) => n.text).join("\n");
}
function stage(root, files) {
  const failed = [];
  const queue = [files];
  for (let tries = 0; queue.length > 0; tries += 1) {
    const part = queue.shift();
    if (part.length === 0) continue;
    if (tries >= STAGE_TRIES) {
      failed.push(...part);
      continue;
    }
    const input = part.map((f) => `${f.replace(/\/$/, "")}\0`).join("");
    const r = gitRaw(root, ["update-index", "--add", "--remove", "--replace", "-z", "--stdin"], { input });
    if (r.ok) continue;
    if (isLocked(r.out)) return null;
    if (part.length === 1) failed.push(...part);
    else queue.push(part.slice(0, part.length >> 1), part.slice(part.length >> 1));
  }
  return failed;
}
function blockedByConflicts(root, sessionId, entries) {
  const files = entries.filter((e) => e.unmerged).map((e) => decode(e.file));
  if (files.length > 0) setNote(root, sessionId, "commit", commitBlockedByConflicts(files));
  return files.length > 0;
}
function findLeftOut(root, sessionId, entries) {
  const record = load(root, sessionId) ?? snapshot(root, sessionId, "unsure");
  if (record === null) return null;
  const out = /* @__PURE__ */ new Set();
  const strangers = [];
  let changed = false;
  const add = (file, reason, id) => {
    record.files.set(file, id);
    record.untold.set(file, reason);
    out.add(file);
    changed = true;
  };
  for (const { file, isNew, renamed } of entries) {
    if (!isNew && !renamed) continue;
    const ignored = ignoredAtStart(record, file);
    if (isOwnState(file) || record.files.has(file)) out.add(file);
    else if (looksSecret(file)) add(file, "secret", identity(root, file));
    else if (ignored === file && !file.endsWith("/")) add(file, "ignored", identity(root, file));
    else if (ignored !== null) {
      out.add(file);
      if (!record.files.has(ignored)) add(ignored, "ignored", "");
    } else strangers.push(file);
  }
  if (strangers.length > 0 && record.files.size > 0) {
    const byInode = /* @__PURE__ */ new Map();
    for (const id of record.files.values()) {
      const inode = id.slice(0, id.indexOf(":"));
      byInode.set(inode, [...byInode.get(inode) ?? [], id]);
    }
    for (const file of strangers) {
      const id = identity(root, file);
      if (byInode.get(id.slice(0, id.indexOf(":")))?.some((known) => sameFile(known, id))) add(file, "moved", id);
    }
  }
  if (refreshIdentities(root, record) || changed) save(root, sessionId, record);
  return out;
}
function stageSweep(root, sessionId) {
  restoreIndex(root);
  const entries = readStatus(root);
  if (entries === null) return null;
  if (entries.length === 0) {
    if (!existsSync9(recordPath(root, sessionId))) snapshot(root, sessionId, "unsure");
    setNote(root, sessionId, "stage", null);
    setNote(root, sessionId, "commit", null);
    return null;
  }
  const out = findLeftOut(root, sessionId, entries);
  if (out === null) return null;
  if (blockedByConflicts(root, sessionId, entries)) return null;
  const rest = entries.filter((e) => !out.has(e.file));
  const files = rest.filter((e) => e.unstaged).map((e) => e.file);
  const failed = files.length === 0 ? [] : stage(root, files);
  if (failed === null) return null;
  setNote(root, sessionId, "stage", failed.length === 0 ? null : notStaged(failed.map(decode)));
  if (rest.length === failed.length) {
    if (rest.length === 0) setNote(root, sessionId, "commit", null);
    return null;
  }
  const isTheirs = otherSide(root);
  return (file) => out.has(file) || (looksSecret(file) || isOwnState(file)) && !isTheirs(file);
}
function stageEdit(root, sessionId, relPaths) {
  restoreIndex(root);
  const named2 = new Set(relPaths.map(encode));
  const isTheirs = otherSide(root);
  const added = [];
  const leaveOut = (file) => !named2.has(file) && (looksSecret(file) || isOwnState(file) || wasHere(load(root, sessionId), file)) && !isTheirs(file);
  const noRecord = !existsSync9(recordPath(root, sessionId));
  const mayConflict = isMidway(root) || relPaths.some((p) => hasMarkers(path16.join(root, p)));
  if (noRecord || mayConflict) {
    if (noRecord) snapshot(root, sessionId, "unsure", named2);
    const entries = mayConflict ? readStatus(root) : null;
    if (entries !== null && blockedByConflicts(root, sessionId, entries)) return { added, leaveOut };
  }
  for (const relPath of relPaths) {
    const file = encode(relPath);
    if ((looksSecret(file) || isOwnState(file)) && !git(root, "cat-file", "-e", `HEAD:${relPath}`).ok) {
      named2.delete(file);
      if (isOwnState(file) || git(root, "check-ignore", "-q", "--", relPath).ok) continue;
      const record = load(root, sessionId);
      if (record === null || record.files.has(file)) continue;
      record.files.set(file, identity(root, file));
      record.untold.set(file, "secret");
      save(root, sessionId, record);
      continue;
    }
    if (git(root, "add", "--", relPath).ok) added.push(relPath);
  }
  return { added, leaveOut };
}
function hasMarkers(file) {
  try {
    return /^<{7} /m.test(readFileSync10(file, "utf8"));
  } catch {
    return false;
  }
}
function commitIndex(root, sessionId, message, held) {
  const r = commitWithout(root, message, held);
  if (r.ok) setNote(root, sessionId, "commit", null);
  else if (!isLocked(r.out)) setNote(root, sessionId, "commit", commitRefused(r.out));
  return r.ok;
}
function commitWithout(root, message, held) {
  const commit = ["commit", "--no-verify", "-m", message];
  if (held.length === 0) return git(root, ...commit);
  const index = path16.join(gitDir(root), "index");
  const copy = `${index}.switchboard-${process.pid}`;
  const env = { GIT_INDEX_FILE: copy };
  try {
    copyFileSync3(index, copy);
    const input = held.map((f) => `${f}\0`).join("");
    const removed = gitRaw(root, ["update-index", "--force-remove", "-z", "--stdin"], { input, env });
    return removed.ok ? gitRaw(root, commit, { env }) : removed;
  } catch (err) {
    return { ok: false, out: String(err) };
  } finally {
    rmSync10(copy, { force: true });
  }
}
function startPull(root, sessionId, upstream) {
  abortOwnRebase(root);
  restoreIndex(root);
  const live = upstream.replace(/^origin\//, "");
  const skip = (text) => setNote(root, sessionId, "pull", text);
  if (isMidway(root)) {
    skip(pullSkipped(live, "midway"));
    return { treeClean: false, blocked: true, finish: () => void 0 };
  }
  const entries = readStatus(root, "no");
  const record = load(root, sessionId);
  const isHeld = (e) => (e.isNew || e.renamed) && (wasHere(record, e.file) || looksSecret(e.file) || isOwnState(e.file));
  const held = entries?.filter(isHeld) ?? [];
  const dirty = entries?.filter((e) => !isHeld(e)).map((e) => decode(e.file)) ?? [];
  const treeClean = entries !== null && dirty.length === 0;
  let setAsideNow = false;
  if (held.length > 0 && treeClean) {
    const clash = clashes(
      root,
      upstream,
      held.map((e) => e.file)
    );
    setAsideNow = clash.length === 0 && setAside(root, held);
    if (!setAsideNow) {
      skip(pullSkipped(live, clash.length > 0 ? { clash } : { git: "the index could not be changed" }));
      return { treeClean, blocked: true, finish: () => void 0 };
    }
  }
  return {
    treeClean,
    blocked: false,
    finish(failure) {
      if (setAsideNow) restoreIndex(root);
      if (failure === null) return skip(null);
      if (dirty.length > 0) return skip(pullSkipped(live, { dirty }));
      const fresh = (readStatus(root) ?? []).filter((e) => e.isNew).map((e) => e.file);
      const clash = clashes(root, upstream, fresh);
      skip(pullSkipped(live, clash.length > 0 ? { clash } : /^CONFLICT/m.test(failure) ? "conflict" : { git: failure }));
    }
  };
}
function samePathKey(file) {
  if (process.platform !== "darwin" && process.platform !== "win32") return file;
  return decode(file).toUpperCase().toLowerCase().normalize("NFC");
}
function clashes(root, upstream, files) {
  if (files.length === 0) return [];
  const taken = new Set([...filesIn(root, upstream)].map(samePathKey));
  const ours = gitRaw(root, ["log", "--name-only", "--pretty=format:", "-z", `${upstream}..HEAD`]);
  for (const name of ours.ok ? ours.out.split(/[\0\n]/) : []) taken.add(samePathKey(name));
  const folders = /* @__PURE__ */ new Set();
  for (const name of taken) {
    for (let i = name.indexOf("/"); i > 0; i = name.indexOf("/", i + 1)) folders.add(name.slice(0, i));
  }
  const above = (file) => file.split("/").map((_, i, parts) => parts.slice(0, i + 1).join("/"));
  const isTaken = (key) => folders.has(key) || above(key).some((p) => taken.has(p));
  return files.filter((f) => isTaken(samePathKey(f))).map(decode);
}
function forgetLeftOut(root, maxAgeMs = 0) {
  const dir = switchboardDir(root);
  try {
    for (const name of readdirSync2(dir)) {
      const file = path16.join(dir, name);
      if (RECORD_FILE.test(name) && Date.now() - statSync3(file).mtimeMs >= maxAgeMs) rmSync10(file, { force: true });
    }
  } catch {
  }
}
function leftOutBySomeSession(root) {
  const dir = switchboardDir(root);
  const names = existsSync9(dir) ? readdirSync2(dir).filter((n) => RECORD_FILE.test(n)) : [];
  const records = names.map((n) => parseRecord(path16.join(dir, n)));
  const isTheirs = otherSide(root);
  return (relPath) => {
    const file = encode(relPath);
    return (looksSecret(file) || records.some((r) => wasHere(r, file))) && !isTheirs(file);
  };
}
var SECRET_NAMES, SECRET_EXTENSIONS, SECRET_PATHS, ENV_TEMPLATE, decode, encode, RECORD_FILE, RECORD_MAX_AGE_MS, FOLDER_SETTLED_MS, MOVED_MAX, loaded, onDisk, wasHere, isLocked, STAGE_TRIES;
var init_leftout = __esm({
  "src/leftout.ts"() {
    "use strict";
    init_files();
    init_git();
    init_heldindex();
    init_strings();
    SECRET_NAMES = /* @__PURE__ */ new Set([
      ".env",
      "id_rsa",
      "id_dsa",
      "id_ecdsa",
      "id_ed25519",
      ".netrc",
      "_netrc",
      ".npmrc",
      ".pypirc",
      ".pgpass",
      ".htpasswd",
      ".git-credentials",
      "credentials.json",
      "service-account.json"
    ]);
    SECRET_EXTENSIONS = /\.(pem|key|p8|p12|pfx|jks|keystore|ppk|kdbx)$/;
    SECRET_PATHS = /(^|\/)(\.aws\/credentials|\.switchboard\/local\.json|\.claude\/settings\.local\.json)$/;
    ENV_TEMPLATE = /\.(example|sample|template|dist)$/;
    decode = (raw) => Buffer.from(raw, "latin1").toString("utf8");
    encode = (text) => Buffer.from(text.normalize("NFC"), "utf8").toString("latin1");
    RECORD_FILE = /^untracked-.*\.pid$/;
    RECORD_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1e3;
    FOLDER_SETTLED_MS = 50;
    MOVED_MAX = 1e3;
    loaded = null;
    onDisk = (root, file) => Buffer.concat([Buffer.from(`${root}/`), Buffer.from(file, "latin1")]);
    wasHere = (record, file) => record !== null && (record.files.has(file) || ignoredAtStart(record, file) !== null);
    isLocked = (out) => /\.lock\b/.test(out);
    STAGE_TRIES = 64;
  }
});

// src/harness/tooluse.ts
import { existsSync as existsSync11 } from "node:fs";
import os2 from "node:os";
import path18 from "node:path";
function rustTrim(line, start) {
  let from = start ?? 0;
  let to = line.length;
  while (to > from && new RegExp("\\p{White_Space}", "u").test(line[to - 1])) to--;
  while (start === void 0 && from < to && new RegExp("\\p{White_Space}", "u").test(line[from])) from++;
  return line.slice(from, to);
}
function patchPaths(patch, dialect = "codex") {
  const read = PATCH_DIALECTS[dialect];
  const paths = [];
  let inUpdate = false;
  for (const raw of patch.split("\n")) {
    if (!raw.includes("***")) continue;
    const line = inUpdate ? read.trimEnd(raw) : read.trim(raw);
    const header = read.header.exec(line);
    const found = header?.[2] ?? (inUpdate ? read.move.exec(line)?.[1] : void 0);
    const file = found === void 0 ? "" : read.path(found);
    if (file === "") continue;
    paths.push(file);
    if (header !== null) inUpdate = header[1] === "Update";
  }
  return paths;
}
function translateEdit(args) {
  const own = EDIT_TOOLS[args.agent];
  if (own === void 0 || typeof args.toolName !== "string") return null;
  const tools = { ...CANONICAL_TOOLS, ...own };
  if (!Object.hasOwn(tools, args.toolName)) return null;
  const tool = tools[args.toolName];
  const input = args.toolInput ?? {};
  const named2 = tool.paths(input);
  if (named2 === null) return { toolName: tool.toolName, paths: [], unread: args.toolName };
  const read = PATH_READERS[args.agent] ?? (({ cwd, file }) => path18.resolve(cwd, file));
  const paths = named2.map((file) => read({ cwd: args.cwd, file, toolName: args.toolName, input }));
  return { toolName: tool.toolName, paths: [...new Set(paths)] };
}
var fileField, patchField, EDIT_TOOLS, CANONICAL_TOOLS, EMPTY_PATCH, PATCH_DIALECTS, openCodePath, geminiPath, PATH_READERS;
var init_tooluse = __esm({
  "src/harness/tooluse.ts"() {
    "use strict";
    init_git();
    fileField = (...fields) => (input) => {
      const found = fields.map((f) => input[f]).filter((v) => typeof v === "string" && v.length > 0);
      return found.length > 0 ? found : null;
    };
    patchField = (field, dialect) => (input) => {
      const value = input[field];
      if (typeof value !== "string") return null;
      const paths = patchPaths(value, dialect);
      return paths.length > 0 || EMPTY_PATCH.test(value) ? paths : null;
    };
    EDIT_TOOLS = {
      codex: {
        apply_patch: { toolName: "Edit", paths: patchField("command", "codex") }
      },
      gemini: {
        write_file: { toolName: "Write", paths: fileField("file_path") },
        replace: { toolName: "Edit", paths: fileField("file_path") }
      },
      opencode: {
        edit: { toolName: "Edit", paths: fileField("filePath", "path") },
        write: { toolName: "Write", paths: fileField("filePath", "path") },
        multiedit: { toolName: "MultiEdit", paths: fileField("filePath", "path") },
        apply_patch: { toolName: "Edit", paths: patchField("patchText", "opencode") },
        patch: { toolName: "Edit", paths: patchField("patchText", "opencode") }
      }
    };
    CANONICAL_TOOLS = {
      Edit: { toolName: "Edit", paths: fileField("file_path") },
      Write: { toolName: "Write", paths: fileField("file_path") },
      MultiEdit: { toolName: "MultiEdit", paths: fileField("file_path") }
    };
    EMPTY_PATCH = /^\s*(?:\*\*\* Begin Patch\s*\*\*\* End Patch\s*)?$/;
    PATCH_DIALECTS = {
      codex: {
        header: /^\*\*\* (Add|Update|Delete) File: (.+)$/s,
        move: /^\*\*\* Move to: (.+)$/s,
        trim: (line) => rustTrim(line),
        trimEnd: (line) => rustTrim(line, 0),
        path: (rest) => rest
      },
      opencode: {
        header: /^\*\*\* (Add|Update|Delete) File:(.+)$/s,
        move: /^\*\*\* Move to:(.+)$/s,
        trim: (line) => line.trim(),
        trimEnd: (line) => line.trimEnd(),
        path: (rest) => rest.trim()
      }
    };
    openCodePath = ({ cwd, file }) => {
      const local = file.replace(/^local:(?=[/~])/, "");
      const home = local === "~" || local.startsWith("~/");
      return home ? path18.join(os2.homedir(), local.slice(1)) : path18.resolve(cwd, local);
    };
    geminiPath = ({ cwd, file, toolName, input }) => {
      let name = file.replaceAll("\0", "");
      if (/^@./s.test(name) && !existsSync11(path18.resolve(cwd, name))) {
        const bare = name.slice(1).replace(/^[\\/]+/, "");
        const first = bare.split(/[\\/]/)[0];
        if (bare !== "" && (/^@[\\/]/.test(name) || !existsSync11(path18.resolve(cwd, `@${first}`)))) name = bare;
      }
      let direct = path18.resolve(cwd, name);
      try {
        direct = path18.resolve(decodeURIComponent(direct));
      } catch {
      }
      if (toolName !== "replace" || input.old_string === "" || existsSync11(direct)) return direct;
      const wanted = name.replaceAll("\\", "/");
      const base = path18.basename(name);
      const pattern = `:(glob)**/${base.replace(/[*?[\]\\]/g, "\\$&")}`;
      const listed2 = git(cwd, "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", pattern);
      const found = listed2.ok ? [...new Set(listed2.out.split("\0"))].map((f) => path18.join(cwd, f)) : [];
      const matches = found.filter((f) => path18.basename(f) === base && f.replaceAll("\\", "/").endsWith(wanted));
      return matches.length === 1 ? matches[0] : direct;
    };
    PATH_READERS = { gemini: geminiPath, opencode: openCodePath };
  }
});

// src/l1.ts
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
var CACHE_MAX_AGE_MS;
var init_l1 = __esm({
  "src/l1.ts"() {
    "use strict";
    init_strings();
    CACHE_MAX_AGE_MS = 9e4;
  }
});

// src/microcommit-lock.ts
import { randomUUID as randomUUID2 } from "node:crypto";
import { lstatSync as lstatSync2, mkdirSync as mkdirSync6, readdirSync as readdirSync3, renameSync as renameSync2, rmdirSync as rmdirSync5, unlinkSync, writeFileSync as writeFileSync7 } from "node:fs";
import path19 from "node:path";
function dead(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === "ESRCH";
  }
}
function release(dir, owner) {
  try {
    unlinkSync(path19.join(dir, owner));
    rmdirSync5(dir);
  } catch {
  }
}
function clearStaleOwner(dir) {
  try {
    if (!lstatSync2(dir).isDirectory()) return;
    const entries = readdirSync3(dir);
    const owner = entries.length === 1 ? entries[0] : void 0;
    const match = owner?.match(/^(\d+)-[0-9a-f-]{36}$/);
    if (!owner || !match || Number(match[1]) <= 0) return;
    const marker = lstatSync2(path19.join(dir, owner));
    if (!marker.isFile()) return;
    const age = Date.now() - marker.mtimeMs;
    if (age >= STALE_MS || dead(Number(match[1]))) release(dir, owner);
  } catch {
  }
}
function withMicroCommitLock(root, fallback, run) {
  const dir = path19.join(gitDir(root), "switchboard-microcommit.lock");
  const owner = `${process.pid}-${randomUUID2()}`;
  const candidate = `${dir}-${owner}`;
  const deadline = performance.now() + WAIT_MS;
  try {
    mkdirSync6(candidate, { mode: 448 });
    writeFileSync7(path19.join(candidate, owner), "", { flag: "wx", mode: 384 });
    for (; ; ) {
      try {
        renameSync2(candidate, dir);
        break;
      } catch (error) {
        const code = error.code;
        if (code !== "EEXIST" && code !== "ENOTEMPTY") return fallback;
      }
      clearStaleOwner(dir);
      const remaining = deadline - performance.now();
      if (remaining <= 0) return fallback;
      Atomics.wait(sleeper, 0, 0, Math.min(POLL_MS, remaining));
    }
  } catch {
    return fallback;
  } finally {
    release(candidate, owner);
  }
  try {
    return run();
  } finally {
    release(dir, owner);
  }
}
var WAIT_MS, POLL_MS, STALE_MS, sleeper;
var init_microcommit_lock = __esm({
  "src/microcommit-lock.ts"() {
    "use strict";
    init_heldindex();
    WAIT_MS = 2e3;
    POLL_MS = 20;
    STALE_MS = 12e4;
    sleeper = new Int32Array(new SharedArrayBuffer(4));
  }
});

// src/serve.ts
import { spawn, spawnSync as spawnSync4 } from "node:child_process";
import { accessSync, constants as constants2, existsSync as existsSync12, readFileSync as readFileSync12, rmSync as rmSync12, statSync as statSync4, writeFileSync as writeFileSync8 } from "node:fs";
import os3 from "node:os";
import path20 from "node:path";
import { fileURLToPath as fileURLToPath2 } from "node:url";
function envMs(name, fallback) {
  const n = Number(process.env[name] ?? "");
  return Number.isFinite(n) && n > 0 ? n : fallback;
}
function clampPollMs(value, fallback) {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(POLL_MAX_MS, Math.max(POLL_MIN_MS, Math.round(value)));
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
function otherLiveResumer(record, self, alive = pidAlive) {
  if (typeof record !== "object" || record === null) return null;
  const r = record;
  if (typeof r.pid !== "number" || !Number.isInteger(r.pid) || r.pid <= 0) return null;
  if (typeof r.machine !== "string" || r.machine.length === 0) return null;
  if (r.pid === self.pid && r.machine === self.machine) return null;
  if (r.machine === self.machine && !alive(r.pid)) return null;
  return {
    pid: r.pid,
    machine: r.machine,
    ...typeof r.root === "string" && r.root.length > 0 ? { root: r.root } : {}
  };
}
function stopChild(child, graceMs) {
  const gone = () => child.exitCode !== null || child.signalCode !== null;
  if (gone()) return;
  try {
    child.kill("SIGTERM");
  } catch {
  }
  const timer = setTimeout(() => {
    if (gone()) return;
    try {
      child.kill("SIGKILL");
    } catch {
    }
  }, graceMs);
  timer.unref();
  child.once("close", () => clearTimeout(timer));
}
function excerpt(text, cap = DETAIL_CAP) {
  const clean = text.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return clean.length > cap ? `${clean.slice(0, cap - 1)}\u2026` : clean;
}
function isExecutableFile(file) {
  try {
    if (!statSync4(file).isFile()) return false;
    accessSync(file, constants2.X_OK);
    return true;
  } catch {
    return false;
  }
}
function resolveExecutable(name, env) {
  if (name.includes(path20.sep) || name.includes("/")) {
    return isExecutableFile(name) ? name : null;
  }
  for (const dir of (env.PATH ?? "").split(path20.delimiter)) {
    if (dir.length === 0) continue;
    const candidate = path20.join(dir, name);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}
function gitDirOf(root) {
  const dot = path20.join(root, ".git");
  try {
    const st = statSync4(dot);
    if (st.isDirectory()) return dot;
    if (st.isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync12(dot, "utf8"));
      const target = m?.[1]?.trim();
      if (target !== void 0 && target.length > 0) return path20.resolve(root, target);
    }
  } catch {
    return null;
  }
  return null;
}
function gitOperationInProgress(gitDir2) {
  const markers = [
    ["rebase-merge", "a rebase"],
    ["rebase-apply", "a rebase"],
    ["MERGE_HEAD", "a merge"],
    ["CHERRY_PICK_HEAD", "a cherry-pick"],
    ["REVERT_HEAD", "a revert"],
    ["BISECT_LOG", "a bisect"]
  ];
  for (const [name, operation] of markers) {
    if (existsSync12(path20.join(gitDir2, name))) return operation;
  }
  return null;
}
function worktreeState(root) {
  const r = spawnSync4("git", ["status", "--porcelain", "--untracked-files=no", "--ignore-submodules=untracked", "-z"], {
    cwd: root,
    encoding: "utf8",
    timeout: GIT_STATUS_TIMEOUT_MS
  });
  const why = (detail) => ({ state: "unknown", detail: excerpt(detail, 200) });
  if (r.error !== void 0 && r.error !== null) {
    return why(`\`git status\` did not run: ${String(r.error.message ?? r.error)}`);
  }
  if (r.signal !== null && r.signal !== void 0) {
    return why(`\`git status\` was stopped by ${r.signal} after ${Math.round(GIT_STATUS_TIMEOUT_MS / 1e3)}s`);
  }
  if (r.status !== 0) {
    const said = excerpt(typeof r.stderr === "string" ? r.stderr : "", 120);
    return why(`\`git status\` exited ${r.status}${said.length > 0 ? `: ${said}` : ""}`);
  }
  if (typeof r.stdout !== "string") return why("`git status` produced no output to read");
  const gitDir2 = gitDirOf(root);
  if (gitDir2 === null) return why(`no git directory is readable at ${path20.join(root, ".git")}`);
  const operation = gitOperationInProgress(gitDir2);
  if (operation !== null) return { state: "midway", operation };
  const tokens = r.stdout.split("\0").filter((t) => t.length > 0);
  const paths = [];
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (entry === void 0 || entry.length < 4) continue;
    paths.push(entry.slice(3));
    if (entry[0] === "R" || entry[0] === "C") i++;
  }
  return paths.length > 0 ? { state: "dirty", paths } : { state: "clean" };
}
function transcriptSearchDirs(args) {
  const dirs = [];
  const add = (dir) => {
    if (dir.length > 0 && !dirs.includes(dir)) dirs.push(dir);
  };
  if (typeof args.recordedPath === "string" && args.recordedPath.length > 0) add(path20.dirname(args.recordedPath));
  const encoded = args.root.replace(/[^A-Za-z0-9]/g, "-");
  const configDir = args.env.CLAUDE_CONFIG_DIR;
  if (typeof configDir === "string" && configDir.trim().length > 0) {
    add(path20.join(configDir.trim(), "projects", encoded));
  }
  add(path20.join(args.homeDir, ".claude", "projects", encoded));
  return dirs;
}
function locateSessionTranscript(args) {
  const dirs = transcriptSearchDirs(args);
  const existing = [];
  for (const dir of dirs) {
    const file = path20.join(dir, `${args.sessionId}.jsonl`);
    if (existsSync12(file)) return { state: "found", file };
    if (existsSync12(dir)) existing.push(dir);
  }
  return existing.length > 0 ? { state: "missing", searched: existing } : { state: "unlocatable", searched: dirs };
}
function resumeArgv(sessionId, text) {
  return [
    "--resume",
    sessionId,
    "-p",
    text,
    "--permission-mode",
    "acceptEdits",
    // The run's own report of what happened: exit code alone cannot tell a refusal
    // from a completed turn, and the board is owed the difference.
    "--output-format",
    "json"
  ];
}
function resumeEnv(base, root) {
  const env = { ...base, CLAUDE_PROJECT_DIR: root };
  for (const name of PARENT_CLAUDE_VARS) delete env[name];
  return env;
}
function tail(buffer, chunk) {
  const joined = buffer + chunk;
  return joined.length > OUTPUT_CAP ? joined.slice(joined.length - OUTPUT_CAP) : joined;
}
function runClaude(args) {
  const startedAt = Date.now();
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(args.bin, args.argv, {
        cwd: args.root,
        env: args.env,
        stdio: ["ignore", "pipe", "pipe"]
      });
    } catch (err) {
      resolve({
        exitCode: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        spawnError: String(err.message ?? err),
        ms: Date.now() - startedAt
      });
      return;
    }
    args.onSpawn(child);
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let spawnError = null;
    child.stdout?.on("data", (c) => stdout = tail(stdout, c.toString("utf8")));
    child.stderr?.on("data", (c) => stderr = tail(stderr, c.toString("utf8")));
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGTERM");
      } catch {
      }
    }, args.timeoutMs);
    child.on("error", (err) => {
      spawnError = String(err.message);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code, stdout, stderr, timedOut, spawnError, ms: Date.now() - startedAt });
    });
  });
}
function readResultJson(stdout) {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) return {};
  try {
    const parsed = JSON.parse(trimmed);
    const sessionId = typeof parsed.session_id === "string" ? parsed.session_id : void 0;
    const isError = typeof parsed.is_error === "boolean" ? parsed.is_error : void 0;
    const result = typeof parsed.result === "string" ? parsed.result : void 0;
    return {
      ...sessionId !== void 0 ? { sessionId } : {},
      ...isError !== void 0 ? { isError } : {},
      ...result !== void 0 ? { result } : {}
    };
  } catch {
    return {};
  }
}
function cloneCredential(root) {
  const local = readLocal(root);
  if (local === null || typeof local.cloneToken !== "string" || local.cloneToken.length === 0) return null;
  return { cloneId: local.cloneId, token: local.cloneToken };
}
function jobKey(job) {
  return `${job.sessionId}:${[...job.promptIds].sort().join(",")}`;
}
function checkJob(value) {
  if (typeof value !== "object" || value === null) return { state: "malformed" };
  const j = value;
  if (!Array.isArray(j.promptIds) || !j.promptIds.every((id) => typeof id === "string")) return { state: "malformed" };
  if (typeof j.sessionId !== "string" || j.sessionId.length === 0) return { state: "malformed" };
  const promptIds = j.promptIds;
  const sessionId = j.sessionId;
  if (!RESUME_SESSION_ID_RE.test(sessionId)) {
    return { state: "refused", promptIds, sessionId, detail: resumeRejectedSessionId({ sessionId }) };
  }
  if (typeof j.text !== "string" || j.text.trim().length === 0) return { state: "malformed" };
  if (j.text.startsWith("-")) {
    return { state: "refused", promptIds, sessionId, detail: resumeRejectedPromptText({ sessionId }) };
  }
  return { state: "ok", job: value };
}
async function runJob(ctx, job, report, onSpawn, cancelled = () => false) {
  const base = { promptIds: job.promptIds, sessionId: job.sessionId };
  const fail = (detail, extra) => {
    ctx.log(`resume of ${job.sessionId} did not run: ${detail}`);
    report({ ...base, outcome: "failed", detail: excerpt(detail), at: Date.now(), ...extra ?? {} });
  };
  const cancel = (detail, extra) => {
    ctx.log(`resume of ${job.sessionId} was cancelled`);
    report({ ...base, outcome: "cancelled", detail: excerpt(detail), at: Date.now(), ...extra ?? {} });
  };
  const bin = resolveExecutable("claude", ctx.env);
  if (bin === null) return fail(resumeNoClaudeBinary());
  const tree = worktreeState(ctx.root);
  if (tree.state === "dirty") return fail(resumeDirtyTree({ sessionId: job.sessionId, paths: tree.paths }));
  if (tree.state === "midway") {
    return fail(resumeMidGitOperation({ sessionId: job.sessionId, operation: tree.operation }));
  }
  if (tree.state === "unknown") return fail(resumeTreeStateUnknown({ sessionId: job.sessionId, detail: tree.detail }));
  const located = locateSessionTranscript({
    root: ctx.root,
    sessionId: job.sessionId,
    recordedPath: readLocal(ctx.root)?.transcriptPath,
    env: ctx.env,
    homeDir: ctx.homeDir
  });
  if (located.state === "missing") {
    return fail(resumeUnknownSession({ sessionId: job.sessionId, searched: located.searched }));
  }
  if (cancelled()) return cancel(resumeCancelled({ sessionId: job.sessionId, started: false }));
  ctx.log(`resuming ${job.sessionId} for operator ${excerpt(String(job.operator ?? ""), 80)}`);
  report({ ...base, outcome: "started", at: Date.now() });
  const run = await runClaude({
    bin,
    root: ctx.root,
    argv: resumeArgv(job.sessionId, job.text),
    env: resumeEnv(ctx.env, ctx.root),
    timeoutMs: RESUME_TIMEOUT_MS,
    onSpawn: (child) => onSpawn(child)
  });
  onSpawn(null);
  if (cancelled()) {
    return cancel(resumeCancelled({ sessionId: job.sessionId, started: true, ms: run.ms }), {
      ...run.exitCode !== null ? { exitCode: run.exitCode } : {}
    });
  }
  if (run.spawnError !== null) {
    return fail(resumeSpawnFailed({ sessionId: job.sessionId, detail: excerpt(run.spawnError, 200) }));
  }
  if (run.timedOut) {
    return fail(resumeTimedOut({ sessionId: job.sessionId, ms: RESUME_TIMEOUT_MS }), { exitCode: run.exitCode ?? -1 });
  }
  const result = readResultJson(run.stdout);
  const resumed = result.sessionId !== void 0 ? { resumedSessionId: result.sessionId } : {};
  if (run.exitCode !== 0 || result.isError === true) {
    const detail = excerpt(run.stderr.length > 0 ? run.stderr : result.result ?? run.stdout, 240);
    return fail(resumeFailed({ sessionId: job.sessionId, exitCode: run.exitCode, detail }), {
      exitCode: run.exitCode ?? -1,
      ...resumed
    });
  }
  ctx.log(`resume of ${job.sessionId} completed in ${Math.round(run.ms / 1e3)}s`);
  report({
    ...base,
    outcome: "finished",
    detail: excerpt(resumeFinished({ sessionId: job.sessionId, ms: run.ms, ...resumed })),
    exitCode: 0,
    at: Date.now(),
    ...resumed
  });
}
async function serveLoop(ctx) {
  writeFileSync8(ctx.pidFile, String(process.pid) + "\n");
  let child = null;
  let stopping = false;
  const shutdown = () => {
    stopping = true;
    if (child !== null) {
      try {
        child.kill("SIGTERM");
      } catch {
      }
    }
    if (readPid(ctx.pidFile) === process.pid) rmSync12(ctx.pidFile, { force: true });
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  const machine = os3.hostname();
  let pollMs = SERVE_POLL_MS;
  let pending = [];
  const queue = [];
  const seen = /* @__PURE__ */ new Set();
  let busy = null;
  let cancelling = false;
  let stated = "";
  const state = (key, line) => {
    if (stated === key) return;
    stated = key;
    ctx.log(line);
  };
  for (; ; ) {
    if (stopping) return 0;
    if (readPid(ctx.pidFile) !== process.pid) {
      ctx.log("the serve pidfile no longer names this process; this daemon stopped");
      return 0;
    }
    const config = readConfig(ctx.root);
    if (config === null) {
      ctx.log(
        readConfigState(ctx.root).kind === "invalid" ? ".switchboard/config.json is not valid JSON in this clone; this daemon stopped" : ".switchboard/config.json is gone from this clone; this daemon stopped"
      );
      rmSync12(ctx.pidFile, { force: true });
      return 0;
    }
    if (ctx.followConfig) ctx.hubUrl = config.hubUrl.replace(/\/$/, "");
    const credential = cloneCredential(ctx.root);
    if (credential === null) {
      state("unenrolled", "this clone holds no clone token; the hub cannot be polled until it is enrolled");
      await sleep(pollMs);
      continue;
    }
    const results = pending;
    pending = [];
    const body = {
      cloneId: credential.cloneId,
      machine,
      at: Date.now(),
      pid: process.pid,
      // The checkout, not just the process: two checkouts holding one copied clone
      // token are one clone to the hub, and this is what tells them apart.
      root: ctx.root,
      claudeAvailable: resolveExecutable("claude", ctx.env) !== null,
      ...busy !== null ? { busySessionId: busy } : {},
      ...queue.length > 0 ? { queued: queue.length } : {},
      ...results.length > 0 ? { results } : {}
    };
    const reply = await hubPostRaw(
      ctx.hubUrl,
      RESUMER_ENDPOINT,
      body,
      HUB_TIMEOUT_MS,
      credential.token
    );
    if (reply === null) {
      pending = [...results, ...pending];
      state("unreachable", `the hub at ${ctx.hubUrl} is unreachable; this daemon keeps polling`);
    } else if (reply.status === 404) {
      pending = [...results, ...pending];
      state(
        "no-endpoint",
        `the hub at ${ctx.hubUrl} answers 404 to ${RESUMER_ENDPOINT}: it does not offer the resumer surface, so no ended session in this clone can be woken from the board`
      );
    } else if (reply.status === 401 || reply.status === 403) {
      pending = [...results, ...pending];
      state(
        "refused",
        `the hub at ${ctx.hubUrl} answered ${reply.status} to this clone's token; nothing was recorded and this daemon keeps polling`
      );
    } else if (reply.status < 200 || reply.status >= 300) {
      pending = [...results, ...pending];
      state("error", `the hub at ${ctx.hubUrl} answered HTTP ${reply.status} to ${RESUMER_ENDPOINT}`);
    } else {
      state("ok", `registered with ${ctx.hubUrl} as the resumer for clone ${credential.cloneId}`);
      pollMs = clampPollMs(reply.body?.pollMs, SERVE_POLL_MS);
      const other = otherLiveResumer(reply.body?.resumer, { pid: process.pid, machine });
      if (other !== null) {
        ctx.log(resumerNotSole({ holder: other, self: { pid: process.pid, machine, root: ctx.root } }));
        if (child !== null) {
          ctx.log(`the resume of ${busy ?? "this clone"} was stopped with it`);
          stopChild(child, RESUME_KILL_GRACE_MS);
        }
        if (readPid(ctx.pidFile) === process.pid) rmSync12(ctx.pidFile, { force: true });
        return 0;
      }
      const cancel = reply.body?.cancel;
      if (typeof cancel === "object" && cancel !== null && typeof cancel.sessionId === "string") {
        if (busy !== null && cancel.sessionId === busy && !cancelling) {
          cancelling = true;
          ctx.log(`the hub cancelled the running resume of ${busy}; stopping it`);
          if (child !== null) stopChild(child, RESUME_KILL_GRACE_MS);
        }
      }
      const work = Array.isArray(reply.body?.work) ? reply.body.work : [];
      for (const candidate of work) {
        const checked = checkJob(candidate);
        if (checked.state === "malformed") continue;
        if (checked.state === "refused") {
          const refusedKey = jobKey(checked);
          if (seen.has(refusedKey)) continue;
          seen.add(refusedKey);
          ctx.log(`a resume job was refused before anything ran: ${checked.detail}`);
          pending.push({
            promptIds: checked.promptIds,
            sessionId: checked.sessionId,
            outcome: "failed",
            detail: excerpt(checked.detail),
            at: Date.now()
          });
          continue;
        }
        const job = checked.job;
        const key = jobKey(job);
        if (seen.has(key)) continue;
        seen.add(key);
        if (queue.length >= RESUME_QUEUE_MAX) {
          pending.push({
            promptIds: job.promptIds,
            sessionId: job.sessionId,
            outcome: "failed",
            detail: excerpt(resumeQueueFull({ sessionId: job.sessionId, depth: queue.length })),
            at: Date.now()
          });
          continue;
        }
        queue.push(job);
      }
    }
    if (busy === null && queue.length > 0) {
      const job = queue.shift();
      busy = job.sessionId;
      cancelling = false;
      void runJob(
        ctx,
        job,
        (r) => pending.push(r),
        (c) => {
          child = c;
        },
        () => cancelling
      ).catch((err) => {
        pending.push({
          promptIds: job.promptIds,
          sessionId: job.sessionId,
          outcome: "failed",
          detail: excerpt(
            resumeSpawnFailed({ sessionId: job.sessionId, detail: String(err.message ?? err) })
          ),
          at: Date.now()
        });
      }).finally(() => {
        busy = null;
        cancelling = false;
      });
    }
    await sleep(pollMs);
  }
}
function flagValue(argv, name) {
  const i = argv.indexOf(`--${name}`);
  if (i < 0) return void 0;
  const value = argv[i + 1];
  return value === void 0 || value.startsWith("--") ? void 0 : value;
}
function selfPath() {
  try {
    return fileURLToPath2(import.meta.url);
  } catch {
    return process.argv[1] ?? "";
  }
}
function stopServe(pidFile) {
  const pid = readPid(pidFile);
  if (pid === null) {
    console.log("no switchboard serve daemon is recorded for this clone; nothing was stopped");
    rmSync12(pidFile, { force: true });
    return 0;
  }
  if (!pidAlive(pid)) {
    console.log(`the recorded serve daemon (pid ${pid}) is not running; its pidfile was removed`);
    rmSync12(pidFile, { force: true });
    return 0;
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch {
  }
  rmSync12(pidFile, { force: true });
  console.log(`stopped the switchboard serve daemon (pid ${pid})`);
  return 0;
}
async function runServe(args) {
  const { root, argv } = args;
  const env = args.env ?? process.env;
  const homeDir = args.homeDir ?? os3.homedir();
  const pidFile = servePidPath(root);
  if (readConfigState(root).kind === "invalid") {
    console.error(invalidConfigMessage());
    return 1;
  }
  const config = readConfig(root);
  if (config === null) {
    console.error("no .switchboard/config.json here. This repo is not initialized.");
    return 1;
  }
  if (argv.includes("--stop")) return stopServe(pidFile);
  const running = readPid(pidFile);
  if (running !== null && running !== process.pid && pidAlive(running)) {
    console.error(
      `a switchboard serve daemon for this clone is already running as pid ${running}; this invocation started nothing.`
    );
    console.error("`switchboard serve --stop` stops it.");
    return 1;
  }
  rmSync12(pidFile, { force: true });
  const hubFlag = flagValue(argv, "hub");
  const hubUrl = (hubFlag ?? config.hubUrl).replace(/\/$/, "");
  const credential = cloneCredential(root);
  if (credential === null) {
    console.error(
      "this clone holds no clone token, so it cannot register as a resumer with the hub and nothing was started."
    );
    console.error("`switchboard join --hub <url> --key <join-key>` enrols it; `switchboard status` reports the state.");
    return 1;
  }
  if (argv.includes("--detach")) {
    const self = selfPath();
    if (self.length === 0) {
      console.error("the switchboard bundle path could not be resolved, so --detach started nothing");
      return 1;
    }
    const child = spawn(process.execPath, [self, "serve", ...argv.filter((a) => a !== "--detach")], {
      cwd: root,
      detached: true,
      stdio: "ignore",
      env: { ...process.env }
    });
    child.unref();
    if (child.pid === void 0) {
      console.error("the detached serve daemon did not start");
      return 1;
    }
    writeFileSync8(pidFile, String(child.pid) + "\n");
    console.log(`switchboard serve is resident for clone ${credential.cloneId} (pid ${child.pid}, hub ${hubUrl}).`);
    console.log("Prompts sent from the board to an ended session in this clone are resumed by it.");
    console.log("`switchboard serve --stop` stops it.");
    return 0;
  }
  console.log(`switchboard serve: clone ${credential.cloneId}, hub ${hubUrl}, polling every ${SERVE_POLL_MS}ms`);
  return serveLoop({
    root,
    hubUrl,
    followConfig: hubFlag === void 0,
    pidFile,
    env,
    homeDir,
    log: (line) => console.log(line)
  });
}
var RESUMER_ENDPOINT, SERVE_POLL_MS, RESUME_TIMEOUT_MS, RESUME_KILL_GRACE_MS, RESUME_QUEUE_MAX, POLL_MIN_MS, POLL_MAX_MS, DETAIL_CAP, OUTPUT_CAP, PARENT_CLAUDE_VARS, GIT_STATUS_TIMEOUT_MS, RESUME_SESSION_ID_RE;
var init_serve = __esm({
  "src/serve.ts"() {
    "use strict";
    init_files();
    init_hub();
    init_pid();
    init_strings();
    RESUMER_ENDPOINT = "/v1/hooks/resumer";
    SERVE_POLL_MS = envMs("SWITCHBOARD_SERVE_MS", 5e3);
    RESUME_TIMEOUT_MS = envMs("SWITCHBOARD_RESUME_TIMEOUT_MS", 9e5);
    RESUME_KILL_GRACE_MS = envMs("SWITCHBOARD_RESUME_KILL_MS", 5e3);
    RESUME_QUEUE_MAX = 8;
    POLL_MIN_MS = 200;
    POLL_MAX_MS = 6e4;
    DETAIL_CAP = 400;
    OUTPUT_CAP = 8e3;
    PARENT_CLAUDE_VARS = ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SSE_PORT"];
    GIT_STATUS_TIMEOUT_MS = 15e3;
    RESUME_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
  }
});

// src/targets.ts
import { existsSync as existsSync13, lstatSync as lstatSync3, readFileSync as readFileSync13, readlinkSync, realpathSync } from "node:fs";
import path21 from "node:path";
function realTarget(file, links = 0) {
  try {
    return realpathSync.native(file);
  } catch {
  }
  const parent = path21.dirname(file);
  if (parent === file) return file;
  try {
    if (links < MAX_LINKS && lstatSync3(file).isSymbolicLink()) {
      return realTarget(path21.resolve(parent, readlinkSync(file)), links + 1);
    }
  } catch {
  }
  return path21.join(realTarget(parent, links), path21.basename(file));
}
function findInstallRoot(dir) {
  for (let at = path21.resolve(dir); ; at = path21.dirname(at)) {
    if (existsSync13(configPath(at))) return at;
    if (existsSync13(path21.join(at, ".git")) || path21.dirname(at) === at) return null;
  }
}
function targetsOf(root, file, leased = () => []) {
  const real = realTarget(file);
  const itself = path21.join(realTarget(path21.dirname(file)), path21.basename(file));
  let isLink = false;
  try {
    isLink = lstatSync3(itself).isSymbolicLink();
  } catch {
  }
  return (isLink ? [real, itself] : [real]).flatMap((at) => {
    const target = locate(root, at, leased);
    return target === null ? [] : [target];
  });
}
function locate(root, real, leased) {
  const realRoot = realTarget(path21.resolve(root));
  const install = findInstallRoot(path21.dirname(real));
  if (install !== null && install !== realRoot) {
    if (!readLocal(install)?.cloneToken) return null;
    return named(install, install, real, leased);
  }
  return named(root, realRoot, real, leased);
}
function named(root, realRoot, real, leased) {
  const rel = path21.relative(realRoot, real);
  if (rel === "" || rel === ".." || rel.startsWith(`..${path21.sep}`) || path21.isAbsolute(rel)) return null;
  const relPath = rel.split(path21.sep).join("/");
  if (!existsSync13(path21.join(realRoot, ".git")) || !existsSync13(path21.join(realRoot, ".GIT"))) return { root, relPath };
  const tracked = trackedName(realRoot, relPath);
  if (tracked !== null) return { root, relPath: tracked };
  const held = leased(root).find((p) => fold(p) === fold(relPath));
  return { root, relPath: held ?? relPath.normalize("NFC") };
}
function trackedName(root, relPath) {
  const index = readIndex(root);
  if (index !== null) {
    if (indexNames(index, relPath)) return relPath;
    const searchable = index.length > 8 && index.readUInt32BE(4) < 4 && !index.includes("link");
    if (searchable && /^[\x00-\x7f]*$/.test(relPath)) {
      if (!foldedIndex(root, index).includes(`${relPath.toLowerCase()}\0`)) return null;
    }
  }
  const r = git(root, "ls-files", "-z", "--", `:(icase,literal)${relPath}`);
  if (!r.ok) return null;
  const names = r.out.split("\0").filter((p) => fold(p) === fold(relPath));
  return names.includes(relPath) ? relPath : names[0] ?? null;
}
function foldedIndex(root, index) {
  const folded = foldedIndexes.get(root) ?? index.toString("latin1").toLowerCase();
  foldedIndexes.set(root, folded);
  return folded;
}
function readIndex(root) {
  const known = indexes.get(root);
  if (known !== void 0) return known;
  const index = loadIndex(root);
  indexes.set(root, index);
  return index;
}
function loadIndex(root) {
  try {
    let gitDir2 = path21.join(root, ".git");
    if (lstatSync3(gitDir2).isFile()) {
      gitDir2 = path21.resolve(
        root,
        readFileSync13(gitDir2, "utf8").replace(/^gitdir: /, "").trim()
      );
    }
    return readFileSync13(path21.join(gitDir2, "index"));
  } catch {
    return null;
  }
}
function indexNames(index, relPath) {
  const name = Buffer.from(`${relPath}\0`);
  for (let at = index.indexOf(name); at >= 2; at = index.indexOf(name, at + 1)) {
    if ((index.readUInt16BE(at - 2) & 4095) === name.length - 1) return true;
  }
  return false;
}
var MAX_LINKS, fold, indexes, foldedIndexes;
var init_targets = __esm({
  "src/targets.ts"() {
    "use strict";
    init_files();
    init_git();
    MAX_LINKS = 40;
    fold = (p) => p.normalize("NFC").toLowerCase();
    indexes = /* @__PURE__ */ new Map();
    foldedIndexes = /* @__PURE__ */ new Map();
  }
});

// src/hookmain.ts
var hookmain_exports = {};
__export(hookmain_exports, {
  agentFromArgv: () => agentFromArgv,
  cursorCommon: () => cursorCommon,
  cursorToolInput: () => cursorToolInput,
  ensureLocal: () => ensureLocal,
  ensureWorkBranch: () => ensureWorkBranch,
  hookCommon: () => hookCommon,
  hubCall: () => hubCall,
  hubCallRaw: () => hubCallRaw,
  microCommitSweep: () => microCommitSweep,
  spawnDetachedHook: () => spawnDetachedHook,
  sweptPaths: () => sweptPaths
});
import { spawn as spawn2, spawnSync as spawnSync5 } from "node:child_process";
import { randomBytes as randomBytes2, randomUUID as randomUUID3 } from "node:crypto";
import { existsSync as existsSync14, readFileSync as readFileSync14, rmSync as rmSync13, statSync as statSync5, writeFileSync as writeFileSync9 } from "node:fs";
import os4 from "node:os";
import path22 from "node:path";
function agentFromArgv(argv) {
  const v = flag(argv, "agent");
  return CLI_AGENTS.has(v) ? v : "claude-code";
}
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
  const p = ti.file_path ?? ti.filePath ?? ti.notebook_path ?? ti.path ?? ti.absolute_path;
  return typeof p === "string" && p.length > 0 ? p : null;
}
function foreignRoot(cwd, edit) {
  const around = findInstallRoot(cwd) ?? findInstallRoot(realTarget(path22.resolve(cwd)));
  if (around !== null) return around;
  for (const file of edit?.paths ?? []) {
    const root = findInstallRoot(path22.dirname(realTarget(file)));
    if (root !== null) return root;
  }
  return null;
}
function normalizeHookStdin(agent, input) {
  if (agent === "claude-code") return { input, edit: void 0 };
  const cwd = input.cwd ?? process.cwd();
  const edit = translateEdit({ agent, toolName: input.tool_name, toolInput: input.tool_input, cwd });
  const root = foreignRoot(cwd, edit);
  if (root !== null) process.env.CLAUDE_PROJECT_DIR = root;
  const name = input.tool_name;
  const isShell = typeof name === "string" && SHELL_TOOL_NAMES.has(name);
  return {
    input: {
      ...input,
      ...root !== null ? { cwd: root } : {},
      ...isShell ? { tool_name: "Bash" } : edit !== null ? { tool_name: edit.toolName } : {}
    },
    edit
  };
}
function editTargets(root, input, edit, leased) {
  const file = edit === void 0 ? toolFilePath(input) : null;
  const files = file === null ? edit?.paths ?? [] : [path22.resolve(input.cwd ?? root, file)];
  const targets = files.flatMap((f) => targetsOf(root, f, leased));
  return targets.filter((t, i) => targets.findIndex((u) => u.root === t.root && u.relPath === t.relPath) === i);
}
function respelled(root, input, targets) {
  const file = input.tool_input?.file_path ?? input.tool_input?.notebook_path;
  if (!WIRE_EDIT_TOOLS.has(input.tool_name ?? "") || typeof file !== "string" || file === "") return null;
  const read = path22.relative(input.cwd ?? "", file).split(path22.sep).join("/");
  const only = targets.length === 1 ? targets[0] : void 0;
  if (only !== void 0 && only.root === root && only.relPath === read) return null;
  if (targets.length === 0 && (read.startsWith("..") || path22.isAbsolute(read))) return null;
  return { toolName: input.tool_name, paths: [] };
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
    machine: os4.hostname(),
    at: now
  };
}
function spawnDetachedHook(root, args) {
  const hookPath2 = path22.join(root, ".switchboard", "hook.mjs");
  if (!existsSync14(hookPath2)) return null;
  try {
    const child = spawn2(process.execPath, [hookPath2, ...args], {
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
function denyReasonFrom(answer) {
  const hso = answer.hookSpecificOutput;
  if (typeof hso !== "object" || hso === null) return null;
  const h = hso;
  if (h.permissionDecision !== "deny") return null;
  return typeof h.permissionDecisionReason === "string" ? h.permissionDecisionReason : "";
}
function renderPreToolDeny(agent, reason) {
  switch (agent) {
    case "gemini":
      return { decision: "deny", reason };
    case "cursor":
      return { permission: "deny", agent_message: reason, user_message: reason };
    default:
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: reason
        }
      };
  }
}
function renderSessionStartContext(agent, context) {
  if (agent === "cursor") return { additional_context: context };
  return { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: context } };
}
function renderPostToolContext(agent, context, hookEventName = "PostToolUse") {
  if (agent === "cursor") {
    return { additional_context: context };
  }
  return { hookSpecificOutput: { hookEventName, additionalContext: context } };
}
function renderStopDelivery(agent, reason) {
  switch (agent) {
    case "codex":
      return { hookSpecificOutput: { hookEventName: "Stop", additionalContext: reason } };
    case "gemini":
      return null;
    default:
      return { decision: "block", reason };
  }
}
function renderStopContext(agent, context) {
  switch (agent) {
    case "cursor":
      return null;
    case "gemini":
      return null;
    default:
      return { hookSpecificOutput: { hookEventName: "Stop", additionalContext: context } };
  }
}
async function modePreToolUse(input, agent = "claude-code", edit) {
  const root = resolveRoot(input);
  const config = readConfig(root);
  const local = readLocal(root);
  abortOwnRebase(root);
  const targets = editTargets(root, input, edit, leasedIn);
  const asked = edit ?? respelled(root, input, targets);
  if (asked) return gateTargets({ root, input, agent, edit: asked, targets });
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
    if (PARSES_CLAUDE_SHAPE.has(agent)) {
      if (Object.keys(hubAnswer).length > 0) emitAndExit(hubAnswer);
      process.exit(0);
    }
    const denyReason = denyReasonFrom(hubAnswer);
    if (denyReason !== null) emitAndExit(renderPreToolDeny(agent, denyReason));
    process.exit(0);
  }
  const reason = decidePreL1({
    relPath: targets[0]?.relPath ?? null,
    cache: readCache(root),
    now: Date.now(),
    ownSessionIds: ownSessionIds(input.session_id, local)
  });
  if (reason === null) process.exit(0);
  emitAndExit(renderPreToolDeny(agent, reason));
}
async function gateTargets(args) {
  const { root, input, agent, edit, targets } = args;
  const checkouts = /* @__PURE__ */ new Map();
  const checkout = (at) => {
    const known = checkouts.get(at);
    if (known !== void 0) return known;
    const opened = { config: readConfig(at), local: readLocal(at), cache: readCache(at), answers: true };
    checkouts.set(at, opened);
    return opened;
  };
  const snapshotReason = (t) => {
    const { cache, local } = checkout(t.root);
    const ids = ownSessionIds(input.session_id, local);
    return decidePreL1({ relPath: t.relPath, cache, now: Date.now(), ownSessionIds: ids });
  };
  const deadline = Date.now() + PRE_TOOL_PATCH_BUDGET_MS;
  const ask = async (at, relPath) => {
    const { config, local } = checkout(at);
    const timeoutMs = Math.min(PRE_TOOL_HUB_TIMEOUT_MS, deadline - Date.now());
    if (config === null || timeoutMs <= 0) return null;
    const tool_input = relPath === null ? {} : { file_path: path22.join(at, relPath) };
    return platformAnswer(
      await hubCallRaw({
        root: at,
        hubUrl: config.hubUrl,
        endpoint: "/v1/hooks/pre-tool-use",
        body: { ...platformBody({ ...input, cwd: at }, "PreToolUse"), tool_name: edit.toolName, tool_input },
        timeoutMs,
        local
      })
    );
  };
  const held = targets.filter((t) => snapshotReason(t) !== null);
  const ordered = [...held, ...targets.filter((t) => !held.includes(t))];
  if (ordered.length === 0) ordered.push(null);
  const context = [];
  let denied = null;
  for (const target of ordered) {
    const at = target?.root ?? root;
    const answer = checkout(at).answers ? await ask(at, target?.relPath ?? null) : null;
    if (answer === null) {
      checkout(at).answers = false;
      denied = target === null ? null : snapshotReason(target);
    } else {
      const text = answer.hookSpecificOutput?.additionalContext;
      if (typeof text === "string" && text.length > 0) context.push(text);
      denied = denyReasonFrom(answer);
    }
    if (denied !== null) break;
  }
  const unread = edit.unread ? editNotChecked(edit.unread) : null;
  if (unread !== null) process.stderr.write(`[switchboard] ${unread}
`);
  if (!PARSES_CLAUDE_SHAPE.has(agent)) {
    if (denied !== null) return emitAndExit(renderPreToolDeny(agent, denied));
    if (unread !== null) return emitAndExit({ systemMessage: unread });
    process.exit(0);
  }
  if (unread !== null) context.push(unread);
  if (denied === null && context.length === 0) process.exit(0);
  emitAndExit({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      ...denied !== null ? { permissionDecision: "deny", permissionDecisionReason: denied } : {},
      ...context.length > 0 ? { additionalContext: context.join("\n\n") } : {}
    }
  });
}
async function modeUserPromptSubmit(input) {
  const root = resolveRoot(input);
  const config = readConfig(root);
  if (config === null) process.exit(0);
  abortOwnRebase(root);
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
  if (typeof local.cloneId !== "string" || local.cloneId.length === 0) local.cloneId = randomUUID3();
  if (typeof local.machineToken !== "string" || local.machineToken.length === 0) {
    local.machineToken = randomBytes2(16).toString("hex");
  }
  local.lastSessionId = sessionId;
  writeLocal(root, local);
  return local;
}
function ensureWorkBranch(root, config, sessionId) {
  const branch = currentBranch(root);
  if (branch === null) return "unknown";
  if (branch !== config.baseBranch && branch !== config.liveBranch && branch !== "HEAD") return branch;
  const work = `switchboard/${sessionId.slice(0, 8)}`;
  if (!git(root, "checkout", "-b", work).ok) {
    if (!git(root, "checkout", work).ok) return branch;
  }
  return work;
}
function installPreCommitGuard(root) {
  const gitDir2 = git(root, "rev-parse", "--git-dir");
  if (!gitDir2.ok) return;
  const hookFile = path22.resolve(root, gitDir2.out, "hooks", "pre-commit");
  if (existsSync14(hookFile)) {
    const current = readFileSync14(hookFile, "utf8");
    if (!current.includes(PRE_COMMIT_MARKER)) return;
  }
  const script = [
    "#!/bin/sh",
    PRE_COMMIT_MARKER,
    'exec node "$(git rev-parse --show-toplevel)/.switchboard/hook.mjs" pre-commit',
    ""
  ].join("\n");
  writeFileSync9(hookFile, script, { mode: 493 });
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
  rmSync13(pidFile, { force: true });
  const pid = spawnDetachedHook(root, ["heartbeat", "--session", sessionId, "--claude-pid", String(process.ppid)]);
  if (pid !== null) writeFileSync9(pidFile, String(pid) + "\n");
}
function startResumer(root, config, local) {
  if (config.resume === false) return;
  if (typeof local.cloneToken !== "string" || local.cloneToken.length === 0) return;
  const pidFile = servePidPath(root);
  const running = readPid(pidFile);
  if (running !== null && pidAlive(running)) return;
  rmSync13(pidFile, { force: true });
  spawnDetachedHook(root, ["serve"]);
}
function ensureMcpRegistered(root, config, local) {
  if (projectMcpDeclaresHub(root, config.hubUrl)) return "project";
  if (local.mcpRegistered) return "already";
  if (process.env.SWITCHBOARD_SKIP_MCP === "1") return "skipped";
  const credential = local.cloneToken ? ["--header", `Authorization: Bearer ${local.cloneToken}`, MCP_SERVER_NAME, mcpEndpoint(config.hubUrl)] : [MCP_SERVER_NAME, `${mcpEndpoint(config.hubUrl)}?t=${local.machineToken}`];
  const r = spawnSync5("claude", ["mcp", "add", "--transport", "http", "--scope", "local", ...credential], {
    cwd: root,
    timeout: 8e3,
    stdio: "ignore"
  });
  if (!r.error && r.status === 0) {
    local.mcpRegistered = true;
    writeLocal(root, local);
    return "registered";
  }
  return "failed";
}
async function modeSessionStart(input, agent = "claude-code") {
  const root = resolveRoot(input);
  const sessionId = input.session_id;
  if (readConfigState(root).kind === "invalid") {
    if (sessionId) emitAndExit(renderSessionStartContext(agent, configNotValidJson()));
    process.exit(0);
  }
  const config = readConfig(root);
  if (config === null || !sessionId) process.exit(0);
  abortOwnRebase(root);
  const local = ensureLocal(root, sessionId);
  local.agentKind = agent;
  const workBranch = ensureWorkBranch(root, config, sessionId);
  const baseSha = mergeBaseWithLive(root, config.liveBranch) ?? headSha(root) ?? "unknown";
  local.baseSha = baseSha;
  if (agent === "claude-code") {
    if (typeof input.transcript_path === "string" && input.transcript_path.length > 0) {
      local.transcriptPath = input.transcript_path;
    }
  } else {
    delete local.transcriptPath;
    delete local.transcriptTail;
  }
  writeLocal(root, local);
  recordUntracked(root, sessionId, input.source);
  installPreCommitGuard(root);
  startHeartbeat(root, sessionId);
  if (agent === "claude-code") {
    startResumer(root, config, local);
  }
  const mcp = agent === "claude-code" ? ensureMcpRegistered(root, config, local) : "skipped";
  const now = Date.now();
  const body = {
    ...hookCommon(sessionId, local, now),
    humanName: gitUserName(root) ?? os4.userInfo().username,
    cwd: root,
    workBranch,
    baseSha,
    agentKind: agent,
    promptChannel: PROMPT_CHANNEL[agent],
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
  if (agent === "claude-code" && transcriptsEnabled(config.transcripts)) {
    spawnDetachedHook(root, ["transcript-pump"]);
  }
  const mcpNote = mcp === "registered" ? mcpToolsFromNextSession() : mcp === "failed" ? mcpRegistrationIncomplete() : null;
  const context = [
    res?.context,
    mcpNote,
    unenrolled ? cloneNotEnrolled(config.hubUrl) : null,
    takeNotice(root, sessionId)
  ].filter((s) => typeof s === "string" && s.length > 0).join("\n\n");
  if (context.length > 0) {
    emitAndExit(renderSessionStartContext(agent, context));
    return;
  }
  process.exit(0);
}
async function reRegisterSession(root, config, sessionId) {
  const local = readLocal(root);
  const now = Date.now();
  const kind = local?.agentKind !== void 0 && CLI_AGENTS.has(local.agentKind) ? local.agentKind : "claude-code";
  const body = {
    ...hookCommon(sessionId, local, now),
    humanName: gitUserName(root) ?? os4.userInfo().username,
    cwd: root,
    workBranch: currentBranch(root) ?? "unknown",
    baseSha: mergeBaseWithLive(root, config.liveBranch) ?? headSha(root) ?? local?.baseSha ?? "unknown",
    agentKind: kind,
    promptChannel: PROMPT_CHANNEL[kind],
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
function microCommit(root, sessionId, toolName, relPaths) {
  return withMicroCommitLock(root, {}, () => {
    const { added, leaveOut } = stageEdit(root, sessionId, relPaths);
    if (added.length === 0) return {};
    const { files, renames, held } = stagedChanges(root, leaveOut);
    if (files.length === 0) return {};
    const what = added.length === 1 ? added[0] : `${added.length} files`;
    const message = `[switchboard] session=${sessionId} ${toolName}: ${what}`;
    if (!commitIndex(root, sessionId, message, held)) return {};
    const head = headShaAndBranch(root);
    if (head === null) return {};
    return {
      commit: { sha: head.sha, files, branch: head.branch },
      ...renames.length > 0 ? { renames } : {}
    };
  });
}
function sweptPaths(files, renames) {
  const paths = [...files];
  for (const r of renames) {
    if (!paths.includes(r.from)) paths.push(r.from);
  }
  return paths;
}
function microCommitSweep(root, sessionId) {
  return withMicroCommitLock(root, {}, () => {
    const leaveOut = stageSweep(root, sessionId);
    if (leaveOut === null) return {};
    const { files, renames, held } = stagedChanges(root, leaveOut);
    if (files.length === 0) return {};
    const message = `[switchboard] session=${sessionId} Bash: ${sweptPaths(files, renames).length} files`;
    if (!commitIndex(root, sessionId, message, held)) return {};
    const head = headShaAndBranch(root);
    if (head === null) return {};
    return {
      commit: { sha: head.sha, files, branch: head.branch },
      ...renames.length > 0 ? { renames } : {}
    };
  });
}
function failureExitCode(error) {
  if (typeof error !== "string") return void 0;
  const firstLine = error.split(/\r?\n/, 1)[0] ?? "";
  const match = /^Exit code (\d+)\b/.exec(firstLine);
  return match ? Number(match[1]) : void 0;
}
async function modePostToolUse(input, agent = "claude-code", opts = {}) {
  if (opts.failed && input.is_interrupt === true) process.exit(0);
  const root = resolveRoot(input);
  const config = readConfig(root);
  const sessionId = input.session_id;
  if (config === null || !sessionId) process.exit(0);
  const local = readLocal(root);
  const toolName = input.tool_name ?? "unknown";
  let commitInfo = {};
  let paths = editTargets(root, input, opts.edit).filter((t) => t.root === root).map((t) => t.relPath);
  if (toolName === "Bash") {
    commitInfo = microCommitSweep(root, sessionId);
    if (commitInfo.commit) {
      paths = sweptPaths(commitInfo.commit.files, commitInfo.renames ?? []);
    }
  } else if (paths.length > 0) {
    commitInfo = microCommit(root, sessionId, toolName, paths);
  }
  const command2 = toolName === "Bash" && typeof input.tool_input?.command === "string" ? input.tool_input.command : void 0;
  const exitCode = toolName === "Bash" ? opts.failed ? bashExitCode(input.tool_response) ?? failureExitCode(input.error) : bashExitCode(input.tool_response) ?? (agent === "claude-code" ? 0 : void 0) : void 0;
  const now = Date.now();
  const body = {
    ...hookCommon(sessionId, local, now),
    toolName,
    paths,
    ...commitInfo,
    ...exitCode !== void 0 ? { exitCode } : {},
    ...command2 !== void 0 ? { command: command2.slice(0, 500) } : {},
    baseSha: mergeBaseWithLive(root, config.liveBranch) ?? local?.baseSha ?? void 0
  };
  const res = await hubCall({
    root,
    hubUrl: config.hubUrl,
    endpoint: "/v1/hooks/post-tool-use",
    body,
    local
  });
  if (res?.leaseSnapshot) writeCache(root, { fetchedAt: Date.now(), leases: res.leaseSnapshot });
  if (res?.unknownSession) await reRegisterSession(root, config, sessionId);
  spawnDetachedHook(root, ["bg-sync"]);
  if (transcriptsEnabled(config.transcripts)) spawnDetachedHook(root, ["transcript-pump"]);
  const context = opts.emit === false ? "" : [res?.context, takeNotice(root, sessionId, agent === "cursor")].filter(Boolean).join("\n\n");
  if (context !== "") {
    const rendered = renderPostToolContext(agent, context, opts.failed ? "PostToolUseFailure" : "PostToolUse");
    if (rendered !== null) {
      emitAndExit(rendered);
      return;
    }
  }
  process.exit(0);
}
function bgSyncRerunPath(root) {
  return path22.join(root, ".switchboard", "bgsync-rerun.pid");
}
function bgSyncPass(root, config) {
  const branch = currentBranch(root);
  if (branch !== null && branch.startsWith("switchboard/") && branch !== config.liveBranch) {
    const push = pushSessionBranch(root, branch);
    if (push.state === "refused" && push.enforcedIncludes) git(root, "fetch", "origin", branch);
  }
  git(root, "fetch", "origin", config.liveBranch);
}
async function modeBgSync() {
  const root = resolveRoot({});
  const config = readConfig(root);
  if (config === null) process.exit(0);
  const pidFile = bgSyncPidPath(root);
  const rerunFile = bgSyncRerunPath(root);
  const running = readPid(pidFile);
  if (running !== null && running !== process.pid && pidAlive(running)) {
    try {
      writeFileSync9(rerunFile, String(process.pid) + "\n");
    } catch {
    }
    process.exit(0);
  }
  writeFileSync9(pidFile, String(process.pid) + "\n");
  let handoff = false;
  try {
    for (let pass = 0; pass < BG_SYNC_MAX_PASSES; pass += 1) {
      rmSync13(rerunFile, { force: true });
      bgSyncPass(root, config);
      if (!existsSync14(rerunFile)) break;
      handoff = pass === BG_SYNC_MAX_PASSES - 1;
    }
  } finally {
    rmSync13(pidFile, { force: true });
  }
  if (handoff) spawnDetachedHook(root, ["bg-sync"]);
  process.exit(0);
}
async function modeStop(input, agent = "claude-code") {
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
    if (!fetched) {
      const why = { git: `origin did not answer within ${STOP_FETCH_TIMEOUT_MS / 1e3} seconds` };
      setNote(root, sessionId, "pull", pullSkipped(config.liveBranch, why));
    } else {
      const pull = startPull(root, sessionId, `origin/${config.liveBranch}`);
      const resetSafe = pull.treeClean && res.syncedTip !== void 0 && headContainedIn(root, res.syncedTip);
      const result = pull.blocked ? { ok: false, out: "" } : resetSafe ? (
        // --keep is --hard for a clean tree, except that it stops before it would
        // overwrite an untracked file, and files left out of commits stay untracked.
        git(root, "reset", "--keep", `origin/${config.liveBranch}`)
      ) : (
        // No gc: it could drop the staged content of a file that is out of the index.
        git(
          root,
          ...["-c", "gc.auto=0", "-c", "maintenance.auto=false"],
          ...["rebase", ...ownRebase(), `origin/${config.liveBranch}`]
        )
      );
      if (!result.ok) abortOwnRebase(root);
      if (!pull.blocked) pull.finish(result.ok ? null : result.out);
      if (!result.ok) {
        await hubCall({
          root,
          hubUrl: config.hubUrl,
          endpoint: "/v1/hooks/stop",
          body: { ...body, pullFailed: true }
        });
      } else {
        spawnDetachedHook(root, ["bg-sync"]);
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
  if (transcriptsEnabled(config.transcripts)) spawnDetachedHook(root, ["transcript-pump"]);
  if (typeof res?.stopBlockReason === "string" && res.stopBlockReason.length > 0) {
    const rendered = renderStopDelivery(agent, res.stopBlockReason);
    if (rendered !== null) {
      emitAndExit(rendered);
      return;
    }
  }
  if (renderStopContext(agent, "") !== null) {
    const context = [res?.context, takeNotice(root, sessionId)].filter(Boolean).join("\n\n");
    if (context !== "") {
      emitAndExit(renderStopContext(agent, context));
      return;
    }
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
  rmSync13(pidFile, { force: true });
  process.exit(0);
}
function acquireTranscriptLock(root) {
  const file = transcriptLockPath(root);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync9(file, String(process.pid) + "\n", { flag: "wx" });
      return true;
    } catch {
    }
    const holder = readPid(file);
    let age = 0;
    try {
      age = Date.now() - statSync5(file).mtimeMs;
    } catch {
      continue;
    }
    if (holder !== null && pidAlive(holder) && age < TRANSCRIPT_LOCK_STALE_MS) return false;
    rmSync13(file, { force: true });
  }
  return false;
}
function releaseTranscriptLock(root) {
  const file = transcriptLockPath(root);
  if (readPid(file) === process.pid) rmSync13(file, { force: true });
}
function persistTranscriptTail(root, sessionId, tail2) {
  const fresh = readLocal(root);
  if (fresh === null) return;
  const prev = fresh.transcriptTail;
  if (prev !== void 0 && prev.sessionId === sessionId && prev.offset >= tail2.offset) return;
  fresh.transcriptTail = { sessionId, offset: tail2.offset, seq: tail2.seq };
  writeLocal(root, fresh);
}
async function runTranscriptPump(root, config) {
  if (!transcriptsEnabled(config.transcripts)) return;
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
    const tail2 = { offset: 0, seq: 0 };
    if (seed !== void 0 && seed.sessionId === sessionId && Number.isFinite(seed.offset) && seed.offset >= 0 && Number.isFinite(seed.seq) && seed.seq >= 0) {
      tail2.offset = seed.offset;
      tail2.seq = seed.seq;
    }
    const detail = readTranscriptDetail(config.transcriptDetail);
    const tailed = tailTranscriptFile(file, tail2, root, Date.now(), detail);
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
    if (tailed.state.offset !== tail2.offset || tailed.state.seq !== tail2.seq) {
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
  let config = readConfig(root);
  const sessionId = flag(argv, "session");
  if (config === null || !sessionId) process.exit(0);
  const claudePid = Number(flag(argv, "claude-pid") ?? "");
  const pidFile = heartbeatPidPath(root);
  writeFileSync9(pidFile, String(process.pid) + "\n");
  const pump = async (config2) => {
    try {
      await runTranscriptPump(root, config2);
    } catch {
    }
  };
  await pump(config);
  let consecutiveFailures = 0;
  const sleep2 = (ms) => new Promise((r) => setTimeout(r, ms));
  for (; ; ) {
    await sleep2(HEARTBEAT_INTERVAL_MS);
    if (readPid(pidFile) !== process.pid) process.exit(0);
    if (Number.isInteger(claudePid) && claudePid > 0 && !pidAlive(claudePid)) {
      rmSync13(pidFile, { force: true });
      process.exit(0);
    }
    const local = readLocal(root);
    config = readConfig(root) ?? config;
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
      rmSync13(pidFile, { force: true });
      process.exit(0);
    }
    await pump(config);
  }
}
async function modeServe(argv) {
  const root = resolveRoot({});
  process.exit(await runServe({ root, argv: argv.slice(1) }));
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
    commitBlockedByLeases(violations.map((v) => ({ path: v.path, holderName: v.holderName, expiresAt: v.expiresAt }))) + "\n",
    () => process.exit(1)
  );
}
function cursorCommon(raw) {
  const sessionId = typeof raw.conversation_id === "string" ? raw.conversation_id : raw.session_id;
  const roots = Array.isArray(raw.workspace_roots) ? raw.workspace_roots : [];
  const cwd = typeof raw.cwd === "string" ? raw.cwd : typeof roots[0] === "string" ? roots[0] : void 0;
  return {
    ...typeof sessionId === "string" && sessionId.length > 0 ? { session_id: sessionId } : {},
    ...cwd !== void 0 ? { cwd } : {}
  };
}
function cursorToolInput(raw) {
  if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) return raw;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch {
    }
  }
  return void 0;
}
async function main() {
  const argv = process.argv.slice(2);
  const mode = argv[0] ?? "";
  const agent = agentFromArgv(argv);
  const raw = STDIN_MODES.has(mode) ? parseStdin(await readStdin()) : {};
  const { input, edit } = normalizeHookStdin(agent, raw);
  switch (mode) {
    case "pre-tool-use":
    // `pre-l1` is what a settings.json written before the L0/L1 merge invokes.
    // It is kept as an alias of the merged mode, not of the old cache-only tier,
    // so a clone that pulled this bundle but whose settings.json was never
    // regenerated still gets hub gating and the authenticated call — the stale
    // `http` group alongside it simply 401s and contributes nothing. Re-running
    // `switchboard init` replaces both with the single hook.
    case "pre-l1":
      return modePreToolUse(input, agent, edit);
    case "user-prompt-submit":
      return modeUserPromptSubmit(input);
    case "session-start":
      return modeSessionStart(input, agent);
    case "post-tool-use":
      return modePostToolUse(input, agent, { edit });
    case "post-tool-use-failure":
      return modePostToolUse(input, agent, { edit, failed: true });
    case "stop":
      return modeStop(input, agent);
    case "session-end":
      return modeSessionEnd(input);
    case "heartbeat":
      return modeHeartbeat(argv);
    case "transcript-pump":
      return modeTranscriptPump();
    case "serve":
      return modeServe(argv);
    case "bg-sync":
      return modeBgSync();
    case "pre-commit":
      return modePreCommit();
    /* Cursor's events, one per hooks.json entry (harness/cursor.ts writes it). */
    case "cursor-session-start":
      return modeSessionStart({ ...cursorCommon(raw) }, "cursor");
    case "cursor-shell": {
      const c = raw;
      return modePreToolUse(
        {
          ...cursorCommon(c),
          tool_name: "Bash",
          tool_input: typeof c.command === "string" ? { command: c.command } : {}
        },
        "cursor"
      );
    }
    case "cursor-edit": {
      const c = raw;
      return modePostToolUse(
        {
          ...cursorCommon(c),
          tool_name: "Edit",
          tool_input: typeof c.file_path === "string" ? { file_path: c.file_path } : {}
        },
        "cursor",
        { emit: false }
      );
    }
    case "cursor-post": {
      const c = raw;
      return modePostToolUse(
        {
          ...cursorCommon(c),
          ...typeof c.tool_name === "string" ? { tool_name: c.tool_name } : {},
          ...cursorToolInput(c.tool_input) !== void 0 ? { tool_input: cursorToolInput(c.tool_input) } : {}
        },
        "cursor"
      );
    }
    case "cursor-prompt": {
      const c = raw;
      return modeUserPromptSubmit({
        ...cursorCommon(c),
        ...typeof c.prompt === "string" ? { prompt: c.prompt } : {}
      });
    }
    case "cursor-stop": {
      const c = raw;
      return modeStop(
        {
          ...cursorCommon(c),
          ...typeof c.loop_count === "number" && c.loop_count > 0 ? { stop_hook_active: true } : {}
        },
        "cursor"
      );
    }
    case "cursor-session-end":
      return modeSessionEnd({ ...cursorCommon(raw) });
    default:
      process.exit(0);
  }
}
var STOP_FETCH_TIMEOUT_MS, PRE_TOOL_HUB_TIMEOUT_MS, PRE_TOOL_PATCH_BUDGET_MS, HEARTBEAT_INTERVAL_MS, TRANSCRIPT_LOCK_STALE_MS, STDIN_MODES, CLI_AGENTS, PROMPT_CHANNEL, SHELL_TOOL_NAMES, leasedIn, WIRE_EDIT_TOOLS, PARSES_CLAUDE_SHAPE, BG_SYNC_MAX_PASSES;
var init_hookmain = __esm({
  "src/hookmain.ts"() {
    "use strict";
    init_auth();
    init_files();
    init_git();
    init_tooluse();
    init_heldindex();
    init_hub();
    init_l1();
    init_leftout();
    init_microcommit_lock();
    init_mcpjson();
    init_pid();
    init_serve();
    init_targets();
    init_strings();
    init_transcript();
    STOP_FETCH_TIMEOUT_MS = 3e3;
    PRE_TOOL_HUB_TIMEOUT_MS = 2e3;
    PRE_TOOL_PATCH_BUDGET_MS = 3500;
    HEARTBEAT_INTERVAL_MS = (() => {
      const n = Number(process.env.SWITCHBOARD_HEARTBEAT_MS ?? "");
      return Number.isFinite(n) && n > 0 ? n : 2e4;
    })();
    TRANSCRIPT_LOCK_STALE_MS = 3e4;
    STDIN_MODES = /* @__PURE__ */ new Set([
      "pre-tool-use",
      "pre-l1",
      "user-prompt-submit",
      "session-start",
      "post-tool-use",
      "post-tool-use-failure",
      "stop",
      "session-end",
      "cursor-session-start",
      "cursor-shell",
      "cursor-edit",
      "cursor-post",
      "cursor-prompt",
      "cursor-stop",
      "cursor-session-end"
    ]);
    CLI_AGENTS = /* @__PURE__ */ new Set(["claude-code", "codex", "cursor", "gemini", "opencode"]);
    PROMPT_CHANNEL = {
      "claude-code": true,
      codex: true,
      cursor: true,
      gemini: false,
      opencode: true
    };
    SHELL_TOOL_NAMES = /* @__PURE__ */ new Set([
      "Bash",
      "bash",
      "Shell",
      "shell",
      "local_shell",
      "run_shell_command",
      // gemini
      "run_terminal_cmd"
      // cursor's internal spelling
    ]);
    leasedIn = (root) => Object.keys(readCache(root)?.leases ?? {});
    WIRE_EDIT_TOOLS = /* @__PURE__ */ new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
    PARSES_CLAUDE_SHAPE = /* @__PURE__ */ new Set(["claude-code", "codex", "opencode"]);
    BG_SYNC_MAX_PASSES = 4;
    if (!("__switchboardHookmainAsLibrary" in globalThis)) main().catch(() => process.exit(0));
  }
});

// src/index.ts
import os6 from "node:os";

// src/board.ts
import path2 from "node:path";

// src/hubdir.ts
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
function hubDataDirCandidates(homeDir, repoKey, marker = "board.key") {
  const base = path.join(homeDir, ".switchboard-hub");
  let names = [];
  try {
    names = readdirSync(base, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
  const withKey = names.filter((n) => existsSync(path.join(base, n, marker)));
  const prefixed = withKey.filter((n) => n === repoKey || n.startsWith(`${repoKey}-`));
  const chosen = prefixed.length > 0 ? prefixed : withKey.length === 1 ? withKey : [];
  return chosen.map((n) => path.join(base, n));
}
function readKeyFile(file) {
  try {
    const key = readFileSync(file, "utf8").trim();
    return key.length > 0 ? key : null;
  } catch {
    return null;
  }
}

// src/board.ts
init_wire();
function resolveBoardKey(args) {
  if (args.explicit && args.explicit.trim().length > 0) return { key: args.explicit.trim(), from: "--key" };
  const fromEnv = args.env.SWITCHBOARD_BOARD_KEY?.trim();
  if (fromEnv) return { key: fromEnv, from: "SWITCHBOARD_BOARD_KEY" };
  const dataDir = args.env.SWITCHBOARD_DATA_DIR?.trim();
  if (dataDir) {
    const file = path2.join(dataDir, "board.key");
    const key = readKeyFile(file);
    if (key !== null) return { key, from: file };
    return null;
  }
  for (const dir of hubDataDirCandidates(args.homeDir, args.repoKey)) {
    const file = path2.join(dir, "board.key");
    const key = readKeyFile(file);
    if (key !== null) return { key, from: file };
  }
  return null;
}
function takeSnapshotFrame(buffer) {
  const lastBreak = buffer.lastIndexOf("\n\n");
  if (lastBreak < 0) return null;
  for (const block of buffer.slice(0, lastBreak).split("\n\n")) {
    if (!block.startsWith("event: snapshot")) continue;
    const dataLine = block.split("\n").find((l) => l.startsWith("data: "));
    if (dataLine === void 0) continue;
    try {
      return JSON.parse(dataLine.slice("data: ".length));
    } catch {
      return null;
    }
  }
  return null;
}
var MAX_FRAME_BYTES = 8 * 1024 * 1024;
async function fetchBoardSnapshot(hubUrl, key, timeoutMs = 6e3) {
  const url = `${hubUrl.replace(/\/$/, "")}/v1/board/stream?k=${encodeURIComponent(key)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { accept: "text/event-stream", "X-Switchboard-Version": String(PROTOCOL_VERSION) },
      signal: controller.signal
    });
    if (res.status === 401) return { ok: false, reason: "unauthorized" };
    if (!res.ok || res.body === null) return { ok: false, reason: "no-snapshot", detail: `HTTP ${res.status}` };
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (; ; ) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      const frame = takeSnapshotFrame(buffer);
      if (frame !== null) return { ok: true, snapshot: frame.snapshot ?? {} };
      if (buffer.length > MAX_FRAME_BYTES) break;
    }
    return { ok: false, reason: "no-snapshot" };
  } catch {
    return { ok: false, reason: "unreachable" };
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
function truncate(text, max) {
  return text.length <= max ? text : text.slice(0, max - 3) + "...";
}
var COLUMNS = ["human", "machine", "status", "task", "held paths", "behind"];
var MAX_TASK = 30;
var MAX_PATHS = 44;
function formatSessionsTable(snapshot2, now) {
  const sessions = Object.values(snapshot2.sessions ?? {});
  const tasks = snapshot2.tasks ?? {};
  const leases = Object.values(snapshot2.leases ?? {});
  const rows = sessions.map((s) => {
    const held = leases.filter((l) => l.sessionId === s.id && l.status === "held" && (l.expiresAt ?? 0) > now).flatMap((l) => l.paths ?? []);
    const task = s.currentTaskId ? tasks[s.currentTaskId] : void 0;
    const behind = String(s.sync?.behindLive ?? 0);
    return [
      s.humanName ?? "-",
      s.machine ?? "-",
      s.status ?? "-",
      s.currentTaskId ? truncate(`${s.currentTaskId} ${task?.title ?? ""}`.trim(), MAX_TASK) : "-",
      held.length > 0 ? truncate(held.join(", "), MAX_PATHS) : "-",
      s.sync?.lastPullOk === false ? `${behind} degraded` : behind
    ];
  }).sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
  if (rows.length === 0) return ["no sessions registered with this hub"];
  const widths = COLUMNS.map((c, i) => Math.max(c.length, ...rows.map((r) => (r[i] ?? "").length)));
  const line = (cells) => cells.map((cell, i) => cell.padEnd(widths[i] ?? 0)).join("  ").trimEnd();
  const openTasks = Object.values(tasks).filter((t) => t.status === "open").length;
  const heldLeases = leases.filter((l) => l.status === "held" && (l.expiresAt ?? 0) > now).length;
  return [
    line(COLUMNS),
    line(COLUMNS.map((_, i) => "-".repeat(widths[i] ?? 0))),
    ...rows.map(line),
    "",
    `${rows.length} session${rows.length === 1 ? "" : "s"}, ${openTasks} open task${openTasks === 1 ? "" : "s"}, ${heldLeases} held lease${heldLeases === 1 ? "" : "s"}`
  ];
}

// src/enroll.ts
init_files();
init_git();
init_hub();
import { randomBytes, randomUUID } from "node:crypto";
import os from "node:os";
import path14 from "node:path";

// src/init.ts
import { copyFileSync as copyFileSync2, existsSync as existsSync7, mkdirSync as mkdirSync4, readFileSync as readFileSync7, rmSync as rmSync8, writeFileSync as writeFileSync6 } from "node:fs";
import path13 from "node:path";
import { fileURLToPath } from "node:url";

// src/claudemd.ts
import { existsSync as existsSync3, readFileSync as readFileSync3, rmSync as rmSync2, writeFileSync as writeFileSync2 } from "node:fs";
import path5 from "node:path";
var CLAUDE_MD_START = "<!-- switchboard:start -->";
var CLAUDE_MD_END = "<!-- switchboard:end -->";
function claudeMdPath(root) {
  return path5.join(root, "CLAUDE.md");
}
function switchboardClaudeMdSection(args) {
  return [
    CLAUDE_MD_START,
    "## Switchboard (multi-agent coordination)",
    "",
    "Several Claude Code sessions edit this repo in parallel, coordinated by a",
    `Switchboard hub at ${args.hubUrl}. The session-start context carries the board`,
    "(open tasks, peers, held paths) and is authoritative when the session begins;",
    "a `hub_get_board` call at that point reads the same state again.",
    "",
    "Four `hub_*` tools cover the common path:",
    "",
    '- `hub_release_scope {taskDone: true, summary: "..."}` when the work is done.',
    "  This call is what runs the build gate and the merge to `switchboard/live`:",
    "  the sync engine has no timer, and unreleased work never reaches the other",
    "  machines.",
    "- `hub_get_board` re-reads the board mid-task, once the seed is stale.",
    "- `hub_send_note {text}` arrives in the other sessions' next hook.",
    "- `hub_request_help {text}` does the same, flagged as a request for help.",
    "",
    "An edit may return with a notice that a peer is editing the same file. That",
    "is information, not an obstacle: each session's work lands on its own branch",
    "and the merge is where the two meet. A note to the peer is worth a turn only when the",
    "two changes genuinely interact.",
    "",
    "A denial is rare and evidence-backed: adjudicated incompatible intents, a",
    "path that recently produced a real merge conflict, or a hub running strict",
    "leases. The denial names free work: that work is the productive next step.",
    "",
    "If a `hub_*` tool answers that it cannot identify the calling session, every",
    "`hub_*` tool accepts this session's id as `sessionId`, and the SessionStart",
    "context states the id.",
    "",
    `The \`switchboard/*\` branches belong to the hub. It merges them, and a human`,
    `opens the PR from \`switchboard/live\` to \`${args.baseBranch}\`.`,
    CLAUDE_MD_END
  ].join("\n");
}
function upsertClaudeMdText(current, section) {
  const start = current.indexOf(CLAUDE_MD_START);
  const end = current.indexOf(CLAUDE_MD_END);
  if (start >= 0 && end > start) {
    return current.slice(0, start) + section + current.slice(end + CLAUDE_MD_END.length);
  }
  if (current.trim().length === 0) return section + "\n";
  const sep = current.endsWith("\n\n") ? "" : current.endsWith("\n") ? "\n" : "\n\n";
  return current + sep + section + "\n";
}
function stripClaudeMdText(current) {
  const start = current.indexOf(CLAUDE_MD_START);
  const end = current.indexOf(CLAUDE_MD_END);
  if (start < 0 || end <= start) return current;
  const before = current.slice(0, start).replace(/\n+$/, "");
  const after = current.slice(end + CLAUDE_MD_END.length).replace(/^\n+/, "");
  if (before.length === 0) return after;
  return after.length === 0 ? before + "\n" : `${before}

${after}`;
}
function removeClaudeMd(root) {
  const file = claudeMdPath(root);
  if (!existsSync3(file)) return false;
  const current = readFileSync3(file, "utf8");
  const stripped = stripClaudeMdText(current);
  if (stripped === current) return false;
  if (stripped.trim().length === 0) rmSync2(file, { force: true });
  else writeFileSync2(file, stripped);
  return true;
}
function writeClaudeMd(root, args) {
  const file = claudeMdPath(root);
  const existed = existsSync3(file);
  const current = existed ? readFileSync3(file, "utf8") : "";
  writeFileSync2(file, upsertClaudeMdText(current, switchboardClaudeMdSection(args)));
  return existed ? "updated" : "created";
}

// src/harness/agentsmd.ts
import { existsSync as existsSync4, readFileSync as readFileSync4, rmSync as rmSync3, writeFileSync as writeFileSync3 } from "node:fs";
import path6 from "node:path";
function agentsMdPath(root) {
  return path6.join(root, "AGENTS.md");
}
function switchboardAgentsMdSection(args) {
  return switchboardClaudeMdSection(args).replace("Several Claude Code sessions", "Several coding-agent sessions");
}
function writeAgentsMd(root, args) {
  const file = agentsMdPath(root);
  const existed = existsSync4(file);
  const current = existed ? readFileSync4(file, "utf8") : "";
  writeFileSync3(file, upsertClaudeMdText(current, switchboardAgentsMdSection(args)));
  return existed ? "updated" : "created";
}
function removeAgentsMd(root) {
  const file = agentsMdPath(root);
  if (!existsSync4(file)) return false;
  const current = readFileSync4(file, "utf8");
  const stripped = stripClaudeMdText(current);
  if (stripped === current) return false;
  if (stripped.trim().length === 0) rmSync3(file, { force: true });
  else writeFileSync3(file, stripped);
  return true;
}

// src/harness/codex.ts
init_files();
init_mcpjson();
import { existsSync as existsSync5, mkdirSync as mkdirSync2, readFileSync as readFileSync5, rmSync as rmSync4, rmdirSync, writeFileSync as writeFileSync4 } from "node:fs";
import path8 from "node:path";

// src/harness/owned.ts
function ownedBySwitchboard(entry) {
  return JSON.stringify(entry).includes(".switchboard/hook.mjs");
}

// src/harness/codex.ts
var CODEX_TOML_START = "# switchboard:start";
var CODEX_TOML_END = "# switchboard:end";
function codexConfigTomlPath(root) {
  return path8.join(root, ".codex", "config.toml");
}
function codexHooksJsonPath(root) {
  return path8.join(root, ".codex", "hooks.json");
}
function codexTomlBlock(hubUrl) {
  return [
    `${CODEX_TOML_START} managed by \`switchboard init\`; edits inside are overwritten`,
    "[mcp_servers.switchboard]",
    `url = "${mcpEndpoint(hubUrl)}"`,
    `# Uncomment after \`export ${CLONE_TOKEN_ENV}=$(cat .switchboard/local.json | ...)\``,
    "# Optional hardening; without it the tools identify via sessionId/sessionKey args.",
    `# bearer_token_env_var = "${CLONE_TOKEN_ENV}"`,
    CODEX_TOML_END
  ].join("\n");
}
function upsertCodexToml(current, hubUrl) {
  const block = codexTomlBlock(hubUrl);
  const start = current.indexOf(CODEX_TOML_START);
  const end = current.indexOf(CODEX_TOML_END);
  if (start >= 0 && end > start) {
    return current.slice(0, start) + block + current.slice(end + CODEX_TOML_END.length);
  }
  if (current.trim().length === 0) return block + "\n";
  const sep = current.endsWith("\n\n") ? "" : current.endsWith("\n") ? "\n" : "\n\n";
  return current + sep + block + "\n";
}
function stripCodexToml(current) {
  const start = current.indexOf(CODEX_TOML_START);
  const end = current.indexOf(CODEX_TOML_END);
  if (start < 0 || end <= start) return current;
  const before = current.slice(0, start).replace(/\n+$/, "");
  const after = current.slice(end + CODEX_TOML_END.length).replace(/^\n+/, "");
  if (before.length === 0) return after;
  return after.length === 0 ? before + "\n" : `${before}

${after}`;
}
var CODEX_HOOK_MATCHER = "^(Bash|Shell|shell|local_shell|exec_command|apply_patch|write_file|edit|str_replace_editor|Edit|Write|MultiEdit)";
function codexCommand(mode) {
  return `node "$(git rev-parse --show-toplevel 2>/dev/null || pwd)/.switchboard/hook.mjs" ${mode} --agent codex`;
}
function switchboardCodexHooks() {
  const entry = (mode, timeout) => ({
    type: "command",
    command: codexCommand(mode),
    timeout
  });
  return {
    SessionStart: [{ hooks: [entry("session-start", 10)] }],
    PreToolUse: [{ matcher: CODEX_HOOK_MATCHER, hooks: [entry("pre-tool-use", 5)] }],
    PostToolUse: [{ matcher: CODEX_HOOK_MATCHER, hooks: [entry("post-tool-use", 8)] }],
    UserPromptSubmit: [{ hooks: [entry("user-prompt-submit", 5)] }],
    Stop: [{ hooks: [entry("stop", 8)] }],
    SessionEnd: [{ hooks: [entry("session-end", 8)] }]
  };
}
function mergeCodexHooksJson(existing) {
  const out = { ...existing ?? {} };
  const hooks = { ...out.hooks ?? {} };
  for (const [event, groups] of Object.entries(switchboardCodexHooks())) {
    const current = hooks[event];
    const kept = (Array.isArray(current) ? current : []).filter((g) => !ownedBySwitchboard(g));
    hooks[event] = [...kept, ...groups];
  }
  out.hooks = hooks;
  return out;
}
function stripCodexHooksJson(existing) {
  if (existing === null) return null;
  const out = { ...existing };
  const hooks = {};
  for (const [event, value] of Object.entries(out.hooks ?? {})) {
    if (!Array.isArray(value)) {
      hooks[event] = value;
      continue;
    }
    const kept = value.filter((g) => !ownedBySwitchboard(g));
    if (kept.length > 0) hooks[event] = kept;
  }
  if (Object.keys(hooks).length > 0) out.hooks = hooks;
  else delete out.hooks;
  return Object.keys(out).length === 0 ? null : out;
}
function writeCodex(root, config) {
  const tomlFile = codexConfigTomlPath(root);
  mkdirSync2(path8.dirname(tomlFile), { recursive: true });
  const current = existsSync5(tomlFile) ? readFileSync5(tomlFile, "utf8") : "";
  writeFileSync4(tomlFile, upsertCodexToml(current, config.hubUrl));
  const hooksFile = codexHooksJsonPath(root);
  writeJsonFile(hooksFile, mergeCodexHooksJson(readJsonToMerge(hooksFile)));
  return [".codex/config.toml", ".codex/hooks.json"];
}
function stripCodex(root) {
  const touched = [];
  const tomlFile = codexConfigTomlPath(root);
  if (existsSync5(tomlFile)) {
    const current = readFileSync5(tomlFile, "utf8");
    const stripped = stripCodexToml(current);
    if (stripped !== current) {
      if (stripped.trim().length === 0 && current.trimStart().startsWith(CODEX_TOML_START)) {
        rmSync4(tomlFile, { force: true });
      } else {
        writeFileSync4(tomlFile, stripped);
      }
      touched.push(".codex/config.toml");
    }
  }
  const hooksFile = codexHooksJsonPath(root);
  const existing = readJsonFile(hooksFile);
  if (existing !== null) {
    const stripped = stripCodexHooksJson(existing);
    if (stripped === null) {
      rmSync4(hooksFile, { force: true });
      touched.push(".codex/hooks.json");
    } else if (JSON.stringify(stripped) !== JSON.stringify(existing)) {
      writeJsonFile(hooksFile, stripped);
      touched.push(".codex/hooks.json");
    }
  }
  try {
    rmdirSync(path8.join(root, ".codex"));
  } catch {
  }
  return touched;
}
function codexNotes(_config) {
  return [
    "Codex reads .codex/config.toml and .codex/hooks.json in trusted repos; the hooks speak the canonical modes with --agent codex.",
    "Codex skips a new or changed hook until you review it: run /hooks in Codex and trust these, in every clone. Until then no edit is gated.",
    `The MCP entry carries no token: tools identify via sessionId/sessionKey until ${CLONE_TOKEN_ENV} is exported and the bearer_token_env_var line in .codex/config.toml is uncommented (optional hardening).`
  ];
}

// src/harness/cursor.ts
init_files();
init_mcpjson();
import { rmSync as rmSync5, rmdirSync as rmdirSync2 } from "node:fs";
import path9 from "node:path";
function cursorMcpJsonPath(root) {
  return path9.join(root, ".cursor", "mcp.json");
}
function cursorHooksJsonPath(root) {
  return path9.join(root, ".cursor", "hooks.json");
}
function switchboardCursorMcpServer(hubUrl) {
  return {
    url: mcpEndpoint(hubUrl),
    headers: { Authorization: `Bearer \${env:${CLONE_TOKEN_ENV}}` }
  };
}
function mergeCursorMcpJson(existing, hubUrl) {
  const out = { ...existing ?? {} };
  const servers = { ...out.mcpServers ?? {} };
  servers[MCP_SERVER_NAME] = switchboardCursorMcpServer(hubUrl);
  out.mcpServers = servers;
  return out;
}
function stripCursorMcpJson(existing) {
  if (existing === null) return null;
  const out = { ...existing };
  const servers = { ...out.mcpServers ?? {} };
  delete servers[MCP_SERVER_NAME];
  if (Object.keys(servers).length > 0) out.mcpServers = servers;
  else delete out.mcpServers;
  return Object.keys(out).length === 0 ? null : out;
}
function switchboardCursorHooks() {
  const entry = (mode, timeout) => ({
    command: `node .switchboard/hook.mjs ${mode}`,
    timeout
  });
  return {
    sessionStart: [entry("cursor-session-start", 10)],
    beforeShellExecution: [entry("cursor-shell", 5)],
    afterFileEdit: [entry("cursor-edit", 8)],
    postToolUse: [entry("cursor-post", 8)],
    beforeSubmitPrompt: [entry("cursor-prompt", 5)],
    stop: [entry("cursor-stop", 8)],
    sessionEnd: [entry("cursor-session-end", 8)]
  };
}
function mergeCursorHooksJson(existing) {
  const out = { ...existing ?? {} };
  if (typeof out.version !== "number") out.version = 1;
  const hooks = { ...out.hooks ?? {} };
  for (const [event, entries] of Object.entries(switchboardCursorHooks())) {
    const current = hooks[event];
    const kept = (Array.isArray(current) ? current : []).filter((e) => !ownedBySwitchboard(e));
    hooks[event] = [...kept, ...entries];
  }
  out.hooks = hooks;
  return out;
}
function stripCursorHooksJson(existing) {
  if (existing === null) return null;
  const out = { ...existing };
  const hooks = {};
  for (const [event, value] of Object.entries(out.hooks ?? {})) {
    if (!Array.isArray(value)) {
      hooks[event] = value;
      continue;
    }
    const kept = value.filter((e) => !ownedBySwitchboard(e));
    if (kept.length > 0) hooks[event] = kept;
  }
  if (Object.keys(hooks).length > 0) out.hooks = hooks;
  else delete out.hooks;
  return Object.keys(out).every((k) => k === "version") ? null : out;
}
function writeCursor(root, config) {
  const mcpFile = cursorMcpJsonPath(root);
  writeJsonFile(mcpFile, mergeCursorMcpJson(readJsonToMerge(mcpFile), config.hubUrl));
  const hooksFile = cursorHooksJsonPath(root);
  writeJsonFile(hooksFile, mergeCursorHooksJson(readJsonToMerge(hooksFile)));
  return [".cursor/mcp.json", ".cursor/hooks.json"];
}
function stripCursor(root) {
  const touched = [];
  const mcpFile = cursorMcpJsonPath(root);
  const mcpExisting = readJsonFile(mcpFile);
  if (mcpExisting !== null) {
    const stripped = stripCursorMcpJson(mcpExisting);
    if (stripped === null) {
      rmSync5(mcpFile, { force: true });
      touched.push(".cursor/mcp.json");
    } else if (JSON.stringify(stripped) !== JSON.stringify(mcpExisting)) {
      writeJsonFile(mcpFile, stripped);
      touched.push(".cursor/mcp.json");
    }
  }
  const hooksFile = cursorHooksJsonPath(root);
  const hooksExisting = readJsonFile(hooksFile);
  if (hooksExisting !== null) {
    const stripped = stripCursorHooksJson(hooksExisting);
    if (stripped === null) {
      rmSync5(hooksFile, { force: true });
      touched.push(".cursor/hooks.json");
    } else if (JSON.stringify(stripped) !== JSON.stringify(hooksExisting)) {
      writeJsonFile(hooksFile, stripped);
      touched.push(".cursor/hooks.json");
    }
  }
  try {
    rmdirSync2(path9.join(root, ".cursor"));
  } catch {
  }
  return touched;
}
function cursorNotes(_config) {
  return [
    `.cursor/mcp.json authenticates with a Bearer \${env:${CLONE_TOKEN_ENV}} template; unset, it expands empty and the hub falls back to sessionId/sessionKey identity.`,
    ".cursor/hooks.json commands run from the project root and use the cursor-* translator modes (Cursor speaks its own hook dialect, not Claude's)."
  ];
}

// src/harness/gemini.ts
init_files();
init_mcpjson();
import { rmSync as rmSync6, rmdirSync as rmdirSync3 } from "node:fs";
import path10 from "node:path";
function geminiSettingsPath(root) {
  return path10.join(root, ".gemini", "settings.json");
}
var GEMINI_DEFAULT_CONTEXT_FILENAMES = ["AGENTS.md", "GEMINI.md"];
function switchboardGeminiMcpServer(hubUrl) {
  return {
    httpUrl: mcpEndpoint(hubUrl),
    headers: { Authorization: `Bearer \${${CLONE_TOKEN_ENV}}` },
    timeout: 5e3
  };
}
var GEMINI_TOOL_MATCHER = "write_file|replace|edit|run_shell_command";
function geminiCommand(mode) {
  return `node "$GEMINI_PROJECT_DIR/.switchboard/hook.mjs" ${mode} --agent gemini`;
}
function switchboardGeminiHooks() {
  const entry = (name, mode, timeout) => ({
    name,
    type: "command",
    command: geminiCommand(mode),
    timeout
  });
  return {
    SessionStart: [{ hooks: [entry("switchboard-session-start", "session-start", 1e4)] }],
    BeforeTool: [{ matcher: GEMINI_TOOL_MATCHER, hooks: [entry("switchboard-gate", "pre-tool-use", 5e3)] }],
    AfterTool: [{ matcher: GEMINI_TOOL_MATCHER, hooks: [entry("switchboard-sweep", "post-tool-use", 8e3)] }],
    AfterAgent: [{ hooks: [entry("switchboard-sync", "stop", 8e3)] }],
    SessionEnd: [{ hooks: [entry("switchboard-end", "session-end", 8e3)] }]
  };
}
function mergeGeminiSettings(existing, hubUrl) {
  const out = { ...existing ?? {} };
  const servers = { ...out.mcpServers ?? {} };
  servers[MCP_SERVER_NAME] = switchboardGeminiMcpServer(hubUrl);
  out.mcpServers = servers;
  const hooks = { ...out.hooks ?? {} };
  for (const [event, groups] of Object.entries(switchboardGeminiHooks())) {
    const current = hooks[event];
    const kept = (Array.isArray(current) ? current : []).filter((g) => !ownedBySwitchboard(g));
    hooks[event] = [...kept, ...groups];
  }
  out.hooks = hooks;
  const context = typeof out.context === "object" && out.context !== null && !Array.isArray(out.context) ? { ...out.context } : {};
  const fileName = context.fileName;
  if (fileName === void 0) {
    context.fileName = [...GEMINI_DEFAULT_CONTEXT_FILENAMES];
  } else if (typeof fileName === "string") {
    context.fileName = fileName === "AGENTS.md" ? [fileName] : ["AGENTS.md", fileName];
  } else if (Array.isArray(fileName) && !fileName.includes("AGENTS.md")) {
    context.fileName = ["AGENTS.md", ...fileName];
  }
  out.context = context;
  return out;
}
function stripGeminiSettings(existing) {
  if (existing === null) return null;
  const out = { ...existing };
  const servers = { ...out.mcpServers ?? {} };
  delete servers[MCP_SERVER_NAME];
  if (Object.keys(servers).length > 0) out.mcpServers = servers;
  else delete out.mcpServers;
  const hooks = {};
  for (const [event, value] of Object.entries(out.hooks ?? {})) {
    if (!Array.isArray(value)) {
      hooks[event] = value;
      continue;
    }
    const kept = value.filter((g) => !ownedBySwitchboard(g));
    if (kept.length > 0) hooks[event] = kept;
  }
  if (Object.keys(hooks).length > 0) out.hooks = hooks;
  else delete out.hooks;
  if (typeof out.context === "object" && out.context !== null && !Array.isArray(out.context)) {
    const context = { ...out.context };
    if (JSON.stringify(context.fileName) === JSON.stringify(GEMINI_DEFAULT_CONTEXT_FILENAMES)) {
      delete context.fileName;
    }
    if (Object.keys(context).length > 0) out.context = context;
    else delete out.context;
  }
  return Object.keys(out).length === 0 ? null : out;
}
function writeGemini(root, config) {
  const file = geminiSettingsPath(root);
  writeJsonFile(file, mergeGeminiSettings(readJsonToMerge(file), config.hubUrl));
  return [".gemini/settings.json"];
}
function stripGemini(root) {
  const touched = [];
  const file = geminiSettingsPath(root);
  const existing = readJsonFile(file);
  if (existing !== null) {
    const stripped = stripGeminiSettings(existing);
    if (stripped === null) {
      rmSync6(file, { force: true });
      touched.push(".gemini/settings.json");
    } else if (JSON.stringify(stripped) !== JSON.stringify(existing)) {
      writeJsonFile(file, stripped);
      touched.push(".gemini/settings.json");
    }
  }
  try {
    rmdirSync3(path10.join(root, ".gemini"));
  } catch {
  }
  return touched;
}
function geminiNotes(_config) {
  return [
    `.gemini/settings.json carries the MCP server, the hook wiring, and context.fileName (so Gemini reads AGENTS.md) in one file.`,
    `The Authorization header is a Bearer \${${CLONE_TOKEN_ENV}} template Gemini expands settings-wide; unset, it expands empty and the hub falls back to sessionId/sessionKey identity.`
  ];
}

// src/harness/opencode.ts
init_files();
init_mcpjson();
import { existsSync as existsSync6, mkdirSync as mkdirSync3, readFileSync as readFileSync6, rmSync as rmSync7, rmdirSync as rmdirSync4, writeFileSync as writeFileSync5 } from "node:fs";
import path11 from "node:path";
var OPENCODE_SCHEMA_URL = "https://opencode.ai/config.json";
var OPENCODE_PLUGIN_MARKER = "// switchboard:plugin";
function opencodeJsonPath(root) {
  return path11.join(root, "opencode.json");
}
function opencodePluginPath(root) {
  return path11.join(root, ".opencode", "plugins", "switchboard.js");
}
function switchboardOpencodeMcpServer(hubUrl) {
  return {
    type: "remote",
    url: mcpEndpoint(hubUrl),
    headers: { Authorization: `Bearer {env:${CLONE_TOKEN_ENV}}` }
  };
}
function mergeOpencodeJson(existing, hubUrl) {
  const out = existing === null ? { $schema: OPENCODE_SCHEMA_URL } : { ...existing };
  const mcp = { ...out.mcp ?? {} };
  mcp[MCP_SERVER_NAME] = switchboardOpencodeMcpServer(hubUrl);
  out.mcp = mcp;
  return out;
}
function stripOpencodeJson(existing) {
  if (existing === null) return null;
  const out = { ...existing };
  const mcp = { ...out.mcp ?? {} };
  delete mcp[MCP_SERVER_NAME];
  if (Object.keys(mcp).length > 0) out.mcp = mcp;
  else delete out.mcp;
  const keys = Object.keys(out);
  if (keys.length === 0) return null;
  if (keys.length === 1 && keys[0] === "$schema" && out.$schema === OPENCODE_SCHEMA_URL) return null;
  return out;
}
function opencodePluginSource() {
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
`;
}
function writeOpencode(root, config) {
  const written = [];
  const notes = [];
  const jsonFile = opencodeJsonPath(root);
  writeJsonFile(jsonFile, mergeOpencodeJson(readJsonToMerge(jsonFile), config.hubUrl));
  written.push("opencode.json");
  const pluginFile = opencodePluginPath(root);
  if (existsSync6(pluginFile) && !readFileSync6(pluginFile, "utf8").includes(OPENCODE_PLUGIN_MARKER)) {
    notes.push(
      `.opencode/plugins/switchboard.js already exists without the "${OPENCODE_PLUGIN_MARKER}" marker; it was left untouched and the switchboard plugin (session registration, the gate, the sweep) is NOT installed.`
    );
  } else {
    mkdirSync3(path11.dirname(pluginFile), { recursive: true });
    writeFileSync5(pluginFile, opencodePluginSource());
    written.push(".opencode/plugins/switchboard.js");
  }
  return { written, notes };
}
function stripOpencode(root) {
  const touched = [];
  const jsonFile = opencodeJsonPath(root);
  const existing = readJsonFile(jsonFile);
  if (existing !== null) {
    const stripped = stripOpencodeJson(existing);
    if (stripped === null) {
      rmSync7(jsonFile, { force: true });
      touched.push("opencode.json");
    } else if (JSON.stringify(stripped) !== JSON.stringify(existing)) {
      writeJsonFile(jsonFile, stripped);
      touched.push("opencode.json");
    }
  }
  const pluginFile = opencodePluginPath(root);
  if (existsSync6(pluginFile) && readFileSync6(pluginFile, "utf8").includes(OPENCODE_PLUGIN_MARKER)) {
    rmSync7(pluginFile, { force: true });
    touched.push(".opencode/plugins/switchboard.js");
  }
  for (const dir of [path11.join(root, ".opencode", "plugins"), path11.join(root, ".opencode")]) {
    try {
      rmdirSync4(dir);
    } catch {
    }
  }
  return touched;
}
function opencodeNotes(_config) {
  return [
    `opencode.json registers the remote MCP server with a Bearer {env:${CLONE_TOKEN_ENV}} template; unset, it substitutes empty and the hub falls back to sessionId/sessionKey identity.`,
    ".opencode/plugins/switchboard.js translates OpenCode plugin events onto the hook surface (deny by throw; board prompts delivered as a session prompt). It covers OpenCode 1.x and 2.x, and runs the hooks with the `node` on your PATH."
  ];
}

// src/harness/index.ts
var HARNESS_NAMES = ["codex", "cursor", "gemini", "opencode", "aider"];
var opencodeLastWriteNotes = [];
var HARNESSES = {
  codex: { write: writeCodex, strip: stripCodex, notes: codexNotes },
  cursor: { write: writeCursor, strip: stripCursor, notes: cursorNotes },
  gemini: { write: writeGemini, strip: stripGemini, notes: geminiNotes },
  opencode: {
    write(root, config) {
      const result = writeOpencode(root, config);
      opencodeLastWriteNotes = result.notes;
      return result.written;
    },
    strip: stripOpencode,
    notes(config) {
      return [...opencodeNotes(config), ...opencodeLastWriteNotes];
    }
  },
  aider: {
    // aider 0.86.x has NO config surface to write — no hooks, no MCP — so the
    // writer is honest about it: nothing written, nothing to strip, and the
    // notes carry everything the operator can actually do.
    write: () => [],
    strip: () => [],
    notes: aiderNotes
  }
};
function aiderNotes(_config) {
  return [
    "aider (0.86.x) has no hook or MCP surface, so nothing was written; run it as `switchboard run -- aider` for presence, the sweep, and advisory lease facts.",
    "aider auto-commits with --no-verify, which bypasses the L2 pre-commit guard; `aider --git-commit-verify` restores it.",
    "aider does not read AGENTS.md natively; the line `read: [AGENTS.md]` in .aider.conf.yml adds it (stated here, not written: .aider.conf.yml is user-owned YAML)."
  ];
}
function parseForFlag(raw) {
  if (raw === void 0) return [];
  const tokens = raw.split(",").map((t) => t.trim().toLowerCase()).filter((t) => t.length > 0);
  const out = [];
  const add = (name) => {
    if (!out.includes(name)) out.push(name);
  };
  for (const token of tokens) {
    if (token === "all") {
      for (const name of HARNESS_NAMES) add(name);
    } else if (token === "claude") {
    } else if (HARNESS_NAMES.includes(token)) {
      add(token);
    } else {
      return "invalid";
    }
  }
  return out;
}

// src/init.ts
init_files();
init_git();
init_mcpjson();

// src/settings.ts
init_mcpjson();
var HOOK_MATCHER = "Edit|Write|MultiEdit|NotebookEdit|Bash";
var MCP_PERMISSION_RULE = `mcp__${MCP_SERVER_NAME}`;
function withEntry(current, value) {
  const list = Array.isArray(current) ? current.filter((v) => typeof v === "string") : [];
  return list.includes(value) ? list : [...list, value];
}
function withoutEntry(current, value) {
  const list = Array.isArray(current) ? current.filter((v) => typeof v === "string") : [];
  const kept = list.filter((v) => v !== value);
  return kept.length > 0 ? kept : null;
}
var HOOK_CMD_PREFIX = 'node "$CLAUDE_PROJECT_DIR"/.switchboard/hook.mjs';
function command(mode, timeout) {
  return { type: "command", command: `${HOOK_CMD_PREFIX} ${mode}`, timeout };
}
function switchboardHookConfig() {
  return {
    PreToolUse: [
      {
        matcher: HOOK_MATCHER,
        hooks: [command("pre-tool-use", 5)]
      }
    ],
    PostToolUse: [
      {
        matcher: HOOK_MATCHER,
        hooks: [command("post-tool-use", 8)]
      }
    ],
    PostToolUseFailure: [
      {
        matcher: "Bash",
        hooks: [command("post-tool-use-failure", 8)]
      }
    ],
    UserPromptSubmit: [
      {
        hooks: [command("user-prompt-submit", 5)]
      }
    ],
    SessionStart: [
      {
        hooks: [command("session-start", 10)]
      }
    ],
    Stop: [
      {
        hooks: [command("stop", 8)]
      }
    ],
    SessionEnd: [
      {
        hooks: [command("session-end", 5)]
      }
    ]
  };
}
function isSwitchboardHook(hook) {
  const text = JSON.stringify(hook);
  return text.includes(".switchboard/hook.mjs") || text.includes("/v1/hooks/");
}
function stripGroup(group) {
  if (!Array.isArray(group.hooks)) {
    return isSwitchboardHook(group) ? null : group;
  }
  const keptHooks = group.hooks.filter((h) => !isSwitchboardHook(h));
  if (keptHooks.length === 0) return null;
  return keptHooks.length === group.hooks.length ? group : { ...group, hooks: keptHooks };
}
function replacesHookEvent(existing) {
  const hooks = existing?.hooks ?? {};
  return Object.keys(switchboardHookConfig()).some((event) => !Array.isArray(hooks[event] ?? []));
}
function mergeSettings(existing) {
  const out = { ...existing ?? {} };
  const hooks = { ...out.hooks ?? {} };
  const ours = switchboardHookConfig();
  for (const [event, groups] of Object.entries(ours)) {
    const current = hooks[event];
    const kept = (Array.isArray(current) ? current : []).map(stripGroup).filter((g) => g !== null);
    hooks[event] = [...kept, ...groups];
  }
  out.hooks = hooks;
  out.enabledMcpjsonServers = withEntry(out.enabledMcpjsonServers, MCP_SERVER_NAME);
  out.permissions = { ...out.permissions ?? {}, allow: withEntry(out.permissions?.allow, MCP_PERMISSION_RULE) };
  return out;
}
function mergeLocalSettings(existing, cloneToken) {
  const out = { ...existing ?? {} };
  out.env = { ...out.env ?? {}, [CLONE_TOKEN_ENV]: cloneToken };
  return out;
}
function stripLocalSettings(existing) {
  if (existing === null) return null;
  const out = { ...existing };
  const env = { ...out.env ?? {} };
  delete env[CLONE_TOKEN_ENV];
  if (Object.keys(env).length > 0) out.env = env;
  else delete out.env;
  return Object.keys(out).length === 0 ? null : out;
}
function stripSwitchboardHooks(existing) {
  const out = { ...existing ?? {} };
  const hooks = {};
  for (const [event, groups] of Object.entries(out.hooks ?? {})) {
    if (!Array.isArray(groups)) {
      hooks[event] = groups;
      continue;
    }
    const kept = groups.map(stripGroup).filter((g) => g !== null);
    if (kept.length > 0) hooks[event] = kept;
  }
  if (Object.keys(hooks).length > 0) out.hooks = hooks;
  else delete out.hooks;
  const enabled = withoutEntry(out.enabledMcpjsonServers, MCP_SERVER_NAME);
  if (enabled) out.enabledMcpjsonServers = enabled;
  else delete out.enabledMcpjsonServers;
  if (out.permissions) {
    const permissions = { ...out.permissions };
    const allow = withoutEntry(out.permissions.allow, MCP_PERMISSION_RULE);
    if (allow) permissions.allow = allow;
    else delete permissions.allow;
    if (Object.keys(permissions).length > 0) out.permissions = permissions;
    else delete out.permissions;
  }
  return out;
}

// src/init.ts
init_transcript();
var GITIGNORE_LINES = [
  ".switchboard/local.json",
  ".switchboard/*.pid",
  ".switchboard/cache.json",
  ".switchboard/transcript.lock",
  ".claude/settings.local.json",
  "*.switchboard-backup"
];
function settingsPath(root) {
  return path13.join(root, ".claude", "settings.json");
}
function deriveRepoKey(root) {
  const remote = git(root, "remote", "get-url", "origin");
  const source = remote.ok && remote.out.length > 0 ? remote.out : root;
  const last = source.replace(/\.git$/, "").split(/[/:\\]/).filter((s) => s.length > 0).pop();
  return (last ?? "repo").replace(/[^A-Za-z0-9._-]/g, "-");
}
function findBundledHook() {
  const candidates = [
    fileURLToPath(new URL("./hook.mjs", import.meta.url)),
    fileURLToPath(new URL("../dist/hook.mjs", import.meta.url))
  ];
  for (const c of candidates) if (existsSync7(c)) return c;
  return null;
}
function appendGitignore(root) {
  const file = path13.join(root, ".gitignore");
  const current = existsSync7(file) ? readFileSync7(file, "utf8") : "";
  const have = new Set(current.split("\n").map((l) => l.trim()));
  const missing = GITIGNORE_LINES.filter((l) => !have.has(l));
  if (missing.length === 0) return;
  const sep = current.length === 0 || current.endsWith("\n") ? "" : "\n";
  writeFileSync6(file, current + sep + missing.join("\n") + "\n");
}
var HARNESS_HOOK_FILES = {
  codex: ".codex/hooks.json",
  cursor: ".cursor/hooks.json",
  gemini: ".gemini/settings.json",
  opencode: ".opencode/plugins/switchboard.js"
};
function isSetUp(root, name) {
  const file = HARNESS_HOOK_FILES[name];
  if (file === void 0) return false;
  try {
    return readFileSync7(path13.join(root, file), "utf8").includes(".switchboard");
  } catch {
    return false;
  }
}
function runInit(args) {
  const { root } = args;
  const harnesses = args.harnesses ?? [];
  if (!existsSync7(path13.join(root, ".git"))) {
    console.error(`${root} is not a git repository root. switchboard init runs at the target repo root.`);
    return 1;
  }
  const hookBundle = findBundledHook();
  if (hookBundle === null) {
    console.error(
      "The hook bundle (hook.mjs) is missing from this switchboard installation. `npm run build` produces it."
    );
    return 1;
  }
  const before = readCommittedConfig(root);
  if (existsSync7(configPath(root)) && (typeof before !== "object" || before === null || Array.isArray(before))) {
    console.error(
      `${configPath(root)} is not a valid JSON object, so its settings cannot be kept. Nothing was changed.
Fix the file, or delete it to start with the defaults, and run init again.`
    );
    return 1;
  }
  const kept = (value) => typeof value === "string" && value.length > 0 ? value : void 0;
  const keptCommand = (value) => typeof value === "string" ? value : void 0;
  const hubUrl = args.hubUrl ?? kept(before?.hubUrl);
  if (hubUrl === void 0) {
    console.error("init needs --hub <url> (or SWITCHBOARD_HUB in the environment)");
    return 1;
  }
  const config = {
    ...before,
    hubUrl: hubUrl.replace(/\/$/, ""),
    repoKey: kept(before?.repoKey) ?? deriveRepoKey(root),
    baseBranch: args.baseBranch ?? kept(before?.baseBranch) ?? "main",
    liveBranch: kept(before?.liveBranch) ?? "switchboard/live",
    buildCmd: args.buildCmd ?? keptCommand(before?.buildCmd) ?? "npm run build",
    testCmd: args.testCmd ?? keptCommand(before?.testCmd) ?? "npm test"
  };
  const earlier = HARNESS_NAMES.filter((name) => !harnesses.includes(name) && isSetUp(root, name));
  writeJsonFile(configPath(root), config);
  mkdirSync4(switchboardDir(root), { recursive: true });
  copyFileSync2(hookBundle, path13.join(switchboardDir(root), "hook.mjs"));
  appendGitignore(root);
  const settingsFile = settingsPath(root);
  const existing = readJsonToMerge(settingsFile);
  if (replacesHookEvent(existing)) backUp(settingsFile, "has a hook event that is not a list");
  writeJsonFile(settingsFile, mergeSettings(existing));
  const mcpFile = mcpJsonPath(root);
  writeJsonFile(mcpFile, mergeMcpJson(readJsonToMerge(mcpFile), config.hubUrl));
  const ignoredMcp = git(root, "check-ignore", "-q", ".mcp.json").ok;
  const claudeMd = writeClaudeMd(root, { hubUrl: config.hubUrl, baseBranch: config.baseBranch });
  let agentsMd = null;
  const harnessBlocks = [];
  if (harnesses.length > 0) {
    agentsMd = writeAgentsMd(root, { hubUrl: config.hubUrl, baseBranch: config.baseBranch });
    for (const name of harnesses) {
      const files = HARNESSES[name].write(root, config);
      harnessBlocks.push({ name, files, notes: HARNESSES[name].notes(config) });
    }
  }
  console.log(`switchboard installed in ${root}`);
  const moved = kept(before?.hubUrl) !== void 0 && before?.hubUrl !== config.hubUrl;
  console.log(`  hub:        ${config.hubUrl}${moved ? `  (was ${before?.hubUrl})` : ""}`);
  console.log(`  repoKey:    ${config.repoKey}`);
  console.log(`  base:       ${config.baseBranch}  (live: ${config.liveBranch})`);
  console.log(`  build/test: ${config.buildCmd}  /  ${config.testCmd}`);
  console.log(`  CLAUDE.md:  ${claudeMd} (${path13.relative(root, claudeMdPath(root))})`);
  if (agentsMd !== null) {
    console.log(`  AGENTS.md:  ${agentsMd}, the harness-neutral twin of the CLAUDE.md section, read by`);
    console.log("              the harnesses below (Claude Code keeps reading CLAUDE.md)");
  }
  console.log(`  MCP:        .mcp.json -> ${config.hubUrl}/v1/mcp (project scope, committed, no secret;`);
  console.log("              the Authorization header is a ${SWITCHBOARD_CLONE_TOKEN:-} template each");
  console.log("              clone fills from .claude/settings.local.json after `switchboard join`)");
  if (transcriptsEnabled(config.transcripts)) {
    console.log(
      `  transcripts: on${readTranscriptDetail(config.transcriptDetail) === "verbose" ? ", with excerpts of tool results" : ""}`
    );
    console.log("              while a session runs, projected conversation turns (role, capped text,");
    console.log("              tool names + targets) stream to the hub for the operator view. Tool");
    console.log("              results and file contents stay on the machine unless you turn on");
    console.log('              "verbose" below. Thinking blocks never leave it.');
    console.log("              A target is a file path (repo-relative, or its basename when it is");
    console.log("              outside the repo) or a COMMAND LINE, whose absolute paths are reduced");
    console.log("              the same way and whose remaining arguments are sent as written.");
    console.log('              `"transcripts": false` in .switchboard/config.json disables all of it;');
    console.log("              so does any value other than `true`. Leaving the key out means on.");
    console.log('              `"transcriptDetail": "verbose"` there adds a 400-character, middle-elided');
    console.log("              excerpt of each tool RESULT to those turns: command output and file");
    console.log('              contents then leave the machine, capped. The default, `"summary"`, sends');
    console.log("              none. Thinking blocks are dropped at both levels. Both settings live in");
    console.log("              the committed config, so they apply to every clone of this repo and");
    console.log("              there is no per-clone override; `switchboard status` states the current");
    console.log("              one from inside any clone.");
  } else {
    console.log("  transcripts: off, as set in .switchboard/config.json. No conversation is sent to the hub.");
  }
  if (config.resume !== false) {
    console.log("  resume:     on");
    console.log("              a session start brings up this clone's resident resumer, which runs");
    console.log("              `claude --resume` here for prompts the board sends to a session that has");
    console.log("              ended. One per clone, outliving its sessions; `switchboard serve --stop`");
    console.log('              stops it and `"resume": false` in .switchboard/config.json opts out.');
  } else {
    console.log("  resume:     off, as set in .switchboard/config.json. The board cannot wake an ended session.");
  }
  for (const block of harnessBlocks) {
    console.log("");
    console.log(`  ${block.name}:`);
    for (const file of block.files) console.log(`    wrote ${file}`);
    for (const note of block.notes) console.log(`    ${note}`);
  }
  if (earlier.length > 0) {
    console.log("");
    console.log(`  Also set up earlier, and not changed by this run: ${earlier.join(", ")}.`);
    console.log(`  \`--for ${[...harnesses, ...earlier].join(",")}\` updates their files too.`);
  }
  const commitFiles = [
    ".claude/settings.json",
    ".mcp.json",
    ".switchboard/config.json",
    ".switchboard/hook.mjs",
    "CLAUDE.md"
  ];
  if (agentsMd !== null) commitFiles.push("AGENTS.md");
  for (const block of harnessBlocks) {
    for (const file of block.files) if (!commitFiles.includes(file)) commitFiles.push(file);
  }
  commitFiles.push(".gitignore");
  console.log("");
  console.log("Next steps:");
  console.log(`  1. Commit ${commitFiles.join(", ")}.`);
  console.log("  2. Teammates: clone the repo, then enrol the clone, once per clone:");
  console.log("       switchboard join --key <join-key>");
  console.log("     `switchboard-hub join-key` prints the key on the hub machine. A clone that skips this");
  console.log("     still works, but nothing gates it and the board does not show it.");
  console.log(
    `  3. Start ${harnesses.length === 0 ? "`claude`" : "your agent"} in the clone and accept its trust prompt.`
  );
  console.log("     Session registration, the pre-commit guard, the heartbeat and MCP wiring are automatic.");
  if (ignoredMcp) {
    console.log("");
    console.log("  .mcp.json matches a .gitignore rule in this repo. It carries no secret and is");
    console.log("  the only registration the FIRST session in a fresh clone can see, so a clone");
    console.log("  without it starts with no hub_* tools. `git add -f .mcp.json` commits it anyway.");
  }
  return 0;
}
function runUninstall(root) {
  const file = settingsPath(root);
  const existing = readJsonFile(file);
  if (existing !== null) {
    const stripped = stripSwitchboardHooks(existing);
    if (Object.keys(stripped).length === 0) rmSync8(file, { force: true });
    else writeJsonFile(file, stripped);
  }
  const localFile = localSettingsPath(root);
  const localExisting = readJsonFile(localFile);
  if (localExisting !== null) {
    const stripped = stripLocalSettings(localExisting);
    if (stripped === null) rmSync8(localFile, { force: true });
    else writeJsonFile(localFile, stripped);
  }
  const mcpFile = mcpJsonPath(root);
  const mcpExisting = readJsonFile(mcpFile);
  let mcpRemoved = false;
  if (mcpExisting !== null) {
    const stripped = stripMcpJson(mcpExisting);
    if (stripped === null) rmSync8(mcpFile, { force: true });
    else writeJsonFile(mcpFile, stripped);
    mcpRemoved = true;
  }
  for (const pidFile of [heartbeatPidPath(root), servePidPath(root)]) {
    const pid = Number(readPidRaw(pidFile));
    if (Number.isInteger(pid) && pid > 0) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
      }
    }
  }
  const localState = readLocal(root);
  const localMcpRemoved = localState?.mcpRegistered && process.env.SWITCHBOARD_SKIP_MCP !== "1" ? removeLocalMcpRegistration(root) : false;
  rmSync8(switchboardDir(root), { recursive: true, force: true });
  let guardRemoved = false;
  const gitDir2 = git(root, "rev-parse", "--git-dir");
  if (gitDir2.ok) {
    const hookFile = path13.resolve(root, gitDir2.out, "hooks", "pre-commit");
    try {
      if (readFileSync7(hookFile, "utf8").includes(PRE_COMMIT_MARKER)) {
        rmSync8(hookFile, { force: true });
        guardRemoved = true;
      }
    } catch {
    }
  }
  const sectionRemoved = removeClaudeMd(root);
  const harnessRemoved = [];
  for (const name of HARNESS_NAMES) harnessRemoved.push(...HARNESSES[name].strip(root));
  const agentsRemoved = removeAgentsMd(root);
  console.log(`switchboard hooks removed from ${file}; ${switchboardDir(root)} deleted.`);
  if (mcpRemoved) console.log(`The switchboard MCP server was removed from ${mcpFile}.`);
  if (localMcpRemoved) console.log("The local-scope switchboard MCP registration was removed.");
  if (guardRemoved) console.log("The switchboard pre-commit guard was removed from .git/hooks/.");
  if (sectionRemoved) console.log("The switchboard section was removed from CLAUDE.md.");
  if (agentsRemoved) console.log("The switchboard section was removed from AGENTS.md.");
  if (harnessRemoved.length > 0) console.log(`Harness config removed: ${harnessRemoved.join(", ")}.`);
  console.log("The .gitignore entries and any switchboard/* git branches were left in place.");
  return 0;
}
function readPidRaw(file) {
  try {
    return readFileSync7(file, "utf8").trim();
  } catch {
    return "";
  }
}

// src/enroll.ts
init_mcpjson();
var ENROLL_TIMEOUT_MS = 8e3;
var JOIN_KEY_FILE = "join.key";
function discoverJoinKey(args) {
  if (args.explicit && args.explicit.trim().length > 0) return { key: args.explicit.trim(), from: "--key" };
  const fromEnv = args.env.SWITCHBOARD_JOIN_KEY?.trim();
  if (fromEnv) return { key: fromEnv, from: "SWITCHBOARD_JOIN_KEY" };
  const dataDir = args.env.SWITCHBOARD_DATA_DIR?.trim();
  if (dataDir) {
    const file = path14.join(dataDir, JOIN_KEY_FILE);
    const key = readKeyFile(file);
    return key === null ? null : { key, from: file };
  }
  for (const dir of hubDataDirCandidates(args.homeDir, args.repoKey, JOIN_KEY_FILE)) {
    const file = path14.join(dir, JOIN_KEY_FILE);
    const key = readKeyFile(file);
    if (key !== null) return { key, from: file };
  }
  return null;
}
async function enrollWithHub(args) {
  const body = {
    joinKey: args.joinKey,
    machine: args.machine,
    ...args.cloneHint !== void 0 ? { cloneHint: args.cloneHint } : {},
    ...args.replaces !== void 0 ? { replaces: args.replaces } : {}
  };
  const reply = await hubPostRaw(args.hubUrl, "/v1/enroll", body, ENROLL_TIMEOUT_MS);
  if (reply === null) return { ok: false, reason: "unreachable" };
  if (reply.status === 401 || reply.status === 403) {
    return { ok: false, reason: "rejected", detail: reply.body?.detail ?? reply.body?.error };
  }
  if (reply.status < 200 || reply.status >= 300) {
    return { ok: false, reason: "refused", detail: reply.body?.detail ?? reply.body?.error ?? `HTTP ${reply.status}` };
  }
  const cloneToken = reply.body?.cloneToken;
  const cloneId = reply.body?.cloneId;
  if (typeof cloneToken !== "string" || cloneToken.length === 0) return { ok: false, reason: "malformed" };
  return {
    ok: true,
    cloneToken,
    cloneId: typeof cloneId === "string" && cloneId.length > 0 ? cloneId : randomUUID(),
    replaced: reply.body?.replaced === true
  };
}
function storeEnrolment(root, enrolled) {
  const existing = readLocal(root);
  const { hubUrl: previousHub, ...kept } = existing ?? {};
  if (previousHub !== enrolled.hubUrl && existing?.mcpRegistered) {
    if (process.env.SWITCHBOARD_SKIP_MCP !== "1") removeLocalMcpRegistration(root);
    delete kept.mcpRegistered;
  }
  const local = {
    ...kept,
    ...enrolled.hubUrl !== void 0 ? { hubUrl: enrolled.hubUrl } : {},
    cloneId: enrolled.cloneId,
    cloneToken: enrolled.cloneToken,
    machineToken: existing?.machineToken ?? randomBytes(16).toString("hex")
  };
  writeLocal(root, local);
  const settingsFile = localSettingsPath(root);
  writeLocalSettings(root, mergeLocalSettings(readJsonToMerge(settingsFile), enrolled.cloneToken));
  return local;
}
function joinKeyMissingLines(hubUrl) {
  return [
    `no join key was given and none was found on this machine, so nothing was sent to ${hubUrl}.`,
    "The join key is the hub's shared enrolment secret: `switchboard-hub join-key` prints it on the hub machine",
    `(it is stored there as <data-dir>/${JOIN_KEY_FILE}, default ~/.switchboard-hub/<repoKey>-<hash>/${JOIN_KEY_FILE}).`,
    "Pass it as --key <join-key>, or set SWITCHBOARD_JOIN_KEY."
  ];
}
async function runJoin(args) {
  const { root } = args;
  const missing = missingSetupFiles(root);
  if (missing.length > 0) {
    console.error(`switchboard is not set up in this repo yet: ${missing.join(" and ")} missing.`);
    console.error("Without the hook files no session here presents a clone token, so joining would enrol");
    console.error("a clone that never appears on the board.");
    console.error("Pull the commit that adds Switchboard to this repo first, then join again.");
    console.error("If nobody has set Switchboard up here yet, `switchboard init` writes those files.");
    console.error("Nothing was sent and nothing was written.");
    return { code: 1, enrolled: false };
  }
  if (args.hubUrl === void 0 && readConfigState(root).kind === "invalid") {
    console.error(invalidConfigMessage());
    return { code: 1, enrolled: false };
  }
  const config = readConfig(root);
  const hubUrl = (args.hubUrl ?? config?.hubUrl)?.replace(/\/$/, "");
  if (!hubUrl) {
    console.error("no hub configured here. Run switchboard init first, or pass --hub <url>");
    return { code: 1, enrolled: false };
  }
  const local = readLocal(root);
  const currentHub = config?.hubUrl.replace(/\/$/, "");
  if (local?.cloneToken && args.force !== true && currentHub !== void 0 && currentHub !== hubUrl) {
    console.error(
      `this clone is enrolled with ${currentHub} as clone ${local.cloneId}, not with ${hubUrl}; nothing was sent.`
    );
    console.error(`\`switchboard join --hub ${hubUrl} --force\` moves this clone there.`);
    return { code: 1, enrolled: false };
  }
  if (local?.cloneToken && args.force !== true) {
    console.log(`this clone is already enrolled with ${hubUrl} as clone ${local.cloneId}; nothing was sent.`);
    console.log("--force re-enrols it (a revoked clone, a rotated join key), replacing the stored token.");
    return { code: 0, enrolled: true };
  }
  const resolved = discoverJoinKey({
    explicit: args.joinKey,
    repoKey: config?.repoKey ?? path14.basename(root),
    env: args.env ?? process.env,
    homeDir: args.homeDir ?? os.homedir()
  });
  if (resolved === null) {
    for (const line of joinKeyMissingLines(hubUrl)) console.error(line);
    return { code: 1, enrolled: false };
  }
  const humanName = gitUserName(root) ?? os.userInfo().username;
  const old = local?.cloneToken ? { cloneId: local.cloneId, hub: currentHub } : null;
  const outcome = await enrollWithHub({
    hubUrl,
    joinKey: resolved.key,
    machine: os.hostname(),
    cloneHint: `${humanName}/${path14.basename(root)}`,
    ...old !== null && old.hub === hubUrl ? { replaces: local?.cloneToken } : {}
  });
  if (!outcome.ok) {
    if (outcome.reason === "unreachable") {
      console.error(`the hub at ${hubUrl} is unreachable; this clone was not enrolled and local.json is unchanged.`);
    } else if (outcome.reason === "rejected") {
      console.error(
        `${hubUrl} rejected the join key from ${resolved.from}${outcome.detail ? `: ${outcome.detail}` : ""}. This clone was not enrolled.`
      );
    } else if (outcome.reason === "malformed") {
      console.error(`${hubUrl} accepted the join key but returned no clone token; this clone was not enrolled.`);
    } else {
      console.error(`${hubUrl} did not enrol this clone: ${outcome.detail}`);
    }
    return { code: 1, enrolled: false };
  }
  const committedHub = readCommittedConfig(root)?.hubUrl.replace(/\/$/, "");
  const isOverride = committedHub !== void 0 && committedHub !== hubUrl;
  appendGitignore(root);
  storeEnrolment(root, {
    cloneId: outcome.cloneId,
    cloneToken: outcome.cloneToken,
    ...isOverride ? { hubUrl } : {}
  });
  console.log(`enrolled with ${hubUrl} as clone ${outcome.cloneId} (join key from ${resolved.from}).`);
  if (outcome.replaced) {
    console.log(`The old enrolment, clone ${old?.cloneId}, was retired; its branches belong to this one now.`);
  } else if (old !== null && old.hub !== void 0 && old.hub !== hubUrl) {
    console.log(`clone ${old.cloneId} is still enrolled with ${old.hub}: only that hub's operator can revoke it.`);
  }
  console.log("The clone token is stored in .switchboard/local.json (mode 0600) and as the");
  console.log(`${CLONE_TOKEN_ENV} env var in .claude/settings.local.json. Both are gitignored.`);
  console.log("MCP connections from this clone now authenticate with an Authorization header.");
  if (isOverride) {
    console.log("");
    console.log(
      `.switchboard/config.json names another hub, ${committedHub}. That file is shared, so it was not changed:`
    );
    console.log(
      `only this clone uses ${hubUrl}. To move the whole repo, run \`switchboard init --hub ${hubUrl}\` and commit it.`
    );
    console.log("The committed MCP files still name the old address: Claude Code gets its own entry at the next");
    console.log("session start, but the hub_* tools in other agents stay on the committed hub.");
  }
  if (old !== null) {
    console.log("");
    console.log("Sessions already open in this clone are not carried over: the hub no longer records or checks them.");
    console.log("Start a new session in your agent to go on, rather than resuming the old one.");
  }
  if (args.quiet !== true) {
    console.log(
      "Every hook call from this clone now presents it; sessions from here appear on the board and hold leases."
    );
  }
  return { code: 0, enrolled: true };
}

// src/index.ts
init_files();
init_git();
init_auth();
init_hub();

// src/options.ts
var COMMAND_OPTIONS = {
  init: {
    "--hub": "value",
    "--key": "value",
    "--for": "value",
    "--base": "value",
    "--build": "value",
    "--test": "value",
    "--no-join": "flag"
  },
  join: { "--hub": "value", "--key": "value", "--force": "flag" },
  status: { "--sessions": "flag", "--key": "value" },
  serve: { "--hub": "value", "--detach": "flag", "--stop": "flag" },
  watch: { "--name": "value", "--interval": "value" },
  run: { "--name": "value" },
  reset: { "--yes": "flag" },
  uninstall: {}
};
function listed(names) {
  if (names.length === 0) return "no options";
  if (names.length === 1) return String(names[0]);
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}
function unknownOption(cmd, argv) {
  if (!Object.hasOwn(COMMAND_OPTIONS, cmd)) return null;
  const options = COMMAND_OPTIONS[cmd] ?? {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === void 0 || !arg.startsWith("--")) continue;
    if (cmd === "run" && arg === "--") return null;
    if (!Object.hasOwn(options, arg)) {
      return `unknown option ${arg}. ${cmd} takes ${listed(Object.keys(options))}.`;
    }
    if (options[arg] === "value" && !(cmd === "run" && argv[i + 1] === "--")) i++;
  }
  return null;
}
function unexpectedArgument(cmd, argv) {
  if (!Object.hasOwn(COMMAND_OPTIONS, cmd)) return null;
  const options = COMMAND_OPTIONS[cmd] ?? {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === void 0) continue;
    if (cmd === "run" && arg === "--") return null;
    if (arg.startsWith("--")) {
      if (options[arg] === "value" && !(cmd === "run" && argv[i + 1] === "--")) i++;
      continue;
    }
    if (cmd === "reset" && arg === "-y") continue;
    const shown = arg === "" ? '""' : arg;
    if ((arg.startsWith("http://") || arg.startsWith("https://")) && Object.hasOwn(options, "--hub")) {
      return `unexpected argument ${shown}. Did you mean --hub ${arg}?`;
    }
    if (Object.hasOwn(options, `--${arg}`)) {
      return `unexpected argument ${shown}. Did you mean --${arg}?`;
    }
    if (cmd === "run") {
      return `unexpected argument ${shown}. Put -- before the command: switchboard run [--name <label>] -- <command> [args...].`;
    }
    const names = Object.keys(options);
    return `unexpected argument ${shown}. ${cmd} takes ${names.length === 0 ? "no arguments" : listed(names)}.`;
  }
  return null;
}

// src/reset.ts
init_files();
init_git();
import { existsSync as existsSync10, readFileSync as readFileSync11, rmSync as rmSync11 } from "node:fs";
import { spawnSync as spawnSync3 } from "node:child_process";
import path17 from "node:path";
import readline from "node:readline/promises";
init_leftout();
init_mcpjson();
var INSTALLED_FILES = [".claude/settings.json", ".mcp.json", "CLAUDE.md"];
function isInstalledPath(p) {
  return p === ".switchboard" || p.startsWith(".switchboard/") || INSTALLED_FILES.includes(p);
}
var GITIGNORE = ".gitignore";
function lineSet(text) {
  return new Set(
    text.split("\n").map((l) => l.trim()).filter((l) => l.length > 0)
  );
}
function gitignoreIsOnlyOurs(root) {
  let now;
  try {
    now = lineSet(readFileSync11(path17.join(root, GITIGNORE), "utf8"));
  } catch {
    return false;
  }
  const committed = git(root, "show", `HEAD:${GITIGNORE}`);
  const head = committed.ok ? lineSet(committed.out) : /* @__PURE__ */ new Set();
  for (const line of now) if (!head.has(line) && !GITIGNORE_LINES.includes(line)) return false;
  for (const line of head) if (!now.has(line)) return false;
  return true;
}
function parsePorcelainZ(out) {
  const tokens = out.split("\0").filter((t) => t.length > 0);
  const entries = [];
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (entry === void 0 || entry.length < 4) continue;
    const status = entry.slice(0, 2);
    const to = entry.slice(3);
    if (entry[0] === "R" || entry[0] === "C") {
      const from = tokens[++i];
      entries.push(from === void 0 ? { status, path: to } : { status, path: to, from });
    } else {
      entries.push({ status, path: to });
    }
  }
  return entries;
}
function splitStatusEntries(entries, gitignoreIsOurs = () => false) {
  const own = [];
  const foreign = [];
  for (const e of entries) {
    const installed = isInstalledPath(e.path) && (e.from === void 0 || isInstalledPath(e.from));
    const mine = installed || e.path === GITIGNORE && e.from === void 0 && gitignoreIsOurs(e.path);
    (mine ? own : foreign).push(e);
  }
  return { own, foreign };
}
function describeEntry(e) {
  return e.from === void 0 ? `${e.status} ${e.path}` : `${e.status} ${e.from} -> ${e.path}`;
}
var CONFIRM_PROMPT = "reset clears this clone's .switchboard/local.json (keeping its enrolment) and cache.json,\nstops the heartbeat, and deletes every local switchboard/* branch. Type y to continue: ";
async function confirmInteractively() {
  if (!process.stdin.isTTY) return false;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(CONFIRM_PROMPT);
    return /^y(es)?$/i.test(answer.trim());
  } catch {
    return false;
  } finally {
    rl.close();
  }
}
function killPidFile(file) {
  let pid;
  try {
    pid = Number(readFileSync11(file, "utf8").trim());
  } catch {
    return null;
  }
  if (!Number.isInteger(pid) || pid <= 0) {
    rmSync11(file, { force: true });
    return null;
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch {
  }
  rmSync11(file, { force: true });
  return pid;
}
function localSwitchboardBranches(root) {
  const r = git(root, "branch", "--list", "switchboard/*", "--format=%(refname:short)");
  if (!r.ok) return [];
  return r.out.split("\n").map((b) => b.trim()).filter((b) => b.length > 0);
}
async function runReset(args) {
  const { root } = args;
  if (readConfigState(root).kind === "invalid") {
    console.error(invalidConfigMessage());
    return 1;
  }
  const config = readConfig(root);
  if (config === null) {
    console.error("no .switchboard/config.json here. This repo is not initialized.");
    return 1;
  }
  if (!existsSync10(path17.join(root, ".git"))) {
    console.error(`${root} is not a git repository root. switchboard reset runs at the target repo root.`);
    return 1;
  }
  const status = spawnSync3("git", ["status", "--porcelain", "-z", "--untracked-files=all"], {
    cwd: root,
    encoding: "utf8",
    timeout: 15e3
  });
  if (status.error || status.status !== 0) {
    console.error("git status failed here; reset needs a readable working tree and changed nothing");
    return 1;
  }
  const isLeftOut = leftOutBySomeSession(root);
  const entries = parsePorcelainZ(status.stdout ?? "");
  const leftOut = entries.filter((e) => /^(\?\?|A[ MD]| A)$/.test(e.status) && isLeftOut(e.path));
  const { own, foreign } = splitStatusEntries(
    entries.filter((e) => !leftOut.includes(e)),
    () => gitignoreIsOnlyOurs(root)
  );
  if (foreign.length > 0) {
    console.error("the working tree has uncommitted changes, so reset stopped before touching anything:");
    for (const e of foreign.slice(0, 10)) console.error(`  ${describeEntry(e)}`);
    if (foreign.length > 10) console.error(`  ...and ${foreign.length - 10} more`);
    console.error("commit or discard them, then run reset again");
    if (own.length > 0) {
      console.error(
        `switchboard's own installed files are uncommitted too (${own.map((e) => e.path).slice(0, 5).join(
          ", "
        )}${own.length > 5 ? `, and ${own.length - 5} more` : ""}); reset leaves those alone and they are not what stopped it`
      );
    }
    return 1;
  }
  const confirmed = args.yes || await (args.confirm ?? confirmInteractively)();
  if (!confirmed) {
    console.error('reset was not confirmed (--yes, or "y" at the prompt); nothing was changed');
    return 1;
  }
  const problems = [];
  if (own.length > 0) {
    const shown = own.map((e) => e.path).slice(0, 5).join(", ");
    const more = own.length > 5 ? `, and ${own.length - 5} more` : "";
    console.log(`uncommitted switchboard install files left alone (${shown}${more})`);
  }
  if (leftOut.length > 0) {
    const shown = leftOut.map((e) => e.path).slice(0, 5).join(", ");
    const more = leftOut.length > 5 ? `, and ${leftOut.length - 5} more` : "";
    console.log(`untracked files that Switchboard does not commit, left alone (${shown}${more})`);
  }
  const heartbeatPid = killPidFile(heartbeatPidPath(root));
  console.log(heartbeatPid !== null ? `stopped heartbeat daemon (pid ${heartbeatPid})` : "no heartbeat pidfile");
  const bgSyncPid = killPidFile(bgSyncPidPath(root));
  if (bgSyncPid !== null) console.log(`stopped bg-sync process (pid ${bgSyncPid})`);
  const servePid = killPidFile(servePidPath(root));
  console.log(servePid !== null ? `stopped serve daemon (pid ${servePid})` : "no serve pidfile");
  rmSync11(transcriptLockPath(root), { force: true });
  forgetLeftOut(root);
  const priorLocal = readLocal(root);
  for (const file of [localPath(root), cachePath(root)]) {
    const existed = existsSync10(file);
    rmSync11(file, { force: true });
    console.log(`${existed ? "deleted" : "absent"}  ${path17.relative(root, file)}`);
  }
  if (priorLocal?.cloneToken) {
    writeLocal(root, {
      cloneId: priorLocal.cloneId,
      machineToken: priorLocal.machineToken,
      cloneToken: priorLocal.cloneToken,
      ...priorLocal.hubUrl !== void 0 ? { hubUrl: priorLocal.hubUrl } : {}
    });
    console.log(`kept     ${path17.relative(root, localPath(root))} enrolment only (clone ${priorLocal.cloneId})`);
  }
  if (process.env.SWITCHBOARD_SKIP_MCP !== "1") {
    console.log(
      removeLocalMcpRegistration(root) ? "removed the local-scope switchboard MCP registration" : "no local-scope switchboard MCP registration was removed (claude unavailable or not registered)"
    );
  }
  const branch = currentBranch(root);
  if (branch !== config.baseBranch) {
    if (git(root, "checkout", config.baseBranch).ok) {
      console.log(`checked out ${config.baseBranch}`);
    } else {
      problems.push(`could not check out ${config.baseBranch} (it may not exist locally); branches were left alone`);
    }
  } else {
    console.log(`already on ${config.baseBranch}`);
  }
  if (problems.length === 0) {
    const branches = localSwitchboardBranches(root);
    for (const b of branches) {
      if (git(root, "branch", "-D", b).ok) console.log(`deleted local branch ${b}`);
      else problems.push(`could not delete local branch ${b}`);
    }
    if (branches.length === 0) console.log("no local switchboard/* branches");
  }
  console.log("");
  console.log("Left in place on purpose:");
  console.log("  .switchboard/config.json + hook.mjs + .claude/settings.json: the committed install");
  console.log("  this clone's enrolment (clone id + token): `switchboard uninstall` removes it with the directory");
  console.log(`  origin's switchboard/* branches (shared): \`git push origin --delete <branch>\` removes one`);
  console.log("  the hub's own state: it lives on the hub machine. A full hub reset there:");
  console.log("    1. stop switchboard-hub");
  console.log("    2. rm -rf <the --data-dir it was started with, default ~/.switchboard-hub/<repoKey>-<hash>>");
  console.log("    3. start switchboard-hub again (it re-clones and prints a fresh board key)");
  for (const p of problems) console.error(p);
  return problems.length === 0 ? 0 : 1;
}

// src/run.ts
import { spawn as spawn3 } from "node:child_process";
import path23 from "node:path";

// src/watchcore.ts
init_auth();
init_files();
init_git();
init_leftout();
init_pid();
import { randomUUID as randomUUID4 } from "node:crypto";
import { rmSync as rmSync14, writeFileSync as writeFileSync10 } from "node:fs";
import os5 from "node:os";
async function loadHookmain() {
  ;
  globalThis.__switchboardHookmainAsLibrary = true;
  return Promise.resolve().then(() => (init_hookmain(), hookmain_exports));
}
function registrationBody(hm, root, config, sessionId, name, kind, workBranch) {
  const local = readLocal(root);
  return {
    ...hm.hookCommon(sessionId, local, Date.now()),
    humanName: name,
    cwd: root,
    workBranch,
    baseSha: mergeBaseWithLive(root, config.liveBranch) ?? headSha(root) ?? local?.baseSha ?? "unknown",
    agentKind: kind,
    promptChannel: false,
    ...local?.machineToken ? { machineToken: local.machineToken } : {}
  };
}
function startWatchHeartbeat(hm, root, sessionId) {
  const pidFile = heartbeatPidPath(root);
  const stale = readPid(pidFile);
  if (stale !== null && pidAlive(stale)) {
    try {
      process.kill(stale, "SIGTERM");
    } catch {
    }
  }
  rmSync14(pidFile, { force: true });
  const pid = hm.spawnDetachedHook(root, ["heartbeat", "--session", sessionId, "--claude-pid", String(process.pid)]);
  if (pid !== null) writeFileSync10(pidFile, String(pid) + "\n");
}
function foreignCommitPaths(root, lastHead, head) {
  const anc = git(root, "merge-base", "--is-ancestor", lastHead, head);
  if (!anc.ok) return null;
  const diff = git(root, "diff", "--name-only", `${lastHead}..${head}`);
  if (!diff.ok) return null;
  return diff.out.split("\n").filter((l) => l.length > 0);
}
async function sweepOnce(session) {
  const { hm, root, config, sessionId, state } = session;
  const commitInfo = hm.microCommitSweep(root, sessionId);
  const leftOut = takeNotice(root, sessionId);
  if (leftOut !== null) console.log(leftOut);
  let body = null;
  let announced = "";
  if (commitInfo.commit) {
    const paths = hm.sweptPaths(commitInfo.commit.files, commitInfo.renames ?? []);
    if (state.lastHead !== null) {
      const parent = git(root, "rev-parse", `${commitInfo.commit.sha}^`);
      if (parent.ok && parent.out !== state.lastHead) {
        for (const p of foreignCommitPaths(root, state.lastHead, parent.out) ?? []) {
          if (!paths.includes(p)) paths.push(p);
        }
      }
    }
    body = {
      ...hm.hookCommon(sessionId, readLocal(root), Date.now()),
      toolName: "watch",
      paths,
      ...commitInfo,
      baseSha: mergeBaseWithLive(root, config.liveBranch) ?? readLocal(root)?.baseSha ?? void 0
    };
    state.lastHead = commitInfo.commit.sha;
    announced = `swept ${paths.join(", ")} into ${commitInfo.commit.sha.slice(0, 8)}`;
  } else {
    const head = headSha(root);
    if (head === null) return;
    if (state.lastHead === null || state.lastHead === head) {
      state.lastHead = head;
      return;
    }
    const paths = foreignCommitPaths(root, state.lastHead, head);
    state.lastHead = head;
    if (paths === null) return;
    const branch = currentBranch(root) ?? "unknown";
    body = {
      ...hm.hookCommon(sessionId, readLocal(root), Date.now()),
      toolName: "watch",
      paths,
      commit: { sha: head, files: paths, branch },
      baseSha: mergeBaseWithLive(root, config.liveBranch) ?? readLocal(root)?.baseSha ?? void 0
    };
    announced = paths.length > 0 ? `reported ${paths.join(", ")} from ${head.slice(0, 8)} (committed by the agent itself)` : `reported ${head.slice(0, 8)} (committed by the agent itself)`;
  }
  const res = await hm.hubCall({
    root,
    hubUrl: config.hubUrl,
    endpoint: "/v1/hooks/post-tool-use",
    body,
    local: readLocal(root)
  });
  if (res?.leaseSnapshot) writeCache(root, { fetchedAt: Date.now(), leases: res.leaseSnapshot });
  if (res?.unknownSession) {
    await hm.hubCall({
      root,
      hubUrl: config.hubUrl,
      endpoint: "/v1/hooks/session-start",
      body: registrationBody(hm, root, config, sessionId, session.name, session.kind, session.workBranch)
    });
  }
  hm.spawnDetachedHook(root, ["bg-sync"]);
  console.log(announced);
  if (typeof res?.reason === "string" && res.reason.length > 0) console.log(res.reason);
  if (typeof res?.context === "string" && res.context.length > 0) console.log(res.context);
}
async function openWatchSession(args) {
  const root = process.cwd();
  if (readConfigState(root).kind === "invalid") {
    console.error(invalidConfigMessage());
    return 1;
  }
  const config = readConfig(root);
  if (config === null) {
    console.error("no .switchboard/config.json here. Run switchboard init first.");
    return 1;
  }
  if (bearerToken(readLocal(root)) === void 0) {
    console.error("this clone is not enrolled, so there is no credential to register a session with.");
    console.error("This command is a client of the same authenticated hook surface as every session, never");
    console.error("a bypass of it: run switchboard join --hub <url> --key <join-key> first.");
    return 1;
  }
  const name = args.name ?? `${args.namePrefix}:${gitUserName(root) ?? os5.userInfo().username}`;
  const hm = await loadHookmain();
  const standingPid = readPid(heartbeatPidPath(root));
  if (standingPid !== null && pidAlive(standingPid)) {
    const prior = readLocal(root);
    console.error(
      `a heartbeat daemon is already beating in this clone (pid ${standingPid}${prior?.lastSessionId ? `, session ${prior.lastSessionId.slice(0, 8)}` : ""}), probably a live hooked session.`
    );
    console.error("this command would displace it and the board would show that session going stale.");
    console.error("Run it in its own clone, or end the hooked session first.");
    return 1;
  }
  const sessionId = randomUUID4();
  const local = hm.ensureLocal(root, sessionId);
  delete local.transcriptPath;
  delete local.transcriptTail;
  local.agentKind = args.kind;
  const workBranch = hm.ensureWorkBranch(root, config, sessionId);
  const baseSha = mergeBaseWithLive(root, config.liveBranch) ?? headSha(root) ?? "unknown";
  local.baseSha = baseSha;
  writeLocal(root, local);
  recordUntracked(root, sessionId);
  const reply = await hm.hubCallRaw({
    root,
    hubUrl: config.hubUrl,
    endpoint: "/v1/hooks/session-start",
    body: registrationBody(hm, root, config, sessionId, name, args.kind, workBranch),
    timeoutMs: 4500
  });
  if (reply?.status === 401) {
    console.error(
      `the hub at ${config.hubUrl} refused this clone's credential. Re-enrol with switchboard join --hub <url> --key <join-key>`
    );
    return 1;
  }
  if (reply === null) {
    console.error(`the hub at ${config.hubUrl} did not answer. Is it running? \`switchboard status\` checks.`);
    return 1;
  }
  if (reply.status < 200 || reply.status >= 300) {
    console.error(`the hub at ${config.hubUrl} answered ${reply.status} to the registration. See its log.`);
    return 1;
  }
  const res = reply.body;
  if (res?.leaseSnapshot) writeCache(root, { fetchedAt: Date.now(), leases: res.leaseSnapshot });
  startWatchHeartbeat(hm, root, sessionId);
  let ended = false;
  const session = {
    hm,
    root,
    config,
    sessionId,
    name,
    kind: args.kind,
    workBranch,
    state: { lastHead: headSha(root) },
    context: [res?.context, takeNotice(root, sessionId)].filter(Boolean).join("\n\n") || null,
    async end() {
      if (ended) return;
      ended = true;
      const pidFile = heartbeatPidPath(root);
      const pid = readPid(pidFile);
      if (pid !== null) {
        try {
          process.kill(pid, "SIGTERM");
        } catch {
        }
      }
      rmSync14(pidFile, { force: true });
      await hm.hubCall({
        root,
        hubUrl: config.hubUrl,
        endpoint: "/v1/hooks/session-end",
        body: hm.hookCommon(sessionId, readLocal(root), Date.now())
      });
    }
  };
  return session;
}

// src/run.ts
var RUN_INTERVAL_MS = 2e3;
function kindFromCommand(cmd) {
  const base = path23.basename(cmd).toLowerCase();
  if (base === "aider") return "aider";
  if (base === "codex") return "codex";
  if (base === "gemini") return "gemini";
  if (base === "opencode") return "opencode";
  if (base === "cursor-agent" || base === "agent") return "cursor";
  if (base === "claude") return "claude-code";
  return "other";
}
var ADAPTER_KINDS = /* @__PURE__ */ new Set(["codex", "cursor", "gemini", "opencode", "claude-code"]);
async function runCommand(argv) {
  const sep = argv.indexOf("--");
  const flags = sep < 0 ? argv : argv.slice(0, sep);
  const cmd = sep < 0 ? [] : argv.slice(sep + 1);
  if (cmd.length === 0 || cmd[0] === void 0) {
    console.error("usage: switchboard run [--name <label>] -- <command> [args...]");
    console.error("runs the command inside a switchboard session: presence, sweep, sync, advisory facts on stdout.");
    return 1;
  }
  const nameIdx = flags.indexOf("--name");
  const rawName = nameIdx >= 0 ? flags[nameIdx + 1] : void 0;
  if (nameIdx >= 0 && (rawName === void 0 || rawName.startsWith("--"))) {
    console.error("--name needs a value");
    return 1;
  }
  const kind = kindFromCommand(cmd[0]);
  if (ADAPTER_KINDS.has(kind)) {
    console.log(
      `${path23.basename(cmd[0])} has a native switchboard adapter. \`switchboard init --for ${kind === "claude-code" ? "claude" : kind}\` gates live and delivers prompts.`
    );
    console.log("Running under `run` anyway: presence and sync only, no gating inside the agent.");
  }
  const opened = await openWatchSession({
    name: rawName,
    kind,
    namePrefix: path23.basename(cmd[0])
  });
  if (typeof opened === "number") return opened;
  const session = opened;
  console.log(`registered as ${session.name} (session ${session.sessionId.slice(0, 8)}, branch ${session.workBranch})`);
  if (session.context !== null) console.log(session.context);
  const child = spawn3(cmd[0], cmd.slice(1), { stdio: "inherit" });
  let inFlight = Promise.resolve();
  let sweeping = false;
  const sweepSerial = () => {
    if (sweeping) return;
    sweeping = true;
    inFlight = sweepOnce(session).finally(() => {
      sweeping = false;
    });
  };
  const exitCode = await new Promise((resolve) => {
    let settled = false;
    const settle = (code) => {
      if (!settled) {
        settled = true;
        resolve(code);
      }
    };
    child.on("error", (err) => {
      console.error(`could not start ${cmd[0]}: ${err.message}`);
      settle(127);
    });
    child.on("exit", (code, signal) => settle(code ?? (signal ? 1 : 0)));
    const timer = setInterval(sweepSerial, RUN_INTERVAL_MS);
    timer.unref();
    child.on("exit", () => clearInterval(timer));
  });
  await inFlight;
  await sweepOnce(session);
  await session.end();
  console.log(`session ended (${cmd[0]} exited ${exitCode})`);
  return exitCode;
}

// src/watch.ts
var DEFAULT_INTERVAL_MS = 2e3;
var MIN_INTERVAL_MS = 50;
function flagValue2(argv, name) {
  const i = argv.indexOf(`--${name}`);
  if (i < 0) return void 0;
  const v = argv[i + 1];
  return v !== void 0 && !v.startsWith("--") ? v : void 0;
}
async function watchCommand(argv) {
  const rawInterval = flagValue2(argv, "interval");
  if (argv.includes("--interval") && rawInterval === void 0) {
    console.error("--interval needs a value in milliseconds");
    return 1;
  }
  const intervalMs = rawInterval === void 0 ? DEFAULT_INTERVAL_MS : Number(rawInterval);
  if (!Number.isFinite(intervalMs) || intervalMs < MIN_INTERVAL_MS) {
    console.error(`--interval needs milliseconds, ${MIN_INTERVAL_MS} or more`);
    return 1;
  }
  const rawName = flagValue2(argv, "name");
  if (argv.includes("--name") && rawName === void 0) {
    console.error("--name needs a value");
    return 1;
  }
  const opened = await openWatchSession({ name: rawName, kind: "watch", namePrefix: "watch" });
  if (typeof opened === "number") return opened;
  const session = opened;
  console.log(
    `registered as ${session.name} (session ${session.sessionId.slice(0, 8)}, branch ${session.workBranch}); sweeping every ${intervalMs}ms`
  );
  console.log(
    "gating in this mode is advisory-print-only: the room's facts land here, not in the agent. Ctrl-C ends the session."
  );
  if (session.context !== null) console.log(session.context);
  let ending = null;
  const end = () => {
    ending ??= session.end().then(() => {
      console.log("watch session ended");
      process.exit(0);
    });
    return ending;
  };
  process.on("SIGINT", () => {
    void end();
  });
  process.on("SIGTERM", () => {
    void end();
  });
  const sleep2 = (ms) => new Promise((r) => setTimeout(r, ms));
  for (; ; ) {
    await sleep2(intervalMs);
    if (ending !== null) {
      await ending;
      return 0;
    }
    await sweepOnce(session);
  }
}

// src/index.ts
init_serve();
init_transcript();
var USAGE = `switchboard: multi-machine agent coordination for one repo

usage:
  switchboard init --hub <url> [--key <join-key>] [--for codex,cursor,gemini,opencode|all] [--base main] [--build "npm run build"] [--test "npm test"]
      Run at the target repo root. On a repo that is set up already, a flag left
      out keeps the setting as it is. Installs the Claude Code hook config,
      the .switchboard/ hook bundle + config, and the .gitignore entries.
      --for adds other harnesses on top: committed hook + MCP config per
      harness (.codex/, .cursor/, .gemini/settings.json, opencode.json +
      plugin) and an AGENTS.md section they all read. No file written by
      --for carries a secret. Tokens ride env templates, filled per clone.
      --key also enrols this clone in the same pass; on the hub machine the
      key is read from the hub's own data dir when --key is absent.
      --no-join installs without enrolling.

  switchboard join [--hub <url>] [--key <join-key>] [--force]
      Exchanges the hub's join key for this clone's own token and stores it in
      .switchboard/local.json (mode 0600, gitignored). Every hook call from this
      clone presents it. Without it the clone is ungated and invisible: its hooks
      fail open, it holds no leases, and it appears nowhere on the board.
      Already-enrolled clones report that and send nothing; --force re-enrols.
      --hub is only needed to join a hub other than the one in the committed
      .switchboard/config.json. It applies to this clone alone; init --hub moves
      the repo.

  switchboard task "<title>" [--area backend|frontend|infra|tests] [--paths a.ts,b.ts] [--depends T-01]
      Puts a task on the board; suggested paths are pre-leased at claim time.

  switchboard profile "<freeform text about yourself>"
      Sends your context-pack profile to the hub.

  switchboard status [--sessions] [--key <board-key>]
      Hub reachability plus the local switchboard config. --sessions also prints the
      hub's live session table; it reads the key-gated board stream, so it needs
      --key, SWITCHBOARD_BOARD_KEY, or the hub's board.key on this machine.

  switchboard serve [--hub <url>] [--detach] [--stop]
      Runs this clone's resident resumer. It registers with the hub, beats so the
      hub knows this clone can be woken, and runs
      \`claude --resume <sessionId> -p "<the operator's words>" --permission-mode acceptEdits\`
      here whenever a prompt is sent from the board to a session in this clone that
      has ended. One per clone: a second invocation names
      the running pid and starts nothing. One resume at a time; a resume is refused
      when the clone has uncommitted changes to tracked files, when it is mid-rebase
      or mid-merge, and when its git state cannot be read at all, and every refusal
      is reported to the hub instead of leaving the prompt pending. An operator can
      cancel a running resume from the board; the daemon stops the run and reports it.
      Every session start in an enrolled clone starts this daemon if none is resident,
      so this command is for starting one by hand and for --stop; \`"resume": false\`
      in .switchboard/config.json turns the automatic start off.
      Details: https://github.com/abc000cool/switchboard/blob/main/docs/MULTIPLAYER.md

  switchboard watch [--name <label>] [--interval <ms>]
      Presence + sync + awareness for any agent that edits through git, in an
      enrolled clone: registers a session on the board, micro-commits and
      syncs detected edits (commits the agent makes for itself included)
      and prints the room's facts. It cannot gate a foreign agent and does
      not pretend to. Ctrl-C ends the session.

  switchboard run [--name <label>] -- <command> [args...]
      The watch loop wrapped around a command: registers a session named for
      the tool, runs it with the terminal untouched, sweeps while it lives,
      ends the session when it exits, exits with its code. The zero-config
      lane for agents without an adapter (aider, scripts, anything).

  switchboard reset [--yes]
      Clears this clone's switchboard state for a fresh run: local.json, cache.json,
      the heartbeat daemon, and the local switchboard/* branches. Refuses on a dirty
      tree. The hub's own data dir is not touched (it is printed instead).

  switchboard uninstall
      Removes the Switchboard hooks from .claude/settings.json and deletes .switchboard/.

docs: https://www.switchboardhq.us/docs
`;
function flagValue3(argv, name) {
  const i = argv.indexOf(`--${name}`);
  if (i < 0) return void 0;
  const value = argv[i + 1];
  if (value === void 0 || value.startsWith("--")) {
    console.error(`--${name} needs a value`);
    process.exit(1);
  }
  return value;
}
async function cmdInit(argv) {
  const hubUrl = flagValue3(argv, "hub") ?? (process.env.SWITCHBOARD_HUB || void 0);
  const harnesses = parseForFlag(flagValue3(argv, "for"));
  if (harnesses === "invalid") {
    console.error(
      `--for takes a comma list of harnesses (${HARNESS_NAMES.join(", ")}), or 'all'. Claude Code is always installed.`
    );
    return 1;
  }
  const root = process.cwd();
  const installed = runInit({
    root,
    hubUrl,
    baseBranch: flagValue3(argv, "base"),
    buildCmd: flagValue3(argv, "build"),
    testCmd: flagValue3(argv, "test"),
    harnesses
  });
  if (installed !== 0) return installed;
  if (argv.includes("--no-join")) return 0;
  const explicitKey = flagValue3(argv, "key");
  console.log("");
  const joined = await runJoin({
    root,
    hubUrl: hubUrl ?? readCommittedConfig(root)?.hubUrl,
    joinKey: explicitKey,
    quiet: true
  });
  if (joined.enrolled) return 0;
  return explicitKey !== void 0 ? joined.code : 0;
}
async function cmdJoin(argv) {
  const result = await runJoin({
    root: process.cwd(),
    hubUrl: flagValue3(argv, "hub") ?? process.env.SWITCHBOARD_HUB,
    joinKey: flagValue3(argv, "key"),
    force: argv.includes("--force")
  });
  return result.code;
}
async function cmdProfile(argv) {
  const hubFlagAt = argv.indexOf("--hub");
  const positional = argv.filter((a, i) => !a.startsWith("--") && (hubFlagAt < 0 || i !== hubFlagAt + 1));
  const raw = positional.join(" ").trim();
  if (raw.length === 0) {
    console.error('profile needs the freeform text: switchboard profile "backend, owns the API layer, ..."');
    return 1;
  }
  const root = process.cwd();
  if (flagValue3(argv, "hub") === void 0 && readConfigState(root).kind === "invalid") {
    console.error(invalidConfigMessage());
    return 1;
  }
  const hubUrl = flagValue3(argv, "hub") ?? readConfig(root)?.hubUrl;
  if (!hubUrl) {
    console.error("no hub configured here. Run switchboard init first, or pass --hub <url>");
    return 1;
  }
  const humanName = gitUserName(root) ?? os6.userInfo().username;
  const res = await hubPostRaw(
    hubUrl,
    "/v1/profile",
    { humanName, raw },
    5e3,
    bearerToken(readLocal(root))
  );
  if (res === null) {
    console.error(`the hub at ${hubUrl} is unreachable; the profile was not stored`);
    return 1;
  }
  if (res.status < 200 || res.status >= 300) {
    const detail = res.body?.detail ?? res.body?.error;
    console.error(
      detail ? `the hub did not accept the profile: ${detail}` : `the hub at ${hubUrl} did not accept the profile (HTTP ${res.status})`
    );
    return 1;
  }
  console.log(`profile stored for ${humanName}`);
  return 0;
}
var TASK_OPTIONS = /* @__PURE__ */ new Set(["--hub", "--area", "--paths", "--depends"]);
async function cmdTask(argv) {
  const titleParts = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === void 0) continue;
    if (TASK_OPTIONS.has(arg)) {
      i++;
      continue;
    }
    if (arg.startsWith("--")) {
      console.error(`unknown option ${arg}. task takes --hub, --area, --paths and --depends.`);
      return 1;
    }
    titleParts.push(arg);
  }
  const title = titleParts.join(" ").trim();
  if (title.length === 0) {
    console.error(
      'task needs a title: switchboard task "Add variantId to the cart API" [--area backend] [--paths api/cart.ts,api/types.ts] [--depends T-01]'
    );
    return 1;
  }
  if (flagValue3(argv, "hub") === void 0 && readConfigState(process.cwd()).kind === "invalid") {
    console.error(invalidConfigMessage());
    return 1;
  }
  const hubUrl = flagValue3(argv, "hub") ?? readConfig(process.cwd())?.hubUrl;
  if (!hubUrl) {
    console.error("no hub configured here. Run switchboard init first, or pass --hub <url>");
    return 1;
  }
  const body = {
    title,
    area: flagValue3(argv, "area"),
    suggestedPaths: (flagValue3(argv, "paths") ?? "").split(",").map((p) => p.trim()).filter(Boolean),
    dependsOn: (flagValue3(argv, "depends") ?? "").split(",").map((p) => p.trim()).filter(Boolean)
  };
  const res = await hubPostRaw(
    hubUrl,
    "/v1/tasks",
    body,
    5e3,
    bearerToken(readLocal(process.cwd()))
  );
  if (res === null) {
    console.error(`the hub at ${hubUrl} is unreachable; the task was not created`);
    return 1;
  }
  if (res.status < 200 || res.status >= 300 || !res.body?.ok) {
    const detail = res.body?.detail ?? res.body?.error;
    console.error(detail ?? `the hub at ${hubUrl} did not accept the task (HTTP ${res.status})`);
    return 1;
  }
  console.log(`created ${res.body.taskId}: ${title}`);
  return 0;
}
async function printSessions(hubUrl, repoKey, explicitKey) {
  const resolved = resolveBoardKey({ explicit: explicitKey, repoKey, env: process.env, homeDir: os6.homedir() });
  if (resolved === null) {
    console.error("");
    console.error("--sessions reads the hub board stream, which is gated by the hub capability key.");
    console.error("No key was found on this machine: it lives in the hub data dir as board.key");
    console.error("(default ~/.switchboard-hub/<repoKey>-<hash>/board.key), readable only there.");
    console.error("Pass --key <key> (the k= value in the board URL the hub prints at start), or set");
    console.error("SWITCHBOARD_BOARD_KEY, or run this on the hub machine.");
    return 1;
  }
  const snapshot2 = await fetchBoardSnapshot(hubUrl, resolved.key, 6e3);
  if (!snapshot2.ok) {
    console.error("");
    if (snapshot2.reason === "unauthorized")
      console.error(`the board key from ${resolved.from} was rejected by ${hubUrl}`);
    else if (snapshot2.reason === "unreachable") {
      console.error(`the board stream at ${hubUrl} is unreachable (board key from ${resolved.from})`);
    } else {
      console.error(
        `the board stream at ${hubUrl} sent no snapshot${snapshot2.detail ? ` (${snapshot2.detail})` : ""} (board key from ${resolved.from})`
      );
    }
    return 1;
  }
  console.log("");
  console.log(`sessions (board key from ${resolved.from}):`);
  for (const line of formatSessionsTable(snapshot2.snapshot, Date.now())) console.log(line);
  return 0;
}
async function cmdStatus(argv) {
  const root = process.cwd();
  if (readConfigState(root).kind === "invalid") {
    console.log(invalidConfigMessage());
    return 1;
  }
  const config = readConfig(root);
  if (config === null) {
    console.log("no .switchboard/config.json here. This repo is not initialized.");
    return 1;
  }
  const committedHub = readCommittedConfig(root)?.hubUrl;
  console.log(`hub:    ${config.hubUrl}`);
  if (committedHub !== void 0 && committedHub !== config.hubUrl) {
    console.log(`        this clone only; the committed config.json names ${committedHub}`);
  }
  console.log(`repo:   ${config.repoKey} (base ${config.baseBranch}, live ${config.liveBranch})`);
  console.log(`build:  ${config.buildCmd}`);
  console.log(`test:   ${config.testCmd}`);
  const local = readLocal(root);
  console.log(
    local?.cloneToken ? `clone:  enrolled as ${local.cloneId}` : local?.machineToken ? "clone:  not enrolled. local.json holds only the legacy machine token, which the hub upgrades on first contact (switchboard join --key <join-key> enrols it now)" : "clone:  not enrolled: hooks fail open, no leases are held, and this clone appears on no board (switchboard join --key <join-key>)"
  );
  const detail = readTranscriptDetail(config.transcriptDetail);
  if (!transcriptsEnabled(config.transcripts)) {
    console.log('turns:  off. No conversation turns leave this clone ("transcripts" in .switchboard/config.json)');
  } else if (detail === "verbose") {
    console.log("turns:  on, VERBOSE: role, capped text, tool names and targets, PLUS a 400-character");
    console.log("        excerpt of every tool result: command output and file contents leave this clone.");
    console.log("        Set repo-wide in the committed .switchboard/config.json; there is no per-clone override.");
  } else {
    console.log("turns:  on, summary: role, capped text and tool names with targets leave this clone;");
    console.log("        tool results, file contents and thinking blocks do not.");
  }
  const health = await hubGet(config.hubUrl, "/healthz", 3e3);
  console.log(health !== null ? `health: reachable ${JSON.stringify(health)}` : "health: unreachable");
  if (!argv.includes("--sessions")) return health !== null ? 0 : 1;
  const sessions = await printSessions(config.hubUrl, config.repoKey, flagValue3(argv, "key"));
  return health !== null && sessions === 0 ? 0 : 1;
}
async function cmdReset(argv) {
  return runReset({ root: process.cwd(), yes: argv.includes("--yes") || argv.includes("-y") });
}
async function main2() {
  const [cmd, ...rest] = process.argv.slice(2);
  const sep = rest.indexOf("--");
  const ownArgs = sep < 0 ? rest : rest.slice(0, sep);
  if (cmd === "--help" || cmd === "-h" || cmd === "help" || ownArgs.includes("--help") || ownArgs.includes("-h")) {
    console.log(USAGE);
    process.exit(0);
  }
  const refusal = cmd === void 0 ? null : unknownOption(cmd, rest) ?? unexpectedArgument(cmd, rest);
  if (refusal !== null) {
    console.error(refusal);
    process.exit(1);
  }
  switch (cmd) {
    case "init":
      process.exit(await cmdInit(rest));
      break;
    case "join":
      process.exit(await cmdJoin(rest));
      break;
    case "profile":
      process.exit(await cmdProfile(rest));
      break;
    case "task":
      process.exit(await cmdTask(rest));
      break;
    case "status":
      process.exit(await cmdStatus(rest));
      break;
    case "serve":
      process.exit(await runServe({ root: process.cwd(), argv: rest }));
      break;
    case "watch":
      process.exit(await watchCommand(rest));
    case "run":
      process.exit(await runCommand(rest));
      break;
    case "reset":
      process.exit(await cmdReset(rest));
      break;
    case "uninstall":
      process.exit(runUninstall(process.cwd()));
      break;
    default:
      console.log(USAGE);
      process.exit(cmd ? 1 : 0);
  }
}
main2().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
