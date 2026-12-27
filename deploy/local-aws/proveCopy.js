#!/usr/bin/env node
/**
 * Proves the copy from the old database into the new one, on two Postgres 17 servers of its own
 * with made-up rows (story 2.1). Each part starts its pair and removes it, pass or fail:
 *
 *   node deploy/local-aws/proveCopy.js main       criteria 1 to 5, 8 and 9, on a small set
 *   node deploy/local-aws/proveCopy.js clashes    criterion 6: every way it stops, with its answer
 *   node deploy/local-aws/proveCopy.js nolog      criterion 6: where and why, exactly, with no log at all
 *   node deploy/local-aws/proveCopy.js lost       criterion 7 with a small limit; restarts, a cut line
 *   node deploy/local-aws/proveCopy.js full       criterion 1 at production's size, with bookings
 *                                                 during the first load, and how long it took
 *   node deploy/local-aws/proveCopy.js pause      criterion 7: ten minutes off. Takes 12 minutes
 *   node deploy/local-aws/proveCopy.js supabase   the old side on Supabase's own server and login
 *
 * Equal means every value of every column of every copied table (scripts/database-copy/compare.js).
 * As on AWS the new server's log is short and the commands do not get it. At each clash the proof itself
 * then has the server write the long form once, and what the commands found must be what stands there.
 * All that the commands print is kept, and at the end searched for passwords and for what rows say.
 * Exit 0 when all pass.
 */
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { Client } = require('pg');
const pairs = require('./copyPair');
const { more, idOf, FULL, SMALL } = require('./madeUpProduction');
const { QUIET, kindOf } = require('./quietTriggers');
const { id } = require('./productionRows');
const { compare } = require('../../scripts/database-copy/compare');
const { TABLES, PRODUCTION_COLUMNS, keyColumn, NAME } = require('../../scripts/database-copy/sides');
const { readStructure } = require('../../scripts/production-upgrade/structure');
const { findOut, standsAt } = require('../../scripts/database-copy/stuck');
const { readLog, troubles, rowOf } = require('../../scripts/database-copy/clash');
const { transactionAt, waitingUpTo, lsnNumber } = require('../../scripts/database-copy/changes');

const { until, sleep } = pairs;
const PORTS = { main: 55471, clashes: 55474, lost: 55477, full: 55480, pause: 55486, supabase: 55489, nolog: 55491 };
let passed = 0;
let failed = 0;
const said = []; // everything a command printed
function check(ok, what, detail) {
  if (ok) passed += 1; else failed += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${!ok && detail !== undefined ? `\n       ${String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 2500)}` : ''}`);
  return ok;
}
const show = (title, text) => console.log(`     ${title}\n${text.split('\n').map((l) => `       | ${l}`).join('\n')}`);

/** The pair, with commands whose words are kept, and helpers. */
async function world(part, more = {}) {
  const at = PORTS[part];
  const pair = await pairs.start({ name: `koott-copy-${part}`, ports: { old: at, fresh: at + 1 }, ...more });
  const run = async (argv, env) => { const r = await pair.copy(argv, env); said.push(r.text); return r; };
  const go = async (argv, env) => { const r = await run(argv, env); if (r.code !== 0) throw new Error(`${argv.join(' ')}: ${r.text}`); return r; };
  const healthy = (ms = 60000) => until('a healthy copy', async () => (await run(['status'])).code === 0, ms, 500);
  const equal = async (what) => {
    const r = await compare(w); // its connections now: a proof may have started a server anew
    const wrong = r.tables.filter((t) => t.missing.length || t.extra.length || t.differ.length);
    const said2 = await run(['compare']);
    return check(r.equal && r.tables.length === TABLES.length && said2.code === 0, `${what}: equal, ${r.tables.reduce((n, t) => n + t.rows[0], 0)} rows, ${r.tables.reduce((n, t) => n + t.rows[0] * t.columns, 0)} values in ${r.tables.length} tables`, [wrong.map((t) => [t.table, t.missing.slice(0, 3), t.extra.slice(0, 3), t.differ.slice(0, 3)]), said2.text]);
  };
  const begin = async () => { await pair.giveRights(); const r = await go(['start']); await healthy(120000); return r; };
  const w = { ...pair, run, go, healthy, equal, begin };
  return w;
}

/**
 * What the commands find without the log is what Postgres itself writes there: the same table, reason,
 * row and position. For that the server writes the long form for a moment.
 */
async function asInLog(w, what) {
  const [old, owner] = [await w.open(w.env.OLD_DATABASE_URL), await w.open(w.env.DATABASE_URL)];
  await w.fresh.query("alter system set log_error_verbosity = 'default'");
  await w.fresh.query('select pg_reload_conf()');
  try {
    const { at, trouble } = await findOut({ old, fresh: owner });
    const written = await until('the long form in the log', async () => troubles(readLog(w.logSetting)).filter((t) => (at ? t.lsn && lsnNumber(t.lsn) === lsnNumber(at.lsn) : t.first)).at(-1), 60000, 500);
    const row = await rowOf(written, written.lsn ? await transactionAt(old, written.lsn) : null, old);
    const inLog = { kind: written.kind, table: written.table, column: written.column, rule: written.rule, columns: written.columns, id: row };
    const wrong = trouble ? Object.entries(inLog).filter(([k, v]) => v !== null && v !== undefined && JSON.stringify(trouble[k]) !== JSON.stringify(v)) : [['nothing found', inLog]];
    check(!wrong.length, `6: ${what}: without the log the same is found as stands in it (${[at ? `position ${at.lsn}` : 'the first load', inLog.kind, inLog.table, inLog.column, inLog.rule].filter(Boolean).join(', ')})`, [wrong, trouble && { ...trouble }]);
  } finally {
    await w.fresh.query("alter system set log_error_verbosity = 'terse'");
    await w.fresh.query('select pg_reload_conf()');
    await Promise.all([old.end(), owner.end()]);
  }
}

/** Bookings as the old system takes them, until told to stop: { made, failed, stop }. */
function bookings(w, { everyMs = 250, from = 500000 } = {}) {
  const state = { made: 0, failed: 0, on: true };
  let client = null;
  const loop = (async () => {
    for (let n = 1; state.on; n += 1) {
      try {
        if (!client) { client = new Client({ connectionString: w.superuser.old, connectionTimeoutMillis: 2000, query_timeout: 5000 }); client.on('error', () => {}); await client.connect(); }
        await book(client, from + n);
        state.made += 1;
      } catch (_) { state.failed += 1; await client?.end().catch(() => {}); client = null; }
      await sleep(everyMs);
    }
    await client?.end().catch(() => {});
  })();
  state.stop = async () => { state.on = false; await loop; return state; };
  return state;
}
/** One booking with its payment, in one transaction. */
async function book(client, n, counts = SMALL) {
  await client.query('begin');
  try {
    await more(client, 'sessions', n, n, counts);
    await more(client, 'payments', n, n, counts, { session_id: `'${idOf('sessions', n)}'::uuid`, status: "'success'" });
    await client.query('commit');
  } catch (err) { await client.query('rollback'); throw err; }
}

const count = async (client, table, where = 'true') => Number((await client.query(`select count(*) as n from ${table} where ${where}`)).rows[0].n);
async function countsOf(client, tables) { const out = {}; for (const t of tables) out[t] = await count(client, `public."${t}"`); return out; }
const added = async (client) => (await client.query(`select (select coalesce(array_agg(pubname::text order by 1), '{}') from pg_publication) as publications,
  (select coalesce(array_agg(slot_name::text order by 1), '{}') from pg_replication_slots) as slots, (select array_agg(rolname::text order by 1) from pg_roles) as logins`)).rows[0];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
/** What status tells the alarm: the seconds the new side is behind, or null when it has no such line. */
const secondsIn = (text) => { const lines = text.split('\n').filter((l) => /copy\.behind/.test(l)); if (lines.length > 1 || (lines.length && lines[0] !== text.split('\n').at(-1))) throw new Error(`not one line at the end: ${text}`); return lines.length ? JSON.parse(lines[0]).seconds : null; };
/** As long as it really was, a moment for the look itself aside. */
const about = (seconds, from, to = Date.now()) => seconds !== null && seconds >= Math.floor((to - from) / 1000) - 16 && seconds <= Math.ceil((to - from) / 1000) + 1;
const refusedBy = (client, sql, params) => client.query(sql, params).then(() => 'taken', (e) => `${e.code} ${e.message}`);

// ── Criteria 1 to 5, 8, 9 ─────────────────────────────────────────────────────────────────────
async function main() {
  const w = await world('main', { rest: PORTS.main + 2 });
  try {
    const { old, fresh, run, go, env } = w;
    const newOnly = (await fresh.query("select relname::text as t from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r' and relname <> all($1) order by 1", [TABLES])).rows.map((r) => r.t);
    const before = { structure: await readStructure(old), added: await added(old), newOnly: await countsOf(fresh, newOnly) };

    // ── the order, and what is refused ─────────────────────────────────────────────────────
    const refusals = async (what, argv, pattern, more) => {
      const r = await run(argv, more);
      const now = await added(old);
      check(r.code !== 0 && pattern.test(r.text) && same(now, before.added) && (await count(fresh, 'pg_subscription')) === 0, `9: ${what}`, [r, now]);
    };
    await refusals('start is refused until the new server\'s admin gave the right to make a subscription', ['start'], /may not make a subscription\. The new server's admin runs once: node scripts\/database-copy\/rights\.js/);
    await fresh.query('grant pg_create_subscription to koott_owner');
    await refusals('and until it gave the right to ask how far the copy has come', ['start'], /may not ask how far the new side has come.*rights\.js/);
    await w.giveRights();
    await refusals('start is refused without the fresh database for check.js', ['start'], /FRESH_DATABASE_URL is not set/, { FRESH_DATABASE_URL: '' });
    await w.step('rules', env.DATABASE_URL, ['--on']);
    await refusals('start is refused while the five rules are on', ['start'], /rule\(s\) that a production row may break are on/);
    await w.step('rules', env.DATABASE_URL, ['--off']);
    await fresh.query("delete from public.expense_categories where name = 'Razorpay fees'");
    await fresh.query("update public.schema_migrations set file_name = '0068_x.sql' where file_name like '0068%'");
    await refusals('start is refused while a migration is missing', ['start'], /does not have every migration/);
    await fresh.query("update public.schema_migrations set file_name = '0068_psychologists_shown_on_site.sql' where file_name = '0068_x.sql'");
    await fresh.query('grant select on public.clients to public');
    await refusals('start is refused while check.js does not pass', ['start'], /check\.js does not pass/);
    await fresh.query('revoke select on public.clients from public');
    const timeWas = (await old.query('select scheduled_time as t from public.sessions where id = $1', [idOf('sessions', 1)])).rows[0].t;
    await old.query("update public.sessions set scheduled_time = 'evening' where id = $1", [idOf('sessions', 1)]);
    await refusals('start is refused while the old side holds a time that would lose something, named by id', ['start'], new RegExp(`some times of the old database would lose something`));
    check(said.at(-1).includes(idOf('sessions', 1)) && !said.at(-1).includes('evening'), '9: that refusal names the row and not what it says', said.at(-1));
    await old.query('update public.sessions set scheduled_time = $1 where id = $2', [timeWas, idOf('sessions', 1)]);
    await old.query('alter table public.clients add column nickname text');
    await refusals('start is refused when the old side has a column production.json does not know', ['start'], /clients is not as .*production\.json says: nickname/);
    await old.query('alter table public.clients drop column nickname');
    await fresh.query("insert into public.income_sources (name) values ('Made up')");
    await refusals('start is refused when a copied table of the new side holds a row', ['start'], /already holds rows in 1 table\(s\): income_sources/);
    await fresh.query("delete from public.income_sources where name = 'Made up'");

    await old.query('grant insert on public.income_sources to public');
    await refusals('1: a login that could also write in a copied table is refused', ['start'], /login koott_copy may write in income_sources\. It must only read/);
    await old.query('revoke insert on public.income_sources from public');

    // The login row security hides rows from: made before, without the right to pass it.
    const admin = await w.open(env.OLD_DATABASE_URL);
    await admin.query(`create role ${NAME} login replication`);
    before.added = await added(old);
    await refusals('1: a login that row security hides rows from is refused before the copy starts', ['start'], /row security hides the rows of \w+ from the login koott_copy/);
    show('a login that row security hides rows from:', said.at(-1));
    check(same(await countsOf(fresh, TABLES), Object.fromEntries(TABLES.map((t) => [t, 0]))) && (await fresh.query("select count(*)::int as n from pg_trigger where tgname = 'copy_refuses_writes' and tgenabled = 'O'")).rows[0].n === 0, '1: and nothing was begun: no row, no slot, no subscription, writes not closed');
    const asCopy = await w.open(w.superuser.old.replace(/\/\/[^@]+@/, `//${NAME}:${new URL(env.COPY_LOGIN_URL).password}@`));
    await asCopy.query('set row_security = on');
    check((await count(asCopy, 'public.users')) === 0, '1: read the ordinary way, that login sees no user and gets no error, which is why it is refused');
    await asCopy.end();
    await old.query(`drop owned by ${NAME}; drop role ${NAME}`);
    await old.query(`create role ${NAME} login replication bypassrls`);
    before.added = await added(old);
    await refusals('start is refused when somebody else made a login of that name', ['start'], /login koott_copy is there already, and this login may not change it/);
    await old.query(`drop role ${NAME}`);
    before.added = await added(old);

    // Production, or an address nobody named, before anything connects.
    let connected = 0;
    class Never { constructor() { connected += 1; } on() {} connect() { throw new Error('connected'); } end() { return Promise.resolve(); } }
    const { COMMANDS } = require('../../scripts/database-copy/copy');
    const copy = require('../../scripts/database-copy/copy');
    const missed = [];
    const productionHost = 'db.madeupprodref.supabase.co';
    const at = (database) => `postgresql://a:b@${productionHost}:5432/${database}`;
    for (const name of Object.keys(COMMANDS)) {
      const extra = COMMANDS[name].words === 2 ? ['users', idOf('users', 1)] : name === 'add-column' ? ['clients.nickname'] : [];
      for (const [how, change, pattern] of [
        ['KOOTT_ENV=production', { KOOTT_ENV: 'production' }, /KOOTT_ENV is production.*--allow-production/],
        ['a production address', { KOOTT_ENV: '', NODE_ENV: 'development', PRODUCTION_SUPABASE_REFS: 'madeupprodref', DATABASE_URL: at('postgres'), OLD_DATABASE_URL: at('other') }, /production Supabase project/],
        ['a production address called local', { PRODUCTION_SUPABASE_REFS: 'madeupprodref', DATABASE_URL: at('postgres') }, /KOOTT_ENV does not say production/],
        ['no address', { DATABASE_URL: '' }, /DATABASE_URL is not set/],
      ]) {
        const lines = [];
        const code = await copy.run({ argv: [name, ...extra], env: { ...env, ...change }, Client: Never, out: (l) => lines.push(l) });
        if (code === 0 || !pattern.test(lines.join('\n'))) missed.push(`${name}, ${how}: ${lines.join(' ')}`);
        said.push(lines.join('\n'));
      }
    }
    check(!missed.length && connected === 0, `9: all ${Object.keys(COMMANDS).length} commands refuse production without the approval, a production address, and no address, before they connect`, missed.join('\n'));

    // A long booking on the old side: the slot waits for it, and must not come into being when nobody waits any more.
    const slow = await w.open(env.OLD_DATABASE_URL);
    await slow.query('begin');
    await slow.query('update public.sessions set notes = notes where id = $1', [idOf('sessions', 3)]);
    const waited = [];
    const gaveUp = await copy.run({ argv: ['start'], env, out: (l) => waited.push(l), slotMs: 3000 });
    said.push(waited.join('\n'));
    await slow.query('commit');
    await sleep(3000);
    check(gaveUp === 1 && /long transaction on the old side did not end within 3 seconds/.test(waited.join('\n')) && (await count(old, 'pg_replication_slots')) === 0, '9: start gives up in time when a long transaction holds the slot, and no slot comes into being after it', waited);
    const partly = await run(['status']);
    check(partly.code === 1 && /PARTLY THERE/.test(partly.text), '9: status names what that left', partly.text);
    await go(['remove']);
    check(same(await added(old), before.added), '9: and remove takes it away');

    // Both servers write every statement and its values into their logs from here on. ending() looks for passwords there.
    for (const c of [old, fresh]) for (const sql of ["alter system set log_statement = 'all'", 'alter system set log_min_duration_statement = 0', 'select pg_reload_conf()']) await c.query(sql);
    await sleep(1000);

    // ── the start, with stand-ins for everything that could be set off ─────────────────────
    await fresh.query("insert into public.internal_webhooks (name, url, secret) values ('listing_changed', 'http://127.0.0.1:9/made-up', 'made-up') on conflict do nothing");
    before.newOnly = await countsOf(fresh, newOnly);
    const started = Date.now();
    const first = await go(['start']);
    await w.healthy();
    show('start:', first.text);
    console.log(`     the first load of ${w.rows} rows took at most ${((Date.now() - started) / 1000).toFixed(1)} s`);
    await w.equal('1: after the first load');
    const again = await run(['start']);
    check(again.code === 0 && /already there and running. Nothing was changed/.test(again.text), '9: a second start does no harm', again.text);

    // ── 2: the old side ────────────────────────────────────────────────────────────────────
    const now = await added(old);
    const plus = Object.fromEntries(Object.keys(now).map((k) => [k, now[k].filter((x) => !before.added[k].includes(x))]));
    check(same(plus, { publications: [NAME], slots: [NAME], logins: [NAME] }), '2: the only additions on the old side are one publication, one slot and one login', plus);
    const copyLogin = await w.open(w.superuser.old.replace(/\/\/[^@]+@/, `//${NAME}:${new URL(env.COPY_LOGIN_URL).password}@`));
    const { rows: [right] } = await copyLogin.query('select rolsuper, rolreplication, rolbypassrls, rolcreaterole, rolcreatedb from pg_roles where rolname = current_user');
    const tried = [await refusedBy(copyLogin, 'update public.users set email = email'), await refusedBy(copyLogin, "insert into public.income_sources (name) values ('x')"), await refusedBy(copyLogin, 'delete from public.sessions'), await refusedBy(copyLogin, 'truncate public.sessions'), await refusedBy(copyLogin, 'create table public.mine (a int)'), await refusedBy(copyLogin, 'select * from public.slot_locks')];
    check((await count(copyLogin, 'public.users')) === (await count(old, 'public.users')) && same(right, { rolsuper: false, rolreplication: true, rolbypassrls: true, rolcreaterole: false, rolcreatedb: false }) && tried.every((t) => t.startsWith('42501')), '2: the login reads every row past row security, streams, and may not write, make a table or read a table that is not copied', [right, tried]);
    const { rows: walkers } = await fresh.query("select subconninfo ~ 'row_security=off' as raises, subowner::regrole::text as owner, (select rolsuper from pg_roles where oid = subowner) as super, subpasswordrequired as password from pg_subscription");
    check(walkers.length === 1 && walkers[0].raises && walkers[0].owner === 'koott_owner' && !walkers[0].super && walkers[0].password, '2: the new side connects with row security set to raise an error, as koott_owner, no superuser', walkers);
    await copyLogin.end();
    const byCopy = await run(['status'], { OLD_DATABASE_URL: env.OLD_DATABASE_URL.replace(/\/\/[^@]+@/, `//${NAME}:${new URL(env.COPY_LOGIN_URL).password}@`) });
    check(byCopy.code === 0 && /HEALTHY/.test(byCopy.text), '9: status needs no more on the old side than the copy\'s own login', byCopy.text);
    check(secondsIn(byCopy.text) === 0, 'alarm: healthy is 0 seconds behind, in one line at the end', byCopy.text);
    // Connected and slow: the copy itself holds the slot, so nobody can look how old its first change is.
    const holds = await w.open(w.superuser.fresh);
    await holds.query('begin; lock table public.income_sources in access exclusive mode');
    await old.query("insert into public.income_sources (name) values ('Made up, slow')");
    const lagging = [];
    await sleep(2000);
    const code3 = await copy.run({ argv: ['status'], env, out: (l) => lagging.push(l), waitMs: 1000 });
    await holds.query('rollback');
    await holds.end();
    check(code3 === 3 && /^BEHIND/m.test(lagging.join('\n')) && secondsIn(lagging.join('\n')) === null, 'alarm: behind while the copy is at work, there is no line rather than a guess', lagging.join('\n'));
    await w.healthy();
    check(secondsIn((await run(['status'])).text) === 0, 'alarm: and 0 again when it has arrived', said.at(-1));

    // ── 1, 3: later changes ────────────────────────────────────────────────────────────────
    const t0 = Date.now();
    await old.query("update public.users set email = 'changed@example.invalid' where id = $1", [idOf('users', 5)]);
    await until('one change', async () => count(fresh, 'public.users', "email = 'changed@example.invalid'"), 10000, 20);
    check(Date.now() - t0 < 10000, `1: a change appears on the new side after ${Date.now() - t0} ms`);
    await fresh.query('begin');
    await fresh.query('set local session_replication_role = replica');
    await fresh.query("update public.clients set gender = 'Other', emergency_contact = 'made-up-new' where id = $1", [idOf('clients', 7)]);
    await fresh.query('commit');
    await old.query("update public.clients set location = 'Another town' where id = $1", [idOf('clients', 7)]);
    await until('the client', async () => count(fresh, 'public.clients', "location = 'Another town'"), 10000);
    check((await fresh.query('select gender, emergency_contact as p from public.clients where id = $1', [idOf('clients', 7)])).rows[0].p === 'made-up-new', '3: a later change from the old side leaves the columns only the new side has as they were');
    for (let n = 1001; n <= 1010; n += 1) await book(old, n);
    await old.query('delete from public.payments where session_id = $1', [idOf('sessions', 1003)]);
    await old.query('delete from public.sessions where id = $1', [idOf('sessions', 1003)]);
    await old.query('truncate public.security_logs');
    await w.healthy();
    await w.equal('1 and 3: after changes, deletes and a table emptied in one go');
    check((await count(fresh, 'public.security_logs')) === 0, '3: a table that is emptied on the old side is emptied on the new one, when nothing points at it');
    const { rows: sent } = await old.query('select tablename::text as t, cardinality(attnames) as n, rowfilter from pg_publication_tables order by 1');
    check(sent.length === TABLES.length && sent.every((s) => TABLES.includes(s.t) && s.rowfilter === null && s.n === PRODUCTION_COLUMNS[s.t].length), `3: exactly the ${TABLES.length} agreed tables are sent, whole, with all their columns`, sent);
    check(same(await countsOf(fresh, newOnly), before.newOnly), `3: no row came or went in the ${newOnly.length} tables only the new side fills`);

    await triggers(w);
    await fillIn(w, newOnly, before);
    await writes(w);

    // ── 8: the switch ──────────────────────────────────────────────────────────────────────
    const running = await run(['open']);
    check(running.code === 1 && /copy is running/.test(running.text), '8: writes are not opened while the copy runs', running.text);
    await go(['stop']);
    check((await run(['stop'])).code === 0 && /stopped already/.test(said.at(-1)), '9: a second stop does no harm', said.at(-1));
    const held = await run(['status']);
    check(held.code === 1 && /STOPPED by hand/.test(held.text) && /The old side holds \d+ (KB|MB) of changes/.test(held.text), '7: a stopped copy is reported, with how much the old side holds', held.text);
    check(secondsIn(held.text) === 0, 'alarm: stopped, but nothing came since on the old side: 0, as in a quiet night', held.text);
    await book(old, 1020);
    const waitsFrom = Date.now();
    await sleep(3000);
    const [three, later] = [await run(['status']), (await sleep(3000), await run(['status']))];
    check(secondsIn(three.text) >= 3 && secondsIn(later.text) >= secondsIn(three.text) + 3 && about(secondsIn(later.text), waitsFrom), 'alarm: stopped by hand with a booking waiting, it grows by the clock', [three.text, later.text]);
    const hour = [];
    const code4 = await copy.run({ argv: ['status'], env, out: (l) => hour.push(l), limit: { bytes: 1024 ** 3, minutes: 0 } });
    said.push(hour.join('\n'));
    check(code4 === 4 && /ACT NOW\. The oldest change has waited 0 minutes/.test(said.at(-1)) && /copy\.js remove --leave=all/.test(said.at(-1)), '7: with changes that wait longer than agreed, status has a code of its own and names the command that frees the disk', said.at(-1));
    // Two sessions in one slot, which the rules do not allow: staff cancel one, in the old system.
    await old.query("update public.sessions set status = 'cancelled' where id = $1", [id('sessions', 7)]);
    const closed = async (what, pattern, more = []) => { const r = await run(['open', ...more]); return check(r.code === 1 && pattern.test(r.text) && (await count(fresh, 'pg_trigger', "tgname = 'copy_refuses_writes' and tgenabled = 'O'")) === TABLES.length, `8: writes are not opened ${what}`, r.text); };
    await closed('while the five rules are off, nor before the two sides were compared; both are named', /the last comparison was before the copy was stopped.*5 rule\(s\) are still off/);
    show('open, too early:', said.at(-1));
    await fresh.query("delete from production_upgrade.copy_notes where what = 'compared'");
    await closed('without any comparison', /the two sides were not compared to the end/);
    check((await run(['compare', 'sessions'])).code === 2 && /still wait for it/.test(said.at(-1)), '8: a booking that came after the stop is seen by the comparison, as one that still waits', said.at(-1));
    await closed('when only one table was compared', /the two sides were not compared to the end/);
    check((await run(['compare'])).code === 2, '8: and by the one of every table', said.at(-1));
    await closed('after a comparison that did not say match', /the last comparison did not say match/);
    await go(['resume']);
    check((await run(['resume'])).code === 0 && /running already/.test(said.at(-1)), '9: a second resume does no harm', said.at(-1));
    await w.healthy();
    await w.equal('7: stopped by hand and gone on');
    await go(['stop']);
    await go(['fill-in', '--last']);
    check((await count(fresh, 'public.conversations c', 'last_message_at is distinct from (select max(created_at) from public.messages m where m.conversation_id = c.id)')) === 0 && (await count(fresh, 'public.payments', 'payment_channel is null')) === 0, '5: --last gives the open payments their channel and conversations their last message');
    await w.equal('8: after the last stop');
    const ruled = await w.step('rules', env.DATABASE_URL, ['--on']);
    check(ruled.code === 0 && /Razorpay fees/.test(ruled.text), '8: the rules go on while the new side is still closed to other writes', ruled.text);
    const again8 = await run(['compare']);
    check(again8.code === 0 && /expense_categories: the row \S+ is only on the new side, as it should be/.test(again8.text), '8: the category that rules.js adds does not count as a difference afterwards', again8.text);
    await fresh.query("insert into production_upgrade.skipped_rows (lsn, table_name, row_id, does, approved_by) values ('0/1', 'users', $1, 'changed', 'AB')", [idOf('users', 3)]);
    await closed('while a skipped row is not repaired', /1 skipped row\(s\) are not repaired, such as users/);
    check((await run(['compare'])).code === 1 && /do not count as equal/.test(said.at(-1)) && !/\bmatch\b/.test(said.at(-1)), '6: compare does not say match while a skipped row is open, although every row is the same', said.at(-1));
    await fresh.query('update production_upgrade.skipped_rows set repaired_at = now()');
    await go(['compare']);
    // A number used far ahead of its counter, as a load leaves it.
    await fresh.query("insert into public.listing_changes (id, table_name, op) overriding system value values (5000, 'made up', 'UPDATE')");
    // The order at the switch: the old side closed, the last changes here, compared, open. Each step left out is noticed.
    const slots = () => count(old, 'pg_replication_slots', `slot_name = '${NAME}'`);
    await closed('while the old side still takes writes, although the last comparison said match', /Missing: \(1\) the old side still takes writes [^;]*\. ANSWERS\.md, 14/);
    await book(old, 1021);
    const late21 = `2 row\\(s\\) of the old side changed after the copy was stopped and are not here: (payments|sessions) .*${idOf('sessions', 1021)}`;
    await closed('when a booking came in the gap after the last comparison; it is named', new RegExp(`\\(1\\) the old side still takes writes .*\\(2\\) ${late21}`));
    show('open, the old side not closed and one booking too late:', said.at(-1));
    const early = await run(['remove']);
    check(early.code === 1 && /2 row\(s\) changed on the old side and never reached the new one/.test(early.text) && early.text.includes(idOf('payments', 1021)) && (await slots()) === 1 && (await count(fresh, 'pg_subscription')) === 1, '8: nor does remove throw the list of them away', early.text);
    show('remove, with changes that wait:', early.text);
    // Closed, as story 2.3 may do it. `old` is a session from before.
    const [oldDb, boss] = [new URL(env.OLD_DATABASE_URL).pathname.slice(1), await w.open(w.superuser.old)];
    await boss.query(`alter database ${oldDb} set default_transaction_read_only = on`);
    const client = await w.open(env.OLD_DATABASE_URL);
    const tooLate = await book(client, 1023).then(() => 'taken', (err) => err.code);
    await client.end();
    check(tooLate === '25006' && (await count(old, 'public.sessions', `id = '${idOf('sessions', 1023)}'`)) === 0, '8: a booking tried after the old side is closed fails there, so it is not lost', tooLate);
    await boss.query("create role made_up_shop login; alter role made_up_shop set default_transaction_read_only = off");
    await closed('while one login of the old side may still write; it is named', /still takes writes \(the login\(s\) made_up_shop may write/);
    await boss.query('drop role made_up_shop');
    await closed('when the old side is closed but the booking of the gap is not here', new RegExp(`Missing: \\(1\\) ${late21}`));
    await go(['resume']);
    await w.healthy();
    await go(['stop']);
    await w.equal('8: the old side closed, the last changes here, stopped again');
    await go(['compare']);
    await book(old, 1024);
    await closed('when a session from before the closing still wrote something', new RegExp(`Missing: \\(1\\) 2 row\\(s\\) .*${idOf('sessions', 1024)}`));
    await go(['resume']);
    await w.healthy();
    await go(['stop']);
    await go(['compare']);
    const handover = async () => { const r = await askApi(w, 'GET', 'old_system_handover?select=opened_at,razorpay_held'); if (r.status !== 200) throw new Error(`old_system_handover: ${JSON.stringify(r)}`); return r.body[0] || null; };
    check((await handover()) === null && (await run(['razorpay-holds', '100', '--by=AB'])).code === 1 && /have not been opened/.test(said.at(-1)), '5: until the switch koott-b is told no moment, and no amount is taken for one', said.at(-1));
    for (const wrong of [['--razorpay-holds=1,000', '--by=AB'], ['--razorpay-holds=1000'], ['--razorpay-holds=', '--by=AB']]) await closed(`with an amount that is not one, or without initials (${wrong[0]})`, /digits only|say who decides/, wrong);
    const opened = await go(['open']);
    show('open:', opened.text);
    const clock = Number((await fresh.query('select extract(epoch from clock_timestamp()) * 1000 as t')).rows[0].t);
    const first1 = await handover();
    check(clock - Date.parse(first1.opened_at) >= 0 && clock - Date.parse(first1.opened_at) < 60000 && first1.razorpay_held === null, '5: from open on koott-b can read when it was', first1);
    check(/Open: 37 tables/.test(opened.text) && /MISSING: what Razorpay held for Koott at \d{4}-\d\d-\d\d \d\d:\d\d \(India\).*copy\.js razorpay-holds <rupees>/.test(opened.text), '5: open does not fail without the amount Razorpay held, and says plainly that it is missing', opened.text);
    check(/moved on \([^)]*listing_changes/.test(opened.text), '8: a number counter that was behind the numbers used is moved on', opened.text);
    const write = await askApi(w, 'PATCH', 'old_system_handover?only_row=eq.true', { razorpay_held: 1 });
    check([401, 403].includes(write.status) && (await handover()).razorpay_held === null, '5: koott-b reads that table and cannot write it', write);
    // Koott goes back to the old system after the site sold something.
    const sell = () => askApi(w, 'POST', 'client_packages', { client_id: idOf('clients', 9), package_id: idOf('packages', 1), remaining_sessions: 2, status: 'active' });
    const sold = (await sell()).body[0].id;
    await go(['close']);
    check((await handover()).opened_at === first1.opened_at, '5: close alone leaves the moment');
    const asked = await run(['resume', '--old-system-leads-again']);
    show('going back:', asked.text);
    check(asked.code === 1 && asked.text.includes(`client_packages: 1 row(s) only on the new side: ${sold}`) && /WOULD BE LOST: 1 row\(s\) only the new side has, and what differs in 0\./.test(asked.text) && (await handover()).opened_at === first1.opened_at && (await count(old, 'pg_replication_slots', "slot_name = 'koott_copy' and active")) === 0, '8: going back says first what would be lost, by table, id and count, and does nothing yet', asked.text);
    const wentBack = await go(['resume', '--old-system-leads-again', '--yes']);
    check(/The old system leads again\. Forgotten: the site was opened on \d{4}-\d\d-\d\d \d\d:\d\d \(India\), and what Razorpay held then was not written down/.test(wentBack.text) && (await handover()) === null, '8: with --yes the copy goes on, and the moment is printed and forgotten', wentBack.text);
    await w.healthy();
    await go(['stop']);
    await fresh.query(`begin; set local session_replication_role = replica; update public.client_packages set purchased_at = '2026-12-01 10:00+00', psychologist_id = '${idOf('psychologists', 7)}' where id = '${sold}'; commit`);
    await go(['fill-in', '--last']);
    check((await count(fresh, 'public.client_packages', `id = '${sold}' and purchased_at = '2026-12-01 10:00+00' and psychologist_id = '${idOf('psychologists', 7)}'`)) === 1, '5: and a day and a therapist it wrote are never replaced');
    await go(['take-out', 'client_packages', sold, '--yes', '--by=AB']);
    await go(['compare']);
    const reopened = await go(['open', '--razorpay-holds=41250.50', '--by=AB']);
    const moment = await handover();
    check(moment.opened_at > first1.opened_at && Number(moment.razorpay_held) === 41250.5 && /Razorpay held 41250\.50 rupees at/.test(reopened.text), '5: opened again, there is a new one, with the amount given at once', [moment, reopened.text]);
    check((await run(['open'])).code === 0 && /open already.*The old side was not looked at.*back\.js compare/.test(said.at(-1)) && same(await handover(), moment), '8: one command opens the writes again; a second run does no harm, nor moves the moment, and names the command that looks at the old side', said.at(-1));
    await go(['razorpay-holds', '41000', '--by=CD']);
    const { rows: [who] } = await fresh.query('select razorpay_held::text as held, razorpay_held_by as by, razorpay_held_at > opened_at as later from public.old_system_handover');
    check(/before, 41250\.50 was written down/.test(said.at(-1)) && same(who, { held: '41000.00', by: 'CD', later: true }) && (await handover()).opened_at === moment.opened_at, '5: the amount can be corrected; who and when are kept, the moment stays', [who, said.at(-1)]);
    check((await run(['razorpay-holds', '12.345', '--by=CD'])).code === 1 && (await run(['razorpay-holds', '5'])).code === 1 && Number((await handover()).razorpay_held) === 41000, '5: what is no amount, or has no name to it, changes nothing', said.at(-1));
    await numbers(w);
    const ask = await askApi(w, 'PATCH', `clients?id=eq.${idOf('clients', 9)}`, { location: 'After the switch' });
    check(ask.status === 200 || ask.status === 204, '8: and the API may write again', ask);
    // koott-b leaves the day out in two places and counts on the default.
    const bought = await askApi(w, 'POST', 'client_packages', { client_id: idOf('clients', 9), package_id: idOf('packages', 1), remaining_sessions: 2, status: 'active' });
    const its = bought.body?.[0] || {};
    check(bought.status === 201 && Math.abs(Date.now() - Date.parse(its.purchased_at)) < 60000, '5: a purchase koott-b writes itself has now as its day', bought);
    // 0071: the same change that dropped nothing when it was copied.
    const pair = idOf('sessions', 5001);
    const unpaid = () => count(fresh, 'public.commission_history', `session_id = '${pair}'`);
    const had = await unpaid();
    const couple = await askApi(w, 'PATCH', `sessions?id=eq.${pair}`, { session_count: 6 });
    check(had === 1 && couple.status === 200 && (await unpaid()) === 0, '4: once the new system leads, a session that becomes another couple package does drop the old unpaid amount', [had, couple]);
    const month = await askApi(w, 'POST', 'monthly_finance_dashboard', { year: 2031, month: 1 });
    check(month.status === 201 && Number(month.body[0].refund_total) === 0 && month.body[0].refund_total !== null, '5: a month koott-b writes itself has 0 as its refunds until it says otherwise', month);
    // A booking of the site, and every command that could undo it: with the tables open, and closed for a while.
    const booked = await askApi(w, 'POST', 'sessions', { client_id: idOf('clients', 9), psychologist_id: idOf('psychologists', 7), scheduled_date: '2031-01-06', scheduled_time: '10:00', status: 'booked', price: 1000 });
    const paid = await askApi(w, 'POST', 'payments', { client_id: idOf('clients', 9), psychologist_id: idOf('psychologists', 7), session_id: booked.body?.[0]?.id, amount: 1000, status: 'success', transaction_id: 'made-up-after-open' });
    check(booked.status === 201 && paid.status === 201, '8: the site takes a booking and its payment after open', [booked, paid]);
    const site = [booked.body[0].id, paid.body[0].id];
    const undoes = [['start'], ['resume'], ['again'], ['again', '--yes'], ['skip'], ['skip', '--yes=0/1', '--by=AB'], ['repair'], ['repair', 'sessions', site[0]], ['repair', 'sessions', '*', '--yes', '--by=AB'], ['take-out', 'sessions', site[0], '--yes', '--by=AB'], ['fill-in'], ['fill-in', '--last'], ['resume', '--yes'], ['start', '--yes']];
    const guarded = async (when) => {
      const was = await fingerprint(fresh);
      const bad = [];
      for (const argv of undoes) { const r = await run(argv); if (r.code !== 1 || !/the site was opened on .* \(India\).*Nothing was changed/.test(r.text)) bad.push([argv, r.text]); }
      check(!bad.length, `8: ${when}, start, resume, again, skip, repair, take-out and fill-in are refused`, bad);
      check(same(await fingerprint(fresh), was) && (await count(fresh, 'public.sessions', `id = '${site[0]}'`)) === 1 && (await count(fresh, 'public.payments', `id = '${site[1]}'`)) === 1 && same(await handover(), { opened_at: moment.opened_at, razorpay_held: 41000 }), `8: ${when}, the site's booking and every other row are what they were`);
      const tells = await run(['status']);
      check(tells.code === 1 && /^OPENED\. The site was opened on/m.test(tells.text) && /Answer: 15 /.test(tells.text) && !/STOPPED|Answer: (9|12) /.test(tells.text), `8: ${when}, status says so and names answer 15 only`, tells.text);
      check(secondsIn(tells.text) === null, `alarm: ${when}, there is no line any more`, tells.text);
      const compared = await run(['compare', 'sessions']);
      check(compared.code === 1 && /Do not repair/.test(compared.text) && !/copy\.js repair/.test(compared.text), `8: ${when}, compare does not send anybody to repair`, compared.text);
    };
    await guarded('open');
    const refusedOpen = await run(['resume', '--old-system-leads-again', '--yes']);
    check(refusedOpen.code === 1 && /open to other writes/.test(refusedOpen.text) && (await handover()) !== null, '8: nor does the copy go on over tables others may write in, also when going back', refusedOpen.text);
    // Again one reported late, now after open: only remove can still tell.
    await book(old, 1022);
    const after = await run(['remove']);
    check(after.code === 1 && /2 row\(s\) changed on the old side/.test(after.text) && after.text.includes(idOf('sessions', 1022)) && (await slots()) === 1, '8: a booking on the old side after open is named by remove, which removes nothing', after.text);
    check((await run(['remove', '--leave=1'])).code === 1 && (await slots()) === 1, '8: nor when fewer are given up than there are', said.at(-1));
    await go(['close']);
    await guarded('closed for a while');

    // ── 2: removed ─────────────────────────────────────────────────────────────────────────
    const rowsBefore = await fingerprint(old);
    await go(['remove', '--leave=all']);
    show('remove:', said.at(-1));
    check(/GIVEN UP\. The site was opened, so these can be bookings and payments that nobody has entered in the new system: 2 row\(s\): /.test(said.at(-1)) && said.at(-1).includes(idOf('sessions', 1022)) && /its tables stay closed to other writes/.test(said.at(-1)), '8: given up after the switch with --leave=all, they are named, and what they can be', said.at(-1));
    check((await run(['remove'])).code === 0, '9: a second remove does no harm', said.at(-1));
    // Closed for a while after the switch: the site gets its tables back with what it wrote, whatever the old side has.
    const [late, theirSession] = [await run(['open']), idOf('sessions', 1022)];
    check(late.code === 1 && late.text.includes(`sessions ${theirSession}`) && late.text.includes(`payments ${idOf('payments', 1022)}`) && /this database is not opened again: the old side is not what it was/.test(late.text) && (await run(['open', '--looked-at=1', '--by=AB'])).code === 1, '8: closed for a while, it does not open over a booking only the old side has, and names it, with its payment', late.text);
    const lookedAt = (r) => /--looked-at=\d+/.exec(r.text)?.[0] || '';
    const reback = await run(['open', lookedAt(late), '--by=AB']);
    check(reback.code === 0 && /Open: 37 tables/.test(reback.text) && /It was open before, since .* What the site wrote since then stays/.test(reback.text) && /because a person looked at them/.test(reback.text) && same((await handover()).opened_at, moment.opened_at) && (await count(fresh, 'public.client_packages', `id = '${its.id}'`)) === 1 && (await count(fresh, 'public.sessions', `id = '${site[0]}'`)) === 1, '8: a site closed for a while gets its tables back, and the first moment stays', reback.text);
    check((await run(['remove'])).code === 0 && /its tables are open to other writes, as before/.test(said.at(-1)) && !/stay closed/.test(said.at(-1)), '8: when the site has the tables, remove does not call them closed', said.at(-1));
    check(same(await added(old), before.added), '2: removed, nothing of the copy is left on the old side: no publication, no slot, no login');
    check(same(await readStructure(old), before.structure), '2: its tables, columns, rules, triggers and rights are what they were');
    check(same(await fingerprint(old), rowsBefore), '2: and its rows are the same');
    const LOUD = /PERSONAL DATA: the table production_upgrade\.taken_out is still there, with \d+ whole row\(s\).*drop table if exists production_upgrade\.taken_out;/;
    const [byRemove, byStatus] = [said.at(-1), await run(['status'])];
    check(LOUD.test(byRemove) && byStatus.code === 1 && LOUD.test(byStatus.text) && (await count(fresh, 'production_upgrade.taken_out')) > 0, '8: after the switch remove and status say that the rows kept aside hold personal data, and drop nothing', byStatus.text);
    await fresh.query('drop table if exists production_upgrade.taken_out');
    const [then, quietNow] = [await run(['remove']), await run(['status'])];
    check(then.code === 0 && quietNow.code === 0 && ![then.text, quietNow.text].some((x) => /PERSONAL DATA/.test(x)), '8: once somebody dropped them, neither says so any more', [then.text, quietNow.text]);
    // Cleaning up: the copy's own schema goes, the moment and the amount stay.
    await fresh.query('drop schema production_upgrade cascade');
    const kept81 = await handover();
    await go(['close']);
    const blind = await run(['open']);
    check(blind.code === 1 && blind.text.includes(theirSession), '8: without the notes too the rows tell: the old system\'s booking is named', blind.text);
    check(kept81.opened_at === moment.opened_at && Number(kept81.razorpay_held) === 41000 && (await run(['open', lookedAt(blind), '--by=AB'])).code === 0, '5: with the schema production_upgrade dropped, koott-b still reads both, and close and open still work', said.at(-1));
    await boss.query(`alter database ${oldDb} reset default_transaction_read_only`);
    const none = await run(['status']);
    check(none.code === 0 && /NO COPY/.test(none.text), '9: status says there is no copy', none.text);
    check(secondsIn(none.text) === null, 'alarm: without a copy there is no line', none.text);
  } finally { await ending(w); }
}
const fingerprint = async (client) => { const out = {}; for (const t of TABLES) out[t] = (await client.query(`select count(*)::int as n, md5(string_agg(md5(t::text), '' order by "${keyColumn(t)}")) as f from public."${t}" t`)).rows[0]; return out; };

async function askApi(w, method, target, body) {
  const res = await fetch(`${w.api.url}/${target}`, { method, body: body && JSON.stringify(body), signal: AbortSignal.timeout(10000), headers: { authorization: `Bearer ${w.api.key}`, prefer: 'return=representation', ...(body && { 'content-type': 'application/json' }) } });
  return { status: res.status, body: await res.json().catch(() => null) };
}

/** 8: a table with a number counter gives numbers not used before. */
async function numbers(w) {
  const { rows } = await w.fresh.query(`select c.relname::text as t, a.attname::text as col, s.oid::regclass::text as seq from pg_class s join pg_depend d on d.objid = s.oid and d.classid = 'pg_class'::regclass and d.deptype in ('a', 'i')
    join pg_class c on c.oid = d.refobjid join pg_attribute a on a.attrelid = c.oid and a.attnum = d.refobjsubid where s.relkind = 'S' and c.relnamespace = 'public'::regnamespace order by 1`);
  const bad = [];
  for (const { t, col, seq } of rows) {
    const { rows: [n] } = await w.fresh.query(`select nextval('${seq}')::bigint > coalesce((select max("${col}") from public."${t}"), 0) as fresh`);
    if (!n.fresh) bad.push(t);
  }
  check(rows.length >= 5 && !bad.length && !rows.some((r) => TABLES.includes(r.t)), `8: ${rows.length} tables have a number counter, none of them copied; each gives a number not used before`, [rows.map((r) => r.t), bad]);
}

/** 4: every trigger of a copied table, by name. Each is also set off once by hand, to see that it would. */
async function triggers(w) {
  const { old, fresh } = w;
  const { rows: all } = await fresh.query("select c.relname::text as t, tgname::text as name, tgenabled::text as on from pg_trigger x join pg_class c on c.oid = tgrelid where not tgisinternal and c.relnamespace = 'public'::regnamespace and c.relname = any($1) order by 1, 2", [TABLES]);
  check(all.every((x) => x.on === 'O'), '4: every trigger of a copied table is an ordinary one, which Postgres leaves out for copied rows', all.filter((x) => x.on !== 'O'));
  const unproven = all.filter((x) => !QUIET[kindOf(x.name)]);
  check(!unproven.length, `4: each of the ${all.length} triggers on copied tables is named in quietTriggers.js`, unproven);
  const outbox = () => count(fresh, 'public.analytics_outbox');
  const refreshes = () => count(fresh, 'public.listing_changes');
  const byHand = async (sql, params, look) => {
    await fresh.query('begin');
    try {
      // In every table: a deleted therapist takes rows of others along.
      await fresh.query(`do $$ declare t regclass; begin for t in select tgrelid::regclass from pg_trigger where tgname = 'copy_refuses_writes' loop execute format('alter table %s disable trigger copy_refuses_writes', t); end loop; end $$`);
      await fresh.query(sql, params);
      return await look();
    } finally { await fresh.query('rollback'); }
  };
  check((await outbox()) === 0 && (await refreshes()) === 0, '4: the first load and the changes so far queued no conversion and asked for no refresh');
  const arrived = (table, key, sql) => until(`${table} to arrive`, async () => count(fresh, `public."${table}"`, `"${keyColumn(table)}" = '${key}' and ${sql}`), 15000, 50);
  const MOMENT = '2025-12-31 01:02:03.456789+00';
  const proof = {
    trg_updated_at: async (t) => {
      const key = (await old.query(`select "${keyColumn(t)}" as id from public."${t}" order by 1 limit 1`)).rows[0].id;
      await old.query(`update public."${t}" set updated_at = $1 where "${keyColumn(t)}" = $2`, [MOMENT, key]);
      await arrived(t, key, `updated_at = '${MOMENT}'`);
      return byHand(`update public."${t}" set updated_at = '${MOMENT}' where "${keyColumn(t)}" = $1`, [key], async () => (await count(fresh, `public."${t}"`, `"${keyColumn(t)}" = '${key}' and updated_at = '${MOMENT}'`)) === 0);
    },
    payments_analytics_enqueue: async () => {
      const key = idOf('payments', 6);
      for (const status of ['pending', 'failed', 'success', 'refunded', 'failed']) await old.query("update public.payments set status = $1, razorpay_order_id = 'order_made6' where id = $2", [status, key]);
      await arrived('payments', key, "status = 'failed'");
      const quiet = (await outbox()) === 0;
      await old.query("update public.payments set status = 'success' where id = $1", [key]);
      await arrived('payments', key, "status = 'success'");
      return quiet && byHand("update public.payments set status = 'failed' where id = $1", [key], async () => (await outbox()) === 1);
    },
    psychologists_listing_changed: async () => {
      const key = idOf('psychologists', 2);
      await old.query("update public.psychologists set description = 'Another made-up text' where id = $1", [key]);
      await arrived('psychologists', key, "description = 'Another made-up text'");
      return (await refreshes()) === 0 && byHand("update public.psychologists set description = 'x' where id = $1", [key], async () => (await refreshes()) === 1);
    },
    psychologists_listing_added: async () => {
      const key = idOf('psychologists', 901);
      const add = "insert into public.psychologists (id, first_name, email) values ($1, 'Sample901', $2)";
      await old.query(add, [key, 'therapist901@example.invalid']);
      await arrived('psychologists', key, 'true');
      return (await refreshes()) === 0 && byHand(add, [idOf('psychologists', 902), 'therapist902@example.invalid'], async () => (await refreshes()) === 1);
    },
    psychologists_listing_removed: async () => {
      const key = idOf('psychologists', 903);
      await old.query("insert into public.psychologists (id, first_name, email) values ($1, 'Sample903', 'therapist903@example.invalid')", [key]);
      await arrived('psychologists', key, 'true');
      await old.query('delete from public.psychologists where id = $1', [key]);
      await until('the delete', async () => (await count(fresh, 'public.psychologists', `id = '${key}'`)) === 0, 15000);
      return (await refreshes()) === 0 && byHand('delete from public.psychologists where id = $1', [idOf('psychologists', 901)], async () => (await refreshes()) === 1);
    },
    psychologists_expertise_text: async () => {
      const key = idOf('psychologists', 3);
      const list = '["Sleep","Grief"]';
      await old.query('update public.psychologists set area_of_expertise = $1 where id = $2', [list, key]);
      await arrived('psychologists', key, `area_of_expertise = '${list}'`);
      return byHand('update public.psychologists set area_of_expertise = $1 where id = $2', [list, key], async () => count(fresh, 'public.psychologists', `id = '${key}' and area_of_expertise = 'Sleep, Grief'`));
    },
    session_sheet_changed: async () => {
      const key = idOf('sessions', 8);
      const marked = () => count(fresh, 'public.session_sheet_rows', `session_id = '${key}'`);
      for (const [status, day] of [['booked', null], ['completed', '2025-08-01'], ['completed', '2025-08-02']]) await old.query('update public.sessions set status = $1, completion_date = $2, sheet_synced_at = $3 where id = $4', [status, day, MOMENT, key]);
      await arrived('sessions', key, `completion_date = '2025-08-02' and sheet_synced_at = '${MOMENT}'`);
      return (await marked()) === 0 && byHand("update public.sessions set completion_date = '2025-08-03' where id = $1", [key], marked);
    },
    sessions_became_couple_package: async () => {
      const key = idOf('sessions', 5001);
      const unpaid = () => count(fresh, 'public.commission_history', `session_id = '${key}'`);
      const becomes = "update public.sessions set session_type = 'couple_package', session_count = $2 where id = $1";
      await more(old, 'sessions', 5001, 5001, SMALL, { status: "'booked'" });
      await more(old, 'commission_history', 5001, 5001, SMALL, { session_id: `'${key}'::uuid`, payment_status: "'pending'" });
      await old.query(becomes, [key, 3]);
      await arrived('sessions', key, "session_type = 'couple_package' and session_count = 3");
      const byChange = await unpaid();
      // The same change once more, made by copy.js repair.
      await fresh.query(`begin; set local session_replication_role = replica; update public.sessions set session_type = 'individual', session_count = 1 where id = '${key}'; commit`);
      await w.healthy();
      const made = await w.run(['repair', 'sessions', key]);
      return made.code === 0 && byChange === 1 && (await unpaid()) === 1 && (await count(fresh, 'public.sessions', `id = '${key}' and session_count = 3`)) === 1 && byHand(becomes, [key, 4], async () => (await unpaid()) === 0);
    },
    // One function on all its tables: shown on two of them, the client and what a client paid.
    zz_client_erased_guard: async (t) => {
      if (!['clients', 'payments'].includes(t)) return true;
      const key = idOf('payments', 7);
      const { client_id: client } = (await fresh.query('select client_id from public.payments where id = $1', [key])).rows[0];
      const row = t === 'clients' ? client : key;
      const column = t === 'clients' ? 'child_name' : 'notes';
      const erased = (at) => fresh.query(`begin; set local session_replication_role = replica; update public.clients set erased_at = ${at} where id = '${client}'; commit`);
      await erased('now()');
      try {
        await old.query(`update public."${t}" set ${column} = 'Made up' where id = $1`, [row]);
        await arrived(t, row, `${column} = 'Made up'`);
        return await byHand(`update public."${t}" set ${column} = 'Again' where id = $1`, [row], async () => count(fresh, `public."${t}"`, `id = '${row}' and ${column} is null`));
      } finally { await erased('null'); }
    },
    copy_refuses_writes: async (t) => {
      const said3 = [];
      for (const sql of [`update public."${t}" set "${keyColumn(t)}" = "${keyColumn(t)}" where false`, `delete from public."${t}" where false`, `insert into public."${t}" select * from public."${t}" where false`]) said3.push(await refusedBy(fresh, sql));
      return said3.every((s) => /^25006 The old system still leads/.test(s)); // and copied rows did arrive in it
    },
  };
  const wrong = [];
  for (const x of all) {
    const prove = proof[kindOf(x.name)];
    try { if (!prove || !(await prove(x.t))) wrong.push(`${x.t}: ${x.name}`); } catch (err) { wrong.push(`${x.t}: ${x.name}: ${err.message}`); await fresh.query('rollback').catch(() => {}); }
  }
  check(!wrong.length && same(Object.keys(proof).sort(), Object.keys(QUIET).sort()), `4: each of the ${all.length} is quiet for a copied row, and works for any other: ${[...new Set(all.map((x) => kindOf(x.name)))].join(', ')}`, wrong);
  await w.healthy();
  check((await outbox()) === 0 && (await refreshes()) === 0, '4: after all of it no conversion is queued and no refresh asked for');
}

/** 5, and the jobs of koott-b on such rows. */
async function fillIn(w, newOnly, before) {
  const { old, fresh, run, go } = w;
  // Production's names on a made-up live page, for the addresses.
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'koott-copy-'));
  const file = path.join(folder, 'pages.json');
  fs.writeFileSync(file, JSON.stringify({ therapists: [{ slug: 'sample4-therapist', name: 'Sample4 Therapist', title: 'Sample4 | Koott', description: 'Made up' }, { slug: 'nobody-here', name: 'Nobody Here', title: 'N', description: 'N' }, { slug: 'sample5-thera', name: 'Sample5 Thera', title: 'S', description: 'S' }] }));
  try {
    const production = async (client) => fingerprintOf(client);
    const odd = idOf('client_packages', 2);
    const day = (await fresh.query('select count(*)::int as n, count(purchased_at)::int as made_up from public.client_packages')).rows[0];
    check(day.n > 0 && day.made_up === 0, `5: none of ${day.n} copied purchases got the moment of the copy as its day (0078)`, day);
    // One purchase whose own sessions name another number of sessions than its package.
    await old.query('update public.sessions set package_group_id = $1, session_count = 5 where id = $2', [idOf('client_packages', 2), idOf('sessions', 20)]);
    await w.healthy();
    const amounts = () => count(fresh, 'public.commission_history');
    const [wasOld, wasNew, wereAmounts] = [await production(old), await production(fresh), await amounts()];
    const first = await go(['fill-in', '--file', file]);
    show('fill-in:', first.text);
    check(same(wasOld, await production(old)) && same(wasNew, await production(fresh)), '5: it wrote no column that production owns, "last changed" included');
    await w.equal('5: after the fill-in');
    check((await amounts()) === wereAmounts && (await count(fresh, 'public.commission_history', `session_id = '${idOf('sessions', 5001)}'`)) === 1, '4: and it dropped no amount of the old system, also not the unpaid one of a couple package');
    const whole = async () => { const out = {}; for (const t of [...TABLES, 'leads']) out[t] = (await fresh.query(`select md5(string_agg(md5(t::text), '' order by md5(t::text))) as f from public."${t}" t`)).rows[0].f; return out; };
    const filled = await whole();
    const second = await go(['fill-in', '--file', file]);
    check(/Nothing was missing. Nothing was changed/.test(second.text) && same(await whole(), filled), '5: a second run with nothing new changes nothing', second.text);
    check((await count(fresh, 'public.listing_changes')) === 1 && (await count(fresh, 'public.analytics_outbox')) === 0, '4: the fill-in asks once for a new therapist list, and queues no conversion');
    const others = newOnly.filter((t) => !['leads', 'listing_changes'].includes(t));
    const nowCounts = await countsOf(fresh, others);
    check(others.every((t) => nowCounts[t] === before.newOnly[t]), '3: tables only the new side has are as they were, but for leads and the one refresh');

    // What the migrations' own statements would have given these rows, worked out beside it.
    const wrong = [];
    const expect = async (what, sql) => { const { rows } = await fresh.query(sql); if (rows.length) wrong.push(`${what}: ${rows.length}`); };
    await expect('razorpay_payment_id', "select 1 from payments where razorpay_payment_id is distinct from case when provider_payment_id like 'pay\\_%' then provider_payment_id end");
    await expect('payment_channel (0026)', `select 1 from payments where payment_channel is distinct from case when razorpay_payment_id is not null or razorpay_order_id is not null or provider_order_id like 'order\\_%' or lower(coalesce(provider,'')) = 'razorpay' or lower(coalesce(payment_method,'')) in ('razorpay','razorpay_link','payment_link') then 'razorpay'
      when coalesce(status, 'pending') = 'pending' then null else 'direct' end`);
    await expect('gateway_fee (0026)', "select 1 from payments where gateway_fee is distinct from case when payment_channel = 'direct' then 0 end");
    await expect('gender', "select 1 from clients where id <> $$" + idOf('clients', 7) + "$$ and gender is distinct from case lower(btrim(sex)) when 'female' then 'Female' when 'male' then 'Male' when 'other' then 'Other' when 'prefer not to say' then 'Prefer not to say' end");
    await expect('file_url', "select 1 from receipts where file_url is distinct from case when pdf_url ~* '^https?://' then pdf_url end");
    await expect('session_modes (0020)', "select 1 from psychologists where session_modes is distinct from array['online']");
    await expect('sender_type', 'select 1 from messages where sender_type is distinct from sender_role');
    await expect('security_logs', 'select 1 from security_logs where event_type is distinct from event or severity is distinct from level or ip_address is distinct from ip');
    await expect('purchases', `select 1 from client_packages c left join packages p on p.id = c.package_id where c.purchased_at is distinct from c.created_at or c.psychologist_id is distinct from p.psychologist_id or c.package_type is distinct from p.package_type
      or c.session_count is distinct from case when c.id = '${odd}' then null when p.session_count > 0 then p.session_count end or c.total_sessions is distinct from c.session_count or c.price is not null or c.total_amount is not null or c.amount_paid is not null`);
    await expect('leads (0021)', "select 1 from event_registrations e left join leads l on l.source = 'event' and l.source_ref = e.id::text where l.id is null or l.name is distinct from e.name or l.phone is distinct from e.phone or l.created_at <> e.created_at");
    const { rows: people } = await fresh.query('select designation as d, specialist_category as c, qualifications as q, slug, shown_on_site as shown, languages as l from psychologists order by created_at');
    const kind = { 'Consultant Psychologist | PhD': ['consultant-psychologist', ['Consultant Psychologist'], ['PhD']], 'Clinical Psychologist - M.Phil': ['clinical-psychologist', ['Clinical Psychologist'], ['M.Phil']], 'Consultant Psychiatrist MBBS, MD': ['psychiatrist', ['Psychiatrist'], ['MBBS', 'MD']], 'Senior Psychologist': ['senior-psychologist', ['Psychologist'], []], 'Child Psychologist': ['child-psychologist', ['Child Psychologist'], []], 'Counselling Psychologist': ['counselling-psychologist', ['Psychologist'], []], 'Couples Therapist': ['couples-therapist', ['Couples Therapist'], []] };
    for (const p of people.filter((x) => kind[x.d])) {
      const [c, roles, degrees] = kind[p.d];
      if (p.c !== c || !same(p.q.roles, roles) || !degrees.every((d) => p.q.degrees.includes(d))) wrong.push(`therapist ${p.d}: ${p.c} ${JSON.stringify(p.q)}`);
    }
    if (people.filter((p) => p.slug).length !== 1 || people.filter((p) => p.shown).length !== 1) wrong.push('addresses');
    if (people.some((p) => p.l?.length)) wrong.push('languages were given');
    check(!wrong.length, '5: copied rows have the values our migrations would have given them; nobody is given a language, an address or a mark by a name that only begins the same', wrong);
    check(['without a language', 'word for sex is not one', 'whose file is no web address', 'live page sample5-thera may be therapist', 'have the name of no therapist here: nobody-here', 'payments have provider_order_id and no razorpay_order_id', `name another number of sessions than the package does: ${odd}`].every((x) => first.text.includes(x)), '5: what is not filled is listed for staff, with ids', first.text);

    // More rows, and an update that adds the payment's number.
    await more(old, 'payments', 2001, 2006);
    await more(old, 'event_registrations', 2001, 2002);
    await old.query("insert into public.monthly_finance_dashboard (year, month, total_revenue, snapshot_locked) values (2030, 1, 1000, true), (2030, 2, 1000, false)");
    await more(old, 'client_packages', 2001, 2002, SMALL, { client_id: `'${idOf('clients', 3)}'::uuid` });
    // And one repaired by hand, which is no copied row to Postgres.
    await fresh.query(`begin; set local session_replication_role = replica; delete from public.client_packages where id = '${idOf('client_packages', 5)}'; commit`);
    await old.query("update public.payments set provider_payment_id = 'pay_later' where id = $1", [idOf('payments', 1)]);
    await old.query("update public.payments set provider_payment_id = 'pay_other' where id = $1", [idOf('payments', 3)]);
    await w.healthy();
    await go(['repair', 'client_packages', idOf('client_packages', 5)]);
    const months = (await fresh.query('select count(*)::int as n, count(refund_total)::int as made_up from public.monthly_finance_dashboard')).rows[0];
    check(months.n >= 3 && months.made_up === 0, `5: none of ${months.n} closed months says that nothing was refunded, also not one that came after the first fill-in (0078)`, months);
    check((await count(fresh, 'public.client_packages', 'purchased_at is null')) === 3, '5: later purchases, and one put back by copy.js repair, do not get the moment as their day either');
    const third = await go(['fill-in', '--file', file]);
    check((await count(fresh, 'public.payments', "razorpay_payment_id = 'pay_later'")) === 1 && (await count(fresh, 'public.leads')) === (await count(old, 'public.event_registrations')), '5: run again after more rows, it fills them, also a payment number an update added', third.text);
    check((await count(fresh, 'public.client_packages', 'purchased_at = created_at and psychologist_id is not null')) === (await count(fresh, 'public.client_packages c join public.packages p on p.id = c.package_id', 'p.psychologist_id is not null')), '5: later purchases have the day and the therapist too');
    check((await count(fresh, 'public.payments', `id = '${idOf('payments', 3)}' and razorpay_payment_id = 'pay_made3'`)) === 1 && third.text.includes(`provider_payment_id was changed after razorpay_payment_id was filled; look at each: ${idOf('payments', 3)}`), '5: a value already there is never replaced; one that no longer fits is named', third.text);
    await w.equal('5: after the second fill-in');
    await jobs(w);
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
}
/** Every column production owns, of every copied row. */
async function fingerprintOf(client) {
  const out = {};
  for (const t of TABLES) out[t] = (await client.query(`select count(*)::int as n, md5(string_agg(md5(row(${PRODUCTION_COLUMNS[t].map((c) => `"${c}"`).join(', ')})::text), '' order by "${keyColumn(t)}")) as f from public."${t}"`)).rows[0];
  return out;
}

/** 4 and 8: the real koott-b on the new side, everything it could call a stand-in that counts. */
async function jobs(w) {
  const { fresh } = w;
  const standIns = require('./flowStandIns');
  const { processes, koottSettings } = require('./bookingFlow');
  const jwt = require('jsonwebtoken');
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'koott-copy-api-'));
  const ports = { api: 55494, outside: 55495, nearby: 55496, tap: 55497, site: 55489 }; // nothing listens on site, koott-f's address
  const secret = () => crypto.randomBytes(18).toString('hex');
  const made = { storage: secret(), auth: secret(), jwt: secret(), listing: secret(), revalidate: secret(), google: secret(), code: '482915' };
  const all = [PORTS.main + 1, PORTS.main + 2, ...Object.values(ports)];
  const outside = await standIns.start({ dir: folder, ports, databaseApi: w.api.url });
  const db = { DATABASE_URL: w.env.DATABASE_URL, DATABASE_API_URL: w.api.url, DATABASE_API_KEY: w.api.key };
  const koott = processes({ settings: koottSettings({ db, razorpay: outside.razorpay, certFile: outside.certFile, ports, guardPorts: all, made }), ports: all, dir: folder, guardLog: path.join(folder, 'outside.log'), name: 'copy' });
  try {
    await (await koott.api(ports.api)).ready;
    const hook = await koott.once(['scripts/setListingWebhook.js'], { LISTING_WEBHOOK_URL: `http://127.0.0.1:${ports.api}/api/internal/listing-changed` });
    if (hook.code) throw new Error(`setListingWebhook: ${hook.text.slice(-300)}`);
    const ran = [];
    for (const name of ['analytics-outbox', 'listing-refresh', 'listing-refresh']) { const p = await koott.once(['worker.js', '--run', name], { LIVE_JOBS: 'on' }); ran.push([name, p.code, p.code ? p.text.slice(-300) : '']); }
    // koott-b gathers changes for a moment before it tells koott-f; a second call would come in the same time.
    await until('koott-f to hear of the new list', async () => outside.site.length, 60000);
    await sleep(8000);
    const blocked = fs.existsSync(path.join(folder, 'outside.log')) ? fs.readFileSync(path.join(folder, 'outside.log'), 'utf8') : '';
    check(ran.every(([, code]) => code === 0) && outside.site.length === 1 && outside.calls.length === 1 && !blocked, `4: koott-b's own jobs for conversions and the site's list ran after all that: one refresh of the list, and no other call to anybody`, [ran, outside.calls, blocked.slice(0, 500)]);

    const token = jwt.sign({ userId: idOf('users', SMALL.clients + 2), role: 'superadmin', iat_ms: Date.now(), jti: secret() }, made.jwt, { algorithm: 'HS256', expiresIn: '1h' });
    const ask = async (method, target, body) => { const res = await fetch(`http://127.0.0.1:${ports.api}${target}`, { method, body: body && JSON.stringify(body), signal: AbortSignal.timeout(20000), headers: { origin: 'http://localhost:55489', authorization: `Bearer ${token}`, ...(body && { 'content-type': 'application/json' }) } }); return { status: res.status, body: await res.json().catch(() => null) }; };
    const person = idOf('psychologists', 4);
    const list = await ask('GET', '/api/public/psychologists');
    const sessions = await ask('GET', '/api/admin/sessions/all?limit=5');
    const was = await fingerprintOf(fresh);
    const change = await ask('PUT', `/api/admin/psychologists/${person}`, { description: 'Changed on the new side' });
    check(list.status === 200 && list.body.data.psychologists.some((p) => p.id === person) && sessions.status === 200 && sessions.body.data.sessions.length === 5, '8: the new API reads: the public list and staff\'s sessions', [list.status, sessions.status]);
    check(change.status >= 400 && same(await fingerprintOf(fresh), was), `8: its write is refused (it answers ${change.status}), and no copied row changed`, change);
  } finally { await koott.stop(); await outside.stop(); fs.rmSync(folder, { recursive: true, force: true }); }
}

/** 8: refused by the database, whichever way the write comes. */
async function writes(w) {
  const { old, fresh, api } = w;
  const was = await fingerprintOf(fresh);
  const client = idOf('clients', 9);
  const answers = [
    await askApi(w, 'PATCH', `clients?id=eq.${client}`, { location: 'x' }), await askApi(w, 'POST', 'users', { email: 'new@example.invalid', role: 'client' }), await askApi(w, 'DELETE', `sessions?id=eq.${idOf('sessions', 9)}`),
  ];
  check(answers.every((a) => a.status >= 400 && a.body.code === '25006' && /^The old system still leads: \w+ is filled by the database copy/.test(a.body.message)), '8: the API\'s add, change and delete are refused with a clear reason', answers);
  show('what the API is told:', JSON.stringify(answers[0]));
  const read = await askApi(w, 'GET', `clients?id=eq.${client}&select=id,location`);
  check(read.status === 200 && read.body.length === 1, '8: reading works', read);
  // With the owner's rights inside, and by a delete elsewhere that reaches a copied table.
  await fresh.query("create function public.made_up_owner_write() returns void language sql security definer set search_path = pg_catalog, pg_temp as 'update public.users set is_active = true'");
  await fresh.query('alter function public.made_up_owner_write() owner to koott_owner; grant execute on function public.made_up_owner_write() to service_role');
  await fresh.query('begin; set local role service_role');
  const inside = await refusedBy(fresh, 'select public.made_up_owner_write()');
  await fresh.query('rollback; drop function public.made_up_owner_write()');
  check(/^25006/.test(inside), '8: a function that runs with the owner\'s rights is refused too', inside);
  await fresh.query("insert into public.assessments (id, slug) values ($1, 'made-up')", [idOf('assessments', 1)]);
  await fresh.query(`begin; set local session_replication_role = replica; update public.assessment_sessions set assessment_id = '${idOf('assessments', 1)}'; commit`);
  const reached = await refusedBy(fresh, 'delete from public.assessments where id = $1', [idOf('assessments', 1)]);
  check(/^25006/.test(reached), '8: so is a delete in a table of the new side that would change a copied row', reached);
  await fresh.query('begin; set local session_replication_role = replica; update public.assessment_sessions set assessment_id = null; commit');
  // Postgres sends the link's own change also when no row points there, so this waits for the switch too.
  check(/^25006/.test(await refusedBy(fresh, 'delete from public.assessments where id = $1', [idOf('assessments', 1)])), '8: such a delete is refused also when no copied row points at it; the README says so');
  await fresh.query(`begin; set local session_replication_role = replica; delete from public.assessments where id = '${idOf('assessments', 1)}'; commit`);
  const owner = await w.open(w.env.DATABASE_URL);
  const [plain, empties] = [await refusedBy(owner, 'update public.users set is_active = true'), await refusedBy(owner, 'truncate public.sessions cascade')];
  await owner.query("begin; set local koott.allow_write = 'on'");
  const meant = await refusedBy(owner, "update public.event_pages set title = title where false");
  await owner.query('rollback');
  await owner.end();
  await fresh.query("begin; set local role service_role; set local koott.allow_write = 'on'");
  const pretends = await refusedBy(fresh, 'update public.users set is_active = true');
  await fresh.query('rollback');
  check(/^25006/.test(plain) && /^25006/.test(empties) && meant === 'taken' && /^25006/.test(pretends), '8: the owner\'s own login is refused as well, unless it says so (for the content at the switch); the API\'s role cannot say so', [plain, empties, meant, pretends]);
  const own = await askApi(w, 'POST', 'tag_options', { kind: 'condition', value: 'made-up', label: 'Made up' });
  await askApi(w, 'DELETE', 'tag_options?value=eq.made-up');
  const lock = await askApi(w, 'POST', 'job_locks', { job_name: 'made-up', locked_until: '2026-01-01T00:00:00Z' });
  await askApi(w, 'DELETE', 'job_locks?job_name=eq.made-up');
  check(own.status === 201 && lock.status === 201, '8: tables only the new side has, and the four that are not copied, stay writable', [own, lock]);
  check(same(await fingerprintOf(fresh), was), '8: no copied row changed by any of it');
  await old.query("update public.clients set location = 'Still copied' where id = $1", [client]);
  await until('the change', async () => count(fresh, 'public.clients', `id = '${client}' and location = 'Still copied'`), 10000);
  await w.healthy();
  check(Boolean(api), '8: and the copy went on');
  await w.equal('8: after the refused writes');
}

// ── Criterion 6 ───────────────────────────────────────────────────────────────────────────────
async function clashes() {
  const w = await world('clashes');
  try {
    const { old, fresh, run, go } = w;
    const say = async (what, pattern, code = 1, { log = true } = {}) => {
      const s = await until(`"${what}" to be reported`, async () => { const r = await run(['status']); return pattern.test(r.text) ? r : null; }, 90000, 500);
      check(s.code === code, `6: status reports: ${what}`, s.text);
      show('status:', s.text);
      if (log && /STOPPED AT A CLASH/.test(s.text)) await asInLog(w, what);
      return s.text;
    };
    /** Writes on the new side behind the copy's back, as somebody with a superuser's hand would. */
    const behind = async (sql, params) => { await fresh.query('begin'); await fresh.query('set local session_replication_role = replica'); await fresh.query(sql, params); await fresh.query('commit'); };
    const done = async (what) => { await w.healthy(90000); await w.equal(`6: ${what}`); };
    const answer = async (argv) => { const r = await run(argv); show(`copy.js ${argv.join(' ')}`, r.text); return r; };

    // During the first load: a row in the way, and a word in a time that came in after the look.
    await w.giveRights();
    await go(['start']);
    await w.healthy();
    await w.equal('6: at the beginning');

    // a. The same id.
    const same1 = idOf('users', 7001);
    await behind("insert into public.users (id, email, role) values ($1, 'in-the-way@example.invalid', 'client')", [same1]);
    await old.query("begin; insert into public.income_sources (name) values ('Made up source')");
    await more(old, 'users', 7001, 7001);
    await old.query('commit');
    const stuckFrom = Date.now();
    let text = await say('a row with the same id', /STOPPED AT A CLASH/, 1, { log: false }); // its seconds are measured here
    const atFirst = secondsIn(text);
    await sleep(3000);
    const stillStuck = await run(['status']);
    check(about(atFirst, stuckFrom) && atFirst > 0 && secondsIn(stillStuck.text) >= atFirst + 3 && about(secondsIn(stillStuck.text), stuckFrom), 'alarm: stuck at a clash, it grows although the copy tries again and again', [text, stillStuck.text]);
    await asInLog(w, 'a row with the same id');
    check(text.includes(`Table: users. Row: ${same1}. Kind: a row with the same id`) && /Answer: 1 /.test(text), '6a: table, id, kind and answer 1', text);
    check((await run(['take-out', 'users', idOf('users', 2), '--yes', '--by=AB'])).code === 1 && /It stays/.test(said.at(-1)), '6a: another copied row cannot be taken out by mistake', said.at(-1));
    check((await answer(['take-out', 'users', same1])).code === 1 && (await count(fresh, 'public.users', `id = '${same1}'`)) === 1, '6a: without a yes nothing is taken out');
    check((await answer(['take-out', 'users', same1, '--yes', '--by=AB'])).code === 0, '6a: the answer: take it out');
    await done('a. the same id');
    check((await fresh.query("select row_was->>'email' as e, approved_by as by from production_upgrade.taken_out")).rows[0].e === 'in-the-way@example.invalid', '6a: the row taken out is kept aside, whole');

    // b. Another row with a value that may be there once. With rows of the new side that point at it.
    const other = idOf('users', 7102);
    await behind("insert into public.users (id, email, role) values ($1, 'user7101@example.invalid', 'client')", [other]);
    await more(old, 'users', 7101, 7101);
    text = await say('a unique rule', /STOPPED AT A CLASH/);
    check(text.includes(`Table: users. Row: ${idOf('users', 7101)}.`) && text.includes('Rule: users_email_key') && text.includes(`In the way on the new side: users ${other}`) && /Answer: 2 /.test(text), '6b: table, both ids, the rule and answer 2', text);
    // The one in the way has a client, who has a booking.
    const [theirs, booking] = [idOf('clients', 7102), idOf('sessions', 7102)];
    await behind('insert into public.clients (id, user_id) values ($1, $2)', [theirs, other]);
    await behind(`insert into public.sessions (id, client_id, psychologist_id, scheduled_date, scheduled_time) select $1, $2, psychologist_id, date '2031-01-01', '10:00' from public.sessions limit 1`, [booking, theirs]);
    const whole = async () => [await count(fresh, 'public.users', `id = '${other}'`), await count(fresh, 'public.clients', `id = '${theirs}'`), await count(fresh, 'public.sessions', `id = '${booking}'`), await count(fresh, 'production_upgrade.taken_out')];
    const atRest = await whole();
    const shown = await run(['take-out', 'users', other]);
    check(shown.code === 1 && shown.text.includes(`clients: 1 row(s), by user_id: ${theirs}`) && /would belong to nothing, so it stays/.test(shown.text), '6b: without a yes it names the rows that belong to the one in the way, by table, number and id', shown.text);
    const forced = await run(['take-out', 'users', other, '--yes', '--by=AB']);
    check(forced.code === 1 && /so it stays/.test(forced.text) && same(await whole(), atRest), '6b: and with a yes it refuses, and nothing is changed', [forced.text, atRest]);
    const client = await run(['take-out', 'clients', theirs, '--yes', '--by=AB']);
    check(client.code === 1 && client.text.includes(`sessions: 1 row(s), by client_id: ${booking}`) && same(await whole(), atRest), '6b: the client stays too while the booking is there', client.text);
    await go(['take-out', 'sessions', booking, '--yes', '--by=AB']);
    await go(['take-out', 'clients', theirs, '--yes', '--by=AB']);
    check((await answer(['take-out', 'users', other, '--yes', '--by=AB'])).code === 0 && (await count(fresh, 'production_upgrade.taken_out')) === atRest[3] + 3, '6b: taken out from the last one up, all three are kept aside');
    await done('b. a unique rule');

    // c. A word in a time, in the middle of a larger transaction.
    const [bad, good] = [idOf('sessions', 7201), idOf('sessions', 7202)];
    await old.query('begin');
    await more(old, 'users', 7201, 7201);
    await more(old, 'clients', 7201, 7201, { ...SMALL }, {});
    await more(old, 'sessions', 7202, 7202, SMALL);
    await more(old, 'sessions', 7201, 7201, SMALL, { scheduled_time: "'evening'" });
    await old.query('delete from public.availability where id = $1', [idOf('availability', 3)]);
    await old.query("update public.payouts set notes = 'Made-up change' where id = $1", [idOf('payouts', 1)]);
    await old.query('commit');
    await old.query("update public.sessions set notes = 'Changed after' where id = $1", [good]);
    text = await say('a word in a time', /STOPPED AT A CLASH/);
    check(text.includes(`Table: sessions. Row: ${bad}. Kind: a value does not fit`) && text.includes('Column: sessions.scheduled_time') && /holds 5 more change/.test(text) && /Answer: 3 /.test(text) && !/evening/.test(text), '6c: table, id, column, how much else is in the transaction, and answer 3; not the word', text);
    const listed = await answer(['skip']);
    const [, lsn] = /--yes=(\S+)/.exec(listed.text) || [];
    const inIt = [`added   users ${idOf('users', 7201)}`, `added   clients ${idOf('clients', 7201)}`, `added   sessions ${good}`, `added   sessions ${bad}`, `deleted availability ${idOf('availability', 3)}`, `changed payouts ${idOf('payouts', 1)}`];
    check(listed.code === 1 && inIt.every((l) => listed.text.includes(l)) && (await count(fresh, 'production_upgrade.skipped_rows')) === 0, '6c: skip first lists every table and row of the transaction, and does nothing without a yes', listed.text);
    check((await run(['skip', '--yes=0/1', '--by=AB'])).code === 1 && (await run(['skip', `--yes=${lsn}`])).code === 1 && (await count(fresh, 'production_upgrade.skipped_rows')) === 0, '6c: a yes for another transaction, or without initials, does nothing', said.at(-1));
    check((await answer(['skip', `--yes=${lsn}`, '--by=AB'])).code === 0 && (await count(fresh, 'production_upgrade.skipped_rows', "repaired_at is null and approved_by = 'AB'")) === 6, '6c: skipped, and all six rows are written down');
    text = await say('skipped rows that are not repaired', /DIFFER: 6 row\(s\)/);
    const half = await answer(['repair']);
    check(half.code === 1 && half.text.includes(`sessions ${bad}: scheduled_time still holds something that is not HH:MM`) && (await count(fresh, 'production_upgrade.skipped_rows', 'repaired_at is null')) === 1, '6c: repair puts the other five right, and says which row staff must correct first', half.text);
    check((await run(['compare'])).code === 1 && /1 skipped row\(s\) are not repaired yet/.test(said.at(-1)), '6c: until then the two sides do not count as equal', said.at(-1));
    await old.query("update public.sessions set scheduled_time = '18:30' where id = $1", [bad]);
    check((await answer(['repair'])).code === 0, '6c: once staff corrected it, the last row is repaired');
    await done('c. a word in a time');

    // c2. A skipped row that points at a deleted record, which only an old database without the link has.
    await old.query("begin; set local session_replication_role = replica");
    await more(old, 'payments', 7210, 7210, SMALL, { session_id: `'${id('deleted', 1)}'::uuid` });
    await more(old, 'sessions', 7211, 7211, SMALL, { scheduled_time: "'noon'" });
    await old.query('commit');
    await old.query("update public.sessions set scheduled_time = '12:00' where id = $1", [idOf('sessions', 7211)]);
    text = await say('the second word in a time', /STOPPED AT A CLASH/);
    const [, lsn2] = /--yes=(\S+)/.exec((await run(['skip'])).text);
    await go(['skip', `--yes=${lsn2}`, '--by=AB']);
    const links = await readStructure(fresh);
    check((await answer(['repair'])).code === 0 && same(await readStructure(fresh), links), '6c: a row that points at a deleted record is repaired as it is, and every link and trigger of the table is as before');
    await done('c. a skipped row that points at a deleted record');

    // Two Wix bookings that were skipped, while the sessions that name them arrived: neither may wait for the other.
    const cut = [7301, 7302].map((x) => ({ booking: idOf('wix_bookings', x), session: idOf('sessions', x - 7290), key: `made-up-${x}` }));
    const others = (await old.query("select string_agg(quote_ident(attname), ', ') as c from pg_attribute where attrelid = 'public.wix_bookings'::regclass and attnum > 0 and not attisdropped and attname not in ('id', 'wix_booking_id')")).rows[0].c;
    const [{ id: like }] = (await old.query('select id from public.wix_bookings order by id limit 1')).rows;
    for (const x of cut) {
      await old.query(`insert into public.wix_bookings (id, wix_booking_id, ${others}) select $1, $2, ${others} from public.wix_bookings where id = $3`, [x.booking, x.key, like]);
      await old.query('update public.sessions set wix_booking_id = $1 where id = $2', [x.key, x.session]);
    }
    await w.healthy();
    await behind('delete from public.wix_bookings where id = any($1::uuid[])', [cut.map((x) => x.booking)]);
    await behind('delete from public.sessions where id = $1', [cut[0].session]);
    for (const [t, x] of [['sessions', cut[0].session], ['wix_bookings', cut[0].booking], ['wix_bookings', cut[1].booking]]) await fresh.query("insert into production_upgrade.skipped_rows (lsn, table_name, row_id, does, approved_by) values ('0/2', $1, $2, 'added', 'AB')", [t, x]);
    const round1 = await answer(['repair']);
    check(round1.code === 1 && round1.text.includes(`NOT repaired: sessions ${cut[0].session}: `) && /1 row\(s\) are still to be repaired/.test(round1.text), '6c: of three rows that hang together the two that others point at come first, though the other is still wrong', round1.text);
    check((await answer(['repair'])).code === 0 && same(await readStructure(fresh), links), '6c: and the third in the second round; every link is as before');
    // The other way round: gone on the old side, still here.
    await old.query('update public.sessions set wix_booking_id = null where id = $1', [cut[1].session]);
    await old.query('delete from public.wix_bookings where id = $1', [cut[1].booking]);
    await w.healthy();
    await behind(`insert into public.wix_bookings (id, wix_booking_id, ${others}) select $1, $2, ${others} from public.wix_bookings where id = $3`, [cut[1].booking, cut[1].key, like]);
    await behind('update public.sessions set wix_booking_id = $1 where id = $2', [cut[1].key, cut[1].session]);
    const held = await answer(['repair', 'wix_bookings', cut[1].booking]);
    check(held.code === 1 && /23503/.test(held.text) && (await count(fresh, 'public.sessions', `wix_booking_id = '${cut[1].key}'`)) === 1, '6c: a booking that a session still names is not taken away, and the session is not changed by the way', held.text);
    await go(['repair', 'sessions', cut[1].session]);
    await go(['repair', 'wix_bookings', cut[1].booking]);
    await done('c. rows that hang together');

    // c3. A skipped row that is the same on both sides already still has to be looked at.
    await fresh.query("insert into production_upgrade.skipped_rows (lsn, table_name, row_id, does, approved_by) values ('0/1', 'users', $1, 'changed', 'AB')", [idOf('users', 3)]);
    check((await run(['compare'])).code === 1 && /1 skipped row\(s\) are not repaired yet, so the two sides do not count as equal/.test(said.at(-1)) && !/\bmatch\b/.test(said.at(-1)), '6c: compare does not say match while a skipped row is open, although every row is the same', said.at(-1));
    await go(['repair']);
    await done('c. and once it was looked at');

    // d. A new column.
    await old.query("alter table public.clients add column nickname text default 'none'; alter table public.clients add column visits integer");
    text = await say('a new column, before it is written to', /SOON: the copy stops at the first write to a new column of the old side: clients\.nickname, clients\.visits/);
    await old.query("update public.clients set nickname = 'Made-up nickname', visits = 3 where id = $1", [idOf('clients', 4)]);
    text = await say('a new column that is written to', /STOPPED AT A CLASH/);
    check(text.includes(`Table: clients. Row: ${idOf('clients', 4)}. Kind: the old side has a new column`) && text.includes('Column(s): clients.nickname, clients.visits') && /Answer: 4 /.test(text), '6d: table, id, the columns and answer 4', text);
    await answer(['add-column', 'clients.nickname']);
    await answer(['add-column', 'clients.visits']);
    check((await run(['add-column', 'clients.visits'])).code === 0 && /Nothing was changed/.test(said.at(-1)), '6d: a second run does no harm', said.at(-1));
    await w.healthy();
    const unlisted = await run(['compare']);
    check((await compare(w)).equal && unlisted.code === 2 && /^could not compare: .*the old side has a column nobody has answered for: clients\.nickname, clients\.visits/m.test(unlisted.text) && !/row\(s\) (differ|are)/.test(unlisted.text), '6d: every value is the same, its default included, and compare still names the columns nobody has answered for', unlisted.text);
    await old.query('alter table public.clients drop column nickname, drop column visits');
    await fresh.query('alter table public.clients drop column nickname, drop column visits');
    await done('d. a new column, and gone again');

    // e. A row deleted on the new side, then changed on the old one: Postgres passes over it.
    const lost = idOf('sessions', 12);
    await behind('delete from public.sessions where id = $1', [lost]);
    await old.query("update public.sessions set notes = 'Changed while missing' where id = $1", [lost]);
    await w.healthy();
    const found = await answer(['compare']);
    check(found.code === 1 && found.text.includes(`sessions: 1 row(s) are missing on the new side: ${lost}`), '6e: status is healthy, and only the comparison finds it', found.text);
    await go(['stop']);
    check((await run(['repair', 'sessions', lost])).code === 1 && /the copy is stopped/.test(said.at(-1)) && (await count(fresh, 'public.sessions', `id = '${lost}'`)) === 0, '6e: nothing is repaired while changes may still wait, which could be older than the repair', said.at(-1));
    await go(['resume']);
    await w.healthy();
    check((await answer(['repair', 'sessions', lost])).code === 0, '6e: the answer: repair the row');
    await done('e. a row that was missing on the new side');
    await behind("insert into public.users (id, email, role) values ($1, 'extra@example.invalid', 'client')", [idOf('users', 7301)]);
    await behind("update public.users set is_active = not is_active where id = $1", [idOf('users', 8)]);
    check((await run(['compare'])).code === 1 && said.at(-1).includes(`only on the new side: ${idOf('users', 7301)}`) && said.at(-1).includes(`users: 1 row(s) differ: ${idOf('users', 8)}`), '6e: a row only the new side has, and one that differs, are found too', said.at(-1));
    await go(['repair', 'users', idOf('users', 7301)]);
    await go(['repair', 'users', idOf('users', 8)]);
    await done('e. an extra and a changed row');

    // Empty, and nothing at all, are two things: a page can show one of them and stop at the other.
    const [blank, nothing] = [idOf('clients', 10), idOf('clients', 11)];
    await old.query("update public.clients set location = case when id = $1 then '' end where id = any($2)", [blank, [blank, nothing]]);
    await done('e. an empty text and an empty value');
    await behind("update public.clients set location = case when id = $1 then null else '' end where id = any($2)", [blank, [blank, nothing]]);
    check((await run(['compare'])).code === 1 && /clients: 2 row\(s\) differ/.test(said.at(-1)) && [blank, nothing].every((x) => said.at(-1).includes(x)), '6e: an empty text and no value at all are not the same', said.at(-1));
    for (const x of [blank, nothing]) await go(['repair', 'clients', x]);
    await done('e. both put right');

    // A copied column that is gone on the old side: the new one still holds what was in it.
    await old.query('create table public.kept_aside as select id, location from public.clients; alter table public.clients drop column location');
    const fewer = await run(['compare']);
    check(fewer.code === 2 && /^could not compare: .*the old side has no column clients\.location/m.test(fewer.text) && !/\bmatch\b/.test(fewer.text), '6: with a copied column gone on the old side nobody can say that they are the same', fewer.text);
    text = await say('a column that is gone', /MISSING on the old side: the column clients\.location/);
    check(/Answer: 11 /.test(text), '6: and status says so, with answer 11', text);
    await old.query('alter table public.clients add column location text; update public.clients c set location = k.location from public.kept_aside k where k.id = c.id; drop table public.kept_aside');
    await done('the column back again');

    // f. A new table on the old side.
    await old.query('create table public.gift_cards (id uuid primary key)');
    await old.query('insert into public.gift_cards values (gen_random_uuid())');
    text = await say('a new table', /NOT COPIED: the old side has 1 table\(s\) the copy does not send: gift_cards/);
    check(/HEALTHY/.test(text) && /Answer: 11 /.test(text), '6f: a table added on the old side is reported; nothing stops', text);
    await old.query('drop table public.gift_cards');

    // With a column production.json does not know, starting again is refused before anything is emptied.
    for (const c of [fresh, old]) await c.query('alter table public.clients add column nickname text, add column visits integer');
    const grown = await run(['again', '--yes']);
    check(grown.code === 1 && /check\.js does not pass/.test(grown.text) && /clients\.nickname/.test(grown.text) && (await count(fresh, 'public.users')) > 0 && (await count(fresh, 'pg_subscription')) === 1, '6d: starting again is refused while production.json does not know the new columns, and nothing is taken away', grown.text);
    await old.query('alter table public.clients drop column nickname, drop column visits');
    await fresh.query('alter table public.clients drop column nickname, drop column visits');
    await done('d. the columns gone again');

    // g. A table that others point at, emptied in one go.
    await old.query("insert into public.expense_categories (id, name) values ($1, 'Made-up category')", [idOf('expense_categories', 77)]);
    await w.healthy();
    await old.query('truncate public.clients cascade');
    text = await say('a table emptied in one go', /STOPPED AT A CLASH/);
    check(/Kind: a table was emptied in one go on the old side/.test(text) && /Answer: 5 /.test(text) && (await count(fresh, 'public.sessions')) > 0, '6g: it stops, the rows are still on the new side, answer 5', text);
    // It was meant: passed over, and then the same done on the new side, table by table.
    const [, lsn5] = /--yes=(\S+)/.exec((await answer(['skip'])).text);
    await go(['skip', `--yes=${lsn5}`, '--by=AB']);
    const cleared = [...new Set((await fresh.query("select table_name as t from production_upgrade.skipped_rows where repaired_at is null and row_id = '*'")).rows.map((r) => r.t))];
    const asks = await run(['repair']);
    check(cleared.length > 1 && cleared.includes('sessions') && asks.code === 1 && cleared.every((t) => asks.text.includes(`copy.js repair ${t} '*'`)) && (await count(fresh, 'public.sessions')) > 0, '6g: a table is not emptied by the way: repair names the command for each', asks.text);
    const asked = await answer(['repair', 'sessions', '*']);
    check(asked.code === 1 && /sessions: this adds 0 row\(s\), changes 0 and deletes [1-9]\d* that only the new side has/.test(asked.text) && (await count(fresh, 'public.sessions')) > 0, '6g: repair of a whole table says how many rows first, and changes nothing', asked.text);
    check((await run(['repair', 'sessions', '*', '--yes'])).code === 1 && (await count(fresh, 'public.sessions')) > 0, '6g: nor without initials', said.at(-1));
    const aside = () => count(fresh, 'production_upgrade.taken_out', "approved_by = 'CD'");
    let gone = 0;
    for (const t of cleared) {
      const all = (await fresh.query(`select to_jsonb(x) as r from public."${t}" x`)).rows.map((x) => JSON.stringify(x.r)).sort();
      const had = await aside();
      await go(['repair', t, '*', '--yes', '--by=CD']);
      if (all.length !== (await aside()) - had) throw new Error(`${t}: ${all.length} rows deleted, ${(await aside()) - had} kept`);
      const kept = (await fresh.query("select row_was as r from production_upgrade.taken_out where approved_by = 'CD' and table_name = $1", [t])).rows.map((x) => JSON.stringify(x.r)).sort();
      if (JSON.stringify(all) !== JSON.stringify(kept)) throw new Error(`${t}: what was kept is not what was there`);
      gone += all.length;
    }
    check(gone > 0, `6g: all ${gone} rows that were deleted are kept aside, whole`);
    check((await count(fresh, 'public.sessions')) === 0, '6g: the same rows are gone on the new side');
    await done('g. emptied in one go, passed over and repaired');

    const all = await answer(['again']);
    check(all.code === 1 && (await count(fresh, 'public.users')) > 0, '6g: start again asks first', all.text);
    await go(['again', '--yes']);
    await done('g. started again');

    // h. Started again when there is no copy: after a remove. With a copied table that has another name by then.
    await old.query("select pg_create_logical_replication_slot('pg_99999_sync_16999_1', 'pgoutput')");
    check((await run(['remove'])).code === 1 && /still has 1 slot\(s\) of a first load: pg_99999_sync_16999_1/.test(said.at(-1)), '2: a slot that some other first load left is named, and remove does not call it done', said.at(-1));
    await old.query("select pg_drop_replication_slot('pg_99999_sync_16999_1')");
    await go(['again', '--yes']);
    await w.healthy();
    const login = () => count(old, 'pg_roles', `rolname = '${NAME}'`);
    await old.query('alter table public.therapist_sheets rename to therapist_sheets_before');
    check((await login()) === 1 && (await run(['remove'])).code === 0 && (await login()) === 0, '2: remove works when a copied table has another name by now, and the login that reads everything is gone', said.at(-1));
    await old.query('alter table public.therapist_sheets_before rename to therapist_sheets');
    await go(['again', '--yes']);
    await done('h. started again after a remove');
    await old.query('drop table public.therapist_sheets');
    check((await run(['remove'])).code === 0 && (await login()) === 0 && (await count(old, 'pg_replication_slots')) === 0, '2: and when one is gone altogether', said.at(-1));
  } finally { await ending(w); }
}

// ── Criterion 6 without a log: where it stands, exactly, and why ──────────────────────────────
async function nolog() {
  const w = await world('nolog');
  try {
    const { run, go } = w;
    let { old } = w;
    await w.begin();
    const position = async () => (await old.query('select pg_current_wal_insert_lsn()::text as at')).rows[0].at;
    /** Does something on the old side in one transaction; answers between which positions it lies. */
    const once = async (work) => { const from = await position(); await old.query('begin'); await work(); await old.query('commit'); return [from, await position()]; };
    const lies = (lsn, [from, to]) => lsnNumber(lsn) > lsnNumber(from) && lsnNumber(lsn) < lsnNumber(to);
    const behind = async (sql, params) => { await w.fresh.query('begin'); await w.fresh.query('set local session_replication_role = replica'); await w.fresh.query(sql, params); await w.fresh.query('commit'); };
    const stopped = async (pattern) => until(`status to say ${pattern}`, async () => { const r = await run(['status']); return pattern.test(r.text) ? r : null; }, 90000, 500);
    const stands = async () => { const [a, b] = [await w.open(w.env.OLD_DATABASE_URL), await w.open(w.env.DATABASE_URL)]; try { return await standsAt({ old: a, fresh: b }); } finally { await Promise.all([a.end(), b.end()]); } };

    // Several wait; the first ones arrive and are not confirmed, then one is refused, then good ones follow.
    await go(['stop']);
    await behind("insert into public.users (id, email, role) values ($1, 'in-the-way@example.invalid', 'client')", [idOf('users', 7003)]);
    const good = [];
    for (const n of [7001, 7002]) good.push(await once(() => more(old, 'users', n, n)));
    const bad = await once(() => more(old, 'users', 7003, 7003));
    for (const n of [7004, 7005, 7006]) await once(() => more(old, 'users', n, n));
    // It tries again only after a minute, so that the state right after the refusal can be looked at.
    await w.fresh.query("alter system set wal_retrieve_retry_interval = '60s'");
    await w.fresh.query('select pg_reload_conf()');
    check(/the first change that waits was refused/.test((await go(['resume'])).text), '6: resume says when the first change is refused again at once', said.at(-1));
    const arrivedNot = async () => [await count(w.fresh, 'public.users', `id in ('${idOf('users', 7001)}', '${idOf('users', 7002)}')`), await count(w.fresh, 'public.users', `id in ('${idOf('users', 7004)}', '${idOf('users', 7005)}', '${idOf('users', 7006)}')`)];
    const exact = async (when) => {
      const s = await stopped(/STOPPED AT A CLASH/);
      const waiting = await waitingUpTo(old, null);
      const { transaction } = await stands();
      const told = /--yes=(\S+)/.exec((await run(['skip'])).text)?.[1];
      const ahead = waiting.filter((t) => good.some((g) => lies(t.lsn, g))).length;
      check(s.text.includes(`Table: users. Row: ${idOf('users', 7003)}. Kind: a row with the same id`) && lies(transaction.lsn, bad) && told === transaction.lsn && same(await arrivedNot(), [2, 0]), `6: ${when}: of ${waiting.length} waiting transactions it names the one that was refused, though ${ahead} in front of it arrived and were not confirmed`, [s.text, transaction.lsn, bad, told, await arrivedNot()]);
      return ahead;
    };
    check((await exact('several wait')) > 0, '6: so the first one in the slot would have been the wrong one: a good row dropped');
    await w.fresh.query('alter system reset wal_retrieve_retry_interval');
    await w.fresh.query('select pg_reload_conf()');
    await exact('while it tries again and again');
    await asInLog(w, 'several wait');
    w.server('kill', 'new');
    w.server('start', 'new');
    w.fresh = await until('the new server', () => w.open(w.superuser.fresh));
    await exact('after the new server was killed and started again');
    w.server('kill', 'old');
    w.server('start', 'old');
    old = await until('the old server', () => w.open(w.superuser.old));
    w.old = old;
    await exact('after the old one was killed and started again');
    check((await run(['skip', `--yes=${good[0][1]}`, '--by=AB'])).code === 1 && (await count(w.fresh, 'production_upgrade.skipped_rows')) === 0, '6: another position is not skipped');

    // A look leaves nothing behind.
    const traces = async () => (await w.fresh.query("select (select count(*)::int from pg_class) as things, (select json_agg(json_build_object(sequencename, last_value) order by sequencename) from pg_sequences where schemaname = 'public') as numbers")).rows[0];
    const [t1, f1] = [await traces(), await countsOf(w.fresh, TABLES)];
    await run(['status']);
    check(same([await traces(), await countsOf(w.fresh, TABLES)], [t1, f1]), '6: status changes nothing on the new side: no table is left, no row changed and no number used up');

    // Passed over, exactly that one, and nothing else.
    const lsn = (await stands()).transaction.lsn;
    await go(['skip', `--yes=${lsn}`, '--by=AB']);
    await until('the later ones', async () => same(await arrivedNot(), [2, 3]));
    check((await w.fresh.query('select row_id from production_upgrade.skipped_rows')).rows.map((x) => x.row_id).join() === idOf('users', 7003), '6: skipped without the log: only that transaction, and the three behind it arrived');
    await go(['repair']);
    await w.healthy(90000);
    await w.equal('6: after a skip and a repair without the log');

    // The other causes. Each is put right on the new side, and the copy goes on by itself.
    const [one, two] = [idOf('clients', 5), idOf('clients', 6)];
    const category = idOf('expense_categories', 77);
    const causes = [
      ['an empty value the new side does not allow', "update public.clients set location = coalesce(location, 'Made up'); alter table public.clients alter column location set not null", () => old.query('update public.clients set location = null where id = $1', [one]),
        `Table: clients. Row: ${one}. Kind: a value is empty`, 'Column: clients.location', 'alter table public.clients alter column location drop not null'],
      ['a value a rule of the new side does not allow', "alter table public.clients add constraint made_up_rule check (location <> 'Nowhere') not valid", () => old.query("update public.clients set location = 'Nowhere' where id = $1", [one]),
        `Table: clients. Row: ${one}. Kind: a value is not one the new side allows`, 'Rule: made_up_rule', 'alter table public.clients drop constraint made_up_rule'],
      ['a value that is too long', 'alter table public.expense_categories alter column name type varchar(60)', () => old.query('insert into public.expense_categories (id, name) values ($1, $2)', [category, 'x'.repeat(61)]),
        `Table: expense_categories. Row: ${category}. Kind: a value is too long`, 'Column: expense_categories.name', 'alter table public.expense_categories alter column name type text'],
      ['a value that may be there once, whatever its capitals', `update public.clients set location = 'TWICE' where id = '${two}'; create unique index made_up_once on public.clients (lower(location)) where lower(location) = 'twice'`, () => old.query("update public.clients set location = 'Twice' where id = $1", [one]),
        `Table: clients. Row: ${one}. Kind: another row`, `In the way on the new side: clients ${two}`, 'drop index public.made_up_once'],
      ['a row whose id changes to one that is there', `insert into public.expense_categories (id, name) values ('${idOf('expense_categories', 78)}', 'Made up, in the way')`, () => old.query('update public.expense_categories set id = $1 where id = $2', [idOf('expense_categories', 78), category]),
        `Table: expense_categories. Row: ${idOf('expense_categories', 78)}. Kind: a row with the same id`, 'Answer: 1 ', `delete from public.expense_categories where id = '${idOf('expense_categories', 78)}'`],
      ['a table the new side does not have', 'alter table public.expense_categories rename to made_up_name', () => old.query("update public.expense_categories set name = 'Made-up change' where id = $1", [idOf('expense_categories', 78)]),
        'Table: expense_categories.', 'Kind: the new side does not have the table', 'alter table public.made_up_name rename to expense_categories'],
    ];
    for (const [n, [what, before, does, first, second, after]] of causes.entries()) {
      await behind(before);
      const where = await once(async () => { await more(old, 'users', 7100 + n, 7100 + n); await does(); });
      const s = await stopped(/STOPPED AT A CLASH/);
      check(s.text.includes(first) && s.text.includes(second) && lies((await stands()).transaction.lsn, where), `6: ${what}: table, row and reason, and the right transaction`, s.text);
      await asInLog(w, what);
      await behind(after);
      await w.healthy(90000);
      // What was changed on the new side only to make the case.
      const { tables } = await compare({ old, fresh: w.fresh });
      for (const t of tables) for (const x of [...t.missing, ...t.differ, ...t.extra]) await go(['repair', t.table, x]);
    }
    await w.equal('6: after all of them');

    // Changes of a row that was passed over: they change nothing on the new side, and Postgres notes nothing for them.
    const [lost1, lost2] = [idOf('expense_categories', 801), idOf('expense_categories', 802)];
    const name = (id, to) => old.query('update public.expense_categories set name = $1 where id = $2', [to, id]);
    const long = (id) => old.query('insert into public.expense_categories (id, name) values ($1, $2)', [id, 'x'.repeat(61)]);
    const skipIt = async () => { const { transaction } = await stands(); return [transaction.lsn, (await go(['skip', `--yes=${transaction.lsn}`, '--by=AB'])).text]; };
    await behind('alter table public.expense_categories alter column name type varchar(60)');
    const refused = [await once(() => long(lost1))];
    await stopped(/STOPPED AT A CLASH/);
    await once(() => name(lost1, 'Made up, put right'));
    await once(async () => { await name(lost1, 'Made up, once more'); await name(lost1, 'Made up, and again'); });
    refused.push(await once(() => long(lost2)));
    refused.push(await once(() => name(lost1, 'y'.repeat(61)))); // the row is not there, and Postgres refuses it all the same
    await once(() => more(old, 'users', 7020, 7020));
    const skipped = [(await skipIt())[0]];
    const second = await stopped(new RegExp(`Row: ${lost2}\\. Kind: a value is too long`));
    const at2 = await stands();
    check(lies(at2.transaction.lsn, refused[1]) && at2.passed.length === 2, '6: after a skip, two later changes of the skipped row are stepped over, and the next refused one is named', [second.text, at2.transaction.lsn, refused, at2.passed.length]);
    await asInLog(w, 'behind two changes that change nothing');
    const [lsn2, text2] = await skipIt();
    skipped.push(lsn2);
    check(/2 transaction\(s\) in front of it/.test(text2), '6: skip lets the copy get past those two first', text2);
    const third = await stopped(new RegExp(`Row: ${lost1}\\. Kind: a value is too long`));
    check(lies((await stands()).transaction.lsn, refused[2]) && /Column: expense_categories\.name/.test(third.text), '6: a value that does not fit is not stepped over, though its row is not there: Postgres refuses it before it looks', third.text);
    await asInLog(w, 'a change of a row that is not there');
    skipped.push((await skipIt())[0]);
    await until('the good one behind them', async () => (await count(w.fresh, 'public.users', `id = '${idOf('users', 7020)}'`)) === 1);
    const noted = (await w.fresh.query("select array_agg(distinct lsn::text) as l from production_upgrade.skipped_rows where table_name = 'expense_categories' and repaired_at is null")).rows[0].l;
    check(same([...noted].sort(), [...skipped].sort()) && skipped.every((x, i) => lies(x, refused[i])), '6: written down are the three refused ones and no other', [noted, skipped, refused]);
    await behind('alter table public.expense_categories alter column name type text');
    await go(['repair']);
    await w.healthy(90000);
    await w.equal('6: after the three skips and a repair');
    // A change that still has to arrive is never stepped over.
    await go(['stop']);
    await behind('delete from public.expense_categories where id = $1', [lost2]);
    await once(() => name(lost2, 'Made up, nothing to change'));
    const real = await once(() => name(lost1, 'Made up, a real change'));
    await once(() => old.query('delete from public.expense_categories where id = $1', [lost2]));
    const at4 = await stands();
    check(lies(at4.transaction.lsn, real) && at4.passed.length === 1, '6: a change to a row that is there is where the copy stands, behind one that changes nothing', at4);
    await go(['resume']);
    await w.healthy(90000);
    await w.equal('6: and it arrives');

    // Something no row explains: the place is said, the reason not, and nothing is dropped for it.
    await w.fresh.query("create function public.made_up_stop() returns trigger language plpgsql as $$ begin raise exception 'made up'; end $$; create trigger made_up_stop before insert on public.users for each row execute function public.made_up_stop(); alter table public.users enable always trigger made_up_stop");
    const odd = await once(() => more(old, 'users', 7010, 7010));
    const s = await stopped(/^STOPPED\. /m);
    const at = /It stands at the transaction (\S+) of the old side: 1 change\(s\), in users\./.exec(s.text);
    check(s.code === 1 && at && lies(at[1], odd) && /The reason is not known/.test(s.text) && /Answer: 10 /.test(s.text), '6: a reason no row explains: status names the transaction and its table, and says that the reason is not known', s.text);
    show('status, reason not known:', s.text);
    check((await run(['skip'])).code === 1 && (await run(['skip', `--yes=${at?.[1]}`, '--by=AB'])).code === 1 && (await count(w.fresh, 'public.users', `id = '${idOf('users', 7010)}'`)) === 0 && (await count(w.fresh, 'production_upgrade.skipped_rows', 'repaired_at is null')) === 0, '6: and skip drops nothing for a reason nobody knows', said.at(-1));
    // Without the right to ask, it guesses nothing.
    await w.fresh.query('revoke execute on function production_upgrade.copy_applied_to() from koott_owner');
    const blind = await stopped(/may not ask how far the new side has come/);
    check(blind.code === 1 && /rights\.js/.test(blind.text) && !/It stands at/.test(blind.text) && (await run(['skip'])).code === 1, '6: without the right to ask the position, status says so and names the command, and skip does nothing', blind.text);
    await w.giveRights();
    await w.fresh.query('drop trigger made_up_stop on public.users; drop function public.made_up_stop()');
    await w.healthy(90000);
    await w.equal('6: it went on by itself');

    // The rights are no wider than that.
    const owner = await w.open(w.env.DATABASE_URL);
    const may = async (sql) => refusedBy(owner, sql);
    const wide = [await may("select pg_replication_origin_progress('x', false)"), await may("select pg_replication_origin_advance('x', '0/1')"), await may('select * from pg_replication_origin_status')];
    check(wide.every((x) => /^42501/.test(x)) && /^42501/.test(await (async () => { await w.fresh.query('begin; set local role service_role'); const x = await refusedBy(w.fresh, 'select production_upgrade.copy_applied_to()'); await w.fresh.query('rollback'); return x; })()), '9: koott_owner may ask that one position and move none, and the API\'s role not even that', wide);
  } finally { await ending(w); }
}

// ── A clash during the first load, a pause past the limit, restarts, a cut line ───────────────
async function lost() {
  const w = await world('lost', { limitMb: 64 });
  try {
    const { old, fresh, run, go } = w;
    // The first load meets a word in a time that was written after start had looked.
    await w.giveRights();
    await go(['start']);
    await go(['stop']);
    await go(['remove']);
    await old.query("update public.sessions set scheduled_time = 'evening' where id = $1", [idOf('sessions', 3)]);
    const times = require('../../scripts/production-upgrade/times');
    const real = times.run;
    times.run = async () => 0; // as if it came between the look and the load
    try { await go(['again', '--yes']); } finally { times.run = real; }
    const stuck = await until('the clash', async () => { const r = await run(['status']); return /STOPPED AT A CLASH/.test(r.text) ? r : null; }, 90000);
    show('status:', stuck.text);
    check(/during the first load/.test(stuck.text) && stuck.text.includes(`Table: sessions. Row: ${idOf('sessions', 3)}.`) && /Column: sessions.scheduled_time/.test(stuck.text) && !/evening/.test(stuck.text), '6: a clash in the first load names the table, the row and the column', stuck.text);
    await asInLog(w, 'a clash in the first load');
    check(secondsIn(stuck.text) === null, 'alarm: during the first load there is no line', stuck.text);
    check((await run(['skip'])).code === 1 && /during the first load/.test(said.at(-1)), '6: there is nothing to skip then', said.at(-1));
    // Half loaded: whatever is done with the copy, the site does not get it.
    const half = async (what) => { const r = await run(['open']); check(r.code === 1 && /1 table\(s\) were never fully loaded: sessions/.test(r.text), `8: writes are not opened over a half loaded database: ${what}`, r.text); };
    await go(['stop']);
    await half('stopped');
    await go(['remove']);
    await half('the copy removed');
    times.run = async () => 0;
    try { await go(['again', '--yes']); } finally { times.run = real; }
    await until('the clash again', async () => /STOPPED AT A CLASH/.test((await run(['status'])).text), 90000);
    await old.query("update public.sessions set scheduled_time = '18:30' where id = $1", [idOf('sessions', 3)]);
    await w.healthy(90000);
    await w.equal('6: corrected on the old side, the first load goes on by itself');

    // Rows only the new side has, which must live through a new start.
    await fresh.query("insert into public.booking_attribution (payment_id, client_id) values ($1, $2)", [idOf('payments', 2), idOf('clients', 2)]);

    const taking = bookings(w);
    // The new database is off for a short while, then the old one starts anew, then the line is cut.
    w.server('stop', 'new');
    const off = await run(['status']);
    check(off.code === 1 && /The new database could not be reached/.test(off.text) && /The old side holds/.test(off.text), '7: with the new database off, status says so, and how much the old side holds', off.text);
    check(secondsIn(off.text) === null, 'alarm: with a database away there is no line', off.text);
    show('status, new database off:', off.text);
    await sleep(8000);
    w.server('start', 'new');
    w.fresh = await until('the new server', () => w.open(w.superuser.fresh));
    await w.healthy(90000);
    w.server('restart', 'old');
    w.old = await until('the old server', () => w.open(w.superuser.old));
    await w.healthy(90000);
    check(true, '7: the new database was off, then the old one started anew: each time the copy caught up by itself');
    w.cut();
    const cutFrom = Date.now();
    const apart = await until('the cut line to be reported', async () => { const r = await run(['status']); return /does not reach the old one/.test(r.text) ? r : null; }, 170000);
    show('status, line cut:', apart.text);
    check(apart.code === 1, '7: a cut line is reported');
    check(secondsIn(apart.text) > 0 && about(secondsIn(apart.text), cutFrom), 'alarm: with the line cut it is as long as bookings wait', [apart.text, Date.now() - cutFrom]);
    w.mend();
    await w.healthy(120000);
    const n = await taking.stop();
    await w.healthy();
    check(n.made > 50, `7: the old side took ${n.made} bookings throughout; ${n.failed} tries failed, while it was starting anew itself`, n);
    const pairNow = { old: w.old, fresh: w.fresh };
    const eq = async (what) => { const r = await compare(pairNow); check(r.equal, `${what}: equal, ${r.tables.reduce((s, t) => s + t.rows[0], 0)} rows, every value`, r.tables.filter((t) => t.missing.length || t.extra.length || t.differ.length).map((t) => t.table)); };
    await eq('7: after all three');

    // Past the limit.
    w.server('stop', 'new');
    const taking2 = bookings(w, { from: 600000 });
    let warned = '';
    for (let i = 0; i < 12; i += 1) { await w.old.query("update public.wix_bookings set payload = payload || jsonb_build_object('again', $1::int, 'more', (select jsonb_agg(md5(random()::text)) from generate_series(1, 3000)))", [i]); await w.old.query('checkpoint'); if (!warned) { const r = await run(['status']); if (r.code === 4) warned = r.text; else if (r.code !== 1) throw new Error(r.text); } }
    check(/The live database's own disk holds \d+ MB for the copy, and 16 MB is the most agreed/.test(warned) && /copy\.js remove --old-side-only --leave=all/.test(warned), '7: before the limit is reached status says ACT NOW, with a code of its own', warned);
    show('status, too much waits:', warned);
    await w.old.query("update public.wix_bookings set payload = payload - 'more' - 'again'");
    w.server('start', 'new');
    w.fresh = await until('the new server', () => w.open(w.superuser.fresh));
    pairNow.fresh = w.fresh;
    const gone = await run(['status']);
    show('status, past the limit:', gone.text);
    check(gone.code === 1 && /^LOST/m.test(gone.text) && !/HEALTHY|caught up/i.test(gone.text) && /Answer: 7 /.test(gone.text), '7: a pause past the limit is reported as lost', gone.text);
    check(secondsIn(gone.text) === null, 'alarm: with the slot lost there is no line', gone.text);
    check((await run(['resume'])).code === 1 && /Only node scripts\/database-copy\/copy\.js again helps/.test(said.at(-1)), '7: and the copy does not go on as if nothing were missing', said.at(-1));
    const t0 = Date.now();
    // As if the site had been opened: only by going back to the old system, which empties and forgets.
    await w.fresh.query("insert into public.old_system_handover (opened_at, razorpay_held, razorpay_held_by, razorpay_held_at) values (now(), 5000, 'AB', now())");
    const rowsHere = await count(w.fresh, 'public.sessions');
    check((await run(['again', '--yes'])).code === 1 && /the site was opened on/.test(said.at(-1)) && (await run(['again', '--old-system-leads-again'])).code === 1 && /WOULD BE LOST: /.test(said.at(-1)) && (await count(w.fresh, 'public.sessions')) === rowsHere, '8: once the site was opened, starting over needs its own word, and says first what would be lost', said.at(-1));
    const over = await go(['again', '--old-system-leads-again', '--yes']);
    check(/Forgotten: the site was opened on .* and Razorpay held 5000\.00 rupees then \(AB\)/.test(over.text) && (await count(w.fresh, 'public.old_system_handover')) === 0, '8: then it starts over, and prints the moment and the amount it forgets', over.text);
    await w.healthy(120000);
    await go(['fill-in']);
    const m = await taking2.stop();
    await w.healthy();
    await eq(`7: one command started again from empty, in ${Math.round((Date.now() - t0) / 1000)} s`);
    check(m.failed === 0 && m.made > 5, `7: the old side took ${m.made} bookings meanwhile, and none failed`, m);
    check((await count(w.fresh, 'public.booking_attribution')) === 1 && (await w.fresh.query("select count(*)::int as n from pg_constraint where contype = 'f' and not convalidated and conrelid = 'public.booking_attribution'::regclass")).rows[0].n === 0, '7: a row only the new side has, which points at a copied one, is still there, and its link is checked again');
    const checked = await w.step('check', w.env.DATABASE_URL);
    check(checked.code === 0, '7: and the new structure still passes check.js while the copy runs', checked.text);
    // The new database is gone for good.
    w.server('stop', 'new');
    check((await run(['remove', '--old-side-only'])).code === 0 && same(await added(w.old).then((a) => [a.publications, a.slots]), [[], []]), '2: with the new database gone, the old side can still be cleaned alone', said.at(-1));
  } finally { await ending(w); }
}

// ── Criterion 1 at production's size ──────────────────────────────────────────────────────────
async function full() {
  const w = await world('full', { size: FULL, limitMb: 4096 });
  try {
    const { old, fresh, go, run } = w;
    const size = (await old.query('select pg_size_pretty(pg_database_size(current_database())) as s')).rows[0].s;
    console.log(`     ${w.rows} made-up rows, ${size}`);
    await w.giveRights();
    const writer = await w.open(w.superuser.old);
    let begun = null;
    let [changed, refunded] = [0, 0];
    let loading = 0;
    const watching = (async () => {
      while (!begun) { if ((await old.query('select 1 from pg_replication_slots where slot_name = $1', [NAME])).rowCount) begun = Date.now(); else await sleep(20); }
    })();
    const starting = go(['start']);
    await watching;
    const notDone = async () => count(fresh, 'pg_subscription_rel', "srsubstate <> 'r'").then(async (n) => n > 0 || (await count(fresh, 'pg_subscription_rel')) === 0);
    const step = async (work) => { if (await notDone()) loading += 1; await work(); };
    for (let i = 0; i < 20; i += 1) {
      await step(async () => { for (let k = 0; k < 10; k += 1) await book(writer, 100000 + i * 10 + k, FULL); });
      changed += (await writer.query('update public.sessions set notes = $1, status = $2 where id = any($3)', [`Changed ${i}`, 'rescheduled', [1, 2, 3, 4, 5].map((k) => idOf('sessions', i * 5 + k))])).rowCount;
      if (i < 10) refunded += (await writer.query("update public.payments set status = 'refunded' where id = $1", [idOf('payments', 30 + i)])).rowCount;
      if (i % 4 === 0) await deleteClient(writer, idOf('clients', 7001 + i * 7)); // each has a session, none of those changed here
    }
    const doneLoad = until('the first load', async () => !(await notDone()), 300000, 50);
    await doneLoad;
    const took = (Date.now() - begun) / 1000;
    await starting;
    await w.healthy(120000);
    check(loading > 0, `1: ${loading} of 20 groups of changes were made while the first load went on: 200 bookings with payments, 100 changed sessions, 10 refunds, 5 clients deleted with their rows`);
    console.log(`     TIME the first load of ${w.rows} rows (${size}) took ${took.toFixed(1)} s with these changes going on`);
    await w.equal('1: production\'s size, after the old side went quiet');
    const counts = {};
    for (const t of ['users', 'clients', 'psychologists', 'packages', 'sessions', 'payments', 'commission_history', 'payouts', 'client_packages', 'assessment_submissions', 'availability', 'audit_logs', 'therapist_sheets', 'wix_bookings']) counts[t] = await count(fresh, `public.${t}`);
    console.log(`     on the new side: ${Object.entries(counts).map(([t, n]) => `${t} ${n}`).join(', ')}`);
    const kept = [await count(old, 'public.sessions', "notes like 'Changed %'"), await count(fresh, 'public.sessions', "notes like 'Changed %'")];
    check(changed === 100 && refunded === 10 && same(kept, [100, 100]) && (await count(fresh, 'public.clients')) === FULL.clients + 2 - 5, '1: the changes are among them', [changed, refunded, kept, counts]);
    const t1 = Date.now();
    await old.query("update public.users set email = 'late@example.invalid' where id = $1", [idOf('users', 77)]);
    await until('the change', () => count(fresh, 'public.users', "email = 'late@example.invalid'"), 10000, 10);
    check(true, `1: a change after that appears after ${Date.now() - t1} ms`);
    check((await count(fresh, 'public.analytics_outbox')) === 0, `4: ${await count(fresh, 'public.payments')} payments arrived and the conversion queue is empty`);
    const t2 = Date.now();
    const filled = await go(['fill-in']);
    console.log(`     TIME the fill-in took ${((Date.now() - t2) / 1000).toFixed(1)} s`);
    show('fill-in:', filled.text.split('\n').filter((l) => !/^for staff/.test(l)).join('\n'));
    await w.healthy();
    const t3 = Date.now();
    await w.equal('5: after the fill-in at production\'s size');
    console.log(`     TIME comparing every value twice took ${((Date.now() - t3) / 1000).toFixed(1)} s`);
    check((await run(['remove'])).code === 0, '2: removed', said.at(-1));
  } finally { await ending(w); }
}
async function deleteClient(client, key) {
  await client.query('begin');
  const { rows: s } = await client.query('select id from public.sessions where client_id = $1', [key]);
  const ids = s.map((r) => r.id);
  await client.query('delete from public.receipts where payment_id in (select id from public.payments where client_id = $1 or session_id = any($2))', [key, ids]);
  await client.query('delete from public.commission_history where session_id = any($1)', [ids]);
  await client.query('delete from public.payments where client_id = $1 or session_id = any($2)', [key, ids]);
  await client.query('delete from public.client_packages where client_id = $1', [key]);
  await client.query('delete from public.sessions where client_id = $1', [key]);
  const { rows: [c] } = await client.query('delete from public.clients where id = $1 returning user_id', [key]);
  await client.query('delete from public.users where id = $1', [c.user_id]);
  await client.query('commit');
}

// ── Criterion 7: ten minutes ──────────────────────────────────────────────────────────────────
async function pause() {
  const w = await world('pause');
  try {
    await w.begin();
    const taking = bookings(w, { everyMs: 500 });
    w.server('stop', 'new');
    const from = Date.now();
    await sleep(5 * 60000);
    const half = await w.run(['status']);
    await sleep(10 * 60000 - (Date.now() - from));
    const end = await w.run(['status']);
    show('status after 10 minutes:', end.text);
    check([half, end].every((r) => r.code === 1 && /The new database could not be reached/.test(r.text) && /The old side holds/.test(r.text)), '7: during the ten minutes status says what is wrong and how much the old side holds', [half.text, end.text]);
    w.server('start', 'new');
    const back = Date.now();
    w.fresh = await until('the new server', () => w.open(w.superuser.fresh));
    await w.healthy(120000);
    check(true, `7: after ${Math.round((back - from) / 1000)} s off, the copy caught up by itself in ${((Date.now() - back) / 1000).toFixed(1)} s, the server's own start included`);
    const n = await taking.stop();
    await w.healthy();
    const r = await compare({ old: w.old, fresh: w.fresh });
    check(r.equal && n.failed === 0, `7: equal, ${r.tables.reduce((s, t) => s + t.rows[0], 0)} rows, every value; the old side took ${n.made} bookings throughout and none failed`, n);
  } finally { await ending(w); }
}

// ── Supabase's own server as the old side ─────────────────────────────────────────────────────
const PROJECT = '.abcdefghijklmnopqrst';
/**
 * A stand-in for Supabase's session pooler: it knows a login by the project at the end of its name,
 * takes that off, and passes no start-up option on. One session of the server for each client.
 */
async function sessionPooler(port) {
  const users = new Set();
  const server = net.createServer((client) => {
    client.on('error', () => {});
    client.once('data', (first) => {
      const words = first.toString('utf8', 8, first.readInt32BE(0) - 2).split('\0');
      const given = Object.fromEntries(words.flatMap((w, i) => (i % 2 ? [] : [[w, words[i + 1]]])));
      if (!given.user?.endsWith(PROJECT)) { client.destroy(); return; }
      users.add(given.user);
      const body = Buffer.from(`user\0${given.user.slice(0, -PROJECT.length)}\0database\0${given.database}\0\0`);
      const head = Buffer.alloc(8);
      head.writeInt32BE(body.length + 8, 0);
      head.writeInt32BE(196608, 4);
      const up = net.connect(port, '127.0.0.1');
      up.on('error', () => client.destroy());
      up.write(Buffer.concat([head, body]));
      client.pipe(up).pipe(client);
    });
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  return { port: server.address().port, users, close: () => server.close() };
}

async function supabase() {
  const w = await world('supabase', { oldImage: 'supabase' });
  try {
    const me = await w.open(w.env.OLD_DATABASE_URL);
    const { rows: [who] } = await me.query('select rolname, rolsuper, rolreplication, rolbypassrls, rolcreaterole, version() as v from pg_roles where rolname = current_user');
    console.log(`     the old side: ${who.v.split(' on ')[0]}, as ${who.rolname}; superuser ${who.rolsuper}, streams ${who.rolreplication}, past row security ${who.rolbypassrls}, makes roles ${who.rolcreaterole}`);
    const before = [await added(w.old), await readStructure(w.old)];
    // As from AWS: every command reaches the old side through the session pooler, the new server directly.
    const u = new URL(w.env.OLD_DATABASE_URL);
    const pooler = await sessionPooler(Number(u.port));
    u.port = pooler.port;
    u.username += PROJECT;
    w.env.OLD_DATABASE_URL = u.toString();
    await w.begin();
    check(same([...pooler.users].sort(), [`${NAME}${PROJECT}`, `postgres${PROJECT}`]), '9: through a session pooler start signs in as both logins, each with the project at the end of its name', [...pooler.users]);
    check(!who.rolsuper, '9: on Supabase\'s own server its login `postgres`, no superuser, may start the copy: the login that reads past row security, the publication, the slot');
    await w.equal('1: from Supabase\'s server');
    await book(w.old, 1001);
    await w.healthy();
    await w.equal('1: and a later booking');
    await more(w.old, 'sessions', 7201, 7201, SMALL, { scheduled_time: "'evening'" });
    const stuck = await until('the clash', async () => { const r = await w.run(['status']); return /STOPPED AT A CLASH/.test(r.text) ? r : null; }, 90000);
    check(stuck.text.includes(`Row: ${idOf('sessions', 7201)}.`), '6: what waits in the slot can be read there, so a clash has its row', stuck.text);
    const waits = await w.run(['remove']);
    check(waits.code === 1 && waits.text.includes(`1 row(s) changed on the old side and never reached the new one: sessions ${idOf('sessions', 7201)}`), '8: remove names the row the copy never took, and removes nothing', waits.text);
    await w.go(['remove', '--leave=1']);
    check(same([await added(w.old), await readStructure(w.old)], before), '2: removed, nothing is left there');
    pooler.close();
  } finally { await ending(w); }
}

/** What was printed and logged holds no password and nothing of a row; then the pair goes. */
async function ending(w) {
  try {
    const text = said.join('\n');
    const secrets = w.secrets.filter((s) => text.includes(s));
    const people = [/@example\.invalid/, /\+1202555/, /Client\d/, /Made-up (note|town|nickname|source)/i, /evening|noon/, /Sample\d* Therapist/, /made-up-new/].filter((p) => p.test(text));
    check(!secrets.length && !people.length, `9: ${said.length} answers of the commands hold no password, and no name, email, phone or note of a row`, [secrets.length, people.map(String)]);
    const logs = w.log() + w.oldLog();
    const copyWord = new URL(w.env.COPY_LOGIN_URL).password;
    const own = [w.env.OLD_DATABASE_URL, w.env.DATABASE_URL].map((u) => new URL(u).password).filter((p) => logs.includes(p)).length;
    // Supabase's image writes the password of its own first start into its log, before any of ours.
    check(!logs.includes(copyWord) && own === (w.name.endsWith('supabase') ? 1 : 0), '9: neither server\'s log holds the copy\'s password, or one of the logins its commands use', own);
  } finally { await w.close(); }
}

const PARTS = { main, clashes, nolog, lost, full, pause, supabase };
async function begin(part) {
  if (!PARTS[part]) { console.error(`Usage: node deploy/local-aws/proveCopy.js ${Object.keys(PARTS).join(' | ')}`); process.exit(2); }
  const started = Date.now();
  const name = `koott-copy-${part}`;
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { pairs.remove(name); process.exit(1); });
  try { await PARTS[part](); } catch (err) { check(false, `stopped: ${err.stack}`); if (said.length) console.log(`     last words of a command:\n${said.at(-1)}`); }
  pairs.remove(name);
  console.log(`${failed ? `${failed} FAILED, ` : 'All passed: '}${passed} checks in ${Math.round((Date.now() - started) / 1000)} s`);
  process.exit(failed ? 1 : 0);
}

if (require.main === module) begin(process.argv[2]);
