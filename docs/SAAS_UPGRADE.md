# From demo-day grade to SaaS grade

The shipped system is deliberately a **single-team, single-repo, operator-run hub**:
one process, in-memory state with a WAL, LAN-trust on the hook endpoints, a
capability-key board, and the operator's own git credentials. That is the right
shape for a team running its own coordination plane. This document is the ordered
path to a hosted, multi-tenant product. Each step is independently shippable and
they are sequenced so nothing has to be rebuilt twice.

## 1. Durable, partitioned state

**DONE at SQLite grade (2026-08-11, `hub/src/storage.ts`).** The hub writes
`<data-dir>/hub.db`: an `events` table (`tenant_id, rev, at, kind, payload`, PK
`(tenant_id, rev)` — the schema below, verbatim, with `tenant_id` already on every
row so §2 is a data migration no-op) plus a `snapshots` table. Snapshots land
every 1000 revs and at graceful shutdown, so a cold start replays `latest
snapshot + tail` instead of the full log; a first boot against a pre-SQLite data
dir imports `wal.jsonl` in one transaction and renames it `.imported`. The
in-memory `Store` is untouched — the database is durability, never the read path —
and the JSONL WAL remains as the fallback for a runtime without `node:sqlite`
(engines floor: Node >=22.13) and as the format the replay-semantics tests pin.
The report scripts read either format (`hub/scripts/lib/readwal.mjs`).

Remaining at SaaS grade: Litestream-style replication for offsite durability at
the operator's option, and Postgres when multi-node.

## 2. Multi-tenancy

Today: one process = one team+repo (`hub/src/config.ts`).

- Introduce `Tenant = {id, repoRemote, baseBranch, liveBranch, gateCmds}` and hold a
  `Map<tenantId, {store, repo, slowpath, contracts}>` — every subsystem is already
  constructed from injected deps in `hub/src/index.ts`, so instantiating N of them
  is wiring, not surgery.
- Route by tenant: hooks and MCP URLs gain a tenant segment
  (`/t/<tenantId>/v1/hooks/...`). `switchboard init` already bakes the hub URL into
  the repo config, so tenanted URLs deploy with zero client changes.
- Per-tenant hub-side clones under `<dataDir>/<tenantId>/repo` (the current layout
  already namespaces by repoKey — promote repoKey to tenantId).
- Isolate the slow path: one model-call queue per tenant with a global concurrency
  cap, so one team's adjudication storm cannot starve another's.

## 3. Real authentication

Much of what this section originally demanded has since shipped at self-hosted grade
(docs/AUTH.md, 2026-07-31 and 2026-08-11). The text below records what landed and what
genuinely remains — the original opening claim here ("hook endpoints trust the network")
stopped being true, and a security doc that overstates exposure misleads exactly like one
that understates it.

- **Hooks: DONE.** Every `/v1/hooks/*` request — and `/v1/tasks` and `/v1/profile` —
  presents a per-clone token minted at `switchboard join` against the hub's join key,
  as an `Authorization: Bearer` header, hashed at rest, revocable server-side. An
  unenrolled clone is ungated and invisible, never blocked (fail-open holds). L0 and L1
  merged into one command hook so the committed settings.json never carries a secret.
- **MCP: DONE.** The clone token moved from the `?t=` URL query to the `Authorization`
  header: the committed `.mcp.json` carries a `${SWITCHBOARD_CLONE_TOKEN:-}` header
  template, and the join step writes that env var into the gitignored
  `.claude/settings.local.json`, so connections are strongly bound from the first
  session. The `sessionId` + `sessionKey` fallback and the legacy `?t=` query remain
  accepted for un-joined and pre-template clones; **retiring both once a fleet has
  re-joined is the remaining MCP item**. The session key's honest limit stands
  meanwhile: possession proven at SessionStart, then carried in a context window.
- **Humans: OPEN.** OIDC (GitHub SSO is the natural IdP — the tenant's repo lives there).
  Map `humanId` to the IdP subject instead of `git config user.name`. One credential per
  checkout says nothing about which human is calling; this is what makes auth per-user,
  and it is what still gates SaaS.
- **Board: OPEN.** Replace the capability key with session-cookie SSO for the SaaS UI;
  keep the capability-key mode as "projector mode" (read-only, expiring link).

## 4. Hosted hub + TLS

Today: operator's machine, plain HTTP on a LAN.

- Any long-running-process host works (Fly.io/Railway/a VM). One container: node,
  git, the repo clones on a persistent volume. The hub is a single process by
  design — scale by tenant sharding, not by replicating one tenant's hub (the
  in-memory fast path assumes a single writer per tenant).
- TLS everywhere; hook timeouts (3–5s) already assume network RTT, but re-measure
  the fast-path budget from the team's region — placement near the team matters
  more than autoscaling.
- Liveness: `/healthz` exists; add `/readyz` gated on clone + WAL replay complete.

## 5. Git credentials done right

Today: the hub pushes `switchboard/*` with whatever credentials the operator's
machine has.

- Install a GitHub App per tenant with contents:write scoped to the one repo;
  the hub mints short-lived installation tokens for fetch/push. No human PATs.
- Branch protection on the tenant repo: allow the app to push only `switchboard/**`
  (the hub never touches `main` by design — keep it enforced, not conventional).
- Agent clones keep using each human's own credentials for their session branches —
  attribution stays per-human, and the hub never holds write access it doesn't need.

## 6. Hardening the surfaces

- Validate every hook/MCP/board payload with zod at the edge (MCP already does;
  port the same schemas to `hub/src/http/hooks.ts`).
- Rate-limit per session and per clone (the v1 codebase's fixed-window
  limiter pattern is in git history: `web/lib/ratelimit.ts` before the pivot commit).
- Backpressure: above a per-tenant denial-rate threshold, start deferring
  lease grants on hot paths (spec Part VIII names this as the contention answer).
- Audit: the WAL *is* the audit log — surface it per tenant (download + query).
- Quotas on the slow path: per-tenant model budget, small-model-only mode, and the
  existing deterministic fallbacks as the zero-budget floor.

## 7. Measure what the spec says to measure

Spec Part VIII, open problem 3: the false-denial rate decides whether finer-grained
leases are the next investment.

- **Done, single-tenant:** every denial is WAL-logged with path, both intents and both
  tasks, and the adjudicator's `incompatible | co_located` verdict is attached when it
  lands (`hub/src/denials.ts`). `hub/scripts/denial-report.mjs` turns a WAL into totals,
  adjudication coverage, the rate and the top contended paths; the board shows the same
  counts per session. Fast-path decision latency is likewise measured rather than
  claimed (`hub/src/latency.ts`, surfaced on `/healthz` and the board's top rail).
- **Still to do at SaaS grade:** run the same reduction per tenant on a schedule rather
  than by hand over a local WAL, and widen it — denials, defers, adjudicated-as-compatible
  ratio, gate failure rate, mean divergence at pull time — into a weekly per-tenant
  report. Once the WAL is a database (§1), that is a query, not a script.
- Only after those numbers exist across real teams, consider the roadmap items
  (symbol-level leases, contention-aware dispatch) — the spec explicitly defers them
  until measured, and one team's sample is not the answer.

## 8. What deliberately stays out

The spec's non-goals hold at SaaS grade too: no merge engine, no per-edit code
sync, no sandboxing of agent machines, no multi-repo coordination in one tenant.
Those change the product, not the deployment.
