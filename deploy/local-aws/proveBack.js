#!/usr/bin/env node
/**
 * Proves the return feed (story 2.3): what the new system writes reaches the old database, on two Postgres
 * 17 servers of its own with made-up rows. The copy forward runs first, as at the switch.
 *
 *   node deploy/local-aws/proveBack.js      about two minutes; SHOW=1 prints what koott-b logs
 *   node deploy/local-aws/proveBack.js sender      the same cases, carried by our own sender (backSend.js), the form
 *                                                  for hosted databases
 *
 * In this order: what mark refuses; the way back before the opening, with put-back and with a lost feed; the
 * feed from the mark over the content load and rules.js to the opening; every case of the ticket, written
 * through koott-b's own functions where there is one; both servers killed in the middle; the feed stopped and
 * started; a change the old side refuses, passed over and repaired; the content load undone after the opening, by
 * its own undo and by put-back; the end, after which the first copy refuses that database for good. Before the
 * opening the first copy resumes, and must not send anything back.
 *
 * Each stage ends with story 2.2's comparison (back.js compare) and with a look of the proof's own, value
 * by value (own()), which shares no code with it. koott-b runs in a process that reaches only this
 * proof's ports (flowGuard.cjs). Everything is removed at the end. Exit 0 when all pass.
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { fork } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');

// ── koott-b ──────────────────────────────────────────────────────────────────────────────────
function program() {
  const at = (m) => require(path.join(ROOT, m));
  const put = (m, exports) => { const id = require.resolve(path.join(ROOT, m)); require.cache[id] = { id, filename: id, loaded: true, exports }; };
  const silent = new Proxy({}, { get: (_t, k) => (k === 'then' || typeof k === 'symbol' ? undefined : async () => ({ success: false })) });
  ['utils/emailService', 'utils/whatsapp'].forEach((m) => put(m, silent));
  put('utils/meetLinkService', { deleteCalendarEvent: async () => ({ success: true }) });
  put('config/razorpay', { getRazorpayInstance: () => ({}), getRazorpayConfig: () => ({}) });
  const storage = at('utils/storage');
  storage.remove = async () => ({ data: [], error: null });
  storage.list = async () => ({ data: [], error: null });
  const user = { id: process.env.PROOF_ADMIN, role: 'superadmin', email: 'admin@example.invalid' };
  const RealDate = Date;
  process.on('message', async ({ n, file, name, req = {}, now }) => {
    let out = null;
    const res = { statusCode: 200, locals: {}, status(c) { this.statusCode = c; return this; }, json(body) { out = { status: this.statusCode, body }; return this; }, set() { return this; }, setHeader() {} };
    if (now) global.Date = class extends RealDate { constructor(...a) { super(...(a.length ? a : [now])); } static now() { return now; } };
    try {
      await at(`controllers/${file}`)[name]({ user, query: {}, params: {}, body: {}, headers: {}, baseUrl: '', method: 'POST', originalUrl: '/proof', ip: '127.0.0.1', get: () => undefined, ...req }, res);
      await new Promise((r) => { setTimeout(r, 200); }); // the audit row of some comes after the answer
      process.send({ done: n, out });
    } catch (err) { process.send({ done: n, error: err.stack || String(err) }); } finally { global.Date = RealDate; }
  });
  process.send({ ready: true });
}

// ── The proof ────────────────────────────────────────────────────────────────────────────────
const pairs = require('./copyPair');
const { more, idOf, SMALL } = require('./madeUpProduction');

const { until, sleep } = pairs;
const { startSender, killAll } = require('./aSender');
const SENDER = process.argv[2] === 'sender';
const proof = process.argv[2] === '--program' ? null : require('./ownRun').ownRun('koott-back', { ports: { old: 55501, fresh: 55502, rest: 55503, nowhere: 55504 } });
const { name: NAME, ports: PORTS } = proof || {};
let passed = 0;
let failed = 0;
const said = [];
function check(ok, what, detail) {
  if (ok) passed += 1; else failed += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${!ok && detail !== undefined ? `\n       ${String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 2500)}` : ''}`);
  return ok;
}
const show = (title, text) => console.log(`     ${title}\n${text.split('\n').map((l) => `       | ${l}`).join('\n')}`);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const uuid = () => crypto.randomUUID();
const programs = [];

async function koottB(w, admin) {
  const env = {
    PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: os.tmpdir(), TZ: 'UTC', NODE_ENV: 'development', KOOTT_ENV: 'local', LIVE_JOBS: 'off', EMAILS_OFF: 'on',
    DATABASE_URL: w.env.DATABASE_URL, DATABASE_API_URL: w.api.url, DATABASE_API_KEY: w.api.key, STORAGE_URL: `http://127.0.0.1:${PORTS.nowhere}`, STORAGE_KEY: 'proof-only', AUTH_URL: `http://127.0.0.1:${PORTS.nowhere}`, AUTH_KEY: 'proof-only',
    JWT_SECRET: 'proof-only-0123456789-0123456789-0123456789', FRONTEND_URL: 'http://localhost:55497', FLOW_PORTS: `${PORTS.fresh},${PORTS.rest}`, FLOW_LOG: path.join(w.folder, 'outside.log'), PROOF_ADMIN: admin,
    AWS_ACCESS_KEY_ID: 'made-up', AWS_SECRET_ACCESS_KEY: 'made-up', AWS_SESSION_TOKEN: '', AWS_PROFILE: '', AWS_CONFIG_FILE: '/dev/null', AWS_SHARED_CREDENTIALS_FILE: '/dev/null', AWS_EC2_METADATA_DISABLED: 'true',
  };
  const p = fork(__filename, ['--program'], { env, cwd: ROOT, execArgv: ['-r', path.join(ROOT, '__tests__/support/noDotenv.cjs'), '-r', path.join(__dirname, 'flowGuard.cjs')], stdio: ['ignore', process.env.SHOW ? 'inherit' : 'ignore', 'pipe', 'ipc'] });
  programs.push(p);
  let text = '';
  p.stderr.on('data', (d) => { text += d; if (process.env.SHOW) process.stderr.write(d); });
  const open = new Map();
  let n = 0;
  await new Promise((resolve, reject) => {
    p.on('exit', (code) => { open.forEach((f) => f({ error: `koott-b stopped (${code})` })); reject(new Error(`koott-b stopped (${code}): ${text.slice(-1500)}`)); });
    p.on('message', (m) => { if (m.ready) resolve(); else { open.get(m.done)?.(m); open.delete(m.done); } });
  });
  /** One handler of koott-b: { status, body }. */
  const call = (file, name, req, now) => new Promise((resolve, reject) => { n += 1; open.set(n, (m) => (m.error ? reject(new Error(m.error)) : resolve(m.out))); p.send({ n, file, name, req, now }); });
  call.said = () => text;
  call.end = () => p.kill('SIGKILL');
  return call;
}

/**
 * Both sides, every value the old side knows, read by the proof itself: ids and columns that differ.
 * Text is compared as Postgres writes it; only 10:30 and 10:30:00 are the same.
 */
async function own(w) {
  const old = await w.open(w.superuser.old);
  const fresh = await w.open(w.superuser.fresh);
  const out = [];
  let rows = 0;
  try {
    const { rows: columns } = await old.query("select table_name::text as t, array_agg(column_name::text order by column_name) as cs from information_schema.columns where table_schema = 'public' and table_name = any($1) group by 1 order by 1", [w.tables]);
    for (const c of [old, fresh]) await c.query("set timezone = 'UTC'");
    for (const { t, cs } of columns) {
      const key = cs.includes('id') ? 'id' : 'psychologist_id';
      const read = async (c) => new Map((await c.query({ text: `select "${key}"::text, ${cs.map((x) => `"${x}"::text`).join(', ')} from public."${t}"`, rowMode: 'array' })).rows.map((r) => [r[0], r.slice(1).map((v) => (/^\d\d:\d\d$/.test(v || '') ? `${v}:00` : v))]));
      const [a, b] = [await read(old), await read(fresh)];
      rows += b.size;
      for (const id of new Set([...a.keys(), ...b.keys()])) {
        if (!a.has(id) || !b.has(id)) out.push(`${t} ${id} only ${a.has(id) ? 'old' : 'new'}`);
        else cs.forEach((x, i) => { if (a.get(id)[i] !== b.get(id)[i]) out.push(`${t} ${id} ${x}`); });
      }
    }
  } finally { await old.end(); await fresh.end(); }
  return { out: out.sort(), rows, tables: w.tables.length };
}

/** Sorted here: in an aggregate, `order by 1` is the constant 1. */
const things = async (c) => Object.fromEntries(Object.entries(await thingsOf(c)).map(([k, v]) => [k, Array.isArray(v) ? [...v].sort() : v]));
const thingsOf = async (c) => (await c.query(`select (select coalesce(array_agg(subname::text order by 1), '{}') from pg_subscription) as subscriptions, (select coalesce(array_agg(slot_name::text order by 1), '{}') from pg_replication_slots) as slots,
  (select coalesce(array_agg(pubname::text order by 1), '{}') from pg_publication) as publications, (select array_agg(rolname::text order by 1) from pg_roles) as logins, (select coalesce(array_agg(roname order by 1), '{}') from pg_replication_origin) as origins,
  (select array_agg(n.nspname || '.' || c.relname order by 1) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname !~ '^pg_' and n.nspname <> 'information_schema') as relations,
  (select array_agg(c.relname::text || c.relreplident::text order by 1) from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind = 'r') as identities,
  (select array_agg(pg_get_triggerdef(t.oid)) from pg_trigger t where not t.tgisinternal) as triggers, (select count(*)::int from pg_proc p where p.pronamespace::regnamespace::text in ('public', 'production_upgrade')) as functions`)).rows[0];

async function prove() {
  const { readStructure } = require('../../scripts/production-upgrade/structure');
  const back = require('../../scripts/database-copy/back');
  const backRights = require('../../scripts/database-copy/backRights');
  const { TABLES } = require('../../scripts/database-copy/sides');
  const newLoad = require('../../scripts/wix-backup/new-load');
  const KEPT_TABLE = newLoad.KEPT;
  const { closedHash } = require('../../utils/knownPasswords');
  const word = crypto.randomBytes(18).toString('hex');
  const pair = await pairs.start({ name: NAME, ports: { old: PORTS.old, fresh: PORTS.fresh }, rest: PORTS.rest });
  const w = { ...pair, tables: TABLES, folder: fs.mkdtempSync(path.join(os.tmpdir(), `${NAME}-`)) };
  let koott;
  const senders = []; // each ends by itself when back.js end takes its feed away
  try {
    let { old, fresh } = w;
    const env = { ...w.env, LOCAL_SERVICE_HOSTS: `${NAME}-old-link,${NAME}-new-link`, BACK_LOGIN_URL: `postgresql://koott_back:${word}@${NAME}-new-link:5432/koott`, SENDER_LOGIN_URL: w.env.OLD_DATABASE_URL.replace(/\/\/[^@]+@/, `//koott_sender:${word}@`) };
    const giveLogin = async (...argv) => { const lines = []; const code = await require('../../scripts/database-copy/senderLogin').run({ argv, env, out: (l) => lines.push(l) }); said.push(lines.join('\n')); return { code, text: lines.join('\n') }; };
    const run = async (...argv) => { const lines = []; if (argv[0] === 'start' && senders.length) { await giveLogin(); if (senders.at(-1).over) senders.push(startSender({ env })); } const code = await back.run({ argv, env, out: (l) => lines.push(l), way: SENDER ? require('../../scripts/database-copy/backSend') : null }); const text = lines.join('\n'); said.push(text); return { code, text }; };
    const must = async (...argv) => { const r = await run(...argv); if (r.code) throw new Error(`back ${argv.join(' ')}: ${r.text}`); return r; };
    const forward = async (...argv) => { const r = await w.copy(argv, env); said.push(r.text); return r; };
    const mustForward = async (...argv) => { const r = await forward(...argv); if (r.code) throw new Error(`copy ${argv.join(' ')}: ${r.text}`); return r; };
    const refused = async (what, argv, pattern) => { const r = await run(...argv); return check(r.code === 1 && pattern.test(r.text), what, r.text); };
    const arrived = (ms = 90000) => until('the feed to arrive', async () => (await run('status')).code === 0, ms, 300);
    const q = async (sql, params) => (await fresh.query(sql, params)).rows;
    const oq = async (sql, params) => (await old.query(sql, params)).rows;
    // The old side is closed and opened as on the night: with the lines of scripts/switch/old-side.js, by its own login.
    await old.query('create role anon; create role authenticated; create role service_role bypassrls; grant anon, authenticated, service_role to postgres_like');
    const chiefOfOld = await w.open(env.OLD_DATABASE_URL);
    await chiefOfOld.query('grant all on all tables in schema public to anon, authenticated, service_role; alter default privileges in schema public grant all on tables to anon, authenticated, service_role');
    const oldSide = require('../../scripts/database-copy/oldSide');
    let lines = null;
    const oldWrites = async (on) => {
      const c = await w.open(env.OLD_DATABASE_URL);
      if (!on) { const state = await oldSide.readState(c); lines = { state, ...oldSide.linesOf(state) }; }
      await c.query(on ? lines.open : lines.close);
      await c.end();
      const { why } = await oldSide[on ? 'openAgain' : 'stillOpen'](await w.open(env.OLD_DATABASE_URL), lines.state);
      check(why === null, on ? 'the old side opened again: every right is what it was' : 'the old side closed: default and rights, and a write was tried', why);
    };
    const rights = async (...argv) => { const lines = []; const code = await backRights.run({ argv, env: { ...env, ADMIN_DATABASE_URL: w.admin }, out: (l) => lines.push(l) }); said.push(lines.join('\n')); return { code, text: lines.join('\n') }; };
    /** What differs and should not: the proof's own look, without what is held back. */
    const equal = async (what, { expect = [] } = {}) => {
      const mine = await own(w);
      const hidden = new Set((await q("select id::text from public.users where role not in ('superadmin','admin','finance','psychologist','client','event_organizer')")).map((r) => `users ${r.id} only new`));
      const passwords = mine.out.filter((l) => /password_hash$/.test(l));
      const wrong = mine.out.filter((l) => !hidden.has(l) && !/password_hash$/.test(l));
      const theirs = await run('compare');
      const ok = same(wrong, expect) && [...hidden].every((h) => mine.out.includes(h)) && (expect.length ? theirs.code === 1 : theirs.code === 0 && /\nmatch: /.test(theirs.text));
      check(ok, `${what}: equal by both looks, ${mine.rows} rows of ${mine.tables} tables; held back ${hidden.size} account(s) and ${passwords.length} password(s)`, [wrong, theirs.text.split('\n').slice(-6)]);
      return { hidden, passwords };
    };

    // ── The copy forward, and what comes before the mark ──────────────────────────────────────
    const structure = await readStructure(old);
    await old.query("update public.sessions set status = 'cancelled' where id = $1", [require('./productionRows').id('sessions', 7)]); // staff put the double booking right, days before
    await w.giveRights();
    await mustForward('start');
    await until('the first load', async () => (await forward('status')).code === 0, 120000, 500);
    // Two people with a password koott-b would know, as they stand in production.
    const [knownUser, knownTherapist] = [idOf('users', 21), idOf('psychologists', 4)];
    const weak = '$2b$10$abcdefghijklmnopqrstuuJ0nQm1y9m2s9rC8Yx0m1o2p3q4r5s6t';
    await old.query('update public.users set password_hash = $1 where id = $2', [weak, knownUser]);
    await old.query('update public.psychologists set password_hash = $1 where id = $2', [weak, knownTherapist]);
    await until('that', async () => (await forward('status')).code === 0, 60000, 500);
    await refused('mark is refused while the first copy runs', ['mark'], /still running\. First: node scripts\/database-copy\/copy\.js stop/);
    await mustForward('stop');
    await refused('mark is refused before the two sides were compared, and while the old side takes writes', ['mark'], /last comparison was before|not compared to the end/);
    await mustForward('compare');
    await refused('mark is refused while the old side takes writes', ['mark'], /Close it with the lines of scripts\/switch\/old-side\.js/);
    await oldWrites(false);
    const before = { old: await things(old), fresh: await things(fresh) };
    const untouched = async () => same({ ...await things(fresh), logins: null }, { ...before.fresh, logins: null });
    await refused('mark is refused without the feed\'s login', ['mark'], /backRights\.js/);
    await fresh.query('alter role koott_admin replication'); // as the RDS master user is expected to hold rds_replication
    check((await rights()).code === 0 && (await rights()).code === 0, 'backRights.js makes the login, and again does no harm', said.at(-1));
    await old.query("alter table public.users add constraint made_up check (email <> 'x')");
    await refused('mark is refused when the old side has a rule the new one does not keep', ['mark'], /check users/);
    await old.query('alter table public.users drop constraint made_up');
    check(await untouched(), 'and none of these refusals left anything on the new side');

    // ── The way back before the opening ───────────────────────────────────────────────────────
    // A stand-in for new-load.js write: the owner's login, the word the gate asks for, and its own list of what it wrote.
    const load = async () => {
      const c = await w.open(env.DATABASE_URL);
      await c.query('set koott.allow_write = on');
      await c.query(KEPT_TABLE);
      const wrote = async (t, id, values) => {
        const names = Object.keys(values);
        const pick = `(select jsonb_object_agg(c, to_jsonb(x) -> c) from unnest($2::text[]) c)`;
        const { rows: [was] } = await c.query(`select ${pick}::text as v from public.${t} x where id = $1`, [id, names]);
        await c.query(`update public.${t} set ${names.map((n, i) => `"${n}" = $${i + 2}`).join(', ')} where id = $1`, [id, ...Object.values(values)]);
        await c.query(`insert into content_load.kept (table_name, row_id, how, was, is_now) select '${t}', x.id, 'changed', $3::jsonb, ${pick} from public.${t} x where id = $1`, [id, names, was.v]);
      };
      const { rows: [first] } = await c.query('select id from public.event_pages order by id limit 1');
      await wrote('event_pages', first.id, { title: 'Loaded title', content: '{"new": [1.50, null]}', updated_at: '2026-12-26T01:00:00Z' });
      for (const n of [1, 2, 3]) await wrote('psychologists', idOf('psychologists', n), { description: 'Loaded text', experience_years: 9, updated_at: '2026-12-26T01:00:00Z' });
      const { rows: [page] } = await c.query("insert into public.event_pages (slug, title, content, is_published) values ('loaded-page', 'Loaded page', '{}', true) returning id");
      await c.query("insert into content_load.kept (table_name, row_id, how, was, is_now) select 'event_pages', x.id, 'added', null, to_jsonb(x) from public.event_pages x where id = $1", [page.id]);
      await c.end();
      return page.id;
    };
    /** new-load.js's own undo, on the new side: { problems, text }. */
    const undoLoad = async () => {
      const c = await w.open(env.DATABASE_URL);
      const lines = [];
      try { await c.query('set koott.allow_write = on'); return { problems: await newLoad.undo(c, (l) => lines.push(l)), text: lines.join('\n') }; } finally { await c.end(); }
    };
    const twoTables = async (c) => (await c.query("select (select md5(string_agg(to_jsonb(e)::text, '' order by id)) from public.event_pages e) as e, (select md5(string_agg(to_jsonb(p)::text, '' order by id)) from public.psychologists p) as p")).rows[0];
    const [oldBefore, freshBefore] = [await twoTables(old), await twoTables(fresh)];
    await load();
    await refused('mark is refused while the content load stands on the new side', ['mark'], /content load already stands in event_pages and psychologists here/);
    check(!(await undoLoad()).problems.length && same(await twoTables(fresh), freshBefore), 'and its undo clears the way');
    await mustForward('compare');
    show('mark:', (await must('mark')).text);
    const short = await forward('remove', '--leave=all');
    check(short.code === 1 && /remove --leave=all --end-short-way-back/.test(short.text) && (await things(old)).slots.length === 1, 'copy.js remove asks for a word while the first copy is the short way back', short.text);
    check((await must('mark')).text.includes('Marked already'), 'mark again changes nothing');
    await load();
    if (SENDER) {
      await refused('start is refused before the sender has its login on the old side', ['start'], /there is no login koott_sender.*senderLogin\.js/);
      await w.old.query('grant set on parameter session_replication_role to postgres_like'); // as Supabase's `postgres` may
      const made = await giveLogin();
      check(made.code === 0, 'senderLogin.js makes it', made.text);
      await refused('start says so when no sender runs', ['start'], /no sender has taken it up/);
      const none = await run('status');
      check(none.code === 1 && /NOT CONNECTED\. NO SENDER RUNS, and none ever did/.test(none.text), 'and so does status', none.text);
      senders.push(startSender({ env }));
    } else {
      await refused('start is refused until the old side\'s admin allows a subscription', ['start'], /grant pg_create_subscription/);
      await old.query('grant pg_create_subscription to postgres_like');
    }
    show('start:', (await must('start')).text);
    check(/already and running/.test((await must('start')).text), 'start again changes nothing');
    await arrived();
    check((await oq("select count(*)::int as n from public.event_pages where slug = 'loaded-page'"))[0].n === 1 && !same(await twoTables(old), oldBefore), 'what the load wrote between the mark and the start has arrived on the old side, which still refuses every other write');
    await refused('put-back is refused while the feed runs', ['put-back'], /still there/);
    // What the feed brought must not come back when the first copy resumes: this row is changed here once more after.
    const loop = async (value) => { const c = await w.open(env.DATABASE_URL); await c.query('set koott.allow_write = on'); await c.query('update public.clients set location = $1 where id = $2', [value, idOf('clients', 12)]); await c.end(); };
    await loop('First');
    await arrived();
    await must('end', '--leave');
    await loop('Second');
    const put = await must('put-back');
    show('put-back:', put.text);
    check(same(await twoTables(old), oldBefore), 'put-back gives the old side both tables exactly as they were, to the last value');
    check(/Nothing was changed/.test((await must('put-back')).text), 'and again changes nothing');
    const notYet = await forward('resume');
    check(notYet.code === 1 && /content load still stands in event_pages and psychologists here/.test(notYet.text), 'copy.js resume is refused while the loaded content stands on the new side', notYet.text);
    const undone = await undoLoad();
    check(!undone.problems.length && same(await twoTables(fresh), freshBefore), 'and new-load.js undo the new side', undone);
    const leftOld = await things(old);
    check(same(leftOld, before.old), 'end leaves nothing on the old side', Object.keys(leftOld).filter((k) => !same(leftOld[k], before.old[k])).map((k) => [k, leftOld[k], before.old[k]]));

    check((await w.step('rules', env.DATABASE_URL, ['--off'])).code === 0, 'the five rules are off');
    const resumed = await mustForward('resume');
    await oldWrites(true);
    await more(old, 'users', 900001, 900001);
    const healthy = () => until('the first copy', async () => (await forward('status')).code === 0, 90000, 500);
    await healthy();
    const [twelve] = await q('select location as l from public.clients where id = $1', [idOf('clients', 12)]);
    check(!/WOULD BE LOST/.test(resumed.text) && twelve.l === 'Second' && (await q('select 1 from public.users where id = $1', [idOf('users', 900001)])).length === 1, 'before the opening the first copy goes on, and what the feed had brought is not sent back', [resumed.text, twelve]);
    await old.query("update public.clients set location = 'Third' where id = $1", [idOf('clients', 12)]);
    await healthy();
    await mustForward('stop');
    await oldWrites(false);

    // A feed whose changes are lost.
    await mustForward('compare');
    await must('mark');
    const slot = await w.open(w.superuser.fresh);
    await slot.query("select pg_drop_replication_slot('koott_back')");
    const gone = await run('status');
    check(gone.code === 1 && /^LOST/m.test(gone.text), 'a feed whose changes are gone says LOST', gone.text);
    await refused('start is then refused: the old side would miss something', ['start'], /no longer has the changes since the mark/);
    await refused('mark does not paper over it', ['mark'], /The old side would miss some/);
    await loop('Lost');
    await refused('nor does end, which names the row the old side misses', ['end'], new RegExp(`would leave 1 row.*clients ${idOf('clients', 12)}`));
    const given = await must('end', '--leave');
    check(given.text.includes(`clients, differs: ${idOf('clients', 12)}`), 'end --leave names every row the old side misses, also when the slot is lost', given.text);
    await mustForward('resume');
    await healthy();
    await mustForward('repair', 'clients', idOf('clients', 12)); // as the old side has it, with its moment of change
    await mustForward('stop');

    // ── The switch ────────────────────────────────────────────────────────────────────────────
    await mustForward('compare');
    await must('mark');
    const kept = await run('status');
    check(kept.code === 1 && /^MARKED/m.test(kept.text), 'status says that it is marked and not started', kept.text);
    const wereThere = JSON.stringify(await oq('select id::text, description, experience_years::text as y, phone from public.psychologists where id = any($1) order by array_position($1, id)', [[1, 2, 3].map((n) => idOf('psychologists', n))]));
    await load();
    const rulesOn = await w.step('rules', env.DATABASE_URL, ['--on']);
    check(rulesOn.code === 0, 'rules.js --on runs after the mark', rulesOn.text);
    const waiting = await run('status');
    check(/row\(s\) have not arrived/.test(waiting.text), 'status names what waits, by table and id', waiting.text);
    show('status, marked:', waiting.text);
    const shut = async (what, pattern, not = null) => { const r = await forward('open'); check(r.code === 1 && pattern.test(r.text) && !not?.test(r.text), what, r.text); };
    await shut('copy.js open is refused while the feed is marked and does not run', /Missing: \(1\) the return feed is marked and does not run.*back\.js start/);
    show('open, before the feed runs:', said.at(-1));
    await must('start');
    await arrived();
    await equal('after the start');
    await must('stop');
    check(/^STOPPED/m.test((await run('status')).text) && /stopped already/.test((await must('stop')).text), 'stop holds the feed, and again changes nothing', said.at(-2));
    await shut('open is refused while the feed is stopped', /the return feed is marked and does not run/);
    await must('start');
    await arrived();
    // A sender that writes as itself needs an exception on the closed old side; a shop's login may not have one.
    const chief = await w.open(w.superuser.old);
    await chief.query('set default_transaction_read_only = off');
    await chief.query('create role koott_back login; alter role koott_back set default_transaction_read_only = off; create role made_up_shop login; alter role made_up_shop set default_transaction_read_only = off');
    await shut('open names another login that may write on the old side, and not the feed\'s own', /still takes writes \(the login\(s\) made_up_shop may write/, /koott_back/);
    await chief.query('drop role made_up_shop');
    const opened = await mustForward('open');
    check(!/NO WAY BACK/.test(opened.text), 'with the feed\'s own exception alone the site opens', opened.text);
    await chief.query('drop role koott_back');
    await refused('put-back is refused while the feed runs, also after the opening', ['put-back'], /still there/);
    await refused('after the opening end must be told which end it is', ['end'], /say which end this is/);
    await refused('end is refused while the site can write', ['end', '--going-back'], /still take writes/);
    const tooEarly = await forward('resume', '--old-system-leads-again', '--yes');
    check(tooEarly.code === 1 && /return feed .* is still set up/.test(tooEarly.text), 'the first copy may not be resumed while the feed is there', tooEarly.text);

    // ── Every case, through koott-b ───────────────────────────────────────────────────────────
    const admin = uuid();
    await fresh.query("insert into public.users (id, email, role, is_active) values ($1, 'admin@example.invalid', 'superadmin', true)", [admin]);
    koott = await koottB(w, admin);
    const good = async (what, file, name, req, now) => { const r = await koott(file, name, req, now); if (!r || r.status >= 300) throw new Error(`${what}: ${JSON.stringify(r)} ${koott.said().slice(-600)}`); return r.body; };
    const onboard = async (role, n) => (await good(`onboard ${role}`, 'peopleController', 'onboard', { body: { name: `Staff ${n}`, email: `staff${n}@example.invalid`, role } })).data.person.id;
    const setRole = (id, role) => koott('peopleController', 'updatePerson', { params: { type: 'user', id }, body: { role } });
    const roleThere = async (id) => (await oq('select role, password_hash as p from public.users where id = $1', [id]))[0] || null;
    const drop = (id) => good('delete', 'superadminController', 'deleteUser', { params: { userId: id }, method: 'DELETE' });

    const [ops, hr, marketing, staff, finance, boss] = [await onboard('operations', 1), await onboard('hr', 2), await onboard('marketing', 3), await onboard('staff', 4), await onboard('finance', 5), await onboard('admin', 6)];
    await arrived();
    check((await Promise.all([ops, hr, marketing, staff].map(roleThere))).every((r) => r === null), 'accounts with the four roles the old side does not know are made on the new side, and stay there');
    const there = await roleThere(finance);
    check(there?.role === 'finance' && there.p === null && (await q('select password_hash as p from public.users where id = $1', [finance]))[0].p, 'a new account the old side knows arrives without its password');
    check((await setRole(ops, 'hr')).status === 200 && (await setRole(finance, 'admin')).status === 200, 'a role changes from unknown to unknown, and from known to known');
    check((await setRole(hr, 'finance')).status === 200, 'and from unknown to known');
    const asked = [await setRole(boss, 'marketing'), await koott('staffRolesController', 'updateStaffRole', { params: { id: boss }, body: { role: 'operations' } })];
    check(asked.every((r) => r.status === 409 && r.body.code === 'ROLE_KEPT' && /old system does not know/.test(r.body.message)), 'known to unknown is refused by koott-b on both of its ways, with the reason', asked);
    show('what staff read:', asked[0].body.message);
    const direct = await fresh.query("update public.users set role = 'staff' where id = $1", [boss]).then(() => 'taken', (e) => `${e.code} ${e.message}`);
    check(/^KB023/.test(direct), 'and by the database itself, whoever writes', direct);
    await good('offboard', 'peopleController', 'offboard', { params: { type: 'user', id: marketing }, body: {} });
    await arrived();
    check((await roleThere(hr))?.role === 'finance' && (await roleThere(finance)).role === 'admin' && (await roleThere(boss)).role === 'admin' && !(await roleThere(ops)), 'the one that got a known role is a new account on the old side; the refused one kept its role on both');
    await drop(staff);
    await drop(finance);
    await arrived();
    check(!(await q('select 1 from public.users where id = any($1)', [[staff, finance]])).length && !(await roleThere(finance)), 'an account of each kind is deleted on the new side, and gone on the old one');
    await fresh.query("insert into public.users (id, email, role) values ($1, 'organizer@example.invalid', 'event_organizer')", [uuid()]);

    // A client, money, sessions.
    await good('a new client', 'adminController', 'createUser', { body: { email: 'new-client@example.invalid', first_name: 'New', last_name: 'Client', phone_number: '+12025550177' } });
    await good('an expense', 'financeController', 'createExpense', { body: { date: '2026-12-26', category: 'Made up', description: 'Made-up desk', amount: 1234.56, payment_method: 'upi' } });
    await good('a salary employee', 'financeController', 'upsertSalaryEmployee', { body: { employeeId: 'E-77', name: 'Asha Varma' } });
    await more(fresh, 'sessions', 700001, 700003, SMALL, { session_type: "'individual'", status: "'booked'", wix_booking_id: 'null', scheduled_date: "date '2026-12-25'", scheduled_time: "time '10:30' + (n % 10) * interval '1 hour'", price: '1499.995', completion_date: 'null', therapist_commission: 'null' });
    await more(fresh, 'payments', 700001, 700003, SMALL, { session_id: "md5('sessions-' || n)::uuid", amount: '1499.995', status: "'success'" });
    const oneAm = Date.parse('2026-12-25T19:30:00Z'); // 1 in the night of the 26th in India, still the 25th by UTC
    const session = idOf('sessions', 700001);
    await good('complete a session', 'sessionController', 'completeSession', { params: { sessionId: session }, body: {} }, oneAm);
    await arrived();
    const [done] = await oq('select completion_date::text as day, price::text, status, scheduled_time from public.sessions where id = $1', [session]);
    check(done.day === '2026-12-26' && done.status === 'completed', 'a session completed at 1 in the night in India has that day on the old side', done);
    check(done.price === '1499.995' && (await oq('select amount::text as a from public.payments where id = $1', [idOf('payments', 700001)]))[0].a === '1499.995', 'an amount with three decimals arrives as it is, not rounded', done);
    const therapist = (await q('select psychologist_id as p from public.sessions where id = $1', [session]))[0].p;
    const payout = () => koott('financeController', 'markPayoutAsPaid', { body: { psychologist_id: therapist, sessionIds: [session] } });
    const waits = await payout();
    check(waits.status === 409 && waits.body.code === 'NO_RATE_ENTERED', 'a payout waits while no rate is entered', waits);
    await good('the therapist\'s rate', 'financeController', 'updateCommissionRate', { params: { psychologistId: therapist }, body: { doctor_commission_first_session: 900, doctor_commission_followup: 900, effective_from: '2025-01-01' } });
    const paidOut = async () => (await oq('select count(*)::int as n from public.payouts where psychologist_id = $1', [therapist]))[0].n;
    const payoutsBefore = await paidOut();
    const pay = await payout();
    check(pay.status === 200 || pay.status === 201, 'a payout is marked as paid', pay);
    await arrived();
    const payoutsAfter = await paidOut();
    check(payoutsAfter === payoutsBefore + 1, 'and the old side has that payout', [payoutsBefore, payoutsAfter]);
    const exact = '12345678901234.123456789';
    await fresh.query(`update public.payments set amount = ${exact}, created_at = '2026-12-26 01:02:03.123456+05:30' where id = $1`, [idOf('payments', 700002)]);
    await arrived();
    const [to] = await oq("select amount::text as a, (created_at at time zone 'UTC')::text as t from public.payments where id = $1", [idOf('payments', 700002)]);
    check(same(to, { a: exact, t: '2026-12-25 19:32:03.123456' }) && done.scheduled_time === '11:30:00', 'an amount of 23 digits, a moment and a time of day arrive to the last digit', [to, done]);

    // A payment taken by the new system: its Razorpay number stands where the old one looks for it.
    const paid = (n, more_) => more(fresh, 'payments', n, n, SMALL, { status: "'success'", provider_payment_id: 'null', ...more_ });
    const number = async (n) => (await oq('select provider_payment_id as p, razorpay_order_id as o from public.payments where id = $1', [idOf('payments', n)]))[0];
    await paid(700011, { razorpay_order_id: "'order_new11'" });
    const service = async (id, body) => { const r = await fetch(`${w.api.url}/payments?id=eq.${id}`, { method: 'PATCH', headers: { authorization: `Bearer ${w.api.key}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }); if (!r.ok) throw new Error(`payments: ${r.status} ${await r.text()}`); };
    await service(idOf('payments', 700011), { razorpay_payment_id: 'pay_new11' });
    await paid(700012, { razorpay_payment_id: "'pay_new12'" });
    await paid(700013, { razorpay_payment_id: "'pay_new13'", provider_payment_id: "'UPI-of-staff'" });
    await service(idOf('payments', 700012), { razorpay_payment_id: 'pay_right12' });
    await arrived();
    check(same(await number(700011), { p: 'pay_new11', o: 'order_new11' }) && (await number(700012)).p === 'pay_right12', 'the Razorpay number of a payment is in provider_payment_id on the old side, also after a correction', [await number(700011), await number(700012)]);
    check((await number(700013)).p === 'UPI-of-staff', 'a number of staff\'s own is not overwritten');

    // Staff type a psychiatrist's prices right after the opening. A client owns one of the packages that switches off.
    const doctor = idOf('psychologists', 4);
    const [bought, oldPackage] = [idOf('client_packages', 2), idOf('packages', 3)];
    const owned = "select c.remaining_sessions as left_over, c.status, p.package_type as type, p.price::text as price, p.session_count as sessions, p.is_active as on from public.client_packages c join public.packages p on p.id = c.package_id where c.id = $1";
    await fresh.query("update public.psychologists set designation = 'Consultant Psychiatrist MBBS, MD' where id = $1", [doctor]);
    await fresh.query('update public.packages set is_active = true where id = $1', [oldPackage]);
    await arrived();
    const [had] = await oq(owned, [bought]);
    await good('a psychiatrist\'s prices', 'psychiatryPricingController', 'updatePricing', { params: { psychologistId: doctor }, body: { price15: 700, price30: 1200, bundles: [{ sessions: 4, price: 2400 }] } });
    await arrived();
    const sold = 'select package_type as type, session_count as sessions, price::text as price from public.packages where psychologist_id = $1 and is_active order by 1';
    const live = [{ type: 'psychiatry_15', sessions: 1, price: '700' }, { type: 'psychiatry_15_package_4', sessions: 4, price: '2400' }, { type: 'psychiatry_30', sessions: 1, price: '1200' }];
    check(same(await oq(sold, [doctor]), live) && same(await q(sold, [doctor]), live), 'a psychiatrist\'s new prices arrive as packages of the old side, and the feed goes on', await oq(sold, [doctor]));
    const has = [await oq(owned, [bought]), await q(owned, [bought])];
    check(had?.on === true && had.left_over > 0 && has.every(([r]) => same(r, { ...had, on: false })), 'who owns a package that was switched off keeps it with the sessions left, on both sides', [had, has]);
    const prices = (await must('held')).text;
    check(['15', '30'].every((m) => new RegExp(`ONLY HERE {2}psychologists\\.psychiatrist_${m}min_price: in \\d+ row`).test(prices)), 'held names the two price columns the old side does not have', prices);

    // What only the new side knows and the old system would do otherwise.
    const [off, quiet_, cheaper] = [idOf('psychologists', 5), idOf('clients', 5), idOf('payments', 5)];
    await fresh.query('update public.psychologists set is_active = false where id = $1', [off]);
    await fresh.query('update public.clients set reminder_whatsapp = false, reminder_email = false where id = $1', [quiet_]);
    await fresh.query('update public.payments set discount_amount = 200 where id = $1', [cheaper]);
    // A price that HR suggested (0096): waits in the new system, and nothing of it goes to the old one.
    await fresh.query("select public.suggest_prices($1, $2, $3, '[]')", [off, knownUser, JSON.stringify([{ kind: 'therapist_price', subject: 'therapist', plan: {}, new_value: { price: 4321 } }])]);
    const only = (await must('held')).text;
    check(new RegExp(`LOOK AT {4}psychologists ${off}: this therapist is switched off here.*psychologists\\.is_active`).test(only), 'held names a therapist who is switched off here', only);
    check(['whatsapp', 'email'].every((c) => new RegExp(`LOOK AT {4}clients ${quiet_}: .*reminder_${c}`).test(only)) && /ONLY HERE {2}payments\.discount_amount: in 1 row/.test(only), 'and who wants no reminders, and that there are discounts', only);
    check(new RegExp(`LOOK AT {4}payments ${idOf('payments', 700013)}: the Razorpay number is not in`).test(only) && !only.includes(`payments ${idOf('payments', 700012)}`), 'and the one payment whose Razorpay number the old side lacks', only);
    check(/ONLY HERE {2}price_suggestions: 1 row/.test(only), 'and that one price waits for Admin', only);
    const { namedAs } = require('../../scripts/database-copy/backRules');
    const columns = await q("select c.relname::text as t, a.attname::text as c from pg_class c join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped where c.relnamespace = 'public'::regnamespace and c.relkind = 'r'");
    const unsaid = columns.filter((x) => !namedAs(x.t, x.c));
    check(columns.length > 500 && !unsaid.length, `each of the ${columns.length} columns of the new database is sent, or has a way in which held names it`, unsaid);

    // Passwords.
    for (const [t, id] of [['users', knownUser], ['psychologists', knownTherapist]]) {
      const { rows: [r] } = await fresh.query('select public.close_known_password($1, $2, $3, $4, now()) as closed', [t, id, weak, closedHash()]);
      if (!r.closed) throw new Error(`the password in ${t} was not closed`);
    }
    await fresh.query("update public.users set email = 'moved@example.invalid' where id = $1", [knownUser]);
    await arrived();
    const [pw] = await oq('select (select password_hash from public.users where id = $1) as u, (select email from public.users where id = $1) as email, (select password_hash from public.psychologists where id = $2) as t', [knownUser, knownTherapist]);
    check(pw.u === weak && pw.t === weak && pw.email === 'moved@example.invalid', 'a password closed on the new side stays as it was on the old one, and the rest of the row arrives');

    // A client is deleted for good.
    const client = idOf('clients', 700020);
    await more(fresh, 'users', 700020, 700020, SMALL, { role: "'client'" });
    await more(fresh, 'clients', 700020, 700020);
    await more(fresh, 'sessions', 700020, 700020, SMALL, { client_id: `'${client}'::uuid`, status: "'cancelled'", scheduled_date: "date '2026-11-02'", scheduled_time: "time '10:30'", wix_booking_id: 'null', wix_payload: 'null', completion_date: 'null', therapist_commission: 'null' });
    await arrived();
    check((await oq('select 1 from public.clients where id = $1', [client])).length === 1, 'a client with a session is on the old side');
    const erased = await koott('adminController', 'deleteUser', { params: { userId: idOf('users', 700020) }, method: 'DELETE' });
    check(erased.status < 300, 'a client is deleted through the staff address', [erased, koott.said().slice(-800)]);
    await arrived();
    const [nobody] = await oq('select (select count(*)::int from public.users where id = $1) as users, (select first_name || coalesce(email, \'\') || coalesce(phone_number, \'\') from public.clients where id = $2) as client', [idOf('users', 700020), client]);
    check(nobody.users === 0 && !/Client700020|user700020@|1202555/.test(nobody.client || ''), 'on the old side the account is gone, and what is left of the client names nobody', nobody);
    const guard = await fresh.query('truncate public.security_logs').then(() => 'taken', (e) => e.message);
    check(/not emptied in one go/.test(guard), 'a table is not emptied in one go while the feed is there', guard);
    await equal('after every case');

    // ── Servers that die in the middle ────────────────────────────────────────────────────────
    const book = (n) => more(fresh, 'sessions', n, n, SMALL, { scheduled_date: "date '2027-02-01' + (n % 300)::int", scheduled_time: "time '10:30'", status: "'cancelled'", wix_booking_id: 'null' });
    for (let n = 710001; n <= 710030; n += 1) { await book(n); if (n === 710010) w.server('kill', 'old'); }
    const away = await run('status');
    check(away.code === 2, 'status says that it could not look while the old server is off', away.text);
    w.server('start', 'old');
    old = w.old = await until('the old server', () => w.open(w.superuser.old));
    await arrived();
    await equal('the old server killed while the site wrote');
    let made = 0;
    for (let n = 720001; n <= 720030; n += 1) { try { await book(n); made += 1; } catch { break; } if (n === 720015) w.server('kill', 'new'); }
    w.server('start', 'new');
    fresh = w.fresh = await until('the new server', () => w.open(w.superuser.fresh));
    for (let n = 720031; n <= 720040; n += 1) await book(n);
    await arrived();
    check((await oq("select count(*)::int as n from public.sessions where id = any($1)", [Array.from({ length: 40 }, (_, i) => idOf('sessions', 720001 + i))]))[0].n === made + 10, `the new server killed after ${made} bookings: each is there once`);
    await equal('the new server killed while the site wrote');

    // ── A change the old side refuses ─────────────────────────────────────────────────────────
    await oq("set default_transaction_read_only = off");
    const other = uuid();
    await old.query("insert into public.users (id, email, role, is_active) values ($1, 'twice@example.invalid', 'client', true)", [other]);
    const mine = uuid();
    await fresh.query('begin');
    await book(730002); // in one transaction with the refused row
    await fresh.query("insert into public.users (id, email, role) values ($1, 'twice@example.invalid', 'client')", [mine]);
    await fresh.query('commit');
    await book(730001);
    await sleep(8000);
    const stuck = await run('status');
    show('a change the old side refuses:', stuck.text);
    check(stuck.code === 1 && /STOPPED AT A CHANGE/.test(stuck.text) && stuck.text.includes(`Row: ${mine}`) && stuck.text.includes(other) && !stuck.text.includes('twice@'), 'status names the table, both rows and the rule, and not what they say', stuck.text);
    await mustForward('close');
    await refused('end is refused then', ['end', '--going-back'], /not everything has arrived/);
    // While the feed stands a row that is different may be the old system's: a person says that they looked.
    const stands = await forward('open');
    const looked = /--looked-at=\d+/.exec(stands.text)?.[0] || '';
    check(stands.code === 1 && /has not brought everything/.test(stands.text) && looked && stands.text.includes(other) && stands.text.includes(mine), 'open names the rows of which nobody knows yet who wrote or deleted them', stands.text);
    await mustForward('open', looked, '--by=AB');
    const would = await run('skip');
    show('skip, without a yes:', would.text);
    const line = /back\.js skip (--yes=\S+) --by=AB/.exec(would.text);
    check(would.code === 1 && line && would.text.includes(mine) && would.text.includes(idOf('sessions', 730002)) && (await oq('select 1 from public.sessions where id = $1', [idOf('sessions', 730001)])).length === 0, 'skip names the transaction\'s rows and does nothing without a yes', would.text);
    await refused('nor without initials', ['skip', line[1]], /initials/);
    const passed = await run('skip', line[1], '--by=AB');
    show('skip:', passed.text);
    const there2 = async (n) => (await oq('select 1 from public.sessions where id = $1', [idOf('sessions', n)])).length;
    check(passed.code === 1 && /1 row\(s\) are still not right/.test(passed.text) && await there2(730001) === 1 && await there2(730002) === 1, 'after it the others go on, and the good row of the same transaction is there too', passed.text);
    const after730 = await run('status');
    const named = await must('held');
    check(after730.code === 1 && /ARRIVED/.test(after730.text) && after730.text.includes(`users ${mine}`) && named.text.includes(`REFUSED    users ${mine}`), 'the refused row stays named, by status and by held', [after730.text, named.text]);
    await equal('with one row passed over', { expect: [`users ${mine} only new`, `users ${other} only old`].sort() });
    await old.query('delete from public.users where id = $1', [other]);
    const repaired = await run('repair');
    check(repaired.code === 0 && (await run('status')).code === 0, 'once the reason is gone, repair brings it', repaired.text);
    // The row written by hand changes once more: the first copy must not bring the earlier one back later.
    await fresh.query("update public.sessions set price = 4321.05 where id = $1", [idOf('sessions', 730002)]);
    await arrived(120000);
    await equal('after that was put right');

    // ── The way back after the opening ────────────────────────────────────────────────────────
    const heldNow = await must('held');
    show('held:', heldNow.text);
    check(heldNow.text.includes(`users ${ops}`) && heldNow.text.includes(`users ${marketing}`) && heldNow.text.includes(`PASSWORD   users ${knownUser}`) && /the earlier one still opens the old system/.test(heldNow.text), 'held names the accounts and passwords the old side does not have', heldNow.text);
    check(heldNow.text.includes(`LOOK AT    clients ${idOf('clients', 5)}`) && !heldNow.text.includes(`LOOK AT    clients ${client}`), 'who was deleted here is not named among those who want no reminders', heldNow.text);
    koott.end();
    // Staff changed a therapist the load had written in, and one the load had not.
    await fresh.query("update public.psychologists set description = 'Staff text', updated_at = now() where id = $1", [idOf('psychologists', 2)]);
    await fresh.query("update public.psychologists set phone = '+12025550188' where id = $1", [idOf('psychologists', 3)]);
    await mustForward('close');
    const blocked = await undoLoad();
    check(blocked.problems.length === 2 && [2, 3].every((n) => blocked.problems.some((l) => l.includes(idOf('psychologists', n)))), 'new-load.js undo stops at the two therapists staff changed, and puts nothing back', blocked);
    await arrived();
    const marker = await things(fresh);
    check(marker.identities.includes('usersi'), 'until the end the account table is known by id and role', marker.identities);
    await refused('a return needs the old side', ['end', '--going-back', '--new-side-only'], /going back needs the old database/);
    show('end:', (await must('end', '--going-back')).text);
    const whole = async () => (await q(`select ${TABLES.map((t, i) => `(select md5(coalesce(string_agg(md5(x::text), '' order by md5(x::text)), '')) from public."${t}" x) as t${i}`).join(', ')}`))[0];
    let keptWhole = await whole();
    for (const argv of ['start', 'resume', 'again'].flatMap((c) => [[c], [c, '--old-system-leads-again', '--yes']])) {
      const no = await forward(...argv);
      if (argv.length > 1) said.push(no.text);
      check(no.code === 1 && /a way back to the old system ended here .* kept as it is.*a freshly made database/.test(no.text), `after a real return copy.js ${argv.join(' ')} refuses and says what to do instead`, no.text);
    }
    show('resume, after a return:', said.at(-3));
    check(same(await whole(), keptWhole) && /KEPT AS IT IS/.test((await forward('status')).text), 'and the new database is what it was');
    check(/NO FEED/.test((await run('status')).text) && (await must('end')).code === 0, 'end again finds nothing and does no harm');
    const after = await equalNow(w, q, own);
    check(after.length === 0, 'after the end both sides are the same in everything the feed sends', after);
    check((await rights('--away')).code === 0, 'backRights.js --away takes the login away', said.at(-1));
    const left = { old: await things(old), fresh: await things(fresh) };
    const wanted = { ...before.fresh, logins: before.fresh.logins.filter((l) => l !== 'koott_back') };
    check(same(left.old, before.old), 'end leaves nothing on the old side: no subscription, slot, login, table, trigger', Object.keys(left.old).filter((k) => !same(left.old[k], before.old[k])).map((k) => [k, left.old[k], before.old[k]]));
    const apart = (a, b) => [a.filter((x) => !b.includes(x)), b.filter((x) => !a.includes(x))];
    const differs = ['slots', 'publications', 'identities', 'triggers', 'logins'].filter((k) => !same(left.fresh[k], wanted[k])).map((k) => [k, ...apart(left.fresh[k], wanted[k])]);
    check(!differs.length && !left.fresh.relations.some((r) => /back/.test(r)), 'nor on the new side', [differs, left.fresh.relations.filter((r) => /back/.test(r))]);
    const removed = await forward('remove');
    check(removed.code === 0 && !(await things(old)).slots.length, 'copy.js remove then takes the first copy off the old side, with nothing left to name', removed.text);
    const asBefore = async (what, seen) => {
      const [now, was] = [await readStructure(old), structure].map((x) => ({ ...x, definitions: Object.fromEntries(Object.entries(x.definitions).filter(([name]) => seen(name))) }));
      check(same(now, was), what, Object.keys(now).filter((k) => !same(now[k], was[k])).map((k) => [k, ...apart(...[now[k], was[k]].map((x) => Object.entries(x).map((e) => JSON.stringify(Array.isArray(x) ? e[1] : e))))]));
    };
    await asBefore('the old side\'s whole structure is then the one from before the first copy, but for the rights that closing took', (name) => !/^rights (new r|table|column|function) /.test(name));
    // ── The old program does not start after all: the new side leads again, with a second way back ───
    const nowhere = await w.copy(['open', '--old-side-gone'], { ...env, OLD_DATABASE_URL: env.OLD_DATABASE_URL.replace(/:\d+\//, ':1/') });
    said.push(nowhere.text);
    check(nowhere.code === 1 && /this database is not opened: the old database could not be reached/.test(nowhere.text), 'open --old-side-gone does not open it after a return', nowhere.text);
    show('open --old-side-gone, after a return:', nowhere.text);
    await refused('mark refuses while the content load stands there', ['mark'], /content load already stands/);
    const superFresh = await w.open(w.superuser.fresh);
    await superFresh.query('alter table content_load.kept rename to kept_aside'); // as after an undo that went through
    check((await rights()).code === 0, 'the feed\'s login is made again');
    const marked2 = await must('mark');
    check((await forward('open')).code === 1 && /the return feed is marked and does not run/.test(said.at(-1)), 'copy.js open waits for the second feed', [marked2.text, said.at(-1)]);
    await must('start');
    await arrived();
    await more(old, 'users', 900100, 900100);
    const between = await forward('open');
    check(between.code === 1 && /is not opened: the old system took writes since\. So the old system is the one in use/.test(between.text), 'copy.js open refuses then', between.text);
    show('open, a booking between the second mark and the opening:', between.text.split('\n').slice(-1)[0]);
    await old.query('delete from public.users where id = $1', [idOf('users', 900100)]);
    for (const [word, more2] of [['destroyed', ['--by=AB', '--seen=made up']], ['gone', []]]) {
      const wrong = await w.copy(['open', `--old-side-${word}`, ...more2], { ...env, OLD_DATABASE_URL: env.OLD_DATABASE_URL.replace(/(\/\/[^:]+:)[^@]+@/, '$1wrong@') });
      said.push(wrong.text);
      check(wrong.code === 1 && /the server of the old database answered, so it is there/.test(wrong.text), `open --old-side-${word} does not pass for a wrong password`, wrong.text);
    }
    await mustForward('open');
    await fresh.query('update public.clients set location = $2 where id = $1', [idOf('clients', 11), 'Second way']);
    await arrived();
    check((await oq('select location as l from public.clients where id = $1', [idOf('clients', 11)]))[0].l === 'Second way', 'from the same old side a second way back begins, the new side opens, and what it takes arrives there');
    for (const more2 of [[], ['--leave']]) await refused(`end --going-back ${more2} refuses while the site can write here`, ['end', '--going-back', ...more2], /still take writes, so the site could go on here/);
    await mustForward('close');
    // Somebody goes back without back.js end: the old system takes a client, and is closed again.
    const began = Date.now();
    await mustForward('open');
    console.log(`     opened again after a look at every row, in ${Date.now() - began} ms`);
    await mustForward('close');
    await more(old, 'users', 900101, 900101);
    const without = await forward('open');
    check(without.code === 1 && without.text.includes(`written or deleted by the old system, or may have been, and are not the same on both sides: users ${idOf('users', 900101)}`), 'gone back without an end: copy.js open names what only the old side has, and refuses', without.text);
    show('open, gone back without back.js end:', without.text.split('\n').slice(-1)[0]);
    // The same, and the way back is given up in between: what was left behind is not forgotten.
    const givenUp = await must('end', '--never-going-back');
    const still = await forward('open');
    check(/LEFT BEHIND: 1 row/.test(givenUp.text) && still.code === 1 && still.text.includes(`1 row(s) were not the same when the way back was given up, are not the same now, and may be the old system's: users ${idOf('users', 900101)}. Nothing`), 'the way back given up after that: copy.js open still names it, and refuses', still.text);
    show('open, a row left behind when the way back was given up:', still.text.split('\n').slice(-1)[0]);
    await old.query('delete from public.users where id = $1', [idOf('users', 900101)]);
    // And it deletes a row both sides have.
    const [{ row }] = await oq('select to_jsonb(x)::text as row from public.users x where id = $1', [mine]);
    await old.query('delete from public.users where id = $1', [mine]);
    const deleted = await forward('open');
    check(deleted.code === 1 && /the old side is not what it was.*A row it deleted or a password it changed is not in this list; look for those too\..*--looked-at=0 /.test(deleted.text), 'a row deleted there after that: no row says it, and copy.js open does', deleted.text);
    await old.query('insert into public.users select * from jsonb_populate_record(null::public.users, $1::jsonb)', [row]);
    await must('end', '--going-back');
    await superFresh.query('alter table content_load.kept_aside rename to kept');
    check((await rights('--away')).code === 0 && (await equalNow(w, q, own)).length === 0, 'and it ends as the first did, with both sides the same');
    keptWhole = await whole();
    const { wholeOf } = require('../../scripts/database-copy/look');
    const wasNoted = async () => (await q("select details->>'old_was' as was from production_upgrade.copy_notes where what = 'returned'"))[0].was;
    const first = await wasNoted();
    const texts = async () => (await oq('select id::text, description, experience_years::text as y, phone from public.psychologists where id = any($1) order by array_position($1, id)', [[1, 2, 3].map((n) => idOf('psychologists', n))]));
    const loaded = await texts();
    const putAfter = await run('put-back');
    show('put-back, after the opening:', putAfter.text);
    const back3 = await texts();
    check(first !== await wasNoted() && await wasNoted() === await wholeOf(old), 'put-back notes the old side anew, so its own writes are not taken for the old system\'s');
    const early = JSON.parse(wereThere);
    check(putAfter.code === 1 && loaded.every((r) => r.y === '9') && back3[0].description === early[0].description && back3[2].description === early[2].description && back3.every((r, i) => r.y === early[i].y), 'after the opening put-back takes back what the load wrote', [back3, early]);
    check(back3[1].description === 'Staff text' && back3[2].phone === '+12025550188' && putAfter.text.includes(`${idOf('psychologists', 2)} (somebody changed description since the load)`), 'and what staff changed since stays, and is named', [back3, putAfter.text]);
    check(!(await oq("select 1 from public.event_pages where slug = 'loaded-page'")).length && !(await oq("select 1 from public.event_pages where title = 'Loaded title'")).length, 'the load\'s page is gone there, and its title too');
    await oldWrites(true);
    await asBefore('and opened again it is the same, with every right', () => true);
    await more(old, 'users', 900002, 900002);
    const twice = await forward('open');
    check(twice.code === 1 && /is not opened: the old system took writes since/.test(twice.text), 'and copy.js open is refused there for good once the old system took a write', twice.text);
    check(same(await whole(), keptWhole) && (await forward('again', '--old-system-leads-again', '--yes')).code === 1, 'the old system writes again, and the new database stays as it is, also without the first copy');
    await superFresh.query('drop schema production_upgrade cascade');
    const noNotes = await forward('open');
    check(noNotes.code === 1 && noNotes.text.includes(`users ${idOf('users', 900002)}`), 'and with the notes of the return dropped: the rows still tell', noNotes.text);
    const noWord = await w.copy(['open', '--old-side-gone'], { ...env, OLD_DATABASE_URL: env.OLD_DATABASE_URL.replace(/:\d+\//, ':1/') });
    check(noWord.code === 1 && /notes here were dropped/.test(noWord.text), 'then --old-side-gone is not enough either', noWord.text);

    // ── What was printed and logged ───────────────────────────────────────────────────────────
    const text = [...said, ...senders.flatMap((s) => s.lines)].join('\n');
    const people = [/@example\.invalid/, /\+1202555/, /Client\d/, /Loaded t/, /Staff text/, /Made-up (note|town|desk)/i].filter((p) => p.test(text));
    check(!people.length && ![word, ...w.secrets].some((s) => text.includes(s)), `${said.length} answers hold no password and nothing a row says`, people.map(String));
    check(!(w.log() + w.oldLog()).includes(word), 'neither server\'s log holds the feed\'s password');
    const outside = fs.existsSync(path.join(w.folder, 'outside.log')) ? fs.readFileSync(path.join(w.folder, 'outside.log'), 'utf8') : '';
    check(!outside, 'koott-b tried to reach nothing outside', outside);
  } finally {
    koott?.end();
    fs.rmSync(w.folder, { recursive: true, force: true });
    await w.close();
  }
}

async function equalNow(w, q, look) {
  const hidden = new Set((await q("select id::text from public.users where role not in ('superadmin','admin','finance','psychologist','client','event_organizer')")).map((r) => `users ${r.id} only new`));
  return (await look(w)).out.filter((l) => !hidden.has(l) && !/password_hash$/.test(l));
}

if (process.argv[2] === '--program') program();
else if (require.main === module) {
  const started = Date.now();
  const clean = () => { programs.forEach((p) => p.kill('SIGKILL')); killAll(); pairs.remove(NAME); };
  proof.atEnd(clean); // however it ends (ownRun.js)
  prove().catch((err) => { check(false, `stopped: ${err.stack}`); if (said.length) console.log(`     last words of a command:\n${said.at(-1)}`); })
    .finally(() => { console.log(`${failed ? `${failed} FAILED, ` : 'All passed: '}${passed} checks in ${Math.round((Date.now() - started) / 1000)} s`); process.exit(failed ? 1 : 0); });
}
