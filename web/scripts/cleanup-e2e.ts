import pg from "pg";
async function main() {
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL_POOLER, ssl: { rejectUnauthorized: false } });
  await c.connect();
  const r1 = await c.query(`delete from public.orgs where created_by in (select id from auth.users where email like 'ansh.roster.e2e+%')`);
  const r2 = await c.query(`delete from auth.users where email like 'ansh.roster.e2e+%'`);
  console.log(`cleaned orgs=${r1.rowCount} users=${r2.rowCount}`);
  await c.end();
}
main();
