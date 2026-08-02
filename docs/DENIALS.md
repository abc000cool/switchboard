# The false-denial rate, measured

Spec Part VIII, open problem 3:

> File-level leases refuse some work that would have been safe. Instrumenting that
> rate is the first post-v2 measurement, because it decides whether granularity is
> the next priority.

The hub has recorded the raw material since v2 — every Tier-1 denial goes into the WAL
with both sides' intents (`hub/src/denials.ts`), and the slow-path adjudicator's
`co_located | incompatible` verdict is attached to the record it explains. What was
missing was a way to *generate* contention on purpose, so that the rate means something
rather than describing whatever happened to occur.

`hub/scripts/contention-lab.mjs` is that generator. This document is the first
measurement it produced, what the numbers imply, and what they do not support.

> **Standing note (2026-08):** the measurement below was taken against pre-emptive
> file-level denial, which is no longer the hub's default. §§1–8 stand intact as
> the **strict-mode record** (`--leases strict` preserves that behavior
> byte-for-byte); §9 states what changed, why, and what this instrument means
> under the advisory default.

---

## 1. The instrument

The lab boots a real hub against a scratch bare repo, registers N simulated sessions,
and drives them through the real HTTP hook surface.

**Real, not mocked — this is the point:**

- the hub process itself (`src/index.ts start`), its HTTP server, its timers
- `POST /v1/hooks/session-start`, `/user-prompt-submit`, `/pre-tool-use`, `/session-end`
- `fastpath.ts` — every allow/deny/defer decision, including the deny reason strings
- the lease registry, the real 10-minute TTL, the real coupling test (`tasksCoupled`)
- the derived contract graph, parsed from an actual fixture tree on disk
- `hub_claim_task` / `hub_release_scope` over the real MCP endpoint
- the WAL, and with a model key the real slow-path adjudicator

**Simulated:** the agents. A session picks files from a distribution and intents from a
fixed corpus. No model decides which file to edit — which is the central caveat of the
whole document and is revisited in §6.

**Not exercised:** git. No micro-commits, no branches, no task-boundary sync, no build
gate. Sessions release scope with `hub_release_scope {taskDone: false}` — a real agent
call that frees a lease without a merge. This is deliberate: the question is what the
lease registry costs, and dragging the sync engine in would measure something else.

### Modes

The mode sets the edit distribution — how much the sessions' file sets overlap.

| mode | tree | edits aimed at the shared set | what it represents |
| --- | --- | --- | --- |
| `hot` | 61 files | 70% into 4 shared files | dense coupling; a worst case **by construction** |
| `mixed` | 121 files | 25% into 6 shared files | the plausible case |
| `wide` | 241 files | 3% into 6 shared files | separated work; the good case |

Every session owns an area (backend / frontend / infra / tests) and draws its
non-shared edits from that area alone.

### The agent behaviour model, stated because the numbers depend on it

- A session works **batches**: draw a plan of 4 files, make up to 16 edits across them
  (1–4 consecutive edits per file, as agents actually edit), then release the lease and
  start a new batch with new words from its human. 200 ms mean think time between edits.
- **On a denial it re-plans**, which is what the denial reason exists to enable: the
  refused path is deprioritised for 2 s, a replacement file from its own area joins the
  plan, and the session keeps working. It does not sit and hammer the lease.
- Lease turnover therefore comes from **explicit releases**, never from TTL expiry — in
  every run below, `leases expired by TTL: 0`. That matches cooperative agents; it does
  not model an abandoned session.

### Metric definitions

- **Gated edit** — one `PreToolUse` POST for an edit tool with a repo-relative path, i.e.
  one fast-path decision.
- **Denial** — a Tier-1 refusal (`denial.record` in the WAL). **Defer** — a coupled-task
  collision queued behind the lease (`lease.defer`). Both ship to the platform as a
  `deny`; only the WAL separates them, and the lab cross-checks its client-side view
  against the WAL on every run (`Accounting: consistent` in all runs below).
- **Blocking episode** — one uninterrupted stretch of denials for a (session, path) with
  no successful edit in between. Reported alongside raw denials because a retry policy
  can inflate denial counts without any additional work having been refused.
- **Time to reacquire** — from a denial to the same session's next *allowed* edit on the
  same path. Quantised by the 2 s backoff, so read it as "how long the path stayed
  unavailable, rounded up to the retry interval".
- **False denial** — a denial the adjudicator judged `co_located`: two workstreams that
  merely shared a file. `co_located / adjudicated` is the estimated false-denial rate.

---

## 2. What was run

Hub source pinned at commit `3d7950e` (the hub is byte-identical to `1f1e4b6`; that
commit added only `docs/AUTH.md`), extracted to a scratch copy so that work in flight in
`hub/src` could not move under the measurement. macOS, node v24.14.1, everything on
localhost, hook round trip mean 1.2–1.5 ms.

```
node scripts/contention-lab.mjs --mode <hot|mixed|wide> --sessions 6 --duration 120 --seed 1
node scripts/contention-lab.mjs --mode <hot|mixed|wide> --sessions 6 --duration 120 --seed 1 \
     --model --env-file hub/.env --drain-timeout 900
node scripts/contention-lab.mjs --mode hot --sessions 6 --duration 60 --seed 1 \
     --model --intents duplicate            # the control, §5
```

Each mode was run twice with the same seed — once with no model provider, once with
Anthropic configured — so the denial rate is measured independently of the adjudicator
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

The two passes of each mode agree to within 0.2 percentage points on ~2,400–3,100
decisions. The denial rate is a property of the workload, not of what the slow path was
doing behind it.

### Time to reacquire after a denial

| mode | measured | median | mean | p95 | max | never reacquired before the run ended |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| hot | 510 | 12.8 s | 18.7 s | 59.0 s | 89.7 s | 61 of 571 |
| mixed | 136 | 4.0 s | 8.4 s | 32.8 s | 45.5 s | 11 of 147 |
| wide | 14 | 2.0 s | 2.4 s | 5.7 s | 5.7 s | 0 of 14 |

(model-free passes). A denied agent is not stopped — it re-plans and comes back. What a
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
59% in `wide` — but only for sessions whose *task* was coupled to the holder's task. In
every run, the infra session and the tests session received **zero** defers: their
suggested paths sit on no derived contract (a `.yml` file is not parsed, and the test
files import modules that export functions rather than types, which the parser does not
register as contracts). Their collisions were all refusals.

That is a structural finding, not a tuning issue: `tasksCoupled` recognises a dependency
edge or a definer/consumer contract link, and areas that produce no contracts can never
be sequenced.

### Cost of the machinery itself

- Fast path: p50 0.29–0.50 ms, p95 1.1–1.6 ms, max 8.1 ms, at 20–26 decisions/second
  across 6 sessions. The spec's 50 ms budget is not close to being a constraint, and a
  richer decision would have room.
- Leases: 156 / 235 / 310 created per run (hot / mixed / wide), all released, none
  expired.
- Adjudication is cached by intent-pair hash, and the caching is what makes it viable:
  **502 verdicts in the hot run came from 20 model calls** (25:1), 139 from 16, 16 from
  7. Cost scales with distinct pairs of workstreams, not with denial volume.

---

## 4. The adjudicated split — the false-denial rate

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

`node scripts/denial-report.mjs <wal.jsonl>` reproduces these totals from the WAL offline;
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
   been safe** — 94–100% co-located. The premise of Part VIII open problem 3 is
   confirmed rather than refuted.
2. **But the absolute volume collapses with separation.** The `wide` run produced 16
   false denials in 3,071 edits across six agents in two minutes, each resolved in about
   two seconds. There is no engineering case for sub-file leases against that.
   The `hot` run — 70% of all edits aimed at four files — produced 567.
3. **So the question is not "is the rate high" (it is) but "does the workload put agents
   in the same file".** That is a property of the team's task decomposition, and
   Switchboard already has the lever: tasks with `suggestedPaths`, pre-leased at claim.

**Cheaper interventions than sub-file leases, in the order the data supports:**

- **Widen the defer path.** A defer is strictly better than a denial — ordered handoff
  instead of a re-plan — and today it requires a dependency edge or a derived contract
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
  unknown — and the false-denial rate *is* that mix. Treat 94–100% as the upper end of a
  range whose lower end is 0%.
- **The instrument and the proposed fix are the same model.** A measurement that asks a
  model to label the fast path's mistakes, and then proposes using that model to fix
  them, is circular unless the verdicts are spot-checked by a human. They have not been.
- **One seed per mode, one machine, one 120-second window, no git.** Lease TTL never
  fired; sync, build gates and micro-commits were not in the loop.

---

## 8. Reproducing

```
cd hub
node scripts/contention-lab.mjs --help
node scripts/contention-lab.mjs --mode hot --sessions 6 --duration 120 --seed 1 --json /tmp/hot.json
```

The scratch tree, hub data dir and WAL are removed at the end unless `--keep` is passed;
`--keep` prints the paths, and `node scripts/denial-report.mjs <dir>/hub-data/wal.jsonl`
reads the same run offline. With no model key the run reports everything except the
adjudicated split and says so, rather than leaving a blank column to be misread as zero.

Since the escalation ladder landed, the hub the lab spawns defaults to advisory
leases, under which pre-emptive denials do not occur; reproducing the strict-mode
numbers above therefore needs the mode set explicitly. The lab does not forward a
`--leases` flag, but the hub reads the environment (`config.ts`):

```
SWITCHBOARD_LEASES=strict node scripts/contention-lab.mjs --mode hot --sessions 6 --duration 120 --seed 1
```

---

## 9. Addendum: what this instrument means under the advisory ladder

Since commit `8163948` the hub defaults to `--leases advisory`. A cross-clone
overlap on a held lease is **allowed**: it lands on the editor's own session
branch, is recorded on the holder's lease (the overlaps ledger), and the pair is
queued for the same adjudication a denial used to trigger. A deny needs recorded
evidence — an `incompatible` verdict on that pair, or a real merge conflict on
the path within the last 30 minutes — and cites it (`hub/src/fastpath.ts`).
`--leases strict` preserves the behavior every number above measures.

### The motivation, from the live trials

The lab (§§1–8) established the rate in simulation. What converted the finding
into the default was three live trials with real Claude Code agents:

- **Every pre-emptively denied edit in the trials merged cleanly under git.**
  The denials refused only work that would have integrated — the lab's 94–100%
  co-located finding, observed live rather than simulated.
- **Strict-style blocking measured ~4x in wall-clock and dollars** at the
  trials' small (three-agent) scale. The cost was not the refusal itself but
  what followed it: re-planning around the refused path and waiting out the
  holder's lease.
- **Trial 2's audit also found the adjudicator had silently run on its
  deterministic fallback the whole run** — a dead key behind a confident banner
  (the reason `/healthz` now carries `model.keyOk`) — so no live verdict data
  existed until it was fixed. The one live adjudication run after that fix
  discriminated a docs collision (`co_located`) from contradictory rewrites
  (`incompatible`) correctly on its first outing.

Three trials at three-agent scale are cited as what they are: enough to show the
strict posture refusing only safe work at real cost, not a measurement of the
advisory posture's own failure modes.

### What the interesting rates become

Under advisory, the false-denial rate stops being the headline number — a denial
now carries its evidence by construction, so the rate this document measures
applies to strict-mode hubs. The quantities worth watching instead, all derivable
from state the hub already records:

- **Overlap volume** — entries on the leases' overlaps ledger: how often
  cross-clone pairs actually meet in a file at all. This is the denominator the
  denial rate used to hide.
- **The verdict split over adjudicated overlap pairs** — `co_located` vs
  `incompatible` on pairs that were *allowed* to proceed: how often an allowed
  overlap was genuinely contradictory work. The lab's control (§5) shows the
  judge can produce both answers.
- **Wasted-edit cost on incompatible pairs** — edits a session landed on its own
  branch between its first recorded overlap and the `incompatible` verdict that
  escalated it: the work advisory mode pays for and strict mode would have
  refused up front. This is the honest price of the ladder. Measured 2026-08-02
  (scratchpad `wasted-edit.mjs`: real hub, enrolled clones, live Anthropic
  adjudication, five engineered incompatible pairs with distinct wordings so the
  intent-pair cache could not collapse them):

  | | |
  | --- | --- |
  | pairs escalated | **5 of 5** |
  | window (first overlapping edit → evidence-backed deny) | **median 8.0s**, min 8.0s, max 10.0s |
  | edits riding the window at one edit / 2s | **median 4** |
  | denies citing their verdict | 5 of 5 |

  Reading: on a genuinely incompatible pair the ladder's exposure is ~8–10
  seconds — a handful of edits, landed on the editor's own branch, surfacing (if
  the pair really conflicts textually) as a factual `conflict` result at release.
  Strict mode's price for closing that window was a deny-wait cycle on *every*
  overlap, 100% of which merged cleanly in the trials this document records.
  Empirically, no incompatible pair has yet occurred in unscripted runs: trial 4
  and the six-agent dogfood produced five overlaps, all adjudicated
  `co_located`, zero escalations.
