#!/usr/bin/env node
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
// src/index.ts
import os from "node:os";

// src/files.ts
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
function heartbeatPidPath(root) {
  return path.join(switchboardDir(root), "heartbeat.pid");
}
function readConfig(root) {
  return readJsonFile(configPath(root));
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
function gitUserName(root) {
  const r = git(root, "config", "user.name");
  return r.ok && r.out.length > 0 ? r.out : null;
}

// src/wire.ts
var PROTOCOL_VERSION = 2;

// src/hub.ts
var HUB_TIMEOUT_MS = 2500;
async function hubPostRaw(hubUrl, pathName, body, timeoutMs = HUB_TIMEOUT_MS) {
  try {
    const res = await fetch(`${hubUrl.replace(/\/$/, "")}${pathName}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Switchboard-Version": String(PROTOCOL_VERSION)
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs)
    });
    let parsed = null;
    try {
      parsed = await res.json();
    } catch {
      parsed = null;
    }
    return { status: res.status, body: parsed };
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
import { copyFileSync, existsSync, mkdirSync as mkdirSync2, readFileSync as readFileSync2, rmSync, writeFileSync as writeFileSync2 } from "node:fs";
import path2 from "node:path";
import { fileURLToPath } from "node:url";

// src/settings.ts
var HOOK_MATCHER = "Edit|Write|MultiEdit|NotebookEdit|Bash";
var HOOK_CMD_PREFIX = 'node "$CLAUDE_PROJECT_DIR"/.switchboard/hook.mjs';
function command(mode, timeout) {
  return { type: "command", command: `${HOOK_CMD_PREFIX} ${mode}`, timeout };
}
function http(hubUrl, endpoint, timeout) {
  return { type: "http", url: `${hubUrl.replace(/\/$/, "")}${endpoint}`, timeout };
}
function switchboardHookConfig(hubUrl) {
  return {
    PreToolUse: [
      {
        matcher: HOOK_MATCHER,
        hooks: [http(hubUrl, "/v1/hooks/pre-tool-use", 3), command("pre-l1", 3)]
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
        hooks: [http(hubUrl, "/v1/hooks/user-prompt-submit", 3)]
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
function mergeSettings(existing, hubUrl) {
  const out = { ...existing ?? {} };
  const hooks = { ...out.hooks ?? {} };
  const ours = switchboardHookConfig(hubUrl);
  for (const [event, groups] of Object.entries(ours)) {
    const kept = (hooks[event] ?? []).filter((g) => !isSwitchboardGroup(g));
    hooks[event] = [...kept, ...groups];
  }
  out.hooks = hooks;
  return out;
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
  return out;
}

// src/init.ts
var GITIGNORE_LINES = [".switchboard/local.json", ".switchboard/*.pid", ".switchboard/cache.json"];
function settingsPath(root) {
  return path2.join(root, ".claude", "settings.json");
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
  for (const c of candidates) if (existsSync(c)) return c;
  return null;
}
function appendGitignore(root) {
  const file = path2.join(root, ".gitignore");
  const current = existsSync(file) ? readFileSync2(file, "utf8") : "";
  const have = new Set(current.split("\n").map((l) => l.trim()));
  const missing = GITIGNORE_LINES.filter((l) => !have.has(l));
  if (missing.length === 0) return;
  const sep = current.length === 0 || current.endsWith("\n") ? "" : "\n";
  writeFileSync2(file, current + sep + missing.join("\n") + "\n");
}
function runInit(args) {
  const { root, hubUrl, baseBranch, buildCmd, testCmd } = args;
  if (!existsSync(path2.join(root, ".git"))) {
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
  copyFileSync(hookBundle, path2.join(switchboardDir(root), "hook.mjs"));
  const settingsFile = settingsPath(root);
  const existing = readJsonFile(settingsFile);
  if (existing === null && existsSync(settingsFile)) {
    const backupFile = `${settingsFile}.switchboard-backup`;
    copyFileSync(settingsFile, backupFile);
    console.log(`${settingsFile} is not parseable JSON; the original was saved to ${backupFile} before the switchboard hook config was written.`);
  }
  writeJsonFile(settingsFile, mergeSettings(existing, config.hubUrl));
  appendGitignore(root);
  console.log(`switchboard installed in ${root}`);
  console.log(`  hub:        ${config.hubUrl}`);
  console.log(`  repoKey:    ${config.repoKey}`);
  console.log(`  base:       ${config.baseBranch}  (live: ${config.liveBranch})`);
  console.log(`  build/test: ${config.buildCmd}  /  ${config.testCmd}`);
  console.log("");
  console.log("Next steps:");
  console.log("  1. Commit .claude/settings.json, .switchboard/config.json, .switchboard/hook.mjs, .gitignore.");
  console.log("  2. Teammates: clone the repo, run `claude`, accept the workspace trust dialog.");
  console.log("     Session registration, the pre-commit guard, the heartbeat and MCP wiring are automatic.");
  return 0;
}
function runUninstall(root) {
  const file = settingsPath(root);
  const existing = readJsonFile(file);
  if (existing !== null) writeJsonFile(file, stripSwitchboardHooks(existing));
  const pid = Number(readPidRaw(heartbeatPidPath(root)));
  if (Number.isInteger(pid) && pid > 0) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
    }
  }
  rmSync(switchboardDir(root), { recursive: true, force: true });
  let guardRemoved = false;
  const gitDir = git(root, "rev-parse", "--git-dir");
  if (gitDir.ok) {
    const hookFile = path2.resolve(root, gitDir.out, "hooks", "pre-commit");
    try {
      if (readFileSync2(hookFile, "utf8").includes(PRE_COMMIT_MARKER)) {
        rmSync(hookFile, { force: true });
        guardRemoved = true;
      }
    } catch {
    }
  }
  console.log(`switchboard hooks removed from ${file}; ${switchboardDir(root)} deleted.`);
  if (guardRemoved) console.log("The switchboard pre-commit guard was removed from .git/hooks/.");
  console.log("The .gitignore entries and any switchboard/* git branches were left in place.");
  return 0;
}
function readPidRaw(file) {
  try {
    return readFileSync2(file, "utf8").trim();
  } catch {
    return "";
  }
}

// src/index.ts
var USAGE = `switchboard \u2014 multi-machine agent coordination for one repo

usage:
  switchboard init --hub <url> [--base main] [--build "npm run build"] [--test "npm test"]
      Run at the target repo root. Installs the Claude Code hook config,
      the .switchboard/ hook bundle + config, and the .gitignore entries.

  switchboard task "<title>" [--area backend|frontend|infra|tests] [--paths a.ts,b.ts] [--depends T-01]
      Puts a task on the board; suggested paths are pre-leased at claim time.

  switchboard profile "<freeform text about yourself>"
      Sends your context-pack profile to the hub.

  switchboard status
      Hub reachability plus the local switchboard config.

  switchboard uninstall
      Removes the Switchboard hooks from .claude/settings.json and deletes .switchboard/.
`;
function flagValue(argv, name) {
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
  const hubUrl = flagValue(argv, "hub") ?? process.env.SWITCHBOARD_HUB;
  if (!hubUrl) {
    console.error("init needs --hub <url> (or SWITCHBOARD_HUB in the environment)");
    return 1;
  }
  return runInit({
    root: process.cwd(),
    hubUrl,
    baseBranch: flagValue(argv, "base") ?? "main",
    buildCmd: flagValue(argv, "build") ?? "npm run build",
    testCmd: flagValue(argv, "test") ?? "npm test"
  });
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
  const hubUrl = flagValue(argv, "hub") ?? readConfig(root)?.hubUrl;
  if (!hubUrl) {
    console.error("no hub configured here \u2014 run switchboard init first, or pass --hub <url>");
    return 1;
  }
  const humanName = gitUserName(root) ?? os.userInfo().username;
  const res = await hubPostRaw(hubUrl, "/v1/profile", { humanName, raw }, 5e3);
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
  const hubUrl = flagValue(argv, "hub") ?? readConfig(process.cwd())?.hubUrl;
  if (!hubUrl) {
    console.error("no hub configured here \u2014 run switchboard init first, or pass --hub <url>");
    return 1;
  }
  const body = {
    title,
    area: flagValue(argv, "area"),
    suggestedPaths: (flagValue(argv, "paths") ?? "").split(",").map((p) => p.trim()).filter(Boolean),
    dependsOn: (flagValue(argv, "depends") ?? "").split(",").map((p) => p.trim()).filter(Boolean)
  };
  const res = await hubPostRaw(hubUrl, "/v1/tasks", body, 5e3);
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
async function cmdStatus() {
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
  const health = await hubGet(config.hubUrl, "/healthz", 3e3);
  console.log(health !== null ? `health: reachable ${JSON.stringify(health)}` : "health: unreachable");
  return health !== null ? 0 : 1;
}
async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  switch (cmd) {
    case "init":
      process.exit(await cmdInit(rest));
      break;
    case "profile":
      process.exit(await cmdProfile(rest));
      break;
    case "task":
      process.exit(await cmdTask(rest));
      break;
    case "status":
      process.exit(await cmdStatus());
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
