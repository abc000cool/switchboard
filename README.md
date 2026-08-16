# Switchboard

**Several people. Several coding agents. One repo. Full speed by default — a deny needs evidence.**

Every parallel-agent tool today runs N agents on one machine for one person.
Switchboard runs N agents across M people's machines, on one repo, keeps them
continuously in sync, and the work fits together *while it's being built* — not
at the end.

```
┌─────────────────────────── HUB (one process, any machine) ───────────────────────────┐
│  scope leases · fast path <50ms on every edit · notices · contract negotiation       │
│  task board · adjudication + semantic conflict detection (model-optional)            │
│  task-boundary sync: squash-merge → switchboard/live, build-gated, always green      │
│  the board: live projector graph at /board#k=<key> · measured fast-path p95          │
└───────▲──────────────▲──────────────▲───────────────────────────┬────────────────────┘
        │ hooks + MCP  │              │                           │ merges, build gate
┌───────┴──────┐ ┌─────┴────────┐ ┌───┴──────────┐        ┌───────▼────────┐
│ Maya's clone │ │ Dev's clone  │ │ your clone   │  ⇄git⇄ │ origin         │
│ claude       │ │ claude       │ │ claude       │        │ switchboard/*  │
└──────────────┘ └──────────────┘ └──────────────┘        │ branches       │
  every edit gated by the hub · micro-commits             └────────────────┘
  auto-pull at safe points · context stays fresh
```

## How it works

- **Scope leases — an evidence ladder, not a lock.** The first edit to a file
  silently grants that session a TTL'd lease. What a colliding edit from another
  machine meets depends on the hub's `--leases` mode (default `advisory`,
  `hub/src/fastpath.ts`): the edit is **allowed** — each session works on its own
  branch, so nothing is overwritten — recorded on the holder's lease as an
  overlap, each party told the facts once, and the pair queued for model
  adjudication (with no model key the overlap stays recorded and no verdict ever
  arrives). A refusal needs recorded evidence: an `incompatible` verdict on that
  pair, a real merge conflict on the path within the last 30 minutes, or a hub
  run with `--leases strict`, which preserves the pre-emptive deny — refused
  *before it lands*, with a factual reason naming who holds it, until when, what
  they are doing, and which paths and tasks are free. An evidence-backed refusal
  cites its evidence. Coupled work is *deferred* in both modes — queued behind
  the lease and released as an ordered handoff. The measured basis (three
  controlled trials, small scale): every pre-emptively denied edit merged
  cleanly under git, and strict-style blocking cost ~4x in wall-clock and
  dollars.
- **Two speeds.** The blocking decision is dumb and instant (in-memory, no model).
  Everything intelligent — collision adjudication, semantic conflict detection
  ("different files, same interaction — these two intents will fight"),
  stale-context flags, handoff packets — runs async and arrives on the next hook.
- **Hybrid sync.** Agents learn about relevant changes in real time; they receive
  the actual code only at task boundaries — squash-merged to `switchboard/live`,
  **build-gated so the live branch is green by construction**, and pulled
  automatically at safe points. Leases keep most merges over disjoint files; when
  concurrent branches genuinely disagree, the merge lands nothing — the live
  branch is unchanged and every commit stays on the session branch — and the
  conflict is recorded per path (`pathHeat`, `hub/src/sync/engine.ts`), which is
  the evidence that denies the next cross-clone overlap on those paths for 30
  minutes. Abandoned work is not lost either: the hub reaps a departed session's
  branch through the same gate and git lock a voluntary release uses
  (`hub/src/sync/reap.ts`) — landed on green, held and stated to the room on red.
  The gate is the hub's `--build` and `--test` commands: start it without them and
  there is no gate, merges land unverified, and the board reads `build: unknown`
  instead of claiming a check nobody ran.
- **Contract negotiation.** Agents agree on interfaces *before* the code exists:
  propose a shape, consumers push back inside a settling window, silence is
  consent, late joiners inherit settled contracts as facts. A proposal whose only
  change is added *optional* members settles the moment it opens, with one notice
  to consumers (`--auto-agree`, default `on`; `off` gives every proposal the full
  window).
- **Everything is visible.** The board is a live force-directed **graph** of the
  hub's state: sessions, tasks, contracts and leased files as nodes, and the
  couplings as edges — who claims what, which task depends on which, who holds
  which file, which contract defines it, and a red dashed conflict edge between
  the two sessions a denial just named. Hover any node for the facts, drag to
  pin, wheel to zoom. Around it: a one-line room summary under the rail, an
  activity feed, notifications, contract lifecycles, a flash zone for denials and
  conflicts, and the measured fast-path p95 in the top rail. Legible on a
  projector from twenty feet; state is carried by shape and a badge word, never
  by color alone. No login; the key rides the URL.
- A session that ends cleanly with unmerged pushed work has it landed through the same
  gate within seconds (`--land-on-session-end`, default `on`), rather than waiting out
  the ten-minute abandonment window; `off` restores the timed window alone.

Claude Code sessions need zero configuration: hooks and the MCP registration ship
in the repo, a session registers itself on start, and enforcement works even under
`--dangerously-skip-permissions`. If the hub is unreachable, everything fails
open in tiers (local lease cache → git pre-commit guard) — a coordination plane
must never be able to brick a team.

**What walking up to the board is like.** One line under the top rail names
everyone in the room and the task in their hands, and ends in whatever is wrong
*right now* — `3 denials in the last minute`, `build failing`, `2 tasks blocked` —
or, when nothing is, `nothing blocked`, because a missing warning and a clear
board must not look the same. That line answers "who is working on what, and is
anything broken" before you have read a single node. On the map itself **exactly
three things move**: a live session's ring, a running task's, and the red conflict
edge between the two sessions a denial just named, which lives 25 seconds and then
goes. Nothing else animates — not a proposal waiting out its settling window, not
a badge, not a panel. When a refusal lands, the map dims and the denial takes the
middle of the screen for three seconds in the same words the agent was given.
Then it goes quiet again: the layout anneals and *sleeps*, scheduling no animation
frames at all once settled (measured 0/s on a twelve-session, 55-node map), so the
projector laptop is not doing work between events.

## See it in one command

No repo of your own required (Node >= 22.13 — the hub's durable state is SQLite via
`node:sqlite`). This builds a fixture repo on a local bare origin, starts the hub,
initialises N clones, and puts four overlapping tasks on the board:

```bash
git clone https://github.com/abc000cool/roster && cd roster
cd cli && npm install && npm run build && cd ../hub && npm install && cd ..
node scripts/demo.mjs --clones 2
# prints the board URL and one `cd <clone> && claude` line per clone
```

Nothing touches GitHub and nothing needs credentials — everything lives under
`--dir` (default `$TMPDIR/switchboard-demo`). `node scripts/demo.mjs --stop`
stops the hub; re-running wipes and rebuilds. The four-beat walkthrough for a
room is in [`docs/DEMO.md`](docs/DEMO.md).

## Quickstart (your own repo)

> **Not on npm yet.** Clone + build is the install that works today. The two
> packages are named and shaped for publication — `switchboard-hub` (bin
> `switchboard-hub`) and `switchboard-agent` (bin `switchboard`) — but neither has
> been published, so `npx switchboard-hub` does not work yet, and plain
> `npx switchboard` never will: that npm name has belonged to an unrelated package
> since 2011. `docs/OPERATIONS.md` → **Publishing** has the exact steps and the two
> things still missing before a first publish.

**One-time install** — clone this repo and put the `switchboard` CLI on PATH:

```bash
git clone https://github.com/abc000cool/roster
cd roster/cli && npm install && npm run build && npm link
```

(Prefer not to `npm link`? Every `switchboard <command>` below also runs as
`node <switchboard>/cli/dist/switchboard.mjs <command>`.)

**On the hub machine only**, the same one-time step for the hub, which is what
makes `switchboard-hub` a command. `hub/dist/` is gitignored, so a fresh clone has
no binary and the bare name is `command not found` until it is built and linked:

```bash
cd <switchboard>/hub && npm install && npm run build && npm link
```

Optional: nothing requires it. Every `switchboard-hub <sub>` below also runs as
`cd <switchboard>/hub && npx tsx src/index.ts <sub>`, and the hub prints that
exact line — data dir filled in — at startup.

**One person runs the hub** (any machine the team can reach):

```bash
cd <switchboard>/hub && npm install
npx tsx src/index.ts start --repo git@github.com:you/your-repo.git \
  --base main --build "npm run build" --test "npm test" --port 7420
```

`--build` and `--test` **are** the gate. Both default to none, and a hub started
without them merges every task without checking it — legitimate for a repo that
has no build, and stated on the banner and as `build: unknown` on the board rather
than passed off as green.

Two more flags set the coordination posture, and the banner and `GET /healthz`
state both resolved values:

- `--leases advisory|strict` (env `SWITCHBOARD_LEASES`, default `advisory`) — the
  escalation ladder above. `advisory`: a cross-clone overlap is allowed, recorded
  and adjudicated, and a deny needs evidence. `strict`: every cross-clone edit to
  a held path is denied pre-emptively, the pre-ladder behavior. Only the literal
  value `strict` opts in; anything else resolves to `advisory`
  (`hub/src/config.ts loadConfig`).
- `--auto-agree on|off` (env `SWITCHBOARD_AUTO_AGREE`, default `on`) — whether a
  contract proposal that only adds optional members settles immediately
  (`hub/src/contracts/lifecycle.ts`); `off` restores the full negotiation for
  every shape change.

It refuses to start if it cannot clone the repo or establish `switchboard/live`,
then prints the board URL on localhost **and on every LAN address**, the resolved
build gate, and the exact `switchboard init` line teammates should use. Use the
LAN one — the hub URL gets committed, so `localhost` there is a broken install for
everyone else. A team that is not on one network sets `--public-url` (a Tailscale
MagicDNS name, a reverse proxy) and the printed URLs state that base instead —
the runbook is `docs/OPERATIONS.md` → **Remote teams**.

**Once per repo** — install the hooks and commit them:

```bash
cd ~/work/your-repo
switchboard init --hub http://<hub-lan-ip>:7420
git add .claude/settings.json .mcp.json .switchboard/config.json \
        .switchboard/hook.mjs CLAUDE.md .gitignore
git commit -m "Add switchboard" && git push
```

That is six committed files and no secrets: the hook config, the project-scope
MCP registration, the hub URL + branch/gate config, the hook bundle, a marked
`CLAUDE.md` section telling this repo's agents when to claim and release, and the
ignore rules for per-clone state. (The `CLAUDE.md` section is load-bearing — the
sync engine has no timer, so an agent that never releases never merges.)

**Every teammate:**

```bash
git clone git@github.com:you/your-repo.git && cd your-repo
switchboard join --hub http://<hub-lan-ip>:7420 --key <join-key>
claude   # accept the workspace trust dialog — that's the whole setup
```

`switchboard-hub join-key` on the hub machine prints the key — or, without the
one-time hub link above, the equivalent line the hub's own startup banner prints.
The join exchanges
it once for this checkout's own clone token, written to gitignored
`.switchboard/local.json` — the credential every hook call then presents
(`docs/AUTH.md`). A clone that skips the join is not blocked: its agent works
normally, takes no leases and appears nowhere on the board, and the CLI says so at
session start rather than failing quietly.

**Put work on the board:**

```bash
switchboard task "Add variantId to the cart API" --area backend \
  --paths src/api/cart.ts --depends T-01
```

Agents claim tasks, release scope, negotiate contracts, and pull notices through
the hub's MCP tools (`hub_claim_task`, `hub_release_scope`, `hub_get_board`,
`hub_propose_contract`, `hub_send_note`, `hub_resync`, `hub_revert_session_task`,
…all 12 in the spec §23). They are registered by the committed `.mcp.json`, which
Claude Code reads at session start, so they work in the **first** session in a
fresh clone.

## Operating it

```bash
switchboard status                       # local config + hub reachability
switchboard status --sessions --key <k>  # the hub's live session table
switchboard reset --yes                  # put one clone back to pre-session state
node scripts/report.mjs --data-dir ~/.switchboard-hub/<repo>  # the period's receipt, read
                                         # from the hub's own WAL: gated merges, rescued
                                         # sessions, overlaps adjudicated, edits denied
cd hub && node scripts/denial-report.mjs # measured false-denial rate from the WAL
```

The board carries the human controls: pause-and-resync a session, revert a landed
task (confirm + reason, re-gated), a note into the room, and two operator escape
hatches — force-release a wedged lease and cancel a task — both requiring a reason
and both board-only, never an agent tool.

Clicking a session opens its **drawer**: that session's facts, its conversation
streaming live, and a composer that queues a prompt for its next hook. Reading a
conversation and driving an agent take a per-human operator token
(`switchboard-hub operator add <name>` on the hub machine, or the line its banner
prints; added to the board URL as `&op=`) — the projector link on its own is
read-only and shows no transcripts. Turn on
`"transcriptDetail": "verbose"` in a repo's `.switchboard/config.json` and each
tool chip in the conversation also carries a capped excerpt of what the command
printed, collapsed until you click it. Full runbook in
[`docs/OPERATIONS.md`](docs/OPERATIONS.md); the design is
[`docs/MULTIPLAYER.md`](docs/MULTIPLAYER.md).

## Model intelligence (optional, degradable)

Put `ANTHROPIC_API_KEY` in `hub/.env` (gitignored; copy `hub/.env.example`) for the slow-path model calls (adjudication,
semantic conflicts, stale-context, notice compaction, handoff packets); an
OpenAI-compatible endpoint (`HQ_API_KEY`/`NVIDIA_API_KEY`) works as a fallback
provider. **With no key at all, every model path degrades to a deterministic
fallback and the product remains fully functional** — leases, sync, contracts,
notices, and the board never depend on a model.

## Verify

```bash
cd hub && npm run typecheck        # strict TS over the hub sources and the board's .tsx
npm test                           # offline unit suites: core (+ the §16 tone lint), hooks, sync,
                                   #   contracts, slowpath, mcp, board, ops, instrumentation
npm run test:integration           # full offline loop: real git origin, simulated agents, deny/defer/sync/revert
npm run test:drawer                # the session drawer in a real browser (needs playwright; not in CI)
node scripts/e2e-live.mjs          # two REAL Claude Code sessions colliding via installed hooks (needs `claude`)
cd ../cli && npm test              # offline CLI suites: settings/.mcp.json/CLAUDE.md generation, L1 cache
                                   #   guard, micro-commits, pre-commit tier, status --sessions, reset
```

CI runs everything except the live e2e and the browser-driven drawer run, and
additionally asserts that the committed bundles (`hub/board/dist`, `cli/dist`)
match their sources — both are committed so a fresh clone serves the board and
runs the hook with no build step. The drawer is still covered in CI without a
browser: `hub/test/board.test.ts` renders the real component tree through
`react-dom/server` and asserts on it (see `docs/OPERATIONS.md` → Testing).

## Layout

| Path | What |
| --- | --- |
| `hub/` | The coordination hub: fast path, sync engine, contracts, slow-path intelligence, MCP server, the graph board. Publishes as `switchboard-hub` |
| `cli/` | `switchboard` CLI + the agent-side hook bundle (`init`, `join`, `task`, `profile`, `status`, `reset`, fallback tiers) — see `cli/README.md`. Publishes as `switchboard-agent` |
| `scripts/demo.mjs` | Stands up a complete demo: fixture repo, bare origin, hub, N clones, tasks |
| `scripts/report.mjs` | The coordination report, read from the hub's WAL: what this hub landed, rescued, adjudicated and denied over a period |
| `SWITCHBOARD_FEATURES.md` | The product spec (Parts I–VII are implemented; Part VIII is the explicit not-yet list) |
| `ARCHITECTURE.md` | How the spec maps to this codebase, and every platform-reality decision |
| `docs/OPERATIONS.md` | Runbook: configuration, latency budget, degradation tiers, operator controls, troubleshooting |
| `docs/DEMO.md` | The demo-day script: setup, four beats, and the failure playbook |
| `docs/SAAS_UPGRADE.md` | The ordered path from this demo-day system to a hosted, multi-tenant product |
| `web/` | The release site: the scroll story, the live board demo (`/board`), and the design-token port contract (`/tokens`). Static, Vercel-deployed from main |

## Security model, stated honestly

- The public repo carries **no secrets**: hook config, the MCP registration and
  the hub URL are committed; per-clone identity lives in gitignored
  `.switchboard/local.json`, and model keys live in gitignored `hub/.env`.
- The board requires the capability key and everything that drives an agent
  requires a per-human operator token (both constant-time compared, both stored
  hashed or 0600 in the hub's data dir).
- **Every `/v1/hooks/*` request presents a clone token** — one checkout on one
  machine is one clone, and a clone gets its token by exchanging the hub's join
  key once (`switchboard join`). An unknown token is a `401` that records nothing
  and creates nothing. A `401` never blocks an edit: the hook fails open exactly
  as a network error does, so an unenrolled clone is ungated and invisible rather
  than broken. The full contract, including what this closed and what it does not,
  is `docs/AUTH.md`.
- **MCP presents the same clone token, as an `Authorization` header.** The
  committed `.mcp.json` carries no secret — its header is a
  `${SWITCHBOARD_CLONE_TOKEN:-}` template, and `switchboard join` writes the real
  value into gitignored `.claude/settings.local.json`, so even the first session
  in a fresh clone is strongly bound. A clone that has not joined falls back to
  the `sessionId` **and** `sessionKey` pair each tool accepts: the id is a name
  (peers can read it); the key is derived from the clone's token and the
  session's registration epoch, is stated only in that session's own SessionStart
  context, and stops working when the session ends. What the key cannot defend
  against is a reader of the agent's own context — possession is proven at
  SessionStart, with the per-user hardening path in `docs/SAAS_UPGRADE.md` §3.
- The hub pushes only `switchboard/*` branches. `main` merges stay human.
- Enforcement is honest about its limits: it degrades (never silently), and the
  spec's Part VIII lists what is deliberately unmeasured or unbuilt.
