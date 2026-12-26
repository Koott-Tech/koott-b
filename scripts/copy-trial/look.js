/**
 * What stands in the database of the copy trial (story 10.1). Reads only. old-side.js asks it before it writes
 * anything, and again inside the transaction that writes.
 *
 *   look(client)     → { mark, made, things, people, elsewhere }
 *      mark          what the database says it is (utils/databaseMark.js), or null
 *      made          what `fill` noted when it made its tables: { tables: { name: oid }, … }, or null
 *      things        everything in the schema public, and schemas, that `fill` did not make and Supabase does not bring
 *      people        how many addresses do not end in .invalid
 *      elsewhere     what somebody put into Supabase's own parts: a login for the site, a folder for files
 *   copyLeft(client) → what still belongs to a copy: its publication, slot and logins
 *   server(client)   → what the server allows
 */
const { throughPg } = require('../../utils/databaseMark');
const { NAME, BACK, SENDER, q } = require('../database-copy/sides');

/** Our own mark: a schema that only this command makes, with one table that says what was made. */
const MARK = 'koott_copy_trial';
const SAYS = 'made by scripts/copy-trial/old-side.js: made-up rows for the copy trial';

const rowsOf = async (client, sql, values) => (await client.query(sql, values)).rows;
const one = async (client, sql, values) => (await rowsOf(client, sql, values))[0];

/** Supabase's helper rls_auto_enable is there when "row security for new tables" was ticked for the project. */
const THINGS = `select c.oid::text as oid, case c.relkind when 'S' then 'sequence ' when 'v' then 'view ' when 'm' then 'view ' when 'c' then 'type ' else 'table ' end || c.relname as name
  from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm', 'f', 'S', 'c')
    and not exists (select 1 from pg_depend d where d.objid = c.oid and d.classid = 'pg_class'::regclass and d.deptype = 'e')
union all select null, 'function ' || p.oid::regprocedure::text from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname <> 'rls_auto_enable'
    and not exists (select 1 from pg_depend d where d.objid = p.oid and d.classid = 'pg_proc'::regclass and d.deptype = 'e')
union all select null, 'type ' || t.typname from pg_type t where t.typnamespace = 'public'::regnamespace and t.typtype in ('e', 'd', 'r')
    and not exists (select 1 from pg_depend d where d.objid = t.oid and d.classid = 'pg_type'::regclass and d.deptype = 'e')
union all select null, 'trigger ' || t.tgname from pg_trigger t join pg_class c on c.oid = t.tgrelid where c.relnamespace = 'public'::regnamespace and not t.tgisinternal
union all select null, 'policy ' || policyname from pg_policies where schemaname = 'public'
union all select null, 'schema ' || n.nspname from pg_namespace n where n.nspowner = (select oid from pg_roles where rolname = current_user)
    and n.nspname !~ '^pg_' and n.nspname <> all (array['public', 'extensions', 'auth', 'storage', 'realtime', 'graphql', 'graphql_public', 'vault', 'cron', 'net', 'pgbouncer', 'supabase_functions'])
order by 2`;

async function readMark(client) {
  const is = await one(client, `select obj_description(oid, 'pg_namespace') = $2 and nspowner = (select oid from pg_roles where rolname = current_user) as ours
    from pg_namespace where nspname = $1`, [MARK, SAYS]);
  if (!is?.ours || !(await one(client, 'select to_regclass($1) is not null as yes', [`${MARK}.made`])).yes) return null;
  return (await one(client, `select says from ${MARK}.made where one`))?.says || null;
}

/** Addresses of people in every column whose name ends in email: how many could receive a mail. */
async function realPeople(client) {
  const columns = await rowsOf(client, `select c.relname::text as t, a.attname::text as c from pg_class c join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
    where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p') and a.attname ~ 'email$' and a.atttypid in ('text'::regtype, 'varchar'::regtype) order by 1, 2`);
  let n = 0;
  for (const { t, c } of columns) n += (await one(client, `select count(*)::int as n from public.${q(t)} where ${q(c)} <> '' and ${q(c)} not ilike '%.invalid'`)).n;
  return n;
}

async function look(client) {
  const mark = await throughPg(client).mark();
  const made = await readMark(client);
  const own = new Set(Object.entries(made?.tables || {}).map(([name, oid]) => `${oid} table ${name}`));
  const things = (await rowsOf(client, THINGS)).filter((r) => !own.has(`${r.oid} ${r.name}`) && !(made && r.name === `schema ${MARK}`)).map((r) => r.name);
  const elsewhere = [];
  for (const [table, what] of [['auth.users', 'somebody who signs in (auth.users)'], ['storage.buckets', 'a folder for files (storage.buckets)']]) {
    if ((await one(client, 'select to_regclass($1) is not null as yes', [table])).yes && (await rowsOf(client, `select 1 from ${table} limit 1`)).length) elsewhere.push(what);
  }
  // Somebody else's database is refused for its tables: then nobody in it is counted.
  return { mark, made, things, people: things.length ? 0 : await realPeople(client), elsewhere };
}

async function copyLeft(client) {
  const left = await rowsOf(client, `select 'the publication ' || pubname as what from pg_publication where pubname !~ '^supabase'
    union all select 'the slot ' || slot_name from pg_replication_slots where slot_name !~ '^supabase' and database = current_database()
    union all select 'the subscription ' || subname from pg_subscription s join pg_database d on d.oid = s.subdbid where d.datname = current_database()
    union all select 'the login ' || rolname from pg_roles where rolname = any($1) order by 1`, [[NAME, BACK, SENDER]]);
  return left.map((r) => r.what);
}

const server = (client) => one(client, `select current_setting('server_version') as version, current_setting('wal_level') as wal,
  current_setting('max_replication_slots')::int as slots, (select count(*)::int from pg_replication_slots) as used,
  current_setting('max_wal_senders')::int as senders, (select count(*)::int from pg_stat_replication) as sending,
  current_setting('max_slot_wal_keep_size') as keeps, pg_size_pretty(pg_database_size(current_database())) as size,
  current_user::text as login, r.rolsuper as super, r.rolcreaterole and r.rolreplication and r.rolbypassrls as may
  from pg_roles r where r.rolname = current_user`);

module.exports = { MARK, SAYS, look, copyLeft, server, one, rowsOf };
