# Running a Switchboard hub

How to run a hub for a team: starting it, every setting, remote teams, what happens when
something fails, and how to fix the usual problems. To look around first, see
[DEMO.md](DEMO.md).

**Contents:** [Starting the hub](#starting-the-hub) ·
[Hub settings](#hub-settings) ·
[Lease modes](#the-lease-ladder---leases) ·
[Remote teams](#remote-teams-beyond-the-lan) ·
[Model provider](#model-provider-slow-path-only) ·
[Joining a repo](#repo-setup-and-joining) ·
[Agent-side settings](#agent-side-environment-variables) ·
[Sync and gate](#sync-gate-and-recovery) ·
[Operator actions](#operator-escape-hatches) ·
[The board](#the-board) ·
[Testing](#testing) ·
[Troubleshooting](#troubleshooting)

## Where the code comes from

Both packages are on npm.

| Package | Command | Where it runs |
| --- | --- | --- |
| [`switchboard-hub`](https://www.npmjs.com/package/switchboard-hub) | `switchboard-hub` | One machine per repo |
| [`switchboard-agent`](https://www.npmjs.com/package/switchboard-agent) | `switchboard` | Every machine that runs an agent |

`npx switchboard` is a different project. That name was taken on npm before this one existed,
which is why the agent package is called `switchboard-agent` while its command is `switchboard`.

To run from source instead:

```bash
git clone https://github.com/abc000cool/switchboard.git && cd switchboard
npm run setup
cd hub && npx tsx src/index.ts start --repo <git-url-or-path>
```

Everywhere this page says `npx switchboard-hub <command>`, `npx tsx src/index.ts <command>` in
`hub/` does the same thing from source. The hub prints its own commands in whichever form works
on that machine.

You need Node 22.13 or newer and git.

## Starting the hub

There are two ways. Both keep running the same hub code.

### `up`: one command, in the background

Run it at your repo's root on the machine that will host the hub:

```bash
npm install -g switchboard-agent
npx switchboard-hub up --public-url http://<this-machine>:7420 --build "npm run build" --test "npm test"
```

It reads your `origin` remote, starts a hub in the background, installs the hooks if the repo has
none, enrols the clone you are standing in, and prints the board link and the command your
teammates run. Commit the files it adds.

- **Check the hub address before you commit.** It goes into `.switchboard/config.json`, so every
  clone uses it. Without `--public-url`, `up` picks this machine's first LAN address. That address
  can change, does not work from another network, and may be the wrong one if you have several.
  `--public-url` sets one that lasts: a fixed LAN address, a Tailscale name or your proxy's URL.
- `up` accepts `--port`, `--build`, `--test`, `--leases` and `--public-url`. For the other
  settings use `start`, or the environment variables below, which `up` passes on. Do not set
  `SWITCHBOARD_DATA_DIR` with `up`: it always uses the default data folder.
- Running `up` again while the hub is running prints the links again.
- `npx switchboard-hub up --stop`, at the same repo root, stops it. `up` checks first that the
  process it recorded is still this repo's hub, because after a reboot another program can have
  the same process id. If it cannot tell, it says so and stops nothing.
- It refuses if the folder is not a git repo, has no `origin`, or if something already answers on
  the port.

### `start`: in the foreground, with every setting

```bash
npx switchboard-hub start --repo <git-url-or-path> --build "npm run build" --test "npm test"
```

Use this under a service manager or in a container. Then, in your clone:

```bash
switchboard init --hub http://<this-machine>:7420
```

The hub needs push access to `switchboard/*` branches on the remote. It uses the git credentials
of the user who runs it, and it never asks for a password: a missing credential fails that one
operation instead of hanging the queue behind it.

### What startup prints, and when it refuses

The hub exits with an error if it cannot clone the repo or create the live branch. A hub that is
up but cannot merge is worse than one that is down, because the board looks healthy.

Otherwise it prints, in this order:

1. How many files and contracts it found in the clone.
2. The port, and the repo and branches.
3. The board link, for this machine and for each LAN address, or for `--public-url`.
4. The build gate commands, or a line saying there is no gate.
5. The lease mode.
6. The `switchboard init --hub <url>` line for setting up a repo.
7. The conductor, webhook and replay, when they differ from the default.
8. How many clones are enrolled, and the command that prints the join key.
9. Which operators exist, or the command that adds one.
10. Which model provider it found, or that it found none and why.

The join key itself is not printed. Get it with:

```bash
npx switchboard-hub join-key
```

### Other commands

| Command | What it does |
| --- | --- |
| `join-key [--rotate]` | Prints the key a new clone joins with, for a hub that has run on this machine. It fails if there is no such hub and never creates a key. `--rotate` replaces it. No restart is needed, and clones that already joined keep working. |
| `operator add <name>` | Creates an operator token and prints it once. Names use letters, digits, dots, dashes and underscores, up to 40 characters. |
| `operator list` / `operator revoke <name>` | Lists operators, or stops a token working at once. |
| `report [--since 24h\|7d\|<ISO date>] [--json]` | A summary of what the room did. See [The digest](#the-digest-report-and-the-webhook). |
| `demo [--clones 2] [--dir <dir>] [--port 7420] [--host <addr>] [--leases advisory\|strict] [--stop]` | A sample room. See [DEMO.md](DEMO.md). `--stop` stops its hub and the background processes of its clones. |

Add `--help` to any command to list its options. Nothing else happens.
`join-key`, `operator` and `report` need to know which hub you mean. Pass `--repo` with the same
value the hub was started with, or `--data-dir`. With neither, `join-key` and `operator` look in
`~/.switchboard-hub` and refuse if they find more than one hub, rather than print the wrong team's
key. The hub must have been started once: if the folder a flag names has no `board.key`, `join-key`
and `operator` print an error naming that folder and the hubs that do exist, create nothing, and
exit 1, instead of making up a key no hub accepts.

## Hub settings

A flag wins over its environment variable, which wins over the default. These are all the flags
`start` takes (`hub/src/config.ts`). `--name value` and `--name=value` are the same. An option the
hub does not know stops it, and so does a port or a `-ms` value that is not a whole number.

| Flag | Environment variable | Default | Meaning |
| --- | --- | --- | --- |
| `--repo` | `SWITCHBOARD_REPO` | required | Git URL or local path of the repo to coordinate |
| `--base` | none | `main` | The branch the live branch is created from |
| `--live` | none | `switchboard/live` | The shared branch that finished work lands on |
| `--port` | `SWITCHBOARD_PORT` | `7420` | The one HTTP port, on every network interface |
| `--build` | `SWITCHBOARD_BUILD_CMD` | none | First gate command, run in the hub's clone at each merge |
| `--test` | `SWITCHBOARD_TEST_CMD` | none | Second gate command |
| `--gate-timeout-ms` | none | `300000` | Limit for each gate command. A failure or a timeout is retried once, then the gate is red |
| `--leases` | `SWITCHBOARD_LEASES` | `advisory` | `advisory` or `strict`. See [below](#the-lease-ladder---leases). Any other value means `advisory` |
| `--auto-agree` | `SWITCHBOARD_AUTO_AGREE` | `on` | A contract change that only adds optional members is agreed at once. `off` gives every proposal the full waiting period |
| `--land-on-session-end` | `SWITCHBOARD_LAND_ON_SESSION_END` | `on` | When a session ends cleanly with pushed work that was never merged, merge it after about 15 seconds. `off` waits 10 minutes instead |
| `--conductor` | `SWITCHBOARD_CONDUCTOR` | `off` | `on` gives open tasks to idle sessions. See [The conductor](#the-conductor---conductor-on) |
| `--replay` | `SWITCHBOARD_REPLAY` | `on` | Board history for operators. `off` removes the route |
| `--webhook` | `SWITCHBOARD_WEBHOOK` | none | Post room events to this http(s) URL |
| `--public-url` | `SWITCHBOARD_PUBLIC_URL` | none | The address teammates really use. It changes what is printed, not what the hub listens on |
| `--data-dir` | `SWITCHBOARD_DATA_DIR` | `~/.switchboard-hub/<repoKey>` | Where the hub keeps its state |
| `--git-timeout-ms` | `SWITCHBOARD_GIT_TIMEOUT_MS` | `20000` | Limit for local git commands |
| `--git-network-timeout-ms` | `SWITCHBOARD_GIT_NETWORK_TIMEOUT_MS` | `300000` | Limit for clone, fetch and push. Raise it for a very large repo |
| `--git-merge-timeout-ms` | `SWITCHBOARD_GIT_MERGE_TIMEOUT_MS` | `60000` | Limit for merge and revert |
| `--no-legacy-upgrade` | `SWITCHBOARD_NO_LEGACY_UPGRADE=1` | off | Refuse clones that hold only a token from before enrolment existed. Without it, such a token is exchanged once for a new one |

Two more variables are read by the hub package:

| Variable | Default | Meaning |
| --- | --- | --- |
| `SWITCHBOARD_ENV_FILE` | `.env` in the current folder, else in the hub's own folder | A file of `KEY=value` lines to load at startup. Variables already set in the shell win |
| `SWITCHBOARD_AGENT_CLI` | none | Path to a local `switchboard.mjs`. `up` and `demo` use it instead of fetching `switchboard-agent` with npx |

The variables for a model are under [Model provider](#model-provider-slow-path-only).

### The data folder

`repoKey` is the repo's name plus 8 characters of a hash of its URL, for example
`your-repo-1a2b3c4d`. Two repos with the same name never share a folder.

| File | What it is |
| --- | --- |
| `hub.db` | Every event, plus snapshots so a restart is quick |
| `repo/` | The hub's own clone. Never work in it: the hub resets it |
| `board.key`, `join.key`, `session.key` | Secrets, readable only by you |
| `operators.json`, `enrolments.json` | Operators and clones. Tokens are stored as hashes |
| `up-state.json`, `hub.log` | Written by `up`. The log names `board.key` instead of printing the key |

Deleting the folder is a full reset. Every clone then has to join again. Back up the folder to
keep the history.

### What the build gate can see

The gate runs your commands on code that agents wrote, as the user who runs the hub. It gets the
hub's environment (`PATH`, `HOME`, `CI` and so on) without these:

- everything that starts with `SWITCHBOARD_`, `ANTHROPIC_`, `OPENAI_`, `AZURE_OPENAI_` or `HQ_`
- `CLAUDE_CODE_OAUTH_TOKEN`, and names such as `NVIDIA_API_KEY` that start with `NVIDIA_` and
  contain `KEY`, `TOKEN` or `SECRET`

If your build needs one of them, set it inside the command: `--test "OPENAI_API_KEY=... npm test"`.
Other secrets in the environment, such as `NPM_TOKEN`, are passed on, because builds use them. Start
the hub without the ones your build does not need. This is not a sandbox: see
[AUTH.md](AUTH.md#what-is-not-protected).

### What the hub's git can see

The hub's own git commands get the same reduced environment. Git still uses your credential
helpers, SSH agent, proxies and `GIT_*` variables to reach the repo.

In its own clone, the hub never runs git hooks, neither yours nor the repo's, so a global
`core.hooksPath` or husky cannot stop a merge. It also ignores your settings for signing commits and
for how merges are made. If the repo's rules need signed commits on the live branch, the hub cannot
push there.

Filters and merge drivers named in `.gitattributes` do run, because Git LFS depends on them.

### No build gate

With neither `--build` nor `--test`, merges still land, because a repo with no build command is a
real case and refusing would strand every task. But nothing checks the merged code. The board
shows the build as `unknown`, not `passing`, and the activity feed records each unverified merge.
A blank value counts as none.

## The lease ladder (`--leases`)

The first edit to a file takes a lease on it for that session. A lease lasts 10 minutes from the
last edit. The mode decides what happens when another clone edits the same file.

**`advisory`, the default.** The edit is allowed. It lands on the editor's own branch, the overlap
is recorded, and each side is told once, in one line. If a model is configured, it reads what both
sessions are doing and gives a verdict: `co_located` (they only share a file) or `incompatible`.

An edit is refused only on evidence:

- an `incompatible` verdict on these two sessions, or
- a real merge conflict on that file in the last 30 minutes.

The refusal says which. `co_located` never blocks anything. With no model there are no verdicts,
so only merge conflicts can cause a refusal.

**`strict`.** Every edit to a file that another clone holds is refused while the lease lasts, with
or without evidence.

**In both modes**, if one session's task depends on the other's, or they share a contract, the
second edit is held back until the first is done, and that session is told when.

Why `advisory` is the default: in three trials with real agents, every edit that `strict` refused
would have merged cleanly, and refusing them cost about four times the time and money.
[DENIALS.md](DENIALS.md) has the measurements.

Files changed by a shell command are recorded after the fact, not checked before. They count as
overlaps like any other.

**Which agents' edits are checked first.** Claude Code's, Codex's, Gemini CLI's and OpenCode's. A
patch that touches several files is refused as a whole if one of them is. Repos set up for Codex,
Gemini CLI or OpenCode with an older version need `switchboard init --for <agent>` once more.
**Cursor's edits are not checked:** our adapter only connects to its shell and after-edit hooks. Its
work still goes through the same merge and gate. [HARNESSES.md](HARNESSES.md) shows how the
translation works.

The mode is printed at startup and is `leases` in `/healthz`.

## Remote teams (beyond the LAN)

The hub serves plain HTTP on one port. That suits a trusted network. **Never put the bare port on
the public internet:** every request would carry the board key or a clone token in the clear.
There are two good ways to reach it from elsewhere.

**Tailscale, the easy way.** Put the hub machine and every teammate's machine on one tailnet, then
use the hub's tailnet name:

```bash
npx switchboard-hub start --repo <git-url> --public-url http://<hub-machine>.<tailnet>.ts.net:7420
```

Traffic between tailnet machines is encrypted end to end, and only machines on the tailnet can
reach the hub at all.

**A reverse proxy with TLS**, when people must reach it without a VPN. With Caddy:

```
hub.example.com {
    reverse_proxy 127.0.0.1:7420 {
        flush_interval -1   # the board uses server-sent events, so do not buffer
    }
}
```

Start the hub with `--public-url https://hub.example.com`, and firewall port 7420 so that only the
proxy can reach it. The hub has no setting to listen on one interface only.

The board link carries its key after a `#`. Browsers do not send that part when they load the page,
but the page then sends the key to the hub as `?k=`, so it can appear in your proxy's access log.
Turn off query-string logging, and treat the link like a password.

### `/healthz`

`GET /healthz` needs no credential and is safe to poll. It never runs git.

| Field | Meaning |
| --- | --- |
| `ok` | True only when the clone and the live branch are both ready |
| `instance` | A random id for this start of the hub. `up` uses it to recognise the hub it started. It is not a secret |
| `clone`, `liveBranch` | Those two facts on their own |
| `sessions`, `rev` | Registered sessions, and the event count |
| `fastPath` | `{count, total, p50, p95, max}`: how long edit decisions take, in ms |
| `buildGate` | `{configured, commands}`: whether there is a gate, and how many commands. The commands are not shown, because anyone can read this |
| `model` | `{provider, keyOk}`. `keyOk` says whether the provider accepted the key. A set key and a working key are different things |
| `leases` | `advisory` or `strict` |
| `conductor` | `off`, `running` or `paused` |
| `replay` | Whether board history is available |
| `webhook` | `{configured, delivered, failed}` |
| `reap` | `{landed, held, nothing, unfinished}`: what happened to the work of sessions that left |

Other routes that need no token: the board's page and scripts, which contain no data, and
`POST /v1/enroll`, which needs the join key and is rate limited. Everything else needs a
credential. [AUTH.md](AUTH.md) lists them.

## Model provider (slow path only)

A model is optional. It is never asked before an edit. It judges overlaps, looks for conflicts
between different files, and writes better summaries.

```bash
export ANTHROPIC_API_KEY=<your key>
npx switchboard-hub start --repo <git-url>
```

You can also put the settings in a file. From source, copy `hub/.env.example` to `hub/.env`, which
git ignores. Elsewhere, use a `.env` in the folder you start from, or `SWITCHBOARD_ENV_FILE`.

The first provider with a key wins:

| Variable | Default | Meaning |
| --- | --- | --- |
| `ANTHROPIC_API_KEY` | none | Use Anthropic |
| `SWITCHBOARD_MODEL` | `claude-sonnet-5` | Main Anthropic model |
| `SWITCHBOARD_MODEL_SMALL` | `claude-haiku-4-5-20251001` | Anthropic model for small jobs |
| `SWITCHBOARD_OPENAI_API_KEY` | none | Use OpenAI or a compatible service, when there is no Anthropic key |
| `SWITCHBOARD_OPENAI_BASE_URL` | `https://api.openai.com/v1` | Its address |
| `SWITCHBOARD_OPENAI_MODEL` | none, required | Its model. Without it the key is not used, and startup says so |
| `SWITCHBOARD_MODEL_TIMEOUT_MS` | `20000` | Limit for each call, for either provider |

The older names `HQ_API_KEY`, `NVIDIA_API_KEY`, `HQ_BASE_URL` and `HQ_MODEL` still work. A key under an
older name goes to `https://integrate.api.nvidia.com/v1` with `meta/llama-3.3-70b-instruct` unless you
set another address and model. With `SWITCHBOARD_OPENAI_API_KEY`, `HQ_BASE_URL` and `HQ_MODEL` are
ignored.

Without a key, or when a call fails or is too slow, each job has a fallback: overlaps get no
verdict, conflicts between different files are not looked for, stale work is found from contracts
alone, and summaries use a template. A failed call is not retried by the client library, because a
slow provider should cost quality, not time.

The hub checks the key at startup and prints a warning if it is refused.

## Latency, measured

The hub's own part of an edit decision uses memory only and is designed to stay under 50 ms. The
agent waits a little longer than that: starting the hook process, one network round trip, and the
hub. On a LAN the target is under 300 ms in total.

The hub measures its part and reports the last 512 decisions:

```bash
curl -s http://<hub>:7420/healthz | jq .fastPath
```

The board's top bar shows the p95. To measure the hook process itself from a source checkout, run
`npm run bench`.

Each hook has a hard limit, so a slow hub cannot freeze an agent:

| Hook | Limit |
| --- | --- |
| Before an edit, and when you send a prompt | 5 s, of which the hub gets 2 s |
| After an edit, and at the end of a turn | 8 s |
| Session start | 10 s, of which the hub gets 4.5 s |
| Session end | 5 s |

## Measuring false denials

A false denial is a refusal of work that would have merged fine. Every refusal is logged with what
both sides were doing, and with the model's later verdict if there is one. From a source checkout:

```bash
cd hub
node scripts/denial-report.mjs                       # the newest hub on this machine
node scripts/denial-report.mjs <data-dir> --top 20   # one hub, with more rows
node scripts/denial-report.mjs --json
```

It prints the number of refusals, how many have a verdict, the false-denial rate, and the most
contested files. It only reads, so the hub can be running or stopped. With no model there are no
verdicts and the rate is `n/a`, not zero. Edits that were held back for a dependency are not
counted as refusals.

Under `advisory` a refusal already rests on evidence, so this mostly matters for `strict` hubs.

## Enforcement tiers (what happens when things fail)

| Tier | What it is | When it acts |
| --- | --- | --- |
| L0 | The hook asks the hub | Normally. The hub's answer is final |
| L1 | The same hook reads `.switchboard/cache.json` | Only when the hub gives no usable answer |
| L2 | A git pre-commit hook in each clone | On every `git commit` |

There is one hook command per event. It asks the hub first and reads the local copy only if that
fails. The copy lists the files this session may not edit, and is ignored once it is 90 seconds
old. L1 and L2 can refuse, but never allow something the hub refused.

In `advisory` mode the copy holds only files that already have evidence against this session. So
with the hub down, nothing is refused that the hub would have allowed.

If the hub is down while people work, they carry on. Commits stay in each clone and are pushed and
merged when it returns.

Known limits:

- A repo or user that sets `core.hooksPath` skips L2.
- A file written by a shell command is recorded afterwards, not checked first.
- Run one agent session per clone. A second one is registered and marked on the board, but two
  sessions cannot be on different branches in one folder.

## Repo setup and joining

**Once per repo,** on any clone:

```bash
switchboard init --hub http://<hub-address>:7420 --key <join-key>
```

On the hub machine you can leave out `--key`. Commit what it writes:
`.claude/settings.json`, `.mcp.json`, `.switchboard/hook.mjs`, `.switchboard/config.json`,
a marked section in `CLAUDE.md`, and `.gitignore`. None of them holds a secret. If your own rules
ignore `.mcp.json`, add it with `git add -f .mcp.json`; without it, the first session in a new clone
has no `hub_*` tools.

**Once per clone,** for each teammate, after pulling those files:

```bash
npm install -g switchboard-agent
switchboard join --hub http://<hub-address>:7420 --key <join-key>
switchboard status      # says whether this clone is enrolled and can reach the hub
```

Then start the agent, and in Claude Code accept the workspace trust dialog.

A clone does not join by itself. One that never ran `join` is not blocked. Its hooks get a 401 and
let everything through, it does not appear on the board, and each session says so when it starts.

`join` does not change `.switchboard/config.json`, because that file is shared. If you pass a
`--hub` other than the one in it, the address is stored for this clone only, in
`.switchboard/local.json`, and this clone's hooks use it. The committed MCP files still name the old
address: Claude Code gets its own entry at the next session start, but the `hub_*` tools in other
agents stay on the committed hub. A clone that has already joined another hub needs `--force` to
move. To move the whole repo, run `switchboard init --hub <right address>` and commit the change.

When a session starts, its hook creates the branch `switchboard/<first 8 characters of the session
id>`, installs the pre-commit guard, starts a small background process that reports the session is
alive, and registers it.

`.gitignore` gets six entries: `.switchboard/local.json`, `.switchboard/*.pid`,
`.switchboard/cache.json`, `.switchboard/transcript.lock`, `.claude/settings.local.json` and
`*.switchboard-backup`.

The `CLAUDE.md` section tells agents to claim a task before editing and to release it when done.
Do not delete it: releasing is what merges their work. It sits between
`<!-- switchboard:start -->` and `<!-- switchboard:end -->`, and nothing outside those marks is
touched. [cli/README.md](../cli/README.md) describes each file and each hook.

### `.switchboard/config.json`

This file is committed, so a setting here applies to every clone.

| Key | Default | Meaning |
| --- | --- | --- |
| `hubUrl` | from `--hub` | The address every hook uses, except in a clone that joined another hub. Not `localhost`, unless you work alone |
| `repoKey` | the repo's name from `origin` | Helps commands find the hub's data folder on the hub machine |
| `baseBranch` | `main` | The branch work starts from (`--base`) |
| `liveBranch` | `switchboard/live` | The shared branch. It must match the hub's `--live` |
| `buildCmd`, `testCmd` | `npm run build`, `npm test` | For information only. The gate runs the hub's own `--build` and `--test` |
| `transcripts` | on | Whether conversations are sent to the hub so operators can read them. Leave it out or set `true` for on. Any other value turns it off |
| `transcriptDetail` | `"summary"` | `"verbose"` also sends a short excerpt of each tool's output. See below |
| `resume` | on | `false` stops sessions from starting `switchboard serve`, which lets the board wake an ended session |

**What leaves the machine.** With transcripts on, the hub gets the text of each message (up to 1200
characters) and, for each tool use, its name and its file or command line (up to 120 characters).
Only Claude Code's conversations are sent. The agent's private thinking never is, in either mode. A command line is sent as written,
except that absolute paths are shortened, so do not put secrets on a command line.

`verbose` adds up to 400 characters of each tool's output, with the middle cut out so that the start
and the end both show. That can include file contents. Anyone with an operator token can read it.

### Agent-side environment variables

You rarely need these. They are read by the `switchboard` command and the hooks.

| Variable | Default | Meaning |
| --- | --- | --- |
| `SWITCHBOARD_HUB` | none | Hub address for `init` and `join`, instead of `--hub` |
| `SWITCHBOARD_JOIN_KEY` | none | Join key, instead of `--key`. Keeps it out of your shell history |
| `SWITCHBOARD_BOARD_KEY` | none | Board key for `status --sessions` |
| `SWITCHBOARD_DATA_DIR` | `~/.switchboard-hub/...` | Where to look for the hub's keys, on the hub machine |
| `SWITCHBOARD_CLONE_TOKEN` | written by `join` | This clone's token, used by the MCP configuration. `join` puts it in `.claude/settings.local.json` for Claude Code. Other agents need it exported |
| `SWITCHBOARD_HUB_TIMEOUT_MS` | `2500` | How long a hook waits for the hub. The limits listed under [Latency](#latency-measured) still apply to the hooks that have their own |
| `SWITCHBOARD_HEARTBEAT_MS` | `20000` | How often a session reports that it is alive |
| `SWITCHBOARD_SERVE_MS` | `5000` | How often `switchboard serve` asks the hub for prompts |
| `SWITCHBOARD_RESUME_TIMEOUT_MS` | `900000` | Limit for one resumed session |
| `SWITCHBOARD_RESUME_KILL_MS` | `5000` | How long a resumed session gets to stop before it is killed |
| `SWITCHBOARD_SKIP_MCP` | off | `1` stops the hooks and `uninstall` from running `claude mcp add` and `claude mcp remove` |
| `CLAUDE_PROJECT_DIR` | set by Claude Code | The repo root for a hook |
| `CLAUDE_CONFIG_DIR` | `~/.claude` | Where `serve` looks for Claude Code's conversations |

### MCP tools in the first session

Claude Code reads its list of MCP servers before any hook runs, so the server has to be in a
committed file for a new clone's first session to have the `hub_*` tools. That file is `.mcp.json`.
It holds no token, only `Authorization: Bearer ${SWITCHBOARD_CLONE_TOKEN:-}`, and `join` puts the
real value in a file git ignores.

If the variable is not set, the tools still work, using a session id and a session key that the
session is told when it starts. The key stops working when the session ends. Anyone who can read an
agent's conversation can act as that session while it lives. Deleting `session.key` in the hub's
data folder and restarting cancels all of them at once.

Clones set up before `.mcp.json` existed register the server from their session start hook, and get
the tools in the next session.

Until someone accepts the trust dialog, Claude Code asks before each `hub_*` call.

## Operator views and reset

```bash
switchboard status                       # settings, enrolment, and whether the hub answers
switchboard status --sessions            # and the live session table, on the hub machine
switchboard status --sessions --key <k>  # the same from another machine
switchboard reset --yes                  # put this clone back to a clean state
```

`--sessions` needs the board key, which is the `k=` part of the board link. It looks at `--key`,
then `SWITCHBOARD_BOARD_KEY`, then the hub's data folder if this is the hub machine.

`reset` stops this clone's background processes, clears its session state, checks out the base
branch and deletes its local `switchboard/*` branches. The clone stays enrolled. It refuses if you
have uncommitted changes, and asks first unless you pass `--yes`. It never touches `origin` or the
hub. `switchboard uninstall` removes the hooks and the token too.

To reset the hub, stop it, delete its data folder and start it again.

## Operator escape hatches

Sometimes a session dies holding a file, or a task belongs to a clone that is not coming back. Both
can be fixed on the board with an operator link: click the session or the task, then use the control
on its card. To make an operator link, run `npx switchboard-hub operator add <name>` and add
`&op=<token>` to the board link. The same link lets you send a note to every agent and ask a session
to resync.

Or call the hub:

```bash
curl -X POST "http://<hub>:7420/v1/ops" \
  -H "authorization: Bearer <operator-token>" -H 'content-type: application/json' \
  -d '{"kind":"force_release","sessionId":"<id>","reason":"laptop closed mid-task"}'

curl -X POST "http://<hub>:7420/v1/ops" \
  -H "authorization: Bearer <operator-token>" -H 'content-type: application/json' \
  -d '{"kind":"cancel_task","taskId":"T-03","reason":"replaced by T-07"}'
```

The token also works as `?op=<token>`. The board key alone gets a 401.

- **`force_release`** frees every file the session holds, tells whoever was waiting, and returns its
  task to the open list. Its commits stay on its branch.
- **`cancel_task`** returns a task to the open list and frees its files. It does not touch git. It
  refuses a finished task: use revert for that, which undoes the merge and runs the gate again.

Both need a reason, which everyone can see in the activity feed. Agents have no tool for either one,
because an agent that could release someone else's file could take it.

## Sync, gate, and recovery

**What starts a merge to the live branch:**

- An agent calls `hub_release_scope {taskDone: true}`.
- An agent claims its next task while it has finished work.
- A session leaves without releasing. The hub merges what it already pushed, through the same gate.
  After a clean exit this takes about 15 seconds. After a crash it takes 10 minutes from when the
  session was last seen.
- An operator reverts a task.

`hub_resync` and the board's resync button, which takes an operator link, do not merge anything. They ask a session to pull the
live branch at its next safe point.

**What can happen:**

- **Green.** The work is squash-merged to the live branch.
- **Red gate.** Nothing lands. The task stays in progress, the files stay leased, and the author gets
  the failure output. If the author has left, everyone is told.
- **Conflict.** Nothing lands and no commit is lost. The author is told which files differ. For 30
  minutes, others are refused edits to those files while someone holds them.
- **No gate.** It lands, and the build shows as `unknown`.

`hub_revert_session_task` or the revert button undoes a landed task, through the gate.

Each session's card shows how far it is behind the live branch. If a pull fails, the card says
`degraded`. The work is safe, and it tries again at the next safe point.

Merging the live branch to `main` is always done by a person, with a normal pull request.

### What the hub forgets

Every 5 seconds the hub drops sessions that left, and leases that ended, more than 30 minutes ago. A
session that still holds a file or a task is kept. Tasks, merges and the activity feed are kept.

## The conductor (`--conductor on`)

Off by default. When it is on, a session that finishes a turn with no task, no file and no waiting
prompt is given the next open task whose dependencies are done. The prompt says it comes from the
conductor, never from a person.

- A prompt from a person always goes first.
- A session gets one task at a time, and a task is not offered again until the session it went to has
  ended.
- Sessions that cannot receive prompts are skipped.

To pause it, use the button on the board, or:

```bash
curl -X POST "http://<hub>:7420/v1/control/conductor" \
  -H "authorization: Bearer <operator-token>" -H 'content-type: application/json' \
  -d '{"enabled":false}'
```

A pause survives a restart. The route exists only on a hub started with `--conductor on`.

## Other harnesses (`init --for`, `run`, `watch`)

```bash
switchboard init --hub <url> --for codex,cursor,gemini,opencode   # or --for all
switchboard run -- aider                                          # wrap anything else
switchboard watch                                                 # or watch a folder
```

`--for` adds committed configuration for each agent, on top of Claude Code's, plus an `AGENTS.md`
section. `run` and `watch` are for tools with no hooks: they commit and sync changes and print what
the room says, but they cannot stop an edit. Both need an enrolled clone.
[cli/README.md](../cli/README.md) has the table of what works in each agent. To add one, see
[HARNESSES.md](HARNESSES.md).

## The digest (`report`) and the webhook

```bash
npx switchboard-hub report [--repo <url> | --data-dir <dir>] [--since 24h|7d|<ISO date>] [--json]
```

This counts sessions, merges, gate results, refusals, overlaps and contracts, for the last 24 hours
unless you say otherwise. If the log starts later than that, the report says the earlier time was
not observed, rather than quiet.

`--webhook <url>` posts events as they happen: a merge landed, the gate went red, a task finished, a
contract was proposed, an edit was refused, or a departed session's work was merged. The body is
`{"text": "..."}`, which Slack accepts, or `{"content": "..."}` for Discord addresses. It has titles,
file names and results, never prompts, conversations or tokens. A post that fails or takes over 3
seconds is counted in `/healthz` and not retried.

## Board replay (`--replay`)

With an operator link, the board can show the room as it was at an earlier time. The route is
`GET /v1/board/replay?at=<time in ms>`. Without `at` it returns the range you can ask for. It needs an
operator token, because history contains prompts.

## The board

The link is `http://<hub>:7420/board#k=<key>`, and the same key works after a restart. Anyone with the
link can view, without the text of prompts or what people asked their agents. Adding `&op=<token>`
lets that person read those and the conversations, send prompts, release, cancel and revert.

Sessions are circles, tasks are squares, contracts are diamonds and files are pills. Lines show claims,
dependencies and leases. A red dashed line between two sessions marks a conflict or refusal and fades
after about 25 seconds. State is shown by shape and a word, not only by colour.

Hover over anything for details. Drag to move it, double-click to let it go, and scroll to zoom. The
side panels show activity, notices, contracts and a legend. Clicking a session opens its details, and
for an operator its conversation and a box to send it a prompt. The prompt is delivered when the
session next finishes a turn. If the session has ended, `switchboard serve` in its clone resumes it.

## Testing

`npm run check` at the repo root runs everything CI runs. [CONTRIBUTING.md](../CONTRIBUTING.md) lists
the shorter commands. Three suites are not in CI:

| Command | What it does | Needs |
| --- | --- | --- |
| `cd hub && npm run test:drawer` | Opens the board in a real browser against a real hub | Playwright |
| `cd hub && npm run test:control` | The same for the command palette, sending prompts and the catch-up panel | Playwright |
| `cd hub && node scripts/e2e-live.mjs` | Two real Claude Code sessions editing the same file | A signed-in `claude`. It uses your account, and takes about 5 minutes |

```bash
cd hub && npm i --no-save playwright && npx playwright install chromium
npm run test:drawer
npm run test:drawer -- --keep     # leave the hub running and print its links
```

`SWITCHBOARD_PLAYWRIGHT=<path>` uses a copy of Playwright you already have.
`SWITCHBOARD_DRAWER_SKIP=1`, `SWITCHBOARD_CONTROL_SKIP=1` and `SWITCHBOARD_E2E_SKIP=1` skip the suites and exit 0.

`hub/test/board.test.ts` covers the rest of the board without a browser. It renders the real
components in a child process, because the hub's own type check has no browser types on purpose.

## Publishing

See [RELEASING.md](RELEASING.md).

## Troubleshooting

| Problem | Cause | What to do |
| --- | --- | --- |
| The hub exits and names the clone or the live branch | It cannot reach the repo, cannot push, or the base branch does not exist | Fix the URL, the credentials or `--base` |
| A teammate's session is not on the board | That clone never joined, or `hubUrl` in `.switchboard/config.json` is an address only the hub machine can reach | Run `switchboard status` in that clone. Run `join`, or fix the address with `init --hub` and commit it |
| Two agents edit one file and nobody is refused | That is `advisory` mode. It allows the edit and tells both sides | Nothing. Use `--leases strict` if you want refusals |
| Nothing is coordinated at all | The hooks are missing or not trusted | Check that `.claude/settings.json` is in the clone, and accept the trust dialog |
| The `hub_*` tools are missing | The clone is older than `.mcp.json` | Pull, then start a new session |
| Claude Code asks before every `hub_*` call | The trust dialog was not accepted in that clone | Accept it once |
| A task is finished but nothing merged | The agent never called `hub_release_scope {taskDone: true}` | Check the `CLAUDE.md` section is there, and ask the agent to release. If the session has ended, the hub merges what it pushed |
| `status --sessions` finds no key | The key is only on the hub machine | Pass `--key` with the `k=` value from the board link |
| A session says `degraded` | A pull failed | Its work is safe. Ask it to resync from an operator link, or resolve the rebase by hand |
| A session that has gone still holds a file | Its lease has not run out | Wait up to 10 minutes, or force-release it |
| A session shows as stale but is working | Its background process died | Its next edit brings it back |
| The build says `unknown` | The hub has no `--build` or `--test` | Restart it with a gate |
| The gate is red but tests pass for you | The gate runs the hub's commands, in the hub's clone | Compare them, and check the hub machine has what the tests need |
| A git step fails with a timeout | A slow network, a huge repo, or missing credentials | Fix the credentials, or raise the matching `--git-*-timeout-ms` |
| The hub stops with `port 7420 is already in use` | Another hub or another program has the port | Stop that one, or start this hub with a different `--port` |
| `--public-url` or `--webhook` stops the hub from starting | The value is not a full `http://` or `https://` address | Correct it |
| Everything is gone after a restart | A different `--repo` spelling or `--data-dir` | Use the same value as before. The data folder depends on it |
| Old sessions left the board | They ended more than 30 minutes ago | Expected |
