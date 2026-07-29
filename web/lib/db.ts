/**
 * Server-side Postgres access.
 *
 * The API talks straight to Postgres via the Supabase pooler, as the owner role.
 * RLS is enabled on every table with no policies, so this connection is the ONLY
 * data path — browsers can't touch tables even with the anon key. Org scoping is
 * therefore enforced here, in queries, and every function below takes an org id
 * explicitly rather than trusting its caller's SQL.
 *
 * Uses the transaction pooler (port 6543): required for serverless, where many
 * short-lived instances would exhaust direct connections.
 */
import { Pool } from "pg";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type {
  Decision,
  EventRow,
  Membership,
  Org,
  Runner,
  Task,
  TeamProfile,
} from "./contracts";

declare global {
  // eslint-disable-next-line no-var
  var __rosterPool: Pool | undefined;
}

/** One pool per process; survives Next dev hot-reload via globalThis. */
export function pool(): Pool {
  if (!globalThis.__rosterPool) {
    const url = process.env.DATABASE_URL_POOLER || process.env.DATABASE_URL;
    if (!url) throw new Error("DATABASE_URL_POOLER is not set");
    globalThis.__rosterPool = new Pool({
      connectionString: url,
      ssl: { rejectUnauthorized: false },
      max: 3,
      idleTimeoutMillis: 30_000,
    });
  }
  return globalThis.__rosterPool;
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/* --------------------------------- orgs ----------------------------------- */

/** Unambiguous alphabet — no 0/O/1/I — because people read these aloud. */
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export function generateInviteCode(): string {
  const bytes = randomBytes(8);
  let out = "";
  for (let i = 0; i < 8; i++) out += CODE_ALPHABET[bytes[i]! % CODE_ALPHABET.length];
  return `RSTR-${out.slice(0, 4)}-${out.slice(4)}`;
}

export async function orgForUser(userId: string): Promise<(Org & { role: string; display_name: string }) | null> {
  const { rows } = await pool().query(
    `select o.*, m.role, m.display_name
       from org_members m join orgs o on o.id = m.org_id
      where m.user_id = $1 limit 1`,
    [userId],
  );
  return rows[0] ?? null;
}

export async function createOrg(a: {
  userId: string;
  name: string;
  displayName: string;
}): Promise<Org> {
  const client = await pool().connect();
  try {
    await client.query("begin");
    // Retry on the astronomically-unlikely invite-code collision rather than 500ing.
    //
    // Each attempt needs its own SAVEPOINT: in Postgres a failed statement puts
    // the whole transaction into the aborted state, where every later statement
    // fails with 25P02 — so a plain catch-and-retry inside the transaction could
    // never succeed. ROLLBACK TO SAVEPOINT is the only way to clear the error and
    // leave the transaction usable, and it keeps the org + owner-membership
    // insert atomic (a pre-check outside the transaction would race anyway).
    let org: Org | null = null;
    for (let i = 0; i < 3 && !org; i++) {
      await client.query("savepoint invite_code_attempt");
      try {
        const { rows } = await client.query(
          `insert into orgs (name, invite_code, created_by) values ($1, $2, $3) returning *`,
          [a.name, generateInviteCode(), a.userId],
        );
        org = rows[0] ?? null;
        await client.query("release savepoint invite_code_attempt");
      } catch (err) {
        await client.query("rollback to savepoint invite_code_attempt");
        if (!/orgs_invite_code_key/.test(String(err))) throw err;
      }
    }
    if (!org) throw new Error("could not generate a unique invite code");
    await client.query(
      `insert into org_members (org_id, user_id, role, display_name) values ($1, $2, 'owner', $3)`,
      [org.id, a.userId, a.displayName],
    );
    await client.query("commit");
    return org;
  } catch (err) {
    await client.query("rollback");
    throw err;
  } finally {
    client.release();
  }
}

/**
 * The caller must be able to tell "no such code" from "you are already in an
 * org": org_members_one_org_per_user turns the insert into a silent no-op for a
 * user who already belongs to one, and reporting success there hands back an org
 * the user is NOT a member of (the dashboard then renders their real org).
 */
export type JoinOrgResult =
  | { ok: true; org: Org }
  | { ok: false; reason: "bad_code" | "already_member" };

export async function joinOrg(a: {
  userId: string;
  code: string;
  displayName: string;
}): Promise<JoinOrgResult> {
  const { rows } = await pool().query(`select * from orgs where invite_code = $1`, [
    a.code.trim().toUpperCase(),
  ]);
  const org: Org | undefined = rows[0];
  if (!org) return { ok: false, reason: "bad_code" };
  const { rowCount } = await pool().query(
    `insert into org_members (org_id, user_id, role, display_name)
     values ($1, $2, 'member', $3)
     on conflict (user_id) do nothing`,
    [org.id, a.userId, a.displayName],
  );
  // do-nothing conflict => the membership row was NOT written for this org.
  if ((rowCount ?? 0) === 0) return { ok: false, reason: "already_member" };
  return { ok: true, org };
}

export async function orgMembers(orgId: string): Promise<Membership[]> {
  const { rows } = await pool().query(
    `select org_id, user_id, role, display_name from org_members
      where org_id = $1 order by created_at`,
    [orgId],
  );
  return rows as Membership[];
}

/**
 * Owner-only at the route layer. Owners cannot be removed (transfer first).
 *
 * Deleting the membership row alone does NOT cut the member off: any member can
 * mint a runner token, and runners authenticate by token hash with no reference
 * to org_members — so the ex-member's runner would keep claiming this org's
 * tasks (prompts, team profile) and posting events. Their runners must die with
 * their membership, in one transaction, or a partial failure leaves a live token
 * behind with no member row to explain it.
 */
export async function removeMember(orgId: string, userId: string): Promise<boolean> {
  const client = await pool().connect();
  try {
    await client.query("begin");
    const { rowCount } = await client.query(
      `delete from org_members where org_id = $1 and user_id = $2 and role <> 'owner'`,
      [orgId, userId],
    );
    const removed = (rowCount ?? 0) > 0;
    if (removed) {
      // Runners minted before 003 have created_by = null and match nothing here;
      // they must be revoked by hand from the runners list.
      await client.query(`delete from runners where org_id = $1 and created_by = $2`, [
        orgId,
        userId,
      ]);
    }
    await client.query("commit");
    return removed;
  } catch (err) {
    await client.query("rollback");
    throw err;
  } finally {
    client.release();
  }
}

/** Invalidates a leaked invite code by replacing it. */
export async function rotateInviteCode(orgId: string): Promise<string> {
  for (let i = 0; i < 3; i++) {
    try {
      const code = generateInviteCode();
      await pool().query(`update orgs set invite_code = $2 where id = $1`, [orgId, code]);
      return code;
    } catch (err) {
      if (!/orgs_invite_code_key/.test(String(err))) throw err;
    }
  }
  throw new Error("could not generate a unique invite code");
}

/**
 * Revocation = deletion: runnerByToken finds nothing, so the token dies
 * instantly. Tasks it was executing keep their dangling runner_id (no FK) and
 * the sweeper requeues them once the heartbeats stop.
 */
export async function deleteRunner(orgId: string, runnerId: string): Promise<boolean> {
  const { rowCount } = await pool().query(
    `delete from runners where id = $1 and org_id = $2`,
    [runnerId, orgId],
  );
  return (rowCount ?? 0) > 0;
}

/* -------------------------------- profiles --------------------------------- */

export async function activeProfile(orgId: string): Promise<TeamProfile | null> {
  const { rows } = await pool().query(
    `select archetype, summary, traits, directive, source_repo
       from team_profiles where org_id = $1 and is_active limit 1`,
    [orgId],
  );
  if (!rows[0]) return null;
  const r = rows[0];
  return {
    archetype: r.archetype,
    summary: r.summary,
    traits: Array.isArray(r.traits) ? r.traits : [],
    directive: r.directive,
    source_repo: r.source_repo,
  };
}

export async function setActiveProfile(orgId: string, p: TeamProfile): Promise<void> {
  const client = await pool().connect();
  try {
    await client.query("begin");
    // team_profiles_one_active_per_org is a partial unique index, so two
    // concurrent calls that both deactivate-then-insert make the second insert
    // violate it (a 500). Taking the org row's lock first serializes them per
    // org: the loser waits, then deactivates the winner's row as intended. The
    // lock is scoped to this org and released with the transaction.
    await client.query(`select 1 from orgs where id = $1 for update`, [orgId]);
    await client.query(`update team_profiles set is_active = false where org_id = $1 and is_active`, [orgId]);
    await client.query(
      `insert into team_profiles (org_id, archetype, summary, traits, directive, source_repo)
       values ($1, $2, $3, $4, $5, $6)`,
      [orgId, p.archetype, p.summary, JSON.stringify(p.traits), p.directive, p.source_repo],
    );
    await client.query("commit");
  } catch (err) {
    await client.query("rollback");
    throw err;
  } finally {
    client.release();
  }
}

/* --------------------------------- events ---------------------------------- */

export async function insertEvent(e: {
  orgId: string;
  team: string;
  user: string | null;
  request: string;
  decision: Decision;
  subAgent: string;
  reasoning: string;
  terminalLine: string;
}): Promise<EventRow> {
  const { rows } = await pool().query(
    `insert into events (org_id, team, "user", request, decision, sub_agent, reasoning, terminal_line)
     values ($1,$2,$3,$4,$5,$6,$7,$8) returning *`,
    [e.orgId, e.team, e.user, e.request, e.decision, e.subAgent, e.reasoning, e.terminalLine],
  );
  return rowToEvent(rows[0]);
}

export async function recentEvents(orgId: string, limit = 50): Promise<EventRow[]> {
  const { rows } = await pool().query(
    `select * from events where org_id = $1 order by at desc limit $2`,
    [orgId, limit],
  );
  return rows.map(rowToEvent);
}

function rowToEvent(r: Record<string, unknown>): EventRow {
  return {
    id: String(r.id),
    org_id: String(r.org_id),
    team: String(r.team ?? ""),
    user: (r.user as string | null) ?? null,
    request: String(r.request),
    decision: r.decision as Decision,
    sub_agent: String(r.sub_agent),
    reasoning: String(r.reasoning),
    terminal_line: String(r.terminal_line),
    at: new Date(r.at as string).toISOString(),
  };
}

/* ---------------------------------- tasks ----------------------------------- */

export async function createTask(t: {
  orgId: string;
  eventId: string | null;
  request: string;
  team: string;
  requestedBy: string | null;
  subAgent: string;
  prompt: string;
}): Promise<Task> {
  const { rows } = await pool().query(
    `insert into tasks (org_id, event_id, request, team, requested_by, sub_agent, prompt)
     values ($1,$2,$3,$4,$5,$6,$7) returning *`,
    [t.orgId, t.eventId, t.request, t.team, t.requestedBy, t.subAgent, t.prompt],
  );
  return rowToTask(rows[0]);
}

/**
 * Lifetime completed count.
 *
 * The dashboard used to count 'done' rows inside the 30-task page it already
 * had, so the "Tasks Completed" number DECREASED as older done rows aged out
 * of the window.
 */
export async function countCompletedTasks(orgId: string): Promise<number> {
  const { rows } = await pool().query(
    `select count(*)::int as n from tasks where org_id = $1 and status = 'done'`,
    [orgId],
  );
  return Number(rows[0]?.n ?? 0);
}

export async function orgTasks(orgId: string, limit = 30): Promise<Task[]> {
  const { rows } = await pool().query(
    `select * from tasks where org_id = $1 order by created_at desc limit $2`,
    [orgId, limit],
  );
  return rows.map(rowToTask);
}

/**
 * Atomically claim the oldest queued task for an org. The CTE + FOR UPDATE
 * SKIP LOCKED makes two runners polling simultaneously get different tasks,
 * never the same one.
 *
 * Goes straight to 'running' in this one UPDATE. Claiming as 'claimed' and
 * promoting with a second statement was not atomic: if the instance died or the
 * response was lost in between, the task stayed 'claimed' with a runner that
 * keeps polling (so runner staleness never fired) and a status the hard ceiling
 * did not match — stuck forever. 'claimed' now exists only as a legacy value on
 * rows written before this change, which the sweeper still handles.
 */
export async function claimNextTask(orgId: string, runnerId: string): Promise<Task | null> {
  const { rows } = await pool().query(
    `with next as (
       select id from tasks
        where org_id = $1 and status = 'queued'
        order by created_at
        for update skip locked
        limit 1
     )
     update tasks t set status = 'running', runner_id = $2, updated_at = now()
       from next where t.id = next.id
     returning t.*`,
    [orgId, runnerId],
  );
  return rows[0] ? rowToTask(rows[0]) : null;
}

export async function updateTask(a: {
  taskId: string;
  orgId: string;
  status?: Task["status"];
  resultSummary?: string;
  bumpActivity?: boolean;
}): Promise<void> {
  await pool().query(
    `update tasks set
       status = coalesce($3, status),
       result_summary = coalesce($4, result_summary),
       activity_count = activity_count + $5,
       updated_at = now()
     where id = $1 and org_id = $2`,
    [a.taskId, a.orgId, a.status ?? null, a.resultSummary ?? null, a.bumpActivity ? 1 : 0],
  );
}

export async function taskById(taskId: string, orgId: string): Promise<Task | null> {
  const { rows } = await pool().query(`select * from tasks where id = $1 and org_id = $2`, [
    taskId,
    orgId,
  ]);
  return rows[0] ? rowToTask(rows[0]) : null;
}

function rowToTask(r: Record<string, unknown>): Task {
  return {
    id: String(r.id),
    org_id: String(r.org_id),
    event_id: (r.event_id as string | null) ?? null,
    request: String(r.request),
    team: String(r.team ?? ""),
    requested_by: (r.requested_by as string | null) ?? null,
    sub_agent: String(r.sub_agent),
    prompt: String(r.prompt),
    status: r.status as Task["status"],
    runner_id: (r.runner_id as string | null) ?? null,
    result_summary: (r.result_summary as string | null) ?? null,
    activity_count: Number(r.activity_count ?? 0),
    created_at: new Date(r.created_at as string).toISOString(),
    updated_at: new Date(r.updated_at as string).toISOString(),
  };
}

/* --------------------------------- runners ---------------------------------- */

export async function createRunner(a: {
  orgId: string;
  name: string;
  /**
   * The member minting this token. Optional only so callers that predate
   * runner ownership still compile; pass it whenever a user identity is in
   * scope, because removeMember can only revoke runners it can attribute.
   */
  createdBy?: string | null;
}): Promise<{ runner: Runner; token: string }> {
  // rt_ prefix makes the token recognizable in configs and impossible to
  // mistake for a Supabase key.
  const token = `rt_${randomUUID().replace(/-/g, "")}${randomBytes(8).toString("hex")}`;
  const { rows } = await pool().query(
    `insert into runners (org_id, name, token_hash, created_by) values ($1, $2, $3, $4) returning *`,
    [a.orgId, a.name, sha256(token), a.createdBy ?? null],
  );
  return { runner: rowToRunner(rows[0]), token };
}

export async function runnerByToken(token: string): Promise<Runner | null> {
  if (!token.startsWith("rt_")) return null;
  const { rows } = await pool().query(`select * from runners where token_hash = $1`, [
    sha256(token),
  ]);
  return rows[0] ? rowToRunner(rows[0]) : null;
}

export async function touchRunner(runnerId: string, workspace?: string): Promise<void> {
  await pool().query(
    `update runners set last_seen = now(), workspace = coalesce($2, workspace) where id = $1`,
    [runnerId, workspace ?? null],
  );
}

export async function orgRunners(orgId: string): Promise<Runner[]> {
  const { rows } = await pool().query(
    `select * from runners where org_id = $1 order by created_at desc limit 20`,
    [orgId],
  );
  return rows.map(rowToRunner);
}

function rowToRunner(r: Record<string, unknown>): Runner {
  const lastSeen = new Date(r.last_seen as string);
  return {
    id: String(r.id),
    org_id: String(r.org_id),
    name: String(r.name),
    workspace: (r.workspace as string | null) ?? null,
    // "online" = heartbeat within 30s. Runners poll every ~5s, so this is 6
    // missed polls — offline means genuinely gone, not one slow request.
    status: Date.now() - lastSeen.getTime() < 30_000 ? "online" : "offline",
    last_seen: lastSeen.toISOString(),
  };
}
