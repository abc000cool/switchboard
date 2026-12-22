# Architecture

How Switchboard is put together, and why. This file describes the code as it is.
If you find a statement here that the code contradicts, the code is right and this
file has a bug.

Code comments cite this file as "ARCHITECTURE §N". They cite the original design
spec, [docs/SPEC.md](docs/SPEC.md), as "spec §N" or just "§N". Credentials have
their own document, [docs/AUTH.md](docs/AUTH.md). So does reading and steering
agents from the board, [docs/MULTIPLAYER.md](docs/MULTIPLAYER.md). If you move or
rename a section, search the code for citations first.

## Overview

Switchboard has three parts.

- **The hub** (`hub/`) is one long-running Node process for one repo. It knows every
  session, lease, task and contract. It decides whether an edit may proceed, merges
  finished work behind a build gate, and serves the board.
- **The CLI** (`cli/`) is the `switchboard` command. A person uses it to set up a
  repo, enrol a clone, create tasks and check status.
- **The hooks** are one bundled file, `.switchboard/hook.mjs`, built from the CLI
  package and committed into the repo being coordinated. The coding agent runs it on
  every edit, prompt and turn. It does the git work on that machine and reports to
  the hub.

### One edit, from hook to landed merge

1. The agent starts. The SessionStart hook puts the clone on a session branch,
   `switchboard/<first 8 characters of the session id>`, registers the session with
   the hub, and starts a heartbeat.
2. The agent wants to edit `api/cart.ts`. The PreToolUse hook asks the hub. If nobody
   else holds the file, the hub creates a lease and allows the edit. If someone does,
   the ladder in §3 decides.
3. The edit lands on disk. The PostToolUse hook commits it to the session branch,
   tells the hub, and starts a detached process that pushes the branch to `origin`.
4. The agent finishes the task and calls the MCP tool `hub_release_scope` with
   `taskDone: true`.
5. The hub fetches the session branch into its own clone, squash-merges it onto
   `switchboard/live`, and runs the build and test commands.
6. If they pass, the hub pushes `switchboard/live`, marks the task done, frees the
   lease, and tells every session which files changed. If they fail, nothing lands.
   The author gets the output and keeps the lease.
7. At the end of their next turn, the other clones pull the new `switchboard/live`
   under their own session branches.

Merging `switchboard/live` to the base branch is a person's job. The hub never does it.

### Where to start reading

| To understand | Read |
| --- | --- |
| The decision on an edit | `hub/src/fastpath.ts`, then `preToolUse` in `hub/src/http/hooks.ts` |
| What the hub remembers | `hub/src/types.ts` (`HubState`), then `hub/src/state.ts` |
| How work lands | `hub/src/sync/engine.ts`, then `hub/src/sync/reap.ts` |
| What runs on an agent's machine | `cli/src/hookmain.ts`, one function per hook mode |
| How it is all wired | `hub/src/index.ts` |
| The behaviour from end to end | `hub/test/integration/full-loop.test.ts` |

Most source files open with a comment that explains why the file is the way it is.

## 1. Package layout

Two npm packages, each with its own lockfile. They share no code. The wire types are
kept in step by hand in `hub/src/types.ts` and `cli/src/wire.ts`.

```
hub/                    npm: switchboard-hub
  src/
    index.ts            commands: start, demo, up, report, operator, join-key;
                        `start` wires every subsystem, owns the timers, prints the banner
    config.ts           flags, then environment, then defaults; secrets files; repoKey
    types.ts            the domain model and the hook wire types
    state.ts            HubState and Store.mutate(): every write goes through here
    storage.ts          SQLite event log and snapshots (hub.db)
    wal.ts              JSONL event log, used when node:sqlite is missing
    fastpath.ts         the decision on one edit (§3)
    leases.ts           lease registry: grant, refresh, release, expire
    sessions.ts         registration, liveness, wind-down, retention
    tasks.ts            tasks, claims, dependencies
    routing.ts          which sessions hear about what
    notices.ts          notice queue, priority, 4,000-character budget
    messages.ts         text sent to agents (*-strings.ts and strings.ts are the rest)
    maps.ts             keyed collections without a prototype, for ids from outside
    private-files.ts    creates the data directory 0700 and its files 0600
    sanitize.ts         strips control and invisible characters from outside text
    denials.ts          denial records and the verdicts attached to them (§13)
    latency.ts          fast-path timing (§13)
    progress.ts         inferred progress notices for the board (§13)
    clones.ts           enrolment: join key, clone tokens, rate limit
    upgrade.ts          one-time exchange of a pre-enrolment token
    identity.ts         per-session MCP keys (§5b)
    operators.ts        operator tokens
    ops.ts              operator actions: force-release, cancel task
    prompts.ts          operator prompts: queue, delivery, resume hand-off, cancel
    resumers.ts         which clones have a resident resumer
    transcripts.ts      per-session conversation rings, in memory only
    conductor.ts        optional: offers open tasks to idle sessions
    webhook.ts          optional: posts room events to a URL
    report.ts           `report`: a digest computed from the event log
    demo.ts             `demo`: a throwaway repo, hub and clones
    up.ts               `up`: a hub for the repo in the current directory
    demolib.ts          shared by demo.ts and up.ts
    mcp.ts              the 12 hub_* tools over Streamable HTTP
    contracts/          parser.ts    derived contract registry: a regex scan for routes,
                                     exported types, component props and env vars
                        registry.ts  merges a fresh parse with open negotiations
                        lifecycle.ts proposed, agreed, implemented; settling; drift
    sync/               engine.ts    one sync attempt, start to finish (§6)
                        git.ts       every git call in the hub's own clone
                        buildgate.ts build and test runs
                        reap.ts      lands work left behind by ended sessions
                        revert.ts    reverts one landed task
                        divergence.ts commits behind live, per session
                        refs.ts      shape checks on branch names and commit ids
                        lock.ts      the mutex around the hub's clone
    slowpath/           queue.ts and one file per background job (§8)
    model/              provider.ts picks a model provider; ask.ts calls it and never throws
    http/               server.ts    routing, body limits, the clone gate
                        hooks.ts     the handlers behind /v1/hooks/*
                        clone-gate.ts who a clone token belongs to
                        tiers.ts     view and control tiers for people
                        capability.ts constant-time key comparison
                        board.ts     board files, snapshot stream, board actions
                        replay.ts    the board as of an earlier moment
  board/src/            the board, a React app (§9); board/dist/ is committed
  scripts/              build.mjs, build-board.mjs, denial-report.mjs,
                        contention-lab.mjs, e2e-live.mjs
  test/                 unit suites; test/integration/ is the full loop
cli/                    npm: switchboard-agent, command: switchboard
  src/
    index.ts            commands: init, join, task, profile, status, serve, watch, run,
                        reset, uninstall
    init.ts             writes and removes the files a repo needs (§5)
    enroll.ts           `join`: trades the join key for a clone token
    auth.ts             which token a request carries; stores upgraded tokens
    hookmain.ts         every hook mode; builds to dist/hook.mjs
    l1.ts               the local lease check used when the hub does not answer
    transcript.ts       projects a transcript into the turns that may leave the machine
    serve.ts            `serve`: the resident resumer
    watch.ts, run.ts    sessions for agents with no hooks; watchcore.ts is shared
    harness/            config writers for Codex, Cursor, Gemini CLI and OpenCode,
                        plus AGENTS.md (§5)
    settings.ts         .claude/settings.json; mcpjson.ts, claudemd.ts do the others
    files.ts            paths and types of everything under .switchboard/
    git.ts, hub.ts, pid.ts   wrappers that report failure instead of throwing
    hubdir.ts, board.ts      find the hub's key files; `status --sessions`
    reset.ts            `reset`: clears this clone's local state
    strings.ts          text shown to agents and people
    wire.ts             the wire types, mirrored from the hub
  dist/                 committed bundles: switchboard.mjs and hook.mjs
scripts/                demo.mjs, report.mjs, bench-hooks.mjs
web/                    the website, static files
docs/                   guides and design documents
```

`cli/dist/` and `hub/board/dist/` are committed so that a fresh clone works without a
build. CI fails if they do not match their source. The hub has no runtime
dependencies: its libraries are bundled at build time.

## 2. Process model

One hub process serves one repo. Serving many teams from one hub is out of scope, and
[docs/SAAS_UPGRADE.md](docs/SAAS_UPGRADE.md) describes what it would take. The hub owns
five things.

**State in memory.** `HubState` is the authority. Every write goes through
`Store.mutate(kind, payload)`, which applies a deterministic change, increments `rev`,
and records the event. IDs and timestamps are passed in, never created inside a
mutation, so replaying the log rebuilds the same state.

**An event log.** Events go to `hub.db` (SQLite) in the data directory, with a snapshot
every 1,000 revisions and one more at a clean shutdown. Only the newest snapshot is
kept. Events are never deleted, because the report, the replay view and the denial
measurements are all computed from them. At startup the hub loads the snapshot and
replays what follows. On a runtime without `node:sqlite` it writes `wal.jsonl` instead,
and an old `wal.jsonl` is imported once.

**Its own clone** of the repo, used for merges, build gates, reverts and contract
parsing. Nobody edits in it. One mutex (`sync/lock.ts`) serialises every operation that
writes to it, so the gate always tests the exact tree that is about to be pushed. Git
runs without prompts, so a missing credential is an error and not a hang. A local git
call gets 20 seconds, a merge 60 seconds and a network call 5 minutes. All three can be
changed (`--git-timeout-ms`, `--git-merge-timeout-ms`, `--git-network-timeout-ms`).

**Timers.**

| Every | Does |
| --- | --- |
| 5 s | publishes fast-path timings, expires leases, walks session liveness, runs the reaper (§6), settles unanswered resume cancels, and prunes sessions and leases that ended over 30 minutes ago |
| 1 s | closes contract settling windows |
| 30 s | refreshes how far each session is behind `switchboard/live` |

Pruning exists because nothing else shrinks. Without it, every departed session would
ride every board frame forever. Tasks are kept on purpose. A session that still holds a
lease or an in-progress task is not pruned.

**A data directory**, by default `~/.switchboard-hub/<repoKey>/`. `repoKey` is the repo
name plus 8 hex characters of a hash of the remote URL, so two remotes that end in the
same name do not collide. It holds the event log, the clone (`repo/`), and the secrets:
`board.key`, `join.key`, `session.key`, `operators.json` and `enrolments.json`. The last
two hold hashes, not tokens. The directory is mode 0700 and the files in it 0600.

### Two speeds

The **fast path** decides whether an edit may proceed. It reads and writes maps in
memory. It does no disk, network, git or model work. The **slow path** is a queue of
background jobs that may call a model. Its results become notices, delivered on a later
hook of the session they concern. A slow-path job never delays a hook response.

### Latency honesty

The design target of "under 50 ms" is the hub's own processing time for one decision.
It is not what an agent waits for. An agent also pays for starting a Node process and
for the round trip to the hub, and after the edit for the commit. The hub measures its
part and reports it on `/healthz` and the board (§13). `node scripts/bench-hooks.mjs`
measures the whole cost per hook on your machine.

## 3. Fast path: the PreToolUse decision

`decidePreToolUse` in `hub/src/fastpath.ts` is synchronous and touches only memory. For
each path the tool would change, in order:

1. **The session is unknown.** Allow, and put a warning in the activity feed. This
   happens when SessionStart never reached the hub.
2. **Nobody else holds the path.** Create or refresh this session's lease and allow.
   Leases last 10 minutes and are refreshed by each edit.
3. **A session from the same clone holds it.** Hand the lease over and allow. A working
   tree cannot conflict with itself.
4. **The two tasks are coupled.** Defer. Tasks are coupled when one depends on the
   other, or when one's suggested paths define a contract that the other's consume. The
   edit is recorded behind the lease, and the session gets a `sequencing` notice when
   the lease frees.
5. **The hub runs with `--leases strict`.** Deny.
6. **There is evidence that the overlap is harmful.** Deny. Evidence is either an
   `incompatible` verdict from the adjudicator for this session on this lease, or a real
   merge conflict on this path in the last 30 minutes.
7. **Otherwise** (`--leases advisory`, the default). Allow. The overlap is recorded on
   the holder's lease and both sessions are told once. The first overlap of a pair also
   queues an adjudication, and its verdict can trigger step 6 next time.

**Why allowing an overlap is the default.** Each clone has its own working tree and
branch, so two people editing one file overwrite nothing until merge time, and the merge
is gated. In three live trials every edit that a strict hub refused would have merged
cleanly, and refusing cost about four times as much in time and money.
[docs/DENIALS.md](docs/DENIALS.md) has the numbers. A hub with no model provider never
gets verdicts, so its only denials in advisory mode come from merge conflicts.

**A denial has to be useful.** The reason names who holds the path, on which machine,
until when and for what purpose. In strict mode it also lists free sibling files and
open tasks. The agent can then change its plan without asking a person.

**Defer reaches the agent as a deny.** Claude Code has no "queue this edit" answer
(§3b). The hub sends a deny whose reason states the ordering, and keeps `defer` as a
separate decision internally.

**What is not gated.** Shell commands are not checked before they run, because which
files a command will change cannot be known cheaply. After a Bash call the hook commits
whatever changed. The hub then grants leases on those paths, or records an overlap, tells
both sides and queues adjudication if someone else holds them. Renames and deletes count
as edits to both the old and the new path.

**Other agents.** The hub knows four edit tools: `Edit`, `Write`, `MultiEdit` and
`NotebookEdit`. `cli/src/harness/tooluse.ts` translates the edit tools of Codex CLI,
Gemini CLI and OpenCode to those before asking. A patch that touches several files is
checked file by file, and one refusal refuses the whole patch. Cursor has no hook before a
file edit in our adapter, so its edits are recorded afterwards.

## 3b. Verified platform facts that shape the hook design

These are facts about Claude Code, checked against its documentation in July 2026 and
against live sessions. The design depends on them. If one stops being true, something
here breaks.

- **A hook that fails does not block.** A timeout, a crash or an answer that does not
  parse lets the tool call proceed. Fail-open is platform behaviour, and it is also what
  we want (spec §21). The platform's default hook timeout is 600 seconds, so every hook
  sets its own.
- **A `deny` blocks in every permission mode**, including
  `--dangerously-skip-permissions`.
- **`permissionDecision: "defer"` does not mean "queue this edit".** It is a mechanism
  for programs that wrap `claude -p`. This is why our defer is sent as a deny.
- **PostToolUse cannot block an edit.** The edit has already happened. The hook keeps the
  local commit inline and does all network git in a detached process.
- **`additionalContext` works on every event we use.** It is how notices reach an agent.
- **Project hooks and project MCP servers need one trust dialog per workspace.** Until a
  person accepts it, Claude Code prompts for each `hub_*` call.
- **The MCP server list is read before any hook runs.** §5b is about the consequences.

**Identity.** The files `init` commits carry no secrets. A clone proves who it is with a
clone token, minted by `switchboard join` and kept in gitignored files. Every
`/v1/hooks/*` request must carry it. The hub takes the clone's identity from the token
and never from a field in the request body. A clone that has not joined is ungated and
invisible, not blocked. [docs/AUTH.md](docs/AUTH.md) has the full model.

**Liveness.** Hook traffic keeps a session alive. A detached heartbeat process, one per
clone, beats every 20 seconds to cover the time an agent spends thinking. A session is
`idle` after 45 seconds of silence, `stale` after 90 seconds, and `gone` after 5 minutes.
At `stale`, sessions that depend on it are told. At `gone`, its leases free and its task
returns to the pool. The heartbeat stops when the agent's process does.

## 4. Hub HTTP surface

This table is the reference for every route. The credentials are explained in
[docs/AUTH.md](docs/AUTH.md).

- **none**: open.
- **board key**: `?k=<key>`. Lets a person view.
- **operator**: `?op=<token>`, or `Authorization: Bearer <token>`. If both are sent,
  `?op=` is used.
- **clone**: `Authorization: Bearer <clone token>`. A header only, never a query string.

| Method | Path | Credential | Purpose |
| --- | --- | --- | --- |
| any | `/healthz` | none | Readiness and live counters |
| GET, HEAD | `/board`, `/board/`, `/board/app.js`, `/board/board.css` | none | The board's files. They hold no data |
| GET | `/v1/board/stream` | board key | SSE: a full snapshot on connect, then one per change, at most every 250 ms |
| POST | `/v1/board/actions` | board key; `revert` needs operator | `resync`, `note`, `revert` |
| GET | `/v1/board/replay?at=` | operator | The board as of a moment. Without `at`, only the time range |
| GET | `/v1/ops/whoami` | operator | The operator's name |
| POST | `/v1/ops` | operator | `force_release` and `cancel_task`. Both need a reason |
| POST | `/v1/ops/prompt` | operator | Queue a prompt for a session |
| POST | `/v1/ops/resume/cancel` | operator | Stop a running resume |
| POST | `/v1/control/conductor` | operator | Pause or resume the conductor |
| GET | `/v1/sessions/:id/transcript` | operator | The recent conversation |
| GET | `/v1/sessions/:id/stream?after=` | operator | SSE: new conversation turns |
| GET | `/v1/enrolments` | operator | List enrolled clones |
| POST | `/v1/enrolments/revoke` | operator | Revoke a clone and wind down its sessions |
| POST | `/v1/enroll` | join key, in the body | Trade the join key for a clone token. Rate limited |
| POST | `/v1/hooks/session-start` | clone | Register a session. Returns the board as text, plus the lease snapshot |
| POST | `/v1/hooks/pre-tool-use` | clone | The fast path (§3) |
| POST | `/v1/hooks/post-tool-use` | clone | Report a commit, its paths and an exit code |
| POST | `/v1/hooks/user-prompt-submit` | clone | Record what the person asked for |
| POST | `/v1/hooks/stop` | clone | End of a turn: pull advice, notices, a queued prompt |
| POST | `/v1/hooks/heartbeat` | clone | Keep the session alive |
| POST | `/v1/hooks/session-end` | clone | End the session |
| POST | `/v1/hooks/transcript` | clone | Add conversation turns |
| POST | `/v1/hooks/resumer` | clone | Poll of the resident resumer |
| POST | `/v1/tasks` | clone | Create a task |
| POST | `/v1/profile` | clone | Store a person's profile |
| all | `/v1/mcp` | clone, or session id and session key | The 12 `hub_*` tools (§5b) |

Rules that apply across the table:

- A clone request with no valid token gets 401. One that names a session belonging to
  another clone gets 403. Either way no handler runs and nothing is recorded.
- `/v1/mcp` never answers 401. A refusal comes back as a tool result the agent can read.
- POSTs outside `/v1/hooks/` must be `application/json`, or they get 415. A browser
  cannot send that to another origin without a preflight, and the hub answers none.
  Hook requests are exempt because they need an `Authorization` header, which has the
  same effect.
- A route whose feature is off answers 404, such as replay with `--replay off`.
- Bodies are capped at 1 MB, and at 64 KB on `/v1/board/actions`. A larger one is refused.
- A hook body that gives two different session ids, or an id that is not a plain string, gets
  400.

`GET /healthz` returns `ok`, `clone`, `liveBranch`, `sessions`, `rev`,
`fastPath {count, total, p50, p95, max}`, `buildGate {configured, commands}`,
`model {provider, keyOk}`, `reap {landed, held, nothing, unfinished}`, `leases`,
`conductor`, `replay` and `webhook {configured, delivered, failed}`. `ok` is true only
when the clone and the live branch are both ready, so it reports readiness and not just a
running process. It reads cached values and never runs git.

**Operator actions are not MCP tools.** An agent that could force-release a lease could
take a file from a peer, and preventing that is what the lease registry is for.

**Startup refuses to look healthy when it is not.** If the repo cannot be cloned, or the
live branch cannot be created, the hub prints the reason and exits. Otherwise the banner
prints the board link for this machine and for each LAN address (or for `--public-url`),
the build gate, the lease mode and the model provider.

## 5. Agent-side installation (`switchboard init`)

One person runs `switchboard init --hub <url>` once per repo and commits the result. It
merges into existing files and leaves other entries alone.

1. `.claude/settings.json`: one `command` hook per event, all running
   `.switchboard/hook.mjs`. It also pre-approves the MCP server below.
2. `.switchboard/hook.mjs`: the hook bundle.
3. `.switchboard/config.json`: hub URL, repo key, branch names, build and test commands,
   and a few switches. No secrets.
4. `.mcp.json`: the hub as a project MCP server (§5b).
5. `CLAUDE.md`: a marked section that tells agents when to claim and when to release. It
   matters, because the hub cannot know a task is finished until the agent says so.
6. `.gitignore`: five entries for per-clone files: `.switchboard/local.json`,
   `.switchboard/*.pid`, `.switchboard/cache.json`, `.switchboard/transcript.lock` and
   `.claude/settings.local.json`.

`init` then enrols this clone if it can find the join key. Everyone else runs
`switchboard join` in their own clone.

### The hooks

| Event | Timeout | What it does |
| --- | --- | --- |
| PreToolUse | 5 s | Asks the hub. If the hub does not answer, uses the local snapshot |
| PostToolUse | 8 s | Commits the change, reports it, starts the push in the background |
| UserPromptSubmit | 5 s | Records the prompt as the session's intent |
| SessionStart | 10 s | Sets up the clone and registers the session |
| Stop | 8 s | Pulls `switchboard/live` if advised, and delivers a queued prompt |
| SessionEnd | 5 s | Ends the session and stops the heartbeat |

PreToolUse and PostToolUse match `Edit|Write|MultiEdit|NotebookEdit|Bash`.

Inside PreToolUse, the call to the hub is limited to 2 seconds. If the hub answers, its
answer is final. If it does not, or refuses the token, the hook checks the last lease
snapshot it saved, and only if that is under 90 seconds old. The snapshot can deny. It
can never grant. A git pre-commit guard makes the same check on a person's own commits.

SessionStart does the per-clone work: it creates `local.json`, moves a clone that is on
the base branch or a detached HEAD onto a session branch, installs the pre-commit guard,
and starts the heartbeat. In an enrolled clone it also starts the resident resumer
([docs/MULTIPLAYER.md](docs/MULTIPLAYER.md) §7).

**One session per clone at a time.** Two agents in one working tree cannot be on two git
branches. To run two agents, make two clones.

### Other agents

`switchboard init --for codex,cursor,gemini,opencode` also writes those agents' own
config files and an `AGENTS.md`. [docs/HARNESSES.md](docs/HARNESSES.md) explains how to
add another. These decisions hold the design together:

- **Adapters translate, and the wire is one dialect.** The hub answers every hook in
  Claude Code's response shape, whoever is asking. The hook bundle converts that at the
  last step before printing. A response the agent cannot parse is dropped and never
  guessed at, because printing something unparseable is worse than staying silent.
- **Being steerable is a declared capability.** A session says at registration whether it
  can receive a prompt (`promptChannel`). The hub refuses to queue a prompt for one that
  cannot, and says why. Gemini CLI sessions declare false, because Gemini has no way to
  inject text at the end of a turn. If the field is missing, only Claude Code sessions
  count as steerable, so old logs replay to the same result.
- **Only Claude Code sessions have transcripts and resumes.** When another agent starts
  in a clone, the saved transcript pointer is cleared, so an old Claude conversation
  cannot be sent under the new session's name.

For an agent with no hooks there are `switchboard run -- <command>` and
`switchboard watch`. Both register a session through the same authenticated routes, commit
what changes, and print what the room is doing. They cannot stop an edit and do not claim
to. One rule is worth knowing: **a second committer's history is its own.** If the agent
makes its own commits, they are reported and never rewritten. They are reported only when
HEAD moved forward from the last commit seen. After a rebase or a reset, the watcher
starts again from the new HEAD and claims nothing. Crediting a session with work it did
not do is worse than one quiet interval.

## 5b. The first-session MCP problem, and how it is closed

Claude Code reads its MCP server list before any hook runs. A server registered by the
SessionStart hook would therefore be missing from the first session in a new clone. That
is the session that claims a task and releases it, and without those calls its work waits
until the session ends.

So the server is declared in a committed `.mcp.json`. A committed file cannot hold a
secret, so it holds a template: `Authorization: Bearer ${SWITCHBOARD_CLONE_TOKEN:-}`.
`switchboard join` puts the real token in the gitignored `.claude/settings.local.json`,
where Claude Code finds it. The `:-` matters: without a default, an unset variable makes
Claude Code skip the server.

A clone that has not joined sends an empty token. Its session identifies itself with two
arguments that every `hub_*` tool accepts, `sessionId` and `sessionKey`. An id alone is
not enough. It is a name, the board shows it to everyone, and with it a caller could
release someone else's task and merge their branch. The key is what a caller must
possess:

```
sessionKey = HMAC(session.key, sessionId : epoch : fingerprint of the clone's token)
```

The hub states the key once per session start, in the text it returns to a request that
presented that clone's token. The epoch goes up when a session ends, so an old key stops
working. The key sits in one agent's context. Anyone who can read that context can act as
that session until it ends. Someone who can only reach the port cannot.

A valid token always wins over the arguments. The hub also still reads a `?t=<token>`
query, for clones set up before the header existed.

What none of this proves is which person is calling. A clone token says which checkout.
[docs/SAAS_UPGRADE.md](docs/SAAS_UPGRADE.md) §3 covers per-user identity.

## 6. Sync layer: git with `origin` as the meeting point

**Session branches.** Each edit becomes a commit on the session's branch, with the
message `[switchboard] session=<id> <tool>: <path>`, or `... Bash: <n> files` after a
shell command. A detached process then pushes the branch. It pushes only branches named
`switchboard/*`. The hub reads the work from `origin` and never connects to an agent's
machine.

**A sync** starts in one of three ways: the agent releases its scope with
`taskDone: true`, the agent claims a new task while one is in progress, or the reaper
runs. `hub_resync` does not merge. It advises this clone to pull and returns a summary of
what changed. The steps (`sync/engine.ts`):

1. Fetch. If `origin` does not have the last commit the session reported, wait a second
   and fetch again, twice at most. If it is still missing, stop. Merging then would mark
   a task done without its last edits.
2. Squash-merge the session branch onto `switchboard/live` in the hub's clone.
3. Run the build and test commands from `--build` and `--test`. A failure or a timeout
   gets one retry.
4. If the gate passes, push. Mark the task done, free the lease, tell every session, and
   queue the follow-up jobs in §8.
5. If it fails, nothing is pushed. The task and the lease stay with the author, who gets
   the output.
6. If the merge conflicts, nothing is pushed. The files are named to the author, and the
   conflict counts as evidence in §3 for the next 30 minutes.

A hub with neither `--build` nor `--test` still merges. It records the result as
`ungated` and the build status as unknown. It never calls an untested merge green.

**The reaper** (`sync/reap.ts`) lands work whose session ended without releasing it. It
runs on the 5-second timer. After a clean SessionEnd it acts within seconds, unless
`--land-on-session-end off` is set. After a crash it waits 10 minutes. It uses the same
merge, gate and mutex as any other sync. It leaves the branch alone if a new session has
started in that clone, because that session inherits the work. It never marks a task done:
a session ending is not a claim that the task is finished. If the gate fails or the merge
conflicts, nothing lands, and the room is told where the work is. If `origin` cannot be
reached, it retries with growing delays.

**Pulling.** Hook responses say when a clone is behind. The pull itself happens only in
the Stop hook, never in the middle of a turn. If the tree is clean and everything on the
branch has already landed, the clone resets to `switchboard/live`. Otherwise it rebases.
If the rebase fails it is aborted, the board shows it, and the next turn tries again.

**Revert.** A landed task is one squash commit, so undoing it is one revert commit,
through the same gate. The task returns to the pool. An agent can revert only its own
session's task. An operator can revert any task.

**First run.** `switchboard-hub start` clones the repo, creates `switchboard/live` from
the base branch if it does not exist, pushes it, and parses contracts. A contract's
consumers are the files that import its defining file directly. If a file imports through
an `index.ts` that re-exports, the `index.ts` is the recorded consumer.

**Credentials.** The hub needs push access to `switchboard/live` only: a fine-grained
deploy token or the operator's own credentials on the hub machine. If the remote URL
contains a token, it is stripped from everything the board receives.

## 7. Data model

`hub/src/types.ts` is the reference. It began as Part VII of the spec. These additions
matter most when you compare the two:

- `Session`: `cloneId`, `promptChannel`, `keyBinding`, and in `sync` the `baseSha` and
  `syncedTip` that a safe pull needs.
- `ScopeLease`: `deferredEdits`, and `overlaps` with the verdict on each.
- `Task`: `summary`, and `liveSha`, the commit a revert undoes.
- `SyncEvent`: `ungated` as a result, `sha`, and `sourceTip`, which is how the hub knows
  a branch has already landed.
- `HubState`: `prompts`, `denials`, `pathHeat` (recent merge conflicts by path),
  `conductor`, `dispatches`, `caches`, and `dropped`, which records what the capped logs
  have let go.
- `machineTokens` is legacy. Nothing writes it. It stays so that old logs still replay.

Logs held in memory are capped: 500 activity entries, 800 notices, 500 sync events, 200
prompts, 500 denials. The event log keeps all of them.

Three things are deliberately not in `HubState`: transcripts, the resumer registry, and
clone and operator tokens. The first two are short-lived. The third is secret, and
everything in `HubState` is written to the event log.

## 8. Slow-path intelligence and the model layer

The model is optional. `model/provider.ts` picks the first that applies:

1. `ANTHROPIC_API_KEY`: Anthropic. `claude-sonnet-5` by default, and
   `claude-haiku-4-5-20251001` for summaries. Override with `SWITCHBOARD_MODEL` and
   `SWITCHBOARD_MODEL_SMALL`.
2. `SWITCHBOARD_OPENAI_API_KEY`: any OpenAI-compatible endpoint. It needs
   `SWITCHBOARD_OPENAI_MODEL`, and `SWITCHBOARD_OPENAI_BASE_URL` defaults to OpenAI. The
   older names `HQ_API_KEY` and `NVIDIA_API_KEY` still work and default to NVIDIA's API.
   [docs/OPERATIONS.md](docs/OPERATIONS.md) lists every setting.
3. Neither: no model.

Keys come from the environment or from a gitignored `.env` file. At startup the hub tests
the key and `/healthz` reports the result, because a dead key otherwise looks the same as
a quiet model. Calls time out after 20 seconds (`SWITCHBOARD_MODEL_TIMEOUT_MS`) and the
SDK's own retries are off. `ask()` never throws. Jobs run one at a time.

| Job | Runs after | Without a model |
| --- | --- | --- |
| Adjudication | the first overlap of a pair, or a denial | Skipped. No verdicts |
| Semantic conflicts | a turn ends, or a lease gains a path | Skipped. Keyword guessing would raise false alarms |
| Integration check | a merge lands | Skipped |
| Stale context | a merge or a revert lands | Contract graph only, without fuzzy matching |
| Handoff packet | a task lands | A template from files and contracts |
| Compaction | more than 4 notices wait for one session | Skipped. The budget in §10 still holds |
| Profile parsing | `switchboard profile` | An empty profile with the raw text |

Results of the first three are cached by a hash of their inputs, so an unchanged
situation is never paid for twice.

### Optional features built on the same parts

- **The conductor** (`--conductor on`) offers an open, unblocked task to a session that
  ends a turn with nothing in flight. It sends the offer through the operator prompt
  channel, as the sender `conductor`. That gives it delivery, attribution and refusals
  for free, and means it is a suggestion and not a second control system. A person's
  prompt goes first. A pause survives a restart. No person can register as an operator
  named `conductor`.
- **The webhook** (`--webhook <url>`) watches the event stream and never takes part. It
  sends only what is on an allow-list: a task done, a merge landed, a failed gate, a
  denied edit, a proposed contract, and reaped work landing. Prompts and transcripts are
  not on the list. Each delivery gets 3 seconds and no retry.
- **Replay** (`--replay`, on by default) rebuilds the board as of any moment from the
  event log, through the same filter as the live board. It needs an operator token,
  because the log holds the text of every prompt operators sent.

## 9. Board and access: token link, no login

The hub prints `http://<host>:<port>/board#k=<board key>`. The key is in the part of the
URL that browsers do not send, so loading the page does not put it in a server log. The
page then uses it as `?k=` on its own requests. There are no user accounts. An operator
adds `&op=<token>` to see conversations and send prompts
([docs/MULTIPLAYER.md](docs/MULTIPLAYER.md) §1).

**The board is a graph.** The spec drew one lane per session. Lanes show who is busy. The
useful question is what is coupled to what: a dependency, a contract under negotiation, a
file two people want. Those are edges, and lanes have nowhere to draw one.

- **Nodes** are sessions, tasks, contracts and leased paths. Shape shows the kind, and a
  short word shows the state. State is never shown by colour alone.
- **Edges** are claims, dependencies, held paths, contract definitions and uses, and
  conflicts. A conflict edge lasts 25 seconds, so the map shows a collision as it happens
  and not as a scar.
- **Deriving the graph is pure.** `board/src/graph.ts` turns a snapshot and a clock into
  nodes and edges, with no React, DOM or global time, so it can be tested without a
  browser.
- **A settled board uses no CPU for layout.** `physics.ts` stops asking for animation
  frames once the nodes stop moving.
- **Labels stay readable.** They are placed in screen space at a fixed size, and
  `labels.ts` never draws one over a node.
- **Panels float over the map**: activity, notifications, contracts, a legend, and the
  session drawer. Below 1,400 pixels wide they start closed. A denial, a semantic conflict
  or a contract proposal takes over a large part of the screen for 3 seconds.

Everything the board receives passes through `sanitizeForBoard`, which removes tokens, the
remote URL, key bindings and caches. The text of operator
prompts and of what each session was asked to do is blanked unless the connection has a
valid operator token.

## 10. Notices

There are 14 kinds of notice (`NOTICE_KINDS` in `types.ts`), and `notices.ts` holds their
priority order. A hook response carries at most 4,000 characters of them. Notices are
added by priority and dropped whole, never cut in the middle. Those that do not fit stay
queued, and one line says how many. `hub_get_notices` returns everything.

In the middle of a task only blocking and warning notices are delivered. Information waits
for the end of the turn, because each notice that arrives mid-task costs the agent a round
of thinking.

A newer notice replaces an undelivered one of the same kind, session and contract. For
notes, findings and help requests the text must match too, because two different notes
are not duplicates.

**Text sent to agents states facts. It does not give orders.** An instruction from an
unknown source looks like prompt injection, and an agent will show it to its person
instead of acting on it. A denial has to read as a fact to plan around. A unit test scans
the text modules for commands, "please" and the second person.

## 11. Testing strategy

| Suite | Run it with | Needs |
| --- | --- | --- |
| Hub unit | `cd hub && npm test` | nothing |
| Hub integration | `cd hub && npm run test:integration` | nothing |
| CLI | `cd cli && npm test` | nothing |
| Board drawer, in a browser | `cd hub && npm run test:drawer` | Playwright |
| Two real agents | `cd hub && node scripts/e2e-live.mjs` | a signed-in Claude Code. Uses your account |

The hub unit suites are in `hub/test/*.test.ts` and `hub/board/test/*.test.ts`, one file
per subsystem. The integration suite starts a real hub against a local bare repo and
drives the real HTTP routes and MCP tools with scripted agents. The CLI suite builds the
bundles first and tests those, because they are what users run. None of these need the
network, a model or an agent.

CI runs the formatter, both type checks, the first three suites and the builds. It then
checks that the committed bundles match their source.

## 13. Instrumentation

(There is no §12. It listed code removed before the first release.)

**Fast-path latency** (`latency.ts`). Each decision writes one number into a fixed ring of
512. Percentiles are computed only when read. The 5-second timer copies them into the
state only if new decisions were made, so an idle hub stays idle. They are not written to
the event log, because a measurement is not state to replay.

**Denials** (`denials.ts`). Each denial is recorded with both sides' intent. When the
adjudicator later judges the pair, its verdict is attached. A `co_located` verdict marks
an edit that would have been safe. `cd hub && node scripts/denial-report.mjs` computes the
rate from an event log. Defers are not counted. This measurement is why `advisory` is the
default.

**Progress** (`progress.ts`). Task progress is inferred from edits and build results.
Agents are never asked for it. It goes to the board only, so it can never use up an
agent's notice budget. The limit is one notice per 30 seconds for each task.
