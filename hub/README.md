# switchboard-hub

Several people. Several coding agents. One repo. Full speed by default, and a
deny needs evidence.

Switchboard coordinates multiple coding-agent sessions — Claude Code, Codex
CLI, Cursor, Gemini CLI, OpenCode, and anything else that edits through git —
working on the same repository from different machines. This package is the
**hub**: the always-on service that holds the leases, runs the escalation
ladder, squash-merges finished work onto a build-gated shared branch, and
serves the live board. The agent-side half is
[`switchboard-agent`](https://www.npmjs.com/package/switchboard-agent), which
installs the hooks in each teammate's clone (`switchboard init --for all`
covers every harness at once; `switchboard run -- <cmd>` wraps the rest).

Site, demo and full docs: **https://www.switchboardhq.us**

## See it first

```bash
npx switchboard-hub demo
```

One command stands up a complete room in a temp directory: a fixture repo on a
local bare origin, the hub, two enrolled clones, and four overlapping tasks on
a live board — the link prints when it is ready. Start a coding agent in each
clone and ask both to edit the same file to watch a denial happen. Nothing
touches your real repos; `npx switchboard-hub demo --stop` tears it down.

## Quickstart

```bash
npx switchboard-hub up          # at your repo root: hub + this clone enrolled + links printed
# or by hand:
npx switchboard-hub start --repo <git-url-or-path>
```

That is the whole install — the published bundle has zero runtime
dependencies. The startup banner prints everything a team needs:

- the **board link** (`http://<host>:7420/board#k=<board-key>`) — no login,
  the key rides the URL; safe to put on a projector,
- the **join line** each teammate runs in their clone
  (`switchboard init --hub <url> --key <join-key>`), and
- the resolved lease mode, build gate, and model provider.

### Flags that matter

| Flag | Default | Meaning |
| --- | --- | --- |
| `--repo` | (required) | Git remote or local path of the repo the hub coordinates |
| `--base` | `main` | Branch the shared live branch is created from |
| `--port` | `7420` | HTTP port — hooks, MCP, board, ops |
| `--build` / `--test` | none | Build-gate commands run at every sync; with neither set, merges land unverified and the board says so |
| `--leases` | `advisory` | `advisory`: overlapping edits are allowed, recorded and adjudicated — a deny needs evidence. `strict`: every cross-clone edit to a held path is denied pre-emptively |
| `--data-dir` | `~/.switchboard-hub/<repoKey>` | Event log (SQLite), board key, hub-side clone |
| `--public-url` | none | The base teammates actually reach the hub at (Tailscale name, reverse proxy). Changes what the banner prints, not how the hub binds |
| `--conductor` | off | `on`: dispatch open, unblocked tasks to idle sessions at turn boundaries; pause/resume live from the control tier |
| `--replay` | on | The control-tier board-history endpoint; `off` removes it |
| `--webhook` | none | POST room events to this URL (Slack `{text}`, Discord `{content}`); absent = off |

### Subcommands

```bash
npx switchboard-hub join-key            # reprints the key a new checkout joins with
npx switchboard-hub operator add <name> # mints a control token for driving sessions from the board
```

## What the hub actually does

- **Leases, not locks.** Editing a file takes a lease implicitly. Under the
  default advisory mode a colliding edit from another session is *allowed* —
  recorded on the holder's lease and adjudicated live. A denial needs recorded
  evidence: an `incompatible` verdict on that exact pair, or a real merge
  conflict on the path in the last 30 minutes. Every refusal states the facts
  and names free files or open tasks instead.
- **A green shared branch by construction.** Sessions micro-commit to their
  own `switchboard/*` branches; finished tasks squash-merge onto
  `switchboard/live` behind your build and test commands. A session that dies
  mid-task gets its pushed work landed by the reaper — gated the same way.
- **The board.** A live map of sessions, tasks, contracts and held paths,
  streamed over SSE. The view link is read-only. A per-human operator token
  (`&op=` in the URL hash) adds the control tier: watch any agent's
  conversation, type prompts into it, force-release, cancel, revert.
- **Contracts.** Cross-session interface agreements with a settling window —
  silence is consent; additive-optional changes settle immediately.
- **The conductor (opt-in).** `--conductor on` turns the task queue into
  dispatch: a session that reaches a turn boundary with nothing in flight gets
  the next open, unblocked task as a prompt attributed to the machine, never a
  person. Operator words outrank it; the board's chip (or
  `POST /v1/control/conductor`) pauses it live; a pause survives restarts.
- **Replay.** The control tier can scrub the board back through the room's
  history — same snapshot shape as live, operator-token gated, `--replay off`
  to remove the route.
- **The digest.** `npx switchboard-hub report` summarizes the room's
  coordination from its own event log; `--webhook <url>` on start posts room
  events (merge landed, gate red, task done, contract proposed, denial, reap)
  as they happen — titles and outcomes only, never prompt text or credentials.
- **Every harness, at its harness's depth.** Adapters translate Codex, Cursor,
  Gemini CLI and OpenCode hooks onto the same closed surface — same identity,
  same fail-open posture. Each session registers what it is and whether the
  board can steer it; a harness whose hooks cannot render a delivered prompt
  is refused steering with the reason, never left looking steerable. Agents
  with no hook surface at all (aider, scripts, humans) ride
  `switchboard run -- <cmd>`: presence, sweep and sync, advisory facts on
  stdout — including commits the agent makes for itself.
- **Fail-open tiers.** With the hub unreachable, agents fall back to a local
  lease snapshot, then a pre-commit guard. An unenrolled clone is never
  blocked — it is simply ungated and invisible.

## Model provider (optional)

The slow path — semantic adjudication of overlapping work — uses a model when
one is configured and a deterministic fallback when not:

```bash
export ANTHROPIC_API_KEY=sk-ant-...     # or SWITCHBOARD_ENV_FILE=/path/to/env
npx switchboard-hub start --repo <...>
```

The banner states which provider resolved, and `GET /healthz` carries
`model: {provider, keyOk}` — configured and *working* are different facts.

## Operations

`GET /healthz` is the one unauthenticated route: clone and live-branch
readiness, session count, lease mode, build gate, reap tallies, fast-path
latency percentiles. Everything else — hooks, tasks, MCP — requires the
per-clone token that `switchboard join` provisions.

The hub speaks plain HTTP and is designed to live on a LAN or tailnet. For a
remote team, put it behind Tailscale or a TLS reverse proxy — the board key
rides the URL, so the transport is what keeps it private.

## Requirements

Node >= 22.13.

## License

MIT
