# Changelog

Notable changes to `switchboard-hub` (the hub) and `switchboard-agent` (the CLI and hooks).
The two packages have separate version numbers. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## Unreleased

### Hub

- `join-key` and `operator` refuse a folder where no hub has run, and list the hubs that do exist.
  A different spelling of `--repo` used to create a new folder and print a key that no hub accepts.
- A task's paths are tidied, so `./api/cart.ts` reserves `api/cart.ts` when the task is claimed. A path
  that is absolute, leaves the repository or is the whole repository is refused, and the message names it.
- `hub_get_board` includes session IDs so agents can identify task and file owners and send them notes.
  Gone sessions are left out unless a returned task or held scope still refers to them.
- `up` and `up --stop` check that the process they recorded is still this repo's hub. After a reboot
  or a crash another program could have its process id: `up` then said the hub was running, and
  `up --stop` stopped that program.
- Every command refuses an option it does not know and names the closest one. `start --biuld "npm test"`
  used to start a hub with no gate. `up` also refuses the options it does not pass on, such as
  `--conductor`. `--name=value` now works like `--name value`.
- A port or a `-ms` limit that is not a whole number is refused before the hub does anything, from a flag
  or an environment variable. `--gate-timeout-ms 5m` used to stop every gate after about 1 ms.
- A port that is already in use is reported in one line that names it, not as a stack trace.
- When `origin` has no commits yet, the hub says so and says what to do, instead of `origin/main not found`.
- On the board, a prompt you have not sent yet is still there after the session panel closes or shows
  someone else.
- The hub refuses a task with an unknown dependency or area, and says which one. It used to drop the
  dependency and use `backend`, without a word. Leaving the area out still selects `backend`.
- In a session's conversation, the board shows prompts and replies in the order they happened.
- Every argument of the hub's MCP tools has a description. Blank notes, findings, help requests and
  contract names or shapes are refused. `hub_send_note` no longer lists `room`, which did nothing, and
  `hub_get_notices` is no longer marked read-only, because it marks notices as delivered.
- On the board, the ring around a running task no longer orbits when reduced motion is on.
- When two branches rename the same file, or one has a file where the other has a folder, the merge is
  reported as a conflict that names every file. It was a general error, and the hub kept trying again.
- Messages from the hub and the board use plain punctuation instead of long dashes.

### Agent

- `join` refuses in a repo whose setup files have not arrived: when `.switchboard/config.json` or
  `.switchboard/hook.mjs` is missing it exits 1, sends nothing and writes nothing, and says to pull
  the commit that adds Switchboard first, or run `init` if nobody has set it up. It used to enrol
  the clone, say its sessions would appear on the board, and leave a `.gitignore` behind that could
  block the pull that fixes it. The README and the website now say to commit and push the setup
  files, not just commit them.
- A `.switchboard/config.json` that is not valid JSON is reported as exactly that. `status`, `task`,
  `profile`, `join`, `serve`, `watch`, `run` and `reset` name the file, say it is not valid JSON and
  exit 1; they used to say the repo is not initialized, or that no hub is configured. At session
  start the agent sees one line saying Switchboard is off in the repo and why; the hook still
  exits 0, and the other hooks stay silent.
- `task` refuses an unknown option starting with `--`, names it, lists `--hub`, `--area`, `--paths`
  and `--depends`, and sends nothing to the hub instead of putting it in the title.
- `init`, `join`, `status`, `serve`, `watch`, `run`, `reset` and `uninstall` refuse an unexpected
  argument before they do anything, name it and exit 1. An `http://` or `https://` address on a
  command that takes `--hub` suggests `--hub <address>`, and a bare option name such as `sessions`
  suggests `--sessions`. `task`, `profile` and arguments after `--` in `run` are unchanged.
- `init`, `join`, `status`, `serve`, `watch`, `run`, `reset` and `uninstall` refuse an unknown option
  starting with `--` before they do anything, name it and list the options they take. They used to
  ignore it, so `init --biuld x` set the repo up with the default build command.
- Concurrent edit hooks in a checkout take turns staging and committing, so overlapping edits no
  longer lose micro-commits to each other. Stale locks are recovered after two minutes, even
  if another process has reused the owner's process id.
- `init` and `join` save a copy of an agent's config file that is not valid JSON, for example because it
  has a comment, before they write it again. The copy is `<file>.switchboard-backup`, and git ignores
  it. Only `.claude/settings.json` was saved before; the others were overwritten without a message.
- `init` and `uninstall` no longer stop halfway when a hook event in `.claude/settings.json` is not a list.
- `init` and `uninstall` keep a hook of yours that shares a group with one of ours in
  `.claude/settings.json`.
- Failed commands in Claude Code reach the hub with their exit code, and a success resets the count, so
  a session that keeps failing is marked as erroring. Run `switchboard init` again in repos that are
  already set up, and commit the result.
- `uninstall` deletes `CLAUDE.md` and `.claude/settings.json` when nothing else is left in them, and removes
  the MCP server entry that a session start added with `claude mcp add`.
- Messages from the CLI use plain punctuation instead of long dashes.

## Hub 2.3.2 and Agent 2.2.2 (2026-12-22)

### Hub 2.3.2

**Security. Everyone who runs a hub should upgrade.**

- **Security:** a board link without an operator token can no longer change anything. It could post
  notes that every agent reads, and ask a session to resync. Both now need an operator token and
  name the person who sent them.
- **Security:** the hub's own git commands never run git hooks and no longer receive the hub's
  model keys, so code on a branch cannot use a hook to read them.
- A global git hook, husky, or personal merge and signing settings no longer make every merge fail.
- Logs saved by `up` and `demo` leave out the board key, and startup output hides a password in the
  repo URL. Older logs still contain the key: remove everything after `#k=` before you share one.

### Agent 2.2.2

**Security. Everyone should upgrade: update the package, run `switchboard init` in the repo, and commit
the result.**

- **Security:** files that were untracked before a session started are no longer committed and pushed
  after a shell command. An `.env.local` that git did not ignore could reach the shared repository this
  way, without anybody touching it. New files that look like secrets are now left out whoever makes
  them, and so are files that git ignored when the session started, even if a command changes
  `.gitignore`. The agent, or the terminal for `run` and `watch`, is told which files were left out.
  [What is and is not committed](cli/README.md#what-gets-committed). To see whether it happened to you,
  run `git log --all --oneline -- '*.env*' '*.pem' '*.key'`. Replace any key you find: deleting the
  file does not take it out of the history.
- **Security:** running `init` again keeps the settings in `.switchboard/config.json`. It used to drop
  `"transcripts": false`, `"resume": false` and every other optional setting, which turned sharing
  conversations back on for the whole team, and to reset `--base`, `--build` and `--test` when they were
  left out. **If your team had turned one of these off and has run `init` again since, check the file.**
- `init` says whether conversations are shared, and which other agents need `--for` to be updated.
  `--hub` is optional when the repo has an address already.
- `init` stops if `.switchboard/config.json` is not valid JSON, instead of replacing it.
- A rebase, merge, cherry-pick or revert that you have in progress is left alone. The end of an agent's
  turn used to abort a rebase, and the conflicts you had resolved were lost.
- Pulling the team's work no longer overwrites an untracked file of the same name. When a pull is
  skipped, for this or any other reason, the agent is told why.
- Files with unresolved merge conflicts are no longer committed and pushed, markers included. Commits
  wait until the conflicts are resolved, and the agent is told.
- One path that git cannot add, such as a folder that is a repository with no commits, no longer stops
  every other change from being committed. It is named instead, and so is the reason when a commit fails.
- `switchboard reset` no longer refuses because of files that Switchboard leaves out of commits.

## Hub 2.3.1 and Agent 2.2.1 (2026-12-22)

### Hub 2.3.1

**Security. Everyone who runs a hub should upgrade.**

- Fixed a way to join a hub without the join key.
- Fixed requests that could crash the hub without any credential.
- One clone can no longer act as another clone's session.
- Values sent by a client can no longer reach git as options.
- A badly formed task can no longer switch off strict leases.
- Text passed on from another session can no longer look like a prompt from an operator.
- A clone can no longer take over another session's private branch.
- Removing an operator now also ends the conversations they have open.
- The database is now readable only by the user who runs the hub.
- Prompt text that operators send is no longer visible with the board link alone.
- Build and test commands no longer receive the hub's model keys.
- Updated bundled libraries that had known vulnerabilities.

If your hub was reachable by people you do not trust, check it for clones you do not
recognise after you upgrade.

Added:

- `switchboard-hub demo --leases strict` shows an edit being refused.
- `SWITCHBOARD_OPENAI_API_KEY`, `SWITCHBOARD_OPENAI_BASE_URL` and `SWITCHBOARD_OPENAI_MODEL`
  set an OpenAI-compatible model. The older `HQ_*` names still work.

Changed:

- `switchboard-hub up` prints and saves an address teammates can reach, not `127.0.0.1`.
- Installing the hub no longer downloads about 80 MB of libraries it does not use.
- `--help` works on every command and exits with 0.

### Agent 2.2.1

Fixed:

- Edits from Codex CLI, Gemini CLI and OpenCode are now checked with the hub before they
  happen. Until now they were only recorded afterwards. **To get this, run `switchboard init`
  again with the same `--for` list and commit the result.**
- Edits made after an agent changes into a subfolder, or through a symlink or another spelling
  of a path, are checked against the right file.
- A clone on the live branch no longer pushes to it without going through the build gate.
- A hook could catch the clone's saved state half-written and act as if the clone had not joined.
- `switchboard join --force` keeps your own branches and retires the old enrolment. Start a new
  session afterwards.
- The OpenCode plugin loads in OpenCode 2.

Changed:

- `switchboard join --hub <url>` points this clone at another hub without changing the shared
  config file.
- `--help` works on every command and exits with 0. `uninstall --help` no longer uninstalls.

### Project

- Switchboard is open source. The repository is now
  [abc000cool/switchboard](https://github.com/abc000cool/switchboard), and issues have moved
  there from `switchboard-feedback`.

## Hub 2.3.0 and Agent 2.2.0 (2026-09-06)

### Added

- Codex CLI, Cursor, Gemini CLI and OpenCode can join as full members with
  `switchboard init --for <name>`. Instructions for them go in `AGENTS.md`.
- `switchboard run -- <command>` brings in agents that have no hooks, such as aider.
- Commits that an agent makes itself are now reported to the hub.
- Each session says whether it can receive prompts. The board refuses to steer one that
  cannot, and gives the reason. The conductor skips it.

### Fixed

- `switchboard watch` no longer leaves its pid file behind when it stops.

## Hub 2.2.0 and Agent 2.1.0 (2026-09-06)

### Added

- `switchboard-hub demo` builds a complete demo in a temp folder.
- `switchboard-hub up` starts a hub for your repo and connects your clone in one command.
- The conductor hands open tasks to idle sessions. It is off by default (`--conductor on`).
- `switchboard-hub report` summarises a period of work, and `--webhook` posts events to
  Slack, Discord or any URL.
- Replay lets an operator scrub the board back through its history.
- `switchboard watch` adds presence, sync and awareness for any agent that writes to git.

### Fixed

- The MCP server reported an old version number.

## Hub 2.0.1 and Agent 2.0.1 (2026-08-16)

### Changed

- Package pages only: full READMEs and the new home page, switchboardhq.us.

## Hub 2.0.0 and Agent 2.0.0 (2026-08-16)

The first release on npm.

### Added

- The hub: file leases, git sync behind a build gate, contracts, MCP tools and a live board.
- The `switchboard` CLI, and hooks that check each edit with the hub and fall back to local
  checks when it is unreachable.
- A separate token for each clone, on every hook request.
- Operators can read and steer agents from the board.
- Leases are advisory by default, with `--leases strict` to refuse every overlap.
- Work left on a session's branch is landed when the session ends.
- Event history is stored in SQLite.
- `--public-url` for teams that are not on one network.
