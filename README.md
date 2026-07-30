# Switchboard

**Several people. Several coding agents. One repo. No collisions.**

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

- **Scope leases.** The first edit to a file silently grants that session an
  exclusive, TTL'd lease. A colliding edit from another machine is refused
  *before it lands*, with a factual reason: who holds it, until when, what they
  are doing, and which paths and tasks are free. Coupled work is *deferred*
  instead — queued behind the lease and released as an ordered handoff.
- **Two speeds.** The blocking decision is dumb and instant (in-memory, no model).
  Everything intelligent — collision adjudication, semantic conflict detection
  ("different files, same interaction — these two intents will fight"),
  stale-context flags, handoff packets — runs async and arrives on the next hook.
- **Hybrid sync.** Agents learn about relevant changes in real time; they receive
  the actual code only at task boundaries — squash-merged to `switchboard/live`,
  **build-gated so the live branch is green by construction**, and pulled
  automatically at safe points. Leases guarantee every merge touches disjoint
  files, so automated merging is always clean.
- **Contract negotiation.** Agents agree on interfaces *before* the code exists:
  propose a shape, consumers push back inside a settling window, silence is
  consent, late joiners inherit settled contracts as facts.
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

No repo of your own required. This builds a fixture repo on a local bare origin,
starts the hub, initialises N clones, and puts four overlapping tasks on the board:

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

**One-time install** — clone this repo and put the `switchboard` CLI on PATH:

```bash
git clone https://github.com/abc000cool/roster
cd roster/cli && npm install && npm run build && npm link
```

(Prefer not to `npm link`? Every `switchboard <command>` below also runs as
`node <switchboard>/cli/dist/switchboard.mjs <command>`.)

**One person runs the hub** (any machine the team can reach):

```bash
cd <switchboard>/hub && npm install
npx tsx src/index.ts start --repo git@github.com:you/your-repo.git \
  --base main --build "npm run build" --test "npm test" --port 7420
```

It refuses to start if it cannot clone the repo or establish `switchboard/live`,
then prints the board URL on localhost **and on every LAN address**, plus the
exact `switchboard init` line teammates should use. Use the LAN one — the hub URL
gets committed, so `localhost` there is a broken install for everyone else.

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
claude   # accept the workspace trust dialog — that's the whole setup
```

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
cd hub && node scripts/denial-report.mjs # measured false-denial rate from the WAL
```

The board carries the human controls: pause-and-resync a session, revert a landed
task (confirm + reason, re-gated), a note into the room, and two operator escape
hatches — force-release a wedged lease and cancel a task — both requiring a reason
and both board-only, never an agent tool. Full runbook in
[`docs/OPERATIONS.md`](docs/OPERATIONS.md).

## Model intelligence (optional, degradable)

Put `ANTHROPIC_API_KEY` in `hub/.env` (gitignored; copy `hub/.env.example`) for the slow-path model calls (adjudication,
semantic conflicts, stale-context, notice compaction, handoff packets); an
OpenAI-compatible endpoint (`HQ_API_KEY`/`NVIDIA_API_KEY`) works as a fallback
provider. **With no key at all, every model path degrades to a deterministic
fallback and the product remains fully functional** — leases, sync, contracts,
notices, and the board never depend on a model.

## Verify

```bash
cd hub && npm run typecheck        # strict TS, both packages have it
npm test                           # offline unit suites: core (+ the §16 tone lint), hooks, sync,
                                   #   contracts, slowpath, mcp, board, ops, instrumentation
npm run test:integration           # full offline loop: real git origin, simulated agents, deny/defer/sync/revert
node scripts/e2e-live.mjs          # two REAL Claude Code sessions colliding via installed hooks (needs `claude`)
cd ../cli && npm test              # offline CLI suites: settings/.mcp.json/CLAUDE.md generation, L1 cache
                                   #   guard, micro-commits, pre-commit tier, status --sessions, reset
```

CI runs everything except the live e2e, and additionally asserts that the
committed bundles (`hub/board/dist`, `cli/dist`) match their sources — both are
committed so a fresh clone serves the board and runs the hook with no build step.

## Layout

| Path | What |
| --- | --- |
| `hub/` | The coordination hub: fast path, sync engine, contracts, slow-path intelligence, MCP server, the graph board |
| `cli/` | `switchboard` CLI + the agent-side hook bundle (`init`, `task`, `profile`, `status`, `reset`, L1/L2 fallback tiers) — see `cli/README.md` |
| `scripts/demo.mjs` | Stands up a complete demo: fixture repo, bare origin, hub, N clones, tasks |
| `SWITCHBOARD_FEATURES.md` | The product spec (Parts I–VII are implemented; Part VIII is the explicit not-yet list) |
| `ARCHITECTURE.md` | How the spec maps to this codebase, and every platform-reality decision |
| `docs/OPERATIONS.md` | Runbook: configuration, latency budget, degradation tiers, operator controls, troubleshooting |
| `docs/DEMO.md` | The demo-day script: setup, four beats, and the failure playbook |
| `docs/SAAS_UPGRADE.md` | The ordered path from this demo-day system to a hosted, multi-tenant product |
| `web/` | Static landing page (Vercel-deployable) |

## Security model, stated honestly

- The public repo carries **no secrets**: hook config, the MCP registration and
  the hub URL are committed; per-clone identity lives in gitignored
  `.switchboard/local.json`, and model keys live in gitignored `hub/.env`.
- The board and the operator endpoint require the capability key (constant-time
  compared, persisted 0600 in the hub's data dir). Hook endpoints trust the
  network they run on (a LAN or tunnel) — the documented demo-grade tradeoff,
  with the hardening path in `docs/SAAS_UPGRADE.md`.
- Because `.mcp.json` is committed it cannot carry a per-clone token, so MCP
  callers identify themselves with a `sessionId` **and** a `sessionKey` when no
  token is present. The id is a name (peers can read it); the key is derived from
  the clone's machine token and the session's registration epoch, is stated only in
  that session's own SessionStart context and only to the clone that presented the
  token, and stops working when the session ends. Reading a session id therefore
  takes nothing. What the key cannot defend against is a reader of the agent's own
  context — it is a LAN-trust binding, with the hardening path in
  `docs/SAAS_UPGRADE.md`.
- The hub pushes only `switchboard/*` branches. `main` merges stay human.
- Enforcement is honest about its limits: it degrades (never silently), and the
  spec's Part VIII lists what is deliberately unmeasured or unbuilt.
