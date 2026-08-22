#!/usr/bin/env node
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
// src/index.ts
import os3 from "node:os";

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

// src/wire.ts
var PROTOCOL_VERSION = 2;

// src/board.ts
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
function formatSessionsTable(snapshot, now) {
  const sessions = Object.values(snapshot.sessions ?? {});
  const tasks = snapshot.tasks ?? {};
  const leases = Object.values(snapshot.leases ?? {});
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
import { randomBytes, randomUUID } from "node:crypto";
import os from "node:os";
import path7 from "node:path";

// src/files.ts
import { chmodSync, mkdirSync, readFileSync as readFileSync2, writeFileSync } from "node:fs";
import path3 from "node:path";
function switchboardDir(root) {
  return path3.join(root, ".switchboard");
}
var PRE_COMMIT_MARKER = "# installed by switchboard (L2 lease guard)";
function readJsonFile(file) {
  try {
    return JSON.parse(readFileSync2(file, "utf8"));
  } catch {
    return null;
  }
}
function writeJsonFile(file, value) {
  mkdirSync(path3.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
}
function configPath(root) {
  return path3.join(switchboardDir(root), "config.json");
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
function readConfig(root) {
  return readJsonFile(configPath(root));
}
function readLocal(root) {
  return readJsonFile(localPath(root));
}
function writeLocal(root, state) {
  const file = localPath(root);
  mkdirSync(path3.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(state, null, 2) + "\n", { mode: 384 });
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

// src/git.ts
import { spawnSync } from "node:child_process";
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
function gitUserName(root) {
  const r = git(root, "config", "user.name");
  return r.ok && r.out.length > 0 ? r.out : null;
}

// src/hub.ts
import http from "node:http";
var envHubTimeout = Number(process.env.SWITCHBOARD_HUB_TIMEOUT_MS ?? "");
var HUB_TIMEOUT_MS = Number.isFinite(envHubTimeout) && envHubTimeout > 0 ? envHubTimeout : 2500;
var CLONE_TOKEN_HEADER = "X-Switchboard-Clone-Token";
var CLONE_ID_HEADER = "X-Switchboard-Clone-Id";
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

// src/init.ts
import { copyFileSync, existsSync as existsSync3, mkdirSync as mkdirSync2, readFileSync as readFileSync4, rmSync, writeFileSync as writeFileSync3 } from "node:fs";
import path6 from "node:path";
import { fileURLToPath } from "node:url";

// src/claudemd.ts
import { existsSync as existsSync2, readFileSync as readFileSync3, writeFileSync as writeFileSync2 } from "node:fs";
import path4 from "node:path";
var CLAUDE_MD_START = "<!-- switchboard:start -->";
var CLAUDE_MD_END = "<!-- switchboard:end -->";
function claudeMdPath(root) {
  return path4.join(root, "CLAUDE.md");
}
function switchboardClaudeMdSection(args) {
  return [
    CLAUDE_MD_START,
    "## Switchboard (multi-agent coordination)",
    "",
    "Several Claude Code sessions edit this repo in parallel, coordinated by a",
    `Switchboard hub at ${args.hubUrl}. The session-start context carries the board \u2014`,
    "open tasks, peers, held paths \u2014 and is authoritative when the session begins;",
    "a `hub_get_board` call at that point reads the same state again.",
    "",
    "Four `hub_*` tools cover the common path:",
    "",
    '- `hub_release_scope {taskDone: true, summary: "..."}` when the work is done.',
    "  This call is what runs the build gate and the merge to `switchboard/live` \u2014",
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
    "leases. The denial names free work \u2014 that work is the productive next step.",
    "",
    "If a `hub_*` tool answers that it cannot identify the calling session, every",
    "`hub_*` tool accepts this session's id as `sessionId` \u2014 the SessionStart",
    "context states the id.",
    "",
    `The \`switchboard/*\` branches belong to the hub \u2014 it merges them, and a human`,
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
  if (!existsSync2(file)) return false;
  const current = readFileSync3(file, "utf8");
  const stripped = stripClaudeMdText(current);
  if (stripped === current) return false;
  writeFileSync2(file, stripped);
  return true;
}
function writeClaudeMd(root, args) {
  const file = claudeMdPath(root);
  const existed = existsSync2(file);
  const current = existed ? readFileSync3(file, "utf8") : "";
  writeFileSync2(file, upsertClaudeMdText(current, switchboardClaudeMdSection(args)));
  return existed ? "updated" : "created";
}

// src/mcpjson.ts
import path5 from "node:path";
var MCP_SERVER_NAME = "switchboard";
var CLONE_TOKEN_ENV = "SWITCHBOARD_CLONE_TOKEN";
function mcpJsonPath(root) {
  return path5.join(root, ".mcp.json");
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

// src/settings.ts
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
function isSwitchboardGroup(group) {
  const text = JSON.stringify(group);
  return text.includes(".switchboard/hook.mjs") || text.includes("/v1/hooks/");
}
function mergeSettings(existing) {
  const out = { ...existing ?? {} };
  const hooks = { ...out.hooks ?? {} };
  const ours = switchboardHookConfig();
  for (const [event, groups] of Object.entries(ours)) {
    const kept = (hooks[event] ?? []).filter((g) => !isSwitchboardGroup(g));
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
    const kept = groups.filter((g) => !isSwitchboardGroup(g));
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
var GITIGNORE_LINES = [
  ".switchboard/local.json",
  ".switchboard/*.pid",
  ".switchboard/cache.json",
  ".switchboard/transcript.lock",
  ".claude/settings.local.json"
];
function settingsPath(root) {
  return path6.join(root, ".claude", "settings.json");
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
  for (const c of candidates) if (existsSync3(c)) return c;
  return null;
}
function appendGitignore(root) {
  const file = path6.join(root, ".gitignore");
  const current = existsSync3(file) ? readFileSync4(file, "utf8") : "";
  const have = new Set(current.split("\n").map((l) => l.trim()));
  const missing = GITIGNORE_LINES.filter((l) => !have.has(l));
  if (missing.length === 0) return;
  const sep = current.length === 0 || current.endsWith("\n") ? "" : "\n";
  writeFileSync3(file, current + sep + missing.join("\n") + "\n");
}
function runInit(args) {
  const { root, hubUrl, baseBranch, buildCmd, testCmd } = args;
  if (!existsSync3(path6.join(root, ".git"))) {
    console.error(`${root} is not a git repository root. switchboard init runs at the target repo root.`);
    return 1;
  }
  const hookBundle = findBundledHook();
  if (hookBundle === null) {
    console.error("The hook bundle (hook.mjs) is missing from this switchboard installation. `npm run build` produces it.");
    return 1;
  }
  const config = {
    hubUrl: hubUrl.replace(/\/$/, ""),
    repoKey: deriveRepoKey(root),
    baseBranch,
    liveBranch: "switchboard/live",
    buildCmd,
    testCmd
  };
  writeJsonFile(configPath(root), config);
  mkdirSync2(switchboardDir(root), { recursive: true });
  copyFileSync(hookBundle, path6.join(switchboardDir(root), "hook.mjs"));
  const settingsFile = settingsPath(root);
  const existing = readJsonFile(settingsFile);
  if (existing === null && existsSync3(settingsFile)) {
    const backupFile = `${settingsFile}.switchboard-backup`;
    copyFileSync(settingsFile, backupFile);
    console.log(`${settingsFile} is not parseable JSON; the original was saved to ${backupFile} before the switchboard hook config was written.`);
  }
  writeJsonFile(settingsFile, mergeSettings(existing));
  const mcpFile = mcpJsonPath(root);
  writeJsonFile(mcpFile, mergeMcpJson(readJsonFile(mcpFile), config.hubUrl));
  appendGitignore(root);
  const ignoredMcp = git(root, "check-ignore", "-q", ".mcp.json").ok;
  const claudeMd = writeClaudeMd(root, { hubUrl: config.hubUrl, baseBranch: config.baseBranch });
  console.log(`switchboard installed in ${root}`);
  console.log(`  hub:        ${config.hubUrl}`);
  console.log(`  repoKey:    ${config.repoKey}`);
  console.log(`  base:       ${config.baseBranch}  (live: ${config.liveBranch})`);
  console.log(`  build/test: ${config.buildCmd}  /  ${config.testCmd}`);
  console.log(`  CLAUDE.md:  ${claudeMd} (${path6.relative(root, claudeMdPath(root))})`);
  console.log(`  MCP:        .mcp.json -> ${config.hubUrl}/v1/mcp (project scope, committed, no secret \u2014`);
  console.log("              the Authorization header is a ${SWITCHBOARD_CLONE_TOKEN:-} template each");
  console.log("              clone fills from .claude/settings.local.json after `switchboard join`)");
  console.log("  transcripts: while a session runs, projected conversation turns (role, capped text,");
  console.log("              tool names + targets) stream to the hub for the operator view. Thinking");
  console.log("              blocks, tool results and file contents never leave the machine.");
  console.log("              A target is a file path \u2014 repo-relative, or its basename when it is");
  console.log("              outside the repo \u2014 or a COMMAND LINE, whose absolute paths are reduced");
  console.log("              the same way and whose remaining arguments are sent as written.");
  console.log('              `"transcripts": false` in .switchboard/config.json disables all of it;');
  console.log("              only `false` and no other value means off.");
  console.log('              `"transcriptDetail": "verbose"` there adds a 400-character, middle-elided');
  console.log("              excerpt of each tool RESULT to those turns \u2014 command output and file");
  console.log('              contents then leave the machine, capped. The default, `"summary"`, sends');
  console.log("              none. Thinking blocks are dropped at both levels. Both settings live in");
  console.log("              the committed config, so they apply to every clone of this repo and");
  console.log("              there is no per-clone override; `switchboard status` states the current");
  console.log("              one from inside any clone.");
  console.log("  resume:     a session start brings up this clone's resident resumer, which runs");
  console.log("              `claude --resume` here for prompts the board sends to a session that has");
  console.log("              ended. One per clone, outliving its sessions; `switchboard serve --stop`");
  console.log('              stops it and `"resume": false` in .switchboard/config.json opts out.');
  console.log("");
  console.log("Next steps:");
  console.log("  1. Commit .claude/settings.json, .mcp.json, .switchboard/config.json, .switchboard/hook.mjs, CLAUDE.md, .gitignore.");
  console.log("  2. Teammates: clone the repo, run `claude`, accept the workspace trust dialog.");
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
  if (existing !== null) writeJsonFile(file, stripSwitchboardHooks(existing));
  const localFile = localSettingsPath(root);
  const localExisting = readJsonFile(localFile);
  if (localExisting !== null) {
    const stripped = stripLocalSettings(localExisting);
    if (stripped === null) rmSync(localFile, { force: true });
    else writeJsonFile(localFile, stripped);
  }
  const mcpFile = mcpJsonPath(root);
  const mcpExisting = readJsonFile(mcpFile);
  let mcpRemoved = false;
  if (mcpExisting !== null) {
    const stripped = stripMcpJson(mcpExisting);
    if (stripped === null) rmSync(mcpFile, { force: true });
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
  rmSync(switchboardDir(root), { recursive: true, force: true });
  let guardRemoved = false;
  const gitDir = git(root, "rev-parse", "--git-dir");
  if (gitDir.ok) {
    const hookFile = path6.resolve(root, gitDir.out, "hooks", "pre-commit");
    try {
      if (readFileSync4(hookFile, "utf8").includes(PRE_COMMIT_MARKER)) {
        rmSync(hookFile, { force: true });
        guardRemoved = true;
      }
    } catch {
    }
  }
  const sectionRemoved = removeClaudeMd(root);
  console.log(`switchboard hooks removed from ${file}; ${switchboardDir(root)} deleted.`);
  if (mcpRemoved) console.log(`The switchboard MCP server was removed from ${mcpFile}.`);
  if (guardRemoved) console.log("The switchboard pre-commit guard was removed from .git/hooks/.");
  if (sectionRemoved) console.log("The switchboard section was removed from CLAUDE.md.");
  console.log("The .gitignore entries and any switchboard/* git branches were left in place.");
  return 0;
}
function readPidRaw(file) {
  try {
    return readFileSync4(file, "utf8").trim();
  } catch {
    return "";
  }
}

// src/enroll.ts
var ENROLL_TIMEOUT_MS = 8e3;
var JOIN_KEY_FILE = "join.key";
function discoverJoinKey(args) {
  if (args.explicit && args.explicit.trim().length > 0) return { key: args.explicit.trim(), from: "--key" };
  const fromEnv = args.env.SWITCHBOARD_JOIN_KEY?.trim();
  if (fromEnv) return { key: fromEnv, from: "SWITCHBOARD_JOIN_KEY" };
  const dataDir = args.env.SWITCHBOARD_DATA_DIR?.trim();
  if (dataDir) {
    const file = path7.join(dataDir, JOIN_KEY_FILE);
    const key = readKeyFile(file);
    return key === null ? null : { key, from: file };
  }
  for (const dir of hubDataDirCandidates(args.homeDir, args.repoKey, JOIN_KEY_FILE)) {
    const file = path7.join(dir, JOIN_KEY_FILE);
    const key = readKeyFile(file);
    if (key !== null) return { key, from: file };
  }
  return null;
}
async function enrollWithHub(args) {
  const body = {
    joinKey: args.joinKey,
    machine: args.machine,
    ...args.cloneHint !== void 0 ? { cloneHint: args.cloneHint } : {}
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
  return { ok: true, cloneToken, cloneId: typeof cloneId === "string" && cloneId.length > 0 ? cloneId : randomUUID() };
}
function storeEnrolment(root, enrolled) {
  const existing = readLocal(root);
  const local = {
    ...existing ?? {},
    cloneId: enrolled.cloneId,
    cloneToken: enrolled.cloneToken,
    machineToken: existing?.machineToken ?? randomBytes(16).toString("hex")
  };
  writeLocal(root, local);
  const settingsFile = localSettingsPath(root);
  writeLocalSettings(root, mergeLocalSettings(readJsonFile(settingsFile), enrolled.cloneToken));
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
  const config = readConfig(root);
  const hubUrl = (args.hubUrl ?? config?.hubUrl)?.replace(/\/$/, "");
  if (!hubUrl) {
    console.error("no hub configured here \u2014 run switchboard init first, or pass --hub <url>");
    return { code: 1, enrolled: false };
  }
  const local = readLocal(root);
  if (local?.cloneToken && args.force !== true) {
    console.log(`this clone is already enrolled with ${hubUrl} as clone ${local.cloneId}; nothing was sent.`);
    console.log("--force re-enrols it (a revoked clone, a rotated join key), replacing the stored token.");
    return { code: 0, enrolled: true };
  }
  const resolved = discoverJoinKey({
    explicit: args.joinKey,
    repoKey: config?.repoKey ?? path7.basename(root),
    env: args.env ?? process.env,
    homeDir: args.homeDir ?? os.homedir()
  });
  if (resolved === null) {
    for (const line of joinKeyMissingLines(hubUrl)) console.error(line);
    return { code: 1, enrolled: false };
  }
  const humanName = gitUserName(root) ?? os.userInfo().username;
  const outcome = await enrollWithHub({
    hubUrl,
    joinKey: resolved.key,
    machine: os.hostname(),
    cloneHint: `${humanName}/${path7.basename(root)}`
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
  appendGitignore(root);
  storeEnrolment(root, { cloneId: outcome.cloneId, cloneToken: outcome.cloneToken });
  console.log(`enrolled with ${hubUrl} as clone ${outcome.cloneId} (join key from ${resolved.from}).`);
  console.log("The clone token is stored in .switchboard/local.json (mode 0600) and as the");
  console.log(`${CLONE_TOKEN_ENV} env var in .claude/settings.local.json \u2014 both gitignored.`);
  console.log("MCP connections from this clone now authenticate with an Authorization header.");
  if (args.quiet !== true) {
    console.log("Every hook call from this clone now presents it; sessions from here appear on the board and hold leases.");
  }
  return { code: 0, enrolled: true };
}

// src/auth.ts
function bearerToken(local) {
  for (const candidate of [local?.cloneToken, local?.machineToken]) {
    if (typeof candidate === "string" && candidate.length > 0) return candidate;
  }
  return void 0;
}

// src/reset.ts
import { existsSync as existsSync4, readFileSync as readFileSync5, rmSync as rmSync2 } from "node:fs";
import { spawnSync as spawnSync2 } from "node:child_process";
import path8 from "node:path";
import readline from "node:readline/promises";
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
    now = lineSet(readFileSync5(path8.join(root, GITIGNORE), "utf8"));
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
    pid = Number(readFileSync5(file, "utf8").trim());
  } catch {
    return null;
  }
  if (!Number.isInteger(pid) || pid <= 0) {
    rmSync2(file, { force: true });
    return null;
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch {
  }
  rmSync2(file, { force: true });
  return pid;
}
function localSwitchboardBranches(root) {
  const r = git(root, "branch", "--list", "switchboard/*", "--format=%(refname:short)");
  if (!r.ok) return [];
  return r.out.split("\n").map((b) => b.trim()).filter((b) => b.length > 0);
}
async function runReset(args) {
  const { root } = args;
  const config = readConfig(root);
  if (config === null) {
    console.error("no .switchboard/config.json here \u2014 this repo is not initialized");
    return 1;
  }
  if (!existsSync4(path8.join(root, ".git"))) {
    console.error(`${root} is not a git repository root. switchboard reset runs at the target repo root.`);
    return 1;
  }
  const status = spawnSync2("git", ["status", "--porcelain", "-z", "--untracked-files=all"], {
    cwd: root,
    encoding: "utf8",
    timeout: 15e3
  });
  if (status.error || status.status !== 0) {
    console.error("git status failed here; reset needs a readable working tree and changed nothing");
    return 1;
  }
  const { own, foreign } = splitStatusEntries(parsePorcelainZ(status.stdout ?? ""), () => gitignoreIsOnlyOurs(root));
  if (foreign.length > 0) {
    console.error("the working tree has uncommitted changes, so reset stopped before touching anything:");
    for (const e of foreign.slice(0, 10)) console.error(`  ${describeEntry(e)}`);
    if (foreign.length > 10) console.error(`  ...and ${foreign.length - 10} more`);
    console.error("commit or discard them, then run reset again");
    if (own.length > 0) {
      console.error(
        `switchboard's own installed files are uncommitted too (${own.map((e) => e.path).slice(0, 5).join(", ")}${own.length > 5 ? `, and ${own.length - 5} more` : ""}); reset leaves those alone and they are not what stopped it`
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
  const heartbeatPid = killPidFile(heartbeatPidPath(root));
  console.log(heartbeatPid !== null ? `stopped heartbeat daemon (pid ${heartbeatPid})` : "no heartbeat pidfile");
  const bgSyncPid = killPidFile(bgSyncPidPath(root));
  if (bgSyncPid !== null) console.log(`stopped bg-sync process (pid ${bgSyncPid})`);
  const servePid = killPidFile(servePidPath(root));
  console.log(servePid !== null ? `stopped serve daemon (pid ${servePid})` : "no serve pidfile");
  rmSync2(transcriptLockPath(root), { force: true });
  const priorLocal = readLocal(root);
  for (const file of [localPath(root), cachePath(root)]) {
    const existed = existsSync4(file);
    rmSync2(file, { force: true });
    console.log(`${existed ? "deleted" : "absent"}  ${path8.relative(root, file)}`);
  }
  if (priorLocal?.cloneToken) {
    writeLocal(root, {
      cloneId: priorLocal.cloneId,
      machineToken: priorLocal.machineToken,
      cloneToken: priorLocal.cloneToken
    });
    console.log(`kept     ${path8.relative(root, localPath(root))} enrolment only (clone ${priorLocal.cloneId})`);
  }
  if (process.env.SWITCHBOARD_SKIP_MCP !== "1") {
    const r = spawnSync2("claude", ["mcp", "remove", "--scope", "local", "switchboard"], {
      cwd: root,
      timeout: 8e3,
      stdio: "ignore"
    });
    console.log(
      !r.error && r.status === 0 ? "removed the local-scope switchboard MCP registration" : "no local-scope switchboard MCP registration was removed (claude unavailable or not registered)"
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
  console.log("  .switchboard/config.json + hook.mjs + .claude/settings.json \u2014 the committed install");
  console.log("  this clone's enrolment (clone id + token) \u2014 `switchboard uninstall` removes it with the directory");
  console.log(`  origin's switchboard/* branches \u2014 shared; \`git push origin --delete <branch>\` removes one`);
  console.log("  the hub's own state \u2014 it lives on the hub machine. A full hub reset there:");
  console.log("    1. stop switchboard-hub");
  console.log("    2. rm -rf <the --data-dir it was started with, default ~/.switchboard-hub/<repoKey>-<hash>>");
  console.log("    3. start switchboard-hub again (it re-clones and prints a fresh board key)");
  for (const p of problems) console.error(p);
  return problems.length === 0 ? 0 : 1;
}

// src/serve.ts
import { spawn, spawnSync as spawnSync3 } from "node:child_process";
import { accessSync, constants, existsSync as existsSync5, readFileSync as readFileSync6, rmSync as rmSync3, statSync, writeFileSync as writeFileSync4 } from "node:fs";
import os2 from "node:os";
import path9 from "node:path";
import { fileURLToPath as fileURLToPath2 } from "node:url";

// src/strings.ts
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

// src/serve.ts
var RESUMER_ENDPOINT = "/v1/hooks/resumer";
function envMs(name, fallback) {
  const n = Number(process.env[name] ?? "");
  return Number.isFinite(n) && n > 0 ? n : fallback;
}
var SERVE_POLL_MS = envMs("SWITCHBOARD_SERVE_MS", 5e3);
var RESUME_TIMEOUT_MS = envMs("SWITCHBOARD_RESUME_TIMEOUT_MS", 9e5);
var RESUME_KILL_GRACE_MS = envMs("SWITCHBOARD_RESUME_KILL_MS", 5e3);
var RESUME_QUEUE_MAX = 8;
var POLL_MIN_MS = 200;
var POLL_MAX_MS = 6e4;
var DETAIL_CAP = 400;
var OUTPUT_CAP = 8e3;
var PARENT_CLAUDE_VARS = ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SSE_PORT"];
function clampPollMs(value, fallback) {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(POLL_MAX_MS, Math.max(POLL_MIN_MS, Math.round(value)));
}
function readPid(file) {
  try {
    const n = Number(readFileSync6(file, "utf8").trim());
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
    if (!statSync(file).isFile()) return false;
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
function resolveExecutable(name, env) {
  if (name.includes(path9.sep) || name.includes("/")) {
    return isExecutableFile(name) ? name : null;
  }
  for (const dir of (env.PATH ?? "").split(path9.delimiter)) {
    if (dir.length === 0) continue;
    const candidate = path9.join(dir, name);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}
var GIT_STATUS_TIMEOUT_MS = 15e3;
function gitDirOf(root) {
  const dot = path9.join(root, ".git");
  try {
    const st = statSync(dot);
    if (st.isDirectory()) return dot;
    if (st.isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync6(dot, "utf8"));
      const target = m?.[1]?.trim();
      if (target !== void 0 && target.length > 0) return path9.resolve(root, target);
    }
  } catch {
    return null;
  }
  return null;
}
function gitOperationInProgress(gitDir) {
  const markers = [
    ["rebase-merge", "a rebase"],
    ["rebase-apply", "a rebase"],
    ["MERGE_HEAD", "a merge"],
    ["CHERRY_PICK_HEAD", "a cherry-pick"],
    ["REVERT_HEAD", "a revert"],
    ["BISECT_LOG", "a bisect"]
  ];
  for (const [name, operation] of markers) {
    if (existsSync5(path9.join(gitDir, name))) return operation;
  }
  return null;
}
function worktreeState(root) {
  const r = spawnSync3("git", ["status", "--porcelain", "--untracked-files=no", "--ignore-submodules=untracked", "-z"], {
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
  const gitDir = gitDirOf(root);
  if (gitDir === null) return why(`no git directory is readable at ${path9.join(root, ".git")}`);
  const operation = gitOperationInProgress(gitDir);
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
  if (typeof args.recordedPath === "string" && args.recordedPath.length > 0) add(path9.dirname(args.recordedPath));
  const encoded = args.root.replace(/[^A-Za-z0-9]/g, "-");
  const configDir = args.env.CLAUDE_CONFIG_DIR;
  if (typeof configDir === "string" && configDir.trim().length > 0) {
    add(path9.join(configDir.trim(), "projects", encoded));
  }
  add(path9.join(args.homeDir, ".claude", "projects", encoded));
  return dirs;
}
function locateSessionTranscript(args) {
  const dirs = transcriptSearchDirs(args);
  const existing = [];
  for (const dir of dirs) {
    const file = path9.join(dir, `${args.sessionId}.jsonl`);
    if (existsSync5(file)) return { state: "found", file };
    if (existsSync5(dir)) existing.push(dir);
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
var RESUME_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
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
  writeFileSync4(ctx.pidFile, String(process.pid) + "\n");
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
    if (readPid(ctx.pidFile) === process.pid) rmSync3(ctx.pidFile, { force: true });
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  const machine = os2.hostname();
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
    if (readConfig(ctx.root) === null) {
      ctx.log(".switchboard/config.json is gone from this clone; this daemon stopped");
      rmSync3(ctx.pidFile, { force: true });
      return 0;
    }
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
        if (readPid(ctx.pidFile) === process.pid) rmSync3(ctx.pidFile, { force: true });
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
          detail: excerpt(resumeSpawnFailed({ sessionId: job.sessionId, detail: String(err.message ?? err) })),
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
    rmSync3(pidFile, { force: true });
    return 0;
  }
  if (!pidAlive(pid)) {
    console.log(`the recorded serve daemon (pid ${pid}) is not running; its pidfile was removed`);
    rmSync3(pidFile, { force: true });
    return 0;
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch {
  }
  rmSync3(pidFile, { force: true });
  console.log(`stopped the switchboard serve daemon (pid ${pid})`);
  return 0;
}
async function runServe(args) {
  const { root, argv } = args;
  const env = args.env ?? process.env;
  const homeDir = args.homeDir ?? os2.homedir();
  const pidFile = servePidPath(root);
  const config = readConfig(root);
  if (config === null) {
    console.error("no .switchboard/config.json here \u2014 this repo is not initialized");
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
  rmSync3(pidFile, { force: true });
  const hubUrl = (flagValue(argv, "hub") ?? config.hubUrl).replace(/\/$/, "");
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
    writeFileSync4(pidFile, String(child.pid) + "\n");
    console.log(`switchboard serve is resident for clone ${credential.cloneId} (pid ${child.pid}, hub ${hubUrl}).`);
    console.log("Prompts sent from the board to an ended session in this clone are resumed by it.");
    console.log("`switchboard serve --stop` stops it.");
    return 0;
  }
  console.log(`switchboard serve \u2014 clone ${credential.cloneId}, hub ${hubUrl}, polling every ${SERVE_POLL_MS}ms`);
  return serveLoop({
    root,
    hubUrl,
    pidFile,
    env,
    homeDir,
    log: (line) => console.log(line)
  });
}

// src/transcript.ts
function readTranscriptDetail(value) {
  return value === "verbose" ? "verbose" : "summary";
}
function transcriptsEnabled(value) {
  return value === void 0 || value === true;
}
var TAIL_READ_MAX = 1024 * 1024;
var FORMAT_CONTROLS = new RegExp("[\\u061C\\u200B-\\u200F\\u202A-\\u202E\\u2060-\\u2064\\u2066-\\u2069\\uFEFF]", "g");

// src/index.ts
var USAGE = `switchboard \u2014 multi-machine agent coordination for one repo

usage:
  switchboard init --hub <url> [--key <join-key>] [--base main] [--build "npm run build"] [--test "npm test"]
      Run at the target repo root. Installs the Claude Code hook config,
      the .switchboard/ hook bundle + config, and the .gitignore entries.
      --key also enrols this clone in the same pass; on the hub machine the
      key is read from the hub's own data dir when --key is absent.
      --no-join installs without enrolling.

  switchboard join [--hub <url>] [--key <join-key>] [--force]
      Exchanges the hub's join key for this clone's own token and stores it in
      .switchboard/local.json (mode 0600, gitignored). Every hook call from this
      clone presents it. Without it the clone is ungated and invisible: its hooks
      fail open, it holds no leases, and it appears nowhere on the board.
      Already-enrolled clones report that and send nothing; --force re-enrols.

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
      has ended (docs/MULTIPLAYER.md \xA73). One per clone: a second invocation names
      the running pid and starts nothing. One resume at a time; a resume is refused
      when the clone has uncommitted changes to tracked files, when it is mid-rebase
      or mid-merge, and when its git state cannot be read at all, and every refusal
      is reported to the hub instead of leaving the prompt pending. An operator can
      cancel a running resume from the board; the daemon stops the run and reports it.
      Every session start in an enrolled clone starts this daemon if none is resident,
      so this command is for starting one by hand and for --stop; \`"resume": false\`
      in .switchboard/config.json turns the automatic start off.

  switchboard reset [--yes]
      Clears this clone's switchboard state for a fresh run: local.json, cache.json,
      the heartbeat daemon, and the local switchboard/* branches. Refuses on a dirty
      tree. The hub's own data dir is not touched (it is printed instead).

  switchboard uninstall
      Removes the Switchboard hooks from .claude/settings.json and deletes .switchboard/.
`;
function flagValue2(argv, name) {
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
  const hubUrl = flagValue2(argv, "hub") ?? process.env.SWITCHBOARD_HUB;
  if (!hubUrl) {
    console.error("init needs --hub <url> (or SWITCHBOARD_HUB in the environment)");
    return 1;
  }
  const root = process.cwd();
  const installed = runInit({
    root,
    hubUrl,
    baseBranch: flagValue2(argv, "base") ?? "main",
    buildCmd: flagValue2(argv, "build") ?? "npm run build",
    testCmd: flagValue2(argv, "test") ?? "npm test"
  });
  if (installed !== 0) return installed;
  if (argv.includes("--no-join")) return 0;
  const explicitKey = flagValue2(argv, "key");
  console.log("");
  const joined = await runJoin({ root, hubUrl, joinKey: explicitKey, quiet: true });
  if (joined.enrolled) {
    console.log("Teammates on other machines enrol with: switchboard join --hub <url> --key <join-key>");
    return 0;
  }
  return explicitKey !== void 0 ? joined.code : 0;
}
async function cmdJoin(argv) {
  const result = await runJoin({
    root: process.cwd(),
    hubUrl: flagValue2(argv, "hub") ?? process.env.SWITCHBOARD_HUB,
    joinKey: flagValue2(argv, "key"),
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
  const hubUrl = flagValue2(argv, "hub") ?? readConfig(root)?.hubUrl;
  if (!hubUrl) {
    console.error("no hub configured here \u2014 run switchboard init first, or pass --hub <url>");
    return 1;
  }
  const humanName = gitUserName(root) ?? os3.userInfo().username;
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
    console.error(detail ? `the hub did not accept the profile: ${detail}` : `the hub at ${hubUrl} did not accept the profile (HTTP ${res.status})`);
    return 1;
  }
  console.log(`profile stored for ${humanName}`);
  return 0;
}
async function cmdTask(argv) {
  const flagIndexes = /* @__PURE__ */ new Set();
  for (const name of ["hub", "area", "paths", "depends"]) {
    const i = argv.indexOf(`--${name}`);
    if (i >= 0) {
      flagIndexes.add(i);
      flagIndexes.add(i + 1);
    }
  }
  const title = argv.filter((_, i) => !flagIndexes.has(i)).join(" ").trim();
  if (title.length === 0) {
    console.error('task needs a title: switchboard task "Add variantId to the cart API" [--area backend] [--paths api/cart.ts,api/types.ts] [--depends T-01]');
    return 1;
  }
  const hubUrl = flagValue2(argv, "hub") ?? readConfig(process.cwd())?.hubUrl;
  if (!hubUrl) {
    console.error("no hub configured here \u2014 run switchboard init first, or pass --hub <url>");
    return 1;
  }
  const body = {
    title,
    area: flagValue2(argv, "area"),
    suggestedPaths: (flagValue2(argv, "paths") ?? "").split(",").map((p) => p.trim()).filter(Boolean),
    dependsOn: (flagValue2(argv, "depends") ?? "").split(",").map((p) => p.trim()).filter(Boolean)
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
  const resolved = resolveBoardKey({ explicit: explicitKey, repoKey, env: process.env, homeDir: os3.homedir() });
  if (resolved === null) {
    console.error("");
    console.error("--sessions reads the hub board stream, which is gated by the hub capability key.");
    console.error("No key was found on this machine: it lives in the hub data dir as board.key");
    console.error("(default ~/.switchboard-hub/<repoKey>-<hash>/board.key), readable only there.");
    console.error("Pass --key <key> (the k= value in the board URL the hub prints at start), or set");
    console.error("SWITCHBOARD_BOARD_KEY, or run this on the hub machine.");
    return 1;
  }
  const snapshot = await fetchBoardSnapshot(hubUrl, resolved.key, 6e3);
  if (!snapshot.ok) {
    console.error("");
    if (snapshot.reason === "unauthorized") console.error(`the board key from ${resolved.from} was rejected by ${hubUrl}`);
    else if (snapshot.reason === "unreachable") {
      console.error(`the board stream at ${hubUrl} is unreachable (board key from ${resolved.from})`);
    } else {
      console.error(
        `the board stream at ${hubUrl} sent no snapshot${snapshot.detail ? ` (${snapshot.detail})` : ""} (board key from ${resolved.from})`
      );
    }
    return 1;
  }
  console.log("");
  console.log(`sessions (board key from ${resolved.from}):`);
  for (const line of formatSessionsTable(snapshot.snapshot, Date.now())) console.log(line);
  return 0;
}
async function cmdStatus(argv) {
  const root = process.cwd();
  const config = readConfig(root);
  if (config === null) {
    console.log("no .switchboard/config.json here \u2014 this repo is not initialized");
    return 1;
  }
  console.log(`hub:    ${config.hubUrl}`);
  console.log(`repo:   ${config.repoKey} (base ${config.baseBranch}, live ${config.liveBranch})`);
  console.log(`build:  ${config.buildCmd}`);
  console.log(`test:   ${config.testCmd}`);
  const local = readLocal(root);
  console.log(
    local?.cloneToken ? `clone:  enrolled as ${local.cloneId}` : local?.machineToken ? "clone:  not enrolled \u2014 local.json holds only the legacy machine token, which the hub upgrades on first contact (switchboard join --key <join-key> enrols it now)" : "clone:  not enrolled \u2014 hooks fail open, no leases are held, and this clone appears on no board (switchboard join --key <join-key>)"
  );
  const detail = readTranscriptDetail(config.transcriptDetail);
  if (!transcriptsEnabled(config.transcripts)) {
    console.log('turns:  off \u2014 no conversation turns leave this clone ("transcripts" in .switchboard/config.json)');
  } else if (detail === "verbose") {
    console.log("turns:  on, VERBOSE \u2014 role, capped text, tool names and targets, PLUS a 400-character");
    console.log("        excerpt of every tool result: command output and file contents leave this clone.");
    console.log("        Set repo-wide in the committed .switchboard/config.json; there is no per-clone override.");
  } else {
    console.log("turns:  on, summary \u2014 role, capped text and tool names with targets leave this clone;");
    console.log("        tool results, file contents and thinking blocks do not.");
  }
  const health = await hubGet(config.hubUrl, "/healthz", 3e3);
  console.log(health !== null ? `health: reachable ${JSON.stringify(health)}` : "health: unreachable");
  if (!argv.includes("--sessions")) return health !== null ? 0 : 1;
  const sessions = await printSessions(config.hubUrl, config.repoKey, flagValue2(argv, "key"));
  return health !== null && sessions === 0 ? 0 : 1;
}
async function cmdReset(argv) {
  return runReset({ root: process.cwd(), yes: argv.includes("--yes") || argv.includes("-y") });
}
async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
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
main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
