# switchboard-agent

This is the part of [Switchboard](https://github.com/abc000cool/switchboard) that goes on each person's machine. It connects the coding agent in
your clone of a repo to a shared hub, so that agents on different machines know what the others are
doing, and finished work is merged for them.

The hub is a separate package,
[`switchboard-hub`](https://www.npmjs.com/package/switchboard-hub). One person runs it for the team.

```bash
npm install -g switchboard-agent
```

This gives you the `switchboard` command. You need Node 22.13 or newer, and git.

- [Join a repo that already uses Switchboard](#join-a-repo-that-already-uses-switchboard)
- [Set up a repo](#set-up-a-repo)
- [Commands](#commands)
- [Other agents](#other-agents)
- [What it writes in your repo](#what-it-writes-in-your-repo)
- [What it sends to the hub](#what-it-sends-to-the-hub)
- [What each hook does](#what-each-hook-does)
- [Prompts for a session that has ended](#prompts-for-a-session-that-has-ended)
- [How the tools know who is calling](#how-the-tools-know-who-is-calling)
- [Contributing](#contributing)

## Join a repo that already uses Switchboard

Ask whoever runs the hub for the join key. In your clone:

```bash
switchboard join --key <join-key>
switchboard status
claude
```

The first time, Claude Code asks whether you trust the folder. Say yes, or the hooks do not run.

`join` swaps the key for a token that belongs to this one clone. Running it again does nothing. Use
`--force` to get a new token. The hub then retires the old one, and the clone keeps its branches. Start a new
session in your agent afterwards: one that was already open is no longer recorded or checked.

`join` needs the committed hook files (`.switchboard/config.json` and `.switchboard/hook.mjs`) in the clone.
If the commit that adds Switchboard has not been pushed, or you have not pulled it yet, `join` refuses,
sends nothing and writes nothing, and says to pull that commit first.

**A clone that has not joined is never blocked.** Its agent works as usual, but it is not on the board, holds
no files, and hears nothing. The agent is told this once, when its session starts.

## Set up a repo

One person does this once. If you run `npx switchboard-hub up` at the root of the repo, it does this for you.
By hand:

```bash
cd your-repo
switchboard init --hub http://<hub-host>:7420 --key <join-key>
```

Then commit the files it lists and push them. Teammates get them with their next pull, and only need to join.

Use an address that everyone can reach. It is committed in `.switchboard/config.json`, and that is where
each clone's hooks look for the hub. On the hub's own computer you can leave out `--key`.

To connect only your own clone to a different hub, use `switchboard join --hub <url> --key <join-key>`, with
`--force` if it has already joined one. The address is kept in `.switchboard/local.json`, and the committed
file does not change.

| Option | Default | What it does |
| --- | --- | --- |
| `--base` | `main` | Your main branch |
| `--build`, `--test` | `npm run build`, `npm test` | Recorded in the config. What the hub runs is set on the hub |
| `--for` | none | Other agents to set up as well. See [Other agents](#other-agents) |
| `--no-join` | | Write the files only |

## Commands

```bash
switchboard join [--key <key>] [--hub <url>] [--force]   # connect this clone
switchboard status [--sessions]                   # is the hub there, and has this clone joined?
switchboard task "Add variantId to the cart API" --area backend --paths api/cart.ts
switchboard profile "frontend, prefers small PRs" # tell the hub about yourself
switchboard run -- <command>                      # run an agent that has no hooks
switchboard watch                                 # or watch this folder
switchboard serve [--detach] | --stop             # wake ended sessions
switchboard reset [--yes]                         # clear this clone's session data
switchboard uninstall                             # remove Switchboard from this repo
```

- `status --sessions` lists who is working. It needs the board key: pass `--key`, or set
  `SWITCHBOARD_BOARD_KEY`. On the hub's own computer it is found for you.
- `task` takes `--hub <url>`, `--area backend|frontend|infra|tests`, `--paths a.ts,b.ts` and
  `--depends T-01`. The area defaults to `backend`. An unknown option starting with `--` is
  refused and named before contacting the hub. An unknown area or a dependency missing from the
  board prevents the task from being created.
- Every command except `profile` refuses an unknown option starting with `--`, such as `--biuld`. It
  prints the options the command takes and changes nothing. With `run`, this is only for options before
  the `--`.
- `reset` goes back to the base branch and deletes this clone's `switchboard/...` branches. It keeps the
  clone's token, so there is no need to join again. It refuses if you have uncommitted changes, other than
  files that Switchboard [leaves out of commits](#what-gets-committed).
- `uninstall` removes the hooks, the settings and the token. It leaves the lines in `.gitignore`, any
  `switchboard/...` branches, and any `*.switchboard-backup` file, which can hold a token.

[Environment variables](https://github.com/abc000cool/switchboard/blob/main/docs/OPERATIONS.md#agent-side-environment-variables) are listed in the operations guide.

## Other agents

Claude Code is always set up. Add others with `--for`:

```bash
switchboard init --hub <url> --for codex,cursor,gemini,opencode   # or --for all
```

| Agent | Edits checked first | Work committed and synced | Hears about others | Prompts from the board |
| --- | --- | --- | --- | --- |
| Claude Code | yes | yes | yes | yes |
| Codex CLI | yes, every file in a patch, once you trust the hooks | yes | yes | yes |
| Cursor | no, recorded afterwards | yes | yes | yes |
| Gemini CLI | yes | yes | yes | no, its hooks have no way to receive one |
| OpenCode | yes | yes | yes | yes |
| Anything else, with `run` or `watch` | no | yes | printed in the terminal | no |

**"Edits checked first" means an edit can be refused.** By default the hub refuses one only when there is
evidence of a conflict. With `--leases strict` it refuses any file that someone else holds. A patch that
touches several files is refused as a whole if one of them is. A file is recognised by where it is on disk, so
it does not matter whether the path goes through a link or uses other capital letters on a Mac.

- **Shell commands are never refused**, from any agent. The files they change are recorded afterwards.
- **Codex** skips new hooks until you trust them. Run `/hooks` in Codex once in each clone.
- **Cursor** edits are not checked, because our adapter only connects to Cursor's shell and after-edit hooks.
- **OpenCode** runs the hooks with `node`, so `node` must be on your `PATH`. Versions 1 and 2 are supported.
- If you set up Codex, Gemini CLI or OpenCode with an older version, run `init` again with the same `--for`
  and commit the result. Edits are not checked until you do.

The adapters are tested with sample input in each agent's documented format, against a real hub, but not with
the agents themselves. If one misbehaves with your version of an agent, please
[open an issue](https://github.com/abc000cool/switchboard/issues).

| Agent | Files that `--for` writes |
| --- | --- |
| `codex` | `.codex/hooks.json`, and a marked block in `.codex/config.toml` |
| `cursor` | `.cursor/hooks.json` and `.cursor/mcp.json` |
| `gemini` | `.gemini/settings.json` |
| `opencode` | `opencode.json` and `.opencode/plugins/switchboard.js` |
| `aider` | Nothing. It has no hooks. Use `switchboard run -- aider` |

`--for` also adds a section to `AGENTS.md`. None of these files holds a token. Cursor, Gemini CLI and OpenCode
read it from the variable `SWITCHBOARD_CLONE_TOKEN`. Without it, their `hub_*` tools
[identify the session another way](#how-the-tools-know-who-is-calling).

To add another agent, follow [this guide](https://github.com/abc000cool/switchboard/blob/main/docs/HARNESSES.md).

### `run` and `watch`

```bash
switchboard run [--name <label>] -- aider --model sonnet
switchboard watch [--name <label>] [--interval <ms>]
```

`run` puts a session on the board, runs the command, and commits and syncs what changes while it runs. It
ends with the command's own exit code. `watch` does the same for an agent you started yourself. Both also
report commits that the agent makes. They print what others are doing, but cannot stop an edit.

Both need a clone that has joined. They refuse to start in a clone where another agent's session is active,
so use a second clone. Aider skips git hooks by default. Start it with `--git-commit-verify` to keep the
pre-commit check.

## What gets committed

After each edit or shell command, the hooks commit what changed to the session's own branch and push it.
`run` and `watch` do the same every few seconds. These files are left out:

- **Files that were in no commit when the session started.** Resuming a session counts as a start. A file
  like this is committed once the agent changes it by name with an edit tool. A shell command that
  changes it does not count.
- **Files that git ignored when the session started**, even if `.gitignore` changes later. If it ignored a
  whole folder, that covers everything in it, including files the session makes there. Changing one by name
  with an edit tool lets that file in.
- **New files that look like secrets**, whoever makes them and however they are made:
  - `.env` and `.env.*`, except names ending in `.example`, `.sample`, `.template` or `.dist`
  - `*.pem`, `*.key`, `*.p8`, `*.p12`, `*.pfx`, `*.jks`, `*.keystore`, `*.ppk`, `*.kdbx`
  - `id_rsa`, `id_dsa`, `id_ecdsa`, `id_ed25519`
  - `.netrc`, `_netrc`, `.npmrc`, `.pypirc`, `.pgpass`, `.htpasswd`, `.git-credentials`, `.aws/credentials`,
    `credentials.json`, `service-account.json`

The agent is told once which files were left out and why. With `run` and `watch` it is printed. Renaming a
file does not change this. To share one of them, commit it yourself with git. Staging one with `git add` is not
enough: it stays staged, and nothing else is held up by it.

Nothing is committed while a file has unresolved merge conflicts. When a commit or a pull does not happen, the
agent is told why.

**What is still committed:**

- A new file with an ordinary name, even if there is a password in it. Only the name is checked.
- A copy of a left-out file, if the copy has an ordinary name. Git and the hooks cannot tell these from a copy:
  a file that is replaced and renamed before the hooks run again (`sed -i` and then `mv`, for example), and one
  that goes through `git stash`, `git stash pop` and a rename.
- An ignored file or folder that is moved to a name git does not ignore.
- Files that are in a commit already, `.env` included.
- Your own uncommitted changes to files that are in a commit already.
- A file you add by hand while a session is running, at its next shell command.
- Anything you or the agent commit with git. The hooks push that too.

So keep secrets in `.gitignore`. This is a second line of defence, not the first.

If the hooks are upgraded while a session is running, that session takes everything untracked at its next
command as having been there before.

## What it writes in your repo

| File | Commit it? | What it is |
| --- | --- | --- |
| `.claude/settings.json` | yes | One hook command for each event, and permission to use the `hub_*` tools. Merged with your settings |
| `.mcp.json` | yes | The `hub_*` tools. The header is `Bearer ${SWITCHBOARD_CLONE_TOKEN:-}`: the name of a variable, not a token |
| `.switchboard/config.json` | yes | The hub's address, the branches, and [options](https://github.com/abc000cool/switchboard/blob/main/docs/OPERATIONS.md#switchboardconfigjson) |
| `.switchboard/hook.mjs` | yes | The program that every hook runs. One file, no dependencies |
| `CLAUDE.md` | yes | A marked section that tells agents how to work with the others |
| `.gitignore` | yes | Six lines, for the files below |
| `.switchboard/local.json` | **never** | **This clone's token**, and its session data. Readable only by you |
| `.claude/settings.local.json` | **never** | **The same token**, so that Claude Code can fill in the header above. Readable only by you |
| `*.switchboard-backup` | **never** | The original of a config file that was not valid JSON. It can hold the token |
| `.switchboard/cache.json` | no | Which files others hold, for when the hub is down |
| `.switchboard/untracked-*.pid` | no | The names of the files that a session [leaves out of commits](#what-gets-committed) |
| `.switchboard/*.pid`, `.switchboard/transcript.lock` | no | Background processes |

Running `init` again updates these files. In `.switchboard/config.json` it changes only what you give a flag
for, and keeps every other setting. A `SWITCHBOARD_HUB` variable counts as `--hub`. Files for other agents
are updated only if you name them in `--for`.

If `.gitignore` already hides `.mcp.json`, `init` says so. Add it with `git add -f .mcp.json`. If an
agent's config file is not valid JSON, for example because it has a comment, `init` and `join` copy it to
`<file>.switchboard-backup` before they write it again. Git ignores the copy. Your settings are not carried
over: copy them back by hand.

It also installs a git pre-commit hook, which refuses a commit to a file that someone else holds. It does not
replace a pre-commit hook of your own.

## What it sends to the hub

The names of files that change, commit ids, shell commands (up to 500 characters), your prompts, and a
trimmed copy of the conversation, which people with an operator token can read on the board.

The conversation is trimmed **before** it leaves your machine (`src/transcript.ts`):

- **Sent:** messages, up to 1200 characters each, and the name and target of each tool.
- **Never sent:** the model's thinking, and attachments.
- **Tool results**, such as file contents and command output, are not sent by default. If
  `"transcriptDetail": "verbose"` is in `.switchboard/config.json`, an excerpt of up to 400 characters of each
  one is sent. That can include secrets.

To send no conversations at all, put `"transcripts": false` in `.switchboard/config.json`. That file is
committed, so it applies to everyone. Only Claude Code's conversations are sent.

## What each hook does

Every hook runs `node .switchboard/hook.mjs <mode>`. **If anything goes wrong, it exits with 0 and the agent
carries on.** That includes a hub that is down and a token that is refused.

| Mode | Time limit | What it does |
| --- | --- | --- |
| `session-start` | 10 s | Puts the session on the board, moves to a `switchboard/...` branch if you are on the base branch, and tells the agent what is going on |
| `user-prompt-submit` | 5 s | Tells the hub what the session is about to do |
| `pre-tool-use` | 5 s | Asks the hub before an edit. If the hub does not answer within 2 s, it uses the local copy, if that is less than 90 s old |
| `post-tool-use` | 8 s | Commits the edit to the session's branch and reports it. Pushing happens in the background |
| `stop` | 8 s | Takes in new shared work when the hub advises it, and delivers a prompt from the board |
| `session-end` | 5 s | Takes the session off the board |

A background process also tells the hub every 20 seconds that the session is still there.

## Prompts for a session that has ended

A prompt from the board normally arrives when the agent finishes its turn. A session that has ended has no
turns, so `switchboard serve` waits for those and runs:

```bash
claude --resume <session> -p "<the prompt>" --permission-mode acceptEdits --output-format json
```

It starts by itself with each Claude Code session in a clone that has joined. **This means that someone with an
operator token can start an agent on your machine, in that clone, with permission to edit files.** To turn it
off for the repo, put `"resume": false` in `.switchboard/config.json`. To stop it now, run
`switchboard serve --stop`.

- One runs per clone, and it runs one prompt at a time. Up to 8 wait.
- It does not start if tracked files have uncommitted changes, or during a rebase or merge.
- Every result is reported to the board, including a refusal, and why.
- An operator can cancel a run from the board.

[Reading and steering agents](https://github.com/abc000cool/switchboard/blob/main/docs/MULTIPLAYER.md) has the full description.

## How the tools know who is calling

The `hub_*` tools let the agent claim tasks and release files. Releasing is what gets work merged, so they
have to work from the first session. Claude Code reads its list of tools before any hook runs, which is why
`.mcp.json` is a committed file.

A committed file cannot hold a token, so it names a variable. Claude Code fills it in from
`.claude/settings.local.json`. If it is empty, the tools use a session id and a session key instead. The agent
is given both when its session starts.

Until you trust the folder, Claude Code asks before each `hub_*` call.

## Contributing

Bug reports and pull requests are welcome. [Open an issue](https://github.com/abc000cool/switchboard/issues), or start with
[CONTRIBUTING.md](https://github.com/abc000cool/switchboard/blob/main/CONTRIBUTING.md). A good first one is
[support for another agent](https://github.com/abc000cool/switchboard/blob/main/docs/HARNESSES.md).

To run it from source:

```bash
git clone https://github.com/abc000cool/switchboard.git
cd switchboard/cli
npm install
npm run build
npm test
node dist/switchboard.mjs --help
```

## License

MIT
