#!/usr/bin/env node
/**
 * Proves, from empty, that koott-b's database works on plain Postgres as on Supabase (story 1.2,
 * requirements 1, 2 and 6). About a minute on a quiet Mac:
 *
 *   node deploy/local-aws/prove.js
 *
 * It starts two servers of its own and removes them at the end, pass or fail: a second copy of
 * this stack (project koott-local-aws-check) and a Supabase one (supabaseCopy.js). The stack that `stack.js start` runs, the local Supabase and every other container
 * are left as they are; the end shows Docker's lists before and after.
 *
 * Exit 0 when all pass.
 */
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { Client } = require('pg');
const stack = require('./stack');
const supabaseCopy = require('./supabaseCopy');
const { shapeOf, differences } = require('./databaseShape');
const { readTables, rowFor } = require('./sampleRows');
const migrate = require('../../scripts/migrate');
const bootstrap = require('../../scripts/bootstrap-database');

const ROOT = path.join(__dirname, '..', '..');
const CHECK = { project: 'koott-local-aws-check', envFile: path.join(__dirname, '.env.check'), dbPort: 55442, restPort: 55440 };
const SUPA = { name: 'koott-local-aws-check-supabase', dbPort: 55443, restPort: 55441 };
const { docker } = supabaseCopy;
const RECEIVER_PORT = 55449;

/** What differs between the two databases on purpose, or cannot be the same; all else must match. */
const EXPECTED = [
  { part: 'extensions', why: "Supabase's own; koott-b uses none of them" },
  { part: 'roles', line: /^authenticator /, why: 'Supabase loads safeupdate for this role: an update or delete with no filter is refused there by the database, here by koott-b (utils/unfilteredWrite.js)' },
];

let failed = 0;
const check = (ok, what, detail = '') => {
  if (!ok) failed += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${!ok && detail ? `\n       ${detail}` : ''}`);
  return ok;
};
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
async function until(what, fn, ms = 60000) {
  const end = Date.now() + ms;
  let last;
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch (e) { last = e; }
    if (Date.now() > end) throw new Error(`waited ${ms / 1000} s for ${what}${last ? `: ${last.message}` : ''}`);
    await sleep(100);
  }
}
const pg = async (connectionString) => { const c = new Client({ connectionString }); c.on('error', () => {}); await c.connect(); return c; };
const dockerLists = () => ({
  containers: docker(['ps', '-a', '--no-trunc', '--format', '{{.ID}} {{.Names}} {{.State}}']).trim().split('\n').filter((l) => !l.includes(CHECK.project)).sort(),
  networks: docker(['network', 'ls', '--no-trunc', '--format', '{{.ID}} {{.Name}}']).trim().split('\n').sort(),
  volumes: docker(['volume', 'ls', '--format', '{{.Name}}']).trim().split('\n').sort(),
});

// ── The two servers ──────────────────────────────────────────────────────────────────────────
function clear() {
  supabaseCopy.remove(SUPA);
  stack.remove(CHECK, { stdio: 'ignore' });
}

async function runMigrate(url, argv = [], more = {}) {
  const lines = [];
  const code = await migrate.run({ argv, connectionString: url, out: (l) => lines.push(l), ...more });
  return { code, lines, text: lines.join('\n') };
}

// ── PostgREST, as koott-b and as a stranger would call it ────────────────────────────────────
function api(db, role) {
  const token = role === 'anon' ? null : stack.roleToken(role, db.secret);
  return async (method, target, body) => {
    const res = await fetch(`${db.rest}/${target}`, {
      method,
      headers: { ...(token && { authorization: `Bearer ${token}` }), 'content-type': 'application/json', prefer: 'return=representation' },
      body: body && JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
}

/** Insert, read, update and delete one row in every table as service_role. Returns the problems. */
async function everyTable(db, tables) {
  const call = api(db, 'service_role');
  const inserted = {};
  const problems = [];
  const own = (t, row) => t.pk.map((k) => `${k}=eq.${encodeURIComponent(row[k])}`).join('&');
  for (const t of tables) {
    const row = rowFor(t, inserted);
    const post = await call('POST', t.name, row);
    if (post.status !== 201) { problems.push(`${t.name} insert ${post.status} ${JSON.stringify(post.body)}`); continue; }
    [inserted[t.name]] = post.body;
    const read = await call('GET', `${t.name}?${own(t, post.body[0])}`);
    if (read.status !== 200 || read.body.length !== 1) problems.push(`${t.name} read ${read.status}`);
    const column = (t.columns.find((c) => !t.pk.includes(c.name) && !/^bigint|^integer/.test(c.type)) || t.columns[0]).name;
    const patch = await call('PATCH', `${t.name}?${own(t, post.body[0])}`, { [column]: post.body[0][column] });
    if (patch.status !== 200 || patch.body.length !== 1) problems.push(`${t.name} update ${patch.status} ${JSON.stringify(patch.body)}`);
  }
  // As anon and authenticated while every table holds a row, so a leak would show.
  const strangers = {};
  for (const role of ['anon', 'authenticated']) {
    const ask = api(db, role);
    for (const t of tables.filter((x) => inserted[x.name])) {
      const row = inserted[t.name];
      const column = t.columns[0].name;
      const answers = [
        await ask('GET', t.name), await ask('POST', t.name, rowFor(t, inserted)),
        await ask('PATCH', `${t.name}?${own(t, row)}`, { [column]: row[column] }), await ask('DELETE', `${t.name}?${own(t, row)}`),
      ];
      strangers[`${role} ${t.name}`] = answers.map((a) => `${a.status}${a.body && a.body.code ? ` ${a.body.code}` : ''}${Array.isArray(a.body) ? ` ${a.body.length} rows` : ''}`).join(', ');
    }
  }
  for (const t of [...tables].reverse().filter((x) => inserted[x.name])) {
    const del = await call('DELETE', `${t.name}?${own(t, inserted[t.name])}`);
    if (del.status !== 200 || del.body.length !== 1) problems.push(`${t.name} delete ${del.status} ${JSON.stringify(del.body)}`);
  }
  return { problems, strangers };
}

// ── The listing refresh ──────────────────────────────────────────────────────────────────────
const HOOK_SECRET = crypto.randomBytes(16).toString('hex');
const receiver = { calls: [], onCall: null };
receiver.server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', async () => {
    if (req.url === '/hang') return; // a receiver that never answers
    if (receiver.onCall) await receiver.onCall();
    receiver.calls.push({ at: Date.now(), good: req.method === 'POST' && req.headers['x-webhook-secret'] === HOOK_SECRET, body });
    res.writeHead(202, { 'content-type': 'application/json' }).end('{"success":true}');
  });
});

/** koott-b's settings for a child process: this database only, live jobs off, no .env read. */
const koottEnv = (db) => ({
  PATH: process.env.PATH, NODE_ENV: 'test', LOG_LEVEL: 'info', LIVE_JOBS: 'off',
  KOOTT_ENV: 'local', DATABASE_URL: db.url, DATABASE_API_URL: db.rest, DATABASE_API_KEY: stack.roleToken('service_role', db.secret),
  // Files and sign-in are not asked for anything here: a closed port.
  SUPABASE_URL: 'http://127.0.0.1:9', SUPABASE_ANON_KEY: 'none', SUPABASE_SERVICE_ROLE_KEY: 'none',
  JWT_SECRET: 'prove', FRONTEND_URL: 'http://localhost:3000', ALLOWED_ORIGINS: 'http://localhost:3000',
  LISTING_WEBHOOK_SECRET: HOOK_SECRET,
});
const NO_DOTENV = ['-r', path.join(ROOT, '__tests__', 'support', 'noDotenv.cjs')];
/** A koott-b process, awaited: the receiver above answers it meanwhile. */
const node = (db, args, more = {}) => new Promise((resolve) => {
  const child = spawn(process.execPath, [...NO_DOTENV, ...args], { cwd: ROOT, env: { ...koottEnv(db), ...more }, timeout: 30000 });
  let text = '';
  child.stdout.on('data', (d) => { text += d; });
  child.stderr.on('data', (d) => { text += d; });
  child.on('close', (status) => resolve({ status, text }));
});
const runJob = (db) => node(db, ['worker.js', '--run', 'listing-refresh']);

async function refreshChecks(db, owner) {
  const plain = db.name === 'plain';
  const say = (t) => `${db.name}: ${t}`;
  const waiting = async () => (await owner.query('select count(*)::int as n from public.listing_changes')).rows[0].n;
  const hookTo = (url) => owner.query("update public.internal_webhooks set url = $1 where name = 'listing_changed'", [url]);
  // pg_net calls from inside the container, the worker from this Mac.
  const receiverUrl = `http://${plain ? '127.0.0.1' : 'host.docker.internal'}:${RECEIVER_PORT}/listing-changed`;

  const set = await node(db, ['scripts/setListingWebhook.js'], { LISTING_WEBHOOK_URL: receiverUrl });
  check(set.status === 0, say('scripts/setListingWebhook.js sets the address'), set.text);

  const app = api(db, 'service_role');
  const byApp = async (method, target, body) => {
    const r = await app(method, target, body);
    if (r.status >= 300) throw new Error(`${method} ${target}: ${r.status}`);
  };
  const add = (email) => byApp('POST', 'psychologists', { email, password_hash: 'x', first_name: 'Sample', last_name: 'Person' });
  const SCRIPT = "require('./config/supabase').supabaseAdmin.from('psychologists').update({ designation: 'Script' }).eq('email', 'a@example.invalid').then(({ error }) => process.exit(error ? 1 : 0))";

  // The first edit goes by a real worker's own clock; the rest by one run each, to keep this short.
  let worker = plain ? spawn(process.execPath, [...NO_DOTENV, 'worker.js'], { cwd: ROOT, env: koottEnv(db), stdio: 'ignore' }) : null;
  const edits = {
    'an add by the app': () => add('a@example.invalid'),
    'an edit by the app': () => byApp('PATCH', 'psychologists?email=eq.a@example.invalid', { first_name: 'App' }),
    'an edit by a script': async () => { if ((await node(db, ['-e', SCRIPT])).status !== 0) throw new Error('the script failed'); },
    'an edit in SQL': () => owner.query("update psychologists set first_name = 'Sql' where email = 'a@example.invalid'"),
    'a hide': () => byApp('PATCH', 'psychologists?email=eq.a@example.invalid', { is_active: false }),
    'a delete': () => byApp('DELETE', 'psychologists?email=eq.a@example.invalid'),
  };
  for (const [what, edit] of Object.entries(edits)) {
    const before = receiver.calls.length;
    const from = Date.now();
    await edit();
    if (plain && !worker) await runJob(db);
    const call = await until(what, () => receiver.calls[before]).catch(() => null);
    await sleep(300); // time for a second call, or the rows' delete
    const left = await waiting();
    const seconds = call ? ((call.at - from) / 1000).toFixed(1) : '-';
    check(call && call.good && receiver.calls.length === before + 1 && left === 0,
      say(`${what} refreshes the list once, ${seconds} s${worker ? " by the worker's own clock" : ''}`), `${receiver.calls.length - before} calls, ${left} waiting`);
    if (worker) {
      worker.kill('SIGTERM');
      const code = await new Promise((r) => { worker.on('exit', r); });
      check(code === 0, say('the worker stops cleanly'));
      worker = null;
    }
  }

  await add('b@example.invalid');
  await add('c@example.invalid');
  if (plain) await runJob(db); else await sleep(1500);
  let before = receiver.calls.length;
  await owner.query("update psychologists set updated_at = now(), password_hash = 'y' where email = 'b@example.invalid'");
  if (!plain) await sleep(1500);
  check((await waiting()) === 0 && receiver.calls.length === before, say('a password or timestamp change alone refreshes nothing'));

  // A dead receiver: nothing there, then one that never answers.
  for (const [what, url] of [['closed', 'http://127.0.0.1:9/x'], ['silent', receiverUrl.replace('listing-changed', 'hang')]]) {
    await hookTo(url);
    const took = [];
    for (let i = 0; i < 5; i += 1) {
      const from = Date.now();
      const { rowCount } = await owner.query("update psychologists set first_name = $1 where email = 'b@example.invalid'", [`${what} ${i}`]);
      took.push(rowCount === 1 ? Date.now() - from : Infinity);
    }
    // The middle one of five: a busy Mac can hold up any single write.
    const ms = took.sort((x, y) => x - y)[2];
    check(took[4] < Infinity && ms < 200, say(`with a ${what} receiver every write succeeds, ${ms} ms`), took.join(', '));
    if (plain) {
      const kept = await waiting();
      const r = await runJob(db);
      check(r.status === 1 && kept > 0 && (await waiting()) === kept, say(`the job fails and the ${kept} waiting row(s) stay`), r.text);
      check(!r.text.includes(HOOK_SECRET), say('its log does not hold the secret'));
    }
  }
  await hookTo(receiverUrl);
  if (!plain) { check((await waiting()) === 0, say('no row ever waits where pg_net makes the call')); return; }

  // One call for many rows; a change saved while it is out keeps its own row.
  await owner.query("insert into public.listing_changes (table_name, op) select 'psychologists', 'UPDATE' from generate_series(1, 1500)");
  before = receiver.calls.length;
  receiver.onCall = () => owner.query("update psychologists set first_name = 'During' where email = 'c@example.invalid'");
  await runJob(db);
  receiver.onCall = null;
  check(receiver.calls.length === before + 1 && (await waiting()) === 1, say('more than 1,500 waiting rows make one call; the change saved during it still waits'), `${receiver.calls.length - before} calls, ${await waiting()} waiting`);
  await runJob(db);

  // Two edits at once, and an outbox someone has locked.
  const [a, b] = [await pg(db.url), await pg(db.url)];
  await a.query('begin');
  await a.query("update psychologists set first_name = 'A' where email = 'b@example.invalid'");
  let from = Date.now();
  await b.query("update psychologists set first_name = 'B' where email = 'c@example.invalid'");
  check(Date.now() - from < 200, say('two edits at once do not wait on each other'));
  await a.query('commit');
  await a.query('begin');
  await a.query('lock table public.listing_changes in access exclusive mode');
  from = Date.now();
  const locked = await b.query("update psychologists set first_name = 'C' where email = 'c@example.invalid'");
  check(locked.rowCount === 1 && Date.now() - from < 1000, say(`with the outbox locked the write still succeeds, ${Date.now() - from} ms`));
  await a.query('rollback');
  await Promise.all([a.end(), b.end()]);
  await owner.query("delete from psychologists where email like '%@example.invalid'");
  await runJob(db);
}

// ── Rows that arrive by copy ─────────────────────────────────────────────────────────────────
async function copyChecks(superUrl) {
  const target = await pg(superUrl('koott'));
  const count = async (sql) => Number((await target.query(sql)).rows[0].n);
  const waiting = () => count('select count(*) as n from public.listing_changes');
  const add = (from, to) => `insert into public.psychologists (email, password_hash, first_name, last_name)
    select 'copy' || g || '@example.invalid', 'x', 'Copied', 'Row' from generate_series(${from}, ${to}) g`;

  await target.query('begin');
  await target.query('set local session_replication_role = replica');
  await target.query(add(1, 5));
  await target.query('commit');
  check((await waiting()) === 0, 'copy: rows written in the replica role add no waiting row');
  await target.query("delete from public.psychologists where email like 'copy%'");
  await target.query('delete from public.listing_changes');

  // A real publication and subscription, between two databases of this server.
  await target.query('create database koott_source');
  docker(['exec', `${CHECK.project}-db-1`, 'sh', '-c',
    'pg_dump -U postgres --schema-only --section=pre-data -t public.psychologists koott | psql -q -U postgres -d koott_source'], { stdio: 'ignore' });
  const source = await pg(superUrl('koott_source'));
  await source.query('alter table public.psychologists add primary key (id)');
  await source.query(add(1, 10));
  await source.query('create publication therapists for table public.psychologists');
  await source.query("select pg_create_logical_replication_slot('koott_check', 'pgoutput')");
  await target.query("create subscription therapists connection 'host=127.0.0.1 dbname=koott_source user=postgres' publication therapists with (create_slot = false, slot_name = 'koott_check')");
  await until('the first copy', async () => (await count("select count(*) as n from public.psychologists where email like 'copy%'")) === 10);
  await source.query(add(11, 30));
  await source.query("update public.psychologists set first_name = 'Changed' where email in ('copy1@example.invalid', 'copy20@example.invalid')");
  await source.query("delete from public.psychologists where email = 'copy30@example.invalid'");
  await until('the live copy', async () => (await count("select count(*) as n from public.psychologists where email like 'copy%'")) === 29
    && (await count("select count(*) as n from public.psychologists where first_name = 'Changed'")) === 2);
  check((await waiting()) === 0, 'copy: 30 inserts, 2 updates and a delete by real replication add no waiting row');
  await target.query("update public.psychologists set first_name = 'Here' where email = 'copy2@example.invalid'");
  check((await waiting()) === 1, 'copy: an ordinary edit beside it adds one');
  await target.query('drop subscription therapists');
  await target.query("delete from public.psychologists where email like 'copy%'");
  await target.query('delete from public.listing_changes');
  await source.end();
  await target.end();
}

// ── The replaced-by list, on a table shaped like production's ────────────────────────────────
async function replacedChecks(superUrl) {
  const admin = await pg(superUrl('postgres'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'koott-replaced-'));
  const write = (name, sql) => fs.writeFileSync(path.join(dir, name), sql);
  write('0002_old.sql', 'create table if not exists answers (id int, test_slug text);\ncreate index if not exists answers_idx on answers (test_slug);\n');
  const replaced = [{ file: '0002_old.sql', by: '0003_fix.sql', when: 'answers has other columns',
    condition: "select to_regclass('public.answers') is not null and not exists (select 1 from information_schema.columns where table_name = 'answers' and column_name = 'test_slug') as holds" }];
  for (const [name, first] of [['other_shape', 'create table answers (id int, assessment text);'], ['our_shape', 'select 1;']]) {
    await admin.query(`create database ${name}`);
    write('0001_first.sql', first);
    fs.rmSync(path.join(dir, '0003_fix.sql'), { force: true });
    if (name === 'other_shape') {
      const refused = await runMigrate(superUrl(name), [], { dir, replaced });
      check(refused.code === 1 && /0003_fix\.sql, is not in the folder/.test(refused.text), 'replaced-by: refused while the later file is missing', refused.text);
    }
    write('0003_fix.sql', 'select 3;');
    const r = await runMigrate(superUrl(name), [], { dir, replaced });
    const wanted = name === 'other_shape' ? /replaced 0002_old\.sql by 0003_fix\.sql/ : /applied 0002_old\.sql/;
    check(r.code === 0 && wanted.test(r.text), `replaced-by: ${name === 'other_shape' ? 'recorded where its condition holds' : 'the file runs where it does not'}`, r.text);
  }
  fs.rmSync(dir, { recursive: true, force: true });
  await admin.end();
}

// ── An admin that may not grant BYPASSRLS ────────────────────────────────────────────────────
async function withoutBypass(db, settings, superUrl) {
  const root = await pg(superUrl('postgres'));
  await root.query('alter role service_role nobypassrls');
  await root.query('alter role koott_admin nobypassrls');
  await root.end();
  const lines = [];
  const code = await bootstrap.run({ env: { ADMIN_DATABASE_URL: settings.ADMIN_DATABASE_URL }, out: (l) => lines.push(l) });
  check(code === 0 && /may not grant BYPASSRLS/.test(lines.join()), 'no BYPASSRLS: the bootstrap says so and goes on', lines.join(' '));
  const status = await runMigrate(db.url, ['--status']);
  check(status.code === 1 && /service_role sees no rows in/.test(status.text), 'no BYPASSRLS: --status exits 1 while tables are closed', status.lines.at(-1));
  await runMigrate(db.url);
  const { problems, strangers } = await everyTable(db, db.tables);
  check((await runMigrate(db.url, ['--status'])).code === 0 && !problems.length, 'no BYPASSRLS: with a policy per table every table works as service_role', problems.join('; '));
  check(!Object.values(strangers).some((x) => /[1-9]\d* rows|\b201\b/.test(x)), 'no BYPASSRLS: anon and authenticated still see and change nothing');
}

/** An update and a delete with no filter: refused by Supabase itself, and by koott-b on plain. */
async function unfilteredChecks(plain, supabase) {
  const SCRIPT = (verb) => `const t = require('./config/supabase').supabaseAdmin.from('redirects');
    (${verb === 'update' ? "t.update({ to_path: '/x' })" : 't.delete()'}).then(({ status, error }) => console.log('ANSWER ' + JSON.stringify([status, error && { ...error, message: error.message }])))`;
  const row = { from_path: '/prove', to_path: '/kept' };
  for (const verb of ['update', 'delete']) {
    const here = /ANSWER (.*)/.exec((await node(plain, ['-e', SCRIPT(verb)])).text);
    // Asked of the Supabase copy directly, so its own refusal answers, not koott-b's.
    const there = await api(supabase, 'service_role')(verb === 'update' ? 'PATCH' : 'DELETE', 'redirects', verb === 'update' ? { to_path: '/x' } : undefined);
    const [status, error] = here ? JSON.parse(here[1]) : [];
    check(status === there.status && status === 400 && ['code', 'message', 'details', 'hint'].every((k) => error[k] === there.body[k]),
      `both: ${verb === 'update' ? 'an update' : 'a delete'} with no filter is refused with the same answer`, `${here && here[1]} | ${there.status} ${JSON.stringify(there.body)}`);
  }
  const call = api(plain, 'service_role');
  await call('POST', 'redirects', row);
  await node(plain, ['-e', SCRIPT('delete')]);
  const kept = await call('GET', 'redirects?from_path=eq./prove');
  check(kept.body.length === 1 && kept.body[0].to_path === '/kept', 'plain: the rows are untouched after it');
  await call('DELETE', 'redirects?from_path=eq./prove');
}

async function main() {
  const started = Date.now();
  clear(); // what a stopped run left
  const lists = dockerLists();
  receiver.server.listen(RECEIVER_PORT, '127.0.0.1'); // Docker Desktop lets a container reach it
  try {
    const s = stack.start(CHECK, { stdio: 'ignore' });
    const plain = { name: 'plain', url: s.DATABASE_URL, rest: s.DATABASE_API_URL, secret: s.PGRST_JWT_SECRET };
    const superUrl = (name) => `postgresql://postgres:${s.DB_SUPERUSER_PASSWORD}@127.0.0.1:${CHECK.dbPort}/${name}`;
    const c = await supabaseCopy.start(SUPA);
    const supabase = { name: 'supabase', url: c.DATABASE_URL, rest: c.DATABASE_API_URL, secret: c.PGRST_JWT_SECRET };

    const first = await runMigrate(supabase.url);
    check(first.code === 0 && /applied 0037_/.test(first.text) && !/^replaced/m.test(first.text), 'supabase: every file applies from empty, 0037 too', first.lines.slice(-3).join(' '));
    for (const db of [plain, supabase]) {
      db.client = await pg(db.url);
      const before = JSON.stringify(await shapeOf(db.client));
      const status = await runMigrate(db.url, ['--status']);
      check(status.code === 0 && / 0 pending/.test(status.text), `${db.name}: ${status.lines.at(-1)}`);
      const again = await runMigrate(db.url);
      check(again.code === 0 && /Nothing to apply/.test(again.text) && before === JSON.stringify(await shapeOf(db.client)), `${db.name}: a second run changes nothing`);
    }
    const { rows: [me] } = await plain.client.query('select current_user as name, rolsuper or rolcreaterole or rolcreatedb or rolbypassrls or rolreplication as more from pg_roles where rolname = current_user');
    check(me.name === bootstrap.OWNER && me.more === false, `plain: migrated by ${me.name}, not a superuser and with no other special right`);
    const replacedRow = (await plain.client.query("select file_name, replaced_by, length(checksum) as n from schema_migrations where replaced_by is not null")).rows;
    check(replacedRow.length === 1 && replacedRow[0].n === 64, `plain: ${replacedRow.map((r) => `${r.file_name} replaced by ${r.replaced_by}`).join()}, checksum kept`);

    const twice = [];
    const shape = JSON.stringify(await shapeOf(plain.client));
    const code = await bootstrap.run({ env: s, out: (l) => twice.push(l) });
    check(code === 0 && shape === JSON.stringify(await shapeOf(plain.client)), 'plain: a second bootstrap changes nothing', twice.join(' '));

    const diff = differences(await shapeOf(plain.client), await shapeOf(supabase.client));
    const known = (d) => EXPECTED.find((e) => e.part === d.part && (!e.line || e.line.test(d.line)));
    const surprises = diff.filter((d) => !known(d));
    check(!surprises.length, 'both: same tables, columns, rules, indexes, functions, grants, policies, triggers, roles and settings', surprises.map((d) => `${d.part}, only on ${d.only === 'a' ? 'plain' : 'supabase'}: ${d.line}`).join('\n       '));
    diff.filter(known).forEach((d) => console.log(`     known difference, ${d.part}, only on ${d.only === 'a' ? 'plain' : 'supabase'}: ${d.line} (${known(d).why})`));

    const strangers = {};
    for (const db of [plain, supabase]) {
      db.tables = await readTables(db.client);
      const r = await everyTable(db, db.tables);
      strangers[db.name] = r.strangers;
      check(!r.problems.length, `${db.name}: all ${db.tables.length} tables inserted, read, updated and deleted as service_role through PostgREST`, r.problems.join('\n       '));
      const leaks = Object.entries(r.strangers).filter(([, a]) => /[1-9]\d* rows|\b201\b/.test(a));
      check(!leaks.length, `${db.name}: anon and authenticated read no row and change none, in every table`, leaks.map((l) => l.join(' ')).join('; '));
    }
    const unlike = Object.keys(strangers.plain).filter((k) => strangers.plain[k] !== strangers.supabase[k]);
    check(!unlike.length, `both: anon and authenticated get the same answer, status and error code, for ${Object.keys(strangers.plain).length} role and table pairs`, unlike.slice(0, 5).map((k) => `${k}: ${strangers.plain[k]} | ${strangers.supabase[k]}`).join('\n       '));

    await unfilteredChecks(plain, supabase);
    await refreshChecks(plain, plain.client);
    await refreshChecks(supabase, supabase.client);
    await copyChecks(superUrl);
    await replacedChecks(superUrl);
    await withoutBypass(plain, s, superUrl);

    const ports = docker(['ps', '--filter', `name=${CHECK.project}`, '--format', '{{.Ports}}']);
    const running = docker(['ps', '--filter', 'name=koott-local-aws-', '--format', '{{.Ports}}']);
    check(!/0\.0\.0\.0|\[::\]/.test(ports + running), 'every port of the stack listens on 127.0.0.1 only', ports);
    const users = ['db-1', 'rest-1'].map((n) => docker(['inspect', '--format', '{{.Config.User}}', `${CHECK.project}-${n}`]).trim());
    check(users.every((u) => u && !/^(0|root)\b/.test(u)), `the stack's containers run as ${users.join(' and ')}, not root`);
    await Promise.all([plain.client.end(), supabase.client.end()]);
  } catch (err) {
    check(false, `stopped: ${err.message}`);
  } finally {
    receiver.server.closeAllConnections();
    receiver.server.close();
    clear();
  }
  // What is left with this proof's name is its fault; anything else that moved meanwhile is another
  // session's, and is shown so a person can tell.
  const after = dockerLists();
  const moved = Object.keys(lists).flatMap((k) => [...lists[k].filter((l) => !after[k].includes(l)).map((l) => `gone: ${l}`), ...after[k].filter((l) => !lists[k].includes(l)).map((l) => `new: ${l}`)]);
  const left = docker(['ps', '-a', '--format', '{{.Names}}']) + docker(['network', 'ls', '--format', '{{.Name}}']) + docker(['volume', 'ls', '--format', '{{.Name}}']);
  check(!left.includes(CHECK.project), 'nothing of this proof is left in Docker');
  if (moved.length) console.log(`     Docker's lists changed while this ran, not by names used here:\n       ${moved.join('\n       ')}`);
  else console.log(`ok   Docker's lists are as before: ${after.containers.length} containers, ${after.networks.length} networks, ${after.volumes.length} volumes`);
  console.log(`${failed ? `${failed} FAILED` : 'All passed'} in ${Math.round((Date.now() - started) / 1000)} s`);
  process.exit(failed ? 1 : 0);
}

main();
