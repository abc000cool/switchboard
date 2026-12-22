# How often a refused edit would have been safe

Switchboard leases whole files. In `strict` mode it refuses any edit to a file someone else holds,
and some of those edits would have merged without trouble. This page measures how many, explains
why the default became `advisory`, and says what the numbers cannot tell you.

**In short:**

- In a simulation, 94% to 100% of refused edits only shared a file with the holder's work. They did
  not contradict it.
- In three trials with real agents, every refused edit merged cleanly under git, and refusing them
  cost about four times the time and money.
- So the default is now to allow the edit, tell both sides, and refuse only on evidence.

Sections 1 to 8 measure `strict` mode, which was the only mode when they were written. Section 9
covers the `advisory` default. [Trials](#trials) lists the runs with real agents that code comments
mention.

The hub records every refusal with what both sides were doing (`hub/src/denials.ts`). With a model
key, it also records a verdict: `co_located` (they only share a file) or `incompatible`.
`hub/scripts/contention-lab.mjs` creates contention on purpose, so there is something to measure.

---

## 1. The instrument

The lab boots a real hub against a scratch bare repo, registers N simulated sessions,
and drives them through the real HTTP hook surface.

**Real, not mocked. This is the point:**

- the hub process itself (`src/index.ts start`), its HTTP server, its timers
- `POST /v1/hooks/session-start`, `/user-prompt-submit`, `/pre-tool-use`, `/session-end`
- `fastpath.ts`: every allow/deny/defer decision, including the deny reason strings
- the lease registry, the real 10-minute TTL, the real coupling test (`tasksCoupled`)
- the derived contract graph, parsed from an actual fixture tree on disk
- `hub_claim_task` / `hub_release_scope` over the real MCP endpoint
- the WAL, and with a model key the real slow-path adjudicator

**Simulated:** the agents. A session picks files from a distribution and intents from a
fixed corpus. No model decides which file to edit, which is the central caveat of the
whole document and is revisited in §6.

**Not exercised:** git. No micro-commits, no branches, no task-boundary sync, no build
gate. Sessions release scope with `hub_release_scope {taskDone: false}`, a real agent
call that frees a lease without a merge. This is deliberate: the question is what the
lease registry costs, and dragging the sync engine in would measure something else.

### Modes

The mode sets the edit distribution: how much the sessions' file sets overlap.

| mode | tree | edits aimed at the shared set | what it represents |
| --- | --- | --- | --- |
| `hot` | 61 files | 70% into 4 shared files | dense coupling; a worst case **by construction** |
| `mixed` | 121 files | 25% into 6 shared files | the plausible case |
| `wide` | 241 files | 3% into 6 shared files | separated work; the good case |

Every session owns an area (backend / frontend / infra / tests) and draws its
non-shared edits from that area alone.

### The agent behaviour model, stated because the numbers depend on it

- A session works **batches**: draw a plan of 4 files, make up to 16 edits across them
  (1 to 4 consecutive edits per file, as agents actually edit), then release the lease and
  start a new batch with new words from its human. 200 ms mean think time between edits.
- **On a denial it re-plans**, which is what the denial reason exists to enable: the
  refused path is deprioritised for 2 s, a replacement file from its own area joins the
  plan, and the session keeps working. It does not sit and hammer the lease.
- Lease turnover therefore comes from **explicit releases**, never from TTL expiry. In
  every run below, `leases expired by TTL: 0`. That matches cooperative agents; it does
  not model an abandoned session.

### Metric definitions

- **Gated edit**: one `PreToolUse` POST for an edit tool with a repo-relative path, i.e.
  one fast-path decision.
- **Denial**: a Tier-1 refusal (`denial.record` in the WAL). **Defer**: a coupled-task
  collision queued behind the lease (`lease.defer`). Both ship to the platform as a
  `deny`; only the WAL separates them, and the lab cross-checks its client-side view
  against the WAL on every run (`Accounting: consistent` in all runs below).
- **Blocking episode**: one uninterrupted stretch of denials for a (session, path) with
  no successful edit in between. Reported alongside raw denials because a retry policy
  can inflate denial counts without any additional work having been refused.
- **Time to reacquire**: from a denial to the same session's next *allowed* edit on the
  same path. Quantised by the 2 s backoff, so read it as "how long the path stayed
  unavailable, rounded up to the retry interval".
- **False denial**: a denial the adjudicator judged `co_located`: two workstreams that
  merely shared a file. `co_located / adjudicated` is the estimated false-denial rate.

---

## 2. What was run

Hub source at commit `3d7950e`, copied to a scratch folder so that nothing could change during
the measurement. macOS, node v24.14.1, everything on localhost, hook round trip mean 1.2 to
1.5 ms.

```
node scripts/contention-lab.mjs --mode <hot|mixed|wide> --sessions 6 --duration 120 --seed 1
node scripts/contention-lab.mjs --mode <hot|mixed|wide> --sessions 6 --duration 120 --seed 1 \
     --model --env-file hub/.env --drain-timeout 900
node scripts/contention-lab.mjs --mode hot --sessions 6 --duration 60 --seed 1 \
     --model --intents duplicate            # the control, §5
```

Each mode was run twice with the same seed, once with no model provider and once with
Anthropic configured, so the denial rate is measured independently of the adjudicator
and the two can be compared.

---

## 3. The numbers

### Denials and defers

| mode | pass | gated edits | denials | denial rate | defers | defer rate | episodes |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| hot | no model | 2396 | 571 | **23.8%** | 175 | 7.3% | 131 |
| hot | model | 2386 | 567 | **23.8%** | 170 | 7.1% | 119 |
| mixed | no model | 2738 | 147 | **5.4%** | 51 | 1.9% | 87 |
| mixed | model | 2683 | 139 | **5.2%** | 52 | 1.9% | 83 |
| wide | no model | 3131 | 14 | **0.4%** | 20 | 0.6% | 13 |
| wide | model | 3071 | 16 | **0.5%** | 27 | 0.9% | 16 |

The two passes of each mode agree to within 0.2 percentage points on about 2,400 to 3,100
decisions. The denial rate is a property of the workload, not of what the slow path was
doing behind it.

### Time to reacquire after a denial

| mode | measured | median | mean | p95 | max | never reacquired before the run ended |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| hot | 510 | 12.8 s | 18.7 s | 59.0 s | 89.7 s | 61 of 571 |
| mixed | 136 | 4.0 s | 8.4 s | 32.8 s | 45.5 s | 11 of 147 |
| wide | 14 | 2.0 s | 2.4 s | 5.7 s | 5.7 s | 0 of 14 |

(model-free passes). A denied agent is not stopped. It re-plans and comes back. What a
denial costs is a re-plan plus this wait, not a session.

### Where the denials land

Contention is not spread across the tree. It is a handful of files.

| mode | top paths | share of all denials |
| --- | --- | --- |
| hot | `src/api/types.ts` 145 · `src/api/cart.ts` 144 · `src/api/routes.ts` 116 · `src/config.ts` 116 | **91%** in 4 files |
| mixed | `src/api/cart.ts` 34 · `src/api/routes.ts` 27 · `src/api/types.ts` 23 · `test/cart.test.ts` 17 | 68% in 4 files |
| wide | `src/ui/AccountMenu1.tsx` 2, then a long tail of 1s | no concentration |

### Defers reach only the contract graph

Sequencing (defer-over-deny) fired for 23% of blocked edits in `hot`, 26% in `mixed` and
59% in `wide`, but only for sessions whose *task* was coupled to the holder's task. In
every run, the infra session and the tests session received **zero** defers: their
suggested paths sit on no derived contract (a `.yml` file is not parsed, and the test
files import modules that export functions rather than types, which the parser does not
register as contracts). Their collisions were all refusals.

That is a structural finding, not a tuning issue: `tasksCoupled` recognises a dependency
edge or a definer/consumer contract link, and areas that produce no contracts can never
be sequenced.

### Cost of the machinery itself

- Fast path: p50 0.29 to 0.50 ms, p95 1.1 to 1.6 ms, max 8.1 ms, at 20 to 26 decisions/second
  across 6 sessions. The spec's 50 ms budget is not close to being a constraint, and a
  richer decision would have room.
- Leases: 156 / 235 / 310 created per run (hot / mixed / wide), all released, none
  expired.
- Adjudication is cached by intent-pair hash, and the caching is what makes it viable:
  **502 verdicts in the hot run came from 20 model calls** (25:1), 139 from 16, 16 from
  7. Cost scales with distinct pairs of workstreams, not with denial volume.

---

## 4. The adjudicated split: the false-denial rate

| mode | denials | adjudicated | coverage | `co_located` | `incompatible` | **false-denial rate** | independent judgments |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| hot | 567 | 502 | 88.5% | 471 | 31 | **93.8%** | 20 (19 co_located, 1 incompatible) |
| mixed | 139 | 139 | 100% | 139 | 0 | **100%** | 16 (16, 0) |
| wide | 16 | 16 | 100% | 16 | 0 | **100%** | 7 (7, 0) |

Read the last column before the fourth. The 502 verdicts in the hot run are the replay of
**20** independent model judgments, of which 19 said `co_located`. The weighted rate
(93.8%) and the unweighted one (19/20 = 95%) agree, but a run whose denials all fall
between the same two workstreams would have one judgment behind hundreds of verdicts,
and the number would be worth much less. The lab reports both for that reason.

Hot coverage is 88.5% rather than 100% because the slow-path queue was still draining
(compaction and semantic sweeps share it, serially) when the run's drain window closed.
65 records were never judged; nothing suggests they differ systematically from the 502
that were, but they are unjudged, not assumed.

`node scripts/denial-report.mjs <data-dir>` reproduces these totals from the event log offline;
on a verification run it returned identical counts and identical top paths to the lab's
own reader.

---

## 5. The control: does the adjudicator ever say `incompatible`?

A judge that always answers `co_located` would produce exactly the table above and mean
nothing. So the lab has `--intents duplicate`: every session is asked for **the same
change**, and their collisions are genuine duplicate work.

| run | gated | denials | denial rate | adjudicated | `co_located` | `incompatible` | false-denial rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| hot, duplicate intents | 1247 | 316 | 25.3% | 316 (100%) | 0 | 316 | **0.0%** |

One independent judgment, and it was `incompatible`. The instrument distinguishes
same-work collisions from co-located ones. Note also that the denial *rate* barely moved
(25.3% vs 23.8%): the rate is set by the file distribution, the verdict by the intents.

---

## 6. What this implies for the open question

**The rate is high wherever denials occur at all, and the volume is entirely a function
of overlap.** Those are two different findings and they pull in opposite directions.

1. **At file granularity, nearly every refusal in these runs was of work that would have
   been safe**: 94% to 100% co-located. The [spec](SPEC.md) raised this as an open problem (Part
   VIII, number 3), and it is real.
2. **But the absolute volume collapses with separation.** The `wide` run produced 16
   false denials in 3,071 edits across six agents in two minutes, each resolved in about
   two seconds. There is no engineering case for sub-file leases against that.
   The `hot` run, with 70% of all edits aimed at four files, produced 567.
3. **So the question is not "is the rate high" (it is) but "does the workload put agents
   in the same file".** That is a property of the team's task decomposition, and
   Switchboard already has the lever: tasks with `suggestedPaths`, pre-leased at claim.

**Cheaper interventions than sub-file leases, in the order the data supports:**

- **Widen the defer path.** A defer is strictly better than a denial, because it is an ordered
  handoff instead of a re-plan. Today it requires a dependency edge or a derived contract
  link. Whole areas (infra, tests here) can never qualify. Converting more collisions
  into sequencing is a change to one predicate, not a new subsystem.
- **Use the verdict that already exists.** The adjudicator answers `co_located` for the
  exact denials this measurement calls false, seconds later, and the intent-pair cache
  meant 20 model calls covered 502 of the hot run's 567 denials. A "denied, then
  upgraded to a sequencing notice when the verdict says
  co-located" loop recovers most of the measured loss and is a fraction of the work of
  range-level leases. The honest cost: it makes a model call part of the recovery path,
  and the deterministic fallback (no key) recovers nothing.
- **Then, and only with evidence that a real team runs at hot-mode overlap**, consider
  sub-file granularity. It needs a parser per language, a merge story, a rename story,
  and it makes the fast path's decision depend on file contents rather than on paths.
  Nothing measured here justifies starting there.

**One thing the numbers settle outright:** the fast path has ~48 ms of unused budget at
p95. Whatever the next lease refinement is, its cost is not the constraint.

---

## 7. What these numbers are not

- **Simulated agents.** File choice is a distribution; a real agent's is comprehension.
  Real overlap could be *higher* (every agent reaches for the same obvious file) or
  *lower* (they read the board, the seed and CLAUDE.md and route around each other).
  This is the largest source of uncertainty in the document and nothing here removes it.
- **`hot` is a worst case by construction.** 70% of every session's edits aimed at four
  files is a statement about the fixture, not a claim about real repositories.
- **The denial rate depends on the behaviour model.** A different re-plan policy, a
  different hold-time-to-think-time ratio, or a different batch size moves it. The
  parameters are printed in every run and stored in the JSON, and the seed replays the
  workload exactly.
- **The co-located finding is close to tautological for the distinct corpus**, where two
  sessions never work on the same change. The control (§5) shows the judge is not stuck
  on one answer, but a real team's mix of duplicate and co-located collisions is
  unknown, and the false-denial rate *is* that mix. Treat 94% to 100% as the upper end of a
  range whose lower end is 0%.
- **The instrument and the proposed fix are the same model.** A measurement that asks a
  model to label the fast path's mistakes, and then proposes using that model to fix
  them, is circular unless the verdicts are spot-checked by a human. They have not been.
- **One seed per mode, one machine, one 120-second window, no git.** Lease TTL never
  fired; sync, build gates and micro-commits were not in the loop.

---

## 8. Reproducing

The lab now starts a hub in `advisory` mode, like any other. These numbers need `strict`:

```bash
cd hub
node scripts/contention-lab.mjs --help
SWITCHBOARD_LEASES=strict node scripts/contention-lab.mjs --mode hot --sessions 6 --duration 120 --seed 1 --json /tmp/hot.json
```

The scratch folder is removed at the end unless you pass `--keep`, which prints its path. Then this
reads the same run again:

```bash
node scripts/denial-report.mjs <that-folder>/hub-data
```

With no model key, the run reports everything except the verdicts, and says so. Pass `--model` to
use the key in `hub/.env`, or `--model --env-file <path>`.

**Known gap.** Creating a task now needs a clone token, and the lab does not send one. Its tasks are
refused, it lists that under "Errors", and no edit is ever held back for a dependency. The defer
columns in section 3 will read zero until the lab is fixed. That is a good small contribution.

---

## 9. What this means under the `advisory` default

The default is now `--leases advisory`. An edit to a file someone else holds is **allowed**. It
lands on the editor's own branch, the overlap is recorded, and the pair is judged in the background.
An edit is refused only on evidence: an `incompatible` verdict on that pair, or a real merge conflict
on the file in the last 30 minutes. The refusal says which (`hub/src/fastpath.ts`).
`--leases strict` keeps the behaviour that sections 1 to 8 measure.

### Why the default changed

The simulation gave the rate. Three trials with real Claude Code agents decided it:

- **Every refused edit merged cleanly under git.** The refusals stopped only safe work.
- **Refusing cost about four times the time and money**, with three agents. The refusal itself is
  cheap. The cost is what comes after: planning around the file, and waiting for it.

That is three trials with three agents each. It is enough to show `strict` refusing safe work at a
real cost. It is not a measurement of how `advisory` can go wrong.

### What to measure now

Under `advisory` a refusal already rests on evidence, so the false-denial rate matters less. These
matter more, and the hub records all of them:

- **How often two clones meet in one file at all.**
- **The verdicts on edits that were allowed.** How often was an allowed overlap a real
  contradiction? The control in section 5 shows the judge can give both answers.
- **Edits wasted before a contradiction is caught.** This is the price of `advisory`: work that
  `strict` would have refused at once.

The last one was measured on 2026-08-02 with a real hub, enrolled clones, live verdicts from
Anthropic, and five pairs of prompts written to contradict each other. The script was not kept.

| | |
| --- | --- |
| Pairs caught | **5 of 5** |
| From the first shared edit to the refusal | **median 8.0 s**, min 8.0 s, max 10.0 s |
| Edits made in that time, at one every 2 s | **median 4** |
| Refusals that named their verdict | 5 of 5 |

So a real contradiction costs about 8 to 10 seconds, a handful of edits on the editor's own branch.
Closing that gap with `strict` costs a wait on every overlap, and in the trials all of those merged
cleanly.

---

## Trials

Code comments mention "the trial", "trial 4" and "the dogfood run". They are runs with real Claude
Code agents, described in commits from 1 and 2 August 2026. The recordings are not in this repo. This is what the repo
says about them.

| Name in comments | What it was | What it changed |
| --- | --- | --- |
| Trial 1, often just "the trial" | Three agents at once on a real codebase, and a control without Switchboard. The two sides had different tasks, so it does not show whether coordination is faster | One agent ran out of turns and its nine commits never landed, while the control lost nothing. The hub now merges the work of sessions that leave (`hub/src/sync/reap.ts`). One small edit to a type caused 309 of the run's 327 notices, so a contract change is now announced once. An agent set a timer for a lease's end time, so refusals no longer present it as an estimate |
| Trial 2 | The same test after those fixes | A file left by the gate blocked a merge, so the hub now cleans its clone first. A merge conflict looked like a hub failure and cost an agent its run, so a conflict is now its own result. The model key was dead and nobody noticed, so `/healthz` now reports `model.keyOk`. In one later run with a working key, the verdicts told a shared docs file (`co_located`) from contradictory rewrites (`incompatible`) |
| "Three controlled trials" | Trials 1 and 2 and one more. The repo has no separate notes on trial 3 | `advisory` became the default |
| Trial 4 | Three agents, in `advisory` mode | 8 of its 26 notices were about work that had gone stale, mostly for contracts that had not changed. They are now one notice per merge, and only for what changed. Each notice delivered in the middle of a task cost about 3 seconds of thinking, so minor ones now wait for the end of the turn |
| The dogfood run | Six agents | 26 notices about stale work, six of them from one merge to one session. It led to the same fix as trial 4 |

Trial 4 and the dogfood run had five overlaps between them. All five were judged `co_located`, and
nothing was refused. No run without a script has produced an `incompatible` pair yet.
