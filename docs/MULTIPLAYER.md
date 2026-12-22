# Reading and steering agents from the board

With an operator token, a person can read any session's conversation on the board and send
it a prompt, even if the agent runs on someone else's machine or its session has ended.

The original spec (§24) called the board "a window, not a control panel". This is a
deliberate change. The plain board link still works that way: it shows no conversations and
cannot steer an agent.

## 1. Two tiers, because driving someone's agent is not the same as watching

| Tier | Credential | What it can do |
| --- | --- | --- |
| **view** | the board key, `#k=` in the link | See the graph, tasks, contracts, notices and activity. It changes nothing |
| **control** | an operator token, added as `&op=` | Everything above. Also: read a conversation, send a prompt or a note, ask a session to resync, cancel a resume, force-release, cancel a task, revert, replay, pause the conductor |

The board key is meant to be shown on a projector. Anything that can drive an agent on
someone else's laptop must not be readable off a wall, so it needs its own credential.
Operator tokens are created on the hub machine, one per person, and every action is recorded
under that name. [AUTH.md](AUTH.md) explains how to create and revoke them.

The view tier sees that a prompt was sent, by whom and what became of it, but not its text.
It does not see what people asked their agents either. The hub removes both before the
snapshot leaves it.

## 2. Reading the conversation

Claude Code writes each session's conversation to a file on the agent's machine and tells
the hooks where it is. The CLI reads the new part of that file at session start, after each
tool call, at the end of each turn and on each heartbeat. It sends **projected turns** to
the hub, never raw lines.

What is sent:

- The role and the text, up to 1,200 characters.
- Each tool use as a name and a target, which is a path or a command, up to 120 characters.

What is not sent:

- `thinking` blocks. They are always dropped. This is not a setting and must not become one.
- Tool results. They hold file contents and command output. See the addendum below for the
  one exception.

How it is cleaned:

- Paths, including absolute paths **inside a command**, become relative to the repo, or a
  bare file name if they are outside it. URLs are left alone. The rest of a command is sent
  as written (§2b).
- Invisible characters that change how text is displayed are removed. They can make
  `safe.ts<U+202E>gnp.exe` appear as `safe.tsexe.png` to a person who is deciding whether to
  let an agent continue. The CLI, the hub and the board each do this on their own.

The hub keeps the last 200 turns per session, in memory only. They are not in the event log
or in any board snapshot, and only the control tier can read them. The hub applies its own
limits too: 4,000 characters of text per turn, 32 sessions per clone, and 4 MiB per clone per
minute. Before those existed, one valid token filled 667 MB in 2.8 seconds.

```ts
type TranscriptTurn = {
  seq: number            // increases within a session
  at: number
  role: 'user' | 'assistant'
  text: string           // capped, may end with an ellipsis
  tools: { name: string; target?: string; excerpt?: string }[]
  truncated?: boolean
}
```

`POST /v1/hooks/transcript` takes `{ sessionId, turns }` and the clone token. A session's
conversation can be written only by its own clone. The CLI also sends `cloneId` and
`machineToken` in the body. They prove nothing.

This works for Claude Code sessions only. Other agents have no transcript.

### §2 opt-out

Set `"transcripts": false` in `.switchboard/config.json` to turn this off for the repo. Only
`true`, or leaving the key out, keeps it on. Any other value turns it off, including
`"false"`, `0` and `null`. A typo then discloses less than intended, not more.

### §2 addendum: verbose detail (`transcriptDetail`)

By default an operator sees `Bash: npm test` and cannot see whether it passed. A repo can opt
in to more:

```json
{ "transcripts": true, "transcriptDetail": "verbose" }
```

- `"summary"` is the default. A missing or unknown value also means `summary`, so a typo
  cannot start sending command output.
- `"verbose"` changes one thing. A tool use may carry an `excerpt` of its result, up to 400
  characters with the middle left out, and control characters removed.

A tool's result arrives one record after the tool use, so the CLI holds a turn back until it
has read the result, and matches the two by `tool_use_id`. If the result is empty or never
arrives, there is no `excerpt` field. The hub and the board each apply the 400-character
limit again. On the board, an excerpt stays closed until someone opens it.

## 2b. What `verbose` actually costs, measured

`transcriptDetail` lives in a committed file, so it applies to everyone in the repo, and one
clone cannot override it. `switchboard status` shows what the current clone sends: nothing,
summary, or VERBOSE.

We counted 20,051 excerpts from 439 real transcripts. By tool: Bash 44.5%, **Read 24.6%, which
is raw file contents**, Edit 18.5%, Write 4.7%. 43 excerpts looked like credentials, including
a real secret printed by `vercel env pull`.

Two things follow:

- Turning it on is a decision about **everyone's** machine. Tell your team.
- Even in `summary` mode, the target of a Bash call is the command itself. An
  `export TOKEN=...` or a `curl -H "Authorization: ..."` is visible to operators.

## 3. Driving an agent

A prompt typed on the board becomes the agent's next instruction. The agent sees it as
`Operator <name> sent: ...`. The hub itself never gives agents orders (spec §16). Passing on a
person's instruction, under that person's name, is honest.

1. **At the end of a turn.** The Stop hook returns the prompt as its reason to continue, and
   the agent carries on with it. If this stop was already continued once, the prompt is
   delivered as context instead, so the hub cannot run into Claude Code's limit on repeated
   continuations.
2. **Not in the middle of a turn.** The first design also added a prompt to the next tool
   call. We measured that and removed it: a real session received the words 2.3 seconds after
   they were sent, and carried on without acting on them. A prompt for a busy agent waits for
   the end of the turn.
3. **After the session has ended.** An ended session runs no hooks. If its clone has a
   resident resumer (§7), the prompt starts the session again. If not, the prompt is refused
   and the reason is given.

Limits: 2,000 characters per prompt, 20 waiting prompts per session. A prompt to a session
that cannot receive one is refused with the reason. Gemini CLI, `watch` and `run` sessions are
like that ([ARCHITECTURE.md](../ARCHITECTURE.md) §5).

A prompt is recorded in the event log, shown as pending, and marked delivered when a hook or
the resumer takes it.

## 4. What the session is told

An agent whose work is being steered is told so, as a fact:

- A prompt arrives with the operator's name.
- A force-release, a cancelled task or a revert names the operator and gives the reason.
- A note from the board, or a request to resync, names the operator.

Each action also appears in the activity feed. Silent remote control of a running agent would
make this tool impossible to trust.

## 5. Endpoints added

[ARCHITECTURE.md](../ARCHITECTURE.md) §4 has the full table. These serve this feature:

| Method | Path | Credential | Purpose |
| --- | --- | --- | --- |
| POST | `/v1/hooks/transcript` | clone | Add conversation turns |
| POST | `/v1/hooks/resumer` | clone | The resident resumer's poll (§7) |
| GET | `/v1/sessions/:id/transcript` | operator | The recent conversation |
| GET | `/v1/sessions/:id/stream` | operator | New turns, as they arrive |
| POST | `/v1/ops/prompt` | operator | Queue a prompt |
| POST | `/v1/ops/resume/cancel` | operator | Stop a running resume (§8) |
| GET | `/v1/ops/whoami` | operator | Check a token |

`POST /v1/board/actions` carries the board's `note`, `resync` and `revert`. All three need an
operator token, because a note and a resync request end up in front of an agent. Up to 2.3.1,
`note` and `resync` needed only the board key.

## 6. Wire seams

- **Operator token:** `?op=<token>`, or `Authorization: Bearer <token>`. The board uses the
  query form everywhere, because a browser's `EventSource` cannot set headers.
- **whoami:** `{ operator: "<name>" }`.
- **Transcript:** `{ sessionId, turns: TranscriptTurn[], resumable?: boolean }`. `resumable`
  says whether an ended session could be started again right now.
- **Stream:** one `event: turn` per turn, with `?after=<seq>` to continue from a point. A
  comment line every 15 seconds keeps the connection open. The operator token is checked
  before every write, and the connection closes once it has been revoked.
- **Prompts** are not in either response. They are in the board snapshot, under `prompts`. The
  text is empty unless the stream was opened with a valid operator token, which is checked
  again for every snapshot. `GET /v1/board/stream` takes `?op=<token>` for this.

## 7. Steering a session that has ended: `switchboard serve`

One small daemon per clone waits for work and starts ended sessions again.

```sh
switchboard serve [--hub <url>] [--detach]   # --detach runs it in the background
switchboard serve --stop
```

**It starts by itself.** In an enrolled clone, the SessionStart hook starts it for Claude Code
sessions, and it keeps running after the session ends. To prevent that, set `"resume": false`
in `.switchboard/config.json`. A person can still start one by hand. `reset` and `uninstall`
stop it. It does not start when the machine does, so after a restart it is missing until the
next session starts in that clone.

### What it does

The daemon polls the hub every 5 seconds with its clone token. Each poll says what it is and
what it can do, and the reply may carry work. There is no connection from the hub to anyone's
machine.

A clone counts as resumable if it polled within the last 15 seconds (three polls) and has a
`claude` command it can run. When a job arrives, it runs in the clone:

```
claude --resume <sessionId> -p "<the operator's words>" --permission-mode acceptEdits --output-format json
```

The resumed process is an ordinary Claude Code run, so the ordinary hooks fire. The session
registers again, its edits are committed and gated, and its conversation reaches the board as
in §2. The JSON output is needed because an exit code alone cannot tell a refused run from a
finished one.

### Safety

- **What becomes argv is checked.** `claude` would read an id or a prompt that starts with `-`
  as an option, and `--settings` or `--dangerously-skip-permissions` would then mean running
  anything as that user. The hub does not prove its identity to the daemon, so the daemon
  checks for itself. A session id must match `/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/`, and a
  text that starts with `-` is refused. No shell is involved, so quotes and `$(...)` have no
  effect.
- **One resume per clone at a time.** The daemon runs one job and queues up to 8 more. Past
  that it refuses. A pidfile allows one daemon per checkout.
- **Never over uncommitted work.** The daemon checks the tree first, and the answer is `clean`,
  `dirty`, `midway` or `unknown`. Only `clean` goes ahead. `dirty` means uncommitted changes to
  tracked files, which the resumed session would otherwise commit as its own. `midway` means an
  unfinished rebase, merge, cherry-pick, revert or bisect. `unknown` means git failed or took
  over 15 seconds. Untracked files do not count, or a stray build file would block every resume.
  A file marked `--assume-unchanged` is invisible to git and to this check.
- **A clean environment.** The variables `CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT` and
  `CLAUDE_CODE_SSE_PORT` are removed. They would describe the session that started the daemon,
  not the resumed one.
- **Nothing sits pending.** Every job ends in a report: no `claude` found, a tree that is not
  clean, an unknown session, a full queue, a failure to start, a timeout after 15 minutes, a
  non-zero exit, or success. The board shows it.
- **An unknown session is refused.** The daemon looks for `<sessionId>.jsonl` in the directory
  the last session recorded and in Claude Code's own directories for this clone. If such a
  directory exists without the file, the job is refused. If no directory exists, that proves
  nothing, and the run goes ahead.

### The wire

```ts
type ResumerBody = {
  cloneId: string          // a claim: the hub takes the identity from the token
  machine: string
  at: number
  pid: number
  root: string             // the path of the checkout
  claudeAvailable: boolean // false: registered, but cannot resume anything
  busySessionId?: string   // set while a resume runs. Polling continues
  queued?: number
  results?: ResumeReport[] // sent again until a poll succeeds
}
type ResumeReport = {
  promptIds: string[]
  sessionId: string
  outcome: 'started' | 'finished' | 'failed' | 'cancelled'
  detail?: string          // up to 400 characters
  exitCode?: number
  resumedSessionId?: string // if Claude Code gave the run a new id
  at: number
}
type ResumerResponse = {
  ok?: boolean
  work?: ResumeJob[]       // the hub sends one job at most
  pollMs?: number          // the daemon keeps it between 200 and 60000
  cancel?: { sessionId: string }                             // §8
  resumer?: { pid: number; machine: string; root?: string }  // see item 6
}
type ResumeJob = {
  promptIds: string[]
  sessionId: string
  text: string             // already "Operator <name> sent: ..."
  operator: string
  at: number
}
```

### On the hub

1. **Route.** `/v1/hooks/resumer` sits behind the same clone token check as every other hook.
2. **Identity comes from the token.** If the hub trusted `body.cloneId`, any enrolled clone
   could collect another clone's prompts and run them on its own disk.
3. **The registry of resumers is in memory** (`hub/src/resumers.ts`), not in `HubState`. It
   describes who is present now, and is rebuilt within one poll after a restart.
4. **Queueing.** A prompt for an ended session is accepted only while its clone is resumable.
   Otherwise it is refused, and the reason says that no resumer is running there.
5. **Hand-off.** The hub sends the waiting prompts of one ended session, joined, up to 32 KiB. It
   marks them delivered at that moment, so the resumed session does not receive them twice. If
   the daemon dies during the run, the prompt stays delivered with no outcome. Offering it again
   would be worse, because nobody can tell whether the agent already did the work. A report is
   accepted only from the clone that owns the session, and a final outcome is never overwritten.
6. **Two checkouts with one token.** A copied folder carries the clone token with it, so two
   daemons can poll as one clone. The first one keeps the clone while it is polling, and only it
   gets work and cancels. Every reply names it as `resumer`, and a daemon that reads another
   process there stops. A new process in the same checkout is a restart, and takes over at once.
   Otherwise the next daemon gets the clone after 15 seconds of silence. Run
   `switchboard join --force` in the copy to give it its own token.

### What is still unsupported

- **A clone with no daemon cannot be woken.** The board says so, and shows the command to resume
  the session by hand.
- **Sessions of other agents cannot be resumed.** Only Claude Code sessions can.
- **A new session id is reported, not merged.** Claude Code 2.1.220 keeps the id on `--resume`.
  If a version stops doing so, the board shows a second session.
- **Workspace trust.** In a clone where nobody accepted Claude Code's trust dialog, a resume with
  2.1.220 still ran, and so did the project hooks. Only the pre-approval of the `hub_*` tools was
  missing. A later version could change this. The daemon reports the exit code and the error
  output, so a change would be visible.

## 8. Cancelling a resume

`POST /v1/ops/resume/cancel` with `{ sessionId }`, control tier.

- The hub refuses unless that clone is polling and says it is running that session.
- It marks the prompt `cancelling` and puts `cancel: { sessionId }` in its reply to every poll
  from that clone until the daemon reports back. A lost reply costs one poll, not the cancel. No
  new job is sent for that session in the meantime.
- The daemon stops the run with SIGTERM, then with SIGKILL after 5 seconds, and reports
  `outcome: 'cancelled'`.
- The hub records it, and the activity feed names the operator.

**If the clone goes quiet**, the cancel cannot reach it. After 15 seconds without a poll the hub
records `failed`, not `cancelled`: it knows the cancel was never collected, and it cannot know
whether the run stopped. The 15 seconds count from the cancel, so a hub restart gives the daemon
time to appear again. A prompt never stays in `cancelling`.

**Stopping a live session's turn is not supported.** The prompt has already become that agent's
instruction, and cutting it off could leave an edit half done.
