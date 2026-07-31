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
- Opt-out per repo: `"transcripts": false` in `.switchboard/config.json`.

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
3. **Ended sessions.** Not faked. The panel states the session ended and offers
   the command to resume it. (`claude --resume` from a resident daemon is the
   obvious follow-on and is deliberately out of this pass.)

`POST /v1/ops/prompt { sessionId, text }` with an operator token. The prompt is
queued, WAL-logged, shown in the panel as pending, and marked delivered when a
hook takes it.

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
