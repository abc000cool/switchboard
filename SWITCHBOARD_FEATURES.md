# Switchboard — Full Feature Specification (v2)

**Pitch:** Switchboard lets several people run coding agents against one codebase at the same time — across different machines. It sees every edit before it lands, records and adjudicates collisions (refusing only on evidence, or pre-emptively under `--leases strict`), negotiates interfaces between agents before code is written, continuously merges completed work across machines, and keeps every agent's context fresh as the codebase changes underneath it.

**The sentence:** Every parallel-agent tool today runs N agents on one machine for one person. Switchboard runs N agents across M people's machines, on one repo, keeps them continuously in sync, and the work fits together *while it's being built* — not at the end.

**What changed from v1:** v1 was a pure coordination plane — it prevented conflicts but left integration to git at the end. v2 adds a hybrid sync layer (real-time contract intelligence + task-boundary code sync), contract negotiation, rollback, and a full status/notification system so agents actively collaborate rather than merely avoid each other.

**The design philosophy, in one line:** real-time for *information*, task-boundary for *bytes*. Agents learn about relevant changes the instant they happen; they receive the actual code only at stable, build-verified moments. This gives continuous awareness with stable ground to build on.

---

# Part I — Core Coordination

## 1. Implicit scope leases (core primitive)

A **scope lease** is an exclusive, time-limited, hub-granted right for one session to modify a set of paths.

**How it functions:** Leases are created without being requested. An agent edits `CartItem.tsx`; the `PreToolUse` hook fires before the edit lands; the hub creates a lease and stays silent, records a cross-clone overlap on the holder's lease and lets the edit proceed, or — on recorded evidence, or under `--leases strict` — refuses and explains (§3 Tier 1). The agent experiences coordination as a property of the repo rather than a protocol it must follow — enforcement never depends on the agent cooperating, knowing about Switchboard, or even being a well-behaved model.

**Lease lifecycle:**
- **Created** implicitly on first edit to an unclaimed path, or explicitly when a task is claimed (the task's `suggestedPaths` are pre-leased).
- **Refreshed** on every subsequent edit by the same session (TTL resets).
- **Expired** when the TTL lapses with no activity — the paths free automatically and any claimed task returns to the open pool.
- **Released** early and voluntarily via the `hub_release_scope` MCP tool.
- **Deferred** when the hub queues an edit behind a blocking lease instead of denying it outright (see §3, Tier 2).
- **Overlapped** (advisory mode) when a cross-clone edit on a held path is allowed to proceed: the editing session is recorded on the holder's lease (the overlaps ledger, refreshed per edit) and the pair's first overlap enqueues adjudication (see §3, Tier 1).

**Design rule carried over from v1:** if a feature can't be expressed as a lease operation or a query over the lease registry, question whether it belongs in the product. The lease registry is the source of truth everything else reads from.

**Why leases matter more in v2:** the hybrid sync layer (Part II) performs automated merging. Automated merging is normally dangerous because of conflicts — and leases keep the merge sets disjoint wherever no overlap was allowed, which under `strict` is everywhere. Where advisory mode allowed an overlap, the merge itself is the protection: separate clones are separate working trees, so a concurrent edit overwrites nothing before merge time, every merge is build-gated, and a squash-merge that genuinely conflicts lands *nothing* — the live branch is unchanged, the work stays on the session branch, and the conflict is recorded per path as the evidence that denies the next overlap there for 30 minutes (§3 Tier 1).

## 2. Two-speed architecture

The most important structural decision in the system. A model call inside a blocking hook costs 2–5 seconds per edit; multiplied across every edit from every agent, that makes the product unusable. So the architecture splits into two speeds.

### Fast path — blocking, target under 50 ms

Runs inside `PreToolUse`, synchronously, before the edit is allowed. Pure in-memory. No model call, no disk, no network beyond the request itself.

1. Resolve `session_id` → session → human.
2. Test the edit's `file_path` against every `held` lease.
3. No overlap → create lease, return `200` with an empty body (silent grant).
4. Overlap, same session → refresh TTL, return `200` empty.
5. Overlap, different session, coupled work (dependency exists) → `permissionDecision: "defer"`.
6. Overlap, different session, independent work → the escalation ladder (`--leases`, default `advisory`). With recorded evidence — an `incompatible` verdict on this pair, or a merge conflict on the path within the last 30 minutes — or under `strict`: `permissionDecision: "deny"` with a factual reason (an escalated denial cites its evidence; a strict denial states the lease facts). Otherwise the edit is allowed, the overlap is recorded on the holder's lease, both parties are told once, and the pair's first overlap enqueues adjudication.
7. Attach any queued notices for this session as `additionalContext`, within the notice budget (§17).

### Slow path — async, never blocks an edit

Runs on the hub after the hook response is already sent. Results are delivered on the *next* hook that fires for the relevant session. Everything intelligent lives here:

- **Adjudication** — when two sessions collide, one Claude call reads both intents, both recent diffs, and the context pack, then decides whether the work is genuinely incompatible or merely co-located, and proposes a split. Cached by intent hash.
- **Semantic conflict detection** (§3, Tier 3).
- **Contract drift analysis** (§13).
- **Stale-context detection** (§13).
- **Post-sync integration check** (§15).
- **Notice compaction** — more than four pending notices for one session → one Claude call collapses them into a single paragraph under 800 characters.
- **Handoff packet generation** (§14).
- **Integration signal** — `PostToolUse` on `Bash` reports build and test exit codes; failures are correlated to recently active leases and surfaced on the dashboard.

"We separated permission from judgment" — the lock is deliberately dumb and instant; the intelligence runs behind it and never adds latency to an edit.

## 3. Conflict handling — three tiers

### Tier 1 — Prevention, escalated on evidence (deterministic)

Overlap on a held lease → the escalation ladder (`hub/src/fastpath.ts`; mode set by `--leases`, default `advisory`). In advisory mode the overlap is **allowed** — each clone works its own branch, so nothing is overwritten before merge time — recorded on the holder's lease, stated once to each party, and adjudicated (§2 slow path; a hub with no model provider records the overlap but produces no verdict, so its only advisory-mode denials are conflict-backed). A deny needs recorded evidence: an `incompatible` verdict on this exact pair, or a real merge conflict on the path within the last 30 minutes; a `co_located` verdict blocks nothing, ever. Under `strict`, every cross-clone overlap is denied pre-emptively, the pre-ladder behavior. Either kind of denial is a factual string that tells the denied agent everything it needs to re-plan on its own — who holds the path, on which machine, until when, what their recorded intent is, and (strict) which sibling paths are currently free and which tasks are open and unassigned; an escalated denial cites its evidence instead. The denied agent picks up alternative work without human intervention. Fast path only; in-memory; no model — the verdicts the ladder consumes were produced earlier, asynchronously.

The measured basis for advisory-by-default: three controlled trials in which every pre-emptively denied edit merged cleanly under git while strict-style blocking cost ~4x in wall-clock and dollars at small scale (`docs/DENIALS.md`, which also holds the simulated strict-mode record).

### Tier 2 — Coupling and sequencing

**Contract drift.** A lease over a path that *defines* a registered contract → notices queued for every session holding a consumer path. Two agents in different files, about to break each other, warned before it happens. This is the failure git cannot see.

**Dependency sequencing (defer over deny).** When work is genuinely coupled, a lock just serializes, and serialization is not coordination. For coupled work the hub returns `defer` instead of `deny`: the edit is queued, the dependency is recorded, and when the blocking lease releases, the deferred session receives a notice carrying the new contract shape. Refusal becomes ordered handoff. Defer-over-deny is the default for any collision where a `dependsOn` edge or a shared contract links the two tasks.

**Derived contract registry.** The contract graph is derived, not seeded: a lightweight parse over `export` statements and route definitions at hub startup (and re-run after each sync) builds the registry of HTTP routes, shared types, component props, and env vars, each with its defining file and consumer files.

### Tier 3 — Semantic conflict detection

One Claude call over every active session's `lastPrompt`, `intent`, held paths, and the context pack, asking: which pairs of these workstreams will produce incompatible results even where they touch no common file?

The canonical example: agent A's intent is "add optimistic cart update," agent B's is "add loading spinner to add-to-cart." Different files. No lease conflict. Guaranteed fight over the same interaction state. Only a model can catch this, and nothing else on the market produces it.

Fires on `Stop`, on lease grant, and after every task-boundary sync (§15 extends this tier to merged code). Cached by intent-set hash so unchanged workstream sets never re-trigger a call.

---

# Part II — Hybrid Sync Layer

The headline addition in v2. The problem it solves: an agent working against a stale snapshot of the repo makes decisions for an hour based on code that no longer exists, then discovers everything at push time and reworks it all at the end. The hybrid model kills that failure mode twice over — contract *information* streams to agents in true real time, while *code* syncs automatically at task boundaries, build-verified and guaranteed conflict-free.

Deliberately **not** built: per-edit real-time code sync. Pulling half-finished work-in-progress breaks other agents' builds mid-task, and the real-time information layer already covers the awareness need. Task-boundary sync is the stability/freshness sweet spot.

## 4. Micro-commits (attributed action log)

**What it does:** every agent edit becomes a git commit on a session-local work branch, attributed to the session that made it.

**How it functions:** an async `PostToolUse` hook (never blocks the edit) stages and commits the changed file with a structured message: `[switchboard] session=<sid> task=<taskId> <one-line summary>`. Commits accumulate on a per-session branch (`switchboard/<sessionId>`), invisible to other machines until a sync point.

**What it enables downstream:**
- **Attribution** — every line change traces to a session, task, and human.
- **Session-level revert (§7)** — reverting one agent's task is a range revert over its commits.
- **Handoff packets (§14)** — the diff for a completed task is precisely delimited.
- **Divergence meter (§8)** — "commits behind" is directly measurable.
- **Lease history** — the append-only record of how the team's humans and agents actually divide work.

## 5. Task-boundary sync

**What it does:** when a session completes a task (its `Stop` hook fires with the task marked done, or the agent claims a new task), its accumulated micro-commits are squash-merged to the shared live branch (`switchboard/live`), pushed, and every other machine pulls automatically.

**How it functions, step by step:**
1. **Sync trigger** — task completion, explicit `hub_release_scope`, or a manual `hub_resync`. Not on a timer, and never mid-task.
2. **Build gate (§6)** — the hub verifies the completing session's work builds green before anything is broadcast.
3. **Merge to live** — the session's commits land on `switchboard/live` as one squashed, attributed commit. Guaranteed clean: leases made the edit set disjoint from everyone else's held paths for the entire duration of the task.
4. **Broadcast** — the hub emits a `sync_event` notice to every session: which files changed, which contracts were touched, which task completed.
5. **Auto-pull** — each other machine's hook wrapper pulls/rebases `switchboard/live` under its own work branch at the next safe point (between tool calls, never mid-edit). Because pulled paths are disjoint from locally held paths, the rebase cannot conflict.
6. **Context refresh** — on the next hook that fires for each session, the agent receives the sync notice plus any handoff packet (§14) or stale-context flag (§13) the slow path produced.

**What makes this safe:** under `strict` leases, the set of paths a session has locally modified is exactly its held lease set, lease sets are mutually exclusive, and therefore any merge between a session branch and `live` touches disjoint files — automated merging without a merge engine. Under `advisory` leases (the default), an allowed overlap can put the same path on two session branches, so the invariant is enforced at the merge instead of before it: the squash-merge is build-gated, a genuine conflict lands nothing (`live` unchanged, every commit retained on the session branch, the disagreeing files named to the author), and the conflict is recorded per path as the ladder's escalation evidence (§3 Tier 1).

**Edge handling:**
- A session mid-task when a sync lands keeps working; under strict leases the pull only brings paths it doesn't hold; under advisory an overlapped path can arrive too, and the conflict-heat/verdict ladder is the guard.
- If a pull somehow fails (dirty state outside leased paths, network), the session's lane flips to a degraded sync badge and the human is notified; the agent keeps working on its held paths, which remain safe by construction.
- Deleted/renamed files are treated as edits to both old and new paths for lease purposes, so renames can't slip around the disjointness invariant.

## 6. Sync-point build gate

**What it does:** guarantees nobody ever pulls broken code. Green work broadcasts; red work stays quarantined with its author.

**How it functions:** at step 2 of every task-boundary sync, the hub (or the completing machine, hub-directed) runs the repo's build and test commands against the candidate merge of `session branch + live`. The hub already ingests build/test exit codes via the `post-bash` hook, so gating is wiring, not new machinery.

- **Green** → merge proceeds, broadcast fires, task flips to `done`.
- **Red** → the merge is held. The completing agent receives a notice carrying the failure output verbatim ("Build failed at sync point for T-01: <error>. The task remains in progress and its lease is retained."). The task stays `in_progress`, the lease does not free, dependent tasks stay blocked, and the dashboard shows the lane in a failing state. The agent fixes and re-triggers sync.
- **Flaky/timeout** → one automatic retry, then treat as red with the timeout noted.

**Why it's the single most important stability feature of v2:** the only genuinely new risk hybrid sync introduces is inheriting someone's broken state. The gate closes that risk completely — the live branch is green by construction, always.

## 7. Session-level revert

**What it does:** one command undoes everything one agent did on its current (or a named past) task. The rollback capability v1 explicitly lacked, obtained nearly for free from micro-commits.

**How it functions:**
- **`hub_revert_session_task`** (MCP tool, also a dashboard button): the hub identifies the commit range for `(session, task)`, generates the revert, and lands it through the same build gate as any sync — a revert that breaks the build is held just like any other red merge.
- **Dashboard button** — a human can nuke an agent's bad task from the projector view without touching a terminal. Confirmation required; the action is attributed in the activity feed.
- **Scope handling** — after revert, the task returns to `open`, its lease frees, and a `finding`-class notice tells the room what was reverted and why (reason string required from the invoker).
- **Downstream awareness** — if the reverted task had completed and dependents had already started building on it, the stale-context detector (§13) flags every affected session: the contract shape they were given no longer exists.

**Limits stated honestly:** revert is at task granularity, not per-edit; and it cannot un-ring semantic bells — an agent that read the reverted code retains the memory of it, which is exactly why the stale-context flag accompanies every revert.

## 8. Divergence meter

**What it does:** turns "is everyone actually in sync?" from a guess into a glance.

**How it functions:** each dashboard lane shows (a) how many commits its machine is behind `switchboard/live`, and (b) time since its last successful pull. Values come free from the sync layer's bookkeeping. Rendering: a small counter plus a color ramp — zero/seconds = calm, growing divergence = warm, a failed pull = alarm state matching the degraded badge. When a sync broadcast lands, the audience literally watches the lanes converge back to zero — a strong demo visual and a genuinely useful operational signal.

## 9. Pause-and-resync

**What it does:** an escape hatch when a human feels an agent drifting — cheaper than killing the session, which destroys all its accumulated context.

**How it functions:** invoked as `hub_resync` over MCP by the agent itself, or by a human via a per-lane dashboard control. The session:
1. Pauses at the next safe point (between tool calls).
2. Pulls `switchboard/live` fully.
3. Receives a **compacted change summary** — one slow-path Claude call over everything that changed since the session's last sync: files, contracts and their new shapes, completed tasks, reverts — under the notice budget.
4. Resumes with fresh ground truth and its full working memory intact.

Also fired automatically by the hub when stale-context detection (§13) scores a session's divergence above threshold — with a notice explaining why, never silently.

---

# Part III — Contract System

## 10. Contract handshake / negotiation

**The inversion:** v1 contract notices were one-directional — "the route changed, deal with it." The handshake makes agents agree on the interface *before* either writes code, the way good human teams work. Instead of the frontend reacting to backend changes, both converge on the shape first and build to it in parallel.

**How it functions:**
1. **Proposal.** An agent about to define a contract declares it — explicitly via `hub_propose_contract`, or implicitly when the hub sees a lease granted over a path that defines a contract touched by other sessions' tasks. The declaration carries the proposed shape: "POST /api/cart/items, payload `{ productId: string, variantId: string, qty: number }`."
2. **Broadcast.** The hub marks the contract `proposed` (with a version bump if it already existed) and routes notices to every session whose claimed task consumes or co-defines it — as facts, per the communication protocol: "Contract POST /api/cart/items v1 proposed by Ansh's session: <shape>. Settling window closes in 90 seconds."
3. **Response.** Consumer agents may start building against the proposed shape immediately, or push back via `hub_respond_contract` / `hub_send_note`: "T-02 also requires a `quantity` field on the response." Pushback re-broadcasts to all parties; the proposer amends or the adjudicator weighs in async if the parties disagree.
4. **Settling.** The proposal flips to `agreed` when the settling window closes or when every currently-active session whose task touches the contract has had a hook fire since the proposal — whichever comes first. Silence is consent; nobody is ever parked waiting on a session that isn't engaging. A change proposal whose only difference from the settled shape is added **optional** members settles the moment it opens, with one notice to consumers and no window (`--auto-agree`, default `on`; `off` restores the window for every proposal) — required additions, retypes, removals, and any shape the member parser cannot split with confidence always get the full negotiation.
5. **Implementation.** When the defining code lands through a build-gated sync, the contract flips to `implemented` and its `version` is pinned to that sync.

**Contract lifecycle:** `proposed → agreed → implemented → changed` (a change re-enters at `proposed` with a version bump).

## 11. Late-joiner behavior

What happens when one agent has been working for five minutes and another joins.

**Settled state is inherited as fact.** `SessionStart` already seeds each new agent with board state via hook stdout. In v2 that seed includes the full contract registry with lifecycle states. Everything `agreed` or `implemented` arrives as established fact — "Contract POST /api/cart/items: agreed, defined by Ansh's session, shape X" — and no negotiation reopens. The late agent builds against it, like a human joining after standup and reading the notes.

**Open proposals are joinable.** Any contract still in `proposed` status when the late agent registers includes the late agent as a party if its claimed task touches the contract. It can push back through the same channel as anyone else, inside the remaining settling window.

**Conflicts with settled contracts go through change proposals, never unilateral edits.** If the late agent's task genuinely needs an `agreed` contract to be different, it cannot silently reopen it — other agents may have already written code against it. Its move is a change proposal: the contract bumps to a new `proposed` version, notices fire to every definer and consumer session ("Contract X v2 proposed by C's session: adds field Y"), and the adjudicator arbitrates async if the definer objects. Deliberately the same code path as "requirements changed mid-build" — one mechanism covers both.

**The settling-window rule that keeps this sane:** proposals settle among *currently active* sessions only, on a short window (60–90 seconds or all-relevant-sessions-heard, whichever is first). Late joiners inherit settled contracts as facts, with the change-proposal path as recourse. The first agent on a four-person team never waits for laptops that aren't open yet.

## 12. Contract drift warnings

The v1 mechanism, retained and strengthened by the lifecycle. A lease granted over a path that defines a registered contract → notices queued for every session holding or tasked with a consumer path, before any breaking edit lands: "api/routes/cart.ts was modified by Dev's session 4 minutes ago. It defines POST /api/cart/items, which this file consumes. The request payload now includes a variantId field."

In v2, an *unproposed* drift — an agent editing a definer file without a handshake — automatically opens an implicit proposal on the contract, folding rogue changes back into the negotiation machinery instead of letting them bypass it.

## 13. Stale-context detection

**The problem it solves:** between syncs, an agent can keep confidently building on assumptions that just became false — the original backend/frontend horror story in miniature.

**How it functions:** after every sync lands (and after every revert), the slow path cross-references what changed against every active session's state: its `lastPrompt`, recorded intent, held paths, and the contracts its task consumes. Where a session's recorded context references a contract or file whose shape just changed, the hub queues a targeted flag, delivered on the session's next hook:

> "Files synced 40 seconds ago include api/routes/cart.ts. Your recorded intent references POST /api/cart/items. That route's request payload changed in the sync: variantId is now required. The shape your current work assumes is no longer current."

Severity scales with divergence: a single touched contract is a `warn`; several, or a revert of code the session built on, scores high enough that the hub auto-triggers pause-and-resync (§9) with the flag as the stated reason. Detection is a lookup over the contract graph first (cheap, deterministic), with a model pass only for fuzzy intent-to-contract matching.

## 14. Task handoff packets

**What it does:** when a task with dependents completes, the dependent agent starts with exactly what changed instead of re-reading code to figure it out.

**How it functions:** on a build-gated sync of a task that has `dependsOn` children, the slow path generates a short packet from the task's precisely-delimited micro-commit diff plus its contract deltas:

> "T-01 done: POST /api/cart/items now accepts variantId (string, required). api/types.ts exports CartItemInput with the new field. tests/fixtures/cart.ts updated to match. T-02 is unblocked."

The packet is injected into each dependent session's context on its next hook (or at claim time, if the dependent task is picked up later), counted against the notice budget at `sequencing` priority, and stored on the task so any future claimant receives it too. This is the ordered-handoff half of defer-over-deny made concrete: the dependency doesn't just unblock, it arrives with its own briefing.

## 15. Post-sync integration check

**What it does:** catches "both technically fine, jointly wrong" at the earliest moment it's detectable.

**How it functions:** after each task-boundary merge, one async adjudicator call runs over the *combined state* — the newly merged diff plus every other session's in-flight intent and recent edits — asking: does the work that just landed actually compose with the work still in progress? It's Tier 3 semantic conflict detection pointed at merged code + active intents instead of intents alone.

Findings route as `semantic_conflict` notices to the affected in-flight sessions ("The T-01 code that just synced debounces cart updates at 300ms. Your recorded intent adds optimistic updates to the same interaction; these strategies conflict at the state layer."), and to the dashboard flash zone. Cached per (sync revision, intent-set hash) so repeat hooks don't re-bill the same question.

---

# Part IV — Communication, Status & Notifications

## 16. Agent communication protocol: factual state, never imperatives

The hub talks to agents, not humans, and that is its own discipline. All agent-facing text is a **factual statement of state** — no commands, no policy language, no second person. The concrete reason: imperative out-of-band text reads as a prompt-injection attempt, and the agent surfaces it to its human instead of acting on it. A denial shown to the user instead of triggering a re-plan looks identical to a broken product.

| Don't write | Write instead |
| --- | --- |
| "Do not edit this file." | "This file is leased by Maya's session until 14:32." |
| "You must claim scope first." | "No lease exists for this path under your session." |
| "Take task T-07 instead." | "T-07 is open and unassigned." |
| "Wait for the type to be defined." | "T-01 defines CartItem.variantId and is in progress." |

State first, options as facts, conclusion left to the agent. Every agent-facing string in every feature above — denials, sync events, handoff packets, stale-context flags, contract proposals — is written and reviewed against this rule.

## 17. Notice budget & MCP overflow channel

The push channel to agents (`additionalContext` / hook stdout) is platform-capped at 10,000 characters, and overflow silently degrades into an unopened file path. Four mechanisms, in order:

1. **Hard budget: 4,000 characters per response.** Asserted in code; over-budget content is dropped whole by priority, never truncated mid-sentence, and every drop is logged.
2. **Priority ordering.** `block > semantic_conflict > peer_disconnected (dependency) > contract_changed > sequencing > sync_event > finding > help_wanted > info > progress`. Fill until spent; a blocking notice always gets through.
3. **Deduplication.** By `(kind, relatedSessionId, contractName)` — the same contract warning never ships twice; newest wins.
4. **MCP as overflow.** Anything that doesn't fit collapses to one line — "Switchboard: 3 additional notices pending. hub_get_notices returns full detail." — and the agent pulls at will. Hooks are the budget-constrained push channel; MCP is the unlimited pull channel. Pushing pointers and pulling detail is how the two surfaces are meant to divide labor.

Additional rules: never push board state (that's `hub_get_board`'s job — push only deltas relevant to *this* session); compact pile-ups of 4+ notices into one sub-800-character paragraph on the slow path; assert, don't hope.

## 18. Expanded event taxonomy

The full set of notice kinds and what each does:

| Kind | Fires when | Routed to |
| --- | --- | --- |
| `overlap_denied` | Tier 1 denial | The denied session + dashboard |
| `semantic_conflict` | Tier 3 or post-sync check finds incompatible workstreams | Both affected sessions + flash zone |
| `contract_proposed` | Handshake proposal or change proposal opens | Every definer/consumer session |
| `contract_changed` | Contract drift, or a contract flips lifecycle state | Consumer sessions |
| `sequencing` | Defer resolution, handoff packet, dependency unblocked | The dependent session |
| `sync_event` | Task-boundary sync lands, pull completes, revert lands | All sessions (one line) + dashboard |
| `stale_context` | Session's assumptions invalidated by a sync or revert | The affected session |
| `peer_disconnected` / `peer_reconnected` | A session goes stale/gone or returns | Dashboard always; sessions whose tasks or contracts depend on the peer ("Dev's session on dev-mbp went stale 30s ago; T-01 paused; its lease on api/routes/cart.ts frees in 60s") |
| `agent_error` | API errors, repeated tool failures, retry loops detected via hook patterns | Dashboard always; dependent sessions only |
| `finding` | An agent flags something relevant to others — a bug in shared code, a build gotcha, a needed env var | Targeted: a session, everyone touching a path, or the room |
| `help_wanted` | An agent declares itself blocked | Whoever holds the blocking lease or owns the relevant area per the context pack |
| `progress` | Lightweight task status, inferred automatically from edit counts and build signals — agents don't self-report | Dashboard only, by default |
| `info` | Everything else | Dashboard; sessions only if targeted |

## 19. Two-audience routing (the design rule that keeps this sane)

**The dashboard gets everything.** Firehose. Humans filter visually; it costs zero agent context.

**Agents get only what is actionable for their current task.** The hub filters every notice against the receiving session's held paths, claimed task, dependency edges, and consumed contracts before it ever enters the push queue. A frontend agent doesn't hear that a fixture agent had one API timeout; it absolutely hears that the backend agent it depends on disconnected mid-task. Relevance routing is a lookup over the dependency and contract graphs — deterministic, no model call.

Without this rule, "lots of status updates" and the 4,000-character budget are at war: an unfiltered system drowns blocking notices in progress chatter and burns every agent's context on noise. Routing is what lets the system be chatty *and* safe.

## 20. Agent-to-agent collaboration loop

The concrete mechanics of "working through issues together":

- **`hub_send_note`** — free-form message with an explicit target: one session, every session touching a path or contract, or the whole room. Delivered as factual relay: "Note from Maya's session: the cart fixture assumes an empty variant list; T-05 will update it after T-01 lands."
- **`finding`** — the structured version, carrying an optional related path/contract so routing can be automatic.
- **`help_wanted`** — blocked-agent broadcast routed to the session most able to unblock (blocking-lease holder first, then area owner from the context pack).
- **Contract responses** (§10) — pushback and amendment on proposals.
- **The exchange is visible.** Every note, finding, and response lands in the dashboard activity feed colored by actor, so humans watch agents coordinate in real time — and can step in via the same `hub_send_note` channel from a small dashboard input if they choose.

---

# Part V — Reliability & Session Lifecycle

## 21. Layered availability fallback (L0–L3)

HTTP hooks fail open by platform design — if the hub is unreachable, the edit proceeds, and this cannot be turned off. Position: that is the correct default; a coordination plane in the write path of every edit must never be able to brick a team. Enforcement therefore degrades in tiers rather than vanishing:

| Tier | Mechanism | Active when | Guarantee |
| --- | --- | --- | --- |
| **L0** | HTTP hook to live hub | Normal | Authoritative: real-time leases, notices, adjudication, sync |
| **L1** | Local lease-snapshot cache + fallback command hook | Hub unreachable | Blocks edits to paths the hub's snapshot reported enforceable within the last 90 seconds (every held path under `strict`; only verdict- or conflict-escalated paths under `advisory` — the tiers hold no policy of their own); never grants, only denies or stays silent |
| **L2** | Git pre-commit hook | Always | Refuses a commit containing changes to paths another session leased |
| **L3** | Recorded demo video | Presentations | The demo runs regardless |

L0 and L1 fire in parallel on the same `PreToolUse` event; hook precedence (deny > defer > ask > allow) means either can block with no extra wiring. The cache is seeded at session start and refreshed by an async `PostToolUse` script after every edit, so it is never more than one edit stale. A stale cache (>90s) is treated as untrustworthy and fails open by design — bounded degradation, honestly stated.

**Sync-layer degradation:** with the hub down, task-boundary syncs simply don't trigger — sessions keep accumulating micro-commits locally, leases hold via L1, and syncs flush when the hub returns. Availability loss costs freshness, never correctness.

## 22. Session lifecycle

- **Zero-config registration.** Hook config ships in `.claude/settings.json`, committed to the repo — every clone joins on session start. A `SessionStart` script registers the session (ID, hostname, human, cwd) and seeds the local fallback cache. Every hook carries an explicit short timeout (3s; 5s for start and async refresh) so a wedged hub can never freeze an agent for the platform-default ten minutes.
- **Board-state context seeding.** `SessionStart` stdout is injected into agent context, so every agent opens with the current board: open tasks, active sessions and intents, held scopes, and — in v2 — the full contract registry with lifecycle states (the late-joiner mechanism, §11).
- **Intent capture.** `UserPromptSubmit` hooks record what each human asked for; intents power the board's lane display, adjudication, semantic conflict detection, and stale-context matching.
- **Disconnect handling.** Missed heartbeats walk a session through `active → idle → stale → gone`. At stale, `peer_disconnected` notices route to dependents; at gone, leases free, in-progress tasks return to the pool with their micro-commits preserved (a resuming session, or a different one, picks up the branch rather than the work vanishing).
- **Bypass-proof.** `PreToolUse` fires even under `--dangerously-skip-permissions`, so hub enforcement survives permission bypass.

---

# Part VI — Surfaces

## 23. MCP tool surface

Remote MCP server over Streamable HTTP (stdio can't cross machines). Voluntary pull channel + action surface. Every tool uses a Zod input schema, an output schema, and structured content on responses.

| Tool | Purpose | Read-only |
| --- | --- | --- |
| `hub_get_notices` | Full detail when a push was budget-truncated — the load-bearing overflow valve | yes |
| `hub_get_board` | Open tasks, active sessions with machine and intent, held scopes, sync state | yes |
| `hub_get_contract` | A contract's current shape, lifecycle status, version, definer, consumers | yes |
| `hub_claim_task` | Take a task; receive its `suggestedPaths` (pre-leased) and any stored handoff packet | no |
| `hub_release_scope` | Release a lease early; triggers a task-boundary sync if the task is done | no |
| `hub_send_note` | Message a session, everyone on a path/contract, or the room | no |
| `hub_propose_contract` | Open a contract proposal or change proposal with a declared shape | no |
| `hub_respond_contract` | Accept, or push back with required amendments, inside the settling window | no |
| `hub_report_finding` | Structured `finding` with optional related path/contract for auto-routing | no |
| `hub_request_help` | Declare blocked; routed to the blocking-lease holder or area owner | no |
| `hub_resync` | Pause-and-resync: pull everything, receive a compacted change summary, resume | no |
| `hub_revert_session_task` | Revert all micro-commits for a (session, task); build-gated like any sync | no |

## 24. Dashboard (the board)

Legible on a projector at 1280×720 from twenty feet. Dark background, two accents plus per-human colors, nothing under 16px, no login. One real agent terminal always visible beside it — the board is the aggregate; the proof is an agent receiving hub guidance and changing course.

**Per-session lanes (horizontal, one per session):**
- Header: human name, machine hostname, agent kind, color dot, and badges: L0/L1 degraded, sync-failed.
- Body: current task, held paths in mono, intent line, TTL bar, last three events.
- **Rich status line** — `working / blocked / waiting-on-sync / erroring / re-planning / stale`, plus last error and API health when relevant.
- **Divergence meter** (§8) — commits behind live + time since last pull, color-ramped.

**Center:** task board with dependency arrows, the feature being built, live build status, and the **contract panel** — every registered contract with its lifecycle state, so a proposal opening and settling is visible to the room.

**Bottom:** activity feed, newest first, colored by actor — including agent-to-agent notes, findings, and contract negotiations as they happen.

**Notifications panel:** distinct from the activity feed — the operational stream (disconnects, agent errors, build-gate failures, help-wanted), filterable by severity, with per-lane drill-down.

**Notice flash zone:** a denial, semantic conflict, or contract proposal takes over a large region for three seconds in its severity color, in full, readable from the back of the room.

**Human controls (minimal, deliberate):** per-lane pause-and-resync, the revert button (confirmed), and a one-line note input into `hub_send_note`. Nothing else — the board is a window, not a control panel.

## 25. Task management

Tasks carry title, area, `suggestedPaths`, `dependsOn` edges, status (`open / in_progress / blocked / done`), claimant, and — new in v2 — their stored handoff packet and micro-commit range once completed. The dependency graph powers defer-over-deny sequencing, handoff packets, disconnect impact routing, and (roadmap) contention-aware dispatch. Claiming pre-leases the suggested paths so an agent's first edit is never its first contact with the hub.

## 26. Context pack

At onboarding, each person pastes freeform text — role, strengths, ownership, preferences — and one Claude call parses it into a structured profile; a second field captures repo-level architecture and conventions. No external integrations.

Consumers: the **adjudicator** ("Maya owns the design system, Dev owns the API contracts" is what lets a collision resolve rather than merely refuse), **help-wanted routing** (area owners), contract-dispute arbitration, and task-suggestion ordering. Strictly non-critical by design: every profile lookup falls back to a default on any failure, and the acceptance test is that deleting the onboarding code entirely leaves the system fully functional.

---

# Part VII — Data Model (v2)

```ts
type ScopeLease = {
  id: string
  sessionId: string
  humanId: string
  taskId: string | null
  paths: string[]
  status: 'held' | 'released' | 'expired' | 'deferred'
  grantedAt: number
  expiresAt: number
  intent: string
  editCount: number
  commitRange?: { from: string; to: string }   // v2: micro-commit attribution
}

type Session = {
  id: string
  humanId: string
  humanName: string
  machine: string
  agentKind: 'claude-code' | 'codex' | 'other'
  status: 'active' | 'idle' | 'stale' | 'gone'
  lastSeen: number
  lastPrompt: string
  currentTaskId: string | null
  color: string
  sync: {                                      // v2
    workBranch: string
    behindLive: number
    lastPullAt: number
    lastPullOk: boolean
  }
  health: {                                    // v2
    state: 'working' | 'blocked' | 'waiting_sync' | 'erroring' | 'replanning'
    lastError?: string
  }
}

type Task = {
  id: string
  title: string
  area: 'frontend' | 'backend' | 'infra' | 'tests'
  suggestedPaths: string[]
  dependsOn: string[]
  status: 'open' | 'in_progress' | 'blocked' | 'done'
  claimedBy: string | null
  handoffPacket?: string                       // v2: stored briefing for dependents
  commitRange?: { from: string; to: string }   // v2: enables revert after completion
}

type Contract = {
  id: string
  kind: 'http_route' | 'type' | 'component_prop' | 'env_var'
  name: string
  definedIn: string
  consumedBy: string[]
  version: number
  lastChangedBy: string | null
  lifecycle: 'proposed' | 'agreed' | 'implemented' | 'changed'  // v2
  proposedShape?: string                       // v2: the declared shape under negotiation
  settlesAt?: number                           // v2: settling-window deadline
  parties: string[]                            // v2: sessions in the negotiation
}

type Notice = {
  id: string
  toSessionId: string | 'dashboard' | 'room'
  kind: 'overlap_denied' | 'semantic_conflict' | 'contract_proposed'
      | 'contract_changed' | 'sequencing' | 'sync_event' | 'stale_context'
      | 'peer_disconnected' | 'peer_reconnected' | 'agent_error'
      | 'finding' | 'help_wanted' | 'progress' | 'info'          // v2 taxonomy
  severity: 'block' | 'warn' | 'info'
  message: string                              // factual, per §16
  relatedSessionId?: string
  contractName?: string
  relatedPaths?: string[]                      // v2: powers relevance routing
  at: number
  delivered: boolean
}

type SyncEvent = {                             // v2
  id: string
  rev: number
  sessionId: string
  taskId: string
  files: string[]
  contractsTouched: string[]
  buildResult: 'green' | 'red' | 'timeout'
  kind: 'merge' | 'revert'
  at: number
}

type HubState = {
  rev: number
  repo: { name: string; branch: string; liveBranch: string }
  sessions: Record<string, Session>
  leases: Record<string, ScopeLease>
  tasks: Record<string, Task>
  contracts: Record<string, Contract>
  notices: Notice[]
  syncLog: SyncEvent[]                         // v2
  profiles: Record<string, TeamMemberProfile>
  repoContext: string
  activity: { at: number; text: string; sessionId?: string; severity: string }[]
  buildStatus: 'unknown' | 'passing' | 'failing'
  hubHealth: { lastAdjudicationMs: number; degradedSessions: string[] }
}
```

All in memory; `rev` increments on every mutation and the board re-renders on change. Every mutation appended to one JSONL file — in v2 this is no longer optional, because the sync log and lease history are the product's long-term moat: a record of how a team's humans and agents actually divide work.

---

# Part VIII — Non-Goals, Open Problems, Roadmap

## Deliberate non-goals

- **Not a merge engine.** Git still merges; Switchboard's leases just guarantee the merges are trivial. No CRDTs, no operational transforms, no semantic diff of code.
- **Not per-edit code sync.** Real-time bytes reintroduce the half-finished-code problem the build gate exists to prevent. Real-time is for information; task boundaries are for code.
- **Not a sandbox.** Agents write to real working trees.
- **No auth, no roles, no multi-repo** in the current scope.

## Known open problems (stated deliberately)

1. **Contention thrash.** Many agents on a small, dense codebase produce a denial storm — refused, re-planning, colliding again. Defer-over-deny and the handshake reduce it; they don't eliminate it. Believed answers, in confidence order: defer as the universal default; finer-than-file lease granularity (symbol/export level); contention-aware dispatch (the hub assigns work to minimize predicted overlap — it already has the graph); backpressure above a contention threshold. Until then, Switchboard is more valuable on a large codebase with wide separation than a small one with dense coupling.
2. **Enforcement is advisory.** The layered fallback narrows the window; it is not a hard guarantee. Hard enforcement via permission rules is a roadmap item, opt-in.
3. **False-denial rate — measured, and answered by the ladder.** File-level leases refuse some work that would have been safe. The rate was instrumented and measured (`docs/DENIALS.md`): 94–100% of pre-emptive denials were co-located in the lab runs, and in three live trials every pre-emptively denied edit merged cleanly under git while strict-style blocking measured ~4x in wall-clock and dollars. The escalation ladder (`--leases advisory`, now the default — §3 Tier 1) is the response; pre-emptive denial survives as `strict`. What replaces the rate as the open measurement is the advisory posture's own cost: wasted edits on pairs later judged `incompatible`.
4. **Revert can't erase memory.** A session that read since-reverted code retains it; the stale-context flag mitigates but cannot fully cure.

## Roadmap (do not build yet)

Hard enforcement via permission rules · symbol-level lease granularity · contention-aware dispatch · backpressure · plan branching (fork the plan, run two approaches, merge the winner) · cross-session memory (lease + sync history as the team's playbook) · automatic PR splitting per lease · agent-to-agent lease negotiation without hub arbitration · full persistence and replay · permissions and roles · multi-repo · mobile approval of deferred leases and contract proposals.
