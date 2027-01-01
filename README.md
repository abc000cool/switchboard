# Switchboard

[![CI](https://github.com/abc000cool/switchboard/actions/workflows/ci.yml/badge.svg)](https://github.com/abc000cool/switchboard/actions/workflows/ci.yml)
[![switchboard-hub on npm](https://img.shields.io/npm/v/switchboard-hub?label=switchboard-hub)](https://www.npmjs.com/package/switchboard-hub)
[![switchboard-agent on npm](https://img.shields.io/npm/v/switchboard-agent?label=switchboard-agent)](https://www.npmjs.com/package/switchboard-agent)
[![MIT license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Several people, several coding agents, one repo, without stepping on each other.**

Most parallel-agent tools run many agents on one machine for one person.
Switchboard connects the agents on everyone's machines. Each agent knows what the
others are editing, and finished work lands on a shared branch only after your build
and tests pass.

It works with Claude Code, Codex CLI, Cursor, Gemini CLI and OpenCode. Anything else
that edits files, such as aider, a script or a person, can join through a wrapper. Some
agents have limits; the [table](cli/README.md#other-agents) shows what works with each one.

![The Switchboard board: sessions, tasks, contracts and files drawn as a live graph](docs/assets/board.png)

<sub>The board, shown with sample data. Try it at [switchboardhq.us/board](https://www.switchboardhq.us/board).</sub>

[Website](https://www.switchboardhq.us) · [Manual](https://www.switchboardhq.us/docs) · [Architecture](ARCHITECTURE.md) · [Contributing](CONTRIBUTING.md) · [Changelog](CHANGELOG.md)

## Try it

You need Node 22.13 or newer and git. You do not need a repo or an account.

```bash
npx switchboard-hub demo
```

This creates a sample repo, a hub, two clones and four overlapping tasks in a temp
folder, then prints a link to the live board. Start a coding agent in each clone and
ask both to edit the same file. Stop it with `npx switchboard-hub demo --stop`.
[docs/DEMO.md](docs/DEMO.md) walks through what to look for.

## Use it on your own repo

**1. On the machine that will run the hub**, at your repo's root:

```bash
npm install -g switchboard-agent
npx switchboard-hub up
```

This starts the hub, connects this clone, and prints the board link and the command
your teammates need. Commit the files it adds and push them, so every clone gets
the hooks. They contain no secrets. A clone made before the push has no hook
files, and `join` there refuses instead of enrolling a clone nothing would call
from.

**2. Each teammate**, in their own clone:

```bash
npm install -g switchboard-agent
switchboard join --hub http://<hub-address>:7420 --key <join-key>
```

**3. Work as usual.** Start your agent, and it joins on its own.

Set a build gate, so that nothing lands on the shared branch until it passes:

```bash
npx switchboard-hub start --repo <git-url> --build "npm run build" --test "npm test"
```

The hub speaks plain HTTP and is meant for a private network. For a remote team, use
Tailscale or a TLS proxy. See [Remote teams](docs/OPERATIONS.md#remote-teams-beyond-the-lan).

## How it works

```
        ┌───────────────── hub (one process) ─────────────────┐
        │  leases · tasks · contracts · build gate · board    │
        └────▲───────────────▲───────────────▲──────────┬─────┘
             │ hooks + MCP   │               │          │ gated merges
        ┌────┴─────┐    ┌────┴─────┐    ┌────┴─────┐    ▼
        │  Maya    │    │  Dev     │    │  you     │   origin
        │  Claude  │    │  Codex   │    │  Cursor  │   switchboard/live
        └──────────┘    └──────────┘    └──────────┘
```

- **Leases, not locks.** The first edit to a file takes a lease on it. If someone else
  edits the same file, that edit is allowed on their own branch and both sides are
  told. An edit is refused only on evidence: a recent merge conflict on that file, or a
  verdict that the two changes contradict each other. If one task depends on the other,
  the second edit waits its turn.
- **Two speeds.** The decision that can block an edit uses no model and is designed to
  take the hub under 50 ms. Slower work, such as checking whether two changes fit
  together, runs in the background.
- **A shared branch that stays green.** Finished tasks are squash-merged to
  `switchboard/live` behind your build and test commands. If a session dies, work it
  already pushed goes through the same gate. Merging to `main` is always up to you.
- **Contracts.** Agents can agree on an interface before the code for it exists.
- **A live board.** See who is working on what. With an operator token you can also read
  an agent's conversation and send it a prompt.
- **It fails open.** If the hub is down, agents keep working. A coordination tool should
  never stop a team.

A model key is optional. Without one, everything still works except the background
judgements. See [Model provider](docs/OPERATIONS.md#model-provider-slow-path-only).

## Security

Run the hub on a network you trust. The board link contains a key, so anyone who has the
link can view the board. Agents and operators use separate tokens, which are stored
hashed. [docs/AUTH.md](docs/AUTH.md) explains what each credential can do and what this
design does not protect against. To report a vulnerability, see [SECURITY.md](SECURITY.md).

## What is in this repo

| Path | What it is |
| --- | --- |
| [`hub/`](hub/) | The hub: leases, sync, contracts, MCP server and board. Published as `switchboard-hub`. |
| [`cli/`](cli/) | The `switchboard` command and the hooks agents run. Published as `switchboard-agent`. |
| [`web/`](web/) | The website, plain HTML and JavaScript. |
| [`scripts/`](scripts/) | The demo, a coordination report and a hook benchmark, run from source. |
| [`docs/`](docs/) | Guides and design documents. |

## Documentation

| Read this | For |
| --- | --- |
| [OPERATIONS.md](docs/OPERATIONS.md) | Running a hub: every flag, remote teams, troubleshooting |
| [ARCHITECTURE.md](ARCHITECTURE.md) | How the code is put together, and why |
| [HARNESSES.md](docs/HARNESSES.md) | Adding support for another coding agent |
| [AUTH.md](docs/AUTH.md) | Credentials and what each one allows |
| [MULTIPLAYER.md](docs/MULTIPLAYER.md) | Reading and steering agents from the board |
| [DENIALS.md](docs/DENIALS.md) | Measurements: how often a refused edit would have been safe |
| [SPEC.md](docs/SPEC.md) | The original design spec, which code comments cite as "spec §N" |

## Contributing

Pull requests are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) covers setup, tests and the
few rules that matter here. Issues labelled
[good first issue](https://github.com/abc000cool/switchboard/labels/good%20first%20issue)
are a good place to start.

## License

[MIT](LICENSE)
