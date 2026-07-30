# Switchboard operations runbook

## Running the hub

```bash
cd hub && npm install
npx tsx src/index.ts start --repo <git-url-or-path> [flags]
# or: npm run build && node dist/switchboard-hub.mjs start --repo <...>
```

| Flag | Default | Meaning |
| --- | --- | --- |
| `--repo` | (required) | Git remote of the team repo the hub coordinates |
| `--base` | `main` | Branch `switchboard/live` is created from |
| `--live` | `switchboard/live` | The always-green shared branch |
| `--port` | `7420` | HTTP port (hooks, MCP, board) |
| `--build` / `--test` | none | Build-gate commands run in the hub's clone at every sync; empty = that step skipped (green) |
| `--gate-timeout-ms` | `300000` | Per-gate timeout; one automatic retry on timeout, then red |
| `--data-dir` | `~/.switchboard-hub/<repoKey>` | WAL, board key, hub-side clone |

State lives in `<data-dir>/wal.jsonl` (every mutation, replayed on restart) and
`<data-dir>/repo/` (the hub's own clone — never a human working tree). The board
key persists in `<data-dir>/board.key`, so the projector URL survives restarts.
Deleting the data dir is a full factory reset.

The hub needs push access to `switchboard/*` on the remote (the operator's own
git credentials, or a scoped deploy key — see SAAS_UPGRADE.md §5 for the
GitHub-App shape).

## Model provider (slow path only)

Put the key in `hub/.env` (gitignored, never committed) — copy `hub/.env.example`:

```bash
cd hub && cp .env.example .env && $EDITOR .env      # ANTHROPIC_API_KEY=sk-ant-...
```

The hub loads that file at startup and prints which provider it resolved. An
exported shell variable (`export ANTHROPIC_API_KEY=...`) always outranks the file,
and `SWITCHBOARD_ENV_FILE=/path/to/env` points at a different file. Resolution
order, checked at first call:

| Env | Provider | Used for |
| --- | --- | --- |
| `ANTHROPIC_API_KEY` | Anthropic (`SWITCHBOARD_MODEL`, default `claude-sonnet-5`; `SWITCHBOARD_MODEL_SMALL`, default `claude-haiku-4-5-20251001`) | adjudication, semantic conflicts, stale-context fuzzy pass / compaction, handoff packets, context pack |
| `HQ_API_KEY` or `NVIDIA_API_KEY` | OpenAI-compatible (`HQ_BASE_URL`, default NVIDIA NIM; `HQ_MODEL`, default `meta/llama-3.3-70b-instruct`) | same |
| neither | none | every consumer uses its deterministic fallback |

Deterministic fallbacks: adjudication → the Tier-1 denial already carries the
facts; semantic/integration checks → skipped (no keyword-guess false positives);
stale-context → contract-graph lookups only; compaction → priority-ordered
budget truncation; handoff packets → file-list + contract-delta template;
context pack → default profile. `SWITCHBOARD_MODEL_TIMEOUT_MS` (default 20000)
caps every call; `maxRetries` is 0 by design — a slow provider degrades, never
stalls.

## Latency budget, honestly

The spec's "<50 ms" is **hub processing time** on the PreToolUse fast path
(in-memory lookups only; nothing awaited). End-to-end, a gated edit costs
node-spawn for the parallel L1 hook (~50–80 ms) + HTTP RTT + hub time — target
<300 ms on a LAN. Hooks carry explicit per-event timeouts (3 s on the gating
PreToolUse/UserPromptSubmit hooks; 8 s PostToolUse/Stop; 10 s SessionStart; 5 s
SessionEnd; the hook bundle's own hub calls cap at 2.5 s); a slower hub degrades
to L1 (below) rather than freezing an agent.

## Enforcement tiers (what happens when things fail)

| Tier | Mechanism | Active when | Guarantee |
| --- | --- | --- | --- |
| L0 | `http` hook → hub | normal | authoritative leases, notices, sync |
| L1 | `command` hook → `.switchboard/cache.json` | hub unreachable | denies edits to paths known-held in the last 90 s; never grants; stale cache fails open |
| L2 | git pre-commit guard | always | refuses commits touching another session's leased paths (fresh cache only) |
| L3 | the demo video | presentations | the demo runs regardless |

L0 and L1 run in parallel on every PreToolUse; platform precedence
(deny > defer > ask > allow) means either can block. Hub down mid-task: sessions
keep working on held paths, micro-commits accumulate locally, syncs flush when
the hub returns — availability loss costs freshness, never correctness.

Known limits: a repo/user with `core.hooksPath` set bypasses L2; Bash-driven
file writes are attributed after the fact (micro-commit), not pre-gated; one
active agent session per clone is the supported shape (a second session in the
same clone is registered but flagged on the board).

## Repo setup and joining

`switchboard init --hub <url>` (once per repo, committed) writes
`.claude/settings.json` (the hook config), `.switchboard/hook.mjs` (the bundled
hook), `.switchboard/config.json` (hub URL, branches, gate commands — no
secrets), a `CLAUDE.md` section, and the `.gitignore` entries for per-clone state.

The **`CLAUDE.md` section** is what makes sync happen at all. The sync engine has
no timer: a merge to `switchboard/live` only runs when a model calls
`hub_release_scope {taskDone: true}` or `hub_claim_task`, so the repo has to tell
its own agents to claim before editing, release when done, use
`hub_send_note`/`hub_report_finding` for peers, and treat denials as facts to
re-plan around. init writes it between `<!-- switchboard:start -->` and
`<!-- switchboard:end -->` markers: an existing `CLAUDE.md` is appended to, a
re-run replaces the marked block in place (never duplicates it), and
`switchboard uninstall` removes just that block. Text outside the markers is
never touched — edit freely around it.

Every clone joins itself on first `claude` run: the SessionStart hook creates
`.switchboard/local.json` (cloneId + machine token), registers with the hub,
checks out a `switchboard/<sid8>` work branch, installs the pre-commit guard,
starts the heartbeat daemon, and registers the hub MCP server at local scope. The
one manual step is the platform's **workspace trust dialog** for project
hooks/MCP on a fresh clone.

### The first-session MCP caveat (known, unavoidable)

Claude Code reads its MCP server list when the session starts, *before* any hook
runs. The SessionStart hook is what runs `claude mcp add`, so **the very first
session in a fresh clone has no `hub_*` tools** — they appear from the second
session onward. That session is told so: after a successful registration the hook
appends a factual line to the hub's seed context saying the tools load from the
next session in this clone and that the `switchboard` CLI reaches the same hub
meanwhile. If the `claude mcp add` call itself fails (no binary on PATH, name
already registered, timeout), the appended line says only that the command did
not complete — it never claims the tools are missing, because an earlier session
start in the same clone may have registered them.

A committed project-scope `.mcp.json` would be covered by the trust dialog and
would otherwise close this gap, but it **cannot carry the identity**: the hub
binds MCP callers by the per-clone machine token in the URL query
(`/v1/mcp?t=<token>` — no token, HTTP 401), and that token is gitignored
per-clone state generated by the same hook. A committed file cannot hold it, and
a `${VAR}`-expanded one would need every teammate to export a value that does not
exist until after their first session. Local scope therefore stays, and the
residual gap is exactly one session per clone.

**Practical consequence:** run `claude` once in each clone before the demo (see
the checklist below). Everything else — gating, micro-commits, notices, sync
advisories — works in that first session; only the pull-channel tools are absent.

## Operator views and reset

```bash
switchboard status                       # config + hub reachability
switchboard status --sessions            # + the live session table
switchboard status --sessions --key <k>  # when this machine is not the hub
switchboard reset --yes                  # clear this clone between demo runs
```

`--sessions` prints `human · machine · status · current task · held paths ·
behind-live` for every registered session. The hub publishes board state on one
surface only — the SSE stream `/v1/board/stream`, gated by the capability key —
and the CLI deliberately does not add an unauthenticated endpoint, so it needs
that key. Resolution order: `--key`, then `SWITCHBOARD_BOARD_KEY`, then
`<data-dir>/board.key` (via `SWITCHBOARD_DATA_DIR`, else
`~/.switchboard-hub/<repoKey>-*/board.key`, falling back to the single hub data
dir on the machine when the names differ — the hub keys its dir off `--repo`,
which may be a local path where the clone has a GitHub URL). **That last path
only works on the hub machine** — board.key is 0600 inside the hub's own data
dir. From any other machine, pass the `k=` value out of the board URL the hub
printed at start. With no key anywhere, the command prints that limitation
instead of guessing; every message names which key source it used.

`switchboard reset` puts one clone back to pre-session state: deletes
`.switchboard/local.json` and `cache.json`, kills the heartbeat (and bg-sync)
pidfile processes, drops the local-scope MCP registration (so the next session
start re-adds it cleanly), checks out the base branch, and deletes every local
`switchboard/*` branch. It **refuses on a dirty working tree** and requires
`--yes` or an interactive `y`. It leaves alone, and prints, the three things that
are not one clone's business: the committed install, `origin`'s `switchboard/*`
branches (`git push origin --delete <branch>`), and the hub's data dir — a full
hub reset is stop the hub, `rm -rf <data-dir>`, start it again.

## Sync, gate, and recovery

- Sync triggers: `hub_release_scope {taskDone: true}`, claiming the next task,
  or `hub_resync`. Never on a timer, never mid-task. All three are *model* calls,
  which is why the committed `CLAUDE.md` section (above) is load-bearing rather
  than decorative: an agent that never releases never merges. The board's
  per-lane resync and `hub_resync` are the human-side overrides.
- **Red gate:** the merge is held, the task stays in progress, the lease is
  retained, and the author's session receives the failure output verbatim. Fix,
  then release again. The live branch never goes red.
- **Revert:** `hub_revert_session_task {taskId, reason}` or the board button
  (confirm + reason required). Reverts go through the same gate; dependents get
  stale-context flags.
- **Divergence:** each lane shows commits-behind-live and time-since-pull. A
  failed auto-pull flips the lane to the degraded badge; the clone keeps working
  on held paths and retries at the next safe point.
- Merging `switchboard/live` back to `main` is a human PR, on the team's
  schedule — the hub stops at live by design.

## The board

`http://<host>:<port>/board#k=<key>` — key printed at hub start, persisted in
the data dir. SSE stream + actions are key-gated (timing-safe compare); the
static bundle is not (it contains nothing but the UI). Human controls are
deliberately three: per-lane pause-and-resync, confirmed revert with a reason,
and a one-line note into the room. Build the bundle with `npm run build:board`
after UI changes.

## Testing

| Command | What | Needs |
| --- | --- | --- |
| `cd hub && npm test` | unit suites (core, sync, slowpath, contracts, mcp, board) | nothing |
| `cd hub && npm run test:integration` | full offline loop against a local bare origin | git |
| `cd hub && node scripts/e2e-live.mjs` | two real Claude Code sessions colliding via installed hooks | signed-in `claude`; ~5 min; `SWITCHBOARD_E2E_SKIP=1` to skip |
| `cd cli && npm test` | CLI + hook bundle suites | nothing |

CI (GitHub Actions) runs everything except the live e2e.

## Demo-day checklist

Pre-flight, in order. Every step here exists because of a sharp edge that has
actually bitten a run.

1. **Wipe the hub state.** Stop the hub, `rm -rf ~/.switchboard-hub/<repoKey>-*`,
   start it again. A hub replaying an old WAL shows yesterday's sessions, leases
   and tasks on the board.
2. **Empty or trivially fast build-gate commands.** Start the hub with
   `--build "" --test ""` (or `--build true --test true`) unless the gate itself
   is part of the demo: every task-boundary sync runs them serially in the hub's
   clone, and a 90-second test suite turns a 5-second merge into a stall. Both
   empty = the gate reports green immediately.
3. **Verify hub reachability from the OTHER machine**, not just from localhost:
   `curl http://<hub-host>:7420/healthz` on each agent machine, then
   `switchboard status` inside its clone. LAN firewalls and a hub bound to a
   laptop that changed networks are the two usual failures. `switchboard init`
   must have been run with the hub's LAN address, never `localhost`.
4. **Run `claude` once per clone before the audience is watching**, then exit.
   That first session registers the MCP server; the demo session is then the
   second one and has the `hub_*` tools (see the MCP caveat above). Confirm with
   `claude mcp list` in the clone.
5. **Reset each clone between runs:** `switchboard reset --yes`. Commit or stash
   any real work first — reset refuses on a dirty tree by design.
6. **Keep to ~3 lanes.** The board's readable ceiling; more sessions than that on
   one repo mostly demonstrates queueing. One active session per clone is the
   supported shape — a second session in the same working tree gets registered
   but flagged, because two sessions cannot sit on separate git branches in one
   tree.
7. **Open the board on the projector** from the URL the hub printed
   (`http://<host>:<port>/board#k=<key>`), and keep a terminal with
   `switchboard status --sessions` as the fallback view if the projector or the
   SSE stream misbehaves.
8. **Seed 2–3 tasks with overlapping suggested paths** (`switchboard task "..."
   --paths a.ts,b.ts`) so the first collision happens on cue rather than by luck.

Rehearse the failure you want: a denial reroute needs two sessions aimed at the
same file, and a red gate needs a test command that actually fails.

## Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| Edits never denied anywhere | hooks not trusted / not installed | accept the trust dialog; check `.claude/settings.json` exists in the clone |
| `hub_*` tools missing in a session | MCP registers at first session start, effective next session | restart the session; or check `claude mcp list` |
| Agent finishes a task but nothing merges | `hub_release_scope {taskDone:true}` never called — the only sync trigger | check the `CLAUDE.md` switchboard section survived in that clone; `hub_resync` or the board's per-lane resync forces it |
| `status --sessions` says no key was found | board.key lives in the hub's data dir, on the hub machine only | pass `--key <k>` from the board URL, or set `SWITCHBOARD_BOARD_KEY` |
| Lane stuck on degraded badge | auto-pull rebase failed | the clone's work continues safely; `hub_resync` from the agent or the lane button, worst case delete the clone and re-clone |
| Session shows stale but is working | heartbeat daemon died | it restarts on the next session start; hook traffic alone also revives the session |
| Sync reports red but tests pass locally | gate commands differ from local ones | gate runs `--build`/`--test` from *hub* flags in the *hub's* clone |
| Everything gone after hub restart | wrong `--data-dir` | state follows the data dir; point it back |
