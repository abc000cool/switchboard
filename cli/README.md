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
switchboard init --hub http://<hub-host>:7420 [--key <join-key>] [--base main] [--build "npm run build"] [--test "npm test"]
git add .claude/settings.json .mcp.json .switchboard/config.json .switchboard/hook.mjs CLAUDE.md .gitignore
git commit -m "switchboard: install hooks"
```

Run on the hub machine, that is all of it: `init` finds the hub's own join key in
its data dir and enrols this clone in the same pass.

Teammate onboarding after that is: clone → `switchboard join --hub <url> --key
<join-key>` → `claude` → accept the workspace trust dialog. Everything else
per-clone (registration, work branch, pre-commit guard, heartbeat, MCP wiring)
happens automatically inside the SessionStart hook.

## Enrolment (`switchboard join`)

Every `/v1/hooks/*` request carries a **clone token** — one checkout on one
machine (`docs/AUTH.md`). `join` exchanges the hub's shared join key
(`switchboard-hub join-key` prints it, on the hub machine — that binary exists
only after the one-time hub build in README, and the running hub prints the
`npx tsx` equivalent for itself at startup) for a token unique to
this checkout and stores it in `.switchboard/local.json`, mode 0600, gitignored.

```sh
switchboard join --hub http://<hub-host>:7420 --key <join-key>
switchboard status        # says whether this clone is enrolled
```

Re-running `join` on an enrolled clone reports that and sends nothing; `--force`
re-enrols (a revoked clone, a rotated key). The key can also come from
`SWITCHBOARD_JOIN_KEY`, or from `<data-dir>/join.key` when this machine *is* the
hub machine.

**A clone that never joins is not blocked — it is ungated and invisible.** Its
hook calls get 401, every one of them fails open exactly as it does when the hub
is down, and its edits proceed normally; it holds no leases, appears on no board,
and receives no notices. The SessionStart hook states that in the session's own
context, once, so the condition is diagnosable rather than silent.

An existing checkout that predates enrolment holds only the old `machineToken`.
It presents that, and the hub exchanges it in place for a clone token on the next
SessionStart; nobody has to re-clone.

## What init writes

| File | Committed | Contents |
| --- | --- | --- |
| `.claude/settings.json` | yes | Hook config (merged into any existing settings): one `node .switchboard/hook.mjs <mode>` command hook per event — PreToolUse, PostToolUse, UserPromptSubmit, SessionStart, Stop, SessionEnd — with explicit short timeouts. No `http` hooks and no hub URL: this file is committed, so it can carry neither the clone token nor a secret, and the hub address lives in `config.json` alone. Plus `enabledMcpjsonServers: ["switchboard"]` and `permissions.allow: ["mcp__switchboard"]`, which pre-approve the server below and its tools — both are appended to whatever is already there. |
| `.mcp.json` | yes | `{mcpServers: {switchboard: {type: "http", url: "<hub>/v1/mcp"}}}`, merged into any existing file. Project scope, so Claude Code reads it at startup and the `hub_*` tools exist in the **first** session in a fresh clone. Carries no secret — see below. |
| `.switchboard/config.json` | yes | `{hubUrl, repoKey, baseBranch, liveBranch, buildCmd, testCmd}` — no secrets. Optional: `"transcripts": false` disables transcript projection (below) for every clone of the repo. |
| `.switchboard/hook.mjs` | yes | Self-contained node bundle (zero deps) executing every hook mode. |
| `CLAUDE.md` | yes | A marked section (`<!-- switchboard:start/end -->`) telling this repo's agents when to claim, release (the only sync trigger), talk to peers, and how to read a denial. Appended to an existing file; replaced in place on re-init; removed by `uninstall`. |
| `.gitignore` | yes | Adds `.switchboard/local.json`, `.switchboard/*.pid`, `.switchboard/cache.json`. |
| `.switchboard/local.json` | no (ignored, mode 0600) | Per-clone `cloneId` + **clone token** + machine token + last session id + the session's transcript path and last-acknowledged tail position. Written by `join` and by the SessionStart hook. The only file in the repo that holds a credential. |
| `.switchboard/cache.json` | no (ignored) | L1 lease snapshot `{fetchedAt, leases}`; refreshed by every hub hook response. |

Hook timeouts, as installed: PreToolUse 5 s · UserPromptSubmit 5 s · PostToolUse
8 s · Stop 8 s · SessionStart 10 s · SessionEnd 5 s. The bundle's own hub calls cap
at 2.5 s inside those, and the PreToolUse one at 2 s so the process always has
room to fall back to the local snapshot before the platform's window closes.

If `.mcp.json` matches a `.gitignore` rule already in the repo — a common default —
init says so and keeps going: the file holds no secret, and a clone without it has
no `hub_*` tools in its first session, so `git add -f .mcp.json` is the fix. An
existing `.claude/settings.json` that does not parse as JSON is copied to
`.claude/settings.json.switchboard-backup` before the hook config is written; user
config is never silently discarded.

## Hook modes (`node .switchboard/hook.mjs <mode>`)

- `pre-tool-use` — the gate, both tiers in one process. Calls the hub's fast path
  with this clone's token and answers with whatever the hub says; if the hub does
  not answer at all — unreachable, timed out, 401, or a body that is not JSON —
  falls back to the ≤90s-old local lease snapshot, which denies an edit to a path
  another session holds and is otherwise silent. Neither tier can grant: silence
  from both is a silent allow. Exits 0 in every case. (`pre-l1` is kept as an
  alias of this mode for a settings.json written before the two hooks merged.)
- `user-prompt-submit` — intent capture: posts the prompt to the hub with the
  clone token and relays any context back. No local tier; an unreachable hub
  means the prompt is simply not recorded.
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

Every mode is fail-open: hub calls carry a 2.5s timeout, every one presents
`Authorization: Bearer <clone token>`, and any error — including a 401 from an
unenrolled or revoked clone — exits 0 silently. Neither a hub that is down nor a
credential the hub refuses can brick an agent (spec §21, docs/AUTH.md).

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

## The resident resumer (`switchboard serve`)

A prompt typed on the board reaches a **live** session at its next turn boundary,
through the Stop hook. A session that has ended fires no hooks at all — and
sessions end constantly (every `claude -p` run ends; humans close terminals). This
daemon is what reaches those (`docs/MULTIPLAYER.md` §3, §7):

```sh
switchboard serve [--hub <url>] [--detach]   # resident; --detach forks and returns
switchboard serve --stop
```

It registers with the hub as this clone's resumer over `POST /v1/hooks/resumer` —
registration, liveness and the poll in one request, on the same clone token every
other hook call presents — and when the hub hands it a prompt for an ended session
in this clone it runs, here:

```sh
claude --resume <sessionId> -p "<the operator's words>" --permission-mode acceptEdits --output-format json
```

The resumed process is an ordinary Claude Code run, so it fires the ordinary hooks:
its registration, its micro-commits and its transcript reach the hub through
exactly the paths a live session uses. The daemon adds no channel of its own.

- **One per clone.** `.switchboard/serve.pid`; a second invocation names the
  running pid and starts nothing. `reset` and `uninstall` stop it.
- **One resume at a time**, with the rest queued (8 deep) rather than run in
  parallel or dropped.
- **Never over uncommitted work.** A resume does not start while the clone has
  uncommitted changes to *tracked* files: a resumed session micro-commits each edit
  and rebases at its safe points, which would absorb or replay over them. Untracked
  files are not a blocker — the same boundary the Stop hook's pull uses.
- **Nothing sits pending.** Every outcome is reported to the hub, including the
  refusals that never spawn anything (no `claude` on PATH, a dirty tree, a session
  id this clone has no transcript for, a full queue) and every failure (spawn
  error, timeout, non-zero exit with its code and a stripped excerpt). The board
  states what happened instead of showing a prompt pending forever.
- **Enrolment required.** The daemon's only job is an authenticated poll, so an
  unenrolled clone is told to `join` rather than left collecting 401s.
- A hub with no resumer surface answers 404; that is stated once and polled
  through, so an old hub is a stated degradation rather than a crash.

## Other commands

```sh
switchboard join --hub <url> --key <join-key>   # enrol this clone (idempotent)
switchboard task "Add variantId to the cart API" --area backend --paths api/cart.ts
switchboard profile "frontend, owns the design system, prefers small PRs"
switchboard status                        # config + hub reachability + enrolment
switchboard status --sessions [--key <k>] # + the hub's live session table
switchboard serve [--detach] | --stop     # resident resumer for ended sessions
switchboard reset [--yes]                 # clear this clone between demo runs
switchboard uninstall
```

`--sessions` reads the hub's key-gated board stream (`/v1/board/stream`) — the
hub's only board-state surface. The key comes from `--key`, `SWITCHBOARD_BOARD_KEY`,
or `<data-dir>/board.key`, which exists **only on the hub machine**; with no key
available the command prints that limitation rather than guessing.

`reset` clears this clone's `local.json` (keeping only its enrolment — a clone
token is clone identity, not session state) and `cache.json`, stops the
heartbeat, drops the local-scope MCP registration, returns to the base branch and
deletes local `switchboard/*` branches. `uninstall` removes the token outright
with the whole `.switchboard/` directory. It refuses on a dirty tree, requires `--yes` or an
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

Trust posture, stated plainly: the MCP token-less path resolves identity from the
`sessionId` + `sessionKey` pair the SessionStart context states, and that key is
published to one clone only. The hook surface no longer trusts the LAN at all —
every `/v1/hooks/*` request presents a clone token (`docs/AUTH.md`), so a POST
with a guessed session id and no credential is a 401 that records nothing. What
enrolment does *not* do is make gating mandatory: a clone that never joins is
ungated, which is the deliberate price of never being able to block an edit.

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

## Other harnesses (`init --for`, adapters)

Claude Code is one member of the room, not the definition of it. `init` can lay
down committed hook + MCP config for the other major harnesses:

```bash
switchboard init --hub <url> --for codex,cursor,gemini,opencode   # or --for all
```

Every adapter is a TRANSLATOR onto the same closed hook surface — same
endpoints, same clone-token identity, same fail-open posture (a dead hub never
stalls anyone's turn). What differs per harness is only what its hooks can
parse, and the registration says honestly what each session is (`agentKind`)
and whether the board can steer it (`promptChannel`):

| Harness | Gate | Sweep/sync | Notices in context | Board prompts / conductor |
| --- | --- | --- | --- | --- |
| Claude Code | ✓ | ✓ | ✓ | ✓ (Stop `decision: block`) |
| Codex CLI | ✓ | ✓ | ✓ | ✓ (Stop `additionalContext`) |
| Cursor (IDE + CLI) | ✓ (shell gate) | ✓ | ✓ | ✓ (`followup_message`) |
| Gemini CLI | ✓ | ✓ | ✓ | ✗ — its turn-end hook has no injection channel; the board refuses steering with the reason |
| OpenCode | ✓ (plugin throw) | ✓ | ✓ | ✓ (plugin injects via its client) |
| aider / anything | advisory print | ✓ via `run`/`watch` | ✗ | ✗ |

What `--for` writes (all committable — tokens ride env templates, never
literals; unset, the template expands empty and identity falls back to the
sessionId/sessionKey arguments the session-start seed states):

- **codex**: `.codex/hooks.json` (Codex's hooks speak Claude's contract, so the
  commands are the canonical modes with `--agent codex`) + a marked block in
  `.codex/config.toml` registering the MCP server.
- **cursor**: `.cursor/hooks.json` (Cursor speaks its own dialect — the
  `cursor-*` translator modes parse `conversation_id`, per-event payloads, and
  answer in Cursor's shapes) + `.cursor/mcp.json`.
- **gemini**: one `.gemini/settings.json` carrying the MCP server, the hook
  wiring (`BeforeTool`/`AfterTool`/`AfterAgent`), and `context.fileName` so
  Gemini reads AGENTS.md.
- **opencode**: `opencode.json` (remote MCP) + `.opencode/plugins/switchboard.js`,
  a plugin that blocks by throw and delivers board prompts through OpenCode's
  own client — a delivered prompt starts a real turn.
- **AGENTS.md**: the cross-harness instruction section (Codex, Cursor, Gemini,
  OpenCode and Amp read it natively; CLAUDE.md stays, because Claude Code does
  not).

`--for aider` writes nothing — aider has no hook or MCP surface — and prints
what to do instead: run it wrapped.

## Wrapping any agent (`switchboard run`, `switchboard watch`)

```bash
switchboard run [--name <label>] -- aider --model sonnet
switchboard watch [--name <label>] [--interval <ms>]
```

`run` is the watch loop around a child command: it registers a session named
for the tool (kind `aider`, `other`, ...), runs the command with the terminal
untouched, sweeps while it lives, ends the session when it exits, and exits
with the child's code. `watch` is the same loop without a child, for an agent
someone started separately. Both micro-commit dirty edits through the same
sweep the Bash-attribution path uses — leases taken, work synced, build gate
and reaper apply — **and report commits the agent makes for itself** (aider
auto-commits every edit; the sweep notices the moved HEAD and reports those
paths without rewriting the agent's history). The room's facts land on stdout:
neither can gate a foreign agent, and neither pretends to. An unenrolled clone
is refused (these are clients of the closed hook surface, not a bypass), and a
clone whose heartbeat daemon is already serving a hooked session is refused too
— the two would fight over the clone's single heartbeat; use a separate clone.

One aider caveat worth knowing: aider commits with `--no-verify` by default,
which bypasses the L2 pre-commit guard; `aider --git-commit-verify` restores
it.
