# Authentication

Who can do what to a hub, which credential proves it, and what is not protected.

Every route and the credential it needs is listed in
[ARCHITECTURE.md](../ARCHITECTURE.md) §4. This file explains the credentials. To
report a security problem, see [SECURITY.md](../SECURITY.md).

## The credentials

There are three, plus the join key that creates one of them. They are separate because
the damage each can do is different, and none can stand in for another.

| Credential | Held by | What it allows |
| --- | --- | --- |
| **Board key**, `#k=` in the board link | anyone you show the board to | Read the board. Nothing else |
| **Operator token**, `&op=` | one named person | Everything above. Also: read conversations and prompts, send prompts and notes, ask a session to resync, force-release, cancel, revert, replay, pause the conductor, list and revoke clones |
| **Clone token** | one checkout on one machine | Act as that checkout: register sessions, take leases, report edits, create tasks, use the `hub_*` tools |
| **Join key** | everyone you invite | Trade it for a clone token. Nothing else |

**The board key** is made to be shown to a room, so it changes nothing: every action on the
board takes an operator token. Nothing people said to an agent is shown either. The hub leaves out the text of prompts sent
from the board, what each person asked their agent, and conversations. The board still
shows that a prompt was sent, by whom, and what became of it. Task titles, file names, notes
and contracts are shown to everyone. So is a model's one-sentence reason for calling two
edits incompatible, which can paraphrase what was asked.

**An operator token** belongs to one person, so each action can be recorded under a name.
Only someone on the hub machine can create one:

```sh
switchboard-hub operator add <name>      # prints the token once
switchboard-hub operator list
switchboard-hub operator revoke <name>
```

The hub re-reads its operator file on every check, so a revoked token stops working
immediately. That includes pages already open: a conversation being watched gets nothing
more, and its connection is closed within 15 seconds. The board stays open on its board key,
without the text of prompts.

**A clone token** identifies a checkout, not a person. The hub gives it out once, when the
clone joins. The clone keeps it in two gitignored files: `.switchboard/local.json` for the
hooks, and `.claude/settings.local.json` for MCP.

**The join key** is one shared secret for the whole hub. It can be used any number of
times. The hub reads it from disk on each attempt, so rotating it takes effect at once.
Rotating it does not affect clones that have already joined. To cut one off, revoke it.

```sh
switchboard-hub join-key                             # on the hub machine
switchboard-hub join-key --rotate
switchboard join --hub <url> --key <join-key>        # in each clone
```

The hub stores operator tokens and clone tokens only as sha256 hashes. They are never in
`HubState`, the event log or a board snapshot. The board key, the join key and the key
that signs session keys are plain files with mode 0600 in the hub's data directory.
The hub makes that directory readable by its own user only. If the directory already exists,
its mode is left as it is.
Anyone who can read that directory controls the hub.

## Why the hook routes need a credential

The first version of the hub accepted any caller on `/v1/hooks/*`. Anyone who could reach
the port could register a made-up session, take leases with it, and so deny real agents
edits to real files. The lease registry is the core of the product, so an anonymous writer
to it could undo all of it.

Now a hook request without a valid clone token gets 401, and nothing is recorded. A
request that names a session belonging to another clone gets 403. The hub takes the
clone's identity from the token. A `cloneId` in a request body is a claim. The hub replaces it
with the one the token belongs to.

`POST /v1/tasks` and `POST /v1/profile` need the same token, because they also write to
shared state: a profile decides who is asked for help. The token proves that the caller is
an enrolled checkout. It does not prove which person is typing, so any enrolled clone can
write a profile under any name.

## A refusal never blocks an edit

A coordination tool in the path of every edit must not be able to stop a team from working
(spec §21). So a 401 on a hook is treated like an unreachable hub, and the agent's edit goes
ahead. The hook's local lease snapshot can still deny it, under the rules in
[ARCHITECTURE.md](../ARCHITECTURE.md) §5.

A clone that has not joined works normally. It takes no leases and does not appear on the
board. SessionStart says so to the agent, and `switchboard status` says so to the person.

This is a trade. Coordination is opt-in per clone, and a clone that never joins is not
coordinated. It also cannot interfere with those that did. `switchboard task` and
`switchboard profile` are not in the path of an edit, so they print the refusal and exit
with an error.

## The PreToolUse hook has to change shape

This heading is quoted in the code. It records why the hook is built the way it is.

The hook used to be two hooks running in parallel: a native `http` hook that called the hub,
and a `command` hook that read the local lease snapshot. The `http` hook could not carry a
credential. `.claude/settings.json` is committed, and a header filled in from an environment
variable needs a variable we cannot count on.

So both became one `command` hook. It reads the clone token from `local.json`, calls the
hub, and uses the snapshot only if the hub does not answer. `UserPromptSubmit` became a
`command` hook for the same reason. The cost was one process start, about 23 ms when we
measured it, which the parallel version was already paying.

## The MCP surface presents the same credential

The committed `.mcp.json` holds a template, not a secret:
`Authorization: Bearer ${SWITCHBOARD_CLONE_TOKEN:-}`. `switchboard join` writes the real
value into `.claude/settings.local.json`, and Claude Code fills it in when it connects.

An environment variable was rejected for hooks and is acceptable here, because the failure
is different. A hook with no credential has nothing to fall back on. An MCP call does: the
session id together with its session key ([ARCHITECTURE.md](../ARCHITECTURE.md) §5b). The
`:-` is there because Claude Code skips a server whose variable has no value and no default,
and that would take the tools away from a teammate who has not joined yet.

The hub checks, in this order:

1. The bearer token.
2. A `?t=<token>` query. Clones set up before the header existed still send it.
3. The `sessionId` and `sessionKey` arguments of the tool call.

A session key is bound to the clone token through a fingerprint, so the two agree about
which clone is calling. It stops working when the session ends.

## Wire

```
POST /v1/enroll            { joinKey, machine, cloneHint?, replaces? }
     200 { ok, cloneId, cloneToken, replaced? }   the token is shown once
     400 malformed, 401 wrong key, 429 too many attempts

every /v1/hooks/*          Authorization: Bearer <cloneToken>
POST /v1/tasks             Authorization: Bearer <cloneToken>
POST /v1/profile           Authorization: Bearer <cloneToken>
     401 { ok: false, error }             absent, unknown or revoked
     403 { ok: false, error }             the session belongs to another clone
     400 { ok: false, error }             the ids in the body are malformed or disagree

ALL  /v1/mcp               Authorization: Bearer <cloneToken>
     never 401: a refusal is a tool result the agent can read

GET  /v1/enrolments        operator: { enrolments: [...] }
POST /v1/enrolments/revoke operator: { cloneId }
     200 { ok, cloneId, sessionsWoundDown }
```

The clone token is accepted only as a header. A query parameter ends up in proxy logs. The
operator token may also travel as `?op=`, because a browser's `EventSource` cannot set
headers.

Enrolment is limited per network address: 10 failures or 30 attempts in 15 minutes. The
address is that of the socket. `X-Forwarded-For` is ignored, because a caller can write
anything there. Behind a reverse proxy, all callers therefore share one limit.

Revoking a clone ends its sessions, frees their leases and returns their tasks to the pool.
Its `switchboard/...` branches then belong to nobody, and the next clone to work on one owns
it.

`replaces` is for a checkout that joins again. It carries the clone token the checkout held
until now. If that token belongs to a live clone, the hub revokes that clone as above, gives
its `switchboard/...` branches to the new one, and answers `replaced: true`. Holding the old
token is the proof, so a clone id is not accepted. Any other value replaces nothing, and the
checkout is enrolled as usual. A session that was running at the time has ended: the hub
answers 403 if the new clone names it again, so start a new one.

## Compatibility

Clones set up before enrolment existed have a `machineToken` in `local.json` and no clone
token. When such a clone starts a session, the hub accepts the old token once, exchanges it
for a clone token, and the CLI saves it. This happens only at session start and only for a
token the hub already knew.

A hub that ran without authentication on an open network may have recorded tokens from
strangers. Start it with `--no-legacy-upgrade`, or set
`SWITCHBOARD_NO_LEGACY_UPGRADE=1`, to turn the exchange off.

## What is not protected

- **Traffic is plain HTTP.** Tokens and code paths can be read by anyone on the network
  path. Use a private network such as Tailscale, or put TLS in front.
  [OPERATIONS.md](OPERATIONS.md) covers remote teams.
- **The hub does not prove itself to a clone.** A clone trusts the URL in its config. The
  resident resumer therefore checks everything it receives before running it
  ([MULTIPLAYER.md](MULTIPLAYER.md) §7).
- **Everyone who has joined is trusted to a degree.** An enrolled clone can take leases,
  create tasks and land its own branch. It can also read what other people asked their
  agents, because agents need that to work around each other.
- **A branch with a name of your own is shared, as it is in git.** Several people can work on
  `feature/checkout` at once. When one of them finishes a task, or leaves with pushed work
  that never landed, the hub lands **everything pushed to that branch**, including work the
  others have not finished.
- **A `switchboard/...` branch belongs to one clone, for a while.** The hub refuses it to other
  clones as long as it remembers a session of the owner that has worked on it, even if that
  session has moved to another branch since. That is up to 30 minutes after the session ended,
  or longer while the hub is merging it. After that, or once the owner is revoked, another clone
  can register on the branch and land what is on it, and the owner is then the one refused
  until that clone's session is forgotten. A checkout that joins again without `replaces` is
  another clone here too. A refused session still works and takes leases, but
  has no branch to land. It is told so, and the hub looks again when it resumes.
- **The build gate runs project code as the hub's user.** `--build` and `--test` run whatever
  the merged branch contains. The hub removes its own settings and model keys from their
  environment ([OPERATIONS.md](OPERATIONS.md#what-the-build-gate-can-see)), but this is not a
  sandbox: that code can read any file the hub's user can, including the hub's data folder.
  Run the hub as a separate user, or in a container, if that matters to you.
- **There are no user accounts.** [SAAS_UPGRADE.md](SAAS_UPGRADE.md) §3 describes what they
  would take.
