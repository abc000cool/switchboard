# Roadmap: a hosted version

Switchboard today is one hub for one repo, run by one team on its own machine. Nobody runs a hosted
version. This page lists what one would need, in an order where each step is useful on its own and
nothing has to be built twice.

**Help is welcome.** Most steps below also make a self-hosted hub better. If you want to take one,
[open an issue](https://github.com/abc000cool/switchboard/issues/new/choose) first so we can agree on
the approach. Code comments refer to these sections by number, so please keep the numbers.

| Step | State |
| --- | --- |
| [1. Durable state](#1-durable-partitioned-state) | Done for one machine |
| [2. Several teams in one hub](#2-multi-tenancy) | Open |
| [3. Sign-in](#3-real-authentication) | Clones and operators done. People open |
| [4. Hosting and TLS](#4-hosted-hub-and-tls) | Open |
| [5. Git credentials](#5-git-credentials) | Open |
| [6. Hardening](#6-hardening-the-surfaces) | Partly done |
| [7. Measuring](#7-measuring) | Done for one team |

## 1. Durable, partitioned state

**Done for one machine** (`hub/src/storage.ts`). The hub writes `hub.db`, a SQLite file with an
`events` table keyed by `(tenant_id, rev)` and a `snapshots` table. Every row already carries a
tenant, so step 2 needs no data migration. A snapshot is written every 1000 events and at a clean
shutdown, so a restart loads the last snapshot and replays only what came after. Decisions are still
made from memory, never from the database.

A data folder from before SQLite is imported once. A Node version without `node:sqlite` falls back to
a JSON lines file.

**Open:** continuous backup to another place, for example with Litestream. Postgres, if one hub ever
has to run on more than one machine.

## 2. Multi-tenancy

Today one process serves one repo (`hub/src/config.ts`).

- Add a tenant: `{id, repoRemote, baseBranch, liveBranch, gateCmds}`, with one store, one clone and
  one background queue each. Each part already gets what it needs passed in (`hub/src/index.ts`), so
  this is mostly wiring.
- Put the tenant in the URL, such as `/t/<tenant>/v1/hooks/...`. The hub address already lives in each
  repo's `.switchboard/config.json`, so clones need no change.
- Keep each tenant's clone in its own folder.
- Give each tenant its own model queue, with a shared limit, so one busy team cannot slow the rest.
- Run each tenant's gate in a sandbox. A gate command is a shell command that the hub runs. That is
  fine when a team runs its own hub, and not when strangers share one.

## 3. Real authentication

[AUTH.md](AUTH.md) describes what exists.

- **Hooks: done.** Every `/v1/hooks/*` request, and `/v1/tasks` and `/v1/profile`, needs the clone's own
  token. `switchboard join` gets it in exchange for the join key. The hub stores only a hash, and can
  revoke it. A clone without one is not blocked, but it is not coordinated either.
- **Operators: done.** Reading conversations, sending prompts and changing things needs a token for
  each named person.
- **MCP: nearly done.** Clones send the same token in a header. Two older ways are still accepted: a
  session id with a session key, and a token in the URL. **Open:** remove them once every clone has
  joined again.
- **People: open.** A token says which clone is calling, not which person. The name comes from
  `git config user.name`. This needs a real sign-in, with GitHub as the obvious first choice because
  the repo is usually there already.
- **Board: open.** Replace the key in the link with a sign-in, and keep the link as a read-only mode
  that expires.

## 4. Hosted hub and TLS

Today the hub speaks plain HTTP on a trusted network.

- It is one long-running process, so a small virtual machine or any container host will do. It needs
  node, git and a disk that survives restarts.
- Scale by putting tenants on different processes. One tenant must stay on one process, because
  decisions are made in its memory.
- Put TLS in front. [Remote teams](OPERATIONS.md#remote-teams-beyond-the-lan) shows how to do that now.
- Measure latency from where the team is. An agent waits for the hub before each edit, so distance
  matters more than size. The hub gets 2 seconds to answer.
- `/healthz` already says whether the clone and live branch are ready. **Open:** a separate readiness
  check for a load balancer.

## 5. Git credentials

Today the hub pushes with the credentials of whoever runs it.

- Use a GitHub App for each tenant, with write access to one repo and short-lived tokens. No personal
  access tokens.
- Use branch protection so the app can push only to `switchboard/**`. The hub never writes to `main`,
  and this would enforce it.
- Agents' clones keep using each person's own credentials, so commits keep the right name.

## 6. Hardening the surfaces

- Check every hook and board request against a schema. The MCP tools already do.
- Limit requests per clone. Joining and conversation uploads have limits. Other hooks do not.
- When a file is heavily contested, hold edits back in order instead of letting everyone retry.
- Let each tenant download and search its own event log. It already is a full audit log.
- Set a model budget per tenant. With none left, the existing fallbacks take over.

## 7. Measuring

Refusals, overlaps, verdicts, gate results and decision times are already recorded.
`switchboard-hub report` summarises them, and [DENIALS.md](DENIALS.md) explains the first results.

**Open:** a weekly report per tenant, and the same numbers from more than one team. Ideas such as
leasing part of a file should wait for those numbers.

## 8. What stays out

No merge engine of our own, no syncing of every keystroke, no sandbox on people's machines, and no
coordination across several repos in one tenant. Those would be a different product.
