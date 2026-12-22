# switchboard-hub

Several people and several coding agents can work on one repo at the same time with Switchboard. This
package is the **hub**: the one service that knows who is editing what, merges finished work onto a
shared branch, and serves a live board.

The other half is [`switchboard-agent`](https://www.npmjs.com/package/switchboard-agent). It goes on each
person's machine. It supports Claude Code fully, and Codex CLI, Cursor, Gemini CLI and OpenCode
[in part](https://www.npmjs.com/package/switchboard-agent#other-agents).

Source, documentation and issues: [github.com/abc000cool/switchboard](https://github.com/abc000cool/switchboard)

You need Node 22.13 or newer, and git.

## Try it

```bash
npx switchboard-hub demo
```

This makes a small sample repo in a temporary folder, starts a hub, and sets up two clones and four tasks
that overlap. It prints a link to the board. Your own repos are not touched.

Start a coding agent in each clone and ask both to edit the same file. **Both edits are allowed**, and
each side is told about the other. That is the default. To see an edit refused instead, stop the demo
and start it like this:

```bash
npx switchboard-hub demo --stop
npx switchboard-hub demo --leases strict
```

The [walkthrough](https://github.com/abc000cool/switchboard/blob/main/docs/DEMO.md) has every step.

## Use it on your repo

From the root of your repo:

```bash
npx switchboard-hub up
```

This starts the hub in the background, sets up this clone, and prints the board link and the command your
teammates run. Then commit the files it adds.

One of them, `.switchboard/config.json`, holds the hub's address. By default that is this computer's
address on your local network, which can change. To use one that lasts, such as a Tailscale name, add
`--public-url http://<name>:7420`.

To run the hub in the foreground, with every setting:

```bash
npx switchboard-hub start --repo <git-url-or-path> --build "npm run build" --test "npm test"
```

At startup it prints:

- the **board link**, `http://<host>:7420/board#k=<board-key>`. Anyone with it can watch, but not
  change anything or read what people asked an agent
- the command that sets up a clone, `switchboard init --hub <url>`
- the build gate, the lease mode, and the model in use

It does **not** print the join key, because that key lets a computer take part. Get it with:

```bash
npx switchboard-hub join-key
```

Each teammate then runs, in their own clone:

```bash
npm install -g switchboard-agent
switchboard join --key <join-key>
```

### Common settings

| Flag | Default | What it does |
| --- | --- | --- |
| `--repo` | required for `start` | The repo to coordinate: a git URL or a local path |
| `--base` | `main` | The branch that the shared branch starts from |
| `--port` | `7420` | The port for everything |
| `--build`, `--test` | none | Commands that must pass before work lands. With neither, everything lands unchecked and the board says so |
| `--leases` | `advisory` | `advisory` allows overlapping edits and refuses only on evidence. `strict` refuses any edit to a file someone else holds |
| `--public-url` | none | The address others use. It changes what is printed and shared, not what the hub listens on |
| `--data-dir` | `~/.switchboard-hub/<repo>` | Where the event log, the keys and the hub's own clone are kept |
| `--conductor` | `off` | `on` gives open tasks to idle agents |
| `--webhook` | none | Sends events to a Slack, Discord or other URL |

[All settings](https://github.com/abc000cool/switchboard/blob/main/docs/OPERATIONS.md#hub-settings), with their environment variables.

### Other commands

```bash
npx switchboard-hub operator add <name>   # a token to steer agents from the board
npx switchboard-hub report                # a summary of what happened
npx switchboard-hub up --stop             # stop the background hub
```

## What it does

- **Tracks who is editing what.** The first edit to a file takes a lease on it. By default another session
  may still edit it, and both are told. The edit is refused only after a verdict that the two pieces of
  work contradict each other, or a real merge conflict on that file in the last 30 minutes. The refusal
  gives the reason and suggests something else to do.
- **Keeps a shared branch.** Each session commits to its own `switchboard/...` branch. Finished work is
  squash merged onto `switchboard/live` after your build and tests pass. If a session disappears, its
  pushed work is merged the same way. The hub never writes to `main`.
- **Serves a live board** with sessions, tasks, files and agreements between agents. With an operator token
  you can also read a session's conversation, send it a prompt, or undo a merge.
- **Stays out of the way when it breaks.** If the hub is down, agents keep working. A clone that has not
  joined is never blocked. It is just not coordinated.

## Model (optional)

A model is used only in the background, mostly to judge whether two overlapping pieces of work contradict
each other. Without one, those judgements are skipped and everything else works.

```bash
export ANTHROPIC_API_KEY=<your key>
npx switchboard-hub start --repo <git-url-or-path>
```

`/healthz` shows whether the key works, as `model.keyOk`. OpenAI-compatible services work too: see
[Model provider](https://github.com/abc000cool/switchboard/blob/main/docs/OPERATIONS.md#model-provider-slow-path-only).

## Security

The hub speaks plain HTTP. Keep it on a network you trust, or put it behind Tailscale or a TLS proxy. See
[Remote teams](https://github.com/abc000cool/switchboard/blob/main/docs/OPERATIONS.md#remote-teams-beyond-the-lan).

Three things answer without a credential: `GET /healthz`, the board's own page files (the page shows
nothing without the key), and `POST /v1/enroll`, which needs the join key and is rate limited. Everything
else needs a clone token, a board key or an operator token. The `/v1/mcp` tools also accept a session id
with its session key. [Authentication](https://github.com/abc000cool/switchboard/blob/main/docs/AUTH.md) has the details.

The build gate runs your commands on the hub's computer, on code that agents wrote. They do not get the
hub's settings or model keys, but they can read any file the hub's user can.

Please report security problems as described in [SECURITY.md](https://github.com/abc000cool/switchboard/blob/main/SECURITY.md), not in a public
issue.

## Contributing

Bug reports and pull requests are welcome. [Open an issue](https://github.com/abc000cool/switchboard/issues), or start with
[CONTRIBUTING.md](https://github.com/abc000cool/switchboard/blob/main/CONTRIBUTING.md). The published package has no runtime dependencies:
its libraries are bundled at build time.

## License

MIT
