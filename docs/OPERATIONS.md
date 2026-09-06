# Switchboard operations runbook

## Where the code comes from

**Both packages are on npm** — `switchboard-hub` (the hub, bin
`switchboard-hub`) and `switchboard-agent` (the agent-side CLI, bin
`switchboard`), published 2026-08-16 at 2.0.0. `npx switchboard-hub` works;
`npx switchboard` never will — that name has been taken on npm since 2011 by an
unrelated package, as has `switchboard-cli`, which is why the CLI package is
`switchboard-agent` while its **command** stays `switchboard`. Clone + build
remains the contributor's install (and `npm link` puts the bins on PATH); the
from-source command lines below all still work. See
[Publishing](#publishing) for the release mechanics.

## Running the hub

```bash
cd hub && npm install
npx tsx src/index.ts start --repo <git-url-or-path> [flags]
# or: npm run build && node dist/switchboard-hub.mjs start --repo <...>
# or straight from npm: npx switchboard-hub start --repo <...>
```

### Making `switchboard-hub` a real command (one time, hub machine only)

The hub's own subcommands — `join-key`, which prints the secret every teammate's
checkout needs, and `operator add`, which mints the token for driving sessions
from the board — are documented as `switchboard-hub <sub>`. That name is the
package's bin, and its target `hub/dist/` is **gitignored**, so in a fresh clone
the bin does not exist and `switchboard-hub` is `command not found`. Building is
what creates it; linking is what puts it on PATH:

```bash
cd <switchboard>/hub && npm install && npm run build && npm link
switchboard-hub join-key --repo <the same --repo the hub runs>
```

Skipping this is fine — nothing requires the bin. Every subcommand also runs
straight from source, and **the hub's startup banner prints the exact form that
works on the machine it is running on**, data dir included:

```bash
cd <switchboard>/hub && npx tsx src/index.ts join-key --data-dir ~/.switchboard-hub/<repoKey>
```

Pass `--repo` or `--data-dir` whenever more than one hub has ever run on the
machine: with neither, the subcommands scan `~/.switchboard-hub` and refuse when
the answer is ambiguous rather than guessing which team's keys to print.

| Flag | Env | Default | Meaning |
| --- | --- | --- | --- |
| `--repo` | `SWITCHBOARD_REPO` | (required) | Git remote **or local path** of the team repo the hub coordinates |
| `--base` | — | `main` | Branch `switchboard/live` is created from |
| `--live` | — | `switchboard/live` | The always-green shared branch |
| `--port` | `SWITCHBOARD_PORT` | `7420` | HTTP port (hooks, MCP, board, ops) |
| `--build` / `--test` | `SWITCHBOARD_BUILD_CMD` / `SWITCHBOARD_TEST_CMD` | none | Build-gate commands run in the hub's clone at every sync. **Both default to none, which is a hub with no gate** — see below |
| `--gate-timeout-ms` | — | `300000` | Per-gate timeout; one automatic retry on a red exit **or** a timeout, then red |
| `--leases` | `SWITCHBOARD_LEASES` | `advisory` | Lease enforcement mode — the escalation ladder, see below. Only the literal value `strict` opts in; anything else (a typo included) resolves to `advisory` (`config.ts loadConfig`), and the banner states the resolved mode |
| `--auto-agree` | `SWITCHBOARD_AUTO_AGREE` | `on` | `on`: a contract proposal whose only change is added **optional** members settles the moment it opens, with one notice to consumers (`contracts/lifecycle.ts`). Required additions, retypes, removals, and anything the member parser cannot split with confidence keep the full settling window either way. `off`: every proposal gets the window |
| `--land-on-session-end` | `SWITCHBOARD_LAND_ON_SESSION_END` | `on` | `on`: a clean SessionEnd with unmerged pushed work triggers the reaper's gated landing after a short grace (~15s with the 5s sweep) instead of the 10-minute timed window; a successor session registering in the same clone inherits instead, and the clone's grace is measured from its latest SessionEnd (`sync/reap.ts`). `off`: only the timed window lands abandoned work |
| `--data-dir` | `SWITCHBOARD_DATA_DIR` | `~/.switchboard-hub/<repoKey>` | WAL, board key, hub-side clone |
| `--public-url` | `SWITCHBOARD_PUBLIC_URL` | none | The full http(s) base teammates actually reach this hub at — a Tailscale MagicDNS name, a reverse proxy, a tunnel. Changes what the banner **prints** (the board link and the `switchboard init --hub` line state this base instead of a LAN guess); nothing about binding or routing changes. See [Remote teams](#remote-teams-beyond-the-lan) |
| `--conductor` | `SWITCHBOARD_CONDUCTOR` | off | `on`: the hub dispatches open, unblocked tasks to sessions that reach a turn boundary with nothing in flight, over the same queued-prompt channel operators use. Only the literal `on` opts in. See [The conductor](#the-conductor---conductor-on) |
| `--replay` | `SWITCHBOARD_REPLAY` | on | The board's control-tier replay endpoint. `off` removes the route. Needs the SQLite event log — a JSONL-fallback runtime reports `replay: off` on /healthz either way |
| `--webhook` | `SWITCHBOARD_WEBHOOK` | none | Full http(s) URL. When set, the hub POSTs small factual texts on room events (merge landed, gate red, task done, contract proposed, denial, reaper landing). Slack shape `{text}`; Discord hosts get `{content}`. Absent = off |

### The lease escalation ladder (`--leases`)

**`advisory` (the default) changes what a collision means.** A cross-clone edit
to a path another session holds is *allowed*: it lands on the editor's own
session branch, the editor is recorded on the holder's lease (the overlaps
ledger), each party is told the facts once in one line, and the first overlap of
each (lease, session) pair enqueues the same slow-path adjudication job a denial
does (`fastpath.ts decidePreToolUse`). A deny then needs recorded evidence, and
the denial message cites it (`messages.ts escalatedDenialReason`):

- an `incompatible` adjudication verdict on this exact pair, or
- a real merge conflict on the path within the last 30 minutes (`HEAT_TTL_MS`;
  `sync/engine.ts` records the conflict time per file as `pathHeat` when a
  squash-merge onto the live branch conflicts — the merge itself lands nothing
  and the work stays on the session branch).

A `co_located` verdict blocks nothing, ever. On a hub with **no model provider**,
no verdict ever arrives — the adjudication job degrades to its deterministic
fallback — so the only advisory-mode denials such a hub can produce are
merge-conflict-backed ones.

**`strict` preserves the pre-ladder behavior:** every cross-clone edit to a held
path is denied pre-emptively with the §16 facts, whether or not any evidence
exists. Bash-driven writes, which are attributed after the fact rather than
pre-gated, feed the same overlaps ledger via the retro-grant path, so a pair
that only ever collides through Bash sweeps can still be adjudicated.

The startup banner states the resolved mode at every start, and `GET /healthz`
carries it as `leases: "advisory" | "strict"` — a reader has no other way to
tell an allow-and-adjudicate hub from one still denying every overlap.

**What the offline tiers see.** The lease snapshot that rides every hook
response — the map the L1 cache tier and L2 pre-commit tier deny from — ships
only *enforceable* paths (`http/hooks.ts leaseSnapshot`). Under `strict` that is
every active-lease path, as before. Under `advisory` it is only paths the ladder
has already escalated **against this viewer**: a lease carrying an
`incompatible` verdict naming the viewing session, or a path inside the
conflict-heat window. An unescalated lease is advisory data the offline tiers
never see, so with the hub unreachable they deny nothing the hub itself would
have allowed. The tiers stay dumb on purpose: they compare a path against the
map and hold no policy of their own — enforcement policy lives hub-side alone.

**A hub started with neither `--build` nor `--test` has no build gate.** Merges
still land — a repo with no build command is a real configuration, and refusing
would strand every task — but nothing checks the merged tree, so the board's build
status reads `unknown` rather than `passing`, the activity feed records each
unverified merge, and the "green by construction" guarantee does not apply. The
startup banner states the resolved gate either way, and `GET /healthz` carries
`buildGate: {configured, commands}`. A blank or whitespace-only flag value
configures nothing and counts as none.

Flags outrank environment variables. `repoKey` is `<repo-name>-<8 hex of the
remote's sha256>`, so two remotes ending in the same name never share a data dir —
which is why the real directory looks like `~/.switchboard-hub/your-repo-1a2b3c4d/`.

State lives in `<data-dir>/hub.db` (SQLite: every mutation as an `events` row,
plus snapshots so a restart replays only the tail — `hub/src/storage.ts`) and
`<data-dir>/repo/` (the hub's own clone — never a human working tree). A data dir
from a pre-SQLite hub is imported on first boot: its `wal.jsonl` becomes rows and
is renamed `wal.jsonl.imported`; a runtime without `node:sqlite` (engines floor is
Node >=22.13) falls back to writing `wal.jsonl` and says so at startup. The board
key persists in `<data-dir>/board.key` (mode 0600), so the projector URL survives
restarts. Deleting the data dir is a full factory reset.

The hub needs push access to `switchboard/*` on the remote (the operator's own
git credentials, or a scoped deploy key — see SAAS_UPGRADE.md §5 for the
GitHub-App shape). Every git call the hub makes is bounded by a 20-second timeout
and runs non-interactively, so a credential prompt or an unreachable remote fails
that one operation instead of hanging the queue behind it.

## Remote teams (beyond the LAN)

The hub serves plain HTTP on one port and prints LAN addresses — the right shape
for a room, and not enough the day a teammate works from somewhere else. Every
surface (hooks, MCP, board SSE, `/v1/*`) rides ordinary HTTP on that one port, so
reaching the hub remotely is a transport problem, not a hub problem. Two honest
ways to solve it:

**Tailscale — the recommended path, zero hub configuration.** Put the hub machine
and every teammate's machine on one tailnet; the hub is then reachable at its
MagicDNS name from anywhere:

```bash
# hub machine and each teammate: install tailscale, log into the same tailnet
npx tsx src/index.ts start --repo <...> --public-url http://<hub-machine>.<tailnet>.ts.net:7420
# teammates: switchboard init --hub http://<hub-machine>.<tailnet>.ts.net:7420
```

This works with the hub exactly as it is because the trust math holds:
everything between tailnet peers is WireGuard-encrypted end to end, so the board
key in the URL fragment, the clone tokens in Authorization headers and the
transcript stream cross networks the same way they cross a LAN — inside an
encrypted tunnel, visible to nobody in between. Access is bounded by tailnet
membership on top of the hub's own credentials. `--public-url` is only there so
the printed board link and join line say the address teammates can actually use.

**A reverse proxy with TLS — when the hub must be reachable without a VPN.**
Terminate TLS in front and forward everything to the hub's port. Caddy makes
this two lines, certificates included:

```
hub.example.com {
    reverse_proxy 127.0.0.1:7420 {
        flush_interval -1   # the board stream is SSE — do not buffer it
    }
}
```

Start the hub with `--public-url https://hub.example.com`, have teammates join
with that URL, and keep port 7420 itself firewalled to localhost. The one rule
with no exception: **never expose the bare port over the public internet.** The
hub speaks plain HTTP; outside an encrypted tunnel every request would carry the
board key or a clone token in the clear, and the enrolment endpoint would face
the whole internet with only the join key in the way. TLS in front (or a tailnet
around) is the price of leaving the building, and it is the whole price — the
hub itself needs nothing else.

The board key still rides the URL fragment (`#k=`) by design — projector links
have no login. A fragment never reaches the proxy logs (browsers do not send it),
so the posture survives the proxy; treat the full link like the key it carries
when pasting it anywhere that keeps history.

### What startup prints, and when it refuses

The hub **exits non-zero** if it cannot clone `--repo` or cannot establish the
live branch from the base — a hub that is up but cannot merge or gate is worse
than one that is down, because the board looks healthy. On success it prints, in
order: the port; the repo and branch pair; how many files and derived contracts
the clone yielded; the board URL on `localhost`; **the same URL on every
non-internal IPv4 address of this machine**; **the resolved build gate** — the
commands, or a line stating there is none and that merges therefore land
unverified; the `switchboard init --hub http://<lan-ip>:<port>` line teammates
should use; the enrolment and operator lines, each carrying a `join-key` /
`operator add` command **derived from how this hub process was launched** rather
than the bin name, so it runs whether or not anything was linked; and the resolved
model provider (naming the env file the key came from) or a line stating that
every model path is on its deterministic fallback.

Use an address every teammate's machine can reach, not `localhost` — the LAN
address for a room, the `--public-url` base for a [remote
team](#remote-teams-beyond-the-lan). `switchboard init` bakes the hub URL into
files that get committed, so a `localhost` URL there is a broken install for every
machine but one.

`GET /healthz` is open and answers readiness, not just liveness:
`{ok, clone, liveBranch, sessions, rev, fastPath, buildGate, model, reap, leases}`
(`http/server.ts HubHealth`) — `ok` is true only once the clone and live branch
are both established. `fastPath` carries the measured hub-side decision latency
(see below). `buildGate` is `{configured, commands}`: whether this hub gates
merges at all, and how many commands it runs. The command **strings** are
deliberately not published here — `/healthz` is the one unauthenticated route and
a gate command is arbitrary operator shell. `model` is
`{provider, keyOk}` — configured and *working* are different facts, and a dead
key behind a confident banner once ran a whole trial on silent fallbacks.
`conductor` is `off | running | paused` — the subsystem THIS process constructed,
which is why the board's chip trusts it over the snapshot's durable history.
`replay` says whether the control-tier history endpoint is serving, and
`webhook` is `{configured, delivered, failed}` — a dead endpoint is counted
here, never retried and never on the hub's own paths. `reap`
tallies abandoned-branch outcomes since boot (`{landed, held, nothing,
unfinished}`); "checked and found nothing stranded" and "never ran" would
otherwise read identically from outside. `leases` is the enforcement mode
(`advisory` or `strict`, see the ladder section above). It never shells out to
git, so it is safe to poll.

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

## Latency budget, honestly — and measured

The spec's "<50 ms" is **hub processing time** on the PreToolUse fast path
(in-memory lookups only; nothing awaited). End-to-end, a gated edit costs
node-spawn for the parallel L1 hook (~50–80 ms) + HTTP RTT + hub time — target
<300 ms on a LAN. Hooks carry explicit per-event timeouts (3 s on the gating
PreToolUse/UserPromptSubmit hooks; 8 s PostToolUse/Stop; 10 s SessionStart; 5 s
SessionEnd; the hook bundle's own hub calls cap at 2.5 s); a slower hub degrades
to L1 (below) rather than freezing an agent.

The hub-side number is instrumented rather than asserted. Every fast-path decision
records its duration into a fixed 512-sample ring; percentiles are computed only
when someone reads them. Two places read them:

```bash
curl -s http://<hub>:7420/healthz | jq .fastPath
# {"p50":…,"p95":…,"max":…,"total":…}  ms, over the last 512 decisions
```

and the board's top rail, which shows the p95 permanently and drops every other
readout before it as the viewport narrows. If p95 is not comfortably under 50 ms,
that is the claim failing, not the network.

## Measuring false denials

File-level leases refuse some work that would have been safe. The spec (Part VIII,
open problem 3) makes that rate the first post-v2 measurement, because it decides
whether finer-grained leases are the next investment. That measurement is what
produced the advisory default: under `--leases advisory` every denial is already
evidence-backed, so denials are rare and the report below mostly describes
`strict`-mode hubs — the full record and what replaces the rate under advisory
are in `docs/DENIALS.md`. The instrumentation itself is unchanged:
every Tier-1 denial is WAL-logged with both sides' intents, tasks and the path,
and the slow-path adjudicator's verdict for that pair (`incompatible` or
`co_located`) is attached to the record when it lands. `co_located` means the two
workstreams were merely in the same file — the denial refused safe work.

```bash
cd hub
node scripts/denial-report.mjs                       # newest event log under ~/.switchboard-hub
node scripts/denial-report.mjs <data-dir> --top 20   # hub.db, or a pre-SQLite wal.jsonl
node scripts/denial-report.mjs --json                # same numbers, machine-readable
```

It reports total denials, how many were adjudicated (coverage), the false-denial
rate over the adjudicated ones, the top contended paths, and the top colliding
intent pairs. It is offline and read-only — a stopped hub is fine, and a torn
final WAL line after a crash is skipped rather than fatal. Note that adjudication
needs a model provider; with no key, coverage is 0 % and the rate is `n/a`
honestly rather than 0.

Defers are not counted: only refusals are denials. In-process the log keeps the
newest 500 records; the WAL keeps every one, which is why the report reads the WAL
rather than the board.

The board carries the same signal live: a session's hover card counts the edits
refused *at* it, the edits refused *behind* its lease, and how many of those the
adjudicator later judged co-located — that last line says, in the room, that the
denial refused work which would have been safe.

## Enforcement tiers (what happens when things fail)

| Tier | Mechanism | Active when | Guarantee |
| --- | --- | --- | --- |
| L0 | `http` hook → hub | normal | authoritative leases, notices, sync |
| L1 | `command` hook → `.switchboard/cache.json` | hub unreachable | denies edits to paths the snapshot reported enforceable in the last 90 s; never grants; stale cache fails open |
| L2 | git pre-commit guard | always | refuses commits touching another session's enforceable-path set (fresh cache only) |

Both tiers deny from the hub's lease snapshot, which under `--leases advisory`
carries only paths already escalated against this viewer — see "The lease
escalation ladder" above. Under `strict` it carries every active-lease path.

L0 and L1 run in parallel on every PreToolUse; platform precedence
(deny > defer > ask > allow) means either can block. Hub down mid-task: sessions
keep working on held paths, micro-commits accumulate locally, syncs flush when
the hub returns — availability loss costs freshness, never correctness.

Known limits: a repo/user with `core.hooksPath` set bypasses L2; Bash-driven
file writes are attributed after the fact (micro-commit), not pre-gated; one
active agent session per clone is the supported shape (a second session in the
same clone is registered but flagged on the board).

## Repo setup and joining

`switchboard init --hub <url>` (once per repo, committed) writes six things:
`.claude/settings.json` (the hook config, plus the entries that pre-approve the
MCP server), `.mcp.json` (the project-scope MCP registration), `.switchboard/hook.mjs`
(the bundled hook), `.switchboard/config.json` (hub URL, branches, gate commands —
no secrets), a `CLAUDE.md` section, and the `.gitignore` entries for per-clone
state (`local.json`, `*.pid`, `cache.json`). Commit all six. `.mcp.json` is
deliberately **not** ignored; if the repo's own rules ignore it anyway, init says
so and `git add -f .mcp.json` is the fix — a clone without that file has no
`hub_*` tools in its first session.

### `.switchboard/config.json` — the committed, secret-free knobs

| Key | Values | Default | What it does |
| --- | --- | --- | --- |
| `hubUrl` | url | (from `init --hub`) | Where every hook and MCP call goes. Use the LAN address, never `localhost`. |
| `repoKey` | string | derived | Names the hub's data dir for this repo. |
| `baseBranch` / `liveBranch` | branch names | `main` / `switchboard/live` | The pair the sync engine merges between. |
| `buildCmd` / `testCmd` | shell commands | empty | Advisory local copies of the gate commands; the gate itself runs the hub's flags in the hub's clone. |
| `transcripts` | `true` \| `false` | `true` | `false` turns transcript projection off for this repo entirely — the board's conversation pane then stays empty and says so. |
| `transcriptDetail` | `"summary"` \| `"verbose"` | `"summary"` | How much of each turn is projected. See below. |

**`transcriptDetail`.** `summary` — today's behaviour — projects role, capped
message text, and each tool use as a name plus its target path or command.
`verbose` adds one thing: a capped excerpt (400 characters, elided in the
*middle* so both the head and the exit status survive) of what each tool actually
printed. The board renders it collapsed behind a disclosure on the tool chip, so
verbose costs nothing until an operator clicks. `thinking` blocks are dropped
whole in **both** modes, always — that is not a setting.

The honest cost of `verbose`: a tool_result is file contents and command output,
so turning it on means slices of that output leave the machine and reach any
operator-tier board link. It is off by default for exactly that reason. Turn it
on per repo, when watching what a command printed is worth more than keeping it
local.

Full per-file detail, and every hook mode the bundle implements, is in
`cli/README.md`.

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

### The first-session MCP gap (closed — what changed and what remains)

Claude Code reads its MCP server list when a session starts, *before* any hook
runs. Registration used to happen inside the SessionStart hook (`claude mcp add
--scope local`), so the very first session in a fresh clone had no `hub_*` tools —
and that session is precisely the one that claims a task and calls
`hub_release_scope`, without which its work never merges.

The committed project-scope `.mcp.json` closes this: Claude Code reads it at
startup, the workspace trust dialog already covers it, and the tools are present
in the **first** session. A committed file cannot carry a per-clone secret, but it
carries a template: the entry declares an `Authorization: Bearer
${SWITCHBOARD_CLONE_TOKEN:-}` header, `switchboard join` writes that env var into
the gitignored `.claude/settings.local.json`, and Claude Code expands it at
connection time — so an enrolled clone's sessions, first included, present the
clone token itself (docs/AUTH.md §MCP). For a clone that has not joined, the
template expands to an empty bearer and every `hub_*` tool falls back to the
optional `sessionId` **and `sessionKey`** arguments; the SessionStart seed states
the session's own id, and states its key only when the POST that registered it
carried that clone's token. A valid clone token — bearer first, else the legacy
`?t=` query — still wins outright, so clones initialised before `.mcp.json`
existed keep working: for those, and only those, SessionStart still runs the
local-scope `claude mcp add` and tells that session plainly that the tools arrive
next session.

Trust posture, stated plainly: the id is a name any peer can read, so it
authorises nothing on its own; the key is `HMAC(secret, sessionId:epoch:tokenFp)`,
derived from the clone's machine token, published only into that session's own
context, and dead once the session ends (the epoch bumps at SessionEnd, and only
that clone's token revives a gone session). Anyone who can read an agent's context
window can act as that session while it lives — that is the honest limit, and it
is not SaaS grade. `SAAS_UPGRADE.md` §3 owns the path to per-session auth.

Operationally: the derivation secret is `session.key` in the hub data dir (0600,
generated at first boot, same handling as `board.key`). Deleting it invalidates
every session key at once — the blunt revocation. Per-session revocation is
ordinary: end the session.

**What remains:** the one-time **workspace trust dialog**. Project hooks and the
`permissions.allow` entry both depend on it, so until a human accepts it once in a
clone, Claude Code prints `Ignoring 1 permissions.allow entry … this workspace has
not been trusted` and prompts before each `hub_*` call. The tools themselves are
there either way. Accept it once per clone, ideally before an audience.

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

## Operator escape hatches

Two situations the lease registry cannot resolve on its own: a session that died
holding a lease with a long TTL left on it, and a task claimed by a clone that is
never coming back. Before these, the only remedies were waiting out the TTL or
deleting the clone. Both now live on the board — click the session or task node,
then the control on its card — and both are also available directly:

```bash
curl -X POST "http://<hub>:7420/v1/ops?k=<board-key>" -H 'content-type: application/json' \
  -d '{"kind":"force_release","sessionId":"<id>","reason":"laptop closed mid-task"}'

curl -X POST "http://<hub>:7420/v1/ops?k=<board-key>" -H 'content-type: application/json' \
  -d '{"kind":"cancel_task","taskId":"T-03","reason":"superseded by T-07"}'
```

- **force_release** frees every path the session holds, drains the edits queued
  behind those leases into sequencing notices exactly as a voluntary release does,
  and returns an in-progress task to the open pool with its micro-commits intact.
- **cancel_task** returns the task to the open pool and frees any lease tagged with
  it. It touches no git at all, and it **refuses on a task that is already done** —
  a landed task is unmade by the revert control, which rebuilds the commit and
  re-runs the build gate. "Done without a sync" would be a lie the sync log and
  every dependent task would then read as landed code.

Both require a non-empty reason, land in the activity feed attributed to the
board, and state themselves to the affected session and to the room. Both are
gated by the same capability key as the board, and neither is an MCP tool — an
agent that can force-release a lease can take scope from a peer, which is the one
thing the lease registry exists to prevent.

## What the hub forgets

Nothing else in the model shrinks, so a 5-second sweep drops what the board no
longer shows: **gone sessions** and **ended (released or expired) leases**, both
after 30 minutes. A session still holding a lease or an in-progress task is never
pruned. Tasks, the sync log and the activity feed are kept on purpose — they are
the board's memory of what happened. Without the sweep, every departed session
rides every board payload, every SSE frame and every WAL replay forever.

## Sync, gate, and recovery

- Sync triggers: `hub_release_scope {taskDone: true}`, claiming the next task,
  or `hub_resync`. Never on a timer, never mid-task. All three are *model* calls,
  which is why the committed `CLAUDE.md` section (above) is load-bearing rather
  than decorative: an agent that never releases never merges. The resync control
  on a session's card and `hub_resync` are the human-side overrides.
- **Red gate:** the merge is held, the task stays in progress, the lease is
  retained, and the author's session receives the failure output verbatim. Fix,
  then release again. The live branch never goes red.
- **No gate:** with neither `--build` nor `--test` there is nothing to be red.
  The merge lands, the board's build status goes to `unknown`, and the feed gets a
  warning line naming the missing flags. `unknown` and `failing` are different
  facts — nothing checked, versus a check that ran and said no — and the board
  renders them differently.
- **Revert:** `hub_revert_session_task {taskId, reason}` or the board button
  (confirm + reason required). Reverts go through the same gate; dependents get
  stale-context flags.
- **Divergence:** each session's card shows commits-behind-live and
  time-since-pull. A failed auto-pull flips it to the degraded badge; the clone
  keeps working on held paths and retries at the next safe point.
- Merging `switchboard/live` back to `main` is a human PR, on the team's
  schedule — the hub stops at live by design.

## The board

`http://<host>:<port>/board#k=<key>` — key printed at hub start (on localhost and
on every LAN address), persisted in the data dir. The key rides the URL *hash*, so
the page load itself does not carry it; the SPA reads it and passes it as `?k=` on
the SSE stream, the board actions and `/v1/ops`, all compared in constant time.
The static bundle is ungated — it contains nothing but the UI.

**The board is a graph, not a row of lanes.** Sessions are discs in each human's
colour, tasks rounded squares, contracts diamonds, leased files small pills; the
edges are the couplings — claims, task dependencies, held leases, contract
defines/consumes, and a red dashed conflict edge that appears between the two
sessions a denial or semantic conflict just named and fades ~25 s later. State is
carried by shape plus a badge word, never by colour alone, so it survives a
projector and a colourblind viewer. Hover any node for a card of facts (a session
card: human, machine, their own words, held paths, lease countdown, divergence,
health); drag to pin, double-click to release, drag the background to pan, wheel
to zoom, `fit` to reframe. The layout anneals and then sleeps — a settled board
schedules no frames and costs the projector machine nothing.

Around the map: a one-line top rail (repo, build status, the measured fast-path
p95, node counts, panel toggles, full-bleed) and four floating panels — activity
feed, notifications with a severity filter and the note box, contracts, legend.
Panels float *over* the graph and the graph refits itself into what is left; under
1400 px wide the board opens graph-first and the panels wait for a toggle. The
flash zone is unchanged: a denial, semantic conflict or contract proposal takes
over a large region for three seconds in its severity colour.

Controls: pause-and-resync on a session card, confirmed revert-with-reason on a
done task's card, the note box in the notifications panel, plus the two operator
escape hatches above. `board/dist` is committed, so a fresh clone serves the board
with no build step; after UI changes run `npm run build:board` and commit the
result (CI fails if it drifts from source).

**The session drawer.** Clicking a session node docks a panel over the right edge
(docs/MULTIPLAYER.md §§1–3): that session's facts on top — status, task,
divergence, refusals, held files, lease countdown — then its conversation, then a
composer that queues a prompt for its next hook. The conversation and the composer
exist at the **control** tier only; a view-tier link opens the drawer on the facts
and states, once, which credential the rest needs. On a 1280×720 projector the
facts block scrolls: the divergence and refusal rows are pinned to the top of it
on purpose, so what falls below the fold is the file inventory and the controls,
never a warning. At 1920×1080 the whole block fits.

Tool uses inside a turn render as chips. With `"transcriptDetail": "verbose"` in
the repo's `.switchboard/config.json`, a chip that has an excerpt behind it
becomes a disclosure: click it and the capped tool output opens under it. The
excerpt is displayed, never interpreted — a command that prints HTML prints HTML,
it does not run it.

## Testing

| Command | What | Needs | In CI |
| --- | --- | --- | --- |
| `cd hub && npm run typecheck` | strict TS over the hub sources **and** the board's `.tsx` (two programs — the board has DOM types, the hub deliberately does not) | nothing | yes |
| `cd hub && npm test` | unit suites: core (+ §16 tone lint), hooks, sync, contracts, slowpath, mcp, board, ops, instrumentation | nothing | yes |
| `cd hub && npm run test:integration` | full offline loop against a local bare origin | git | yes |
| `cd hub && npm run test:drawer` | the session drawer driven in a real browser against a real hub | playwright + chromium; ~1 min | **no** |
| `cd hub && node scripts/e2e-live.mjs` | two real Claude Code sessions colliding via installed hooks | signed-in `claude`; ~5 min; `SWITCHBOARD_E2E_SKIP=1` to skip | **no** |
| `cd cli && npm test` | builds the bundles, then the CLI + hook suites | nothing | yes |

CI (GitHub Actions) runs everything marked above, and additionally asserts that
the committed bundles — `hub/board/dist` and `cli/dist` — still match their
sources. Both are committed on purpose (a fresh clone serves the board and runs
the hook without a build), so drift has to fail loudly instead of shipping a stale
UI or hook.

### What covers the session drawer, and where each part runs

The drawer (docs/MULTIPLAYER.md §§1–3) is the one surface where "it looked right
in a screenshot" was the whole test. It is now covered in three layers, two of
them in CI:

| Layer | File | Covers | In CI |
| --- | --- | --- | --- |
| pure units | `hub/test/board.test.ts` | the transcript window, prompt ordering and status, the tier gate, tool chips, excerpt elision and control-character stripping, the board-side excerpt cap | yes |
| rendered tree | `hub/board/test/drawer-render.mjs`, spawned and asserted by `board.test.ts` | the real component tree under `react-dom/server`: which session's facts render, control tier vs view tier vs ended session, the collapsed excerpt disclosure, and that an excerpt is escaped rather than interpreted | yes |
| live browser | `hub/board/test/drawer-live.mjs` (`npm run test:drawer`) | clicking a node opens the panel, the conversation streams, the composer's POST survives a reload, the camera survives close/reopen, and nothing clips at 1280×720 or 1920×1080 | no |

The rendered-tree layer is a spawned script rather than an import because the
hub's root tsconfig has no DOM lib on purpose — nothing under `hub/src` may reach
for `window` — so importing a board `.tsx` into a hub test would turn a deliberate
boundary into a typecheck failure. The assertions still live in `board.test.ts`;
only the rendering happens in the child.

`npm run test:drawer` needs a browser engine, which CI does not carry. It boots
its own hub against a scratch bare repo, enrols two clones the way a teammate's
checkout does, mints a real operator token, and drives chromium:

```bash
cd hub && npm i --no-save playwright && npx playwright install chromium
npm run test:drawer                  # exit 0 = every check passed
npm run test:drawer -- --keep        # leave the hub up, print the control + view URLs
SWITCHBOARD_DRAWER_SKIP=1 npm run test:drawer   # states the skip, exits 0
```

It prints one line per check and exits non-zero if any failed. A check it cannot
make yet — the verbose tool_result disclosure, until the CLI and hub halves of the
MULTIPLAYER §2 addendum land — is reported as a stated skip rather than a pass.

## The conductor (`--conductor on`)

Off by default. On, the hub turns its task queue into dispatch: when a session
reaches a Stop boundary with nothing in flight — no claimed task, no held
lease, no undelivered prompt — the conductor picks the smallest-id open task
whose `dependsOn` are all done and queues it to that session as a prompt,
attributed as **the conductor**, never as a human. Delivery rides the same
Stop-hook channel operator prompts use, so a dispatch can never stall a turn:
the conductor is advisory intelligence, and any internal fault leaves the Stop
response exactly as if no conductor existed.

Rules a dispatch obeys: operator words outrank it (any queued human prompt
suppresses dispatch); one dispatch per boundary; a task already dispatched is
not re-offered until the session it went to has ended; a `queuePrompt` refusal
leaves the task eligible for the next boundary.

Pause and resume live from the control tier: `POST /v1/control/conductor`
`{"enabled": false}` with an operator token (the board's conductor chip does
this). A pause survives restart — the flag constructs the subsystem, the
toggle is a pause switch. `/healthz` carries `conductor: off | running |
paused`; the startup banner states the mode.

## `switchboard-hub up` — the one-command start

Run at your repo's root on the machine that will host the hub:

```bash
npx switchboard-hub up [--port 7420] [--build "<cmd>"] [--test "<cmd>"] [--leases advisory|strict] [--public-url <base>]
```

It resolves your `origin` remote, starts a detached hub against it, enrols the
clone you are standing in (running `switchboard init` for you when the repo has
no committed hook config yet), and prints the board link, the join line for
teammates, and the stop line. `up --stop` stops the hub it started; a repeat
`up` while it runs reprints the links. Refusals are stated plainly: no `.git`,
or no `origin` remote (origin-based sync needs one — `switchboard-hub demo` is
the no-remote playground). `up` is for the hub machine; teammates still join
with the printed line.

## Other harnesses (`init --for`, adapters, `run`, `watch`)

Claude Code is one member of the room. `switchboard init --for
codex,cursor,gemini,opencode` (or `--for all`) lays down committed hook + MCP
config per harness, plus an AGENTS.md section they all read natively
(CLAUDE.md stays — Claude Code does not read AGENTS.md). Every adapter
translates that harness's hooks onto the SAME closed surface: same endpoints,
same clone-token identity, same fail-open posture. Nothing `--for` writes
carries a secret — Authorization headers are env templates
(`SWITCHBOARD_CLONE_TOKEN`) that expand empty when unset, degrading to the
sessionId/sessionKey identity the session-start seed states.

Depth per harness is a fact of its hook surface, declared at registration:

- **Codex CLI** — full member. Its hooks speak Claude's exact contract, so the
  committed `.codex/hooks.json` invokes the canonical modes with
  `--agent codex`; the one dialect difference is Stop delivery
  (`additionalContext`, not `decision: block`). Board prompts and the
  conductor work.
- **Cursor** (IDE and CLI) — full member through the `cursor-*` translator
  modes (`.cursor/hooks.json`): shell gate at `beforeShellExecution`, sweep at
  `afterFileEdit`, notices at `postToolUse`, delivery via the stop hook
  (Cursor parses Claude's block shape as a `followup_message`).
- **Gemini CLI** — gated and swept (`BeforeTool`/`AfterTool` in
  `.gemini/settings.json`), notices inject, syncs at `AfterAgent` — but that
  hook has no injection channel, so the registration declares
  `promptChannel: false` and the board REFUSES steering with the reason
  instead of queueing prompts that could never land. The conductor skips such
  sessions the same way.
- **OpenCode** — full member via `.opencode/plugins/switchboard.js`: denials
  by throw in `tool.execute.before`, notices injected without triggering a
  turn, board prompts delivered through OpenCode's client as a real turn.
- **aider, scripts, humans** — no hook surface exists; wrap them:

```bash
switchboard run [--name <label>] -- aider ...   # session for the child's lifetime
switchboard watch [--name <label>] [--interval <ms>]   # same loop, no child
```

Both register a session in an **enrolled** clone, heartbeat, micro-commit
dirty edits through the Bash-attribution sweep (leases taken, work synced,
reaper and build gate apply), and report commits the agent makes for itself —
aider auto-commits every edit; the sweep notices the moved HEAD and reports
those paths without touching the agent's history (after a rebase or reset it
resyncs its bookmark and claims nothing, rather than attributing other work).
The room's facts land on stdout; neither can gate the foreign agent and
neither pretends to. One synthetic session per clone: a live hooked session's
heartbeat daemon refuses a second claimant. aider bypasses the L2 pre-commit
guard by default (`--no-verify`); `aider --git-commit-verify` restores it.

On the board and in `/healthz`-adjacent surfaces the kind is a fact
(`claude-code`, `codex`, `cursor`, `gemini`, `opencode`, `aider`, `watch`,
`other`), normalized at registration — an unknown wire value renders as
`other`, never as whatever a client typed.

## The digest (`report`) and the webhook

```bash
npx switchboard-hub report [--repo <url> | --data-dir <dir>] [--since 24h|7d|<ISO>] [--json]
```

The coordination report, computed from the same event log the hub runs on:
sessions and people, merges landed with gate results, reaper outcomes,
denials, overlaps and verdicts, contracts. Default window 24h (the old
`scripts/report.mjs` defaulted 7d; that script is now a thin wrapper over
this). Honesty rule: when the log begins after the window starts, the report
says the earlier stretch is unobserved, not quiet.

`--webhook <url>` on `start` posts room events as they happen — merge landed
(with gate result), build gate red, task done, contract proposed, denial,
reaper landing. Fire-and-forget with a 3s ceiling; a dead endpoint is counted
on `/healthz` (`webhook: {configured, delivered, failed}`) and logged once,
never retried, never on the hub's own paths. Payloads carry titles, ids,
paths and outcomes — never prompt text, transcript text, or a credential.

## Board replay (`--replay`, on by default)

`GET /v1/board/replay?at=<epoch-ms>` rebuilds the room as of `at` from the
event log and answers the same sanitized snapshot shape the live SSE stream
sends, plus `{minAt, maxAt}` bounds (omit `at` to probe bounds). **Control
tier**: prompt text rides the event log, so history is exactly as privileged
as the live transcript surface — the board key alone is refused. On the board
the control tier gets a replay toggle: a scrub bar, a loud REPLAY band with
the moment being shown, live frames held (not applied) until replay exits.
`--replay off` removes the route; a runtime without `node:sqlite` never serves
it (the JSONL fallback has no queryable history) and `/healthz` says so.

## Publishing

Both packages are published — 2.0.0 went out 2026-08-16 under the `abc000cool`
npm account (granular access token with 2FA bypass; the account requires 2FA
for interactive publishes). The mechanics below are for future releases.

| Package | npm name | bin | What it is |
| --- | --- | --- | --- |
| `hub/` | `switchboard-hub` | `switchboard-hub` | The coordination hub, board included |
| `cli/` | `switchboard-agent` | `switchboard` | The agent-side CLI and hook bundle |

The names are deliberate. `switchboard` has been taken on npm since 2011 and
`switchboard-cli` is taken too, so `npx switchboard` was never going to work; the
CLI is the thing that runs *beside an agent*, hence `switchboard-agent`. The
**command** stays `switchboard` — only the package name differs, so every
`switchboard <cmd>` line in this repo keeps working.

Both prerequisites are resolved: MIT LICENSE ships in every tarball (copyright
"Switchboard contributors"), and the unscoped names are owned by `abc000cool`.

Then, per package:

```bash
cd hub                      # or cd cli
npm version patch|minor|major
npm publish --access public --dry-run   # read the file list first
npm publish --access public
```

`prepack` builds the artifacts (the hub bundles `dist/switchboard-hub.mjs` and
copies `board/dist` into `dist/board`; the CLI bundles `dist/switchboard.mjs` and
`dist/hook.mjs`), and `prepublishOnly` runs the typecheck and the unit suites, so
a red tree cannot be published. `files` is the whitelist: the hub ships `dist/`
only — which is why `hub/dist` being gitignored does not matter — and the CLI
ships `dist/` plus its README.

Verified, not assumed: the hub's published tarball (6 files, ~535 kB) boots with
**no `node_modules` at all** — `node dist/switchboard-hub.mjs start --repo …`
clones, establishes the live branch, answers `/healthz` and serves `/board` from
`dist/board`. That is what makes `npx switchboard-hub` work on the day it ships.

One honest wart. Because the bin is a self-contained esbuild bundle, the hub's six
runtime `dependencies` are not needed to *run* it — they are build inputs. They
are still declared as `dependencies` rather than `devDependencies`, which costs a
consumer an install they will not execute. That is deliberate: an SDK that does a
dynamic `require` at runtime would resolve out of `node_modules` and fail without
it, and a working install is worth more than a small one. Reclassifying them is a
safe change *after* someone exercises a model call and an MCP session from the
published tarball.

After publishing, the quickstart in `README.md` gains an npm path; until then the
clone + `npm link` path in this document is the only one that works.

## Demo-day checklist

`docs/DEMO.md` is the script for the room — the four beats, what to say, and the
failure playbook. This is the pre-flight. For a self-contained demo,
`node scripts/demo.mjs --clones 2` does steps 1, 2 and 8 for you against a fixture
repo on a local bare origin; the list below is what you still owe a demo on a
**real** repo.

Every step exists because of a sharp edge that has actually bitten a run.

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
4. **Run `claude` once per clone before the audience is watching**, then exit —
   and accept the workspace trust dialog. The `hub_*` tools are present from the
   first session now (the committed `.mcp.json`), but until that dialog is
   accepted Claude Code prompts before every one of them, which is a terrible
   thing to discover on stage. Confirm with `claude mcp list` in the clone.
5. **Reset each clone between runs:** `switchboard reset --yes`. Commit or stash
   any real work first — reset refuses on a dirty tree by design.
6. **Keep to ~3 sessions.** More than that on one repo mostly demonstrates
   queueing, and the graph gets busy. One active session per clone is the
   supported shape — a second session in the same working tree gets registered
   but flagged, because two sessions cannot sit on separate git branches in one
   tree.
7. **Open the board on the projector** from the URL the hub printed
   (`http://<host>:<port>/board#k=<key>` — the LAN one if the projector machine is
   not the hub), and keep a terminal with `switchboard status --sessions` as the
   fallback view if the projector or the SSE stream misbehaves.
8. **Seed 2–3 tasks with overlapping suggested paths** (`switchboard task "..."
   --paths a.ts,b.ts`) so the first collision happens on cue rather than by luck.

Rehearse the failure you want: a denial reroute needs two sessions aimed at the
same file, and a red gate needs a test command that actually fails.

## Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| Hub exits at startup naming the clone or live branch | `--repo` unreachable, no push access, or the base branch does not exist | fix the remote/credentials; the hub refuses to run half-working on purpose |
| Edits never denied anywhere | hooks not trusted / not installed | accept the trust dialog; check `.claude/settings.json` exists in the clone |
| `hub_*` tools missing in a session | that clone predates the committed `.mcp.json` | pull the commit that added `.mcp.json`; on an old clone the SessionStart fallback registers it and the tools arrive next session |
| Claude Code prompts before every `hub_*` call | the workspace trust dialog has not been accepted in that clone | accept it once; the `permissions.allow` entry is inert until then |
| Agent finishes a task but nothing merges | `hub_release_scope {taskDone:true}` never called — the only sync trigger | check the `CLAUDE.md` switchboard section survived in that clone; `hub_resync` or the resync control on the session's card forces it |
| `status --sessions` says no key was found | board.key lives in the hub's data dir, on the hub machine only | pass `--key <k>` from the board URL, or set `SWITCHBOARD_BOARD_KEY` |
| A session is stuck on the degraded badge | auto-pull rebase failed | the clone's work continues safely; `hub_resync` from the agent or the card's resync control, worst case delete the clone and re-clone |
| A dead session still holds a file everyone needs | its lease TTL has not lapsed and liveness has not walked it to gone | force-release it from its card (or `POST /v1/ops`) with a reason |
| A task is claimed by a clone that is not coming back | claim outlives the session | cancel it from its card (or `POST /v1/ops`); a *done* task needs revert instead |
| Session shows stale but is working | heartbeat daemon died | it restarts on the next session start; hook traffic alone also revives the session |
| `switchboard-hub: command not found` | the bin's target `hub/dist/` is gitignored, so a fresh clone has no binary | `cd hub && npm install && npm run build && npm link`, or copy the `join-key` / `operator add` line the hub's own startup banner prints |
| Board says `build: unknown` and never `passing` | the hub was started with neither `--build` nor `--test`, so no gate ran | expected and stated in the banner; restart with the gate flags to get `passing` back |
| Sync reports red but tests pass locally | gate commands differ from local ones | gate runs `--build`/`--test` from *hub* flags in the *hub's* clone |
| A git step hangs, then reports a timeout | the hub's git hit a credential prompt or an unreachable remote | every git call caps at 20 s and fails as a normal red; fix credentials on the hub machine |
| Everything gone after hub restart | wrong `--data-dir` | state follows the data dir; point it back |
| Old sessions vanished from the board | the 30-minute retention sweep dropped gone sessions and ended leases | expected; tasks, the sync log and the activity feed are kept |
