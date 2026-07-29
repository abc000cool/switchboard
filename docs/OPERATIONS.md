# Roster operations

How to stand up, deploy, verify, and keep a production Roster running. The
cloud half is `web/` (Next.js on Vercel + Supabase Postgres); the execution
half is `runner/` on operators' machines (see `runner/README.md`).

## Environment variables

Set these in `web/.env.local` locally and in Vercel project settings in
production. `web/.env.example` is the template.

| Variable | Required | Default | What breaks without it |
| --- | --- | --- | --- |
| `NEXT_PUBLIC_SUPABASE_URL` | yes | — | Auth is dead: nobody can sign up or sign in; e2e can't derive the session cookie name |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | yes | — | Same — the browser Supabase client can't be constructed |
| `DATABASE_URL_POOLER` | yes | falls back to `DATABASE_URL` | Every API route 500s: `pool()` throws "DATABASE_URL_POOLER is not set". Must be the **transaction pooler** URL (port 6543) — serverless instances exhaust direct connections |
| `CRON_SECRET` | production | — | `/api/cron/sweep` returns 403 to everyone, including Vercel's scheduler — the daily backstop sweep never runs (per-poll sweep still heals, see Recovery) |
| `NVIDIA_API_KEY` | no | — | No model calls; HQ and profile derivation fall back to the deterministic engine (product still fully works) |
| `NVIDIA_BASE_URL` | no | `https://integrate.api.nvidia.com/v1` | Any OpenAI-compatible endpoint |
| `NVIDIA_MODEL` | no | `meta/llama-3.3-70b-instruct` | Model id sent to that endpoint |
| `HQ_API_KEY` / `HQ_BASE_URL` / `HQ_MODEL` | no | — | Optional overrides that win over the `NVIDIA_*` values for HQ routing |
| `HQ_MODEL_ENABLED` | no | `true` | Set `false` to skip **all** model calls outright (HQ and indexing) and always use the deterministic floor |
| `HQ_TIMEOUT_MS` | no | `8000` | Model-call timeout before falling back |
| `SUPABASE_SERVICE_ROLE_KEY` | no | — | Only used by `npm run e2e` to seed pre-confirmed users via the GoTrue admin API; without it e2e falls back to raw `auth.users` SQL inserts |

Test-only knobs: `E2E_BASE` (target for `npm run e2e`, default
`http://127.0.0.1:3000`), `E2E_SKIP_AGENT=1` (skip the live Claude step),
`PW_BASE` (Playwright target, same default).

## First-time setup on a fresh Supabase project

Two equivalent paths — pick one:

**A. SQL editor (no DB password needed locally).** Paste all of
`supabase/BOOTSTRAP.sql` into Dashboard → SQL Editor → Run. It is idempotent,
creates the whole schema, enables RLS everywhere (deliberately with **zero
policies** — the API is the only data path), and marks `001_core.sql` +
`002_infra.sql` as applied in `schema_migrations`.

**B. Migration runner.**

```bash
cd web
cp .env.example .env.local     # fill in Supabase + DATABASE_URL_POOLER
npm install
npm run db:migrate             # applies supabase/migrations/* in order, skips applied
```

Then fix auth before real users arrive: the project ships with email
confirmation ON and Supabase's built-in SMTP, which allows only a handful of
emails per hour — sign-ups **will** stall. Either disable "Confirm email"
(Supabase → Auth → Providers → Email) or configure custom SMTP.

## Deploying to Vercel

- Project root directory: `web/` (that's where `vercel.json`, the app, and the
  build live).
- Set every required env var above in Vercel project settings, including
  `CRON_SECRET` (any long random string).
- `web/vercel.json` declares the cron:

  ```json
  { "crons": [ { "path": "/api/cron/sweep", "schedule": "0 6 * * *" } ] }
  ```

- Sanity check after deploy: `curl https://<app>/api/health` → `{ ok: true,
  db: "up" }` (503 with the DB error otherwise).

### Cron + CRON_SECRET, and why there are two sweep paths

Vercel calls `/api/cron/sweep` with `Authorization: Bearer <CRON_SECRET>`;
the route rejects anything else (and rejects everything when the var is
unset), so outsiders can't drive write load through it.

The schedule is **daily** on purpose: this team is on Vercel **Hobby**, which
rejects sub-daily cron schedules at deploy time. That would be far too slow
for recovery on its own, so the same sweep also runs **opportunistically on
every `/api/state` poll**, scoped to the caller's org — any open dashboard
heals its own company within seconds, no cron needed. The daily cron is the
global backstop for orgs nobody is watching. After a Pro upgrade, tighten the
schedule (e.g. `*/5 * * * *`).

## Rate limits

Fixed-window, stored in Postgres (`rate_limits` table) so limits hold across
serverless instances. Over-limit responses are `429` with a `Retry-After`
header. The limiter **fails open**: if the DB check errors, requests pass —
a rate-limit outage must never take the product down. Actual numbers from
`web/lib/ratelimit.ts`:

| Bucket | Route | Limit | Window | Scoped per |
| --- | --- | --- | --- | --- |
| `indexRepo` | `POST /api/index-repo` | 5 | 10 min | org |
| `hq` | `POST /api/hq` | 30 | 1 min | org |
| `orgCreate` | `POST /api/orgs` | 5 | 1 hour | user |
| `orgJoin` | `POST /api/orgs/join` | 20 | 1 hour | user |
| `runnerMint` | `POST /api/runners` | 10 | 1 hour | org |

## How recovery works, end to end

The failure this guards against: a runner claims a task and dies (laptop
closed, process killed) — without recovery the task would show "Running"
forever.

1. **While executing**, the runner heartbeats every ~20 s
   (`POST /api/runner/heartbeat` with the task id). Every authenticated runner
   request bumps `runners.last_seen`; the task-scoped heartbeat also advances
   `tasks.updated_at`, proving the session is making progress even when Claude
   is quiet.
2. **Sweep pass 1 — requeue.** Any `claimed`/`running` task whose runner has
   no `last_seen` within **90 seconds** goes back to `queued` with
   `runner_id` cleared; the next available runner picks it up. (The check is
   "no fresh runner row exists", not "a stale row exists" — a revoked runner's
   row is deleted, and its tasks must still be recovered.) A dashboard event
   is logged: "requeued — runner went offline".
3. **Sweep pass 2 — hard ceiling.** A `running` task whose `updated_at`
   hasn't advanced in **30 minutes** is marked `failed` ("no progress
   heartbeat; the session is presumed dead") so nothing zombies forever.
4. Both passes run in one transaction, from both triggers described above
   (per-org on every `/api/state` poll, globally on the daily cron).

The 90 s staleness window can never fire on a merely-busy runner: 20 s
heartbeats keep it fresh through arbitrarily long Claude runs. The runner
additionally SIGKILLs its own session past `--timeout` minutes (default 15)
and reports the task failed.

## Verifying a deployment

```bash
cd web
npm test                # engine unit tests, offline, no server needed
npm run typecheck

# Full-stack e2e (reads web/.env.local; needs a running server):
npm run build && npm run start          # terminal 1 (or npm run dev)
npm run e2e                             # terminal 2
E2E_BASE=https://your-app.vercel.app npm run e2e   # against production
E2E_SKIP_AGENT=1 npm run e2e            # skip the live Claude step

# Playwright UI tests (server must already be running; PW_BASE to retarget):
npm run test:ui
```

`npm run e2e` exercises the real thing against the target server: health,
seeded signup + session cookies (users are created pre-confirmed via the
admin API or direct SQL — e2e cannot burn real confirmation emails), org
create/join/rotate/remove, org **isolation**, GitHub repo indexing, HQ
decisions + memory, runner token mint/revoke, the 426 protocol check, and —
unless skipped — a live Claude Code session executing a queued task in a
scratch git repo (`/tmp/roster-e2e-repo`), asserting the file it was asked to
create actually exists and that its actions streamed to the dashboard feed.
The agent step needs the `claude` CLI installed and signed in and typically
takes 1–4 minutes. All e2e users/orgs are deleted afterwards (org FKs cascade).

Exit code is non-zero on any failure, so it slots into CI/scripts directly.

## Known operational constraints

- **Vercel Hobby**: sub-daily cron schedules are rejected at deploy time
  (hence the daily sweep + per-poll sweep design), and serverless functions
  cap at ~60 s — repo indexing (~10–60 s) sits close to that ceiling; very
  large repos may need a Pro plan or a smaller calibration repo.
- **Supabase email confirmation / SMTP**: confirmation ON + default mailer =
  a handful of emails per hour. Disable confirmation or configure custom SMTP
  before launch (see First-time setup).
- **Model provider is optional**: every model path is bounded
  (`HQ_TIMEOUT_MS`) and degrades to a deterministic engine that still cites
  real repo evidence. No `NVIDIA_API_KEY`, a dead endpoint, or
  `HQ_MODEL_ENABLED=false` all leave the product fully functional.
- **Execution requires an operator machine**: agents run on runners, not on
  Vercel. Queued tasks with zero runners online sit until one connects (the
  dashboard shows a banner with the exact command). Runner protocol changes
  are handled explicitly — old runners get `426` and a clear update message.
- **RLS-by-lockdown**: every table has RLS enabled with no policies; only the
  API's owner-role pooler connection reads data. Adding Supabase Realtime or
  any direct-from-browser reads later requires deliberately adding narrow
  SELECT policies.
