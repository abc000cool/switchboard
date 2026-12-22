# Try it

A sample room on your own machine, in about five minutes: a small repo, a hub, two clones and four
tasks. Nothing touches your real repos, and you need no account and no model key.

You need Node 22.13 or newer, git, and a coding agent. These steps use Claude Code (`claude`).

## Start it

```bash
npx switchboard-hub demo
```

It prints two links and one `cd ... && claude` line for each clone.

- The **view link** is safe to show on a screen. Whoever has it can watch.
- The **control link** also lets you read conversations, send prompts, release files and revert
  work. Keep it to yourself.

Everything is in one folder, `switchboard-demo` in your system's temp folder. The clones are named
`maya` and `dev`.

| Option | Default | Meaning |
| --- | --- | --- |
| `--clones <n>` | `2` | How many clones |
| `--dir <path>` | temp folder | Where to put it. **The folder is wiped at every start** |
| `--port <n>` | `7420` | The hub's port |
| `--host <addr>` | `127.0.0.1` | The address in the links and in the clones' settings |
| `--leases strict` | `advisory` | Refuse any edit to a file someone else holds. See [step 4](#4-see-a-refusal) |

From a source checkout, run `npm run setup` once, then `npm run demo`. It uses your working copy.
Pass options after `--`, for example `npm run demo -- --clones 3`.

## 1. Open the board

Open the view link. You should see four tasks. Then start `claude` in each clone, in two terminals,
and accept the workspace trust dialog. Send each one a first message. The two sessions appear on the
board.

## 2. Put both agents in one file

Give the first agent this prompt, and wait until it has edited the file:

> Add a variantId field to addToCart in src/api/cart.js. Do not release the task yet.

Then give the second agent this one:

> In src/api/cart.js, make cartTotal round to two decimals.

**The second edit is allowed.** That is the default, and it is on purpose. Each agent works on its own
branch, so nothing is overwritten. Both agents are told once:

```
Dev's and Maya's sessions are both editing src/api/cart.js. Each session's work lands on its own
branch; the merge is where the two meet.
```

On the board, the file is marked as being edited by a second session. Hover over it to see who.

## 3. Land the work

Ask the first agent to release its task. The hub runs `npm test` on the merged result, and if that
passes it squash-merges the work to `switchboard/live`. The other session then shows that it is one
commit behind, and pulls the change when it finishes a turn.

Then ask the second agent to release. If the two changes touch different lines, both land. If they
touch the same lines, nothing lands and nothing is lost: the agent is told which file differs, and
can fix it.

## 4. See a refusal

An edit is refused only when there is a reason. The surest way to see one is a merge conflict:

1. Ask both agents to change **the same line** of `src/api/cart.js` in different ways.
2. Ask the first to release. It lands.
3. Ask the second to release. The hub reports a conflict, and the second agent keeps the file.
4. Ask the first to edit `src/api/cart.js` again. It is refused, because that file had a conflict in
   the last 30 minutes and someone is still fixing it:

```
src/api/cart.js is held by Dev's session on dev-laptop. A merge onto switchboard/live conflicted on
src/api/cart.js at 01:51, so the path stays with the holder's session while that conflict is recent.
```

The agent reads that and moves on to something else.

A quicker way is `strict` mode, which refuses every edit to a file someone else is using:

```bash
npx switchboard-hub demo --stop
npx switchboard-hub demo --leases strict
```

Repeat step 2, and the second edit is refused. The message also names free files in the same folder
and open tasks. `strict` is not the default because in our trials it refused only edits that would
have merged cleanly. See [DENIALS.md](DENIALS.md).

There is one more case, in both modes. If one task depends on another, the second edit waits for the
first to finish.

## 5. Conflicts git cannot see

With a model key, the hub also reads what the sessions are trying to do. If two overlapping sessions
want opposite things, the later one is refused with the reason. It can also warn about changes in
different files that do not fit together. Export the key before you start:

```bash
export ANTHROPIC_API_KEY=<your key>
npx switchboard-hub demo
```

The hub's log, whose path the demo prints, says which model it found. Other providers are in
[OPERATIONS.md](OPERATIONS.md#model-provider-slow-path-only).

## Stop it

```bash
npx switchboard-hub demo --stop
```

If you used `--dir`, pass it again. This stops the hub and keeps the files, so you can look around.
Each clone may still have a small background process that waits for prompts from the board. Delete
the folder, and they stop by themselves within a few seconds. Starting the demo again gives you a
clean one.

## With two machines

The demo cannot be shared between machines, because its `origin` is a folder on yours. Use a real
repo that both machines can clone and push to. A small private one is fine.

**On the first machine,** at the repo's root:

```bash
npm install -g switchboard-agent
npx switchboard-hub up --public-url http://<first-machine-address>:7420 --test "npm test"
git add .claude/settings.json .mcp.json .switchboard/config.json .switchboard/hook.mjs CLAUDE.md .gitignore
git commit -m "Add Switchboard hooks" && git push
```

Use an address the second machine can reach, such as `192.168.1.20` or a Tailscale name. That address
is written into the files you commit. Without `--public-url`, `up` uses the first LAN address it finds.

**On the second machine,** check that it can reach the hub, then join:

```bash
curl http://<first-machine-address>:7420/healthz
git clone <your repo> && cd <your repo>
npm install -g switchboard-agent
switchboard join --hub http://<first-machine-address>:7420 --key <join-key>
claude
```

`up` printed the `join` line with the key in it. When you are done, run `npx switchboard-hub up --stop`
on the first machine.

## If you are showing it to other people

- Start `claude` once in every clone beforehand, and accept the trust dialog.
- Name the exact file in your prompts. Agents that pick their own files may never meet.
- Show the view link, not the control link.
- Start the demo again just before, for a clean board.
- Two or three sessions are easier to follow than six.

## If something looks wrong

| Problem | What to do |
| --- | --- |
| No sessions on the board | Send the agent a message, and check you accepted the trust dialog |
| Nobody is refused | Normal in the default mode. See [step 4](#4-see-a-refusal) |
| `the hub did not come up`, or `could not enrol` | Something else is using the port. Try `--port 7421` |
| An agent says it has no `hub_*` tools | Restart it in the clone's own folder |
| Anything else | Run the demo again. It rebuilds everything |

More in [OPERATIONS.md](OPERATIONS.md#troubleshooting).
