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
secrets), and the `.gitignore` entries for per-clone state.

Every clone joins itself on first `claude` run: the SessionStart hook creates
`.switchboard/local.json` (cloneId + machine token), registers with the hub,
checks out a `switchboard/<sid8>` work branch, installs the pre-commit guard,
starts the heartbeat daemon, and registers the hub MCP server at local scope
(effective from the *next* session — noted in the seed context). The one manual
step is the platform's **workspace trust dialog** for project hooks/MCP on a
fresh clone.

## Sync, gate, and recovery

- Sync triggers: `hub_release_scope {taskDone: true}`, claiming the next task,
  or `hub_resync`. Never on a timer, never mid-task.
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

## Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| Edits never denied anywhere | hooks not trusted / not installed | accept the trust dialog; check `.claude/settings.json` exists in the clone |
| `hub_*` tools missing in a session | MCP registers at first session start, effective next session | restart the session; or check `claude mcp list` |
| Lane stuck on degraded badge | auto-pull rebase failed | the clone's work continues safely; `hub_resync` from the agent or the lane button, worst case delete the clone and re-clone |
| Session shows stale but is working | heartbeat daemon died | it restarts on the next session start; hook traffic alone also revives the session |
| Sync reports red but tests pass locally | gate commands differ from local ones | gate runs `--build`/`--test` from *hub* flags in the *hub's* clone |
| Everything gone after hub restart | wrong `--data-dir` | state follows the data dir; point it back |
