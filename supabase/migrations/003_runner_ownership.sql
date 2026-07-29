-- Runner ownership.
--
-- Any member can mint a runner token (POST /api/runners gates on org
-- membership only), but the runners table recorded nothing about WHO minted a
-- row. Removing a member therefore left their rt_ token authenticating
-- forever: the runner kept claiming the org's tasks, reading prompts and the
-- team profile, and posting events. Owners could not even tell which runner
-- row belonged to the person they just removed.
--
-- created_by ties each runner to its minter so member removal can revoke it in
-- the same transaction. Nullable on purpose: runners minted before this
-- migration have no recoverable owner, and backfilling them to an arbitrary
-- user would revoke the wrong person's runner later.

alter table public.runners
  add column if not exists created_by uuid;

-- removeMember deletes by (org_id, created_by); orgs are small but this keeps
-- the revoke a lookup rather than a scan, and the dashboard can attribute rows.
create index if not exists runners_org_created_by
  on public.runners (org_id, created_by);
