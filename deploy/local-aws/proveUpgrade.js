#!/usr/bin/env node
/**
 * Proves that production's structure becomes the new one, and that production's rows go in as they
 * are (story 2.4, criteria 1 to 6). About a minute on a quiet Mac:
 *
 *   node deploy/local-aws/proveUpgrade.js
 *   STRUCTURES=<folder> node ...      also writes there the structures it read
 *   MIGRATIONS=<folder> node ...      with these migrations in place of supabase/migrations/
 *
 * One server of its own (project koott-struct-proof, Postgres only), removed at the end, pass or
 * fail. In it: `old`, production's structure and the copy's source; `new`, the same upgraded and
 * migrated; `fresh`, made by the migrations alone; and a few to refuse. The copy is Postgres's own,
 * a publication and a subscription. koott-b on such a database is upgradedFlow.js.
 *
 * Exit 0 when all pass.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Client } = require('pg');
const stack = require('./stack');
const { docker } = require('./supabaseCopy');
const { productionRows, insertRows, id, TIMES } = require('./productionRows');
const bootstrap = require('../../scripts/bootstrap-database');
const migrate = require('../../scripts/migrate');
const { readStructure, loadProduction, unlike, withAssumedDefaults } = require('../../scripts/production-upgrade/structure');
const { check: checkAnswers, copiedTables } = require('../../scripts/production-upgrade/check');
const commands = Object.fromEntries(['rebuild', 'upgrade', 'rules', 'check', 'times'].map((c) => [c, require(`../../scripts/production-upgrade/${c}`)]));

const PROOF = { project: 'koott-struct-proof', envFile: path.join(__dirname, '.env.struct'), dbPort: 55462, restPort: 55463 };
const DIR = process.env.MIGRATIONS || migrate.MIGRATIONS_DIR;

let failed = 0;
let passed = 0;
const check = (ok, what, detail = '') => {
  if (ok) passed += 1; else failed += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${!ok && detail ? `\n       ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
  return ok;
};
const pg = async (connectionString) => { const c = new Client({ connectionString }); c.on('error', () => {}); await c.connect(); return c; };
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

async function prove(s, clients) {
  const urlOf = (user, password) => (name) => `postgresql://${user}:${password}@127.0.0.1:${PROOF.dbPort}/${name}`;
  const owner = urlOf('koott_owner', s.DB_OWNER_PASSWORD);
  const superuser = urlOf('postgres', s.DB_SUPERUSER_PASSWORD);
  const open = async (url) => { const c = await pg(url); clients.push(c); return c; };
  const create = async (name, more = {}) => {
    const lines = [];
    const code = await bootstrap.run({ env: { KOOTT_ENV: 'local', ADMIN_DATABASE_URL: s.ADMIN_DATABASE_URL, DB_NAME: name, DB_OWNER_PASSWORD: s.DB_OWNER_PASSWORD, DB_AUTHENTICATOR_PASSWORD: s.DB_AUTHENTICATOR_PASSWORD, ...more }, out: (l) => lines.push(l) });
    if (code) throw new Error(lines.join(' '));
  };
  /** One command as the owner: { code, text }. */
  const go = async (command, name, more = {}) => {
    const lines = [];
    const { argv = [], env = {}, ...rest } = more;
    const code = await commands[command].run({ argv, env: { KOOTT_ENV: 'local', DATABASE_URL: owner(name), ...env }, out: (l) => lines.push(l), ...rest });
    return { code, text: lines.join('\n') };
  };
  const migrations = async (name, argv = [], dir = DIR) => {
    const lines = [];
    const code = await migrate.run({ argv, connectionString: owner(name), dir, out: (l) => lines.push(l) });
    return { code, text: lines.join('\n') };
  };
  const structure = async (name) => { const c = await pg(superuser(name)); try { return await readStructure(c); } finally { await c.end(); } };
  const { production } = withAssumedDefaults(loadProduction());

  // ── 1: the rebuild ───────────────────────────────────────────────────────────────────────
  for (const name of ['old', 'new', 'fresh', 'odd']) await create(name);
  await create('elsewhere', { DB_ICU_LOCALE: 'sv-SE' });
  const built = await go('rebuild', 'old');
  check(built.code === 0, '1: production\'s structure is rebuilt from the file', built.text);
  const old = await structure('old');
  const left = unlike(production, old);
  check(!left.length && old.tables.length === 41 && old.tables.every((t) => t.rls) && !old.policies.length, '1: read back it is the file: 41 tables, columns, types, required, defaults, rules and indexes; row security on, no policies', left.join('\n       '));
  const again = await go('rebuild', 'old');
  check(again.code === 1 && /already has 41 table/.test(again.text), '1: a second rebuild is refused: the database has tables', again.text);
  const sorted = await go('rebuild', 'elsewhere');
  check(sorted.code === 1 && /sorts by ICU sv-SE.*production by ICU en-US/.test(sorted.text) && !(await structure('elsewhere')).tables.length, '1: a database with another sort order is refused, and stays empty', sorted.text);

  // ── 2: upgrade and migrations ────────────────────────────────────────────────────────────
  const tooSoon = await go('upgrade', 'new');
  check(tooSoon.code === 1 && /not production's structure/.test(tooSoon.text), '2: an empty database is not upgraded', tooSoon.text);
  const unready = await go('rebuild', 'new');
  const bare = await migrations('new');
  check(unready.code === 0 && bare.code === 1 && /its ledger is empty/.test(bare.text) && same(await structure('new'), old), '2: the migrations refuse production\'s structure before the upgrade', bare.text);
  const sql = fs.readFileSync(commands.upgrade.UPGRADE_FILE, 'utf8');
  const half = await go('upgrade', 'new', { sql: `${sql}\nalter table public.sessions add column id uuid;` });
  check(half.code === 1 && same(await structure('new'), old), '2: an upgrade that fails at its last statement leaves nothing changed', half.text);
  await go('rebuild', 'odd');
  const odd = await open(owner('odd'));
  await odd.query('alter table public.sessions alter column price type numeric(9,2)');
  const altered = await go('upgrade', 'odd');
  check(altered.code === 1 && /missing: column sessions\.price numeric,/.test(altered.text) && /not in production: column sessions\.price numeric\(9,2\)/.test(altered.text), '2: a structure with one other type is refused, and the column named', altered.text);
  await odd.query('alter table public.sessions alter column price type numeric');
  await odd.query("insert into public.income_sources (name) values ('Made up')");
  const filled = await go('upgrade', 'odd');
  check(filled.code === 1 && /1 table\(s\) already hold rows: income_sources/.test(filled.text), '2: a database with a row is refused, and the table named', filled.text);

  const upgraded = await go('upgrade', 'new');
  const { rows: [me] } = await (await open(owner('new'))).query('select rolsuper as super, current_user as name from pg_roles where rolname = current_user');
  check(upgraded.code === 0 && me.super === false, '2: the upgrade runs, as koott_owner, who is no superuser', upgraded.text);
  const first = await migrations('new');
  check(first.code === 0 && /replaced 0017_screenings\.sql by 0060/.test(first.text), '2: every migration runs on it; 0017 is replaced by 0060', first.text);
  const status = await migrations('new', ['--status']);
  check(status.code === 0 && /\b0 pending/.test(status.text), '2: --status says none is pending', status.text.split('\n').slice(-3).join(' '));
  const after = await structure('new');
  const second = [await go('upgrade', 'new'), await migrations('new')];
  check(second.every((r) => r.code === 0) && /Already upgraded/.test(second[0].text) && same(await structure('new'), after), '2: a second run of both changes nothing', second.map((r) => r.text).join('\n'));

  // ── 2: 0067 acts on such a database only, and only before the copy ───────────────────────
  const content = async (c) => {
    const all = [];
    for (const t of ['expense_categories', 'expenses', 'psychologists']) all.push((await c.query(`select * from public.${t} order by id`)).rows);
    return JSON.stringify(all);
  };
  const early = fs.mkdtempSync(path.join(os.tmpdir(), 'koott-early-'));
  try {
    const [ready] = fs.readdirSync(DIR).filter((f) => f.startsWith('0067_'));
    fs.readdirSync(DIR).filter((f) => f < ready).forEach((f) => fs.copyFileSync(path.join(DIR, f), path.join(early, f)));
    for (const [name, what, row] of [
      ['late1', 'a therapist', "insert into public.psychologists (id, first_name, last_name, email, password_hash, area_of_expertise) values (gen_random_uuid(), 'Meera', 'Sample', 'meera@example.invalid', 'x', '{Sleep}')"],
      ['late2', "production's own category \"Razorpay fees\"", "update public.expense_categories set created_at = '2025-01-01' where name = 'Razorpay fees'"],
      ['late3', 'a row in a table 0067 does not touch', "insert into public.income_sources (name) values ('Made up')"],
    ]) {
      await create(name);
      await go('rebuild', name);
      await go('upgrade', name);
      const until = await migrations(name, [], early);
      const c = await open(owner(name));
      await c.query(row);
      const [shape, held] = [await structure(name), await content(c)];
      const stopped = await migrations(name);
      const { rows: ledger } = await c.query("select 1 from public.schema_migrations where file_name >= '0067'");
      check(until.code === 0 && stopped.code === 1 && /already hold rows/.test(stopped.text) && !ledger.length && same(await structure(name), shape) && (await content(c)) === held, `2: with ${what} already there, 0067 stops and leaves everything as it was`, stopped.text.split('\n').slice(-3).join(' '));
    }
  } finally { fs.rmSync(early, { recursive: true, force: true }); }

  // ── 3 and 4: both roads, and the answers ─────────────────────────────────────────────────
  const alone = await migrations('fresh');
  const fresh = await structure('fresh');
  check(alone.code === 0, '3: the migrations alone run on an empty database', alone.text.split('\n').slice(-3).join(' '));
  const plain = await open(owner('fresh'));
  await plain.query('begin');
  await plain.query("insert into public.expenses (description, amount, category) values ('Made up', 23.6, 'Razorpay fees')");
  await plain.query("insert into public.psychologists (first_name, last_name, email, password_hash, area_of_expertise) values ('Meera', 'Sample', 'meera@example.invalid', 'x', '{Sleep}')");
  const held = await content(plain);
  await plain.query(fs.readFileSync(path.join(DIR, fs.readdirSync(DIR).find((f) => f.startsWith('0067_'))), 'utf8'));
  const [stillHeld, stillFresh] = [await content(plain), await readStructure(plain)];
  await plain.query('rollback');
  check(held.includes('Razorpay fees') && stillHeld === held && same(stillFresh, fresh), '2: on a database made by the migrations 0067 changes nothing, with "Razorpay fees" and an expense under it there');
  // 0075: two salary people with one id are for a person to settle
  await plain.query('begin');
  await plain.query('alter table public.finance_salary_employees drop constraint finance_salary_employees_employee_id_key');
  await plain.query("insert into public.finance_salary_employees (employee_id, name) values ('T-009', 'Asha Varma'), ('T-009', 'Biju Nair')");
  const twoPeople = await plain.query(fs.readFileSync(path.join(DIR, fs.readdirSync(DIR).find((f) => f.startsWith('0075_'))), 'utf8')).then(() => 'it ran', (e) => e.message);
  await plain.query('rollback');
  check(/more than one salary person has the employee id T-009\. Nothing was changed or deleted/.test(twoPeople), '2: two salary people with one id stop 0075, which names the id', twoPeople);
  if (process.env.STRUCTURES) Object.entries({ old, upgraded: after, fresh }).forEach(([n, x]) => fs.writeFileSync(path.join(process.env.STRUCTURES, `${n}.json`), JSON.stringify(x, null, 1)));
  const answers = await go('check', 'new', { env: { FRESH_DATABASE_URL: owner('fresh') } });
  check(answers.code === 0, `3 and 4: ${answers.text.split('\n').pop()}`, answers.text);
  const count = async (c, tables) => {
    let n = 0;
    for (const t of tables) n += Number((await c.query(`select count(*) as n from public."${t.name}"`)).rows[0].n);
    return n;
  };
  check((await count(await open(superuser('new')), production.tables)) === 0, '5: no migration leaves a row of its own in a table that is copied');
  const without = await go('check', 'new');
  check(without.code === 0 && /NOT CHECKED without FRESH_DATABASE_URL: rights/.test(without.text.split('\n').pop()), '4: the check also passes without the second database, and its last line says what was not looked at', without.text);
  const f = await open(superuser('fresh'));
  const three = `insert into public.sessions (psychologist_id, scheduled_date, scheduled_time, status) values ('${id('psychologists', 1)}', '2026-01-01', '10:00', 'booked')`;
  await f.query('begin');
  await f.query('set local session_replication_role = replica');
  await f.query(three);
  const twice = await f.query(three).then(() => 'taken', (e) => e.constraint);
  await f.query('rollback');
  const freshRules = commands.rules.RULES.filter((r) => fresh.indexes.some((i) => i.includes(` ${r.name} `)));
  check(twice === 'sessions_no_double_booking' && freshRules.length === commands.rules.RULES.length, `3: with the migrations alone all ${freshRules.length} rules are on, one active session per slot too`, twice);

  // ── 5: the rows, by Postgres's own copy ──────────────────────────────────────────────────
  const source = await open(superuser('old'));
  const target = await open(superuser('new'));
  const rows = productionRows(production);
  await insertRows(source, rows.slice(0, 40)); // some before the copy starts, the rest while it runs
  await source.query('create publication everything for all tables');
  await source.query("select pg_create_logical_replication_slot('koott_struct', 'pgoutput')");
  await target.query("create subscription everything connection 'host=127.0.0.1 dbname=old user=postgres' publication everything with (create_slot = false, slot_name = 'koott_struct')");
  const total = (c) => count(c, production.tables);
  const wait = async (n) => { for (let i = 0; i < 300; i += 1) { if ((await total(target)) === n) return true; await sleep(100); } return false; };
  const started = await wait(40);
  await insertRows(source, rows.slice(40));
  const arrived = await wait(rows.length);
  const word = () => docker(['logs', '--tail', '40', `${PROOF.project}-db-1`]).split('\n').filter((l) => /ERROR|CONTEXT/.test(l)).slice(-2).join(' ');
  check(started && arrived, `5: ${rows.length} rows in ${production.tables.length} tables go in: 40 on the first load, the rest as live changes`, `${await total(target)} arrived. ${arrived ? '' : word()}`);
  await target.query('alter subscription everything disable');
  await target.query('alter subscription everything set (slot_name = none)');
  await target.query('drop subscription everything');

  const wrong = [];
  let compared = 0;
  let seconds = 0;
  let empty = 0;
  for (const t of production.tables) {
    const names = t.columns.map((c) => c.split(' ')[0]);
    const read = async (c) => (await c.query(`select ${names.map((n) => `"${n}"::text`).join(', ')} from public."${t.name}" order by 1, 2`)).rows;
    const [a, b] = [await read(source), await read(target)];
    if (a.length !== b.length) wrong.push(`${t.name}: ${a.length} rows and ${b.length}`);
    a.forEach((r, i) => names.forEach((n) => {
      compared += 1;
      if (r[n] === null) empty += 1;
      const got = b[i] && b[i][n];
      if (got === r[n]) return;
      if (TIMES.has(`${t.name}.${n}`) && r[n] !== null && got === `${r[n]}:00`) { seconds += 1; return; }
      wrong.push(`${t.name}.${n}: ${JSON.stringify(r[n])} came back as ${JSON.stringify(got)}`);
    }));
  }
  check(!wrong.length && seconds > 0, `5: ${compared} values read back the same, ${empty} of them empty; ${seconds} times gained their seconds and nothing else changed`, wrong.join('\n       '));

  // ── 2: the times, in the copy's source ───────────────────────────────────────────────────
  const { TIME_COLUMNS } = commands.times;
  const whole = await go('times', 'old');
  check(whole.code === 0 && /All \d+ times are kept whole/.test(whole.text), '2: every time in the source is one a time column keeps whole', whole.text);
  const some = { sessions: id('sessions', 1) };
  const word1 = (await source.query('select scheduled_time as t from public.sessions where id = $1', [some.sessions])).rows[0].t;
  const missed = [];
  for (const text of ['10:30-11:20', '10:30 IST', '2026-03-04 10:30', '10:30:60', 'now']) {
    const taken = await target.query('select $1::text::time', [text]).then(() => true, () => false);
    await source.query('update public.sessions set scheduled_time = $1 where id = $2', [text, some.sessions]);
    const seen = await go('times', 'old');
    if (!taken || seen.code !== 1 || !seen.text.includes(`sessions.scheduled_time: 1 row(s) hold something else than HH:MM or HH:MM:SS: ${some.sessions}`) || seen.text.includes(text)) missed.push(`${text}: ${seen.text}`);
  }
  await source.query('update public.sessions set scheduled_time = $1 where id = $2', [word1, some.sessions]);
  check(!missed.length, '2: five texts Postgres takes for a time and cuts are named by id before the copy, never by what they say', missed.join('\n       '));
  const wrongPlace = await go('times', 'new');
  check(TIME_COLUMNS.length === 6 && wrongPlace.code === 1 && /This look is for the copy's source/.test(wrongPlace.text), '2: on the new database that look refuses: the text is gone there', wrongPlace.text);

  // ── 6: the rules ─────────────────────────────────────────────────────────────────────────
  const look = await go('rules', 'new');
  const pair = [id('sessions', 6), id('sessions', 7)];
  check(look.code === 1 && look.text.includes(`sessions_no_double_booking (one active session per therapist and time): 2 row(s) break it, sessions ${pair.join(', ')}`)
    && (look.text.match(/^off /gm) || []).length === commands.rules.RULES.length, '6: the check names each rule left off, how many rows break it and their ids', look.text);
  check(['payments point at a deleted record (session_id)', 'commission_history point at a deleted record (session_id)', 'doctor_commissions point at a deleted record (psychologist_id)'].every((l) => look.text.includes(l)), '6: rows that point at a deleted record are counted apart, for staff', look.text);
  check(!/example\.invalid|Sample|Meera|Anxiety|1499|1200/.test(look.text), '6: and nothing of what the rows say', look.text);
  const before = await structure('new');
  const refused = await go('rules', 'new', { argv: ['--on'] });
  check(refused.code === 1 && /Refusing: 1 rule/.test(refused.text) && same(await structure('new'), before), '6: --on refuses while a row breaks one, and changes nothing', refused.text);
  const books = `insert into public.sessions (id, psychologist_id, scheduled_date, scheduled_time, status) values (gen_random_uuid(), '${id('psychologists', 4)}', '2026-02-11', '16:00', 'booked')`;
  await target.query("update public.sessions set status = 'cancelled' where id = $1", [pair[1]]);
  const on = await go('rules', 'new', { argv: ['--on'] });
  const clash = await target.query(books).then(() => 'taken', (e) => e.constraint);
  check(on.code === 0 && clash === 'sessions_no_double_booking', '6: once the rows are corrected all go on, though links to deleted records remain, and a second active session is refused', `${on.text} ${clash}`);
  const withRules = await go('check', 'new', { env: { FRESH_DATABASE_URL: owner('fresh') } });
  check(withRules.code === 0 && /0 rule\(s\) off/.test(withRules.text), '6: switched on, each is exactly the rule the migrations make', withRules.text);
  const off = await go('rules', 'new', { argv: ['--off'] });
  check(off.code === 0 && same(await structure('new'), before), '6: --off takes the same rules off again', off.text);
  const back = await go('rules', 'new', { argv: ['--on'] });
  check(back.code === 0 && (await go('rules', 'new', { argv: ['--on'] })).text.includes('Nothing was changed'), '6: and on again later; twice does no harm', back.text);
  // The name alone is not the rule.
  await go('rules', 'new', { argv: ['--off'] });
  const notTheRule = [];
  for (const [what, make] of [
    ['a plain index', 'create index sessions_no_double_booking on public.sessions (psychologist_id, scheduled_date, scheduled_time)'],
    ['a unique index on other columns', 'create unique index sessions_no_double_booking on public.sessions (id)'],
    ['a unique index with another condition', "create unique index sessions_no_double_booking on public.sessions (psychologist_id, scheduled_date, scheduled_time) where status = 'booked'"],
    ['an index that is not valid', "create unique index sessions_no_double_booking on public.sessions (psychologist_id, scheduled_date, scheduled_time) where status in ('booked', 'scheduled', 'confirmed', 'rescheduled'); update pg_index set indisvalid = false where indexrelid = 'public.sessions_no_double_booking'::regclass"],
  ]) {
    await target.query(make);
    const [seen, tried] = [await go('rules', 'new'), await go('rules', 'new', { argv: ['--on'] })];
    if (seen.code !== 1 || !/^WRONG {2}sessions_no_double_booking is not the rule/m.test(seen.text) || tried.code !== 1 || !/Refusing: something else has the name of 1 rule/.test(tried.text)) notTheRule.push(`${what}: ${tried.text}`);
    await target.query('drop index public.sessions_no_double_booking');
  }
  check(!notTheRule.length && same(await structure('new'), before), '6: a plain index, other columns, another condition and an index that is not valid do not count as the rule, by its name', notTheRule.join('\n       '));
  const notOurs = await go('rules', 'fresh', { argv: ['--off'] });
  check(notOurs.code === 1 && same(await structure('fresh'), fresh), '6: a database made by the migrations keeps its rules: the command refuses it', notOurs.text);
  await go('rules', 'new', { argv: ['--off'] });

  // ── Broken on purpose: each must be caught ───────────────────────────────────────────────
  const caught = async (what, change, pattern) => {
    await target.query('begin');
    let problems;
    try {
      await target.query(change);
      problems = checkAnswers({ production, fresh, upgraded: await readStructure(target) }).problems;
    } finally { await target.query('rollback'); }
    check(problems.some((l) => pattern.test(l)), `broken on purpose: ${what}`, problems.length ? problems.join(' | ') : 'the check passed');
  };
  const rowsLost = async (what, change, pattern) => {
    await target.query('begin');
    let said = 'every row went in unchanged';
    try {
      await target.query('set local session_replication_role = replica');
      await target.query(`truncate ${production.tables.map((t) => `public."${t.name}"`).join(', ')} cascade`);
      await target.query(change);
      const { row } = rows.find((r) => r.table === 'sessions' && r.row.id === id('sessions', 3));
      const { insertSql } = require('./productionRows');
      await target.query(...insertSql({ table: 'sessions', row }));
      await target.query(...insertSql(rows.find((r) => r.table === 'packages' && r.row.id === id('packages', 2))));
      const { rows: [got] } = await target.query('select price::text, scheduled_time::text from public.sessions where id = $1', [row.id]);
      said = `price ${got.price}, time ${got.scheduled_time}`;
    } catch (err) { said = err.message; } finally { await target.query('rollback'); }
    check(pattern.test(said), `broken on purpose: ${what}: ${said}`);
  };
  await caught('an amount one digit narrower', 'truncate public.payouts cascade; alter table public.payouts alter column net_payout type numeric(11,2)', /^amount: payouts\.net_payout is numeric\(12,2\) in production and numeric\(11,2\)/);
  await caught('a time cut to the hour', 'alter table public.sessions alter column scheduled_time type interval hour using scheduled_time::interval', /type sessions\.scheduled_time/);
  await caught('a setting required that production\'s row would break', "update public.packages set session_count = 1 where session_count is null; alter table public.packages alter column session_count set not null", /required packages\.session_count should be no here, and is yes/);
  await caught('a rule that is off and not named', 'alter table public.payments drop constraint payments_booking_for_check', /not as answered: check payments/);
  // What a thing does, not only that it is there.
  await caught('the expertise trigger and its function gone', 'drop trigger psychologists_expertise_text on public.psychologists; drop function public.expertise_as_production_stores_it()', /not as answered: trigger psychologists: psychologists_expertise_text should be yes here, and is none/);
  await caught('the expertise function with another body', "create or replace function public.expertise_as_production_stores_it() returns trigger language plpgsql set search_path = pg_catalog, pg_temp as 'begin return new; end'", /function expertise_as_production_stores_it\(\) should be/);
  await caught('a right given to everyone signed out', 'grant select on public.clients to public', /rights table clients should be/);
  await caught('a right on one column', 'grant update (email) on public.clients to public', /rights column clients\.email should be none/);
  await caught('a right taken from the service role', 'revoke select on public.sessions from service_role', /rights table sessions should be/);
  await caught('a function anyone may run', 'grant execute on function public.set_account_password(text, uuid, text, text, timestamptz, boolean, text, text, text, text[]) to public', /rights function set_account_password/);
  await caught('a policy that writes by another rule', 'alter policy service_role_all on public.payments with check (false)', /policy payments: service_role_all should be/);
  await caught('a policy of the other kind', 'drop policy service_role_all on public.payments; create policy service_role_all on public.payments as restrictive for all to service_role using (true) with check (true)', /policy payments: service_role_all should be PERMISSIVE.*and is RESTRICTIVE/);
  await caught('a table only production has without its policy', 'drop policy service_role_all on public.wix_bookings', /policy wix_bookings: service_role_all should be .*and is none/);
  await caught('a right on a table only production has', 'grant select on public.income to public', /rights table income should be/);
  const { rows: [trigger] } = await target.query("select c.relname as t, tgname as n, pg_get_triggerdef(t.oid) as def from pg_trigger t join pg_class c on c.oid = tgrelid where not tgisinternal and pg_get_triggerdef(t.oid) like '% BEFORE UPDATE ON public.%' order by 1, 2 limit 1");
  await caught(`a trigger of the same name with another event (${trigger.n} on ${trigger.t})`, `drop trigger "${trigger.n}" on public."${trigger.t}"; ${trigger.def.replace(' BEFORE UPDATE ON ', ' BEFORE INSERT ON ')}`, new RegExp(`trigger ${trigger.t}: ${trigger.n} should be .*BEFORE UPDATE.*and is .*BEFORE INSERT`));
  await caught('a function with another body', "create or replace function public.set_updated_at() returns trigger language plpgsql as 'begin return new; end'", /function set_updated_at\(\) should be/);
  await caught('a rewrite rule', 'create rule silent as on delete to public.sessions do instead nothing', /rewrite rule sessions: silent should be none/);
  await caught('a table that is not logged', 'alter table public.security_logs set unlogged', /kept table security_logs should be .*and is .*not logged/);
  await caught('an index that is not valid', "update pg_index set indisvalid = false where indexrelid = 'public.payments_pkey'::regclass", /broken index payments_pkey should be none/);
  await rowsLost('the real row with a two-decimal price', 'alter table public.sessions alter column price type numeric(10,2)', /price 1500\.00/);
  await rowsLost('the real row where the setting is required', 'alter table public.packages alter column session_count set not null', /null value in column "session_count"/);
  const spare = commands.check;
  const { GROUPS } = require('../../scripts/production-upgrade/answers');
  const gap = spare.check({ production, fresh, upgraded: after, groups: GROUPS.map((g, i) => (i ? g : { ...g, differences: g.differences.slice(1) })) }).problems;
  check(gap.length > 0 && gap[0] === `no answer: ${GROUPS[0].differences[0]}`, 'broken on purpose: a difference without an answer', gap.join(' | '));

  // A later structure file: one more column, one more table, one other type.
  const later = structuredClone(production);
  later.tables.find((t) => t.name === 'clients').columns.push('nickname text');
  later.tables.push({ name: 'gift_cards', rls: true, columns: ['id uuid not null'] });
  const sess = later.tables.find((t) => t.name === 'sessions');
  sess.columns[sess.columns.indexOf('completion_date date')] = 'completion_date text';
  const seen = spare.check({ production: later, fresh, upgraded: after }).problems.join('\n');
  check(/no answer: column clients\.nickname: text -> none/.test(seen) && /no answer: table gift_cards/.test(seen) && /no answer: type sessions\.completion_date: text ->/.test(seen), '4: a later file with one more column, one more table and one other type: all three are named', seen);
  console.log(`     copied: ${copiedTables(production).length} of ${production.tables.length} tables`);
}

async function main() {
  const started = Date.now();
  const clients = [];
  const remove = () => stack.remove(PROOF, { stdio: 'ignore' });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { remove(); process.exit(1); });
  try {
    remove(); // what a stopped run left
    const s = stack.newSettings(PROOF);
    const env = { PATH: process.env.PATH, HOME: process.env.HOME, ...Object.fromEntries(Object.entries(s).map(([k, v]) => [k, String(v)])) };
    stack.compose(PROOF, ['up', '-d', '--wait', 'db'], { env, stdio: 'ignore' });
    stack.compose(PROOF, ['exec', '-T', 'db', 'psql', '-q', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', 'postgres'], { env, input: stack.adminSql(s.DB_ADMIN_PASSWORD), stdio: ['pipe', 'ignore', 'inherit'] });
    await prove(s, clients);
  } catch (err) {
    check(false, `stopped: ${err.stack}`);
  } finally {
    await Promise.all(clients.map((c) => c.end().catch(() => {})));
    remove();
  }
  const rest = (docker(['ps', '-a', '--format', '{{.Names}}']) + docker(['volume', 'ls', '--format', '{{.Name}}'])).split('\n').filter((n) => n.startsWith(PROOF.project));
  check(!rest.length, 'nothing of this proof is left in Docker', rest.join(', '));
  console.log(`${failed ? `${failed} FAILED, ` : 'All passed: '}${passed} checks in ${Math.round((Date.now() - started) / 1000)} s`);
  process.exit(failed ? 1 : 0);
}

main();
