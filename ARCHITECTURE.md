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
      index.ts          CLI entry: `switchboard-hub start ...`
      config.ts         env + flags + switchboard.config.json
      types.ts          v2 domain types (spec Part VII, adapted — see §7 below)
      state.ts          HubState container: rev counter, mutate(), subscribers
      wal.ts            JSONL write-ahead log: append every mutation; replay on start
      leases.ts         lease registry: create/refresh/release/expire/defer, rename rules
      fastpath.ts       pure decision function for PreToolUse (no I/O)
      sessions.ts       registration, intent capture, heartbeat walker (active→idle→stale→gone)
      notices.ts        queue, 4000-char budget, priority order, dedup, delivery bookkeeping
      routing.ts        two-audience relevance routing (§19) — pure lookups
      tasks.ts          task registry, claims, dependsOn graph, pre-leasing
      contracts/
        parser.ts       derived registry: exports / routes / component props / env vars
        registry.ts     contract graph + consumers index
        lifecycle.ts    proposed→agreed→implemented→changed, settling windows, drift
      sync/
        git.ts          hub-side clone ops (fetch/merge/push) — all via child_process git
        engine.ts       task-boundary sync orchestrator (§5 steps 1–6)
        buildgate.ts    build+test run, timeout, one retry (§6)
        revert.ts       session-level revert, build-gated (§7)
        divergence.ts   commits-behind bookkeeping per machine (§8)
      slowpath/
        queue.ts        in-process async job queue; results deliver on next hook
        adjudicate.ts   collision adjudication, cached by intent-pair hash
        semantic.ts     Tier-3 conflict detection, cached by intent-set hash
        stale.ts        stale-context detection (graph lookup first, model second)
        handoff.ts      handoff packet generation (§14)
        compaction.ts   4+ notices → one <800-char paragraph
        integration.ts  post-sync integration check (§15)
      model/
        provider.ts     Anthropic | OpenAI-compatible | none (auto-detected)
        ask.ts          never-throw ask()/askJson(), lastFailure taxonomy (v1 house style)
      http/
        server.ts       node:http server + tiny router; mounts hooks API, MCP, board
        hooks.ts        /v1/hooks/* endpoints (see §4)
        board.ts        /board static SPA + /v1/board/stream SSE + key gate
      mcp.ts            Streamable HTTP MCP server: the 12 hub_* tools
    board/              esbuild-bundled React SPA (built to hub/board/dist, served by the hub)
    test/               node:test unit + integration suites
  cli/            switchboard — the per-machine/agent-side CLI (evolved from runner/)
    src/
      index.ts          command dispatch: init | task | profile | status | uninstall
      init.ts           installs everything into a target repo (see §5)
      hookmain.ts       hook bundle entry (dist/hook.mjs): every hook mode via argv,
                        micro-commits, auto-pull at safe points, heartbeat + bg-sync spawns
      l1.ts             pure decision logic for the L1 cache guard and L2 pre-commit guard
                        (snapshot lives at <repo>/.switchboard/cache.json)
      files.ts          .switchboard/ paths + config/local/cache read-write
      git.ts            never-throw wrappers over the git CLI
      hub.ts            never-throw fail-open HTTP wrapper (2.5s timeout)
      settings.ts       .claude/settings.json hook config generation + merge
      strings.ts        agent-facing factual strings (§16)
      wire.ts           wire types shared with the hub's hook responses
  docs/
    OPERATIONS.md       runbook (rewritten for v2)
    SAAS_UPGRADE.md     the path from demo-day grade to SaaS grade
  web/                  slim Switchboard landing only (everything else retired)
  SWITCHBOARD_FEATURES.md   the spec (source of truth for behavior)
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
- **WAL** — every mutation appended to `~/.switchboard-hub/<repoKey>/wal.jsonl` as
  `{rev, at, kind, payload}`. On start the hub replays the WAL, then walks reality checks
  (expired leases, gone sessions). Restart persistence comes free; the log is also the
  product's long-term record (spec Part VII: "no longer optional").
- **A hub-side clone** of the target repo at `~/.switchboard-hub/<repoKey>/repo/` used for
  merges, build gates, reverts, and contract parsing. Never a working tree humans touch.
- **Timers** — heartbeat walker (5s), lease TTL sweep (5s), settling-window closer (1s),
  divergence refresh (30s), slow-path queue drain (continuous).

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
with the hub, installs the L2 pre-commit hook, spawns the heartbeat daemon (SessionEnd
kills it), and registers the hub MCP server at local scope with the token — so teammate
onboarding is: clone → `claude` → accept the trust dialog. MCP identity: machine token →
clone → its active session. Hook endpoints trust the LAN (documented; SaaS-grade auth is
in SAAS_UPGRADE.md). Board access always requires the capability key.

**Session liveness:** hook traffic touches the session; a detached per-session heartbeat
daemon (20s interval) covers think-time gaps. Thresholds: idle 45s, stale 90s (fires
`peer_disconnected` routing), gone 5min (leases free, task returns to pool with
micro-commits preserved).

## 4. Hub HTTP surface

All under `/v1`, JSON bodies. The capability key gates the board stream and board
actions (see §9); the hook/task/profile endpoints trust the LAN per the §3b identity
decision; `/healthz` is open:

- `POST /v1/hooks/pre-tool-use` — fast path. Responds with the Claude Code hook JSON
  (`hookSpecificOutput.permissionDecision[Reason]`) plus queued-notice text in the
  documented context-injection field for the event (finalized against verified platform
  facts in cli/hook.ts, which owns translation hub-response → hook stdout).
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
- `GET  /v1/board/stream` — SSE: full snapshot on connect, then rev-stamped deltas.
- `POST /v1/board/actions` — the three §24 human controls (resync, revert+confirm, note).
- `GET  /healthz`.
- `ALL  /v1/mcp` — Streamable HTTP MCP endpoint (the 12 tools).

The installed hook config carries explicit per-event timeouts (3s PreToolUse and
UserPromptSubmit — the gating paths; 8s PostToolUse and Stop; 10s SessionStart; 5s
SessionEnd), the hook bundle's own hub calls time out at 2.5s, and everything
**fails open** exactly as the spec's L0/L1 tiering dictates.

## 5. Agent-side installation (`switchboard init`)

`switchboard init --hub http://<hub>:7420` runs ONCE per repo (by whoever sets Switchboard
up) and commits:

1. `.claude/settings.json` — hooks: PreToolUse = **two parallel hooks** (native `http` →
   hub fast path, timeout 3s + `command` → L1 cache guard); PostToolUse / SessionStart /
   Stop / SessionEnd = `command` → `node .switchboard/hook.mjs <event>` (git work is
   local); UserPromptSubmit = `http` (pure intent capture). All with explicit timeouts.
2. `.switchboard/hook.mjs` — self-contained esbuild bundle, committed.
3. `.switchboard/config.json` — hub URL, repoKey, base + live branch names, build/test
   commands. **No secrets** (public-repo safe).
4. `.gitignore` entry for `.switchboard/local.json`.

Everything per-clone happens automatically inside the SessionStart hook (auto-join, §3b):
local.json (cloneId + machine token), hub registration, L2 pre-commit install, heartbeat
daemon, local-scope MCP registration. Teammate onboarding = clone → `claude` → trust
dialog. **Build assumption, documented: one active agent session per repo clone** (the
multi-machine story; N sessions in one working tree cannot each sit on their own git
branch). A second SessionStart from the same clone while one is active gets registered
but flagged on the board, and MCP binding follows the most recent active session.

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
  rebase conflict-free by construction (§5 invariant); a failed pull flips the lane to the
  degraded sync badge and never retries mid-edit (§5 edge rules).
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
machineTokens` (MCP binding), `Notice.compactedFrom?` (audit of compaction). IDs are
generated hub-side (`crypto.randomUUID`). All timestamps ms epoch.

## 8. Slow-path intelligence + model layer

`model/provider.ts` resolution order (locked decision): `ANTHROPIC_API_KEY` → Anthropic
SDK (default `claude-sonnet-5` for adjudication/semantic/integration; `claude-haiku-4-5`
for compaction/handoff/packets; overridable via `SWITCHBOARD_MODEL[_SMALL]`), else
`HQ_API_KEY`/`NVIDIA_API_KEY` → OpenAI-compatible endpoint (v1's NIM defaults), else
**none**. `ask()/askJson()` never throw; every consumer has a deterministic fallback:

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

Hub prints `http://<host>:<port>/board#k=<capability-key>` at start. The key gates the SSE
stream and board actions; the static bundle itself is served ungated (it contains only
the UI — no state flows without the key). No user accounts anywhere in v2. The
board is the §24 layout: lanes / center task+contract panels / activity feed /
notifications panel / flash zone / three controls, dark, ≥16px, per-human colors, tested
at 1280×720.

## 10. Notices (spec §§16–19)

Implemented verbatim: 14-kind taxonomy, severity, 4000-char hard budget asserted in code,
priority order `block > semantic_conflict > peer_disconnected > contract_changed >
sequencing > sync_event > finding > help_wanted > info > progress`, dedup by (kind,
relatedSessionId, contractName) newest-wins, whole-notice drops logged, 4+ pending →
slow-path compaction to <800 chars, overflow collapses to the one-line MCP pointer.
**Every agent-facing string in the codebase is factual-state, never imperative (§16) — this
is enforced by a unit test that scans all notice/denial format functions for imperative
patterns ("do not", "you must", "please", second-person commands).**

## 11. Testing strategy

- **Unit (offline, node:test):** leases (lifecycle, renames, TTL), fastpath decision table,
  notice budget/priority/dedup, routing lookups, contract parser fixtures, settling
  windows, §16 tone lint, model-layer degradation (provider absent), sync planner.
- **Integration (offline):** hub booted against a **local bare repo as origin** + two
  scripted fake agents driving the real HTTP hook endpoints and MCP tools end-to-end:
  deny, defer→release→sequencing notice, micro-commit→sync→build gate green/red, auto-pull,
  revert, divergence, contract propose/settle, late joiner. No model, no network, no
  Claude — CI-runnable.
- **E2E (local, real agents):** scratch repo + local bare origin + hub + **two real Claude
  Code sessions with hooks installed**, driven headless; asserts a real denial reroute, a
  real synced task, and board state. `SWITCHBOARD_E2E_SKIP=1` skips (v1 pattern preserved).
- **CI:** typecheck + unit + integration + builds for hub/, cli/, board.

## 12. Retirement map (full pivot)

Deleted: `web/lib/hq/*`, `web/lib/indexing/*`, org/join/onboarding/settings routes+pages,
`/api/*` v1 surface, Supabase auth + `web/lib/db.ts` + migrations + BOOTSTRAP.sql, v1
dashboard components, `runner/` task-polling loop (superseded by cli/), Vercel cron.
Kept: a single rebranded landing page in `web/` pointing at the GitHub repo + quickstart
(deployable to Vercel as before, purely static), and salvaged utilities noted in §1.
`docs/OPERATIONS.md` rewritten; `README.md` rewritten around the 10-minute two-machine
demo path.
