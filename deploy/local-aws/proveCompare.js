#!/usr/bin/env node
/**
 * Proves that the comparison of the old and the new database can be trusted (story 2.2), on two
 * Postgres 17 servers of its own with made-up rows. Each part starts its pair and removes it:
 *
 *   node deploy/local-aws/proveCompare.js kinds     criteria 1, 2, 4, 5, 7 and 8, on a small set
 *   node deploy/local-aws/proveCompare.js live      criterion 3: 20 writes a second, the copy seconds behind
 *   node deploy/local-aws/proveCompare.js health    criterion 6: each cause, and what status says of it
 *   node deploy/local-aws/proveCompare.js full      criterion 9: three runs at production's size, with memory
 *
 * What each made difference must be called is written down in KINDS, before anything runs.
 * All that the commands print is kept, and at the end searched for what rows say, for passwords, for
 * addresses and for fingerprints. Exit 0 when all pass.
 */
const { spawn, spawnSync } = require('child_process');
const path = require('path');
const pairs = require('./copyPair');
const { more, idOf, FULL, SMALL } = require('./madeUpProduction');
const { TABLES, PRODUCTION_COLUMNS, NAME, connect, leave } = require('../../scripts/database-copy/sides');
const { reading, typesOf, scan } = require('../../scripts/database-copy/look');
const { still } = require('../../scripts/database-copy/way');
const copy = require('../../scripts/database-copy/copy');

const { until, sleep } = pairs;
const PORTS = { kinds: 55520, live: 55523, full: 55526, health: 55529 };
const COPY = path.join(__dirname, '..', '..', 'scripts', 'database-copy', 'copy.js');
let passed = 0;
let failed = 0;
const said = [];
function check(ok, what, detail) {
  if (ok) passed += 1; else failed += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${!ok && detail !== undefined ? `\n       ${String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 3000)}` : ''}`);
  return ok;
}
const show = (title, text) => console.log(`     ${title}\n${text.split('\n').map((l) => `       | ${l}`).join('\n')}`);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const count = async (client, table, where = 'true') => Number((await client.query(`select count(*) as n from ${table} where ${where}`)).rows[0].n);
/** The lines of a report that name differences. */
const named = (text) => text.split('\n').filter((l) => /row\(s\) (differ|are missing|are only on)/.test(l)).sort();
const last = (text) => text.split('\n').at(-1);

async function world(part, more2 = {}) {
  const pair = await pairs.start({ name: `koott-match-${part}`, ports: { old: PORTS[part], fresh: PORTS[part] + 1 }, ...more2 });
  const run = async (argv, { env = {}, ...options } = {}) => {
    const lines = [];
    const code = await copy.run({ argv, env: { ...pair.env, ...env }, out: (l) => lines.push(l), ...options });
    const text = lines.join('\n');
    if (['compare', 'accept', 'history', 'status'].includes(argv[0])) said.push(text);
    return { code, text };
  };
  const go = async (argv, options) => { const r = await run(argv, options); if (r.code !== 0) throw new Error(`${argv.join(' ')}: ${r.text}`); return r; };
  const healthy = () => until('a healthy copy', async () => (await run(['status'])).code === 0, 120000, 500);
  /** On the new side behind the copy's back. */
  const behind = async (sql, params, client = pair.fresh) => {
    await client.query('begin; set local session_replication_role = replica');
    try { const r = await client.query(sql, params); await client.query('commit'); return r; } catch (err) { await client.query('rollback'); throw err; }
  };
  await pair.giveRights();
  await go(['start']);
  await healthy();
  return { ...pair, run, go, healthy, behind };
}

const S = (n) => idOf('sessions', n);
/** Criterion 2: [what, the change on the new side, the one line it must be called by]. Written before the first run. */
const KINDS = [
  ['a session price changed from 1500 to 1500.005', async (w) => w.behind('update public.sessions set price = 1500.005 where id = $1', [S(1)]), [`sessions: 1 row(s) differ: ${S(1)} (price)`]],
  ['100 added to one payment and taken from another', async (w) => { await w.behind('update public.payments set amount = amount + 100 where id = $1', [idOf('payments', 1)]); await w.behind('update public.payments set amount = amount - 100 where id = $1', [idOf('payments', 2)]); },
    [`payments: 2 row(s) differ: ${[idOf('payments', 1), idOf('payments', 2)].sort().map((x) => `${x} (amount)`).join(', ')}`]],
  ['one client deleted', async (w) => w.behind('delete from public.clients where id = $1', [idOf('clients', 5)]), [`clients: 1 row(s) are missing on the new side: ${idOf('clients', 5)}`]],
  ['one payout added', async (w) => w.behind("insert into public.payouts (id, psychologist_id, payout_date, total_commission, tds_amount, tds_percentage, net_payout, status) values ($1, $2, '2025-09-01', 1, 0, 0, 1, 'paid')", [idOf('payouts', 900), idOf('psychologists', 1)]), [`payouts: 1 row(s) are only on the new side: ${idOf('payouts', 900)}`]],
  ["a space at the end of a therapist's description", async (w) => w.behind("update public.psychologists set description = description || ' ' where id = $1", [idOf('psychologists', 3)]), [`psychologists: 1 row(s) differ: ${idOf('psychologists', 3)} (description)`]],
  ['an empty text where the old side has no value', async (w) => w.behind("update public.assessment_submissions set phone = '' where id = $1", [idOf('assessment_submissions', 2)]), [`assessment_submissions: 1 row(s) differ: ${idOf('assessment_submissions', 2)} (phone)`]],
  ['one field changed inside a Wix booking payload', async (w) => w.behind("update public.sessions set wix_payload = jsonb_set(wix_payload, '{contact,email}', '\"other@example.invalid\"') where id = $1", [S(2)]), [`sessions: 1 row(s) differ: ${S(2)} (wix_payload)`]],
];
const TOGETHER = [KINDS[1][2][0], KINDS[2][2][0], KINDS[3][2][0], KINDS[4][2][0], KINDS[5][2][0], `sessions: 2 row(s) differ: ${[`${S(1)} (price)`, `${S(2)} (wix_payload)`].sort().join(', ')}`].sort();
const TOUCHED = [['sessions', S(1)], ['payments', idOf('payments', 1)], ['payments', idOf('payments', 2)], ['clients', idOf('clients', 5)], ['payouts', idOf('payouts', 900)], ['psychologists', idOf('psychologists', 3)], ['assessment_submissions', idOf('assessment_submissions', 2)], ['sessions', S(2)]];

async function kinds() {
  const w = await world('kinds');
  try {
    await equal(w);
    await differences(w);
    await notCompared(w);
    await acceptedOnes(w);
    await onlyReads(w);
    await days(w);
    await ending(w);
  } finally { await w.close(); }
}

// ── Criterion 1 ───────────────────────────────────────────────────────────────────────────────
async function equal(w) {
  const { old, fresh, run, go } = w;
  await old.query("update public.sessions set price = 1500, scheduled_time = '10:30' where id = $1", [S(1)]);
  await old.query("update public.psychologists set description = 'Made-up text' where id = $1", [idOf('psychologists', 3)]);
  await old.query("update public.payments set amount = 1500 where id = $1", [idOf('payments', 4)]);
  await w.healthy();
  await w.behind("update public.payments set amount = 1500.00, created_at = (created_at at time zone 'Asia/Kolkata')::text::timestamp at time zone 'Asia/Kolkata' where id = $1", [idOf('payments', 4)]);
  const [there, here] = [(await old.query("select s.scheduled_time::text as t, p.amount::text as a from public.sessions s, public.payments p where s.id = $1 and p.id = $2", [S(1), idOf('payments', 4)])).rows[0], (await fresh.query("select s.scheduled_time::text as t, p.amount::text as a from public.sessions s, public.payments p where s.id = $1 and p.id = $2", [S(1), idOf('payments', 4)])).rows[0]];
  check(same([there, here], [{ t: '10:30', a: '1500' }, { t: '10:30:00', a: '1500.00' }]), '1: one side holds 10:30 and 1500, the other 10:30:00 and 1500.00', [there, here]);
  // Whoever connects gets another zone, form of a date, digits and form of an interval on each side.
  const [oldDb, freshDb] = [w.env.OLD_DATABASE_URL, w.env.DATABASE_URL].map((u) => new URL(u).pathname.slice(1));
  for (const [c, db, zone, form, digits] of [[old, oldDb, 'America/New_York', 'SQL, DMY', 0], [fresh, freshDb, 'Asia/Kolkata', 'German', 3]]) await c.query(`alter database ${db} set timezone = '${zone}'; alter database ${db} set datestyle = '${form}'; alter database ${db} set extra_float_digits = ${digits}; alter database ${db} set intervalstyle = 'sql_standard'`);
  const r = await run(['compare']);
  show('compare, equal:', r.text);
  check(r.code === 0 && /^match: \d+ rows in 37 table\(s\), every value\.$/.test(last(r.text)), '1: equal databases say match, exit 0, with other settings on each side', r.text);
  const lines = r.text.split('\n');
  const without = TABLES.filter((t) => !lines.some((l) => l.startsWith(`${t}: rows `) && l.endsWith('on both sides')));
  const { rows: money } = await old.query("select table_name as t, column_name as c from information_schema.columns where table_schema = 'public' and data_type = 'numeric' and table_name = any($1)", [TABLES]);
  const wanted = new Map();
  for (const { t, c } of money) {
    const total = async (client) => (await client.query(`select trim_scale(coalesce(sum("${c}"), 0))::text as s from public."${t}"`)).rows[0].s;
    const [a, b] = [await total(old), await total(fresh)];
    if (a !== b) throw new Error('the totals are not what this proof needs');
    wanted.set(`${t}.${c}`, a);
  }
  const wrong = money.filter(({ t, c }) => { const at = lines.findIndex((l) => l.startsWith(`${t}: rows `)); const next = lines.findIndex((l, i) => i > at && !l.startsWith('  ')); return !lines.slice(at, next).includes(`  total of ${c}: ${wanted.get(`${t}.${c}`)} on both sides`); });
  check(!without.length && money.length > 30 && !wrong.length, `1: the count of each of ${TABLES.length} tables and the total of each of ${money.length} amounts, both sides`, [without, wrong]);
  // Rows that point at a deleted record: worked out here with one statement of its own.
  const lost = (await fresh.query('select id::text as id from public.payments p where session_id is not null and not exists (select 1 from public.sessions s where s.id = p.session_id) order by 1')).rows.map((x) => x.id);
  check(lost.length > 0 && r.text.includes(`For staff, and no difference: ${lost.length} row(s) of payments point at a deleted record on both sides (session_id): ${lost.join(', ')}`), `5: ${lost.length} payment(s) that point at a deleted session are equal, and listed for staff`, [lost, r.text]);
  await go(['compare', 'payments']);
  check(/^match: \d+ rows in 1 table/.test(last(said.at(-1))), '1: and for one table', said.at(-1));
}

// ── Criterion 2 ───────────────────────────────────────────────────────────────────────────────
async function differences(w) {
  const { old, run } = w;
  const putBack = async (rows) => { for (const [t, x] of rows) { const r = await w.run(['repair', t, x]); if (r.code) throw new Error(r.text); } };
  for (const [what, make, lines] of KINDS) {
    await make(w);
    const r = await run(['compare']);
    check(r.code === 1 && same(named(r.text), [...lines].sort()) && last(r.text).startsWith('differ') && !/\bmatch\b/.test(r.text), `2: ${what}: ${lines.join('; ')}`, r.text);
    await putBack(TOUCHED.filter(([, x]) => lines.join().includes(x)));
  }
  check((await run(['compare'])).code === 0, '2: each put right with repair, the two are the same again', said.at(-1));
  for (const [, make] of KINDS) await make(w);
  const all = await run(['compare']);
  show('compare, all of them together:', all.text.split('\n').filter((l) => !/^(\w+: rows|  total)/.test(l)).join('\n'));
  check(all.code === 1 && same(named(all.text), TOGETHER), '2: and all together', all.text);
  const pay = /total of amount: (\S+) on both sides/.exec(all.text.split('payments: rows')[1] || '');
  check(Boolean(pay), '2: although the total of the payments is the same on both sides', all.text);
  await putBack(TOUCHED);
  // 5,000 rows.
  await more(old, 'audit_logs', 10001, 15000);
  await w.healthy();
  const all5000 = Array.from({ length: 5000 }, (_, i) => idOf('audit_logs', 10001 + i));
  await w.behind("update public.audit_logs set action = action || 'x' where id = any($1::uuid[])", [all5000]);
  const many = await run(['compare']);
  const line = named(many.text)[0] || '';
  const ids = [...line.matchAll(/([0-9a-f-]{36}) \(action\)/g)].map((m) => m[1]);
  check(many.code === 1 && named(many.text).length === 1 && line.startsWith('audit_logs: 5000 row(s) differ: ') && ids.length === 100 && new Set(ids).size === 100 && line.endsWith(' and 4900 more'), '2: of 5,000 rows the full count, the first 100 and that there are 4,900 more', line.slice(0, 300) + line.slice(-60));
  await w.behind("update public.audit_logs set action = left(action, -1) where id = any($1::uuid[])", [all5000]);
}

// ── Criterion 4 ───────────────────────────────────────────────────────────────────────────────
async function notCompared(w) {
  const { old, fresh, run, go, env } = w;
  const cannot = async (what, why, options, argv = ['compare']) => {
    const r = await run(argv, options);
    check(r.code === 2 && last(r.text).startsWith('could not compare: ') && why.test(r.text) && !/\bmatch\b/.test(r.text) && !/^differ/m.test(r.text), `4: ${what}: ${last(r.text).slice(0, 220)}`, r.text);
    return r;
  };
  const nowhere = (url) => { const u = new URL(url); u.port = '1'; return u.toString(); };
  await cannot('the old side unreachable', /the old database could not be reached/, { env: { OLD_DATABASE_URL: nowhere(env.OLD_DATABASE_URL) } });
  await cannot('the new side unreachable', /the new database could not be reached/, { env: { DATABASE_URL: nowhere(env.DATABASE_URL) } });
  await cannot('both unreachable', /the old and the new database could not be reached/, { env: { OLD_DATABASE_URL: nowhere(env.OLD_DATABASE_URL), DATABASE_URL: nowhere(env.DATABASE_URL) } });

  // Logins: the copy's own is enough for the old side.
  const as = (url, user, password) => { const u = new URL(url); u.username = user; u.password = password; return u.toString(); };
  const asCopy = as(env.OLD_DATABASE_URL, NAME, new URL(env.COPY_LOGIN_URL).password);
  check((await run(['compare'], { env: { OLD_DATABASE_URL: asCopy } })).code === 0, "7: the copy's own login, which may not write anywhere, is enough on the old side", said.at(-1));
  await old.query(`revoke select on public.payouts from ${NAME}`);
  await cannot('a table that cannot be read', /payouts could not be read on the old side.*42501/, { env: { OLD_DATABASE_URL: asCopy } });
  await old.query(`grant select on public.payouts to ${NAME}`);
  const word = 'made-up-reader-1234';
  for (const [c, all] of [[old, ''], [fresh, 'grant usage on schema production_upgrade to made_up_reader; grant all on all tables in schema production_upgrade to made_up_reader;']]) {
    await c.query(`create role made_up_reader login replication password '${word}'; grant usage on schema public to made_up_reader; grant select on all tables in schema public to made_up_reader; ${all}`);
    await c.query('set role made_up_reader; set row_security = on');
    const sees = await count(c, 'public.clients');
    await c.query('reset role; reset row_security');
    if (sees !== 0) throw new Error('row security hides nothing from this login');
  }
  const [oldAs, freshAs] = [as(env.OLD_DATABASE_URL, 'made_up_reader', word), as(env.DATABASE_URL, 'made_up_reader', word)];
  const HIDDEN = /row security hides rows from it/;
  await cannot('a login that sees no rows, on the old side', HIDDEN, { env: { OLD_DATABASE_URL: oldAs } });
  await cannot('the same on the new side', HIDDEN, { env: { DATABASE_URL: freshAs } });
  await cannot('the same on both sides, where nothing equals nothing', HIDDEN, { env: { OLD_DATABASE_URL: oldAs, DATABASE_URL: freshAs } });
  // The notes are read before the rows are. Without them, the rows themselves must refuse it on both sides.
  const blind = [];
  for (const url of [oldAs, freshAs]) { const c = await connect(url); try { await reading(c, async () => scan(c, 'clients', ['id'], { types: await typesOf(c, 'clients') })); blind.push('read'); } catch (err) { blind.push(err.code); } finally { await leave(c); } }
  check(same(blind, ['42501', '42501']), '4: a look at the rows themselves is an error for that login, on both sides, and never an empty table', blind);
  for (const c of [old, fresh]) await c.query('drop owned by made_up_reader; drop role made_up_reader');

  // Structure.
  const during = async (client, sql, undo, what, why) => { await client.query(sql); try { return await cannot(what, why); } finally { await client.query(undo); } };
  await during(old, 'create table public.gift_cards (id int primary key)', 'drop table public.gift_cards', 'a table nobody answered for', /the old side has 1 table\(s\) nobody has answered for: gift_cards/);
  await during(old, 'alter table public.clients add column nickname text', 'alter table public.clients drop column nickname', 'a column of the old side nobody answered for', /old side has a column nobody has answered for: clients\.nickname/);
  await during(fresh, 'alter table public.clients add column nickname text', 'alter table public.clients drop column nickname', 'a column of the new side nobody answered for', /new side has a column nobody has answered for: clients\.nickname/);
  await during(old, 'alter table public.clients rename column location to town', 'alter table public.clients rename column town to location', 'a column that is gone, named', /the old side has no column clients\.location/);
  await during(fresh, 'alter table public.free_assessments rename to other_name', 'alter table public.other_name rename to free_assessments', 'a table that is gone, named', /the new side has no table free_assessments/);
  await during(fresh, 'alter table public.payouts alter column net_payout type numeric(14,3)', 'alter table public.payouts alter column net_payout type numeric(12,2)', 'an amount of another type', /payouts\.net_payout is numeric\(14,3\) on the new side, and should be numeric\(12,2\)/);

  // The same id twice: by a child table read through its parent, and with the primary key gone.
  const paid = idOf('payments', 7);
  const twice = new RegExp(`payments has 1 id\\(s\\) more than once on the new side: ${paid}`);
  await fresh.query('create table public.payments_more () inherits (public.payments); alter table public.payments_more owner to koott_owner');
  await w.behind('insert into public.payments_more select * from public.payments where id = $1', [paid]);
  await cannot('a payment that is there twice, in a child table', twice);
  check((await run(['repair', 'payments', '*'])).code === 1 && twice.test(said.at(-1)), '4: nor does repair of the whole table go by one of the two', said.at(-1));
  await fresh.query('drop table public.payments_more');
  const { rows: keys } = await fresh.query("select conrelid::regclass::text as t, conname as name, pg_get_constraintdef(oid) as is from pg_constraint where conname = 'payments_pkey' or (contype = 'f' and confrelid = 'public.payments'::regclass) order by contype = 'f'");
  await fresh.query('alter table public.payments drop constraint payments_pkey cascade');
  await w.behind('insert into public.payments select * from public.payments where id = $1', [paid]);
  await cannot('a payment that is there twice, without a primary key', twice);
  await w.behind('delete from public.payments where ctid = (select max(ctid) from public.payments where id = $1)', [paid]);
  for (const k of keys) await fresh.query(`alter table ${k.t} add constraint ${k.name} ${k.is}`);
  check((await run(['compare'])).code === 0, '4: and there once again, they are the same', said.at(-1));

  // A server that ends the connection, or the statement, half way.
  for (const [side, client, how] of [['old', old, 'pg_terminate_backend'], ['new', fresh, 'pg_terminate_backend'], ['new', fresh, 'pg_cancel_backend']]) {
    const holds = await w.open(w.superuser[side === 'old' ? 'old' : 'fresh']);
    await holds.query('begin; lock table public.payments in access exclusive mode');
    const waits = "not l.granted and l.relation = 'public.payments'::regclass";
    const going = run(['compare']);
    await until('the comparison to get there', async () => (await count(client, 'pg_locks l', waits)) > 0, 20000, 30);
    await client.query(`select ${how}(l.pid) from pg_locks l where ${waits}`);
    const r = await going;
    await holds.query('rollback');
    await holds.end();
    const noted = (await fresh.query("select what, details->>'answer' as answer from production_upgrade.copy_notes where what = 'compared' or what like 'run %' order by at desc limit 1")).rows[0];
    check(r.code === 2 && last(r.text).startsWith('could not compare: ') && !/\bmatch\b/.test(r.text) && noted.answer === 'could not compare' && !(await count(fresh, 'production_upgrade.copy_notes', "what = 'compared' and details->>'answer' = 'match'")), `4: cut off half way (${how}, the ${side} side): ${last(r.text)}`, [r.text, noted]);
  }

  // Interrupted, for real: a process of its own.
  for (const signal of ['SIGTERM', 'SIGKILL']) {
    const holds = await w.open(w.superuser.fresh);
    await holds.query('begin; lock table public.payments in access exclusive mode');
    const before = await count(fresh, 'production_upgrade.copy_notes', "what like 'run %'");
    const child = spawn(process.execPath, [COPY, 'compare'], { env: { PATH: process.env.PATH, ...env } });
    let text = '';
    child.stdout.on('data', (d) => { text += d; });
    const ended = new Promise((resolve) => { child.on('exit', (code) => resolve(code)); });
    await until('the run to begin', async () => (await count(fresh, 'production_upgrade.copy_notes', "what like 'run %'")) > before, 20000, 50);
    await sleep(500);
    child.kill(signal);
    const code = await ended;
    await holds.query('rollback');
    await holds.end();
    said.push(text);
    const says = await go(['history']);
    check((signal === 'SIGKILL' ? code === null : code === 2 && /^could not compare: it was interrupted$/m.test(text)) && !/\bmatch\b/.test(text) && says.text.split('\n').findLast((l) => /^\d{4}-/.test(l)).endsWith('could not compare; it was interrupted') && (await count(fresh, 'production_upgrade.copy_notes', "what = 'compared'")) === 0, `4: a run stopped by ${signal} never says that they are the same, neither here, nor in the history, nor to open`, [code, text, says.text]);
  }

  // The copy stands still.
  await go(['stop']);
  check((await run(['compare'])).code === 0, '4: stopped by hand with nothing waiting, as right before open, every row was seen and nothing is on its way', said.at(-1));
  await old.query("update public.clients set location = 'Made-up town 2' where id = $1", [idOf('clients', 9)]);
  await w.behind("update public.clients set location = 'x' where id = $1", [idOf('clients', 10)]);
  const waits = await cannot('stopped by hand while a change waits', /copy is stopped, and 1 changed row\(s\) of the old side still wait/);
  check(waits.text.includes(`Still on their way: clients ${idOf('clients', 9)}`) && same(named(waits.text), [`clients: 1 row(s) differ: ${idOf('clients', 10)} (location)`]), '3: the row that waits is not called a difference; one that is really wrong is named beside it', waits.text);
  await go(['resume']);
  await w.healthy();
  await go(['repair', 'clients', idOf('clients', 10)]);
  await w.behind("insert into public.users (id, email, role) values ($1, 'in-the-way@example.invalid', 'client')", [idOf('users', 7001)]);
  await more(old, 'users', 7001, 7001);
  await until('the clash', async () => /STOPPED AT A CLASH/.test((await run(['status'])).text), 60000, 500);
  await cannot('stopped by a clash', /the copy has stopped, or is too far behind: after 4 seconds/, { passMs: 4000 });
  await go(['take-out', 'users', idOf('users', 7001), '--yes', '--by=AB']);
  await w.healthy();
  check((await run(['compare'])).code === 0, '4: and once that is put right they are the same', said.at(-1));
}

// ── Criterion 5 ───────────────────────────────────────────────────────────────────────────────
async function acceptedOnes(w) {
  const { old, fresh, run, go } = w;
  const [pay, person] = [idOf('payments', 5), idOf('clients', 11)];
  await w.behind("update public.payments set notes = 'other' where id = $1", [pay]);
  await w.behind("update public.clients set phone_number = '+12025550199' where id = $1", [person]);
  const refuse = async (what, argv, why) => { const r = await run(['accept', ...argv]); check(r.code === 1 && why.test(r.text), `5: not accepted: ${what}`, r.text); };
  await refuse('without a reason', ['payments', pay, 'notes', '--by=AB'], /say why/);
  await refuse('without initials', ['payments', pay, 'notes', '--reason=Made up for the proof'], /say who decides/);
  await refuse('with a phone number in the reason', ['clients', person, 'phone_number', '--reason=is now 202 555 0199', '--by=AB'], /Write it without/);
  await refuse('a column that is the same', ['payments', pay, 'amount', '--reason=Made up for the proof', '--by=AB'], /What differs in .*: notes/);
  await refuse('a row that is the same', ['payments', idOf('payments', 6), 'amount', '--reason=Made up for the proof', '--by=AB'], /There is nothing to accept/);
  await refuse('a whole row that is on both sides', ['payments', pay, '*', '--reason=Made up for the proof', '--by=AB'], /Accept each column/);
  await go(['accept', 'payments', pay, 'notes', '--reason=Corrected here on purpose', '--by=AB']);
  const one = await run(['compare']);
  const today = (await fresh.query("select to_char(now() at time zone 'Asia/Kolkata', 'YYYY-MM-DD') as d")).rows[0].d;
  const line = `Accepted: payments ${pay} (notes), by AB on ${today}: Corrected here on purpose`;
  check(one.code === 1 && one.text.includes(line) && same(named(one.text), [`clients: 1 row(s) differ: ${person} (phone_number)`]), '5: the accepted one is listed apart, the other still differs', one.text);
  await go(['accept', 'clients', person, 'phone_number', '--reason=Corrected here on purpose', '--by=CD']);
  const two = await run(['compare']);
  show('compare, with accepted differences:', two.text.split('\n').filter((l) => !/^(\w+: rows|  total)/.test(l)).join('\n'));
  check(two.code === 0 && two.text.includes(line) && /^match: .*but for 2 accepted difference\(s\)/.test(last(two.text)), '5: with all accepted it says match, and still lists them', two.text);
  // What is kept of a phone number cannot be found by trying numbers against plain fingerprints.
  const { rows: [kept] } = await fresh.query('select details::text as d from production_upgrade.copy_notes where what = $1', [`accepted clients ${person} phone_number`]);
  const { rows: guesses } = await fresh.query("select md5(p) as a, md5(p || p) as b from public.clients c, unnest(array[c.phone_number, '+12025550199']) p where id = $1", [person]);
  check(!kept.d.includes('2025550') && !guesses.some((g) => kept.d.includes(g.a) || kept.d.includes(g.b)), '6: neither the number nor a plain fingerprint of it is kept');
  // Another column changes: it stays. The value itself changes: void, also when it comes back.
  await old.query("update public.payments set status = 'failed' where id = $1", [pay]);
  await w.healthy();
  await w.behind("update public.payments set notes = 'other' where id = $1", [pay]); // the copied change had put it right
  check((await run(['compare'])).code === 0, '5: a change of another column leaves it accepted', said.at(-1));
  await w.behind("update public.payments set notes = 'other again' where id = $1", [pay]);
  const three = await run(['compare']);
  check(three.code === 1 && three.text.includes(`No longer accepted: payments ${pay} (notes): a value changed again`) && same(named(three.text), [`payments: 1 row(s) differ: ${pay} (notes)`]), '5: when the new side\'s value changes it counts again', three.text);
  await w.behind("update public.payments set notes = 'other' where id = $1", [pay]);
  check((await run(['compare'])).code === 1, '5: also when the old value comes back', said.at(-1));
  await go(['repair', 'payments', pay]);
  await old.query("update public.clients set phone_number = '+12025550188' where id = $1", [person]);
  await w.healthy();
  await w.behind("update public.clients set phone_number = '+12025550199' where id = $1", [person]);
  check((await run(['compare'])).code === 1 && /No longer accepted: clients .*a value changed again/.test(said.at(-1)), "5: and when the old side's does", said.at(-1));
  await go(['repair', 'clients', person]);

  // A skipped transaction of two rows.
  const [bad, good] = [S(7201), S(7202)];
  await old.query('begin');
  await more(old, 'sessions', 7202, 7202);
  await more(old, 'sessions', 7201, 7201, SMALL, { scheduled_time: "'evening'" });
  await old.query('commit');
  await until('the clash', async () => /STOPPED AT A CLASH/.test((await run(['status'])).text), 60000, 500);
  const [, lsn] = /--yes=(\S+)/.exec((await run(['skip'])).text);
  await go(['skip', `--yes=${lsn}`, '--by=AB']);
  await until('the copy to go on', async () => { const r = await run(['status']); return r.code === 1 && /^HEALTHY/m.test(r.text) && /^Health: problem: /m.test(r.text); }, 60000, 500);
  const open2 = await run(['compare']);
  check(open2.code === 1 && /2 skipped row\(s\) are not repaired yet/.test(open2.text), '5: a skipped transaction counts, with both rows', open2.text);
  check((await run(['repair'])).code === 1, '5: repair puts one right');
  await go(['accept', 'sessions', bad, '*', '--reason=Staff correct it on Monday', '--by=AB']);
  const settled = await run(['compare']);
  check(settled.code === 0 && settled.text.includes(`Accepted: sessions ${bad} (the whole row)`), '5: with the other accepted by name, every row of it is settled', settled.text);
  check((await run(['status'])).code === 0, '5: and status does not name it any more', said.at(-1));
  await old.query("update public.sessions set scheduled_time = '18:30' where id = $1", [bad]);
  await w.healthy();
  const back = await run(['compare']);
  check(back.code === 1 && /1 skipped row\(s\) are not repaired yet/.test(back.text) && back.text.includes(`sessions: 1 row(s) are missing on the new side: ${bad}`), '5: once staff changed it, it counts again, as missing and as skipped', back.text);
  await go(['repair']);
  check((await run(['compare'])).code === 0 && (await count(fresh, 'public.sessions', `id = '${good}'`)) === 1, '5: repaired, they are the same', said.at(-1));
}

// ── Criterion 7 ───────────────────────────────────────────────────────────────────────────────
async function onlyReads(w) {
  const { old, fresh, env } = w;
  for (const [side, url, watch] of [['old', env.OLD_DATABASE_URL, old], ['new', env.DATABASE_URL, fresh]]) {
    const c = await connect(url);
    try {
      const pid = (await c.query('select pg_backend_pid() as p')).rows[0].p;
      let locks;
      let booked = null;
      const wrote = await reading(c, async () => {
        await scan(c, 'sessions', PRODUCTION_COLUMNS.sessions, { types: await typesOf(c, 'sessions') });
        ({ rows: locks } = await watch.query("select distinct mode from pg_locks where pid = $1 and locktype = 'relation'", [pid]));
        if (side === 'old') {
          const since = Date.now();
          await watch.query('begin');
          await watch.query("set local lock_timeout = '1s'");
          await more(watch, 'sessions', 8001, 8001);
          await watch.query('update public.sessions set notes = notes where id = $1', [S(8)]);
          await watch.query('commit');
          booked = Date.now() - since;
        }
        return c.query('update public.sessions set notes = notes').then(() => 'written', (err) => err.code);
      });
      check(wrote === '25006' && same(locks, [{ mode: 'AccessShareLock' }]), `7: a look at the ${side} side cannot write, and holds only the lock every reader has`, [wrote, locks]);
      if (side === 'old') check(booked < 1000, `7: a booking made while the look is open took ${booked} ms`);
    } finally { await leave(c); }
  }
  await w.healthy();
}

// ── Criterion 8 ───────────────────────────────────────────────────────────────────────────────
async function days(w) {
  const { fresh, run, go } = w;
  await fresh.query("delete from production_upgrade.copy_notes where what like 'run %'");
  for (let day = 1; day <= 8; day += 1) {
    // Every run before was a day earlier, and so was the start of the copy.
    await fresh.query("update production_upgrade.copy_notes set at = at - interval '1 day' where what like 'run %' or what = 'copy_started'");
    if (day === 3) await w.behind("update public.clients set location = 'x' where id = $1", [idOf('clients', 12)]);
    const r = await run(['compare']);
    if (r.code !== (day === 3 ? 1 : 0)) throw new Error(`day ${day}: ${r.text}`);
    if (day === 3) await go(['repair', 'clients', idOf('clients', 12)]);
  }
  const eight = await go(['history']);
  show('history:', eight.text);
  const runsOf = (t) => t.split('\n').slice(0, t.split('\n').findIndex((l) => /^Clean days/.test(l)));
  const lines = runsOf(eight.text);
  check(lines.length === 8 && lines.every((l, i) => new RegExp(`^\\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d; ${i === 2 ? 'differ' : 'match'}; \\d+ rows on the old side, \\d+ on the new; ${i === 2 ? 1 : 0} difference\\(s\\); [\\d.]+ s$`).test(l)) && /Clean days in a row until now: 5\./.test(eight.text) && /For the switch: NOT CLEAN since .* differ on \d{4}-\d\d-\d\d\.\s/.test(eight.text), '8: eight days with a difference on day three: each answer, counts and time, and five clean days', eight.text);
  await go(['stop']);
  await go(['again', '--yes'], { slotMs: 60000 });
  await w.healthy();
  const anew = (await go(['history'])).text;
  check(runsOf(anew).join() === lines.join(), '8: the history survives a copy that starts again', anew);
  check(/For the switch: NOT CLEAN since the copy started .*No whole comparison was finished yet/.test(anew), '8:   but for the switch only what is compared after that counts', anew);
  await fresh.query("delete from production_upgrade.copy_notes where what = (select what from production_upgrade.copy_notes where what like 'run %' order by at offset 5 limit 1)");
  check(/Clean days in a row until now: 2\./.test((await go(['history'])).text), '8: a day without a run breaks the streak', said.at(-1));
  await run(['compare']);
  check(/For the switch: CLEAN\. Every whole comparison since the copy started .* on 1 day\(s\)/.test((await go(['history'])).text), '8: compared after the start, it is clean for the switch, and says on how many days', said.at(-1));
}

async function ending(w) {
  const text = said.join('\n');
  const found = [/@/, /\+?1?202555/, /Client\d/, /Made-up/i, /evening/, /Sample\d*/, /postgres(ql)?:/, /127\.0\.0\.1|localhost/, /(?<![0-9a-f-])[0-9a-f]{32,}(?![0-9a-f-])/].filter((p) => p.test(text)).map(String);
  const secrets = w.secrets.filter((s) => text.includes(s)).length;
  check(!found.length && !secrets, `7: ${said.length} answers hold no name, phone, email, note, password, address or fingerprint`, [found, secrets]);
}

// ── Criterion 3 ───────────────────────────────────────────────────────────────────────────────
async function live() {
  const w = await world('live');
  const stops = [];
  try {
    const { old, fresh, run, healthy } = w;
    await more(old, 'sessions', 1001, 1400);
    await old.query("update public.sessions set status = 'completed' where status is null");
    await healthy();
    const writer = await w.open(w.superuser.old);
    let writes = 0;
    let n = 0;
    let slow = 0;
    const going = { on: true, extra: null };
    /** 20 writes a second: a booking, a longer row, a payment, a client, a delete. */
    const write = (async () => {
      for (; going.on; n += 1) {
        const since = Date.now();
        const which = n % 5;
        const one = S(1001 + n % 400);
        if (which === 0) await more(writer, 'sessions', 20000 + n, 20000 + n);
        if (which === 1) await writer.query("update public.sessions set status = case status when 'completed' then 'cancelled' else 'completed' end, updated_at = clock_timestamp() where id = $1", [one]);
        if (which === 2) await writer.query('update public.payments set amount = amount + 1 where id = $1', [idOf('payments', 1 + n % 40)]);
        if (which === 3) await writer.query("update public.clients set location = 'town ' || $2::text where id = $1", [idOf('clients', 1 + n % 57), n]);
        if (which === 4 && n > 200) await writer.query('delete from public.sessions where id = $1', [S(20000 + n - 104)]);
        if (going.extra) await going.extra(writer);
        writes += 1;
        slow = Math.max(slow, Date.now() - since);
        await sleep(Math.max(0, 50 - (Date.now() - since)));
      }
    })();
    /** The copy a few seconds behind: something on the new side is in its way for 3 of every 4 seconds. A reader is not. */
    const holder = await w.open(w.superuser.fresh);
    const lag = (async () => {
      while (going.on) { await holder.query('begin; lock table public.sessions, public.payments, public.clients in share row exclusive mode'); going.since = Date.now(); await sleep(3000); going.since = null; await holder.query('commit'); await sleep(1000); }
    })();
    stops.push(async () => { going.on = false; await Promise.all([write, lag]); });
    await sleep(5000);
    const began = [Date.now(), writes];
    const bad = [];
    const again = [];
    const took = [];
    for (let i = 0; i < 10; i += 1) {
      await until('the copy to be behind', () => going.since && Date.now() - going.since > 1500, 10000, 50); // so that every run has something to be wrong about
      const r = await run(['compare']);
      again.push(Number(/Looked at again.*: (\d+) row/.exec(r.text)?.[1] || 0));
      took.push(Number(/It took ([\d.]+)/.exec(r.text)?.[1]));
      if (r.code !== 0) bad.push(r.text.split('\n').slice(-5).join('\n'));
    }
    const rate = (writes - began[1]) / ((Date.now() - began[0]) / 1000);
    check(!bad.length && rate > 15, `3: ten comparisons at ${rate.toFixed(1)} writes a second, the copy up to 3 seconds behind: ten times match. ${again.join(', ')} rows were not the same at first, and none was called a difference. They took ${took.join(', ')} s`, bad.join('\n---\n'));
    check(again.every((n) => n > 5), '3: and in each there was something to be wrong about', again);
    check(slow < 1000, `7: the slowest write of the old side in that time took ${slow} ms`);

    // Real ones, in rows that are written to all the time.
    const [gone, long] = [S(1), S(2)];
    let k = 0;
    going.extra = async (c) => { k += 1; await c.query('update public.sessions set rating = $2 where id = any($1)', [[gone, long], k % 5]); };
    await w.behind('delete from public.sessions where id = $1', [gone], holderFree(w));
    await w.behind("update public.sessions set wix_payload = jsonb_set(wix_payload, '{booking}', '\"other\"') where id = $1", [long]);
    const outside = (await old.query('select pg_column_toast_chunk_id(wix_payload) is not null as yes from public.sessions where id = $1', [long])).rows[0].yes;
    const real = await run(['compare']);
    check(outside && real.code === 1 && same(named(real.text), [`sessions: 1 row(s) are missing on the new side: ${gone}`, `sessions: 1 row(s) differ: ${long} (wix_payload)`].sort()), '3: a missing row, and a changed long value, in rows that are written 20 times a second, are reported by the next run, and nothing else', [outside, real.text.split('\n').slice(-6).join('\n')]);
    // A row that is never still, and right: it ends, and says so when it cannot tell.
    going.extra = async (c) => { k += 1; await c.query("update public.payouts set notes = $2 where id = $1", [idOf('payouts', 1), `n${k}`]); };
    await holder.query('select 1');
    const since = Date.now();
    const never = await run(['compare', 'payouts']);
    const honest = never.code === 0 || (never.code === 2 && never.text.includes(`Changed at every look, so nobody can say: payouts ${idOf('payouts', 1)}`));
    check(honest && !named(never.text).length && Date.now() - since < 120000, `3: a row written 20 times a second is no false alarm; it ended after ${Math.round((Date.now() - since) / 1000)} s with: ${last(never.text)}`, never.text);
    await stops.pop()();
    await healthy();
    for (const id of [gone, long]) await w.go(['repair', 'sessions', id]);
    check((await run(['compare'])).code === 0, '3: after it, the two are the same', said.at(-1));
    // The other direction, as story 2.3 hands it in: the new side leads and nothing travels.
    const other = await run(['compare'], { way: () => still('new') });
    check(other.code === 0, '2.3: the same comparison with the new side leading', other.text);
    await fresh.query('select 1');
    await ending(w);
  } finally { for (const s of stops) await s().catch(() => {}); await w.close(); }
}
const holderFree = (w) => w.fresh;

// ── Criterion 9 ───────────────────────────────────────────────────────────────────────────────
async function full() {
  const w = await world('full', { size: FULL, limitMb: 1024 });
  try {
    console.log(`     ${w.rows} made-up rows`);
    for (let i = 1; i <= 3; i += 1) {
      const since = Date.now();
      const r = spawnSync('/usr/bin/time', ['-l', process.execPath, COPY, 'compare'], { encoding: 'utf8', env: { PATH: process.env.PATH, ...w.env }, timeout: 600000 });
      const seconds = (Date.now() - since) / 1000;
      const memory = Number(/(\d+)\s+maximum resident set size/.exec(r.stderr)?.[1]) / 1048576;
      said.push(r.stdout);
      check(r.status === 0 && seconds < 300 && memory < 700, `9: run ${i}: ${seconds.toFixed(1)} s, ${Math.round(memory)} MB at most. ${r.stdout.trim().split('\n').slice(-3).join(' ')}`, r.stdout.slice(-1500) + r.stderr.slice(0, 500));
    }
    // The worst case for memory: every client and every session is wrong.
    await w.behind("update public.clients set location = 'x'");
    await w.behind("update public.sessions set notes = 'x'");
    const r = spawnSync('/usr/bin/time', ['-l', process.execPath, COPY, 'compare'], { encoding: 'utf8', env: { PATH: process.env.PATH, ...w.env }, timeout: 600000 });
    const memory = Number(/(\d+)\s+maximum resident set size/.exec(r.stderr)?.[1]) / 1048576;
    check(r.status === 1 && memory < 700 && named(r.stdout).length === 2, `9: with every client and session wrong: ${Math.round(memory)} MB, ${/It took .*/.exec(r.stdout)?.[0]} ${named(r.stdout).map((l) => l.slice(0, 40)).join(' | ')}`, r.stdout.slice(-800) + r.stderr.slice(0, 500));
  } finally { await w.close(); }
}

// ── Criterion 6 ───────────────────────────────────────────────────────────────────────────────
async function health() {
  const w = await world('health', { limitMb: 96 });
  const last2 = (text) => /^Health: .*$/m.exec(text)?.[0];
  const list = [];
  let holder = null;
  try {
    const { old, run, go } = w;
    const status = async (...flags) => { const r = await run(['status', ...flags]); return { ...r, line: last2(r.text) }; };
    /** Runs status until the line is as written down. The next look comes after five minutes at most, and that is counted too. */
    const becomes = async (what, want, { flags = [], from = Date.now(), within = 360 } = {}) => {
      let r;
      for (const end = from + within * 1000; ;) { r = await status(...flags); if (want.test(r.line || '') || Date.now() > end) break; await sleep(1000); }
      const s = Math.round((Date.now() - from) / 1000);
      list.push(`${what}: ${r.line} (exit ${r.code})`);
      return check(want.test(r.line || '') && s + 300 <= within && (/healthy/.test(r.line) ? r.code === 0 : r.code !== 0), `6: ${what}, after ${s} s: ${r.line}`, r.text);
    };
    const well = (what, more) => becomes(what, /^Health: healthy$/, more);
    let blocks = 0;
    const block = async () => { blocks += 1; holder = await w.open(w.superuser.fresh); await holder.query('begin; lock table public.audit_logs in share row exclusive mode'); await more(old, 'audit_logs', 30000 + blocks, 30000 + blocks); };
    const unblock = async () => { await holder.query('commit').catch(() => {}); await holder.end().catch(() => {}); holder = null; };
    const fill = async (mb) => { for (let i = 0; i < mb; i += 1) await old.query("select pg_logical_emit_message(false, 'made_up', repeat('x', 1048576))"); };

    // A quiet night: nothing is written, longer than the limit.
    const quiet = [];
    for (const end = Date.now() + 130000; Date.now() < end; await sleep(10000)) quiet.push((await status('--behind-minutes=1')).line);
    check(quiet.length > 8 && quiet.every((l) => l === 'Health: healthy'), `6: no writes for longer than the limit: ${quiet.length} times healthy`, quiet);

    await w.behind("insert into public.users (id, email, role) values ($1, 'in-the-way@example.invalid', 'client')", [idOf('users', 7001)]);
    await more(old, 'users', 7001, 7001);
    await becomes('stopped by a clash', new RegExp(`^Health: problem: stopped at a clash, table users, row ${idOf('users', 7001)}$`));
    await go(['take-out', 'users', idOf('users', 7001), '--yes', '--by=AB']);
    await well('the clash put right');

    w.server('stop', 'new');
    await becomes('the new side switched off', /^Health: problem: the new database could not be reached$/);
    w.server('start', 'new');
    w.fresh = await until('the new server', () => w.open(w.superuser.fresh));
    await well('the new side on again');

    w.server('stop', 'old');
    await becomes('the old side unreachable', /^Health: problem: the old database could not be reached$/);
    w.server('start', 'old');
    const old2 = await until('the old server', () => w.open(w.superuser.old));
    old.query = old2.query.bind(old2);
    await well('the old side there again');

    // Behind while the old side is writing; one minute as the limit, so that nobody waits for six.
    const from = Date.now();
    await block();
    const writing = { on: true };
    const writes = (async () => { for (let n = 40001; writing.on; n += 1) { await more(old, 'audit_logs', n, n); await sleep(500); } })();
    const before = [];
    while (Date.now() - from < 45000) before.push((await status('--behind-minutes=1')).line);
    check(before.every((l) => l === 'Health: healthy'), `6: behind for less than the limit is no problem: ${before.length} times healthy`, before);
    await becomes('behind for longer than the limit, while the old side writes', /^Health: problem: the new side is 1 minute\(s\) behind, and 1 is the limit$/, { flags: ['--behind-minutes=1'], from: from + 60000 });
    check((await status()).line === 'Health: healthy', '6: and with the usual limit of 5 minutes it is none yet', said.at(-1));
    writing.on = false;
    await writes;
    await unblock();
    await well('the copy got on');

    await block();
    await fill(55);
    await becomes('changes past half of what the old side may keep', /^Health: problem: the old side holds \d+ MB of changes, (5|6)\d percent of what it may, and 50 is the limit$/);
    const higher = await status('--held-percent=90');
    check(!/percent of what it may, and/.test(higher.line), `6: with 90 percent as the limit it is not that: ${higher.line}`, higher.text);
    await unblock();
    await well('the waiting changes taken');

    await block();
    await fill(140);
    await old.query('checkpoint');
    await fill(20);
    await old.query('checkpoint');
    await becomes('the slot lost', /^Health: problem: the old side's slot is lost$/);
    await unblock();
    await sleep(20000);
    check(/slot is lost$/.test((await status()).line), '6: a lost slot does not get well by itself', said.at(-1));
    await go(['stop']);
    await go(['again', '--yes'], { slotMs: 60000 });
    await well('after copy.js again');

    await until('the slot dropped', async () => { await old.query("select pg_terminate_backend(active_pid) from pg_replication_slots where slot_name = 'koott_copy' and active"); await old.query("select pg_drop_replication_slot('koott_copy')"); return true; }, 30000, 20);
    await becomes('the slot missing', /^Health: problem: the old side's slot is gone$/);
    show('each cause and what status says:', list.join('\n'));
    await ending(w);
  } finally { if (holder) await holder.end().catch(() => {}); await w.close(); }
}

const PARTS = { kinds, live, health, full };
async function begin(part) {
  if (!PARTS[part]) { console.error(`Usage: node deploy/local-aws/proveCompare.js ${Object.keys(PARTS).join(' | ')}`); process.exit(2); }
  const started = Date.now();
  const name = `koott-match-${part}`;
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { pairs.remove(name); process.exit(1); });
  try { await PARTS[part](); } catch (err) { check(false, `stopped: ${err.stack}`); if (said.length) console.log(`     last words of a command:\n${said.at(-1)}`); }
  pairs.remove(name);
  console.log(`${failed ? `${failed} FAILED, ` : 'All passed: '}${passed} checks in ${Math.round((Date.now() - started) / 1000)} s`);
  process.exit(failed ? 1 : 0);
}

if (require.main === module) begin(process.argv[2]);
