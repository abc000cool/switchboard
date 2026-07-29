# roster-runner

The local half of Roster. It polls your Roster hub for queued tasks in your
company, runs each one as a **real Claude Code session** inside the git repo you
point it at, and streams every real action (file edits, commands) back to the
dashboard. Nothing is simulated — what you see in the terminal feed is what the
agent actually did.

Requirements: Node ≥ 20 and the `claude` CLI installed and signed in on the
machine that runs it.

## Install & run

Published package:

```bash
npx roster-runner start --hub https://your-deployment.vercel.app --token rt_... --repo ~/work/my-product
```

From a clone of this repo:

```bash
cd runner
npm install
npm start -- --hub https://your-deployment.vercel.app --token rt_... --repo ~/work/my-product
# equivalent: npx tsx src/index.ts start --hub ... --token ... --repo ...
```

## Getting a token

Mint one while signed in to the Roster dashboard: **your company → Settings /
runners**, or directly against the API:

```
POST /api/runners        { "name": "my-laptop" }   → { token: "rt_..." }
```

The token is shown **once** — only its SHA-256 hash is stored. Lose it, mint a
new one. Revoking a runner from the dashboard (`DELETE /api/runners/:id`) kills
its token immediately. Minting is rate-limited to 10 per hour per company.

## Flags

Only one subcommand exists: `start`. Everything else prints usage.

| Flag | Default | What it does |
| --- | --- | --- |
| `--hub <url>` | `http://127.0.0.1:3000` | Roster deployment to poll (trailing `/` stripped) |
| `--token rt_...` | *(required)* | Runner token; exits immediately if missing |
| `--repo <dir>` | current directory | The git repo agent sessions run in |
| `--poll <sec>` | `5` | Seconds between polls when idle |
| `--max-turns <n>` | `30` | Passed to `claude --max-turns` per task |
| `--timeout <min>` | `15` | Per-task wall clock; the session is SIGKILLed past it |
| `--permission-mode <mode>` | `acceptEdits` | Passed to `claude --permission-mode` |
| `--save` | off | Write the resolved config to `~/.roster-runner.json` |

## Config file & precedence

Resolution order for every setting: **flags > environment > `~/.roster-runner.json` > defaults**.

Environment variables exist for the three connection settings only:
`ROSTER_HUB`, `ROSTER_TOKEN`, `ROSTER_REPO`.

`~/.roster-runner.json` (written by `--save`, JSON, all keys optional):

```json
{
  "hub": "https://your-deployment.vercel.app",
  "token": "rt_...",
  "repo": "/Users/you/work/my-product",
  "pollSeconds": 5,
  "maxTurns": 30,
  "taskTimeoutMinutes": 15,
  "permissionMode": "acceptEdits"
}
```

An unreadable config file is ignored with a warning, never fatal. After
`--save` you can start the runner with just `roster-runner start`.

## What it touches (and what it doesn't)

- Agent sessions run **only inside the repo you pass with `--repo`**. The
  runner refuses to start if the directory doesn't exist or is **not a git
  repository** — git is the safety net that makes every agent change
  reviewable and reversible.
- The only file the runner itself ever writes is `~/.roster-runner.json`, and
  only when you pass `--save`. It installs no hooks and adds nothing to the
  target repo.
- `--permission-mode acceptEdits` (the default) lets the agent edit files in
  that repo without prompting; anything beyond that still follows your own
  Claude Code permission rules. Set a different mode if you want stricter or
  looser behavior — it is passed straight through to `claude`.

## Heartbeats & recovery

While a task is executing, the runner posts a heartbeat to the hub every
**20 seconds** (each carrying the task id, so the hub knows the session is
still making progress even when Claude is quiet for a while).

If your machine dies mid-task — laptop closed, process killed, network gone —
the hub's sweeper notices the runner has been silent for **90 seconds** and
puts the task **back in the queue** for the next available runner. Nothing is
lost; the dashboard shows a "requeued — runner went offline" event. A task
whose heartbeat stops advancing for **30 minutes** while marked running is
failed outright. See `docs/OPERATIONS.md` for the full recovery story.

Locally, a task that exceeds `--timeout` minutes is SIGKILLed and reported as
failed with the tail of stderr.

## Protocol version & the 426 response

The runner sends `X-Roster-Runner-Version: 1` on every request (see
`PROTOCOL_VERSION` in `src/index.ts`, kept in lockstep with
`web/lib/contracts.ts`). If the hub has moved past what this runner speaks, it
answers **426 Upgrade Required** and the runner exits with:

```
this runner is too old for the hub — update roster-runner and restart
```

Fix: update the package (`npx roster-runner@latest ...`) or pull the repo and
restart. This is deliberate — a breaking API change tells old runners "update"
instead of stranding them with confusing errors.

## Troubleshooting

| Symptom | Cause / fix |
| --- | --- |
| Task starts then immediately fails, summary mentions spawn/ENOENT | The `claude` CLI is not installed or not on PATH for this shell. Install Claude Code and sign in, then restart the runner. |
| `hub rejected the runner token (401) — check --token` and exit | Wrong, mistyped, or **revoked** token. Mint a fresh one from the dashboard. Remember env/config precedence — a stale `ROSTER_TOKEN` or `~/.roster-runner.json` token silently loses to nothing but a flag. |
| `this runner is too old for the hub` (426) | Update roster-runner; see above. |
| Runner says `waiting...` forever, tasks never appear | Tasks are org-scoped: the token must belong to the **same company** the dashboard request was made in. Also check `--hub` points at the right deployment (a runner pointed at localhost never sees production tasks), and that the dashboard actually queued a task (trivial requests are handled direct, no task). |
| `hub unreachable (...) — retrying` | Network or hub outage; the runner keeps retrying on its poll interval, no action needed. |
| `<dir> is not a git repository` | `git init` (and commit) the target, or point `--repo` at a real checkout. |
