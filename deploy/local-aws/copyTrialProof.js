#!/usr/bin/env node
/**
 * Proves scripts/copy-trial/old-side.js (story 10.1) on Supabase's own server, as its login `postgres`, which is no
 * superuser, with the copy into a plain Postgres 17 as on Amazon:
 *
 *   node deploy/local-aws/copyTrialProof.js small|full     about 3 minutes; full with production's numbers of rows
 *
 * Fill, copy, write meanwhile, compare says match, remove, empty leaves nothing, fill again. And on the way each time
 * it has to refuse. Its containers go at the end, pass or fail. Exit 0 when all pass. Not shown: a hosted project.
 */
const { Client } = require('pg');
const pairs = require('./copyPair');
const { readStructure, loadProduction } = require('../../scripts/production-upgrade/structure');
const trial = require('../../scripts/copy-trial/old-side');
const { SIZES } = require('../../scripts/copy-trial/rows');

const size = process.argv[2];
if (!SIZES[size]) { console.error('Usage: node deploy/local-aws/copyTrialProof.js small|full'); process.exit(2); }
const NAME = `koott-copy-trial-${size}`;
const ports = size === 'small' ? { old: 55760, fresh: 55761 } : { old: 55762, fresh: 55763 };
let passed = 0; let failed = 0;
const said = [];
function check(ok, what, detail) {
  if (ok) passed += 1; else failed += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok ? '' : `\n       ${String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 2500)}`}`);
}
const statements = [];
class Heard extends Client { query(sql, ...more) { statements.push(typeof sql === 'string' ? sql : sql?.text || ''); return super.query(sql, ...more); } }

async function prove() {
  const w = await pairs.start({ name: NAME, ports, oldImage: 'supabase', emptyOld: true });
  try {
    const old = async (argv, more = {}) => {
      const lines = [];
      const began = Date.now();
      const code = await trial.run({ argv, env: { KOOTT_ENV: 'local', TRIAL_DATABASE_URL: w.env.OLD_DATABASE_URL }, out: (l) => lines.push(l), Client: Heard, ...more });
      said.push(lines.join('\n'));
      return { code, text: lines.join('\n'), seconds: Math.round((Date.now() - began) / 100) / 10 };
    };
    const copy = (...argv) => w.copy(argv);
    const show = (title, r) => console.log(`     ${title} (exit code ${r.code}${r.seconds ? `, ${r.seconds} s` : ''})\n${r.text.split('\n').map((l) => `       | ${l}`).join('\n')}`);
    const allThere = async () => (await w.old.query(`select (select coalesce(json_agg(nspname order by nspname), '[]') from (select nspname::text from pg_namespace where nspname !~ '^pg_t') s) as schemas,
      (select json_agg(e order by e) from (select extname::text as e from pg_extension) x) as extensions, (select json_agg(r order by r) from (select rolname::text as r from pg_roles) y) as roles,
      (select count(*)::int from pg_replication_slots) as slots, (select json_agg(p order by p) from (select pubname::text as p from pg_publication) z) as publications`)).rows[0];
    const snapshot = async () => JSON.stringify([await allThere(), await readStructure(w.old)]);
    /** What is not as `before` says, a few of it. */
    const unlike = (before, now) => { const lines = (t) => JSON.stringify(JSON.parse(t), null, 1).split('\n'); const [a, b] = [lines(before), lines(now)]; const at = a.findIndex((l, i) => l !== b[i]); return [a.length, b.length, a.slice(at - 3, at + 5), b.slice(at - 3, at + 5)]; };
    const refused = async (what, argv, why) => { const before = await snapshot(); const r = await old(argv); check(r.code === 2 && /^REFUSED: /m.test(r.text) && why.test(r.text) && await snapshot() === before, `refused, and nothing changed: ${what}`, r); };

    const me = await w.open(w.env.OLD_DATABASE_URL);
    const { rows: [who] } = await me.query('select rolname as name, rolsuper as super from pg_roles where rolname = current_user');
    check(who.name === 'postgres' && !who.super, 'signed in as `postgres`, no superuser', who);
    const blank = await snapshot();

    // ── Empty ──────────────────────────────────────────────────────────────────────────────
    let r = await old(['status']);
    show('status of the empty project', r);
    check(r.code === 0 && /^Empty: it can be filled/m.test(r.text), 'status: empty', r);
    await refused('write without the mark', ['write'], /mark that fill leaves/);
    await refused('empty without the mark', ['empty', '--yes'], /mark that fill leaves/);
    await me.query('create table public.somebodys (id int)');
    await refused('fill, with a table that is there already', ['fill'], /table somebodys/);
    await me.query('drop table public.somebodys');
    await me.query("comment on database postgres is 'koott environment: staging'").then(async () => {
      await refused('fill, in a database that says it is staging', ['fill'], /says that it is staging/);
      await me.query('comment on database postgres is null');
    }, (e) => console.log(`     postgres may not comment on the database here (${e.code})`));
    // A project that sorts otherwise than production: first it only says so, and with the word it goes on.
    await me.query("create database other template template0 encoding 'UTF8' locale_provider icu icu_locale 'de-DE'");
    const other = { env: { KOOTT_ENV: 'local', TRIAL_DATABASE_URL: w.env.OLD_DATABASE_URL.replace(/\/postgres$/, '/other') } };
    r = await old(['fill'], other);
    show('fill, where text is sorted by de-DE', r);
    check(r.code === 2 && /REFUSED: .*ICU de-DE.*--other-sort-order/.test(r.text) && /^Empty/m.test((await old(['status'], other)).text), 'refused before anything is written: another sort order, with what to do');
    const there = await w.open(w.superuser.old.replace(/\/postgres$/, '/other'));
    await there.query('create schema extensions; grant all on schema extensions to postgres');
    r = await old(['fill', '--other-sort-order'], other);
    check(r.code === 0 && (await old(['empty', '--yes'], other)).code === 0, 'and with the word it is filled, and emptied', r);
    await there.end();
    await me.query('drop database other');
    check(await snapshot() === blank, 'after all that the project is as it was');

    // ── Fill and copy ──────────────────────────────────────────────────────────────────────
    const fill = ['fill', size];
    statements.length = 0;
    r = await old(fill);
    show('fill', r);
    if (r.code) throw new Error('fill did not end well');
    check(!statements.some((sql) => /session_replication_role|disable trigger|add constraint .* not valid/i.test(sql)), `filled with every link on: ${statements.length} statements, none switches one off`);
    const { rows: [links] } = await w.old.query("select count(*)::int as n, count(*) filter (where convalidated)::int as good from pg_constraint where contype = 'f' and connamespace = 'public'::regnamespace");
    check(links.n === 12 && links.good === 12, 'production\'s 12 links are there and hold', links);
    const production = loadProduction();
    const bare = [];
    for (const t of production.tables) if (!(await w.old.query(`select 1 from public."${t.name}" limit 1`)).rowCount) bare.push(t.name);
    check(!bare.length, `made-up rows in each of the ${production.tables.length} tables`, bare);
    r = await old(['status']);
    show('status of the filled project', r);
    check(r.code === 0 && /streaming changes: WORKS/.test(r.text) && (await allThere()).slots === JSON.parse(blank)[0].slots, 'status: filled, a slot can be made, and none is left', r);
    await refused('fill a second time', fill, /filled already/);

    await w.giveRights();
    r = await copy('start');
    if (r.code) throw new Error(`start: ${r.text}`);
    const writing = old(['write'], { ms: 60000 });
    await pairs.sleep(5000);
    const during = await copy('status');
    const wrote = await writing;
    show('write', wrote);
    check(wrote.code === 0 && !/NOT DONE/.test(wrote.text), 'write: new, changed, deleted rows, a long transaction, updates of many rows, and a transaction given up');
    console.log(`     while it wrote, status said: ${during.text.split('\n').find((l) => !l.startsWith('Looking'))?.slice(0, 160)}`);
    await pairs.until('a healthy copy', async () => (await copy('status')).code === 0, 90000, 1000);
    check(true, 'copy.js status: HEALTHY');
    r = await copy('fill-in');
    check(r.code === 0, 'copy.js fill-in', r);
    r = await copy('compare');
    console.log(`     ${r.text.split('\n').at(-1)}`);
    check(r.code === 0 && /^match/.test(r.text.split('\n').at(-1)), 'copy.js compare: match, after all that was written', r);
    const { rows: [people] } = await w.fresh.query("select count(*)::int as n from public.clients where first_name = 'മീര'");
    check(people.n > 0, 'other writing arrived as it was', people);
    const { rows: [prices] } = await w.fresh.query(`select (select count(*)::int from public.packages where price = 4999.995) as plan, (select count(*)::int from public.doctor_commissions where doctor_commission_individual in (777.77, 833.33)) as list,
      (select count(*)::int from public.clients where phone_number like '+1202555%' and phone_number !~ '^[+]120255501[0-9][0-9]$') as phones`);
    check(prices.plan === 1 && prices.list === 2 && !prices.phones, 'a new plan and both lines of the price list arrived with their prices; no phone outside 555 01xx', prices);

    // ── It keeps its hands off ─────────────────────────────────────────────────────────────
    await refused('empty, while the copy stands', ['empty', '--yes'], /something of a copy still stands/);
    r = await copy('remove');
    check(r.code === 0, 'copy.js remove', r);
    await me.query('create table public.somebodys (id int)');
    await refused('empty, with a table that fill did not make', ['empty', '--yes'], /table somebodys/);
    await refused('write, the same', ['write'], /table somebodys/);
    await me.query('drop table public.somebodys');
    const one = "'00000000-0000-4000-8000-000000000001'";
    await me.query(`insert into public.event_registrations (id, event_slug, name, email, created_at, updated_at) values (${one}, 'x', 'x', 'somebody@example.com', now(), now())`);
    await refused('empty, with an address that could receive mail', ['empty', '--yes'], /1 address\(es\)/);
    await me.query(`delete from public.event_registrations where id = ${one}`);
    await me.query('create view auth_free as select 1 as x; drop view auth_free');
    await me.query('create schema elsewhere; create view elsewhere.v as select id from public.clients');
    await refused('empty, with a schema of somebody\'s', ['empty', '--yes'], /schema elsewhere/);
    await me.query('drop view elsewhere.v; drop schema elsewhere');
    r = await old(['empty']);
    show('empty', r);
    check(r.code === 1 && /Would take away 41 tables/.test(r.text) && /^Filled/m.test((await old(['status'])).text), 'empty alone only shows');

    // ── Nothing stays, and a second round ──────────────────────────────────────────────────
    r = await old(['empty', '--yes']);
    show('empty --yes', r);
    check(r.code === 0 && await snapshot() === blank, 'emptied: schemas, extensions, logins, slots, publications, tables and rights are as before', [r.text, unlike(blank, await snapshot())]);
    r = await old(fill);
    check(r.code === 0, `filled again (${r.seconds} s)`, r);
    r = await old(['write'], { onStop: (stop) => setTimeout(stop, 4000) });
    check(r.code === 0 && r.seconds < 12 && /^Written: [1-9]/m.test(r.text), `write ends properly when it is stopped (${r.seconds} s)`, r);
    check((await old(['empty', '--yes'])).code === 0 && await snapshot() === blank, 'and emptied again');
    const text = said.join('\n');
    const found = [...w.secrets, '@example', '127.0.0.1', 'Made-up note', 'Made-up town', '+1202555'].map((x, i) => (text.includes(x) ? i : -1)).filter((i) => i >= 0);
    check(!found.length, `${said.length} answers hold no password, no address and nothing of a row`, found);
  } finally { await w.close(); }
}

(async () => {
  const began = Date.now();
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { pairs.remove(NAME); process.exit(1); });
  try { await prove(); } catch (err) { check(false, `stopped: ${err.stack}`, said.at(-1)); }
  pairs.remove(NAME);
  console.log(`${failed ? `${failed} FAILED, ` : 'All passed: '}${passed} checks in ${Math.round((Date.now() - began) / 1000)} s`);
  process.exit(failed ? 1 : 0);
})();
