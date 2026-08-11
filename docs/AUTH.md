# Authentication — design contract

Switchboard began as a hackathon demo whose stated posture was "the hook surface
trusts the LAN" (ARCHITECTURE §3b, spec §21). That is no longer the bar. This
document is the contract for closing it, and it is what the hub and CLI both
build against.

## What was actually open

`/v1/hooks/*` accepted any caller. The consequences were not theoretical:

- **Self-enrolment.** Anyone who could reach the port could POST `session-start`
  with an invented session id and appear on the board as a session.
- **Lease griefing.** That fake session could then take leases through
  `pre-tool-use` — denying real agents edits to real files. The lease registry is
  the product; an unauthenticated writer to it is the whole ball game.
- **Board pollution.** Fake sessions, fake intents, fake activity.

Two separate audits closed *impersonation of an existing session*. Neither closed
*creating a session in the first place*.

## The model

A **clone** is the unit of identity — one checkout on one machine. A clone holds a
token; every hook call proves it.

```
hub machine:   switchboard-hub join-key            # prints the shared enrolment key
teammate:      switchboard join --hub <url> --key <join-key>
```

`switchboard-hub` is a command only after the one-time `cd hub && npm install &&
npm run build && npm link` in README — `hub/dist/` is gitignored, so a fresh clone
does not have it. Without that step the same subcommand is `cd <switchboard>/hub &&
npx tsx src/index.ts join-key`, which is what the running hub prints for itself at
startup, with its own data dir already filled in.

`join` exchanges the join key for a **clone token** unique to that checkout,
written to `.switchboard/local.json` (gitignored, mode 0600). The join key is a
one-time-use-per-clone shared secret; the clone token is the durable credential.

Three credentials now exist, with different blast radii, and none is a substitute
for another:

| Credential | Held by | Grants |
| --- | --- | --- |
| board key (`#k=`) | anyone shown the projector | read the board |
| operator token (`&op=`) | a named human | drive agents, force-release, cancel, revert |
| clone token | one checkout on one machine | act **as that clone's sessions** on the hook surface |

## Enforcement, without breaking the fail-open guarantee

Spec §21 is not negotiable: a coordination plane in the write path of every edit
must never be able to brick a team. So:

- **Every `/v1/hooks/*` request must present a valid clone token.** No token, or an
  unknown one, is `401` — the hub records nothing and creates nothing.
- **So must `POST /v1/tasks` and `POST /v1/profile`.** Both predate this document and
  were left open by it, which contradicted the thesis above: an unauthenticated POST
  created a task *and* an activity entry, and an unauthenticated `/v1/profile` upserted a
  `TeamMemberProfile` keyed by the body's `humanName` — overwriting any human's `owns[]`,
  which is what `areaOwnerHumanId` reads to route `hub_request_help`. They are things a
  participating checkout does, so they take the checkout's credential. They are not in
  the write path of an edit, so there is nothing to fail open *from*: `switchboard task`
  and `switchboard profile` print the refusal and exit non-zero.
  What the clone token establishes here is that the caller is an enrolled checkout, not
  that it is the named human — any enrolled clone can still write any name. Binding the
  name would break the case the command is used in most, a fresh checkout that has not
  yet started a session for the hub to know a name from.
- **A 401 never blocks an edit.** The hook fails open exactly as a network error
  does today. An unenrolled clone is simply *ungated and invisible*: its agent
  works normally, takes no leases, and appears nowhere on the board.
- The CLI states that plainly at session start, so an unenrolled clone is an
  obvious, diagnosable condition rather than a silent one.

The honest trade this makes: enforcement is opt-in per clone, and a clone that
never joins is unprotected. That is strictly better than today, where a clone that
never joins can *attack* the hub.

## The PreToolUse hook has to change shape

The gating hook is currently two hooks in parallel: a native `http` hook to the
hub (L0) and a `command` hook reading the local cache (L1). The `http` hook cannot
carry a secret — `.claude/settings.json` is committed, and header interpolation
needs an env var we cannot guarantee.

So **L0 and L1 merge into one command hook** that does both: it reads the clone
token from `local.json`, calls the hub with it, and falls back to the local lease
snapshot when the hub is unreachable. Tier precedence is preserved inside one
process instead of across two.

This costs nothing measurable. Today PreToolUse is `max(23ms spawn, 0.3ms http)`;
merged it is one spawn plus the same hub call — about 23ms either way, and one
fewer process.

`UserPromptSubmit` moves from `http` to `command` for the same reason.

## The MCP surface presents the same credential (2026-08-11)

MCP connections now authenticate with the clone token as an `Authorization:
Bearer` header, the same shape as every hook call. The committed project-scope
`.mcp.json` still carries no secret: its header is the template
`Bearer ${SWITCHBOARD_CLONE_TOKEN:-}`, and `switchboard join` writes the real
token as that env var into `.claude/settings.local.json` (gitignored alongside
`local.json` — it carries the same secret). Claude Code expands the template at
connection time, so an enrolled clone's **first** session presents the strong
credential — before this, the first connection was always token-less.

Header interpolation was rejected for hooks above ("an env var we cannot
guarantee"), and that reasoning still holds there; it is acceptable here because
the failure mode differs. A hook without its credential has nothing to fall back
to but ungated invisibility. An MCP connection whose env var is missing expands
to an empty bearer — deliberately `${VAR:-}`, because a bare `${VAR}` makes
Claude Code skip the server outright with a warning, which would take the
`hub_*` tools away from exactly the un-joined teammate who still needs them —
and the hub reads an empty bearer as no token at all, landing on the
`sessionId` + `sessionKey` pair, which is a real possession check
(`identity.ts`), not an open door. Verified against a live session 2026-08-11:
the settings `env` map feeds the expansion, and the unset case degrades exactly
this way.

Precedence on the hub (`mcp.ts`): a presented bearer outranks the legacy `?t=`
query; the query is still read when no bearer arrives, because clones
initialised before the header template registered a local-scope URL that way
(those now re-register with a `--header` flag when their SessionStart falls back
to `claude mcp add`). The sessionId fallback and `?t=` both retire only once
every clone in a fleet has re-joined — SAAS_UPGRADE §3 tracks that.

## Wire

```
POST /v1/enroll            { joinKey, machine, cloneHint? }
     → 200 { cloneId, cloneToken }        (token shown once, stored hashed)
     → 401 when the join key is wrong

every /v1/hooks/*          Authorization: Bearer <cloneToken>
     → 401 { ok:false, error } when absent/unknown; the CLI treats it as fail-open

ALL  /v1/mcp               Authorization: Bearer <cloneToken>   (expanded from the
     committed .mcp.json template; legacy ?t=<token> read when no bearer presents)
     → never 401: an absent/unknown token falls to the sessionId+sessionKey path,
       whose refusals arrive as readable tool results

POST /v1/tasks             Authorization: Bearer <cloneToken>
POST /v1/profile           Authorization: Bearer <cloneToken>
     → 401 { ok:false, error } when absent/unknown; `switchboard task|profile` print it

GET  /v1/enrolments        control tier — list clones, last seen, revoke
POST /v1/enrolments/revoke control tier — { cloneId }
```

Clone tokens are stored sha256-hashed in the hub data dir, never in `HubState`,
never in a snapshot. The existing per-session key derivation (`identity.ts`) keeps
working and now derives from the clone token's fingerprint, so the two mechanisms
agree on what a clone is.

## Compatibility

An existing checkout that predates this has a `machineToken` in `local.json`. On
first contact after upgrading, the CLI presents it and the hub accepts it once,
upgrading it in place to a clone token. No teammate has to re-clone.
