#!/bin/bash
# One-shot: link a NEW Vercel project under pathakansh10, push all env vars, and
# deploy. Run from web/ AFTER:
#   1. vercel login   (as pathakansh10)
#   2. web/.env.local.new-project has DATABASE_URL_POOLER filled in
#   3. the new Supabase schema is applied (paste supabase/BOOTSTRAP.sql, or
#      `npm run db:migrate` with the new DATABASE_URL_POOLER)
set -euo pipefail
cd "$(dirname "$0")/.."

ENVFILE=".env.local.new-project"
[ -f "$ENVFILE" ] || { echo "missing $ENVFILE"; exit 1; }
grep -q "<DB_PASSWORD>" "$ENVFILE" && { echo "fill DATABASE_URL_POOLER in $ENVFILE first"; exit 1; }

echo "== who am I on Vercel =="
vercel whoami

# Fresh project under the logged-in account. --yes accepts the linking prompts;
# project name 'roster'. If the scope is wrong, run `vercel switch` first.
echo "== linking / creating project =="
vercel link --yes --project roster

echo "== pushing production env vars =="
set -a; . "$ENVFILE"; set +a
push() { printf '%s' "$2" | vercel env add "$1" production --force >/dev/null 2>&1 && echo "  ✔ $1"; }
push NEXT_PUBLIC_SUPABASE_URL "$NEXT_PUBLIC_SUPABASE_URL"
push NEXT_PUBLIC_SUPABASE_ANON_KEY "$NEXT_PUBLIC_SUPABASE_ANON_KEY"
push DATABASE_URL_POOLER "$DATABASE_URL_POOLER"
push SUPABASE_SERVICE_ROLE_KEY "$SUPABASE_SERVICE_ROLE_KEY"
push HQ_MODEL_ENABLED "${HQ_MODEL_ENABLED:-false}"
push HQ_TIMEOUT_MS "${HQ_TIMEOUT_MS:-8000}"
push CRON_SECRET "${CRON_SECRET:-crs_$(openssl rand -hex 24)}"

echo "== deploying to production =="
vercel deploy --prod --yes

echo ""
echo "Done. Verify: curl <the printed url>/api/health"
echo "Then run a full check:  E2E_BASE=<url> npm run e2e"
