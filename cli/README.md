# switchboard (CLI)

The agent-side half of Switchboard: installs the hook tiers into a target repo and
runs them. The hub half lives in `hub/`.

## Install into a repo (once, by whoever sets Switchboard up)

First, put the `switchboard` bin on PATH (once per machine that runs it):

```sh
cd <switchboard>/cli && npm install && npm run build && npm link
```

Without `npm link`, the same commands run as
`node <switchboard>/cli/dist/switchboard.mjs <command> ...`.

Then install the hooks into the target repo:

```sh
cd ~/work/your-repo            # the repo your team's agents work in
switchboard init --hub http://<hub-host>:7420 [--base main] [--build "npm run build"] [--test "npm test"]
git add .claude/settings.json .mcp.json .switchboard/config.json .switchboard/hook.mjs CLAUDE.md .gitignore
git commit -m "switchboard: install hooks"
```

Teammate onboarding after that is: clone → `claude` → accept the workspace trust
dialog. Everything per-clone (registration, work branch, pre-commit guard,
heartbeat, MCP wiring) happens automatically inside the SessionStart hook.

## What init writes

| File | Committed | Contents |
| --- | --- | --- |
| `.claude/settings.json` | yes | Hook config (merged into any existing settings): PreToolUse = hub HTTP fast path + local L1 cache guard in parallel; PostToolUse / SessionStart / Stop / SessionEnd = `node .switchboard/hook.mjs <mode>`; UserPromptSubmit = hub HTTP intent capture. All with explicit short timeouts. Plus `enabledMcpjsonServers: ["switchboard"]` and `permissions.allow: ["mcp__switchboard"]`, which pre-approve the server below and its tools — both are appended to whatever is already there. |
| `.mcp.json` | yes | `{mcpServers: {switchboard: {type: "http", url: "<hub>/v1/mcp"}}}`, merged into any existing file. Project scope, so Claude Code reads it at startup and the `hub_*` tools exist in the **first** session in a fresh clone. Carries no secret — see below. |
| `.switchboard/config.json` | yes | `{hubUrl, repoKey, baseBranch, liveBranch, buildCmd, testCmd}` — no secrets. Optional: `"transcripts": false` disables transcript projection (below) for every clone of the repo. |
| `.switchboard/hook.mjs` | yes | Self-contained node bundle (zero deps) executing every hook mode. |
| `CLAUDE.md` | yes | A marked section (`<!-- switchboard:start/end -->`) telling this repo's agents when to claim, release (the only sync trigger), talk to peers, and how to read a denial. Appended to an existing file; replaced in place on re-init; removed by `uninstall`. |
| `.gitignore` | yes | Adds `.switchboard/local.json`, `.switchboard/*.pid`, `.switchboard/cache.json`. |
| `.switchboard/local.json` | no (ignored) | Per-clone `cloneId` + machine token + last session id + the session's transcript path and last-acknowledged tail position. Created by the SessionStart hook. |
| `.switchboard/cache.json` | no (ignored) | L1 lease snapshot `{fetchedAt, leases}`; refreshed by every hub hook response. |

Hook timeouts, as installed: PreToolUse 3 s (both parallel hooks) · UserPromptSubmit
3 s · PostToolUse 8 s · Stop 8 s · SessionStart 10 s · SessionEnd 5 s. The bundle's
own hub calls cap at 2.5 s inside those.

If `.mcp.json` matches a `.gitignore` rule already in the repo — a common default —
init says so and keeps going: the file holds no secret, and a clone without it has
no `hub_*` tools in its first session, so `git add -f .mcp.json` is the fix. An
existing `.claude/settings.json` that does not parse as JSON is copied to
`.claude/settings.json.switchboard-backup` before the hook config is written; user
config is never silently discarded.

## Hook modes (`node .switchboard/hook.mjs <mode>`)

- `pre-l1` — L1 guard: denies an edit to a path the ≤90s-old local snapshot shows
  leased to another session; otherwise silent. Never grants; a stale snapshot fails open.
- `session-start` — auto-join: ensures `local.json`, records the session's
  `transcript_path`, creates/switches to the `switchboard/<sid8>` work branch
  when on the base branch, records the live merge-base, installs the L2 git
  pre-commit guard, starts the heartbeat daemon, registers the session with the
  hub, seeds the L1 cache, injects the hub's board-state context, and — only
  for clones that predate the committed `.mcp.json` — registers the hub MCP
  server at local scope once per clone.
- `post-tool-use` — micro-commit: stages + commits the edited file
  (`[switchboard] session=<sid> <tool>: <path>`), reports the commit / Bash exit
  code / renames to the hub, refreshes the L1 cache, then spawns `bg-sync` detached.
- `bg-sync` — detached: pushes the session branch to origin and fetches
  `switchboard/live`. The blocking hooks never touch the git network themselves.
- `stop` — reports to the hub (passing the platform's `stop_hook_active`
  through); when the hub advises a pull, fetches + rebases
  `origin/switchboard/live` inline (a safe point). A failed rebase is aborted and
  reported with `pullFailed: true`. When the hub answers with `stopBlockReason` —
  an operator's prompt queued from the board, attributed by name — the hook
  answers `{"decision":"block","reason":<that text>}` and the session continues
  with the operator's words; any hub error or malformed answer is a normal stop.
- `session-end` — notifies the hub and stops the heartbeat daemon.
- `heartbeat` — detached daemon; posts liveness every 20s; exits when its pidfile
  disappears or after 20 consecutive failures. Also runs transcript projection
  (below) each interval, after the heartbeat POST — a failed transcript POST
  leaves turns pending for the next interval and never blocks the heartbeat.
- `pre-commit` — L2 guard for human `git commit`: refuses a commit whose staged
  files include a path leased to another session (fresh snapshot only).

Every mode is fail-open: hub calls carry a 2.5s timeout and any error exits 0
silently — the hub being down can never brick an agent (spec §21).

## Transcript projection (the operator view)

The board's session panel shows each session's conversation
(`docs/MULTIPLAYER.md` §2). The heartbeat daemon tails the session's own JSONL
transcript from its last byte offset and POSTs **projected turns** — never raw
lines — to `/v1/hooks/transcript`, authenticated by the clone's machine token.

Projection is the privacy boundary (`src/transcript.ts`):

- kept: role, message text (capped at 1200 chars), tool uses as name + target
  (a repo-relative file path, or a command capped at 120 chars; a path outside
  the repo is reduced to its basename)
- dropped whole: `thinking` blocks, `tool_result` contents, attachment /
  queue-operation records — file contents, command output and whatever secrets
  passed through the session never leave the machine

Turns carry a monotonic per-session `seq`, batch up to 25 per POST, and only a
hub-acknowledged tail position is persisted — a restarted daemon re-tails from
the last acked byte and regenerates identical seqs, so the hub can drop what it
already holds. While the hub is unreachable the backlog is capped at the newest
200 turns (the size of the hub's own per-session ring) and the seq gap records
the drop.

Opt-out: `"transcripts": false` in `.switchboard/config.json` disables all of
it. The file is committed, so the choice covers every clone of the repo.

## Other commands

```sh
switchboard task "Add variantId to the cart API" --area backend --paths api/cart.ts
switchboard profile "frontend, owns the design system, prefers small PRs"
switchboard status                        # config + hub reachability
switchboard status --sessions [--key <k>] # + the hub's live session table
switchboard reset [--yes]                 # clear this clone between demo runs
switchboard uninstall
```

`--sessions` reads the hub's key-gated board stream (`/v1/board/stream`) — the
hub's only board-state surface. The key comes from `--key`, `SWITCHBOARD_BOARD_KEY`,
or `<data-dir>/board.key`, which exists **only on the hub machine**; with no key
available the command prints that limitation rather than guessing.

`reset` deletes this clone's `local.json` + `cache.json`, stops the heartbeat,
drops the local-scope MCP registration, returns to the base branch and deletes
local `switchboard/*` branches. It refuses on a dirty tree, requires `--yes` or an
interactive confirm, and never touches the hub's data dir or `origin` — it prints
what to run for those.

## MCP registration and identity

The `hub_*` tools have to work in the **first** session in a fresh clone — that
session is the one that claims a task and calls `hub_release_scope`, and without
those calls its work never syncs to `switchboard/live`. Claude Code reads its MCP
server list before any hook runs, so the `claude mcp add --scope local` the
SessionStart hook performs cannot reach the session that performs it. Hence the
committed project-scope `.mcp.json`, which is read at startup.

That file is committed, so it can carry no secret — including the per-clone
machine token the hub used as its only MCP identity. So every `hub_*` tool now
takes an optional **`sessionId`** argument, and the hub falls back to it whenever
no valid token is presented; the SessionStart context states the session's own id.
The token path is unchanged and still wins when a token *is* present.

Trust posture, stated plainly: on the token-less path, anyone who can reach the
hub port and knows a live session id can act as that session. That is the same
boundary the hook endpoints already sit behind — they are unauthenticated by
design at demo grade (ARCHITECTURE §3b, "hook endpoints trust the LAN"), and a
POST to `/v1/hooks/pre-tool-use` with a guessed session id is exactly as
powerful. It is not a new trust boundary. `docs/SAAS_UPGRADE.md` owns the path to
per-session auth; the board key still gates the board.

Two things are still gated by Claude Code's **one-time workspace trust dialog**
(the honest cost of zero-config join, ARCHITECTURE §3b — the same dialog project
hooks already need): the `permissions.allow` entry above, and project hooks. Until
a human accepts it once in a clone, Claude Code prints `Ignoring 1
permissions.allow entry ... this workspace has not been trusted` and prompts before
each `hub_*` call. The tools themselves are present either way.

`claude mcp add --scope local` still runs from SessionStart for clones initialised
before `.mcp.json` existed, and only then: with the project file in play nothing is
registered and nothing is caveated. When the fallback does run, the session that
ran it is told in plain terms that the tools arrive next session.

## Development

```sh
npm install
npm run typecheck
npm run build       # dist/switchboard.mjs + dist/hook.mjs
npm test            # builds, then node:test suite (spawns the real bundles)
```
