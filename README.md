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
│  the board: projector dashboard at /board#k=<key>                                    │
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
- **Everything is visible.** The board shows every session's lane — held paths,
  intent, TTL, divergence from live, health — plus the task graph, contract
  lifecycles, an activity feed, and a flash zone for denials and conflicts.
  Legible on a projector from twenty feet. No login; the key rides the URL.

Claude Code sessions need zero configuration: hooks ship in the repo, a session
registers itself on start, and enforcement works even under
`--dangerously-skip-permissions`. If the hub is unreachable, everything fails
open in tiers (local lease cache → git pre-commit guard) — a coordination plane
must never be able to brick a team.

## Quickstart

**One-time install** — clone this repo and put the `switchboard` CLI on PATH:

```bash
git clone https://github.com/abc000cool/roster
cd switchboard/cli && npm install && npm run build && npm link
```

(Prefer not to `npm link`? Every `switchboard <command>` below also runs as
`node <switchboard>/cli/dist/switchboard.mjs <command>`.)

**One person runs the hub** (any machine the team can reach):

```bash
cd <switchboard>/hub && npm install
npx tsx src/index.ts start --repo git@github.com:you/your-repo.git \
  --base main --test "npm test" --port 7420
# prints the board URL: http://<host>:7420/board#k=<key>
```

**Once per repo** — install the hooks and commit them:

```bash
cd ~/work/your-repo
switchboard init --hub http://<hub-host>:7420
git add -A && git commit -m "Add switchboard" && git push
```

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
…all 12 in the spec §23) — registered automatically at first session start.

## Model intelligence (optional, degradable)

Put `ANTHROPIC_API_KEY` in `hub/.env` (gitignored; copy `hub/.env.example`) for the slow-path model calls (adjudication,
semantic conflicts, stale-context, notice compaction, handoff packets); an
OpenAI-compatible endpoint (`HQ_API_KEY`/`NVIDIA_API_KEY`) works as a fallback
provider. **With no key at all, every model path degrades to a deterministic
fallback and the product remains fully functional** — leases, sync, contracts,
notices, and the board never depend on a model.

## Verify

```bash
cd hub && npm test                 # offline unit suites: leases, fast path, notices, sync, contracts, MCP, board
npm run test:integration           # full offline loop: real git origin, two simulated agents, deny/defer/sync/revert
node scripts/e2e-live.mjs          # two REAL Claude Code sessions colliding via installed hooks (needs `claude`)
cd ../cli && npm test              # offline CLI suites: settings generation, L1 cache guard, micro-commits, pre-commit tier
```

## Layout

| Path | What |
| --- | --- |
| `hub/` | The coordination hub: fast path, sync engine, contracts, slow-path intelligence, MCP server, board |
| `cli/` | `switchboard` CLI + the agent-side hook bundle (`init`, `task`, `profile`, L1/L2 fallback tiers) |
| `SWITCHBOARD_FEATURES.md` | The product spec (Parts I–VII are implemented; Part VIII is the explicit not-yet list) |
| `ARCHITECTURE.md` | How the spec maps to this codebase, and every platform-reality decision |
| `docs/OPERATIONS.md` | Runbook: configuration, latency budget, degradation tiers, troubleshooting |
| `docs/SAAS_UPGRADE.md` | The ordered path from this demo-day system to a hosted, multi-tenant product |
| `web/` | Static landing page (Vercel-deployable) |

## Security model, stated honestly

- The public repo carries **no secrets**: hook config and the hub URL are
  committed; per-clone identity lives in gitignored `.switchboard/local.json`.
- The board requires its capability key; hook endpoints trust the network they
  run on (a LAN or tunnel) — the documented demo-grade tradeoff, with the
  hardening path in `docs/SAAS_UPGRADE.md`.
- The hub pushes only `switchboard/*` branches. `main` merges stay human.
- Enforcement is honest about its limits: it degrades (never silently), and the
  spec's Part VIII lists what is deliberately unmeasured or unbuilt.
