# switchboard-hub

Several people. Several coding agents. One repo. Full speed by default, and a
deny needs evidence.

Switchboard coordinates multiple coding-agent sessions — Claude Code today —
working on the same repository from different machines. This package is the
**hub**: the always-on service that holds the leases, runs the escalation
ladder, squash-merges finished work onto a build-gated shared branch, and
serves the live board. The agent-side half is
[`switchboard-agent`](https://www.npmjs.com/package/switchboard-agent), which
installs the hooks in each teammate's clone.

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
