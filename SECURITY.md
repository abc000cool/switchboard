# Security policy

## Reporting a vulnerability

Please report it privately, not in a public issue:
[open a private security report](https://github.com/abc000cool/switchboard/security/advisories/new).

Include what an attacker needs to start with (nothing, a board link, a join key, an
enrolled clone), the steps to reproduce it, and the version or commit. You will get an
answer in the report. If you want credit in the changelog, say how you would like to be
named.

## Supported versions

Only the newest release of `switchboard-hub` and `switchboard-agent` gets security
fixes. Hub versions before 2.3.1 have known vulnerabilities, so please upgrade.

## What counts

The hub is designed for a private network that you trust, over plain HTTP. The board key
is part of the board link. [docs/AUTH.md](docs/AUTH.md) lists the credentials and the
limits we accept on purpose.

These are vulnerabilities, for example:

- Getting any access without a credential, or more access than your credential allows.
- One clone acting as another clone's session, or as an operator.
- A request that crashes the hub, or that reads or writes files outside its data folder.
- A credential or an agent's private reasoning reaching the board, a log, a webhook or a
  committed file.

These are not, because the design accepts them:

- Someone with the board link can view the board.
- Someone on the network path can read plain HTTP traffic. Use Tailscale or TLS.
- A clone that never joined is not blocked. It is simply not coordinated.
