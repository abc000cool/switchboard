# Adding support for another coding agent

A "harness" is the program that runs a coding agent, such as Codex CLI or Cursor. Switchboard supports
several, and adding one is a good first contribution. It is mostly one new file in `cli/src/harness/`,
a few lines in a few lists, and tests. You need no model key and no running hub.

This guide adds an imaginary agent called **Acme**. Replace the name with yours.

- [First, check what the agent can do](#first-check-what-the-agent-can-do)
- [How it fits together](#how-it-fits-together)
- [Steps](#steps)
- [Test it](#test-it)
- [Before you open the pull request](#before-you-open-the-pull-request)

## First, check what the agent can do

Read the agent's documentation and answer these. Put the answers, with links, in your pull request.

| Question | Why it matters |
| --- | --- |
| Can it run a command before a tool is used, and can that command refuse? | This is the gate. Without it there is nothing to add: `switchboard run -- <agent>` already covers it |
| Can it run a command after a tool is used? | That is when edits are committed and shared |
| Can those commands add text to the conversation? | That is how the agent hears what others are doing |
| Is there an event when a turn ends, and can it continue the conversation? | That is how prompts from the board arrive |
| Is there an event when a session starts, and when it ends? | Joining and leaving the board. The start event must exist |
| Does it have a stable session id? | Every call needs one |
| Can it use a remote MCP server over HTTP, set up in a file inside the repo? | That gives it the `hub_*` tools |
| Can that file read an environment variable in a header? | The token must never be in a committed file |
| Does it read `AGENTS.md`? | `init --for` writes our instructions there |

An agent does not need all of these. Gemini CLI cannot receive prompts, for example, and the board
says so.

## How it fits together

```
your agent  ->  its hook config  ->  node .switchboard/hook.mjs <mode> --agent acme  ->  the hub
              (you write this)        (you translate at its edges)                      (no change in logic)
```

`switchboard init --for acme` writes configuration files into the repo, and people commit them. They
make the agent run `.switchboard/hook.mjs`. That script reads JSON from standard input, talks to the
hub, and prints JSON. Every agent uses the same script and the same hub routes. Only two things
differ: the shape of the input, and the shape of the output.

These are the modes to connect:

| Mode | When to run it | What it needs on standard input |
| --- | --- | --- |
| `session-start` | A session begins | `session_id`, `cwd` |
| `pre-tool-use` | Before an edit or a shell command | `session_id`, `cwd`, `tool_name`, `tool_input` |
| `post-tool-use` | After an edit or a shell command | the same |
| `user-prompt-submit` | The person sends a message (optional) | `session_id`, `cwd`, `prompt` |
| `stop` | A turn ends | `session_id`, `cwd`, and `stop_hook_active` if this turn was itself started by a hook |
| `session-end` | The session ends | `session_id`, `cwd` |

This is Claude Code's format. Three ways to connect an agent to it already exist. Pick the closest and
copy that file:

| Your agent | Copy | How it works |
| --- | --- | --- |
| Sends JSON with these field names | `codex.ts` or `gemini.ts` | Its config runs the modes above with `--agent <name>` |
| Sends JSON with other field names | `cursor.ts` | Its config runs its own modes, such as `cursor-stop`, which rename the fields first |
| Has JavaScript plugins and no hook commands | `opencode.ts` | We write a small plugin that runs `hook.mjs` |

## Steps

### 1. Write the config file: `cli/src/harness/acme.ts`

It exports three functions, described by `HarnessWriter` in `cli/src/harness/index.ts`:

```ts
/** Writes or updates the files. Returns their paths, relative to the repo. */
write(root: string, config: SwitchboardConfig): string[]
/** Removes exactly what write() added. Returns the paths it touched. */
strip(root: string): string[]
/** Facts that `init` prints: how it signs in, and what does not work. */
notes(config: SwitchboardConfig): string[]
```

This is a complete one, for an agent that keeps everything in `.acme/settings.json`:

```ts
// .acme/settings.json: the MCP server and the hooks that `switchboard init --for acme` commits.
// Link the agent's documentation for hooks and for MCP here.

import { rmSync, rmdirSync } from 'node:fs'
import path from 'node:path'

import { readJsonFile, readJsonToMerge, writeJsonFile } from '../files.ts'
import type { SwitchboardConfig } from '../files.ts'
import { CLONE_TOKEN_ENV, MCP_SERVER_NAME, mcpEndpoint } from '../mcpjson.ts'
import { ownedBySwitchboard } from './owned.ts'

type AcmeSettings = Record<string, unknown> & {
  mcpServers?: Record<string, unknown>
  hooks?: Record<string, unknown>
}

const REL = '.acme/settings.json'

// Timeouts are in seconds here. Check the unit: Gemini CLI uses milliseconds.
const HOOKS: Record<string, { mode: string; timeout: number }> = {
  SessionStart: { mode: 'session-start', timeout: 10 },
  BeforeTool: { mode: 'pre-tool-use', timeout: 5 },
  AfterTool: { mode: 'post-tool-use', timeout: 8 },
  TurnEnd: { mode: 'stop', timeout: 8 },
  SessionEnd: { mode: 'session-end', timeout: 5 },
}

export function writeAcme(root: string, config: SwitchboardConfig): string[] {
  const file = path.join(root, REL)
  const out: AcmeSettings = { ...(readJsonToMerge<AcmeSettings>(file) ?? {}) }
  out.mcpServers = {
    ...(out.mcpServers ?? {}),
    [MCP_SERVER_NAME]: {
      url: mcpEndpoint(config.hubUrl),
      // The NAME of the variable, never its value: this file is committed.
      headers: { Authorization: `Bearer \${${CLONE_TOKEN_ENV}}` },
    },
  }
  const hooks: Record<string, unknown> = { ...(out.hooks ?? {}) }
  for (const [event, { mode, timeout }] of Object.entries(HOOKS)) {
    const current = Array.isArray(hooks[event]) ? (hooks[event] as unknown[]) : []
    const theirs = current.filter((entry) => !ownedBySwitchboard(entry))
    hooks[event] = [...theirs, { command: `node .switchboard/hook.mjs ${mode} --agent acme`, timeout }]
  }
  out.hooks = hooks
  writeJsonFile(file, out)
  return [REL]
}

export function stripAcme(root: string): string[] {
  const file = path.join(root, REL)
  const existing = readJsonFile<AcmeSettings>(file)
  if (existing === null) return []
  const out: AcmeSettings = { ...existing }

  const servers = { ...(out.mcpServers ?? {}) }
  delete servers[MCP_SERVER_NAME]
  if (Object.keys(servers).length > 0) out.mcpServers = servers
  else delete out.mcpServers

  const hooks: Record<string, unknown> = {}
  for (const [event, value] of Object.entries(out.hooks ?? {})) {
    const kept = Array.isArray(value) ? value.filter((entry) => !ownedBySwitchboard(entry)) : value
    if (!Array.isArray(kept) || kept.length > 0) hooks[event] = kept
  }
  if (Object.keys(hooks).length > 0) out.hooks = hooks
  else delete out.hooks

  if (JSON.stringify(out) === JSON.stringify(existing)) return []
  if (Object.keys(out).length > 0) {
    writeJsonFile(file, out)
    return [REL]
  }
  rmSync(file, { force: true })
  try {
    rmdirSync(path.join(root, '.acme')) // refuses if anything else is in there, which is what we want
  } catch {
    // not empty, so not ours to remove
  }
  return [REL]
}

export function acmeNotes(_config: SwitchboardConfig): string[] {
  return [`${REL} carries the hooks and the MCP server. The token is read from ${CLONE_TOKEN_ENV}, never written.`]
}
```

Rules for this file:

- **Keep what people already have.** Merge with their settings. Never replace a file.
- **Running it twice changes nothing.** Replace our entries, do not add more.
- **`strip` undoes `write` exactly.** Delete a file or folder only if nothing else is left in it.
- **Never write a token.** Write the name of the variable. When it is not set, the agent must send an
  empty value or none. The `hub_*` tools then use the session id and key instead. If your agent fails to
  start when the variable is missing, leave the header out and say so in `notes`, as `codex.ts` does.
- **Use a marker for files that are not JSON.** `codex.ts` keeps its TOML between two comment lines.
  `opencode.ts` starts its plugin with a comment, and leaves alone any file of that name without it.
- **Find the hook from any folder.** The path in the example works if the agent runs hooks from the
  repo root. If it does not, see how `codex.ts` and `gemini.ts` build the command.

### 2. Add it to the list: `cli/src/harness/index.ts`

Three places: the `HarnessName` type, the `HARNESS_NAMES` array, and `HARNESSES`:

```ts
acme: { write: writeAcme, strip: stripAcme, notes: acmeNotes },
```

`init --for`, `--for all` and `uninstall` all use this list, so they need no other change.

### 3. Translate the output: `cli/src/hookmain.ts`

Add `'acme'` to the `CliAgent` type and to the `CLI_AGENTS` set. If you miss the second one, there is
no error: sessions show up as Claude Code.

Then look at each of these. The default is Claude Code's format, so you only add a case where your
agent differs.

| In the code | What it decides | Return |
| --- | --- | --- |
| `PROMPT_CHANNEL` | Whether prompts from the board can reach the agent. It must have an entry | `true` only if you have seen it work. `false` makes the board refuse, with the reason, and the conductor skip these sessions |
| `renderPreToolDeny` | How to refuse a tool | The agent's own format |
| `renderSessionStartContext` | Text added when a session starts | The agent's own format |
| `renderPostToolContext` | Text added after a tool | The agent's own format, or `null` if it cannot |
| `renderStopDelivery` | A prompt from the board, at the end of a turn | The agent's own format, or `null` |
| `renderStopContext` | News at the end of a turn that must not start a new one | The agent's own format, or `null` |

`null` prints nothing. When unsure, use `null`: output the agent cannot read is worse than none.

One more place. The hub's answer is printed in Claude Code's format for the agents in
`PARSES_CLAUDE_SHAPE`. Add your agent there **only** if it reads that format for tool hooks. Otherwise your `renderPreToolDeny` is used, and anything that is not a refusal is
dropped.

### 4. Translate the input: `cli/src/hookmain.ts` and `tooluse.ts`

**Field names.** If the agent does not send `session_id`, `tool_name` and `tool_input`, add modes that
rename them, as the `cursor-*` cases in `main()` do. Add each mode to `STDIN_MODES` too, or it gets no
input. Make the config from step 1 run those modes.

**Shell tools.** Add the agent's shell tool name to `SHELL_TOOL_NAMES`. It is then treated as `Bash`,
which commits whatever files the command changed.

**Edit tools: `cli/src/harness/tooluse.ts`.** This one is easy to miss, because nothing fails. The hub checks
an edit only if `tool_name` is `Edit`, `Write`, `MultiEdit` or `NotebookEdit`, and the file is named in
`tool_input.file_path` (`preToolUse` in `hub/src/http/hooks.ts`). Anything else is allowed without a check, so
every edit tool has to be translated. Add your agent's tools to `EDIT_TOOLS`:

```ts
acme: {
  write_file: { toolName: 'Write', paths: fileField('file_path') },
  apply_patch: { toolName: 'Edit', paths: patchField('patch', 'codex') },
},
```

- `fileField` reads the path in each of these fields that is there.
- `patchField` reads every path out of a patch in the `*** Update File:` format that Codex and OpenCode use.
  The two parsers differ in small ways, so say which one. For another patch format, write a function that
  returns the paths, or `null` if it cannot tell.
- If the agent changes a path before it opens the file, as Gemini CLI does, add the same steps to
  `PATH_READERS`.
- Take the names from the agent's source or documentation, and link it in the comment at the top of the file.

The rest is shared. Paths are resolved from the `cwd` the agent sends, which may be a subfolder or outside the
repo. Links are followed, and on a disk that ignores case the name is spelled as git spells it
(`cli/src/targets.ts`). The hub is asked about each file in turn, and one refusal refuses the whole edit. If the
hub does not answer, the local copy is used. If the paths cannot be read at all, the edit goes ahead, and the
agent or its user is told that it was not checked. After the edit, the same paths are committed. A tool that is
not in the list is not an edit: it is neither checked nor committed.

> **Open now:** Cursor edits are not checked. Cursor has gained a `preToolUse` hook that can refuse one, with a
> matcher for `Write` ([documentation](https://cursor.com/docs/hooks)). Our adapter does not use it yet. The
> page does not show what `tool_input` holds for `Write`, so start by capturing a real one.

Always exit with 0, whatever happens. An agent must never be blocked by our bug. The shared modes
already do this.

### 5. Tell both sides the name

The name is in three more lists. The two `AgentKind` types are copies kept in step by hand, because
the packages do not import from each other.

| File | Change |
| --- | --- |
| `cli/src/wire.ts` | Add to `AgentKind` |
| `hub/src/types.ts` | Add to `AgentKind` **and** to `AGENT_KINDS`. A hub that does not know the name shows `other` |
| `cli/src/run.ts` | Add the program's name to `kindFromCommand`, and the kind to `ADAPTER_KINDS`, so that `switchboard run` suggests `--for acme` |

The board needs no change. It shows the name the hub gives it.

## Test it

### Automated tests

Three files. None of them needs your agent.

1. **`cli/test/harness.test.ts`**, for step 1. Copy the "gemini writer" block. Test that:
   - a new repo gets the files you expect, and `assertNoTokenLiteral` passes on each
   - writing twice gives the same bytes
   - someone's own settings survive `write` and `strip`
   - `strip` deletes a file that held only our settings

   Then add `'acme'` to the lists in "every name has a writer" and in the two `parseForFlag` tests, and
   `.acme` to the list in "a full write/strip cycle".
2. **`cli/test/adapters.test.ts`**, for steps 3 and 4. These run the built `hook.mjs` against a small fake
   hub. Copy the gemini tests. Send what your agent really sends, and check what reached the hub and
   what was printed:
   - `session-start` registers with `agentKind: 'acme'` and the right `promptChannel`
   - a refusal is printed in your agent's format
   - a shell command reaches the hub as `Bash`
   - an edit reaches the hub as `Edit` or `Write`, with an absolute `file_path`, and a refusal comes back
   - `stop` with a `stopBlockReason` prints the prompt, or nothing if there is no channel
   - also add your program to "kindFromCommand names only kinds the hub knows"
3. **`hub/test/multiplayer.test.ts`**, for step 5. Add a line to "agentKind is normalized at registration".

```bash
npm run setup               # once, at the repo root
cd cli && npm run typecheck && npm test
cd ../hub && npm run typecheck && npx tsx --test test/multiplayer.test.ts
```

### By hand, without the agent

You can run a hook yourself. From the repo root:

```bash
npm run build --prefix cli
npm run demo
cd "${TMPDIR:-/tmp}/switchboard-demo/maya"     # the demo already uses the hook.mjs you built

echo '{"session_id":"test-0001","cwd":"'"$PWD"'"}' \
  | node .switchboard/hook.mjs session-start --agent acme
echo '{"session_id":"test-0001","cwd":"'"$PWD"'","tool_name":"write_file","tool_input":{"file_path":"src/api/cart.js"}}' \
  | node .switchboard/hook.mjs pre-tool-use --agent acme
```

The first prints the state of the board in your format, and the session appears on the board as `acme`.
The second prints nothing, which means "allowed". It also means "not checked", so do not stop here. Start
the demo with `npm run demo -- --leases strict`, run both commands in `maya`, then both in `dev` with
another session id. The last one must print a refusal in your agent's format.

### With the real agent

In a clone of the demo, run the CLI you built:

```bash
node <switchboard>/cli/dist/switchboard.mjs init --hub http://127.0.0.1:7420 --for acme
```

Start the agent there and check each of these:

- [ ] The session appears on the board with the right name.
- [ ] After an edit, `git log` shows a commit that starts with `[switchboard]`.
- [ ] A file changed by a shell command is committed too.
- [ ] In a demo started with `--leases strict`, an edit to a file the other clone holds is refused, and the agent
      says why.
- [ ] If you set `PROMPT_CHANNEL` to `true`, a prompt sent from the control link reaches the agent.
- [ ] With the hub stopped, the agent works normally.
- [ ] `node <switchboard>/cli/dist/switchboard.mjs uninstall` leaves no trace of `.acme`.

Stop the demo with `npm run demo -- --stop`.

## Before you open the pull request

- Commit `cli/dist/`. CI fails if it does not match the source.
- Add a row to the table in [cli/README.md](../cli/README.md#other-agents), and the name to the `--for` list
  in the usage text in `cli/src/index.ts`.
- Run `npm run check` at the repo root.
- Say which version of the agent you tested with, and which items above you could not check.

If the agent turns out to have no hooks, a pull request that adds only its name to `cli/src/run.ts` and the
two `AgentKind` lists is still useful. `switchboard run -- acme` will then show it by name, as it does for
aider.
