# Design specification

> **This is the original design spec, kept because the code cites it.** In code comments,
> "spec §N" and a bare "§N" mean this file. It describes intent, and in places the code
> took another route. Where they differ, the code and [ARCHITECTURE.md](../ARCHITECTURE.md)
> are right. Differences we know about are marked **Built differently**. Section numbers
> are fixed. Do not renumber them.

**The idea:** several people run coding agents against one codebase at the same time, on different machines. Switchboard sees edits before they land, records collisions and refuses only on evidence (or always, with `--leases strict`), lets agents agree on an interface before writing code, merges finished work continuously, and tells each agent when the code under it has changed.

**The design rule, in one line:** real time for *information*, task boundaries for *code*. Agents hear about a relevant change right away. They receive the code itself only at stable, build-verified moments.

---

# Part I: Core Coordination

## 1. Implicit scope leases (core primitive)

A **scope lease** is an exclusive, time-limited, hub-granted right for one session to modify a set of paths.

**How it functions:** Leases are created without being requested. An agent edits `CartItem.tsx`; the `PreToolUse` hook fires before the edit lands; the hub creates a lease and stays silent, records a cross-clone overlap on the holder's lease and lets the edit proceed, or, on recorded evidence or under `--leases strict`, refuses and explains (§3 Tier 1). The agent experiences coordination as a property of the repo rather than a protocol it must follow. Enforcement never depends on the agent cooperating, knowing about Switchboard, or even being a well-behaved model.

**Lease lifecycle:**
- **Created** implicitly on first edit to an unclaimed path, or explicitly when a task is claimed (the task's `suggestedPaths` are pre-leased).
- **Refreshed** on every subsequent edit by the same session (TTL resets).
- **Expired** when the TTL lapses with no activity. The paths free automatically and any claimed task returns to the open pool.
- **Released** early and voluntarily via the `hub_release_scope` MCP tool.
- **Deferred** when the hub queues an edit behind a blocking lease instead of denying it outright (see §3, Tier 2).
- **Overlapped** (advisory mode) when a cross-clone edit on a held path is allowed to proceed: the editing session is recorded on the holder's lease (the overlaps ledger, refreshed per edit) and the pair's first overlap enqueues adjudication (see §3, Tier 1).

**Design rule:** if a feature cannot be expressed as a lease operation or a query over the lease registry, question whether it belongs in the product. The lease registry is the source of truth everything else reads from.

**Why leases matter for sync:** the hybrid sync layer (Part II) performs automated merging. Automated merging is normally dangerous because of conflicts, and leases keep the merge sets disjoint wherever no overlap was allowed, which under `strict` is everywhere. Where advisory mode allowed an overlap, the merge itself is the protection: separate clones are separate working trees, so a concurrent edit overwrites nothing before merge time, every merge is build-gated, and a squash-merge that genuinely conflicts lands *nothing*: the live branch is unchanged, the work stays on the session branch, and the conflict is recorded per path as the evidence that denies the next overlap there for 30 minutes (§3 Tier 1).

## 2. Two-speed architecture

The most important structural decision in the system. A model call inside a blocking hook costs 2 to 5 seconds per edit; multiplied across every edit from every agent, that makes the product unusable. So the architecture splits into two speeds.

### Fast path: blocking, target under 50 ms

Runs inside `PreToolUse`, synchronously, before the edit is allowed. Pure in-memory. No model call, no disk, no network beyond the request itself.

1. Resolve `session_id` → session → human.
2. Test the edit's `file_path` against every `held` lease.
3. No overlap → create lease, return `200` with an empty body (silent grant).
4. Overlap, same session → refresh TTL, return `200` empty.
5. Overlap, different session, coupled work (dependency exists) → `permissionDecision: "defer"`.
6. Overlap, different session, independent work: the escalation ladder (`--leases`, default `advisory`). With recorded evidence (an `incompatible` verdict on this pair, or a merge conflict on the path within the last 30 minutes), or under `strict`: `permissionDecision: "deny"` with a factual reason (an escalated denial cites its evidence; a strict denial states the lease facts). Otherwise the edit is allowed, the overlap is recorded on the holder's lease, both parties are told once, and the pair's first overlap enqueues adjudication.
7. Attach any queued notices for this session as `additionalContext`, within the notice budget (§17).

**Built differently:** step 5 decides `defer`, but what the agent receives is a deny whose reason states the ordering, because Claude Code has no "queue this edit" answer (ARCHITECTURE §3b). A lease held by another session of the *same clone* is handed over instead of refused. Step 7 delivers only blocking and warning notices during a task. Information waits for the end of the turn.

### Slow path: async, never blocks an edit

Runs on the hub after the hook response is already sent. Results are delivered on the *next* hook that fires for the relevant session. Everything intelligent lives here:

- **Adjudication**: when two sessions collide, one model call reads both intents, both sets of held paths and both profiles, then decides whether the work is incompatible or only in the same place, and may propose a split. Cached by a hash of the two intents. (Recent diffs were planned as input and are not sent.)
- **Semantic conflict detection** (§3, Tier 3).
- **Contract drift analysis** (§13).
- **Stale-context detection** (§13).
- **Post-sync integration check** (§15).
- **Notice compaction**: more than four pending notices for one session are collapsed by one model call into a single paragraph under 800 characters.
- **Handoff packet generation** (§14).
- **Integration signal**: `PostToolUse` on `Bash` reports exit codes. Build and test commands update the build status on the board, and three failures in a row raise an `agent_error`.

Permission is separate from judgment. The lock is deliberately simple and instant. The intelligence runs behind it and never adds latency to an edit.

## 3. Conflict handling: three tiers

### Tier 1: Prevention, escalated on evidence (deterministic)

Overlap on a held lease → the escalation ladder (`hub/src/fastpath.ts`; mode set by `--leases`, default `advisory`). In advisory mode the overlap is **allowed** (each clone works its own branch, so nothing is overwritten before merge time), recorded on the holder's lease, stated once to each party, and adjudicated (§2 slow path; a hub with no model provider records the overlap but produces no verdict, so its only advisory-mode denials are conflict-backed). A deny needs recorded evidence: an `incompatible` verdict on this exact pair, or a real merge conflict on the path within the last 30 minutes; a `co_located` verdict blocks nothing, ever. Under `strict`, every cross-clone overlap is denied pre-emptively, the pre-ladder behavior. Either kind of denial is a factual string that tells the denied agent everything it needs to re-plan on its own: who holds the path, on which machine, until when, what their recorded intent is, and (strict) which sibling paths are currently free and which tasks are open and unassigned; an escalated denial cites its evidence instead. The denied agent picks up alternative work without human intervention. Fast path only; in-memory; no model: the verdicts the ladder consumes were produced earlier, asynchronously.

The measured basis for advisory-by-default: three controlled trials in which every pre-emptively denied edit merged cleanly under git while strict-style blocking cost ~4x in wall-clock and dollars at small scale ([DENIALS.md](DENIALS.md), which also holds the simulated strict-mode record).

### Tier 2: Coupling and sequencing

**Contract drift.** A lease over a path that *defines* a registered contract → notices queued for every session holding a consumer path. Two agents in different files, about to break each other, warned before it happens. This is the failure git cannot see.

**Dependency sequencing (defer over deny).** When work is genuinely coupled, a lock just serializes, and serialization is not coordination. For coupled work the hub returns `defer` instead of `deny`: the edit is queued, the dependency is recorded, and when the blocking lease releases, the deferred session receives a notice carrying the new contract shape. Refusal becomes ordered handoff. Defer-over-deny is the default for any collision where a `dependsOn` edge or a shared contract links the two tasks.

**Derived contract registry.** The contract graph is derived, not seeded: a lightweight parse over `export` statements and route definitions at hub startup (and re-run after each sync) builds the registry of HTTP routes, shared types, component props, and env vars, each with its defining file and consumer files.

### Tier 3: Semantic conflict detection

One model call over every active session's last prompt, intent and held paths, asking: which pairs of these workstreams will produce incompatible results even where they touch no common file?

The canonical example: agent A's intent is "add optimistic cart update," agent B's is "add loading spinner to add-to-cart." Different files. No lease conflict. A guaranteed fight over the same interaction state. Only a model can catch this. With no model provider configured, this tier is skipped.

Fires on `Stop`, on lease grant, and after every task-boundary sync (§15 extends this tier to merged code). Cached by intent-set hash so unchanged workstream sets never re-trigger a call.

---

# Part II: Hybrid Sync Layer

The problem it solves: an agent working against a stale snapshot of the repo makes decisions for an hour based on code that no longer exists, then discovers everything at push time and reworks it. The hybrid model attacks this twice. Contract *information* reaches agents in real time, while *code* syncs at task boundaries, after a build check.

Deliberately **not** built: per-edit real-time code sync. Pulling half-finished work-in-progress breaks other agents' builds mid-task, and the real-time information layer already covers the awareness need. Task-boundary sync is the stability/freshness sweet spot.

## 4. Micro-commits (attributed action log)

**What it does:** every agent edit becomes a git commit on a session-local work branch, attributed to the session that made it.

**How it functions:** the `PostToolUse` hook commits the changed files to a branch for the session, `switchboard/<first 8 characters of the session id>`. The message is `[switchboard] session=<id> <tool>: <path>`, or `[switchboard] session=<id> Bash: <n> files` after a shell command.

**Built differently:** the commit runs inline, because a commit is fast and the hub should hear about work that exists. Only the push runs in a detached process. The branch is pushed to `origin` after each edit, which is how the hub reads it. The task id is not in these messages. It is in the squash commit that lands on the live branch: `[switchboard] session=<id> task=<id> <title>`.

**What it enables downstream:**
- **Attribution**: every line change traces to a session, task, and human.
- **Session-level revert (§7)**: a landed task is one squash commit, so undoing it is one revert.
- **Handoff packets (§14)**: the files a completed task changed are known exactly.
- **Divergence meter (§8)**: "commits behind" is directly measurable.
- **Lease history**: the append-only record of how the team's humans and agents actually divide work.

## 5. Task-boundary sync

**What it does:** when a session completes a task (it releases its scope with `taskDone: true`, or claims a new task while one is in progress), its micro-commits are squash-merged to the shared live branch (`switchboard/live`), pushed, and the other machines pull.

**How it functions, step by step:**
1. **Sync trigger**: an explicit `hub_release_scope` with `taskDone: true`, or claiming the next task. Never mid-task.
2. **Build gate (§6)**: the hub verifies that the candidate merge builds and passes before anything is broadcast.
3. **Merge to live**: the session's commits land on `switchboard/live` as one squashed, attributed commit.
4. **Broadcast**: the hub sends a `sync_event` notice to every session: which files changed, which contracts were touched, which task completed.
5. **Auto-pull**: each other clone pulls `switchboard/live` under its own work branch at the next safe point, never mid-edit.
6. **Context refresh**: on the next hook that fires for each session, the agent receives the sync notice plus any handoff packet (§14) or stale-context flag (§13) the slow path produced.

**Built differently:**

- `hub_resync` does not merge. It advises this clone to pull and returns a summary (§9).
- There is one timed trigger: the reaper. Work left on the branch of a session that ended without releasing is landed through the same gate, seconds after a clean exit or 10 minutes after a crash. It never marks a task done.
- A `Stop` hook does not merge either. A turn ending is not a claim that the task is finished.
- The safe point for a pull is the `Stop` hook, not between tool calls. An already-landed branch is reset to live. Any other branch is rebased, and a rebase that fails is aborted and retried at the next turn.

**What makes this safe:** under `strict` leases, the set of paths a session has locally modified is exactly its held lease set, lease sets are mutually exclusive, and therefore any merge between a session branch and `live` touches disjoint files: automated merging without a merge engine. Under `advisory` leases (the default), an allowed overlap can put the same path on two session branches, so the invariant is enforced at the merge instead of before it: the squash-merge is build-gated, a genuine conflict lands nothing (`live` unchanged, every commit retained on the session branch, the disagreeing files named to the author), and the conflict is recorded per path as the ladder's escalation evidence (§3 Tier 1).

**Edge handling:**
- A session mid-task when a sync lands keeps working; under strict leases the pull only brings paths it doesn't hold; under advisory an overlapped path can arrive too, and the conflict-heat/verdict ladder is the guard.
- If a pull fails (dirty state outside leased paths, network), the board shows that session as failing to sync. The agent keeps working on its held paths.
- Deleted/renamed files are treated as edits to both old and new paths for lease purposes, so renames can't slip around the disjointness invariant.

## 6. Sync-point build gate

**What it does:** keeps broken code off the live branch. Passing work is broadcast. Failing work stays with its author.

**How it functions:** at step 2 of every task-boundary sync, the hub runs the build and test commands it was started with (`--build`, `--test`) against the candidate merge of `session branch + live`, in its own clone.

- **Green**: the merge is pushed, the broadcast fires, the task becomes `done`.
- **Red**: the merge is held. The completing agent receives a notice carrying the end of the failure output. The task stays `in_progress`, the lease does not free, dependent tasks stay blocked, and the board shows the session as failing. The agent fixes and releases again.
- **Flaky or timeout**: one automatic retry of either, then treated as red, with a timeout named as one.

**Why it matters most:** the only new risk that automatic sync introduces is inheriting someone's broken state. The gate is what closes it.

**Built differently:** a hub started with neither `--build` nor `--test` still merges, and records the result as `ungated`. Calling that green would claim a check nobody ran.

## 7. Session-level revert

**What it does:** one command undoes everything one agent did on a completed task.

**How it functions:**
- **`hub_revert_session_task`** (an MCP tool, also a board button): the hub reverts the squash commit the task landed as, through the same build gate as any sync. A revert that breaks the build is held like any other red merge.
- **Board button**: an operator can undo an agent's bad task without touching a terminal. Confirmation required. The action is attributed in the activity feed.
- **Scope handling**: after revert, the task returns to `open`, its lease frees, and a `finding`-class notice tells the room what was reverted and why (reason string required from the invoker).
- **Downstream awareness**: if the reverted task had completed and dependents had already started building on it, the stale-context detector (§13) flags every affected session: the contract shape they were given no longer exists.

**Built differently:** only a task that has landed can be reverted. Through MCP an agent can revert only its own session's task. Any other task needs the board and an operator token.

**Limits:** revert is at task granularity, not per-edit; and it cannot un-ring semantic bells: an agent that read the reverted code retains the memory of it, which is exactly why the stale-context flag accompanies every revert.

## 8. Divergence meter

**What it does:** turns "is everyone actually in sync?" from a guess into a glance.

**How it functions:** the board shows, for each session, (a) how many commits it is behind `switchboard/live`, and (b) the time since its last successful pull. A growing gap gets warmer, and a failed pull is an alarm state.

## 9. Pause-and-resync

**What it does:** a way out when a person feels an agent drifting. It is cheaper than killing the session, which destroys all its accumulated context.

**How it functions:** invoked as `hub_resync` over MCP by the agent itself, or by a person from the board. The session:
1. Pulls `switchboard/live` at its next safe point.
2. Receives a summary of what changed since its last sync: files, contracts and their states, and recent merges and reverts.
3. Resumes with fresh ground truth and its working memory intact.

Also fired automatically by the hub when stale-context detection (§13) scores a session's divergence above a threshold, with a notice explaining why, never silently.

**Built differently:** nothing pauses. The pull is an advisory that the next `Stop` hook acts on. The summary is assembled from recorded facts, with no model call. A resync requested from the board or by the stale-context check triggers the pull without the summary.

---

# Part III: Contract System

## 10. Contract handshake / negotiation

**The idea:** agents agree on the interface *before* either writes code, the way good human teams work. Instead of the frontend reacting to backend changes, both settle on the shape first and build to it in parallel.

**How it functions:**
1. **Proposal.** An agent about to define a contract declares it: explicitly via `hub_propose_contract`, or implicitly when the hub sees a lease granted over a path that defines a contract touched by other sessions' tasks. The declaration carries the proposed shape: "POST /api/cart/items, payload `{ productId: string, variantId: string, qty: number }`."
2. **Broadcast.** The hub marks the contract `proposed` (with a version bump if it already existed) and routes notices to every session whose claimed task consumes or co-defines it, as facts, per the communication protocol: "Contract POST /api/cart/items v1 proposed by Dev's session: <shape>. Settling window closes in 90 seconds."
3. **Response.** Consumer agents may start building against the proposed shape immediately, or push back via `hub_respond_contract` / `hub_send_note`: "T-02 also requires a `quantity` field on the response." Pushback re-broadcasts to all parties; the proposer amends or the adjudicator weighs in async if the parties disagree.
4. **Settling.** The proposal flips to `agreed` when the settling window closes or when every currently-active session whose task touches the contract has had a hook fire since the proposal, whichever comes first. Silence is consent; nobody is ever parked waiting on a session that isn't engaging. A change proposal whose only difference from the settled shape is added **optional** members settles the moment it opens, with one notice to consumers and no window (`--auto-agree`, default `on`; `off` restores the window for every proposal). Required additions, retypes, removals, and any shape the member parser cannot split with confidence always get the full negotiation.
5. **Implementation.** When the defining code lands through a build-gated sync, the contract becomes `implemented` and its `version` is pinned to that sync.

**Contract lifecycle:** `proposed → agreed → implemented`. A change re-enters at `proposed` with a version bump.

**Built differently:** in step 1 the implicit declaration comes from the drift path in §12. In step 3 there is no arbiter: an amendment restarts the window and is sent to every party. The `changed` state exists in the type and is not used as a resting state.

## 11. Late-joiner behavior

What happens when one agent has been working for five minutes and another joins.

**Settled state is inherited as fact.** `SessionStart` already seeds each new agent with board state via hook stdout. That seed includes the contract registry with lifecycle states. Everything `agreed` or `implemented` arrives as established fact: "Contract POST /api/cart/items: agreed, defined by Dev's session, shape X". No negotiation reopens. The late agent builds against it, like a human joining after standup and reading the notes.

**Open proposals are joinable.** Any contract still in `proposed` status when the late agent registers includes the late agent as a party if its claimed task touches the contract. It can push back through the same channel as anyone else, inside the remaining settling window.

**Conflicts with settled contracts go through change proposals, never unilateral edits.** If the late agent's task genuinely needs an `agreed` contract to be different, it cannot silently reopen it: other agents may have already written code against it. Its move is a change proposal: the contract bumps to a new `proposed` version, notices fire to every definer and consumer session ("Contract X v2 proposed by C's session: adds field Y"). Deliberately the same code path as "requirements changed mid-build": one mechanism covers both.

**The settling-window rule that keeps this sane:** proposals settle among *currently active* sessions only, on a short window (90 seconds by default, or all-relevant-sessions-heard, whichever is first). Late joiners inherit settled contracts as facts, with the change-proposal path as recourse. The first agent on a four-person team never waits for laptops that aren't open yet.

## 12. Contract drift warnings

A lease granted over a path that defines a registered contract queues notices for every session holding, or tasked with, a consumer path: "api/routes/cart.ts was modified by Dev's session 4 minutes ago. It defines POST /api/cart/items, which this file consumes. The request payload now includes a variantId field."

An *unproposed* drift, meaning an agent editing a definer file without a handshake, automatically opens an implicit proposal on the contract. Rogue changes are folded back into the negotiation instead of bypassing it.

## 13. Stale-context detection

**The problem it solves:** between syncs, an agent can keep confidently building on assumptions that just became false.

**How it functions:** after every sync lands (and after every revert), the slow path cross-references what changed against every active session's state: its `lastPrompt`, recorded intent, held paths, and the contracts its task consumes. Where a session's recorded context references a contract or file whose shape just changed, the hub queues a targeted flag, delivered on the session's next hook:

> "Files synced 40 seconds ago include api/routes/cart.ts. Your recorded intent references POST /api/cart/items. That route's request payload changed in the sync: variantId is now required. The shape your current work assumes is no longer current."

Severity scales with divergence: a single touched contract is a `warn`. Two or more, or a revert of code the session built on, also make the hub advise that session to pull (§9), with the flag as the stated reason. Detection is a lookup over the contract graph first (cheap, deterministic), with a model pass only for fuzzy intent-to-contract matching.

## 14. Task handoff packets

**What it does:** when a task with dependents completes, the dependent agent starts with exactly what changed instead of re-reading code to figure it out.

**How it functions:** on a build-gated sync of a task that has `dependsOn` children, the slow path generates a short packet from the task's changed files and the contracts they touch. A small model words it when one is configured, and a template does otherwise:

> "T-01 done: POST /api/cart/items now accepts variantId (string, required). api/types.ts exports CartItemInput with the new field. tests/fixtures/cart.ts updated to match. T-02 is unblocked."

The packet is injected into each dependent session's context on its next hook (or at claim time, if the dependent task is picked up later), counted against the notice budget at `sequencing` priority, and stored on the task so any future claimant receives it too. This is the ordered-handoff half of defer-over-deny made concrete: the dependency doesn't just unblock, it arrives with its own briefing.

## 15. Post-sync integration check

**What it does:** catches "both technically fine, jointly wrong" at the earliest moment it's detectable.

**How it functions:** after each task-boundary merge, one model call reads what landed (the files and contracts it touched) plus every other session's current intent, asking: does the work that just landed compose with the work still in progress? It is Tier 3 detection pointed at merged work and active intents instead of intents alone. With no model provider it is skipped.

Findings route as `semantic_conflict` notices to the affected in-flight sessions ("The T-01 code that just synced debounces cart updates at 300ms. Your recorded intent adds optimistic updates to the same interaction; these strategies conflict at the state layer."), and to the dashboard flash zone. Cached per (sync revision, intent-set hash) so repeat hooks don't re-bill the same question.

---

# Part IV: Communication, Status and Notifications

## 16. Agent communication protocol: factual state, never imperatives

The hub talks to agents, not humans, and that is its own discipline. All agent-facing text is a **factual statement of state**: no commands, no policy language, no second person. The concrete reason: imperative out-of-band text reads as a prompt-injection attempt, and the agent surfaces it to its human instead of acting on it. A denial shown to the user instead of triggering a re-plan looks identical to a broken product.

| Don't write | Write instead |
| --- | --- |
| "Do not edit this file." | "This file is leased by Maya's session until 14:32." |
| "You must claim scope first." | "No lease exists for this path under your session." |
| "Take task T-07 instead." | "T-07 is open and unassigned." |
| "Wait for the type to be defined." | "T-01 defines CartItem.variantId and is in progress." |

State first, options as facts, conclusion left to the agent. Every agent-facing string in every feature above (denials, sync events, handoff packets, stale-context flags, contract proposals) is written and reviewed against this rule.

## 17. Notice budget & MCP overflow channel

The push channel to agents (`additionalContext` / hook stdout) is capped at 10,000 characters by the platform, and overflow silently degrades into an unopened file path. Four mechanisms, in order:

1. **Hard budget: 4,000 characters per response.** Asserted in code; over-budget content is dropped whole by priority, never truncated mid-sentence, and every drop is logged.
2. **Priority ordering.** `overlap_denied > semantic_conflict > stale_context > peer_disconnected > contract_proposed > contract_changed > sequencing > sync_event > agent_error > finding > help_wanted > peer_reconnected > info > progress`. Fill until spent. A blocking notice always gets through.
3. **Deduplication.** By `(kind, relatedSessionId, contractName)`: the same contract warning never ships twice, and the newest wins. For `info`, `finding` and `help_wanted` the message text is part of the key, because two different notes are not duplicates.
4. **MCP as overflow.** Anything that doesn't fit collapses to one line ("Switchboard: 3 additional notices pending. hub_get_notices returns full detail.") and the agent pulls at will. Hooks are the budget-constrained push channel; MCP is the unlimited pull channel. Pushing pointers and pulling detail is how the two surfaces are meant to divide labor.

Additional rules: never push board state (that is `hub_get_board`'s job. Push only what is relevant to *this* session), and compact pile-ups of more than 4 notices into one paragraph under 800 characters on the slow path.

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
| `agent_error` | Three failed shell commands in a row | Dashboard |
| `finding` | An agent flags something relevant to others: a bug in shared code, a build gotcha, a needed env var | Targeted: a session, everyone touching a path, or the room |
| `help_wanted` | An agent declares itself blocked | Whoever holds the blocking lease or owns the relevant area per the context pack |
| `progress` | Lightweight task status, inferred automatically from edit counts and build signals. Agents don't self-report | Dashboard only, by default |
| `info` | Everything else | Dashboard; sessions only if targeted |

## 19. Two-audience routing (the design rule that keeps this sane)

**The dashboard gets everything.** People filter visually, and it costs no agent context.

**Agents get only what is actionable for their current task.** The hub filters every notice against the receiving session's held paths, claimed task, dependency edges, and consumed contracts before it ever enters the push queue. A frontend agent doesn't hear that a fixture agent had one API timeout; it absolutely hears that the backend agent it depends on disconnected mid-task. Relevance routing is a lookup over the dependency and contract graphs: deterministic, no model call.

Without this rule, "lots of status updates" and the 4,000-character budget are at war: an unfiltered system drowns blocking notices in progress chatter and burns every agent's context on noise. Routing is what lets the system be chatty *and* safe.

## 20. Agent-to-agent collaboration loop

The concrete mechanics of "working through issues together":

- **`hub_send_note`**: free-form message with an explicit target: one session, every session touching a path or contract, or the whole room. Delivered as factual relay: "Note from Maya's session: the cart fixture assumes an empty variant list; T-05 will update it after T-01 lands."
- **`finding`**: the structured version, carrying an optional related path/contract so routing can be automatic.
- **`help_wanted`**: blocked-agent broadcast routed to the session most able to unblock (blocking-lease holder first, then area owner from the context pack).
- **Contract responses** (§10): pushback and amendment on proposals.
- **The exchange is visible.** Every note, finding, and response lands in the dashboard activity feed colored by actor, so humans watch agents coordinate in real time, and can send a note from the board.

---

# Part V: Reliability and Session Lifecycle

## 21. Layered availability fallback (L0 to L3)

Hooks fail open by platform design: if the hub is unreachable, the edit proceeds. That is the correct default. A coordination plane in the write path of every edit must never be able to stop a team from working. Enforcement therefore degrades in tiers rather than vanishing:

| Tier | Mechanism | Active when | Guarantee |
| --- | --- | --- | --- |
| **L0** | The hook asks the live hub | Normal | Authoritative: real-time leases, notices, adjudication, sync |
| **L1** | The same hook reads its local lease snapshot | The hub does not answer | Blocks edits to paths the hub's snapshot reported as enforceable within the last 90 seconds (every held path under `strict`, only escalated paths under `advisory`). It never grants. It only denies or stays silent |
| **L2** | Git pre-commit hook | Commits made by hand | Refuses a commit containing changes to paths another session holds, by the same snapshot rule as L1 |
| **L3** | Removed | | It was a plan for presentations. The number stays so the others keep their meaning |

**Built differently:** the design ran L0 as a native `http` hook in parallel with L1 as a `command` hook. An `http` hook cannot carry a credential that is not in a committed file, so both are now one `command` hook ([AUTH.md](AUTH.md), "The PreToolUse hook has to change shape"). If the hub answers, its answer is final. If it does not, the snapshot is consulted. The snapshot is saved at session start and refreshed by hub responses. One older than 90 seconds is not trusted and fails open.

**Sync-layer degradation:** with the hub down, task-boundary syncs do not run. Sessions keep committing locally and pushing their own branches. When the hub is back, the work lands at the next release. Losing the hub costs freshness, not work.

## 22. Session lifecycle

- **Registration.** The hooks ship in `.claude/settings.json`, committed to the repo. A clone that has run `switchboard join` registers when a session starts. One that has not joined works normally, ungated and invisible. Every hook has an explicit short timeout (5 to 10 seconds, listed in ARCHITECTURE §5) so a stuck hub cannot freeze an agent for the platform default of ten minutes.
- **Board-state context seeding.** What the SessionStart hook prints enters the agent's context, so every agent opens with the current board: open tasks, active sessions and intents, held scopes, and the contract registry with lifecycle states (the late-joiner mechanism, §11).
- **Intent capture.** `UserPromptSubmit` hooks record what each person asked for. Intents feed the board, adjudication, semantic conflict detection and stale-context matching.
- **Disconnect handling.** Missed heartbeats walk a session through `active → idle → stale → gone`. At stale, `peer_disconnected` notices route to dependents; at gone, leases free, in-progress tasks return to the pool with their micro-commits preserved (a resuming session, or a different one, picks up the branch rather than the work vanishing).
- **Bypass-proof.** `PreToolUse` fires even under `--dangerously-skip-permissions`, so hub decisions survive permission bypass.

---

# Part VI: Surfaces

## 23. MCP tool surface

Remote MCP server over Streamable HTTP (stdio can't cross machines). Voluntary pull channel + action surface. Every tool uses a Zod input schema, an output schema, and structured content on responses.

| Tool | Purpose | Read-only |
| --- | --- | --- |
| `hub_get_notices` | Full detail when a push did not fit the budget | yes |
| `hub_get_board` | Open tasks, active sessions with machine and intent, held scopes, sync state | yes |
| `hub_get_contract` | A contract's current shape, lifecycle status, version, definer, consumers | yes |
| `hub_claim_task` | Take a task; receive its `suggestedPaths` (pre-leased) and any stored handoff packet | no |
| `hub_release_scope` | Release a lease early. With `taskDone: true`, land the work first (§5) | no |
| `hub_send_note` | Message a session, everyone on a path/contract, or the room | no |
| `hub_propose_contract` | Open a contract proposal or change proposal with a declared shape | no |
| `hub_respond_contract` | Accept, or push back with required amendments, inside the settling window | no |
| `hub_report_finding` | Structured `finding` with optional related path/contract for auto-routing | no |
| `hub_request_help` | Declare blocked; routed to the blocking-lease holder or area owner | no |
| `hub_resync` | Advise this clone to pull, and return a summary of what changed (§9) | no |
| `hub_revert_session_task` | Revert this session's completed task, build-gated like any sync | no |

## 24. Dashboard (the board)

**Built differently.** The spec put one horizontal lane per session on the board, with a task list and a contract panel in the centre. The board is a graph instead: sessions, tasks, contracts and files are nodes, and claims, dependencies, held paths and conflicts are the edges between them. ARCHITECTURE §9 explains why and describes what exists.

These parts of the original design hold:

- **Per session:** name, machine, agent kind, status, current task, held paths, intent, last error, and the divergence meter (§8). They are in the session's drawer.
- **Contracts** are listed with their lifecycle state, so everyone can watch a proposal open and settle.
- **The activity feed** is newest first, and includes notes and contract negotiations between agents.
- **Notifications** are separate from the activity feed: disconnects, agent errors, gate failures and help requests, filterable by severity.
- **The flash zone:** a denial, a semantic conflict or a contract proposal takes over a large region for three seconds.
- **Human controls** at view tier are resync and a one-line note.

The spec also said "the board is a window, not a control panel". That changed on purpose. With an operator token a person can read a session's conversation, send it a prompt, revert, force-release and cancel ([MULTIPLAYER.md](MULTIPLAYER.md)). The plain board link still cannot.

## 25. Task management

Tasks carry title, area, `suggestedPaths`, `dependsOn` edges, status (`open / in_progress / blocked / done`), claimant, and their stored handoff packet once completed. The dependency graph powers defer-over-deny sequencing, handoff packets, disconnect routing and the optional conductor. Claiming pre-leases the suggested paths, so an agent's first edit is never its first contact with the hub.

## 26. Context pack

With `switchboard profile`, a person pastes freeform text about their role, strengths, ownership and preferences, and one model call parses it into a structured profile. No external integrations.

**Built differently:** a second field was planned for repo-level architecture and conventions. `repoContext` exists in the data model and nothing sets it.

Consumers: the **adjudicator** ("Maya owns the design system, Dev owns the API contracts" helps it judge a collision) and **help-wanted routing** (area owners). Strictly non-critical by design: every profile lookup falls back to a default on any failure, and the acceptance test is that deleting the onboarding code entirely leaves the system fully functional.

---

# Part VII: Data Model

This is the model as designed. `hub/src/types.ts` is the one that runs, and ARCHITECTURE §7 lists what was added.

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
  commitRange?: { from: string; to: string }   // micro-commit attribution
}

type Session = {
  id: string
  humanId: string
  humanName: string
  machine: string
  agentKind: 'claude-code' | 'codex' | 'cursor' | 'gemini' | 'opencode' | 'aider' | 'watch' | 'other'
  status: 'active' | 'idle' | 'stale' | 'gone'
  lastSeen: number
  lastPrompt: string
  currentTaskId: string | null
  color: string
  sync: {
    workBranch: string
    behindLive: number
    lastPullAt: number
    lastPullOk: boolean
  }
  health: {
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
  handoffPacket?: string   // stored briefing for dependents
  commitRange?: { from: string; to: string }   // enables revert after completion
}

type Contract = {
  id: string
  kind: 'http_route' | 'type' | 'component_prop' | 'env_var'
  name: string
  definedIn: string
  consumedBy: string[]
  version: number
  lastChangedBy: string | null
  lifecycle: 'proposed' | 'agreed' | 'implemented' | 'changed'
  proposedShape?: string   // the declared shape under negotiation
  settlesAt?: number   // settling-window deadline
  parties: string[]   // sessions in the negotiation
}

type Notice = {
  id: string
  toSessionId: string | 'dashboard' | 'room'
  kind: 'overlap_denied' | 'semantic_conflict' | 'contract_proposed'
      | 'contract_changed' | 'sequencing' | 'sync_event' | 'stale_context'
      | 'peer_disconnected' | 'peer_reconnected' | 'agent_error'
      | 'finding' | 'help_wanted' | 'progress' | 'info'
  severity: 'block' | 'warn' | 'info'
  message: string                              // factual, per §16
  relatedSessionId?: string
  contractName?: string
  relatedPaths?: string[]   // powers relevance routing
  at: number
  delivered: boolean
}

type SyncEvent = {
  id: string
  rev: number
  sessionId: string
  taskId: string
  files: string[]
  contractsTouched: string[]
  buildResult: 'green' | 'red' | 'timeout' | 'ungated'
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
  syncLog: SyncEvent[]
  profiles: Record<string, TeamMemberProfile>
  repoContext: string
  activity: { at: number; text: string; sessionId?: string; severity: string }[]
  buildStatus: 'unknown' | 'passing' | 'failing'
  hubHealth: { lastAdjudicationMs: number; degradedSessions: string[] }
}
```

All in memory. `rev` increments on every mutation and the board re-renders on change. Every mutation is recorded.

**Built differently:** the spec stored events in one JSONL file. They now go to a SQLite database with periodic snapshots, and JSONL is the fallback on a runtime without `node:sqlite` (ARCHITECTURE §2).

---

# Part VIII: Non-Goals, Open Problems, Roadmap

## Deliberate non-goals

- **Not a merge engine.** Git still merges; Switchboard's leases just guarantee the merges are trivial. No CRDTs, no operational transforms, no semantic diff of code.
- **Not per-edit code sync.** Real-time bytes reintroduce the half-finished-code problem the build gate exists to prevent. Real-time is for information; task boundaries are for code.
- **Not a sandbox.** Agents write to real working trees.
- **No multi-repo.** One hub process serves one repo. The original scope also excluded authentication. That was built later: see [AUTH.md](AUTH.md).

## Known open problems (stated deliberately)

1. **Contention thrash.** Many agents on a small, dense codebase produce a denial storm: refused, re-planning, colliding again. Defer-over-deny and the handshake reduce it; they don't eliminate it. Believed answers, in confidence order: defer as the universal default; finer-than-file lease granularity (symbol/export level); contention-aware dispatch (the hub assigns work to minimize predicted overlap, since it already has the graph); backpressure above a contention threshold. Until then, Switchboard is more valuable on a large codebase with wide separation than a small one with dense coupling.
2. **Enforcement is advisory.** The layered fallback narrows the window; it is not a hard guarantee. Hard enforcement via permission rules is a roadmap item, opt-in.
3. **False-denial rate: measured, and answered by the ladder.** File-level leases refuse some work that would have been safe. The rate was instrumented and measured ([DENIALS.md](DENIALS.md)): 94 to 100% of pre-emptive denials were co-located in the lab runs, and in three live trials every pre-emptively denied edit merged cleanly under git while strict-style blocking measured ~4x in wall-clock and dollars. The escalation ladder (`--leases advisory`, now the default, §3 Tier 1) is the response. Pre-emptive denial survives as `strict`. What replaces the rate as the open measurement is the advisory posture's own cost: wasted edits on pairs later judged `incompatible`.
4. **Revert can't erase memory.** A session that read since-reverted code retains it; the stale-context flag mitigates but cannot fully cure.

## Roadmap

Ideas the spec left for later: hard enforcement via permission rules, symbol-level lease granularity, backpressure, plan branching (fork the plan, run two approaches, merge the winner), automatic PR splitting per lease, lease negotiation between agents without the hub, permissions and roles, multi-repo, and mobile approval of deferred leases and contract proposals.

Built since: dispatch of open tasks (the conductor) and full persistence with replay.
