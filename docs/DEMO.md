# Running the Switchboard demo

A tested path from cold laptop to the moment the room understands the product.
Everything here has been exercised end to end; the sharp edges called out are
real ones that were hit during rehearsal.

## The one sentence

Every parallel-agent tool runs N agents on one machine for one person.
Switchboard runs N agents across M people's machines, on one repo, and keeps the
work fitting together while it is being built.

## Setup (about five minutes, do it before the room fills)

```bash
# 0. once: dependencies for both halves. demo.mjs runs the CLI bundle and starts
#    the hub with the hub's own tsx, so both need installing.
cd <switchboard>/cli && npm install && npm run build
cd ../hub && npm install

# 1. stand the whole demo up (fixture repo + hub + clones + tasks)
cd <switchboard> && node scripts/demo.mjs --clones 2
```

That prints a board URL and one `cd … && claude` line per clone. It creates a
self-contained fixture repo (a small cart service) on a local bare origin under
`$TMPDIR/switchboard-demo`, so nothing touches GitHub and nothing can fail on
network credentials. Four tasks with overlapping suggested paths are already on
the board. `--dir <path>` puts it somewhere else, `--port` moves the hub, and
`node scripts/demo.mjs --stop` stops the hub it started.

Then, **before the audience is watching**:

1. Open the board URL on the projector. Confirm you see the graph with task nodes.
2. Run `claude` once in **each** clone and accept the workspace-trust dialog.
   This is the step that most reliably eats time on stage. Quit the session after
   it starts — you only need the trust prompt answered and the clone registered.
3. Leave one terminal per clone open, sized large, font bumped.

For a two-machine demo, replace `--clones 2` with `--clones 1` on the hub machine
and pass `--host <your-lan-ip>` so the second machine can reach the hub; clone the
fixture repo to the second machine and run `claude` there. Check reachability with
`curl http://<lan-ip>:7420/healthz` from the second machine **first**.

## The run (about four minutes)

**Beat 1 — the board is the product.** Start on the graph. Sessions are the
glowing circles, tasks the rounded squares, contracts the diamonds, held files the
small pills. Hover a session node: the floating card shows the human, the machine,
what they asked for in their own words, the file they hold, and the lease
countdown. Say: *this is one repo, two machines, and nobody has typed a command at
each other.*

**Beat 2 — the collision.** In terminal A: *"add a variantId field to
src/api/cart.js"*. Let it start editing — the graph grows a lease edge to that
file. Now in terminal B, ask for the **same file**: *"add a variantId field to
src/api/cart.js"*.

B gets refused, and the refusal is the demo. It is not an error — it names who
holds the file, on which machine, until when, what they are doing, and which paths
and tasks are free. Read it aloud. The agent then re-plans on its own. On the
board, a red dashed conflict edge snaps between the two sessions and the denial
takes over the flash zone.

**Beat 3 — the thing git cannot see.** Ask A for *"optimistic cart updates so the
count changes instantly"* and B for *"a loading spinner on the button until the
server responds"*. Different files. No lease conflict. Git would merge both
cleanly and ship a broken interaction. Switchboard flags it, because a model reads
both intents and says so in one factual sentence. (Needs `ANTHROPIC_API_KEY` in
`hub/.env` — verify before you start, the hub prints its provider at startup.)

**Beat 4 — it lands, green.** Have A finish and release: the task flips done, the
build gate runs, the squash merge lands on `switchboard/live`, and every other
session's divergence counter converges back to zero. Say: *the shared branch is
green by construction — red work stays with its author.*

## Pre-flight checklist

- [ ] `hub/.env` has `ANTHROPIC_API_KEY`; the hub's startup line says `model: Anthropic (…)` and not `model: none`
- [ ] Board opens and shows nodes, on the projector, at the resolution you will actually use
- [ ] `claude` has been run once in every clone and the trust dialog accepted
- [ ] Build-gate commands are fast (the fixture uses `npm test`, which is instant) — a slow gate stalls beat 4
- [ ] Terminals are large and the font is legible from the back
- [ ] `node scripts/demo.mjs` re-run for a clean slate right before you start

## When something goes wrong

| Symptom | Do this |
| --- | --- |
| No denial happens | The second agent probably edited a different file. Name the exact path in the prompt. |
| Board is empty | Check the hub is up: `curl <hub>/healthz`. It reports clone and live-branch readiness, not just liveness. |
| An agent says the `hub_*` tools are missing | It is the first session in a clone that predates the committed `.mcp.json`. Restart that session. |
| A session is stuck on the degraded badge | Its pull failed; the work is safe. Use the resync control on its card, or carry on — it is honest UI, not a crash. |
| A dead agent is holding the file you need | Click its node, force-release with a reason. It is on the board because it happens. |
| Everything is wedged | `node scripts/demo.mjs` rebuilds the whole thing in under a minute. Practise this once so you can do it while talking. |

## What to say if asked the hard questions

- **"Is this just file locking?"** The lock is deliberately dumb and instant so it
  never adds latency to an edit. The judgment runs behind it: adjudication reads
  both agents' intents, and Tier-3 detection catches conflicts in files that never
  touch. Locking is the floor, not the product.
- **"What if the hub goes down?"** It fails open, in tiers, on purpose — a
  coordination plane in the write path of every edit must never be able to brick a
  team. A local lease snapshot keeps denying for 90 seconds, a git pre-commit hook
  is the last line, and syncs flush when the hub returns. Availability loss costs
  freshness, never correctness.
- **"Does it scale?"** Honestly: it is most valuable on a large codebase with wide
  separation, and a dense small one produces denial storms. The measurement that
  decides the next move — the false-denial rate — is instrumented, not asserted:
  every denial is logged with both intents and the adjudicator's verdict, and
  `cd hub && node scripts/denial-report.mjs` prints the rate from the WAL. Run it
  after the demo if someone pushes; the honest answer today is that the sample is
  small.
- **"Is the sub-50ms claim real?"** It is on the board. The top rail's `fast path
  p95` is the measured hub-side decision time over the last 512 decisions, and
  `curl <hub>/healthz | jq .fastPath` says the same thing.
