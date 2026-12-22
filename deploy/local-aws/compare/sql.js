#!/usr/bin/env node
/**
 * What compare.js cannot see through PostgREST alone (story 1.2, criterion 3), checked over SQL on
 * the same two databases: their structure and settings, the time limits, and whether PostgREST
 * notices a change to the tables. About 40 seconds. It adds a function and a table of its own,
 * both called compare_*, and removes them.
 *
 *   node deploy/local-aws/compare/sql.js             exit 0: as expected, 1: not, 2: could not run
 *   node deploy/local-aws/compare/sql.js --schema    makes schema.json again, from the plain stack
 */
const fs = require('fs');
const path = require('path');
const { target, client, sql } = require('./targets.js');

const SCHEMA = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
const say = (s) => process.stdout.write(`${s}\n`);
const wait = (ms) => new Promise((done) => { setTimeout(done, ms); });
const text = (v) => JSON.stringify(v);
const seconds = (ms) => `${(ms / 1000).toFixed(1)} s`;
const structure = async (c) => { const r = await c.query(SCHEMA); await c.query('set default_transaction_read_only = off'); return [r].flat().pop().rows[0].json_build_object; };

const SETTINGS = `select json_build_object(
  'time zone', current_setting('timezone'), 'date style', current_setting('datestyle'), 'encoding', current_setting('server_encoding'),
  'sorting', (select datlocprovider::text || ' ' || coalesce(datlocale, datcollate) from pg_database where datname = current_database()),
  'collation version', (select datcollversion from pg_database where datname = current_database()),
  'float digits', current_setting('extra_float_digits'), 'bytea', current_setting('bytea_output'),
  'limits by role', (select json_object_agg(r.rolname, (select array_agg(x order by x) from unnest(s.setconfig) x where x ~ 'timeout|search_path|preload')) from pg_db_role_setting s join pg_roles r on r.oid = s.setrole where r.rolname in ('anon', 'authenticated', 'authenticator', 'service_role')),
  'extensions', (select json_object_agg(extname, extversion order by extname) from pg_extension),
  'watches for table changes', (select count(*) > 0 from pg_event_trigger where evtname like 'pgrst%' and evtenabled <> 'D')) as v`;

// What each role may do: the tables and functions it has every right to, some, or none.
const RIGHTS = `select r.role, json_build_object(
  'tables', (select json_object_agg(relname, (select string_agg(p, ',' order by p) from unnest(array['select', 'insert', 'update', 'delete']) p where has_table_privilege(r.role, c.oid, p)) order by relname) from pg_class c where relnamespace = 'public'::regnamespace and relkind = 'r'),
  'functions', (select json_agg(p.oid::regprocedure::text order by p.oid::regprocedure::text) from pg_proc p where pronamespace = 'public'::regnamespace and has_function_privilege(r.role, p.oid, 'execute')),
  'ignores row rules', (select rolbypassrls from pg_roles where rolname = r.role)) as v
  from unnest(array['anon', 'authenticated', 'service_role']) r(role) order by 1`;

/** Asks until the answer is the wanted one. Returns how long that took, or null after ms. */
async function until(ask, wanted, ms) {
  const from = Date.now();
  for (;;) { const r = await ask(); if (wanted(r)) return Date.now() - from; if (Date.now() - from > ms) return null; await wait(100); }
}

async function check(t) {
  const c = await sql(t.name); const out = { t, structure: await structure(c), settings: (await c.query(SETTINGS)).rows[0].v, rights: (await c.query(RIGHTS)).rows };
  const tidy = async () => { await c.query('drop function if exists public.compare_wait(numeric)'); await c.query('drop table if exists public.compare_table'); await c.query("notify pgrst, 'reload schema'"); };
  const admin = client(t);
  try {
    await tidy();
    const table = () => admin.from('compare_table').select('*').limit(1);
    if (!await until(table, (r) => r.error?.code === 'PGRST205', 10000)) throw new Error(`${t.name}: compare_table is still there`);

    await wait(3000); // PostgREST has done with the reload asked for above
    // A new table: seen by itself, or only once PostgREST is told?
    await c.query('create table public.compare_table (id integer primary key, a text)'); await c.query('grant all on public.compare_table to service_role');
    out.alone = await until(table, (r) => !r.error, 4000); await c.query("notify pgrst, 'reload schema'"); out.told = await until(table, (r) => !r.error, 10000);
    await c.query('alter table public.compare_table add column b text'); await c.query("notify pgrst, 'reload schema'");
    out.column = await until(() => admin.from('compare_table').insert({ id: 1, a: 'x', b: 'y' }), (r) => !r.error || r.error.code === '23505', 10000);

    // A statement that takes too long, and one that waits for a lock.
    await c.query("create function public.compare_wait(s numeric) returns text language plpgsql set search_path = '' as $$ begin perform pg_catalog.pg_sleep(s); return 'done'; end $$");
    await c.query('grant execute on function public.compare_wait(numeric) to service_role'); await c.query("notify pgrst, 'reload schema'");
    await until(() => admin.rpc('compare_wait', { s: 0 }), (r) => r.data === 'done', 10000);
    const timed = async (q) => { const from = Date.now(); const r = await q; return { status: r.status, code: r.error?.code ?? null, message: r.error?.message ?? null, ms: Date.now() - from }; };
    out.quick = await timed(admin.rpc('compare_wait', { s: 3 })); out.slow = await timed(admin.rpc('compare_wait', { s: 15 }));
    await c.query('begin'); await c.query("update public.compare_table set a = 'held' where id = 1"); out.locked = await timed(admin.from('compare_table').update({ a: 'z' }).eq('id', 1)); await c.query('rollback');

    // An update and a delete with no filter, sent past koott-b's own refusal; only to the table made here.
    out.unfiltered = [];
    for (const [method, body] of [['PATCH', '{"a":"all"}'], ['DELETE', undefined]]) {
      const ask = await fetch(`${t.url}/compare_table`, { method, body, headers: { apikey: t.key, Authorization: `Bearer ${t.key}`, 'Content-Type': 'application/json' } });
      const mine = await (method === 'PATCH' ? admin.from('compare_table').update({ a: 'all' }) : admin.from('compare_table').delete());
      out.unfiltered.push({ database: { status: ask.status, error: JSON.parse(await ask.text() || 'null') }, koottB: { status: mine.status, error: mine.error && { ...mine.error } } });
    }

    // The listing trigger of 0059, undone at the end: nothing is called.
    await c.query('begin');
    await c.query("insert into public.internal_webhooks (name, url, secret) values ('listing_changed', 'http://127.0.0.1:9/none', 'made-up') on conflict (name) do nothing");
    await c.query("insert into public.psychologists (id, email, first_name, last_name) values ('c0de0000-0000-4000-8000-00000000aaaa', 'person.sql@example.invalid', 'Made', 'Up')");
    const n = async (q) => { await c.query('savepoint s'); try { return Number((await c.query(q)).rows[0].n); } catch (_) { await c.query('rollback to s'); return null; } };
    out.listing = { rows: await n("select count(*) n from public.listing_changes where changed_at = now()"), calls: await n('select count(*) n from net.http_request_queue') };
    await c.query('rollback');
  } finally { await c.query('rollback').catch(() => {}); await tidy(); await c.end(); }
  return out;
}

async function main() {
  if (process.argv.includes('--schema')) {
    const c = await sql('B'); const s = await structure(c); await c.end();
    fs.writeFileSync(path.join(__dirname, 'schema.json'), `${JSON.stringify(s, null, 1)}\n`); say(`schema.json: ${Object.keys(s.tables).length} tables`); return 0;
  }
  const [a, b] = await Promise.all(['A', 'B'].map((n) => check(target(n))));
  let bad = 0; const line = (name, ok, what) => { if (!ok) bad += 1; say(`${ok ? 'ok       ' : 'DIFFERENT'}  ${name}: ${what}`); };
  for (const k of ['tables', 'enums', 'functions']) line(`structure, ${k}`, text(a.structure[k]) === text(b.structure[k]), `${k === 'functions' ? 'arguments, answers and settings' : k === 'enums' ? 'values' : 'columns, defaults, rules, unique indexes and triggers'} compared`);
  for (const k of ['time zone', 'date style', 'encoding', 'sorting', 'float digits', 'bytea']) line(k, text(a.settings[k]) === text(b.settings[k]), `${a.settings[k]} | ${b.settings[k]}`);
  for (const [i, r] of a.rights.entries()) {
    const o = b.rights[i].v; const differ = Object.keys(r.v.tables).filter((n) => r.v.tables[n] !== o.tables[n]); const fns = [r.v.functions || [], o.functions || []];
    const what = `tables that differ ${differ.length}${differ.length ? ` (${differ.slice(0, 3).map((n) => `${n}: ${r.v.tables[n]} | ${o.tables[n]}`).join('; ')})` : ''}, functions only in one ${fns[0].filter((x) => !fns[1].includes(x)).length} | ${fns[1].filter((x) => !fns[0].includes(x)).length}`;
    // koott-b's database client is only ever service_role.
    if (r.role === 'service_role') { const rights = ({ tables, functions }) => text({ tables, functions }); line('rights of service_role', rights(r.v) === rights(o), what); say(`           service_role passes row level security: by ${r.v['ignores row rules'] ? 'BYPASSRLS' : 'policies'} | by ${o['ignores row rules'] ? 'BYPASSRLS' : 'policies'}`); } else say(`           rights of ${r.role}: ${what}`);
  }
  say(`           server: ${a.structure.server} | ${b.structure.server}`);
  for (const k of ['collation version', 'limits by role', 'extensions', 'watches for table changes']) say(`           ${k}: ${text(a.settings[k])} | ${text(b.settings[k])}`);
  const t = (r) => `${r.status} ${r.code ?? 'answered'} after ${seconds(r.ms)}`; const same = (x, y) => x.status === y.status && x.code === y.code && x.message === y.message && Math.abs(x.ms - y.ms) < 1500;
  for (const [k, name] of [['quick', 'a statement of 3 s'], ['slow', 'a statement of 15 s'], ['locked', 'an update of a locked row']]) line(name, same(a[k], b[k]), `${t(a[k])} | ${t(b[k])}`);
  const u = (x) => text({ status: x.status, code: x.error?.code, message: x.error?.message, details: x.error?.details, hint: x.error?.hint });
  for (const [i, name] of ['an update', 'a delete'].entries()) line(`${name} with no filter`, [b.unfiltered[i].koottB, a.unfiltered[i].koottB].every((x) => u(x) === u(a.unfiltered[i].database)), `Supabase's database: ${u(a.unfiltered[i].database)}; koott-b's own refusal on both: ${u(b.unfiltered[i].koottB)}; plain Postgres alone: ${b.unfiltered[i].database.status}`);
  const s = (ms) => (ms === null ? 'not seen' : `seen after ${seconds(ms)}`);
  say(`           a new table, PostgREST not told: ${s(a.alone)} | ${s(b.alone)}`);
  line('a new table, PostgREST told', a.told !== null && b.told !== null, `${s(a.told)} | ${s(b.told)}`); line('a new column, PostgREST told', a.column !== null && b.column !== null, `${s(a.column)} | ${s(b.column)}`);
  line('a therapist change is passed on once', a.listing.rows + (a.listing.calls || 0) === 1 && b.listing.rows + (b.listing.calls || 0) === 1, `waiting rows ${a.listing.rows}, calls ${a.listing.calls} | waiting rows ${b.listing.rows}, calls ${b.listing.calls}`);
  return bad ? 1 : 0;
}

main().then((code) => { process.exitCode = code; }, (e) => { say(`Could not check: ${e.message}`); process.exit(2); });
