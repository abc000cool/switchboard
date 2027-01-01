#!/usr/bin/env node
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
// src/hookmain.ts
import { spawn as spawn2, spawnSync as spawnSync3 } from "node:child_process";
import { randomBytes, randomUUID as randomUUID2 } from "node:crypto";
import { existsSync as existsSync7, readFileSync as readFileSync7, rmSync as rmSync5, statSync as statSync5, writeFileSync as writeFileSync4 } from "node:fs";
import os3 from "node:os";
import path11 from "node:path";

// src/files.ts
import {
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from "node:fs";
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
function servePidPath(root) {
  return path.join(switchboardDir(root), "serve.pid");
}
function transcriptLockPath(root) {
  return path.join(switchboardDir(root), "transcript.lock");
}
var CONFIG_DISPLAY_PATH = ".switchboard/config.json";
function readConfigState(root) {
  const file = configPath(root);
  let text;
  try {
    text = readFileSync(file, "utf8");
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
  mkdirSync(path.dirname(file), { recursive: true });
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
  const unknownOption = /unknown option|unrecognized option/i.test(guarded.out) && guarded.out.includes("force-if-includes");
  if (!guarded.ok && unknownOption) {
    return classifyPush(git(root, "push", "--force-with-lease", ...upstream), false);
  }
  return classifyPush(guarded, true);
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

// src/harness/tooluse.ts
import { existsSync as existsSync2 } from "node:fs";
import os from "node:os";
import path3 from "node:path";
var fileField = (...fields) => (input) => {
  const found = fields.map((f) => input[f]).filter((v) => typeof v === "string" && v.length > 0);
  return found.length > 0 ? found : null;
};
var patchField = (field, dialect) => (input) => {
  const value = input[field];
  if (typeof value !== "string") return null;
  const paths = patchPaths(value, dialect);
  return paths.length > 0 || EMPTY_PATCH.test(value) ? paths : null;
};
var EDIT_TOOLS = {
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
var CANONICAL_TOOLS = {
  Edit: { toolName: "Edit", paths: fileField("file_path") },
  Write: { toolName: "Write", paths: fileField("file_path") },
  MultiEdit: { toolName: "MultiEdit", paths: fileField("file_path") }
};
function rustTrim(line, start) {
  let from = start ?? 0;
  let to = line.length;
  while (to > from && new RegExp("\\p{White_Space}", "u").test(line[to - 1])) to--;
  while (start === void 0 && from < to && new RegExp("\\p{White_Space}", "u").test(line[from])) from++;
  return line.slice(from, to);
}
var EMPTY_PATCH = /^\s*(?:\*\*\* Begin Patch\s*\*\*\* End Patch\s*)?$/;
var PATCH_DIALECTS = {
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
var openCodePath = ({ cwd, file }) => {
  const local = file.replace(/^local:(?=[/~])/, "");
  const home = local === "~" || local.startsWith("~/");
  return home ? path3.join(os.homedir(), local.slice(1)) : path3.resolve(cwd, local);
};
var geminiPath = ({ cwd, file, toolName, input }) => {
  let name = file.replaceAll("\0", "");
  if (/^@./s.test(name) && !existsSync2(path3.resolve(cwd, name))) {
    const bare = name.slice(1).replace(/^[\\/]+/, "");
    const first = bare.split(/[\\/]/)[0];
    if (bare !== "" && (/^@[\\/]/.test(name) || !existsSync2(path3.resolve(cwd, `@${first}`)))) name = bare;
  }
  let direct = path3.resolve(cwd, name);
  try {
    direct = path3.resolve(decodeURIComponent(direct));
  } catch {
  }
  if (toolName !== "replace" || input.old_string === "" || existsSync2(direct)) return direct;
  const wanted = name.replaceAll("\\", "/");
  const base = path3.basename(name);
  const pattern = `:(glob)**/${base.replace(/[*?[\]\\]/g, "\\$&")}`;
  const listed = git(cwd, "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", pattern);
  const found = listed.ok ? [...new Set(listed.out.split("\0"))].map((f) => path3.join(cwd, f)) : [];
  const matches = found.filter((f) => path3.basename(f) === base && f.replaceAll("\\", "/").endsWith(wanted));
  return matches.length === 1 ? matches[0] : direct;
};
var PATH_READERS = { gemini: geminiPath, opencode: openCodePath };
function translateEdit(args) {
  const own = EDIT_TOOLS[args.agent];
  if (own === void 0 || typeof args.toolName !== "string") return null;
  const tools = { ...CANONICAL_TOOLS, ...own };
  if (!Object.hasOwn(tools, args.toolName)) return null;
  const tool = tools[args.toolName];
  const input = args.toolInput ?? {};
  const named2 = tool.paths(input);
  if (named2 === null) return { toolName: tool.toolName, paths: [], unread: args.toolName };
  const read = PATH_READERS[args.agent] ?? (({ cwd, file }) => path3.resolve(cwd, file));
  const paths = named2.map((file) => read({ cwd: args.cwd, file, toolName: args.toolName, input }));
  return { toolName: tool.toolName, paths: [...new Set(paths)] };
}

// src/heldindex.ts
import { existsSync as existsSync3, readFileSync as readFileSync3, rmSync as rmSync2, statSync } from "node:fs";
import path4 from "node:path";

// src/pid.ts
import { readFileSync as readFileSync2 } from "node:fs";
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

// src/heldindex.ts
var OWNER_MAX_AGE_MS = 10 * 60 * 1e3;
function journalPath(root) {
  return path4.join(switchboardDir(root), "held-index.pid");
}
function gitDir(root) {
  const dotGit = path4.join(root, ".git");
  try {
    if (statSync(dotGit).isDirectory()) return dotGit;
    return path4.resolve(
      root,
      readFileSync3(dotGit, "utf8").replace(/^gitdir: /, "").trim()
    );
  } catch {
    return dotGit;
  }
}
function isRebasing(root) {
  return ["rebase-merge", "rebase-apply"].some((name) => existsSync3(path4.join(gitDir(root), name)));
}
function isMidway(root) {
  const traces = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "sequencer"];
  return isRebasing(root) || traces.some((name) => existsSync3(path4.join(gitDir(root), name)));
}
function stagedLines(root) {
  const r = gitRaw(root, ["ls-files", "--stage", "-z"]);
  return r.ok ? r.out.split("\0").filter((line) => line.length > 0) : null;
}
var pathOf = (line) => line.slice(line.indexOf("	") + 1);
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
  rmSync2(journalPath(root), { force: true });
  return false;
}
function restoreIndex(root) {
  const file = journalPath(root);
  if (!existsSync3(file)) return true;
  let journal;
  try {
    journal = JSON.parse(readFileSync3(file, "utf8"));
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
  rmSync2(file, { force: true });
  return true;
}
function ownRebase(pid = process.pid) {
  const seconds = Math.floor(Date.now() / 1e3);
  return ["-X", `rename-threshold=50.000000${String(pid).padStart(10, "0")}${String(seconds).padStart(10, "0")}%`];
}
function abortOwnRebase(root) {
  let options;
  try {
    options = readFileSync3(path4.join(gitDir(root), "rebase-merge", "strategy_opts"), "utf8");
  } catch {
    return;
  }
  const mark = /rename-threshold=50\.000000(\d{10})(\d{10})%/.exec(options);
  if (mark === null) return;
  const pid = Number(mark[1]);
  const ownerRuns = pid !== process.pid && pidAlive(pid) && Date.now() - Number(mark[2]) * 1e3 < OWNER_MAX_AGE_MS;
  if (!ownerRuns) gitRaw(root, ["rebase", "--abort"]);
}

// src/hub.ts
import http from "node:http";

// src/wire.ts
var PROTOCOL_VERSION = 2;

// src/hub.ts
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
var LEFT_OUT_NAMED = 5;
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

// src/leftout.ts
import { copyFileSync as copyFileSync2, existsSync as existsSync4, lstatSync, mkdirSync as mkdirSync2, readdirSync, readFileSync as readFileSync4, rmSync as rmSync3, statSync as statSync2 } from "node:fs";
import path5 from "node:path";
var SECRET_NAMES = /* @__PURE__ */ new Set([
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
var SECRET_EXTENSIONS = /\.(pem|key|p8|p12|pfx|jks|keystore|ppk|kdbx)$/;
var SECRET_PATHS = /(^|\/)(\.aws\/credentials|\.switchboard\/local\.json|\.claude\/settings\.local\.json)$/;
var ENV_TEMPLATE = /\.(example|sample|template|dist)$/;
function looksSecret(file) {
  const lower = file.toLowerCase();
  const name = lower.slice(lower.lastIndexOf("/") + 1);
  if (name.startsWith(".env.")) return !ENV_TEMPLATE.test(name);
  return SECRET_NAMES.has(name) || SECRET_EXTENSIONS.test(name) || SECRET_PATHS.test(lower);
}
function isOwnState(file) {
  return file === ".claude/settings.local.json" || file.endsWith(".switchboard-backup") || file.startsWith(".switchboard/") && file !== ".switchboard/config.json" && file !== ".switchboard/hook.mjs";
}
var decode = (raw) => Buffer.from(raw, "latin1").toString("utf8");
var encode = (text) => Buffer.from(text.normalize("NFC"), "utf8").toString("latin1");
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
      return readFileSync4(path5.join(gitDir(root), name), "utf8").split("\n").filter(Boolean);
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
var RECORD_FILE = /^untracked-.*\.pid$/;
var RECORD_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1e3;
var FOLDER_SETTLED_MS = 50;
var MOVED_MAX = 1e3;
function recordPath(root, sessionId) {
  return path5.join(switchboardDir(root), `untracked-${sessionId.replace(/[^\w-]/g, "_").slice(0, 80)}.pid`);
}
function parseRecord(file) {
  try {
    const stored = JSON.parse(readFileSync4(file, "utf8"));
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
var loaded = null;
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
    mkdirSync2(path5.dirname(file), { recursive: true });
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
var onDisk = (root, file) => Buffer.concat([Buffer.from(`${root}/`), Buffer.from(file, "latin1")]);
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
      mtime = statSync2(onDisk(root, folder)).mtimeMs;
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
var wasHere = (record, file) => record !== null && (record.files.has(file) || ignoredAtStart(record, file) !== null);
function snapshot(root, sessionId, reason, except = /* @__PURE__ */ new Set()) {
  const entries = readStatus(root, "all", "matching");
  if (entries === null) {
    rmSync3(recordPath(root, sessionId), { force: true });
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
    return JSON.parse(readFileSync4(file, "utf8"));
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
  if (text === null && !existsSync4(file)) return;
  const notes = readNotes(file);
  if (notes[kind]?.text === (text ?? void 0)) return;
  if (text === null) delete notes[kind];
  else notes[kind] = { text, told: false };
  writeNotes(file, notes);
}
function takeNotes(root, sessionId) {
  const file = notesPath(root, sessionId);
  if (!existsSync4(file)) return null;
  const notes = readNotes(file);
  const fresh = Object.values(notes).filter((n) => !n.told);
  if (fresh.length === 0) return null;
  for (const note of fresh) note.told = true;
  writeNotes(file, notes);
  return fresh.map((n) => n.text).join("\n");
}
var isLocked = (out) => /\.lock\b/.test(out);
var STAGE_TRIES = 64;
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
    if (!existsSync4(recordPath(root, sessionId))) snapshot(root, sessionId, "unsure");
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
  const noRecord = !existsSync4(recordPath(root, sessionId));
  const mayConflict = isMidway(root) || relPaths.some((p) => hasMarkers(path5.join(root, p)));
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
    return /^<{7} /m.test(readFileSync4(file, "utf8"));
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
  const index = path5.join(gitDir(root), "index");
  const copy = `${index}.switchboard-${process.pid}`;
  const env = { GIT_INDEX_FILE: copy };
  try {
    copyFileSync2(index, copy);
    const input = held.map((f) => `${f}\0`).join("");
    const removed = gitRaw(root, ["update-index", "--force-remove", "-z", "--stdin"], { input, env });
    return removed.ok ? gitRaw(root, commit, { env }) : removed;
  } catch (err) {
    return { ok: false, out: String(err) };
  } finally {
    rmSync3(copy, { force: true });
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
    for (const name of readdirSync(dir)) {
      const file = path5.join(dir, name);
      if (RECORD_FILE.test(name) && Date.now() - statSync2(file).mtimeMs >= maxAgeMs) rmSync3(file, { force: true });
    }
  } catch {
  }
}

// src/microcommit-lock.ts
import { randomUUID } from "node:crypto";
import { lstatSync as lstatSync2, mkdirSync as mkdirSync3, readdirSync as readdirSync2, renameSync as renameSync2, rmdirSync, unlinkSync, writeFileSync as writeFileSync2 } from "node:fs";
import path6 from "node:path";
var WAIT_MS = 2e3;
var POLL_MS = 20;
var STALE_MS = 12e4;
var sleeper = new Int32Array(new SharedArrayBuffer(4));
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
    unlinkSync(path6.join(dir, owner));
    rmdirSync(dir);
  } catch {
  }
}
function clearStaleOwner(dir) {
  try {
    if (!lstatSync2(dir).isDirectory()) return;
    const entries = readdirSync2(dir);
    const owner = entries.length === 1 ? entries[0] : void 0;
    const match = owner?.match(/^(\d+)-[0-9a-f-]{36}$/);
    if (!owner || !match || Number(match[1]) <= 0) return;
    const marker = lstatSync2(path6.join(dir, owner));
    if (!marker.isFile()) return;
    const age = Date.now() - marker.mtimeMs;
    if (age >= STALE_MS || dead(Number(match[1]))) release(dir, owner);
  } catch {
  }
}
function withMicroCommitLock(root, fallback, run) {
  const dir = path6.join(gitDir(root), "switchboard-microcommit.lock");
  const owner = `${process.pid}-${randomUUID()}`;
  const candidate = `${dir}-${owner}`;
  const deadline = performance.now() + WAIT_MS;
  try {
    mkdirSync3(candidate, { mode: 448 });
    writeFileSync2(path6.join(candidate, owner), "", { flag: "wx", mode: 384 });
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

// src/mcpjson.ts
import path7 from "node:path";
var MCP_SERVER_NAME = "switchboard";
function mcpJsonPath(root) {
  return path7.join(root, ".mcp.json");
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

// src/serve.ts
import { spawn, spawnSync as spawnSync2 } from "node:child_process";
import { accessSync, constants as constants2, existsSync as existsSync5, readFileSync as readFileSync5, rmSync as rmSync4, statSync as statSync3, writeFileSync as writeFileSync3 } from "node:fs";
import os2 from "node:os";
import path8 from "node:path";
import { fileURLToPath } from "node:url";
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
    if (!statSync3(file).isFile()) return false;
    accessSync(file, constants2.X_OK);
    return true;
  } catch {
    return false;
  }
}
function resolveExecutable(name, env) {
  if (name.includes(path8.sep) || name.includes("/")) {
    return isExecutableFile(name) ? name : null;
  }
  for (const dir of (env.PATH ?? "").split(path8.delimiter)) {
    if (dir.length === 0) continue;
    const candidate = path8.join(dir, name);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}
var GIT_STATUS_TIMEOUT_MS = 15e3;
function gitDirOf(root) {
  const dot = path8.join(root, ".git");
  try {
    const st = statSync3(dot);
    if (st.isDirectory()) return dot;
    if (st.isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync5(dot, "utf8"));
      const target = m?.[1]?.trim();
      if (target !== void 0 && target.length > 0) return path8.resolve(root, target);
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
    if (existsSync5(path8.join(gitDir2, name))) return operation;
  }
  return null;
}
function worktreeState(root) {
  const r = spawnSync2("git", ["status", "--porcelain", "--untracked-files=no", "--ignore-submodules=untracked", "-z"], {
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
  if (gitDir2 === null) return why(`no git directory is readable at ${path8.join(root, ".git")}`);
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
  if (typeof args.recordedPath === "string" && args.recordedPath.length > 0) add(path8.dirname(args.recordedPath));
  const encoded = args.root.replace(/[^A-Za-z0-9]/g, "-");
  const configDir = args.env.CLAUDE_CONFIG_DIR;
  if (typeof configDir === "string" && configDir.trim().length > 0) {
    add(path8.join(configDir.trim(), "projects", encoded));
  }
  add(path8.join(args.homeDir, ".claude", "projects", encoded));
  return dirs;
}
function locateSessionTranscript(args) {
  const dirs = transcriptSearchDirs(args);
  const existing = [];
  for (const dir of dirs) {
    const file = path8.join(dir, `${args.sessionId}.jsonl`);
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
  writeFileSync3(ctx.pidFile, String(process.pid) + "\n");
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
    if (readPid(ctx.pidFile) === process.pid) rmSync4(ctx.pidFile, { force: true });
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
    const config = readConfig(ctx.root);
    if (config === null) {
      ctx.log(
        readConfigState(ctx.root).kind === "invalid" ? ".switchboard/config.json is not valid JSON in this clone; this daemon stopped" : ".switchboard/config.json is gone from this clone; this daemon stopped"
      );
      rmSync4(ctx.pidFile, { force: true });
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
        if (readPid(ctx.pidFile) === process.pid) rmSync4(ctx.pidFile, { force: true });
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
    return fileURLToPath(import.meta.url);
  } catch {
    return process.argv[1] ?? "";
  }
}
function stopServe(pidFile) {
  const pid = readPid(pidFile);
  if (pid === null) {
    console.log("no switchboard serve daemon is recorded for this clone; nothing was stopped");
    rmSync4(pidFile, { force: true });
    return 0;
  }
  if (!pidAlive(pid)) {
    console.log(`the recorded serve daemon (pid ${pid}) is not running; its pidfile was removed`);
    rmSync4(pidFile, { force: true });
    return 0;
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch {
  }
  rmSync4(pidFile, { force: true });
  console.log(`stopped the switchboard serve daemon (pid ${pid})`);
  return 0;
}
async function runServe(args) {
  const { root, argv } = args;
  const env = args.env ?? process.env;
  const homeDir = args.homeDir ?? os2.homedir();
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
  rmSync4(pidFile, { force: true });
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
    writeFileSync3(pidFile, String(child.pid) + "\n");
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

// src/targets.ts
import { existsSync as existsSync6, lstatSync as lstatSync3, readFileSync as readFileSync6, readlinkSync, realpathSync } from "node:fs";
import path9 from "node:path";
var MAX_LINKS = 40;
function realTarget(file, links = 0) {
  try {
    return realpathSync.native(file);
  } catch {
  }
  const parent = path9.dirname(file);
  if (parent === file) return file;
  try {
    if (links < MAX_LINKS && lstatSync3(file).isSymbolicLink()) {
      return realTarget(path9.resolve(parent, readlinkSync(file)), links + 1);
    }
  } catch {
  }
  return path9.join(realTarget(parent, links), path9.basename(file));
}
function findInstallRoot(dir) {
  for (let at = path9.resolve(dir); ; at = path9.dirname(at)) {
    if (existsSync6(configPath(at))) return at;
    if (existsSync6(path9.join(at, ".git")) || path9.dirname(at) === at) return null;
  }
}
function targetsOf(root, file, leased = () => []) {
  const real = realTarget(file);
  const itself = path9.join(realTarget(path9.dirname(file)), path9.basename(file));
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
  const realRoot = realTarget(path9.resolve(root));
  const install = findInstallRoot(path9.dirname(real));
  if (install !== null && install !== realRoot) {
    if (!readLocal(install)?.cloneToken) return null;
    return named(install, install, real, leased);
  }
  return named(root, realRoot, real, leased);
}
function named(root, realRoot, real, leased) {
  const rel = path9.relative(realRoot, real);
  if (rel === "" || rel === ".." || rel.startsWith(`..${path9.sep}`) || path9.isAbsolute(rel)) return null;
  const relPath = rel.split(path9.sep).join("/");
  if (!existsSync6(path9.join(realRoot, ".git")) || !existsSync6(path9.join(realRoot, ".GIT"))) return { root, relPath };
  const tracked = trackedName(realRoot, relPath);
  if (tracked !== null) return { root, relPath: tracked };
  const held = leased(root).find((p) => fold(p) === fold(relPath));
  return { root, relPath: held ?? relPath.normalize("NFC") };
}
var fold = (p) => p.normalize("NFC").toLowerCase();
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
var indexes = /* @__PURE__ */ new Map();
var foldedIndexes = /* @__PURE__ */ new Map();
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
    let gitDir2 = path9.join(root, ".git");
    if (lstatSync3(gitDir2).isFile()) {
      gitDir2 = path9.resolve(
        root,
        readFileSync6(gitDir2, "utf8").replace(/^gitdir: /, "").trim()
      );
    }
    return readFileSync6(path9.join(gitDir2, "index"));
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

// src/transcript.ts
import { closeSync, openSync, readSync, statSync as statSync4 } from "node:fs";
import path10 from "node:path";
function readTranscriptDetail(value) {
  return value === "verbose" ? "verbose" : "summary";
}
function transcriptsEnabled(value) {
  return value === void 0 || value === true;
}
var TRANSCRIPT_TEXT_CAP = 1200;
var TRANSCRIPT_TARGET_CAP = 120;
var TRANSCRIPT_EXCERPT_CAP = 400;
var EXCERPT_JOIN_MAX = 32;
var ELISION = " \u2026 ";
var TRANSCRIPT_BATCH_MAX = 25;
var TRANSCRIPT_PENDING_MAX = 200;
var TAIL_READ_MAX = 1024 * 1024;
function elideMiddle(text, cap = TRANSCRIPT_EXCERPT_CAP) {
  if (text.length <= cap) return text;
  const room = Math.max(0, cap - ELISION.length);
  const head = Math.ceil(room / 2);
  return text.slice(0, head) + ELISION + (room - head > 0 ? text.slice(text.length - (room - head)) : "");
}
var FORMAT_CONTROLS = new RegExp("[\\u061C\\u200B-\\u200F\\u202A-\\u202E\\u2060-\\u2064\\u2066-\\u2069\\uFEFF]", "g");
function stripFormatControls(s) {
  return s.replace(FORMAT_CONTROLS, "");
}
var ANSI_RUNS = /\u001b\[[0-9;?]*[ -\/]*[@-~]|\u001b[@-Z\\-_]/g;
var C0_C1_CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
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
function scrubCommandPaths(command, root) {
  return command.replace(/(?<![A-Za-z0-9._~:/-])\/[^\s'"`|;&<>()]+/g, (match) => {
    const rel = repoRelative(root, match);
    if (rel !== null) return rel;
    const base = path10.basename(match);
    return base.length > 0 ? base : match;
  });
}
function toolTarget(input, root) {
  if (typeof input !== "object" || input === null) return void 0;
  const i = input;
  const fp = i.file_path ?? i.notebook_path;
  if (typeof fp === "string" && fp.length > 0) {
    return capTarget(repoRelative(root, fp) ?? path10.basename(fp));
  }
  if (typeof i.command === "string" && i.command.length > 0) return capTarget(scrubCommandPaths(i.command, root));
  return void 0;
}
var EMPTY_RECORD = { turn: null, toolUseIds: [], results: [] };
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
    size = statSync4(file).size;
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

// src/hookmain.ts
var STOP_FETCH_TIMEOUT_MS = 3e3;
var PRE_TOOL_HUB_TIMEOUT_MS = 2e3;
var PRE_TOOL_PATCH_BUDGET_MS = 3500;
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
var CLI_AGENTS = /* @__PURE__ */ new Set(["claude-code", "codex", "cursor", "gemini", "opencode"]);
function agentFromArgv(argv) {
  const v = flag(argv, "agent");
  return CLI_AGENTS.has(v) ? v : "claude-code";
}
var PROMPT_CHANNEL = {
  "claude-code": true,
  codex: true,
  cursor: true,
  gemini: false,
  opencode: true
};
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
var SHELL_TOOL_NAMES = /* @__PURE__ */ new Set([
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
function foreignRoot(cwd, edit) {
  const around = findInstallRoot(cwd) ?? findInstallRoot(realTarget(path11.resolve(cwd)));
  if (around !== null) return around;
  for (const file of edit?.paths ?? []) {
    const root = findInstallRoot(path11.dirname(realTarget(file)));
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
  const files = file === null ? edit?.paths ?? [] : [path11.resolve(input.cwd ?? root, file)];
  const targets = files.flatMap((f) => targetsOf(root, f, leased));
  return targets.filter((t, i) => targets.findIndex((u) => u.root === t.root && u.relPath === t.relPath) === i);
}
var leasedIn = (root) => Object.keys(readCache(root)?.leases ?? {});
var WIRE_EDIT_TOOLS = /* @__PURE__ */ new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
function respelled(root, input, targets) {
  const file = input.tool_input?.file_path ?? input.tool_input?.notebook_path;
  if (!WIRE_EDIT_TOOLS.has(input.tool_name ?? "") || typeof file !== "string" || file === "") return null;
  const read = path11.relative(input.cwd ?? "", file).split(path11.sep).join("/");
  const only = targets.length === 1 ? targets[0] : void 0;
  if (only !== void 0 && only.root === root && only.relPath === read) return null;
  if (targets.length === 0 && (read.startsWith("..") || path11.isAbsolute(read))) return null;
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
    machine: os3.hostname(),
    at: now
  };
}
function spawnDetachedHook(root, args) {
  const hookPath = path11.join(root, ".switchboard", "hook.mjs");
  if (!existsSync7(hookPath)) return null;
  try {
    const child = spawn2(process.execPath, [hookPath, ...args], {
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
var PARSES_CLAUDE_SHAPE = /* @__PURE__ */ new Set(["claude-code", "codex", "opencode"]);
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
    const tool_input = relPath === null ? {} : { file_path: path11.join(at, relPath) };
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
  if (typeof local.cloneId !== "string" || local.cloneId.length === 0) local.cloneId = randomUUID2();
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
  const hookFile = path11.resolve(root, gitDir2.out, "hooks", "pre-commit");
  if (existsSync7(hookFile)) {
    const current = readFileSync7(hookFile, "utf8");
    if (!current.includes(PRE_COMMIT_MARKER)) return;
  }
  const script = [
    "#!/bin/sh",
    PRE_COMMIT_MARKER,
    'exec node "$(git rev-parse --show-toplevel)/.switchboard/hook.mjs" pre-commit',
    ""
  ].join("\n");
  writeFileSync4(hookFile, script, { mode: 493 });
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
  rmSync5(pidFile, { force: true });
  const pid = spawnDetachedHook(root, ["heartbeat", "--session", sessionId, "--claude-pid", String(process.ppid)]);
  if (pid !== null) writeFileSync4(pidFile, String(pid) + "\n");
}
function startResumer(root, config, local) {
  if (config.resume === false) return;
  if (typeof local.cloneToken !== "string" || local.cloneToken.length === 0) return;
  const pidFile = servePidPath(root);
  const running = readPid(pidFile);
  if (running !== null && pidAlive(running)) return;
  rmSync5(pidFile, { force: true });
  spawnDetachedHook(root, ["serve"]);
}
function ensureMcpRegistered(root, config, local) {
  if (projectMcpDeclaresHub(root, config.hubUrl)) return "project";
  if (local.mcpRegistered) return "already";
  if (process.env.SWITCHBOARD_SKIP_MCP === "1") return "skipped";
  const credential = local.cloneToken ? ["--header", `Authorization: Bearer ${local.cloneToken}`, MCP_SERVER_NAME, mcpEndpoint(config.hubUrl)] : [MCP_SERVER_NAME, `${mcpEndpoint(config.hubUrl)}?t=${local.machineToken}`];
  const r = spawnSync3("claude", ["mcp", "add", "--transport", "http", "--scope", "local", ...credential], {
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
    humanName: gitUserName(root) ?? os3.userInfo().username,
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
    humanName: gitUserName(root) ?? os3.userInfo().username,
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
  const command = toolName === "Bash" && typeof input.tool_input?.command === "string" ? input.tool_input.command : void 0;
  const exitCode = toolName === "Bash" ? opts.failed ? bashExitCode(input.tool_response) ?? failureExitCode(input.error) : bashExitCode(input.tool_response) ?? (agent === "claude-code" ? 0 : void 0) : void 0;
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
  return path11.join(root, ".switchboard", "bgsync-rerun.pid");
}
var BG_SYNC_MAX_PASSES = 4;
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
      writeFileSync4(rerunFile, String(process.pid) + "\n");
    } catch {
    }
    process.exit(0);
  }
  writeFileSync4(pidFile, String(process.pid) + "\n");
  let handoff = false;
  try {
    for (let pass = 0; pass < BG_SYNC_MAX_PASSES; pass += 1) {
      rmSync5(rerunFile, { force: true });
      bgSyncPass(root, config);
      if (!existsSync7(rerunFile)) break;
      handoff = pass === BG_SYNC_MAX_PASSES - 1;
    }
  } finally {
    rmSync5(pidFile, { force: true });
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
  rmSync5(pidFile, { force: true });
  process.exit(0);
}
function acquireTranscriptLock(root) {
  const file = transcriptLockPath(root);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync4(file, String(process.pid) + "\n", { flag: "wx" });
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
    rmSync5(file, { force: true });
  }
  return false;
}
function releaseTranscriptLock(root) {
  const file = transcriptLockPath(root);
  if (readPid(file) === process.pid) rmSync5(file, { force: true });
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
  writeFileSync4(pidFile, String(process.pid) + "\n");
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
      rmSync5(pidFile, { force: true });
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
      rmSync5(pidFile, { force: true });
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
if (!("__switchboardHookmainAsLibrary" in globalThis)) main().catch(() => process.exit(0));
export {
  agentFromArgv,
  cursorCommon,
  cursorToolInput,
  ensureLocal,
  ensureWorkBranch,
  hookCommon,
  hubCall,
  hubCallRaw,
  microCommitSweep,
  spawnDetachedHook,
  sweptPaths
};
