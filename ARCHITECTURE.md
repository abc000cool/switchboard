# Switchboard v2 — Architecture

This document turns `SWITCHBOARD_FEATURES.md` (the spec) into concrete build decisions.
Where the spec and platform reality conflict, this doc records the resolution and why.
Spec section references (§) point at SWITCHBOARD_FEATURES.md.

Decisions locked with Ansh (2026-07-28):

- **Standalone hub service** — a long-running Node/TS process, not Vercel serverless.
- **Full pivot** — Switchboard is the product; v1 Roster code is salvaged or retired.
- **Model layer is configurable** — Anthropic if `ANTHROPIC_API_KEY`, else OpenAI-compatible
  (NVIDIA NIM) if its key exists, else deterministic fallbacks. Every model path degrades.
- **Sync remote is the target repo's `origin`** — `switchboard/*` branches live on GitHub.
- **Scope: all of spec Parts I–VII.** Part VIII roadmap is explicitly not built.
- **Done bar: demo-day grade** (clone → README → real multi-machine session; tests + CI
  green; no secrets in the public repo) plus `docs/SAAS_UPGRADE.md` describing the path to
  SaaS grade.
- **Board access: token link, no login** — capability key printed at hub start.

## 1. Package layout

```
switchboard/
  hub/            @switchboard/hub — the standalone coordination hub (long-running)
    src/
      index.ts          CLI entry: `switchboard-hub start ...`; wires every subsystem,
                        owns the timers, prints the startup banner (§9)
      config.ts         flags > env > defaults, plus loadEnvFile() for hub/.env
      types.ts          v2 domain types (spec Part VII, adapted — see §7 below)
      state.ts          HubState container: rev counter, mutate(), subscribers
      wal.ts            JSONL write-ahead log: append every mutation; replay on start
      leases.ts         lease registry: create/refresh/release/expire/defer, rename rules,
                        retention sweep for ended leases
      fastpath.ts       pure decision function for PreToolUse (no I/O)
      sessions.ts       registration, intent capture, heartbeat walker
                        (active→idle→stale→gone), retention sweep for departed sessions
      notices.ts        queue, 4000-char budget, priority order, dedup, delivery bookkeeping
      routing.ts        two-audience relevance routing (§19) — pure lookups
      tasks.ts          task registry, claims, dependsOn graph, pre-leasing
      messages.ts       agent-facing factual strings for the core paths (§16)
      denials.ts        Tier-1 denial records + adjudication verdicts (§13)
      latency.ts        fixed-ring fast-path latency window, percentiles on read (§13)
      progress.ts       inferred `progress` notices, dashboard-only, throttled (§13)
      ops.ts            operator escape hatches: force-release, cancel task (§13)
      mcp.ts            Streamable HTTP MCP server: the 12 hub_* tools
      mcp-strings.ts    §16 strings for the MCP surface
      contracts/
        parser.ts       derived registry: exports / routes / component props / env vars
        registry.ts     contract graph + consumers index
        lifecycle.ts    proposed→agreed→implemented→changed, settling windows, drift
        strings.ts      §16 strings for contract notices
      sync/
        git.ts          hub-side clone ops (fetch/merge/push) — all via child_process git,
                        every call bounded by a 20s timeout and non-interactive
        engine.ts       task-boundary sync orchestrator (§5 steps 1–6)
        buildgate.ts    build+test run, timeout, one retry (§6)
        revert.ts       session-level revert, build-gated (§7)
        divergence.ts   commits-behind bookkeeping per machine (§8)
        lock.ts         one-clone mutex: sync and revert never interleave
        strings.ts      §16 strings for sync/gate/revert outcomes
      slowpath/
        queue.ts        in-process async job queue; results deliver on next hook
        adjudicate.ts   collision adjudication, cached by intent-pair hash
        semantic.ts     Tier-3 conflict detection, cached by intent-set hash
        stale.ts        stale-context detection (graph lookup first, model second)
        handoff.ts      handoff packet generation (§14)
        compaction.ts   4+ notices → one <800-char paragraph
        integration.ts  post-sync integration check (§15)
        context-pack.ts freeform profile → structured profile (§26)
        strings.ts      §16 strings for slow-path findings
      model/
        provider.ts     Anthropic | OpenAI-compatible | none (auto-detected)
        ask.ts          never-throw ask()/askJson(), lastFailure taxonomy (v1 house style)
      http/
        server.ts       node:http server + tiny router; mounts hooks API, MCP, board, ops
        hooks.ts        /v1/hooks/* endpoints (see §4)
        board.ts        /board static SPA + /v1/board/stream SSE + /v1/board/actions
        capability.ts   the one timing-safe `?k=` check, shared by board and ops
    board/              esbuild-bundled React SPA — the graph board (§9)
      src/
        app.tsx         SPA root: one EventSource, panel toggles, flash queue
        graph.ts        pure snapshot → {nodes, edges} derivation
        physics.ts      force-directed layout, annealing, sleep
        labels.ts       screen-space placement — node labels and the floating card,
                        both under one rule: never drawn over a node
        pointer.ts      which node a pointer gesture names (pointer capture retargets the
                        compat mouse events, so a press is remembered), node hit radius
        model.ts        SSE client, board key from the URL hash, POST helpers
        readouts.ts     top-bar readouts (fast path, denial tally)
        components/     graph · card · topbar · legend · feed · notifications · contracts · flash
      dist/             committed bundle (CI asserts it matches src)
    scripts/
      build.mjs         esbuild bundle → dist/switchboard-hub.mjs (+ dist/board)
      build-board.mjs   esbuild bundle → board/dist
      denial-report.mjs offline false-denial report over a WAL (§13)
      e2e-live.mjs      two real Claude Code sessions colliding (§11)
    test/               node:test unit suites + test/integration/
  cli/            switchboard — the per-machine/agent-side CLI (evolved from runner/)
    src/
      index.ts          command dispatch: init | task | profile | status | reset | uninstall
      init.ts           installs everything into a target repo (see §5)
      hookmain.ts       hook bundle entry (dist/hook.mjs): every hook mode via argv,
                        micro-commits, auto-pull at safe points, heartbeat + bg-sync spawns
      l1.ts             pure decision logic for the L1 cache guard and L2 pre-commit guard
                        (snapshot lives at <repo>/.switchboard/cache.json)
      files.ts          .switchboard/ paths + config/local/cache read-write
      git.ts            never-throw wrappers over the git CLI
      hub.ts            never-throw fail-open HTTP wrapper (2.5s timeout)
      settings.ts       .claude/settings.json hook config generation + merge
      mcpjson.ts        committed project-scope .mcp.json generation + merge (§5)
      claudemd.ts       the marked CLAUDE.md section that tells agents when to call (§5)
      board.ts          board-key resolution + the `status --sessions` table
      reset.ts          per-clone reset between runs
      strings.ts        agent-facing factual strings (§16)
      wire.ts           wire types shared with the hub's hook responses
    dist/               committed bundles: switchboard.mjs + hook.mjs (CI asserts match)
    README.md           the CLI's own reference: what init writes, every hook mode
  scripts/
    demo.mjs            one command that stands up fixture repo + hub + clones + tasks (§13)
  docs/
    OPERATIONS.md       runbook (rewritten for v2)
    DEMO.md             the demo-day script: setup, four beats, failure playbook
    SAAS_UPGRADE.md     the path from demo-day grade to SaaS grade
  web/                  slim Switchboard landing only (everything else retired)
    index.html          the landing page
    board.png           a real screenshot of the graph board, on the page
  .github/workflows/ci.yml   typecheck + unit + integration + builds, both packages
  SWITCHBOARD_FEATURES.md   the spec (source of truth for behavior)
  README.md                 the front door: pitch, quickstart, verify
  ARCHITECTURE.md           this file
```

`runner/` is renamed/refactored into `cli/`. Salvaged from v1: the esbuild single-file
bundling (`runner/scripts/build.mjs`), config precedence (flags > env > file > defaults),
the never-throw HTTP wrapper + `hubInsist` retry pattern, and the model-degradation idiom
from `web/lib/hq/model.ts`. The Supabase/Postgres data path, org/auth flows, HQ engine and
v1 dashboard are retired (git history keeps them).

## 2. Process model

One hub process per team+repo (multi-tenancy is SaaS-grade, out of scope — see
SAAS_UPGRADE.md). The hub owns:

- **HubState in memory** — authoritative, `rev` bumped on every mutation.
- **WAL** — every mutation recorded as `{rev, at, kind, payload}`, durably in
  `~/.switchboard-hub/<repoKey>/hub.db` (SQLite `events` + `snapshots` tables,
  `hub/src/storage.ts`; a pre-SQLite `wal.jsonl` imports on first boot, and remains the
  fallback format on a runtime without `node:sqlite`). On start the hub restores the
  newest snapshot, replays the tail, then walks reality checks (expired leases, gone
  sessions). Restart persistence comes free; the log is also the product's long-term
  record (spec Part VII: "no longer optional").
- **A hub-side clone** of the target repo at `~/.switchboard-hub/<repoKey>/repo/` used for
  merges, build gates, reverts, and contract parsing. Never a working tree humans touch.
  `repoKey` is `<repo-name>-<8 hex of sha256(remote)>`, so two remotes that end in the
  same name get separate data dirs. One mutex (`sync/lock.ts`) serializes every writer of
  that clone — sync, revert, and the post-green tree/contract refresh — so the gate always
  tests the tree it is about to push. Every git call is bounded by a 20s timeout and runs
  non-interactively: a credential prompt on the hub machine fails the operation instead of
  hanging the queue behind it.
- **Timers** — one 5s sweep (fast-path latency publish, lease TTL expiry, heartbeat
  liveness walk, then the retention sweeps that drop gone sessions and ended leases after
  30 min), settling-window closer (1s), divergence refresh (30s), slow-path queue drain
  (continuous). The retention sweeps exist because nothing else in the model shrinks:
  without them every departed session and ended lease rides every board payload, every SSE
  frame and every WAL replay forever. Tasks are kept on purpose — they are the board's
  memory. A session that still holds a lease or an in-progress task is never pruned.

The **fast path** (§3 below) is synchronous request handling over in-memory maps — no disk,
no model calls, no awaits on anything but the response write. The **slow path** consumes a
job queue; results are stored as pending notices and delivered on the *next* hook fired by
the relevant session. Nothing on the slow path ever blocks a hook response.

Latency honesty: the spec's "under 50 ms" budget is hub processing time. End-to-end a hook
costs node spawn (~50–80ms) + HTTP RTT + hub time; measured target is <300ms per gated
edit on a LAN, <50ms of which is hub-side. This is recorded in OPERATIONS.md.

## 3. Fast path — PreToolUse decision

Pure function in `fastpath.ts`:

```
decide(state, {sessionId, toolName, filePath|paths}) →
  { decision: 'allow' | 'deny' | 'defer', reason?, leaseOp, noticesToAttach }
```

Order (spec §2): resolve session → test paths against held leases → no overlap: create
lease (implicit, TTL 10min default) and allow · same-session overlap: refresh TTL, allow ·
cross-session overlap with a dependency edge or shared contract: **defer** · otherwise
**deny** with a factual reason string carrying: holder, machine, TTL expiry, holder's
intent, free sibling paths (same dir, unleased), open unassigned tasks (§3 Tier 1).

**Platform mapping for `defer`:** Claude Code's PreToolUse supports
`permissionDecision: allow | deny | ask` — there is no native defer. Defer is therefore
delivered as a **deny** whose reason is the §16-style factual statement ("This path is
leased by Maya's session until 14:32. T-02 depends on T-01, which defines this contract.
A sequencing notice will report when the lease frees."), while the hub records the
deferred edit and queues a `sequencing` notice for delivery the moment the blocking lease
releases. The agent-visible behavior matches the spec's intent: refusal becomes ordered
handoff. (`ask` is not used for defer — it would page the human, which defer explicitly
avoids.)

Path extraction covers Edit/Write/MultiEdit/NotebookEdit file paths and treats renames/
deletes (detected in PostToolUse via git status) as edits to both old and new paths (§5
edge rules). Bash commands are not path-gated on the fast path (undecidable cheaply); the
micro-commit hook attributes any files a Bash command actually changed to the session
after the fact and the hub retro-grants or flags the overlap as a `finding` — bounded
honesty over false precision. Build/test exit codes from Bash are reported via PostToolUse
for the integration signal (§2 slow path).

## 3b. Verified platform facts that shape the hook design

Verified against official docs (2026-07-28):

- **Native `type: "http"` hooks exist** — they POST the same JSON a command hook gets on
  stdin, and block only via a 2xx response carrying `hookSpecificOutput`
  (`permissionDecision: allow|deny|ask|defer` + reason). Non-2xx, timeout, or connection
  refused cannot block — **fail-open is platform behavior**, exactly the spec's §21
  posture. Default timeout is 600s, so every hook sets an explicit short per-event
  timeout (3–10s; exact values in §4).
- **Multiple hooks on one event run in parallel; most restrictive wins: deny > defer >
  ask > allow.** L0 (http → hub) and L1 (local command → cache) on the same PreToolUse
  event compose with zero extra wiring, exactly as §21 describes.
- **`permissionDecision: "defer"` is an Agent-SDK/`-p` wrapper mechanism** (exits the
  process preserving the call), NOT "queue this edit". Spec-defer therefore ships as a
  **deny** whose §16 reason states the queue-behind-lease facts, while the hub records
  the deferred edit and fires the sequencing notice on release. (Internal decision type
  keeps `defer` distinct so the machinery and board can tell them apart.)
- **PreToolUse fires in every permission mode including `--dangerously-skip-permissions`,
  and a hook deny still blocks** — §22 bypass-proof confirmed verbatim.
- **PostToolUse cannot block** (observe-only) — micro-commit work must be fast and push
  in a detached background process, never inline.
- **additionalContext** is supported on PreToolUse, PostToolUse, Stop, SessionStart, and
  UserPromptSubmit via `hookSpecificOutput.additionalContext` — the notice push channel
  works on every event we use.
- **Project hooks + project MCP need a one-time workspace trust dialog** (v2.1.196+) —
  the honest cost of zero-config join; documented in the README.
- Tool inputs deliver `tool_input.file_path` uniformly for file tools and
  `tool_input.command` for Bash; `SessionEnd` exists and is used to stop the heartbeat
  daemon.

**Identity model (settled):** committed files carry no secrets (public repo). Hooks are
identified by `session_id` alone; the SessionStart command hook auto-joins a fresh clone —
generates `cloneId` + machine token into `.switchboard/local.json` (gitignored), registers
with the hub, installs the L2 pre-commit hook, and spawns the heartbeat daemon (SessionEnd
kills it) — so teammate onboarding is: clone → `claude` → accept the trust dialog. MCP
identity has two paths, strongest first (see §5b): a clone token — an `Authorization:
Bearer` header expanded from the committed `.mcp.json`'s env-var template
(docs/AUTH.md §MCP), or the legacy `?t=` query — → clone → that clone's active session
**bound to that token**, else the `sessionId` + `sessionKey` pair every `hub_*` tool
accepts, where the key is derived from the clone's token and the session's registration
epoch and is stated only in that session's own SessionStart seed, only to the clone that
presented the token. Hook endpoints no longer trust the LAN: every `/v1/hooks/*` call
presents a clone token minted at `switchboard join`, and an unenrolled clone is ungated
and invisible rather than blocked (docs/AUTH.md — this superseded the original LAN-trust
posture). Board access and the operator endpoint always require the capability key.

**Session liveness:** hook traffic touches the session; a detached per-session heartbeat
daemon (20s interval) covers think-time gaps. Thresholds: idle 45s, stale 90s (fires
`peer_disconnected` routing), gone 5min (leases free, task returns to pool with
micro-commits preserved).

## 4. Hub HTTP surface

All under `/v1`, JSON bodies. The capability key gates the board stream, the board
actions and the operator endpoint (see §9); the hook/task/profile endpoints trust the LAN
per the §3b identity decision; `/healthz` is open:

- `POST /v1/hooks/pre-tool-use` — fast path. Responds with the Claude Code hook JSON
  (`hookSpecificOutput.permissionDecision[Reason]`) plus queued-notice text in the
  documented context-injection field for the event (finalized against verified platform
  facts in `cli/src/hookmain.ts`, bundled to `.switchboard/hook.mjs`, which owns the
  translation hub-response → hook stdout).
- `POST /v1/hooks/post-tool-use` — async intake: micro-commit report (sha, files), bash
  exit codes, rename/delete detection, L1 cache refresh payload in response.
- `POST /v1/hooks/session-start` — registers session {sessionId, human, machine, cwd,
  cloneId}; response carries board-state seed text (open tasks, active sessions+intents,
  held scopes, contract registry with lifecycle states — §11/§22) and the L1 seed.
- `POST /v1/hooks/user-prompt-submit` — intent capture (§22).
- `POST /v1/hooks/stop` — sync trigger check (§5), semantic-conflict trigger (§3 Tier 3).
- `POST /v1/hooks/heartbeat` — CLI-side interval ping (session liveness between tool calls).
- `POST /v1/hooks/session-end` — clean session close; stops liveness tracking.
- `POST /v1/profile` — context-pack profile intake (`switchboard profile`).
- `POST /v1/tasks` — task creation (`switchboard task`).
- `GET  /board`, `/board/app.js`, `/board/board.css` — the static SPA bundle, ungated
  (it contains only the UI; no state flows without the key).
- `GET  /v1/board/stream` — SSE, key-gated: a sanitized full snapshot on connect, then a
  throttled snapshot frame per change (250ms floor) and a 15s heartbeat comment.
- `POST /v1/board/actions` — key-gated; the three §24 human controls
  (resync, revert+confirm+reason, note).
- `POST /v1/ops` — key-gated **operator escape hatches** (`ops.ts`): `force_release` frees
  everything a session holds, `cancel_task` returns a task to the open pool. Both require
  a non-empty reason, land in the activity feed attributed to the board, and state
  themselves to the affected session and the room. Deliberately *not* MCP tools: an agent
  that can force-release a lease can take scope from a peer, which is the one thing the
  lease registry exists to prevent.
- `GET  /healthz` — open, and real: `{ok, clone, liveBranch, sessions, rev, fastPath}`.
  `ok` is true only once the hub-side clone and the live branch are both established, so
  the check reports readiness rather than mere liveness. It reads cached startup state
  and the latency ring — never git.
- `ALL  /v1/mcp` — Streamable HTTP MCP endpoint (the 12 tools).

Non-hook POST endpoints require an `application/json` content-type — a cheap CSRF guard,
since a browser cannot send that cross-origin without a preflight nothing here answers.
`/v1/hooks/*` is exempt: Claude Code's native `http` hooks post with an undocumented
content-type, and that surface is fail-open LAN-trust by design (§21).

The installed hook config carries explicit per-event timeouts (3s PreToolUse and
UserPromptSubmit — the gating paths; 8s PostToolUse and Stop; 10s SessionStart; 5s
SessionEnd), the hook bundle's own hub calls time out at 2.5s, and everything
**fails open** exactly as the spec's L0/L1 tiering dictates.

Startup is loud about the things a demo dies on. A `--repo` that cannot be cloned, or a
live branch that cannot be established from the base, prints the failure and exits
non-zero rather than serving a healthy-looking hub that can neither merge nor gate. The
banner then prints the board URL on `localhost` **and on every non-internal IPv4
address**, plus the `switchboard init --hub http://<lan-ip>:<port>` line teammates need —
the hub URL is baked into files `init` commits, so a `localhost` URL there is a broken
install for every other machine. The last banner line names the resolved model provider
(and the env file the key came from), or states that every model path is on its
deterministic fallback.

## 5. Agent-side installation (`switchboard init`)

`switchboard init --hub http://<hub>:7420` runs ONCE per repo (by whoever sets Switchboard
up) and writes six committed things:

1. `.claude/settings.json` — hooks: PreToolUse = **two parallel hooks** (native `http` →
   hub fast path, timeout 3s + `command` → L1 cache guard); PostToolUse / SessionStart /
   Stop / SessionEnd = `command` → `node .switchboard/hook.mjs <event>` (git work is
   local); UserPromptSubmit = `http` (pure intent capture). All with explicit timeouts.
   Plus `enabledMcpjsonServers: ["switchboard"]` and a `permissions.allow` entry for
   `mcp__switchboard`, which pre-approve the server below. Merged into an existing file;
   an unparseable one is copied to `.switchboard-backup` first, never silently replaced.
2. `.switchboard/hook.mjs` — self-contained esbuild bundle, committed.
3. `.switchboard/config.json` — hub URL, repoKey, base + live branch names, build/test
   commands. **No secrets** (public-repo safe).
4. `.mcp.json` — project-scope MCP registration (`{type: "http", url: "<hub>/v1/mcp"}`),
   merged into any existing file. This is what gives the **first** session in a fresh
   clone the `hub_*` tools; see §5b.
5. `CLAUDE.md` — a marked section (`<!-- switchboard:start/end -->`) telling this repo's
   agents when to claim, when to release, how to talk to peers, and that a denial is a
   fact to re-plan around. This is load-bearing, not decorative: the sync engine has no
   timer, so a repo whose agents never call `hub_release_scope {taskDone: true}` or
   `hub_claim_task` never merges anything. A re-run replaces the marked block in place;
   text outside the markers is never touched; `uninstall` removes just that block.
6. `.gitignore` entries for the per-clone state: `.switchboard/local.json`,
   `.switchboard/*.pid`, `.switchboard/cache.json`. `.mcp.json` is deliberately *not*
   ignored — init checks whether the repo's own rules ignore it anyway and says so.

Everything per-clone happens automatically inside the SessionStart hook (auto-join, §3b):
local.json (cloneId + machine token), hub registration, the `switchboard/<sid8>` work
branch, L2 pre-commit install, heartbeat daemon. Teammate onboarding = clone → `claude` →
trust dialog. **Build assumption, documented: one active agent session per repo clone** (the
multi-machine story; N sessions in one working tree cannot each sit on their own git
branch). A second SessionStart from the same clone while one is active gets registered
but flagged on the board, and MCP binding follows the most recent active session.

## 5b. The first-session MCP problem, and how it is closed

Claude Code reads its MCP server list when a session starts, **before any hook runs**. The
original design registered the hub server from the SessionStart hook (`claude mcp add
--scope local`), which meant the very first session in a fresh clone had no `hub_*` tools.
That is not a cosmetic gap: the first session is the one that claims a task and calls
`hub_release_scope`, and without those calls its work never syncs to `switchboard/live`.

The fix is the committed project-scope `.mcp.json` (§5 item 4), which Claude Code reads at
startup and which the workspace trust dialog already covers. A committed file cannot carry
a per-clone secret — but it can carry a TEMPLATE: since 2026-08-11 the committed entry
declares an `Authorization: Bearer ${SWITCHBOARD_CLONE_TOKEN:-}` header, and
`switchboard join` writes the clone token as that env var into the gitignored
`.claude/settings.local.json`, so an enrolled clone's first session presents the strong
credential (docs/AUTH.md §MCP — including why the `:-` default is load-bearing). The
second identity path remains for the un-joined: **every `hub_*` tool takes optional
`sessionId` and `sessionKey` arguments**, and the hub falls back to the pair whenever no
valid token is presented. A valid clone token — bearer first, else the legacy `?t=` query —
still wins outright, so clones initialised before `.mcp.json` existed are unaffected: for
those, and only those, SessionStart still runs the local-scope `claude mcp add` (now with
a `--header` flag when the clone is enrolled) and tells that session in plain terms that
the tools arrive next session.

Why a pair and not just the id: a session id is a NAME. Every agent is handed its own at
SessionStart and `hub_get_board` reports peers' ids, so an id that authorised by itself
let any reachable client run `hub_release_scope{sessionId: peer, taskDone: true}` — the
peer's branch squash-merged onto `switchboard/live` and pushed, its task flipped done, its
lease freed. That is the capability `/v1/ops` gates behind the board key. The key is the
half of the pair a caller must POSSESS: `HMAC(secret, sessionId:epoch:tokenFp)`, where
`tokenFp` fingerprints the clone's machine token (`.switchboard/local.json`, gitignored)
and `epoch` is the registration epoch, bumped at SessionEnd. Two consequences that are the
whole point: `/v1/hooks/session-start` states a key only to a POST that presents that
session's machine token — naming a registered session gets the board seed and no key, and
re-binds nothing — and a key stops matching the moment its session ends, so a key that
leaked out of a context window cannot be re-armed by reviving the session (reviving a gone
session also requires its clone's token). The `?t=` path checks the same binding: a
self-declared `cloneId` is a claim, so a session that bound a token resolves for that
token only.

Trust posture, stated plainly: the key rides in one agent's context window and dies with
that session, so anyone who can READ that context can act as that session while it lives;
nobody who can only reach the port can. Hook endpoints have since closed too — every
`/v1/hooks/*` call presents a clone token (docs/AUTH.md), so a POST with a guessed session
id and no token records nothing — and no hook endpoint can publish a branch, complete a
task or free a peer's lease, so the token-less MCP path is not a strictly larger authority
than the surface it sits beside. What remains below SaaS grade is per-USER auth — one
credential per checkout says nothing about which human is calling: `docs/SAAS_UPGRADE.md`
§3 owns that. The board key still gates the board and the operator endpoint.

Residual cost, honestly: the `permissions.allow` entry and project hooks both need the
one-time workspace trust dialog. Until a human accepts it once in a clone, Claude Code
prompts before each `hub_*` call. The tools themselves are present either way.

## 6. Sync layer (spec Part II) — git choreography with origin as remote

- **Session branch:** at SessionStart, if the clone is on the configured base branch, the
  CLI creates/switches to `switchboard/<sessionId8>` from HEAD. Micro-commit hook
  (PostToolUse, async): `git add <file> && git commit -m "[switchboard] session=<sid>
  <tool>: <path>"` then **best-effort `git push origin <sessionBranch>`** — so
  origin always has the session branch near-current and the hub can sync without pulling
  from agent machines directly.
- **Task-boundary sync (§5):** trigger (task done via `hub_release_scope{taskDone}`, or
  `hub_claim_task` when a previous task is still in progress — claiming is a task
  boundary, so the old task syncs first; `hub_resync` advises a safe-point pull and
  returns the compacted summary) → hub clone: fetch origin (with a tip-freshness guard:
  the merge refuses to run while origin is behind the session's last reported
  micro-commit) → candidate merge of session branch onto `switchboard/live` → **build
  gate** (§6: build + test commands from config, timeout, one retry on red or timeout) →
  green: squash-merge
  with attributed message, push `switchboard/live` to origin, broadcast `sync_event`
  notices, flip task done, store commitRange + handoff packet → red: hold merge, retain
  lease, task stays in_progress, verbatim failure notice to the author (§6).
- **Auto-pull:** each other clone's async PostToolUse (and Stop/SessionStart) checks the
  hub-reported live tip; if behind, at the next safe point: `git fetch origin
  switchboard/live && git rebase switchboard/live` on its session branch. Leases make the
  rebase conflict-free by construction (§5 invariant); a failed pull flips that session's
  card to the degraded sync badge and never retries mid-edit (§5 edge rules).
- **Divergence meter (§8):** hub compares each clone's last-reported base sha to live tip
  → commits behind + time since last successful pull.
- **Revert (§7):** `hub_revert_session_task` / board button (confirmed): hub clone builds
  the revert commit for the (session, task) commitRange, runs the same build gate, pushes,
  broadcasts, returns task to open, frees lease, fires stale-context flags at dependents.
- **First run:** `switchboard-hub start --repo <git-url> --base main` clones, creates
  `switchboard/live` from base if missing, pushes it, parses contracts. The contract
  parser's consumer graph resolves one import hop: a file importing through a barrel
  (an `index.ts` re-export) is recorded as consuming the barrel file, so drift notices
  for barrel-routed contracts land on the barrel rather than its transitive importers.

Origin note: `switchboard/*` branches are namespaced on the team's real remote; the hub
needs push access to `switchboard/live` only (a fine-grained deploy token or the operator's
own credentials on the hub machine). `switchboard/live` merges back to `main` by a human PR
when the team chooses — Switchboard deliberately stops at live (spec non-goal: not a merge
engine to main).

## 7. Data model deltas vs spec Part VII

Spec types adopted as written, with these additions (all backward-compatible with the
spec's intent): `Session.cloneId` + `Session.baseSha` (divergence bookkeeping), `Lease.
deferredEdits[]` (defer-over-deny queue), `Task.summary` (completion text), `HubState.
machineTokens` (MCP binding), `Notice.compactedFrom?` (audit of compaction),
`HubState.denials: DenialRecord[]` (§13 false-denial instrumentation, capped at the newest
500 in state while the WAL keeps every one), and `HubState.hubHealth.fastPath:
FastPathLatency` (§13 measured decision latency). IDs are generated hub-side
(`crypto.randomUUID`) and passed in as parameters rather than minted inside the state
functions, so every mutation is deterministic under test and under WAL replay. All
timestamps ms epoch, likewise passed in.

## 8. Slow-path intelligence + model layer

`model/provider.ts` resolution order (locked decision): `ANTHROPIC_API_KEY` → Anthropic
SDK (default `claude-sonnet-5` for adjudication/semantic/integration;
`claude-haiku-4-5-20251001` for compaction/handoff/packets; overridable via
`SWITCHBOARD_MODEL[_SMALL]`), else `HQ_API_KEY`/`NVIDIA_API_KEY` → OpenAI-compatible
endpoint (v1's NIM defaults), else **none**. Keys are read from a gitignored `hub/.env`
(`config.ts:loadEnvFile`, overridable with `SWITCHBOARD_ENV_FILE`) so a public checkout
never carries one; an exported shell variable always outranks the file. Every call is
capped by `SWITCHBOARD_MODEL_TIMEOUT_MS` (default 20000) with `maxRetries: 0` — a slow
provider degrades rather than stalling the queue. `ask()/askJson()` never throw; every
consumer has a deterministic fallback:

- adjudication → falls back to plain Tier-1 denial (no split proposal)
- semantic conflict → skipped (no false positives from keyword guessing)
- stale-context → graph-lookup-only findings (still real, just less fuzzy matching)
- compaction → priority-ordered truncation at whole-notice boundaries (budget rules alone)
- handoff packets → deterministic template from diffstat + contract deltas
- context pack parsing → default profile (spec §26: deleting onboarding leaves the system
  fully functional)

Caching exactly as specced: adjudication by intent-pair hash; semantic by intent-set hash;
integration check by (sync rev, intent-set hash). Cache is in HubState, WAL-logged.

## 9. Board + access (locked: token link, no login)

Hub prints `http://<host>:<port>/board#k=<capability-key>` at start, on localhost and on
every LAN address (§4). The key rides the URL **hash**, so the page load that fetches the
bundle does not carry it; the SPA reads it out of the hash and puts it on the stream and
action calls as `?k=`, checked in constant time by the one shared comparison in
`http/capability.ts`. The key gates the SSE stream, the board actions and `/v1/ops`;
the static bundle itself is served
ungated (it contains only the UI — no state flows without the key). It persists in
`<data-dir>/board.key` (mode 0600) so the projector URL survives a restart. No user
accounts anywhere in v2.

**The board is a graph, not lanes.** The spec's §24 sketch is a lane per session; that was
built first and replaced, because lanes show *who is busy* while the question the room
actually asks is *what is coupled to what*. Lanes cannot draw the dependency between two
tasks, the contract two sessions are negotiating, or the file a denial fought over — those
are edges, and a lane layout has nowhere to put an edge. So the board is an
Obsidian-style force-directed map of live hub state:

- **Nodes** — sessions (discs, per-human color, ring pulses while active, dashed when
  stale, hollow when gone), tasks (rounded squares: hollow open · ▶ in progress · ▬
  blocked · ✓ done), contracts (diamonds: hollow proposed · solid agreed · dotted
  implemented · split changed), and leased paths (pills, solid while held, hollow while
  free). Shape carries kind and a short badge word carries state — **state is never
  conveyed by color alone**, so the board survives a projector and a colorblind viewer.
- **Edges** — `claims` (session → task, flowing while it runs), `depends` (task → task),
  `holds` (session → path), `defines`/`consumes` (contract → path), and `conflict`, a red
  dashed edge between the two sessions a denial or semantic conflict just named. Conflict
  edges are transient: they live 25s past the notice that created them, so the map shows
  the collision happening rather than a permanent scar.
- **Derivation is pure.** `board/src/graph.ts` is `(sanitized snapshot, hub clock) →
  {nodes, edges}` with no React, no DOM and no ambient clock, so the whole model is
  unit-testable and a given snapshot always yields the same graph. Layout
  (`physics.ts`) anneals and then *sleeps*: `requestAnimationFrame` stops being scheduled
  once kinetic energy drops below the threshold, so a settled board costs no CPU on the
  projector machine. Pulses and edge flow are CSS animations and keep moving anyway.
- **Two coordinate spaces.** Glyphs and edges live inside the camera transform and zoom
  like a map; labels are placed in screen space at a fixed pixel size, and `labels.ts`
  refuses to draw a label over a node. Legibility does not degrade with zoom.
- **Interaction** — hover a node for a floating card (a session card carries the human,
  machine, their own words, held paths and the lease countdown), drag to pin, double-click
  to release, drag the background to pan, wheel to zoom, `fit` to reframe. A double-click
  is a gesture with no affordance, so a `release N pins` button appears beside `fit`
  whenever anything is pinned: the layout can always be handed back to the physics.
- **Around the graph** — a one-line top rail (repo, live build status, the *measured*
  fast-path p95, node population, panel toggles, full-bleed), and panels that float over
  the map rather than taking width from it: activity feed, notifications (severity
  filtered, with the note-to-the-room box), contracts, legend. The graph is told which
  strip of the viewport each open panel covers and fits itself into what is left; below
  1400px it opens graph-first and the panels wait for a toggle. The §24 flash zone is
  intact: a denial, semantic conflict or contract proposal takes over a large region for
  three seconds in its severity color.
- **Controls** — the three §24 human controls where they belong: pause-and-resync on a
  session card, confirmed revert-with-reason on a done task's card, and the note box in
  the notifications panel. The two operator escape hatches (§4, `/v1/ops`) sit on the same
  cards behind the same two-click confirm-and-reason pattern.

## 10. Notices (spec §§16–19)

Implemented verbatim: 14-kind taxonomy, severity, 4000-char hard budget asserted in code,
and the priority order in `notices.ts` (`overlap_denied > semantic_conflict >
stale_context > peer_disconnected > contract_proposed > contract_changed > sequencing >
sync_event > agent_error > finding > help_wanted > peer_reconnected > info > progress`).
Dedup by (kind, relatedSessionId, contractName) newest-wins for the state-warning kinds;
the content-carrying kinds (`info`, `finding`, `help_wanted` — fed by `hub_send_note`,
`hub_report_finding` and board notes) share that key without sharing content, so their
message text joins the key rather than being silently superseded. Whole-notice drops
logged, 4+ pending → slow-path compaction to <800 chars, overflow collapses to the
one-line MCP pointer.
**Every agent-facing string in the codebase is factual-state, never imperative (§16) — this
is enforced by a unit test that scans all notice/denial format functions for imperative
patterns ("do not", "you must", "please", second-person commands).**

## 11. Testing strategy

- **Unit (offline, `cd hub && npm test` → `test/*.test.ts`):** `core` (leases, fastpath
  decision table, notices, routing, sessions, plus the §16 tone lint that scans every
  agent-facing string module for imperatives, second person and policy language),
  `hooks`, `sync`, `contracts`, `slowpath` (including model-layer degradation with the
  provider absent), `mcp`, `board` (graph derivation, snapshot sanitization),
  `ops` (escape hatches + the capability gate), `instrumentation` (progress-notice
  throttling and routing, denial records + verdict attachment, the report script, the
  latency ring).
- **Integration (offline, `npm run test:integration`):** hub booted against a **local bare
  repo as origin** + scripted fake agents driving the real HTTP hook endpoints and MCP
  tools end-to-end: deny, defer→release→sequencing notice, micro-commit→sync→build gate
  green/red, auto-pull, revert, divergence, contract propose/settle, late joiner. No
  model, no network, no Claude — CI-runnable.
- **CLI (offline, `cd cli && npm test`):** builds the bundles first, then drives the real
  `switchboard.mjs` and `hook.mjs`: settings/`.mcp.json`/CLAUDE.md generation and merge,
  L1 cache guard, micro-commits, the L2 pre-commit tier, `status --sessions`, `reset`.
- **E2E (local, real agents, `cd hub && node scripts/e2e-live.mjs`):** scratch repo + local
  bare origin + hub + **two real Claude Code sessions with hooks installed**, driven
  headless; asserts a real denial reroute, a real synced task, and board state.
  `SWITCHBOARD_E2E_SKIP=1` skips (v1 pattern preserved). Not run in CI.
- **CI (`.github/workflows/ci.yml`):** typecheck + unit + integration + both builds, and
  a `git diff --exit-code` over the **committed** bundles — `hub/board/dist` and
  `cli/dist`. Both are committed on purpose (a fresh clone serves the board and runs the
  hook without a build step), so drift from source has to be a build failure rather than
  a silently stale UI or hook.

## 12. Retirement map (full pivot)

Deleted: `web/lib/hq/*`, `web/lib/indexing/*`, org/join/onboarding/settings routes+pages,
`/api/*` v1 surface, Supabase auth + `web/lib/db.ts` + migrations + BOOTSTRAP.sql, v1
dashboard components, `runner/` task-polling loop (superseded by cli/), Vercel cron.
Kept: a single rebranded landing page in `web/` pointing at the GitHub repo + quickstart
(deployable to Vercel as before, purely static), and salvaged utilities noted in §1.
`docs/OPERATIONS.md` rewritten; `README.md` rewritten around the 10-minute two-machine
demo path.

## 13. Instrumentation, operator tooling, and the demo path

Four things that are not spec features but are what make the system operable and
demonstrable. Each is small and each closes a specific hole.

**Fast-path latency, measured (`latency.ts`).** The headline claim is a sub-50ms hub-side
decision; an unmeasured claim is a slogan. Every PreToolUse decision records its hub-side
duration into a fixed 512-slot `Float64Array` ring — one monotonic clock read and one slot
write, no allocation, no growth. Percentiles are nearest-rank and computed only on read
(board snapshot, `/healthz`), never on the hot path. The 5s sweep publishes the stats into
HubState **only when the decision count changed**, so an idle hub's `rev` stays still, and
the published snapshot is deliberately kept out of the WAL — it is a measurement, not
state anyone replays. The board's top rail shows the p95 at all times and drops other
readouts before it when the viewport narrows.

**False-denial instrumentation (`denials.ts` + `scripts/denial-report.mjs`).** Spec Part
VIII, open problem 3: file-level leases refuse some work that would have been safe, and
that rate decides whether finer granularity is the next investment. Every Tier-1 denial is
now WAL-logged with both sides' intents, tasks and the path (`denial.record`); the
slow-path adjudicator already answers `incompatible | co_located` for the same pair, and
that verdict is attached to the record when it lands (`denial.verdict`). `co_located` over
adjudicated is the measured false-denial rate. Defers record nothing — only refusals
count. In-state the log is capped at the newest 500 records; the WAL keeps all of them, and
`node scripts/denial-report.mjs [hub.db | wal.jsonl | data dir] [--top N] [--json]` replays
it offline (newest event log under `~/.switchboard-hub/` by default) into totals,
adjudication coverage, the rate, the top contended paths and the top colliding intent pairs.

**Progress notices (`progress.ts`).** Spec §18's `progress` kind, inferred rather than
self-reported: the source is the claiming session's own lease (edit count, paths, grant
time) plus the hub's most recent build signal. Nothing is asked of an agent. Routing is
`toDashboard`, so a progress notice can never enter an agent's 4,000-character push budget
(§17/§19) — asserted by test, since the cheap failure mode here is filling the very budget
the notice system exists to protect. Cadence is throttled per task: at most one notice per
5 edits, never twice inside 30s, with a changed build signal as the second trigger. The
throttle bookkeeping is ephemeral (a rate limiter, not state anyone acts on) and stays out
of HubState and the WAL.

**The demo script (`scripts/demo.mjs`).** One command stands up the whole demo: a fixture
cart repo on a **local bare origin** (nothing touches GitHub, nothing can fail on network
credentials), `switchboard init` run against it, the hub started on a scratch data dir,
N clones configured with distinct git identities, four tasks on the board with overlapping
suggested paths, and a printed board URL plus one `cd … && claude` line per clone. It
waits for the hub to print its key and fails loudly with the log tail if the hub dies.
`--clones N`, `--dir <path>`, `--port`, `--host <lan-ip>` (for the two-machine version),
and `--stop`. Re-running wipes `--dir` and rebuilds from scratch, which is the recovery
procedure when a rehearsal wedges. `docs/DEMO.md` is the script for the room.
