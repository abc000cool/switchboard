# Multiplayer control plane — design

The board stops being only a window. It becomes the place a human watches every
agent's conversation and steers any of them, from one screen, across machines.

This inverts spec §24's "the board is a window, not a control panel" — a
deliberate product decision, recorded here rather than made silently. The
window discipline survives in one place: the **view tier** (the projector link)
is still read-only and still shows no transcripts.

## 1. Two tiers, because driving someone's agent is not the same as watching

| Tier | How you get it | What it can do |
| --- | --- | --- |
| **view** | the board key in the URL hash (`#k=`) — the projector link | see the graph, tasks, contracts, notices, activity. No transcripts, no controls. |
| **control** | an operator token, added to the hash (`&op=`) | everything above, plus read a session's conversation, send it a prompt, and use force-release / cancel / revert / resync |

Operator tokens are minted on the hub machine and are per-human, so every
control action is attributed:

```
switchboard-hub operator add ansh     # prints the token once
switchboard-hub operator list|revoke <name>
```

That binary exists only after the one-time hub build in README (`hub/dist/` is
gitignored). Until then the same subcommands run as `cd <switchboard>/hub && npx
tsx src/index.ts operator add ansh`; the hub prints the form that works for it,
data dir included, in its startup summary.

Stored hashed (sha256) in the hub data dir, never in HubState, never in a
snapshot. Every control action appends an audit entry naming the operator, and
the affected session is told — factually — what a human did to it.

Rationale for a second credential rather than reusing the board key: the board
key is designed to be shown on a projector and shared into a room. Anything that
can drive an agent on someone else's laptop must not be readable off a wall.

## 2. Reading the conversation

Every Claude Code hook receives `transcript_path` on stdin — the session's own
JSONL. The CLI already gets it and currently discards it.

- The per-session heartbeat daemon (already resident) tails that file and POSTs
  **projected turns**, never raw lines.
- Projection keeps: role, text (capped), and tool uses as `name` + target path or
  command. It **drops `thinking` blocks entirely** and reduces `tool_result` to
  ok/failed plus a size — the transcript carries file contents, command output
  and whatever secrets passed through, and none of that needs to leave the
  machine to make the feature work.
- The hub keeps a bounded ring per session (200 turns), outside the board
  snapshot. It is served only to the control tier, on demand, over its own SSE
  topic while a session panel is open.
- Opt-out per repo: `"transcripts": false` in `.switchboard/config.json`. Read
  through `transcriptsEnabled` (cli/src/transcript.ts): **only `true` or absence
  keeps it on**, and every other value — `"false"`, `0`, `"no"`, `null` — is off.
  The earlier `!== false` test read all four as consent, so a repo that believed it
  had opted out kept shipping full projections; the knob now fails in the same
  direction as `transcriptDetail`, towards disclosing less than the author may have
  meant rather than more.
- A `target` is scrubbed the same way whichever branch produced it: a `file_path`
  and every absolute path **inside a command** become repo-relative, or their
  basename when they are outside the clone, so the machine's directory layout stays
  on the machine. URLs are left whole (a path after `:` or `/` is a scheme or an
  authority, not a filesystem path). What remains of a command is still sent as
  written — see §2b.
- Invisible directional and formatting controls (U+202A–U+202E, U+2066–U+2069,
  U+200B–U+200F, U+2060–U+2064, U+061C, U+FEFF) are removed from `text`, `target`
  and `excerpt` alike. They change what a reader sees without changing what a
  comparison sees — `safe.ts<U+202E>gnp.exe` renders as `safe.tsexe.png` — and the
  board shows these strings to a human deciding whether to let an agent continue,
  at view tier possibly on a projector. The hub and board hold their own copies of
  this rule; agreeing is checked on each side, not assumed.

Wire shape (hub ⇄ cli and hub ⇄ board):

```ts
type TranscriptTurn = {
  seq: number            // monotonic per session
  at: number
  role: 'user' | 'assistant'
  text: string           // capped, may end with '…'
  tools: { name: string; target?: string }[]
  truncated?: boolean
}
```

`POST /v1/hooks/transcript` — body `{ sessionId, cloneId, machineToken, turns }`.
Authenticated by the clone's machine token, the same credential SessionStart
proves; a session's transcript can only be written by its own clone.

## 2b. What `verbose` actually costs, measured

`transcriptDetail: "verbose"` is repo-wide, lives in the committed
`.switchboard/config.json`, has no per-clone override, and nothing discloses it at
runtime — a teammate who clones a repo where it is already on is never told.

A census over 439 real transcripts (20,051 excerpts) found what it ships:
Bash 44.5%, **Read 24.6% — raw file contents**, Edit 18.5%, Write 4.7%, with 43
credential-shaped excerpts in the sample, including a real secret printed by
`vercel env pull`.

Two consequences worth stating plainly rather than discovering later:

- Turning it on is a decision about **everyone's** machine in the repo, not just
  the person who edits the config. Say so when you turn it on.
- Even in the default `summary` mode a Bash tool's `target` is the command line
  itself, so an `export TOKEN=…` or a `curl -H "Authorization: …"` is visible to an
  operator. That is the intended audience, but it is not "nothing leaves the
  machine", and the code used to claim otherwise.

## 3. Driving an agent

A prompt typed on the board becomes the agent's next instruction. Delivery uses
what the platform actually offers, in this order:

1. **Turn boundary (primary).** The Stop hook returns
   `{"decision":"block","reason":"<the operator's words>"}` and the agent
   continues with them. This is the documented mechanism for making a session
   keep going with new instruction. `stop_hook_active` is respected: if this
   stop was already blocked once, the prompt is delivered as context instead, so
   the 8-consecutive-block cap can never be reached by us.
2. **Mid-turn (fallback).** If the agent is between tool calls, the queued prompt
   rides the next hook's `additionalContext`, clearly attributed:
   `Operator Ansh sent: …`. Attribution matters — §16 forbids the *hub* from
   issuing imperatives, but a human's instruction, relayed as a human's
   instruction, is honest.
3. **Ended sessions (the resident resumer).** A session that has ended fires no
   hooks, so neither path above exists for it — and sessions end constantly (every
   `claude -p` run ends; humans close terminals). The prompt is delivered by a
   process that outlives sessions instead: `switchboard serve`, one resident daemon
   per clone, which runs
   `claude --resume <sessionId> -p "<the operator's words>" --permission-mode acceptEdits`
   in that clone. Details in §7.

`POST /v1/ops/prompt { sessionId, text }` with an operator token. The prompt is
queued, WAL-logged, shown in the panel as pending, and marked delivered when a
hook takes it — or when the resumer takes it (§7).

## 4. What the session is told

An agent whose work is being steered learns it, factually:

- prompt delivered → the text, attributed to the operator by name
- force-release / cancel / revert → already factual; now also name the operator

Silent remote control of a running agent is the kind of thing that makes a tool
untrustworthy. Everything a human does from the board is visible to the agent it
was done to, and lands in the activity feed.

## 5. Endpoints added

| Method | Path | Tier | Purpose |
| --- | --- | --- | --- |
| POST | `/v1/hooks/transcript` | clone token | append projected turns |
| GET | `/v1/sessions/:id/transcript` | control | the ring, for panel open |
| GET | `/v1/sessions/:id/stream` | control | SSE of new turns |
| POST | `/v1/ops/prompt` | control | queue a prompt for a session |
| GET | `/v1/ops/whoami` | control | validate a token, return operator name |

The existing `/v1/ops` actions (force-release, cancel) move from the board key to
the operator token, so control is one credential everywhere. `/v1/board/actions`
keeps working for the three original controls at view tier — revert already
required its own confirmation and now additionally requires control.

## 6. Wire seams (settled during the build)

Where §5 left the transport open, these are the shapes both sides implement.
`EventSource` cannot set headers, so the operator token travels as a query
parameter uniformly rather than differently per endpoint.

- **Operator token transport:** `?op=<token>` on every control-tier request.
  `GET /v1/ops/whoami`, `GET /v1/sessions/:id/transcript`,
  `GET /v1/sessions/:id/stream`, `POST /v1/ops` (force_release, cancel),
  `POST /v1/ops/prompt`, and `POST /v1/board/actions?k=…&op=…` for `kind: revert`
  only — resync and note stay view-tier.
- **whoami:** `{ ok: true, operator: "<name>" }`.
- **Transcript GET:** `{ ok: true, turns: TranscriptTurn[], prompts?: PendingPrompt[] }`
  with `PendingPrompt = { id, at, operator, text, status: 'pending' | 'delivered' }`.
- **Session SSE:** event `turns` carrying `TranscriptTurn[]`; event `prompt`
  carrying a single `PendingPrompt` on queue and on delivery.
- **Revert gate:** `BoardDeps` takes an optional
  `verifyOperator?: (token: string) => string | null`. Revert requires control
  once it is wired in index.ts; until then revert stays view-tier so main never
  goes red mid-build.

## 7. Steering a session that has ended — `switchboard serve`

The board's third delivery path (§3.3). One resident daemon per clone, started by
whoever owns the machine:

```sh
switchboard serve [--hub <url>] [--detach]   # resident; --detach forks and returns
switchboard serve --stop                     # stops it
```

It refuses to run twice for one clone (`.switchboard/serve.pid`, the heartbeat
daemon's idiom: a live pid is named and nothing is started; a dead one is taken
over). It requires an enrolled clone — its only job is an authenticated poll, so
an unenrolled clone is told to `join` rather than left spinning on 401s. `reset`
and `uninstall` stop it, because a daemon that outlives sessions by design will
otherwise outlive the install too.

### What it does

Registration, liveness and the poll are **one request**, on the clone token —
the same credential every other `/v1/hooks/*` call presents. No second credential
exists for this:

```
POST /v1/hooks/resumer      Authorization: Bearer <cloneToken>
```

Each poll (default every 5s, hub-adjustable) the daemon states what it is and
what it can do, and the hub answers with work. When a job arrives it runs, in the
clone:

```
claude --resume <sessionId> -p "<the operator's words>" --permission-mode acceptEdits --output-format json
```

`--output-format json` is not decoration: exit status alone cannot tell a refused
run from a completed turn, and the board is owed the difference. The `-p` text is
the hub's own attributed relay (`Operator Ansh sent: …`) passed through verbatim —
the CLI words nothing itself, which keeps §16 true of the CLI and §3's attribution
true of the delivery.

The resumed process is an ordinary Claude Code run, so it fires the ordinary
hooks: SessionStart re-registers the session, records its transcript path and
spawns the pump; PostToolUse micro-commits and reports; Stop reports and pulls.
**Its transcript therefore reaches the hub through exactly the §2 path a live
session uses** — the daemon has no transcript channel of its own and adds none.
That is verified twice over, not assumed. In the suite, `cli/test/cli.test.ts`
drives a `claude` stand-in that fires the same SessionStart hook and asserts the
resumed turns arrive at `/v1/hooks/transcript` and the session re-registers at
`/v1/hooks/session-start`. Live, against `scripts/demo.mjs` and the real binary
(2.1.220), a resume driven by the daemon advanced the clone's acknowledged
transcript tail from seq 4 to seq 6 on the real hub — an ack the pump only records
once the hub has taken the turns.

### Safety

- **What becomes argv is checked, not trusted.** The daemon turns two hub-supplied
  strings into `claude`'s argv, and `claude` declares `-r, --resume [value]` with an
  **optional** value and the prompt as a positional — so either string beginning
  with `-` is parsed as a separate *option of the run*, not as the id or the words.
  `--dangerously-skip-permissions` and `--settings <json>` (whose hooks are
  arbitrary commands) are both reachable that way, which makes this arbitrary
  execution as the clone's user rather than "claude misbehaves". Nothing
  authenticates the hub to the daemon — the clone token is what the CLI presents,
  not something the hub presents back, and the documented deployment is plaintext
  HTTP — so the daemon validates before anything becomes argv: a `sessionId` must
  match `/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/` (the same shape keeps it inside its
  own transcript directory, since it is joined onto a path) and a `text` beginning
  with `-` is refused. Both refusals are reported through the ordinary path, so a
  refused prompt is stated rather than left pending. Under an honest hub the text is
  the attributed relay and *always* begins with `Operator <name> sent: ` — that
  prefix was the only thing standing between an operator's leading `-` and this
  same parse, which made it a security control living in the hub's phrasing. It is
  now a rule in the daemon as well. **No shell is involved in the spawn** (`spawn`
  without `shell: true`), so `$(…)`, backticks, `;`, quotes and newlines arrive as
  one inert argv element; that is a property of the spawn path and must not regress.
- **One resume per clone at a time.** The pidfile makes one daemon; the daemon
  runs one job and queues the rest (8 deep). A job that arrives while another runs
  is never started in parallel and never dropped — past the queue depth it is
  refused out loud. The pidfile is per **checkout**, though, and two checkouts can
  hold one clone token: `local.json` is gitignored but a `cp -R`, a restored backup
  or a container image copies it, and the hub then hands one clone's jobs to
  whichever polls. Neither pidfile can see the other, so the hub's own record is
  what closes it: the beat carries `pid`, `machine` and `root`, the hub echoes the
  process it regards as this clone's resumer (`resumer` below), and a daemon that
  reads a record naming another live process states that and stops rather than
  competing. A record naming a dead pid on this machine is stale — its own crashed
  predecessor — and is not stood down for.
- **Never over uncommitted work, and never when the answer is unknown.** A resume
  does not start while the clone has uncommitted changes to **tracked** files. A
  resumed session micro-commits every edit and rebases at its safe points, so a
  human's uncommitted hand-edit would be absorbed into a commit attributed to that
  session, or replayed over. Untracked files are deliberately *not* a blocker: that
  is the same boundary the Stop hook's pull already uses when it chooses between a
  hard reset and a rebase, and a rule that tripped on any stray build artifact would
  refuse every resume forever.

  The guard answers `clean | dirty | midway | unknown`, and **only `clean`
  proceeds**. It used to answer the empty list for both "the tree is clean" and
  "`git status` failed", so every way of making git fail turned the rule off — a
  corrupt or truncated index, an unreadable `.git`, no `git` on PATH, the 15s
  timeout on a large repo, a `safe.directory` dubious-ownership refusal. That is now
  `unknown`, and refused, the same fail-closed posture `locateSessionTranscript`
  takes for a `missing` transcript. `midway` is the other clean-looking hazard: a
  stopped rebase, an unfinished merge, a cherry-pick, a revert or a bisect
  (`.git/rebase-merge`, `.git/rebase-apply`, `MERGE_HEAD`, `CHERRY_PICK_HEAD`,
  `REVERT_HEAD`, `BISECT_LOG`) can each sit over a perfectly clean worktree, and a
  resumed session's micro-commits would land inside the operation — on a detached
  HEAD, mid-rebase. `git status` is also run with an explicit
  `--ignore-submodules=untracked`, so a repo-level `diff.ignoreSubmodules=all`
  cannot hide a submodule whose *tracked* content is modified. Stated limit: a file
  marked `--assume-unchanged` is invisible to `git status` by design and is not
  detected here; the guard sees what git reports.
- **Environment hygiene.** The resumed process gets the daemon's environment plus
  `CLAUDE_PROJECT_DIR` (the hook bundle's spawn idiom), minus `CLAUDECODE`,
  `CLAUDE_CODE_ENTRYPOINT` and `CLAUDE_CODE_SSE_PORT` — `switchboard serve` is
  routinely typed into a terminal inside a session, and those three describe *that*
  process.
- **Nothing sits pending.** Every path out of a job reports, including the ones
  that never spawn anything: no `claude` on PATH, a dirty tree, a session id this
  clone has no transcript for, a full queue, a spawn error, a 15-minute timeout, a
  non-zero exit (with its code and a stripped 400-char excerpt), and success. The
  board states what happened instead of showing a prompt pending forever.
- **An unknown session id is a refusal, an unlocatable one is not.** The daemon
  looks for `<sessionId>.jsonl` in the directory the last SessionStart recorded,
  then under `$CLAUDE_CONFIG_DIR/projects/<encoded cwd>` and
  `~/.claude/projects/<encoded cwd>`. A directory that exists and lacks the file
  means the id is not this clone's, and the resume is refused with the directories
  named. If **no** candidate directory exists, absence proves nothing and the
  resume goes ahead — `claude` gets to answer for itself.

### The wire (CLI half built; hub half specified)

```ts
// cli/src/wire.ts — implemented and shipped in the bundles
type ResumerBody = {
  cloneId: string          // a CLAIM: the hub reads identity from the token, as it does for sessions
  machine: string
  at: number
  pid: number
  root: string             // the CHECKOUT; pid+machine+root is what tells two copies apart
  claudeAvailable: boolean // false ⇒ registered and still not wakeable
  busySessionId?: string   // set while a resume runs; the beat continues throughout
  queued?: number
  results?: ResumeReport[] // re-sent until a poll succeeds; never dropped on a dead hub
}
type ResumeReport = {
  promptIds: string[]
  sessionId: string
  outcome: 'started' | 'finished' | 'failed'
  detail?: string          // ≤400 chars, control characters stripped (cli/src/strings.ts)
  exitCode?: number
  resumedSessionId?: string // when the platform forked a new id
  at: number
}
type ResumerResponse = {
  ok?: boolean
  work?: ResumeJob[]       // at most one job per session; the daemon queues extras
  pollMs?: number          // clamped by the daemon to [200, 60000]
  cancel?: { sessionId: string }              // §8
  resumer?: { pid: number; machine: string; root?: string }  // who the hub records as this clone's resumer
}
type ResumeJob = {
  promptIds: string[]
  sessionId: string
  text: string             // already the attributed relay; passed to -p verbatim
  operator: string
  at: number
}
```

**The hub half, precisely.** Six changes, none of which the CLI can make:

1. **Route.** `case '/v1/hooks/resumer'` in `hub/src/http/server.ts`, inside the
   existing `/v1/hooks/` prefix so the clone gate already runs before dispatch:
   `return json(res, 200, deps.hooks.resumer(body, cloneAuth))`. The body names no
   session, so `namedSessionId` finds nothing and the gate's ownership check is a
   no-op — which is correct: this request acts for a *clone*, not a session. A hub
   that has not shipped this answers 404; the CLI states that once and keeps
   polling, so old hub + new CLI is a stated degradation, not a break.

2. **Identity from the token, never the body.** The handler reads
   `auth.cloneId`, exactly as `registerSession` does (`Session.cloneId` comment in
   `types.ts`). `body.cloneId` is a claim; honouring it would let any enrolled
   clone collect another clone's prompts and run them on its own disk.

3. **A resumer registry, outside `HubState`.** Suggested `hub/src/resumers.ts`:
   `Map<cloneId, { cloneId, machine, pid, claudeAvailable, busySessionId, lastSeen }>`,
   in memory, like `transcripts.ts` and for the same reason — it is liveness,
   rebuilt within one poll after a restart, and holds nothing anyone can act on
   later. Putting it in `HubState` would add a WAL line per clone per 5 seconds for
   a fact that expires in 15. A clone counts as wakeable when
   `now - lastSeen < 3 × pollMs` (30s at the default) **and** `claudeAvailable`.
   The board's session rows want a derived `resumable: boolean` (its clone has a
   live resumer) so the panel can offer the composer on an ended session.

4. **`queuePrompt` accepts a prompt for a `gone` session when its clone has a live
   resumer** (`hub/src/prompts.ts`, the `session.status === 'gone'` branch). Today
   that branch refuses outright; it should refuse only when no resumer is resident,
   and say so in the same factual register — naming `switchboard serve` as what is
   absent rather than telling anyone to run it. Accepted prompts queue exactly as
   they do now (notice to the session, activity entry naming the operator).

5. **Hand-off and outcome, through the store.** On a poll, take the pending
   prompts for that clone's `gone` sessions, oldest first, one session per
   response, join their texts with the existing `operatorPromptRelay` (the same
   join `deliverPrompts` uses), and mark them delivered with a third
   `deliveredVia: 'resume'` (`OperatorPrompt` in `types.ts`, the `prompt.delivered`
   mutation in `state.ts`). Marking at hand-off is what stops the resumed run's own
   SessionStart from delivering the same words a second time as context. Then a
   `prompt.resumeOutcome` mutation `{ promptIds, state, detail, at }` records what
   the daemon reported, plus an activity entry naming the operator and the outcome
   (§4 — everything a human does stays visible). A daemon that dies mid-resume
   leaves a prompt delivered-via-resume with no outcome; the panel should say that
   plainly. Re-offering it would be worse: nobody can tell, hub-side, whether the
   agent already did the work.

6. **Echo the resumer record, and keep the incumbent while it is live.** *(Required
   by the CLI half already shipped; the daemon reads it and stands down.)* The
   resumer registry (3) holds one record per clone. A poll from a `pid`/`machine`
   pair that does not match the live record is a **second checkout holding the same
   clone token** — a `cp -R`, a restored backup, a container image — and not a
   restart, because the pidfile already prevents a second daemon per checkout. The
   hub therefore:

   - keeps the incumbent's record while it is live (`now - lastSeen < 3 × pollMs`)
     instead of silently overwriting it with the newcomer's, and states the change
     when it does happen (an activity entry naming both `root`s is enough — this is
     a fact about someone's disk, not an error);
   - returns `resumer: { pid, machine, root? }` — **its own record, on every
     successful resumer poll**, to every caller including the incumbent. The daemon
     compares it to its own `pid` + `os.hostname()`: equal means carry on, different
     means stand down. Omitting the field entirely is the pre-change behaviour and
     the daemon carries on, so an older hub is a stated degradation, not a break;
   - must not hand `work` to a clone whose record it is about to contradict: the
     newcomer stands down on the same response, and a job in that response would be
     queued by a daemon that is exiting.

   The daemon takes one liberty with the record, which the hub does not need to
   model: a record naming a pid on the *same machine* that is no longer running is
   treated as stale (its own crashed predecessor) and not stood down for. Without
   that, a clone whose daemon crashed would refuse to resume for a whole liveness
   window.

### What is still unsupported

- **A clone with no resident daemon cannot be woken.** `switchboard serve` is
  started by a human on that machine; nothing starts it automatically, and there is
  no reason to think Switchboard should be the thing that installs a launch agent.
  The board says whether a clone has one, and for clones that do not, §3.3's old
  behaviour stands: the panel states the end and prints the resume command.
- **Workspace trust: measured, not assumed.** On Claude Code 2.1.220 a live
  `claude --resume <id> -p … --permission-mode acceptEdits --output-format json`
  ran to completion in an **untrusted** demo clone: the trust dialog degraded only
  the `permissions.allow` entry (stated on stderr), while the project hooks ran,
  the session re-registered, and its transcript reached the hub. So the dialog is
  not the blocker this section originally expected. What it does still cost is the
  `hub_*` pre-approval, exactly as it does for a human-started session. A future
  version that gates hooks on trust would break this path silently, which is why
  the daemon reports the exit code and stderr excerpt rather than assuming success.
- **Resume forks are reported, not reconciled.** 2.1.220 keeps the session id on
  `--resume` (verified live: `session_id` came back unchanged, and the clone's
  transcript tail advanced on the same file rather than starting a new one). If a
  version forks instead, the daemon reports `resumedSessionId` and the hub gets a
  second session row; nothing merges the two histories.
- **Cancel: §8 now covers the running resume.** `/v1/ops` `cancel` still means
  cancel-a-task; stopping a resume is `POST /v1/ops/resume/cancel`, and it reaches the
  daemon on the poll it was already making. `switchboard serve --stop` remains the way
  to stop the daemon itself.
- **One clone, one prompt at a time.** Two prompts for two ended sessions in the
  same clone run in sequence, not in parallel; the second waits behind the first.

## Addendum — verbose transcript detail (`transcriptDetail`)

**Status: the board half is built and tested; the CLI half and the hub
passthrough are not.** This section is the handover for those two.

### Why

§2 drops `tool_result` entirely. That is the right default and it stays the
default — a tool result is file contents and command output, and it does not need
to leave the machine for the panel to be useful. But an operator watching a
session sees `Bash · npm test` and cannot see whether it passed, which is exactly
the moment they opened the panel for. So: an **opt-in** second detail level, off
unless a repo asks.

### The knob

`.switchboard/config.json` (committed, no secrets):

```jsonc
{
  "transcripts": true,              // existing: false disables projection entirely
  "transcriptDetail": "summary"     // NEW: "summary" (default) | "verbose"
}
```

- `summary` is today's behaviour, byte for byte. An absent or unrecognised value
  **is** `summary` — a typo must not silently start shipping command output.
- `verbose` changes exactly one thing: each projected `tool_use` may carry an
  `excerpt`.
- `thinking` and `redacted_thinking` blocks are dropped whole in **both** modes,
  always. That is not a setting and must not become one.

### Wire delta

```ts
// cli/src/wire.ts and hub/src/transcripts.ts — one optional field, nothing else
type ToolUse = {
  name: string
  target?: string
  /** verbose only: ≤400 chars, elided in the middle, control characters stripped */
  excerpt?: string
}
```

`TranscriptTurn` is otherwise unchanged, so a summary-mode clone, an old clone and
a new hub all keep interoperating: the field is simply absent.

### 1. `cli/src/transcript.ts` — the projection (NOT MINE THIS WAVE)

`projectRecord` walks a record's content blocks. Today `tool_result` falls into
the catch-all that drops everything unrecognised. The change:

1. Add a `detail: 'summary' | 'verbose'` parameter to `projectTranscriptLine`
   and `tailTranscriptFile`, read from `readConfig(root).transcriptDetail` by the
   pump pass in `hookmain.ts` (`detail === 'verbose' ? 'verbose' : 'summary'` —
   default on anything else, including a missing config).
2. In `summary`, change nothing at all.
3. In `verbose`, when the block is `type: 'tool_result'`, extract its text
   (`content` is either a string or an array of `{type:'text', text}` blocks;
   ignore image blocks entirely), then attach it to the tool use it belongs to.

   The join is `tool_use_id`: a `tool_result` block arrives on the **next**
   record (a `user` record), not the one carrying the `tool_use`. So the pump
   needs a small bounded map from `tool_use_id` → the turn+tool it belongs to,
   holding at most the last ~32 tool uses, and it emits the excerpt on the turn
   that already went out only if that turn has not yet been POSTed. **Simpler and
   preferred:** hold a projected assistant turn back until the next record is
   read, so a tool use and its result are POSTed together. A tool result that
   never arrives (session ended mid-tool) just means no excerpt.
4. Cap with the same shape the board uses — head + `' … '` + tail, total exactly
   400 — and strip control characters (ANSI runs, `\r`, C0/C1 except `\t` and
   `\n`) before capping. `hub/board/src/session.ts` exports `elideMiddle` and
   `excerptText`; copy the two functions rather than importing across packages
   (the packages share no code today and should not start here).
5. A `tool_result` whose text is empty after stripping produces **no** `excerpt`
   field — not an empty string. An empty disclosure is a lie about there being
   output.

Regression tests for `cli/test/cli.test.ts`: summary mode is unchanged on a
transcript containing tool results; verbose mode attaches the excerpt to the right
tool; the 400-char cap is exact and elides the middle; a `thinking` block is
dropped in verbose too; an unrecognised `transcriptDetail` behaves as `summary`.

### 2. `hub/src/transcripts.ts` — the passthrough (NOT MINE THIS WAVE)

`sanitizeTurn` rebuilds each tool as `{name, target}` and therefore **drops
`excerpt` today**, so the board never sees one even after the CLI sends it. Add
the third field to that rebuild, with the hub's own ceiling applied — the CLI caps
first, but the hub is the boundary that holds:

```ts
const EXCERPT_CAP = 400
// inside the tools.push({...}) in sanitizeTurn:
...(typeof excerpt === 'string' && excerpt.length > 0
  ? { excerpt: excerpt.length > EXCERPT_CAP ? excerpt.slice(0, EXCERPT_CAP - 1) + '…' : excerpt }
  : {}),
```

Nothing else moves: transcripts already live outside `HubState`, outside the WAL
and outside every board snapshot, and they are already served to the control tier
alone. A test in `hub/test/multiplayer.test.ts` should pin that an over-long
excerpt is capped by the hub even when the CLI did not cap it.

### 3. The board half — DONE

`hub/board/src/session.ts` carries `ToolUse.excerpt`, `TOOL_EXCERPT_CAP = 400`,
`elideMiddle()` and `excerptText()`; `readTurns` cleans and re-caps every excerpt
it accepts, because the panel is the last boundary before an operator's browser.
`hub/board/src/components/drawer.tsx` renders a chip with an excerpt as a native
`<details>` — collapsed, the same chip as before, opening onto a `<pre>` that is
escaped by React and never `dangerouslySetInnerHTML`. A chip with no excerpt stays
a plain `<span>` and offers nothing to open, so `summary` mode looks exactly as it
does today.

Covered by `hub/test/board.test.ts` (elision, control-character stripping, the
board-side cap, the rendered disclosure, and that a hostile excerpt is escaped)
and by `hub/board/test/drawer-live.mjs`, which reports the end-to-end disclosure
as a **stated skip** until the two halves above land.

## 8. Cancelling a resume (contract)

An operator who wakes a session must be able to stop it. Today only `switchboard
serve --stop`, typed on that machine, ends a running resume — which is the one
machine the operator may not be sitting at.

- **`POST /v1/ops/resume/cancel { sessionId }`**, control tier. Refuses factually
  when that clone is not running the named session.
- The hub marks the prompt's resume state `cancelling` and returns
  `cancel: { sessionId }` on that clone's **next resumer poll** — the daemon is
  already polling, so no new channel and no inbound connection to a laptop.
- The daemon kills its child (SIGTERM, then SIGKILL after a grace period), and
  reports `state: 'cancelled'` through the ordinary report path.
- The hub records the outcome and appends an activity entry naming the operator,
  exactly as `finished` and `failed` do.

Wire deltas: `ResumerResponse` gains `cancel?: { sessionId: string }`;
`ResumeReport['state']` gains `'cancelled'`; `OperatorPrompt.resume.state` gains
`'cancelling' | 'cancelled'`.

Deliberately not built: cancelling a *live* session's turn. A prompt already
delivered to a running agent is that agent's instruction, and yanking it midway
is the kind of half-applied edit the lease model exists to avoid.

### A clone that goes quiet (hub half, as built)

The cancel has no way to reach a daemon that never polls again, and the hub cannot
open one: there is no inbound path to that laptop, by design. So the state is bounded
at both ends rather than hoped away.

- **Before the mark.** The cancel is refused unless the session's own clone has beaten
  inside the §7 liveness window (3 missed polls) *and* its beat says it is resuming that
  session. A clone that is already quiet is refused with that fact and nothing is
  written, so the common case never enters `cancelling` at all.
- **After the mark.** `cancelling` rides every poll until the daemon's report clears it,
  so a response lost on the wire costs one poll rather than the cancel. Meanwhile no new
  resume job is handed out for a session with a cancel in flight — the daemon is never
  told to start and stop the same session in one breath.
- **If it goes quiet in between.** A sweep on the hub's existing 5s timer resolves any
  prompt that has sat `cancelling` for a full liveness window while its clone stopped
  beating. It records `failed`, not `cancelled`: what the hub observed is that the run
  did not complete in its sight and the cancel was never collected, and the detail says
  exactly that — whether the run stopped is not something this hub can know. The grace is
  measured from the mark, so a hub restart (which empties the in-memory resumer registry)
  gives the daemon a full window to beat again before its cancel is written off.

The prompt therefore always leaves `cancelling`: by the daemon's `cancelled` report, or
by the sweep. It never rests there.
