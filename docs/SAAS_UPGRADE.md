# From demo-day grade to SaaS grade

The shipped system is deliberately a **single-team, single-repo, operator-run hub**:
one process, in-memory state with a WAL, LAN-trust on the hook endpoints, a
capability-key board, and the operator's own git credentials. That is the right
shape for a team running its own coordination plane. This document is the ordered
path to a hosted, multi-tenant product. Each step is independently shippable and
they are sequenced so nothing has to be rebuilt twice.

## 1. Durable, partitioned state

Today: one `HubState` in memory, rebuilt from `~/.switchboard-hub/<repoKey>/wal.jsonl`
(`hub/src/state.ts`, `hub/src/wal.ts`).

- Move the WAL to a database an operator can't lose: one `events` table
  (`tenant_id, rev, at, kind, payload jsonb`, PK `(tenant_id, rev)`) — the mutation
  design already treats every state change as a replayable `{kind, payload}` entry,
  so this is a storage swap, not a redesign. SQLite/Litestream is a fine first hop;
  Postgres when multi-node.
- Add periodic snapshots (`tenant_id, rev, state jsonb`) so cold starts replay from
  the last snapshot instead of the full log.
- Keep the in-memory `Store` exactly as-is per tenant: it is the fast path's <50ms
  guarantee. The database is durability, never the read path.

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

Today: hook endpoints trust the network (documented in OPERATIONS.md); MCP binds by
machine token in the URL **or, when no token is presented, by the `sessionId` +
`sessionKey` pair each tool accepts** (the committed `.mcp.json` cannot carry a per-clone
secret — see ARCHITECTURE §5b); the board and the operator endpoint use a capability key.
The session key is derived from the clone's machine token and the session's registration
epoch and is published only into that session's own context, so it is a real possession
check — but it is possession at SessionStart, proven once and then carried in a context
window, and the hook endpoints under it are unauthenticated. That combination is the
weakest link on this list and the reason §3 is not optional.

- **Hooks:** issue per-clone signed tokens at join (the flow already exists —
  `.switchboard/local.json` machineToken, registered at SessionStart). Move it into
  an `Authorization` header on every hook call; the native http hooks support a
  `headers` map with `${VAR}` expansion + `allowedEnvVars`, so `switchboard init`
  writes the header template and the join step exports the env var.
- **Humans:** OIDC (GitHub SSO is the natural IdP — the tenant's repo lives there).
  Map `humanId` to the IdP subject instead of `git config user.name`.
- **Board:** replace the capability key with session-cookie SSO for the SaaS UI;
  keep the capability-key mode as "projector mode" (read-only, expiring link).
- **MCP:** move the machine token from the URL query to the `Authorization` header
  (`.mcp.json` supports `headers` with `${VAR}` expansion); rotate on join, revoke
  server-side (the `machineTokens` table already exists in state). That is also what
  retires the `sessionId` fallback: once a committed `.mcp.json` can reference an env
  var the join step exports, the tools can be present in the first session *and*
  strongly bound.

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
