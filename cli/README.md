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
git add .claude/settings.json .switchboard/config.json .switchboard/hook.mjs CLAUDE.md .gitignore
git commit -m "switchboard: install hooks"
```

Teammate onboarding after that is: clone → `claude` → accept the workspace trust
dialog. Everything per-clone (registration, work branch, pre-commit guard,
heartbeat, MCP wiring) happens automatically inside the SessionStart hook.

## What init writes

| File | Committed | Contents |
| --- | --- | --- |
| `.claude/settings.json` | yes | Hook config (merged into any existing settings): PreToolUse = hub HTTP fast path + local L1 cache guard in parallel; PostToolUse / SessionStart / Stop / SessionEnd = `node .switchboard/hook.mjs <mode>`; UserPromptSubmit = hub HTTP intent capture. All with explicit short timeouts. |
| `.switchboard/config.json` | yes | `{hubUrl, repoKey, baseBranch, liveBranch, buildCmd, testCmd}` — no secrets. |
| `.switchboard/hook.mjs` | yes | Self-contained node bundle (zero deps) executing every hook mode. |
| `CLAUDE.md` | yes | A marked section (`<!-- switchboard:start/end -->`) telling this repo's agents when to claim, release (the only sync trigger), talk to peers, and how to read a denial. Appended to an existing file; replaced in place on re-init; removed by `uninstall`. |
| `.gitignore` | yes | Adds `.switchboard/local.json`, `.switchboard/*.pid`, `.switchboard/cache.json`. |
| `.switchboard/local.json` | no (ignored) | Per-clone `cloneId` + machine token + last session id. Created by the SessionStart hook. |
| `.switchboard/cache.json` | no (ignored) | L1 lease snapshot `{fetchedAt, leases}`; refreshed by every hub hook response. |

## Hook modes (`node .switchboard/hook.mjs <mode>`)

- `pre-l1` — L1 guard: denies an edit to a path the ≤90s-old local snapshot shows
  leased to another session; otherwise silent. Never grants; a stale snapshot fails open.
- `session-start` — auto-join: ensures `local.json`, creates/switches to the
  `switchboard/<sid8>` work branch when on the base branch, records the live
  merge-base, installs the L2 git pre-commit guard, starts the heartbeat daemon,
  registers the hub MCP server once per clone, registers the session with the hub,
  seeds the L1 cache, and injects the hub's board-state context.
- `post-tool-use` — micro-commit: stages + commits the edited file
  (`[switchboard] session=<sid> <tool>: <path>`), reports the commit / Bash exit
  code / renames to the hub, refreshes the L1 cache, then spawns `bg-sync` detached.
- `bg-sync` — detached: pushes the session branch to origin and fetches
  `switchboard/live`. The blocking hooks never touch the git network themselves.
- `stop` — reports to the hub; when the hub advises a pull, fetches + rebases
  `origin/switchboard/live` inline (a safe point). A failed rebase is aborted and
  reported with `pullFailed: true`.
- `session-end` — notifies the hub and stops the heartbeat daemon.
- `heartbeat` — detached daemon; posts liveness every 20s; exits when its pidfile
  disappears or after 20 consecutive failures.
- `pre-commit` — L2 guard for human `git commit`: refuses a commit whose staged
  files include a path leased to another session (fresh snapshot only).

Every mode is fail-open: hub calls carry a 2.5s timeout and any error exits 0
silently — the hub being down can never brick an agent (spec §21).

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

The one-session MCP caveat: the SessionStart hook is what registers the MCP
server, and Claude Code has already read its server list by then, so the `hub_*`
tools exist from the *next* session in a fresh clone. That session's context says
so in plain terms. A committed project-scope `.mcp.json` cannot fix it — the hub
identifies MCP callers by the gitignored per-clone machine token in the URL.

## Development

```sh
npm install
npm run typecheck
npm run build       # dist/switchboard.mjs + dist/hook.mjs
npm test            # builds, then node:test suite (spawns the real bundles)
```
