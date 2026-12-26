#!/usr/bin/env node
/**
 * Proves the return feed's own sender (story 2.3, scripts/database-copy/sender.js), the form for hosted databases,
 * on two Postgres 17 servers of its own with made-up rows. The cases of the ticket: proveBack.js sender.
 *
 *   node deploy/local-aws/proveSend.js same       the same changes through Postgres's own copy and through the sender,
 *                                                 which here gets them unfiltered: the same rows in every column
 *   node deploy/local-aws/proveSend.js kills      killed at every step and at any moment; the old server killed
 *                                                 before a transaction was completed: nothing missing, nothing twice
 *   node deploy/local-aws/proveSend.js one        two senders at once, and one that wakes up after another took over
 *   node deploy/local-aws/proveSend.js away       the old side refuses, is slow, read-only, off, or another; the new
 *                                                 one restarts
 *   node deploy/local-aws/proveSend.js day        a day of standstill in miniature: disk, memory, speed
 *   node deploy/local-aws/proveSend.js supabase   the old side is Supabase's own server, with its login `postgres`;
 *                                                 the cases of `login` there too
 *   node deploy/local-aws/proveSend.js login      the sender's own login: made, looked at before anything begins, given an
 *                                                 old session by a pooler at the start and in the middle, taken away
 *   node deploy/local-aws/proveSend.js hangs      a connection that stands and brings nothing: named, survived, and TERM
 *                                                 ends the sender all the same; two looks of a person do not end it
 *   node deploy/local-aws/proveSend.js locked     somebody holds a row of the old side for four minutes: no sign of life
 *                                                 meanwhile, so the alarm rings; afterwards it goes on
 *   node deploy/local-aws/proveSend.js full       nobody sends until the new side's limit is reached: the way back is
 *                                                 lost and says so, and the live database goes on writing
 *
 * What the old side was given is written down there by a trigger of the proof's own that runs for the sender too:
 * each change that was completed, in its order. That is compared with what was written on the new side, so a change
 * that came twice shows even when the row is right. Everything is removed at the end. Exit 0 when all pass.
 */
const { spawnSync } = require('child_process');
const crypto = require('crypto');
const net = require('net');
const { Client } = require('pg');
const pairs = require('./copyPair');
const { docker } = require('./supabaseCopy');
const { more, idOf, SMALL } = require('./madeUpProduction');
const { startSender, killAll } = require('./aSender');
const keeping = require('./keepingPooler');
const back = require('../../scripts/database-copy/back');
const backRights = require('../../scripts/database-copy/backRights');
const senderLogin = require('../../scripts/database-copy/senderLogin');
const way = require('../../scripts/database-copy/backSend');
const { TABLES } = require('../../scripts/database-copy/sides');

const { until, sleep } = pairs;
const PART = process.argv[2];
let passed = 0;
let failed = 0;
function check(ok, what, detail) {
  if (ok) passed += 1; else failed += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${!ok && detail !== undefined ? `\n       ${String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 2500)}` : ''}`);
  return ok;
}
const show = (title, text) => console.log(`     ${title}\n${text.split('\n').map((l) => `       | ${l}`).join('\n')}`);
const uuid = () => crypto.randomUUID();
const proof = require('./ownRun').ownRun(`koott-send-${PART}`, { ports: { old: 55511, fresh: 55512 } });

/** The old side's address with the sender's own login. */
/** Every sign that means something in SQL, in a shell or in an address. */
const ODD = 'Aa1\'"\\%$@:/?#&;--{}[]<>|~!^*()+=';
const loginUrl = (address) => { const u = new URL(address); [u.username, u.password] = ['koott_sender', encodeURIComponent(ODD + crypto.randomBytes(9).toString('hex'))]; return u.toString(); };
/** The two servers as they are at the switch: copied, stopped, compared, the old side closed, the sender's login made. */
async function world({ oldImage = 'plain', transport = way } = {}) {
  const w = await pairs.start({ name: proof.name, ports: proof.ports, oldImage });
  const word = crypto.randomBytes(18).toString('hex');
  const env = { ...w.env, LOCAL_SERVICE_HOSTS: `${w.name}-old-link,${w.name}-new-link`, BACK_LOGIN_URL: `postgresql://koott_back:${word}@${w.name}-new-link:5432/koott`, SENDER_LOGIN_URL: loginUrl(w.env.OLD_DATABASE_URL) };
  const said = [];
  const senders = [];
  const run = async (...argv) => { const lines = []; const code = await back.run({ argv, env, out: (l) => lines.push(l), way: transport }); const text = lines.join('\n'); said.push(text); return { code, text }; };
  const giveLogin = async (...argv) => { const lines = []; const code = await senderLogin.run({ argv, env, out: (l) => lines.push(l) }); const text = lines.join('\n'); said.push(text); return { code, text }; };
  const must = async (...argv) => { const r = await run(...argv); if (r.code) throw new Error(`back ${argv.join(' ')}: ${r.text}`); return r; };
  const forward = async (...argv) => { const r = await w.copy(argv, env); if (r.code) throw new Error(`copy ${argv.join(' ')}: ${r.text}`); return r; };
  await w.old.query("update public.sessions set status = 'cancelled' where id = $1", [require('./productionRows').id('sessions', 7)]);
  await w.giveRights();
  await forward('start');
  await until('the first load', async () => (await w.copy(['status'], env)).code === 0, 120000, 300);
  await forward('stop');
  await forward('compare');
  const oldDb = new URL(env.OLD_DATABASE_URL).pathname.slice(1);
  // Closed as on the night (story 2.3): new sessions only read, and the API's roles have no right to write.
  await w.old.query(`do $$ declare r text; begin for r in select rolname from pg_roles where rolname in ('anon', 'authenticated', 'service_role') loop
    execute format('revoke insert, update, delete, truncate on all tables in schema public from %I', r); end loop; end $$`);
  await w.old.query(`alter database ${oldDb} set default_transaction_read_only = on`);
  await w.fresh.query('alter role koott_admin replication');
  await backRights.run({ argv: [], env: { ...env, ADMIN_DATABASE_URL: w.admin }, out: (l) => said.push(l) });
  if (oldImage === 'plain') await w.old.query('grant set on parameter session_replication_role to postgres_like'); // as Supabase's `postgres` may
  const login = await giveLogin();
  if (login.code) throw new Error(login.text);
  const x = {
    w, env, said, senders, run, must, word, giveLogin, sure: async (r) => { const got = await r; if (got.code) throw new Error(got.text); },
    sender: (o = {}) => { const s = startSender({ env, ...o }); senders.push(s); return s; },
    /** Starts one and waits until the feed is started. */
    begin: async (o) => { const s = x.sender(o); show('back.js start:', (await must('start')).text); return s; },
    arrived: (ms = 90000) => until('the feed to arrive', async () => (await run('status')).code === 0, ms, 200),
    async connect() {
      x.old = await w.open(w.superuser.old);
      await x.old.query('set default_transaction_read_only = off');
      x.top = await w.open(w.superuser.fresh);
      x.fresh = await w.open(env.DATABASE_URL); // the owner, who may write before the opening when it says so
      await x.fresh.query('set koott.allow_write = on');
    },
    close: async () => { killAll(); await w.close(); },
  };
  await x.connect();
  return x;
}

// ── What was given to the old side, change by change ─────────────────────────────────────────
async function ledger(x) {
  await x.old.query(`create schema proof; create table proof.given (n bigserial primary key, pid int not null default pg_backend_pid(), xid text not null default pg_current_xact_id()::text, t text, op text, id text, v text);
    create function proof.note() returns trigger language plpgsql security definer as $f$ begin
      insert into proof.given (t, op, id, v) values (tg_table_name, tg_op, coalesce(to_jsonb(new), to_jsonb(old)) ->> 'id', case when tg_op = 'DELETE' then null else to_jsonb(new) ->> 'price' end); return null; end $f$;
    create trigger proof_note after insert or update or delete on public.sessions for each row execute function proof.note();
    alter table public.sessions enable always trigger proof_note`);
  x.wrote = [];
}
const price = (n) => `${1000 + n}.${String(n).padStart(9, '0')}1`; // more than six decimals
/** A session that takes nobody's time, in the new side's types. */
const FREE = { status: "'cancelled'", wix_booking_id: 'null', wix_payload: 'null', scheduled_time: "time '10:30'", completion_date: 'null', therapist_commission: 'null' };
/** One transaction of the new side like a day's work: a session comes, its price changes, now and then one goes. */
async function work(x, n) {
  const id = idOf('sessions', n);
  await x.fresh.query('begin');
  await more(x.fresh, 'sessions', n, n, SMALL, { ...FREE, price: price(n), scheduled_date: "date '2027-02-01' + (n % 300)::int" });
  await more(x.fresh, 'payments', n, n, SMALL, { session_id: `'${id}'::uuid`, amount: price(n), status: "'success'" });
  await x.fresh.query(`update public.sessions set price = ${price(n + 1)} where id = $1`, [id]);
  const goes = n % 5 === 0;
  if (goes) await x.fresh.query('delete from public.sessions where id = $1', [id]);
  await x.fresh.query('commit');
  x.wrote.push(['INSERT', id, price(n)], ['UPDATE', id, price(n + 1)], ...(goes ? [['DELETE', id, null]] : []));
}
async function eachOnce(x, what) {
  const { rows } = await x.old.query({ text: 'select op, id, v from proof.given order by n', rowMode: 'array' });
  const [a, b] = [rows, x.wrote].map((l) => l.map((r) => JSON.stringify(r)));
  const at = b.findIndex((r, i) => a[i] !== r);
  check(a.length === b.length && at < 0, `${what}: each of the ${b.length} changes was completed on the old side once, in its order`, { given: a.length, written: b.length, firstWrong: at, there: a.slice(at, at + 3), here: b.slice(at, at + 3) });
}
async function equal(x, what) {
  const r = await x.run('compare');
  check(r.code === 0 && /\nmatch: /.test(r.text), `${what}: back.js compare says match`, r.text);
}

/** A line in the middle that can stand still: connections stay open, new ones are taken, and nothing comes through. */
async function line(port) {
  const L = { still: false, all: new Set() };
  const server = net.createServer((a) => {
    const b = net.connect(port, '127.0.0.1');
    const both = [a, b];
    L.all.add(both);
    both.forEach((s, i) => {
      const other = both[1 - i];
      s.on('error', () => {});
      s.on('data', (d) => { if (!L.still) other.write(d); });
      s.on('close', () => { L.all.delete(both); if (!L.still) other.destroy(); });
    });
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  server.unref();
  L.port = server.address().port;
  L.cut = () => L.all.forEach((both) => both.forEach((s) => s.destroy()));
  L.url = (url) => { const u = new URL(url); u.hostname = '127.0.0.1'; u.port = L.port; return u.toString(); };
  return L;
}
const seconds = (since) => Math.round((Date.now() - since) / 1000);

/**
 * The sender's own login, on either kind of old side. A sender runs when this begins; afterwards one runs too. `some`
 * writes that many transactions on the new side.
 */
/** What the login may not do, tried with it; and what the command does when it is cut off, or given a wrong address. */
async function mayNot(x, chief) {
  await x.old.query("alter system set log_statement = 'all'");
  await x.old.query('select pg_reload_conf()');
  await sleep(500);
  check((await x.giveLogin()).code === 0, 'made while the server writes every statement into its log');
  await x.old.query('alter system reset log_statement');
  await x.old.query('select pg_reload_conf()');
  const box = `${x.w.name}-old`;
  const log = ['logs', 'exec'].map((how) => { const r = spawnSync('docker', how === 'logs' ? ['logs', box] : ['exec', box, 'sh', '-c', 'cat /var/log/postgresql/* 2>/dev/null'], { encoding: 'utf8', maxBuffer: 1 << 28 }); return r.stdout + r.stderr; }).join('');
  check(/create role koott_sender/.test(log) && !log.includes(ODD.slice(3)) && !log.includes(decodeURIComponent(new URL(x.env.SENDER_LOGIN_URL).password).slice(-18)), 'the log has the statement, and not the password');
  const me = await x.w.open(x.env.SENDER_LOGIN_URL);
  await me.query('set default_transaction_read_only = off');
  await chief.query('create table public.made_up_later (a int)');
  const { rows: [{ pid }] } = await chief.query('select pg_backend_pid() as pid');
  const passed = [];
  for (const sql of ['set session_replication_role = origin', 'reset session_replication_role', 'alter role koott_sender reset session_replication_role', 'alter role koott_sender connection limit 50',
    `set role ${new URL(x.env.OLD_DATABASE_URL).username}`, 'create table public.made_up (a int)', 'create schema made_up', 'truncate public.clients', 'drop table public.clients', 'alter table public.clients disable trigger all',
    'select 1 from public.made_up_later', `select pg_terminate_backend(${pid})`, "select pg_read_file('/etc/passwd')", "copy (select 1) to program 'id'", 'select 1 from pg_shadow', "select 1 from pg_logical_slot_peek_changes('koott_copy', null, 1)"]) {
    const code = await me.query(sql).then(() => 'done', (err) => err.code);
    if (code !== '42501') passed.push([sql, code]);
  }
  check(!passed.length, 'of sixteen things the sender does not need, Postgres refuses each', passed);
  await me.end();
  await chief.query('drop table public.made_up_later');
  await chief.query('alter role koott_sender nobypassrls');
  check((await x.giveLogin()).code === 0 && !(await senderLogin.wrongWith(chief)).length, 'run again it mends a login that lacks something');
  await x.sure(x.giveLogin('--away', '--also-open'));
  // Cut off at each of its statements: none of it, or a login that is right.
  const half = [];
  let whole = 0;
  for (let n = 2; n < 14; n += 1) {
    let i = 0;
    const Cut = class extends Client { query(...a) { i += 1; if (i === n) this.connection.stream.destroy(); return super.query(...a); } };
    const code = await senderLogin.run({ argv: [], env: x.env, out: () => {}, Client: Cut });
    const is = await senderLogin.holds(chief);
    if (is && (is.lacks.length || is.more.length)) half.push([n, is]);
    if (is) whole += 1;
    if (!is && code === 0) half.push([n, 'said done']);
    if (is) await x.sure(x.giveLogin('--away', '--also-open'));
  }
  check(!half.length && whole > 0 && whole < 12, 'cut off at each statement: there is none, or the right one', [half, whole]);
  const right = x.env.SENDER_LOGIN_URL;
  const other = new URL(right);
  [other.host, other.pathname] = [new URL(x.env.DATABASE_URL).host, new URL(x.env.DATABASE_URL).pathname];
  x.env.SENDER_LOGIN_URL = other.toString();
  const no = await x.giveLogin();
  x.env.SENDER_LOGIN_URL = right;
  check(no.code === 1 && /cannot be used yet/.test(no.text), 'the address of another database: it says that the login cannot be used', no.text);
  x.env.KOOTT_ENV = 'production';
  const live = await x.giveLogin();
  x.env.KOOTT_ENV = 'local';
  check(live.code === 2 && /--allow-production/.test(live.text), 'production without the flag is refused', live.text);
  await x.sure(x.giveLogin('--away', '--also-open'));
  check(!(await senderLogin.holds(chief)), 'nothing of it is left');
}

async function ownLogin(x, some) {
  const chief = await x.w.open(x.env.OLD_DATABASE_URL);
  await chief.query('set default_transaction_read_only = off');
  const { rows: [is] } = await x.old.query("select rolsuper or rolcreatedb or rolcreaterole or rolreplication as more, rolconnlimit as most, rolbypassrls as sees, has_schema_privilege(oid, 'public', 'create') as makes, (select count(*)::int from pg_class c where relkind in ('r', 'p') and relnamespace = 'public'::regnamespace and has_table_privilege(r.oid, c.oid, 'TRUNCATE, REFERENCES, TRIGGER')) as wide from pg_roles r where rolname = 'koott_sender'");
  check(!is.more && !is.makes && !is.wide && is.sees && is.most === 5, 'koott_sender may make and drop nothing, and has 5 connections', is);
  // A login of that name that holds more is refused by name, by the command and by back.js start.
  await x.old.query('create role made_up_group; create role made_up_shop login');
  for (const [give, take, says] of [
    ['alter role koott_sender createrole', 'alter role koott_sender nocreaterole', 'it has the attribute createrole'],
    ['grant made_up_group to koott_sender', 'revoke made_up_group from koott_sender', 'it is a member of made_up_group'],
    ['grant koott_sender to made_up_shop', 'revoke koott_sender from made_up_shop', 'made_up_shop is a member of it'],
    ['grant select on proof.given to koott_sender', 'revoke select on proof.given from koott_sender', 'it has a right on table proof.given'],
    ['grant update (price) on public.sessions to koott_sender', 'revoke update (price) on public.sessions from koott_sender', 'it has a right on column price of table'],
    ['grant truncate on public.clients to koott_sender', 'revoke truncate on public.clients from koott_sender', 'it has the right truncate on clients'],
    ['grant select on public.clients to koott_sender with grant option', 'revoke grant option for select on public.clients from koott_sender', 'it has the right select, and may give it on, on clients'],
    ['grant create on schema public to koott_sender', 'revoke create on schema public from koott_sender', 'it has the right create on schema public'],
    ['alter role koott_sender set default_transaction_read_only = off', 'alter role koott_sender reset default_transaction_read_only', 'it has the setting default_transaction_read_only=off'],
  ]) {
    await x.old.query(give);
    const [no, why] = [await x.giveLogin(), await senderLogin.wrongWith(chief)];
    check(no.code === 1 && /Nothing was changed: /.test(no.text) && no.text.includes(says) && why.length === 1 && why[0].includes(says), `refused by name: ${says}`, [no.text, why]);
    await x.old.query(take);
  }
  await x.old.query('drop role made_up_group; drop role made_up_shop');
  check(!(await senderLogin.wrongWith(chief)).length, 'and without them it is the login that is wanted', await senderLogin.wrongWith(chief));

  // Every one that runs: with two, the other could carry what the next one is looked at for.
  for (const s of x.senders.filter((one) => !one.over)) { s.kill('SIGTERM'); await s.exited; }

  // Through a pooler that still keeps sessions from before the login got its setting.
  const pooler = await keeping.start({ port: proof.ports.old });
  const through = pooler.url(x.env.SENDER_LOGIN_URL);
  await chief.query('alter role koott_sender reset session_replication_role');
  const early = [];
  for (let i = 0; i < 2; i += 1) {
    const c = new Client({ connectionString: through });
    c.on('error', () => {});
    await c.connect();
    early.push({ c, pid: (await c.query('select pg_backend_pid() as pid')).rows[0].pid });
  }
  const again = await x.giveLogin();
  check(again.code === 0, 'made again for a login that is there: it gets the setting back', again.text);
  const ended = async (pid) => !(await x.old.query('select 1 from pg_stat_activity where pid = $1', [pid])).rowCount;
  await early[0].c.end();
  await sleep(300);
  const lone = startSender({ env: { ...x.env, SENDER_LOGIN_URL: through } });
  x.senders.push(lone);
  const second = uuid();
  await x.fresh.query("insert into public.users (id, email, role) values ($1, 'held2@example.invalid', 'hr')", [second]);
  await more(x.fresh, 'clients', 700051, 700051, SMALL, { user_id: `'${second}'::uuid` });
  await some(10);
  await x.arrived();
  check((await x.old.query('select 1 from public.clients where user_id = $1', [second])).rowCount === 1 && !lone.over, 'links are off for it', lone.lines);
  check(pooler.handedOn === 1 && await ended(early[0].pid) && lone.lines.some((l) => /began before the login got its setting.*Nothing is written in it.*senderLogin\.js/.test(l)), 'given an old session by the pooler it said why, ended it, took a new one and went on by itself', [pooler.handedOn, lone.lines]);

  // Its connection is lost in the middle of a transaction, and the pooler hands it the other old session.
  await early[1].c.end();
  await sleep(300);
  const holds = await x.w.open(x.w.superuser.old);
  await holds.query('set default_transaction_read_only = off; begin; lock table public.payments in share mode');
  const work10 = some(10);
  const { rows: [{ pid }] } = await until('it to wait in the middle', async () => { const r = await x.old.query("select pid from pg_stat_activity where usename = 'koott_sender' and wait_event_type = 'Lock'"); return r.rowCount && r; }, 30000);
  await x.old.query('select pg_terminate_backend($1)', [pid]);
  await holds.query('rollback');
  await work10;
  await x.arrived();
  check(pooler.handedOn === 2 && await ended(early[1].pid) && !lone.over, 'the same after a connection that was lost in the middle of a transaction', [pooler.handedOn, lone.lines]);
  check(!(await x.old.query('select 1 from proof.given where pid = any($1)', [early.map((e) => e.pid)])).rowCount, 'and no change was written in either of the old sessions');
  await eachOnce(x, 'through the pooler, with two old sessions and a lost connection');
  await equal(x, 'with that login');

  const busy = await x.giveLogin('--away');
  check(busy.code === 1 && /koott_sender is signed in/.test(busy.text), 'the login is not taken away by itself while it is signed in', busy.text);
  // It made something of its own, and a session of it is open: end shuts it out all the same, says so, and frees the new side.
  const stays = await x.w.open(x.env.SENDER_LOGIN_URL);
  for (const sql of ['set default_transaction_read_only = off', 'select lo_create(0)', 'create temp table made_up (a int)']) await stays.query(sql);
  const end = await x.run('end', '--leave');
  show('back.js end, when the login owns something:', end.text);
  check(end.code === 1 && /can no longer sign in or write; it stands there because it owns large object \d+\. Look whether/.test(end.text) && !/the old side has nothing of the feed/.test(end.text), 'back.js end says in plain words what is left', end.text);
  check(!(await x.top.query("select 1 from pg_replication_slots where slot_name = 'koott_back'")).rowCount && /NO FEED/.test((await x.run('status')).text), 'and the feed is gone from the new side all the same');
  const wrote = await stays.query("update public.sessions set notes = 'x' where false").then(() => 'written', () => 'no');
  const enters = await x.w.open(x.env.SENDER_LOGIN_URL).then(() => 'in', () => 'no');
  check(wrote === 'no' && enters === 'no' && !(await x.old.query("select 1 from pg_stat_activity where usename = 'koott_sender'")).rowCount, 'its open session was ended, and it does not come in again', [wrote, enters]);
  const again2 = await x.giveLogin('--away');
  check(again2.code === 1 && /NOT GONE: the login koott_sender can no longer/.test(again2.text), '--away says the same', again2.text);
  await chief.query(/grant koott_sender to current_user .*$/m.exec(end.text)[0]);
  check(!(await x.old.query("select 1 from pg_roles where rolname = 'koott_sender'")).rowCount && (await x.run('end', '--leave')).code === 0, 'the lines it prints finish it, by the login of OLD_DATABASE_URL, and end is then done');
  await x.giveLogin();
  check((await x.giveLogin('--away')).code === 0, 'a login without anything of its own just goes');
  check((await x.giveLogin('--away')).code === 0, 'and away again finds none');
  // Somebody let it give a right on, and it did: it is shut out and goes all the same, and what it gave goes too.
  await x.giveLogin();
  await chief.query('grant select on public.clients to koott_sender with grant option');
  const gives = await x.w.open(x.env.SENDER_LOGIN_URL);
  for (const sql of ['set default_transaction_read_only = off', 'grant select on public.clients to public']) await gives.query(sql);
  await gives.end().catch(() => {});
  const gave = await x.giveLogin('--away', '--also-open');
  const { rows: [{ stands }] } = await chief.query("select exists (select 1 from pg_roles where rolname = 'koott_sender') or exists (select 1 from pg_class c, aclexplode(c.relacl) a where c.oid = 'public.clients'::regclass and a.grantee = 0) as stands");
  check(gave.code === 0 && !stands, 'a login that gave a right on to others goes too, and that right with it', [gave.text, stands]);
  await mayNot(x, chief);
  pooler.close();
}

const PARTS = {
  // ── The same as Postgres's own copy ────────────────────────────────────────────────────────
  async same() {
    const native = require('../../scripts/database-copy/backFeed');
    const x = await world({ transport: native });
    try {
      const { w, env } = x;
      await x.old.query('grant pg_create_subscription to postgres_like');
      await x.must('mark');
      // A second old database, as equal, for the sender; and a second slot for it, whose publication leaves nothing out.
      const main = await w.open(w.superuser.old.replace(/\/old$/, '/postgres'));
      await main.query("select pg_terminate_backend(pid) from pg_stat_activity where datname = 'old' and pid <> pg_backend_pid()");
      await until('a second old database', async () => { await main.query('create database old2 template old owner postgres_like'); return true; }, 20000);
      await x.connect();
      // Here Postgres's own copy writes into the first one, and the sender into the second. A login with rights in two
      // databases is refused (senderLogin.js), and the template has given the second one its rights already.
      const first = await w.open(w.superuser.old);
      await first.query('begin read write; drop owned by koott_sender; commit');
      await x.top.query('create publication proof_all for all tables');
      await x.top.query("select pg_create_logical_replication_slot('proof_all', 'pgoutput')");
      const env2 = { ...env, ...Object.fromEntries(['OLD_DATABASE_URL', 'SENDER_LOGIN_URL'].map((k) => [k, env[k].replace(/\/old$/, '/old2')])) };
      const second = await w.open(env2.OLD_DATABASE_URL);
      const owner = await w.open(env.DATABASE_URL);
      await way.begin({ old: second, fresh: owner });
      await x.must('start');
      const sender = startSender({ env: env2, slot: 'proof_all', origin: 'any' });

      const f = x.fresh;
      const user = async (role, extra = {}) => { const id = uuid(); const c = { id, email: `${id}@example.invalid`, role, password_hash: 'made-up', ...extra }; await f.query(`insert into public.users (${Object.keys(c).join(', ')}) values (${Object.keys(c).map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(c)); return id; };
      const u = {};
      for (const r of ['superadmin', 'admin', 'finance', 'psychologist', 'client', 'event_organizer', 'operations', 'hr', 'marketing', 'staff']) u[r] = await user(r);
      const role = (id, to) => f.query('update public.users set role = $2 where id = $1', [id, to]);
      await role(u.operations, 'hr'); await role(u.hr, 'finance'); await role(u.finance, 'admin'); await role(u.staff, 'client');
      await f.query("update public.users set password_hash = 'closed', is_active = false where id = any($1)", [Object.values(u)]);
      await f.query('delete from public.users where id = any($1)', [[u.marketing, u.staff, u.client]]);
      const moved = [uuid(), uuid()];
      await more(f, 'users', 700001, 700003, SMALL, { role: "'client'" });
      await more(f, 'clients', 700001, 700003);
      await f.query('update public.clients set id = $2 where id = $1', [idOf('clients', 700003), moved[0]]);
      await more(f, 'sessions', 700001, 700060, SMALL, { ...FREE, price: '0.1234567890123456789 * n', scheduled_date: "date '2027-01-01' + (n % 300)::int", notes: "(select string_agg(md5(n::text || g::text), '') from generate_series(1, 400) g)" }); // long: kept apart by Postgres
      await f.query("update public.sessions set price = 12345678901234.123456789, scheduled_time = '09:05', updated_at = '2026-12-26 01:02:03.123456+05:30' where id = $1", [idOf('sessions', 700001)]); // its long note is not sent again
      await f.query("update public.sessions set notes = null, feedback = 'say \"yes\", O''Neil \\ {1,2} \t \u0001 नमस्ते' where id = $1", [idOf('sessions', 700002)]);
      await more(f, 'payments', 700001, 700010, SMALL, { amount: "'1e-12'::numeric", provider_payment_id: 'null', razorpay_payment_id: "'pay_' || n", razorpay_params: `'{"a": [1.50, null, "x"], "b": 1e400}'::jsonb` });
      await f.query("update public.payments set razorpay_payment_id = 'pay_other' where id = $1", [idOf('payments', 700002)]);
      await f.query("update public.payments set amount = 'NaN' where id = $1", [idOf('payments', 700003)]);
      for (const t of TABLES.filter((n) => !['users', 'clients', 'sessions', 'payments'].includes(n))) {
        await f.query('begin');
        try { await more(f, t, 800001, 800003); await f.query('commit'); } catch { await f.query('rollback'); }
        const key = t === 'therapist_sheets' ? 'psychologist_id' : 'id';
        await f.query(`with one as (select ${key} as k from public."${t}" order by 1 limit 1) update public."${t}" x set ${key} = x.${key} from one where x.${key} = one.k`);
      }
      await f.query('begin'); await f.query('savepoint a'); await user('admin'); await f.query('rollback to savepoint a'); await user('admin'); await f.query('commit');
      await f.query('begin'); await user('admin'); await f.query('rollback');
      // What another direction brought: Postgres leaves it out for its own copy, the rule for the sender.
      const brought = uuid();
      await x.top.query("select pg_replication_origin_create('made_up')");
      await x.top.query("select pg_replication_origin_session_setup('made_up')");
      await x.top.query("set session authorization koott_owner; set koott.allow_write = on");
      await x.top.query("insert into public.users (id, email, role) values ($1, 'brought@example.invalid', 'admin')", [brought]);
      await f.query('delete from public.sessions where id = $1', [idOf('sessions', 700010)]);
      const last = await user('admin');

      const other = await w.open(w.superuser.old.replace(/\/old$/, '/old2'));
      const has = async (c, id) => (await c.query('select 1 from public.users where id = $1', [id])).rowCount === 1;
      await until('both', async () => await has(x.old, last) && await has(other, last), 60000);
      let [rows, columns] = [0, 0];
      const differs = [];
      for (const t of TABLES) {
        const { rows: names } = await x.old.query("select column_name as c from information_schema.columns where table_schema = 'public' and table_name = $1 order by 1", [t]);
        columns += names.length;
        const all = `select ${names.map(({ c }) => `"${c}"::text`).join(', ')} from public."${t}" order by 1, 2, 3`;
        const read = async (c) => (await c.query({ text: all, rowMode: 'array' })).rows.map((r) => JSON.stringify(r)).sort();
        const [a, b] = [await read(x.old), await read(other)];
        rows += a.length;
        if (JSON.stringify(a) !== JSON.stringify(b)) differs.push([t, a.length, b.length, a.find((r) => !b.includes(r)), b.find((r) => !a.includes(r))]);
      }
      check(!differs.length, `Postgres's own copy and the sender left the same: ${rows} rows of ${TABLES.length} tables, ${columns} columns, text for text`, differs);
      const roles = async (c) => (await c.query('select count(*)::int as n from public.users where id = any($1)', [Object.values(u)])).rows[0].n;
      // Of the ten, three were deleted and one still has a role the old side does not know.
      const seen = [await roles(x.old), await roles(other), await has(x.old, brought), await has(other, brought), await has(f, brought)];
      check(String(seen) === '6,6,false,false,true', 'accounts with an unknown role, and what another direction brought, are on neither', seen);
      const { rows: [p] } = await other.query("select (select password_hash from public.users where id = $1) as word, (select price::text from public.sessions where id = $2) as price, (select amount::text from public.payments where id = $3) as amount, (select provider_payment_id from public.payments where id = $4) as number", [u.admin, idOf('sessions', 700001), idOf('payments', 700001), idOf('payments', 700002)]);
      check(p.word === null && p.price === '12345678901234.123456789' && p.amount === '0.000000000001' && p.number === 'pay_other', 'no password there, though the sender was given them; amounts to the last digit; the Razorpay number in its place', p);
      check(sender.lines.every((l) => !/made-up|example\.invalid|pay_/.test(l)), 'the sender printed nothing of that', sender.lines);
    } finally { await x.close(); }
  },

  // ── Killed ─────────────────────────────────────────────────────────────────────────────────
  async kills() {
    const x = await world();
    try {
      await ledger(x);
      await x.must('mark');
      const first = await x.begin();
      let n = 700001;
      const some = async (count) => { for (const end = n + count; n < end; n += 1) await work(x, n); };
      await some(3);
      await x.arrived();
      await eachOnce(x, 'without any trouble');
      first.kill('SIGTERM');
      check((await first.exited).code === 0, 'told to end, it ends with 0', first.lines);
      for (const step of ['reading', 'named', 'settled', 'begun:2', 'written:2', 'noted', 'noted:2', 'completed', 'completed:3', 'confirmed:2']) {
        await some(4);
        const s = x.sender({ dieAt: step });
        const how = await Promise.race([s.exited, sleep(30000).then(() => 'alive')]);
        await some(1);
        if (how.signal !== 'SIGKILL') check(false, `it was killed at ${step}`, [how, s.lines]);
      }
      let s = x.sender();
      await x.arrived();
      await eachOnce(x, 'killed ten times, at each step (between "completed there" and "confirmed here" twice)');
      for (let i = 0; i < 12; i += 1) {
        const busy = some(25);
        await sleep(300 + Math.random() * 900);
        s.kill();
        await s.exited;
        await busy;
        s = x.sender();
      }
      await x.arrived();
      await eachOnce(x, 'killed twelve times at any moment while the site wrote');

      // The old server dies when a transaction is noted and not completed. Its number must be known there afterwards.
      s.kill('SIGTERM');
      await s.exited;
      await some(2);
      const waits = x.sender({ waitAt: 'noted' });
      const noted = await until('the note', async () => { const { rows: [r] } = await x.fresh.query('select xid from production_upgrade.back_sender where xid is not null'); return waits.steps.written && r.xid; });
      await sleep(300);
      const by = await x.w.open(x.w.superuser.old);
      await by.query('begin');
      x.w.server('kill', 'old');
      x.w.server('start', 'old');
      await until('the old server', async () => { await x.connect(); return true; });
      const { rows: [is] } = await x.old.query('select pg_xact_status($1::xid8) as status, pg_current_xact_id()::text as next', [noted]);
      check(is.status === 'aborted' && BigInt(is.next) > BigInt(noted), 'the old server killed between "noted here" and "completed there": it still knows the number, says aborted, and gave it to nobody else', [noted, is]);
      waits.kill();
      await waits.exited;
      s = x.sender();
      await x.arrived();
      await eachOnce(x, 'after that');
      // Why the number is put on the disk first: without that the server gives it out again.
      const bare = await x.w.open(x.w.superuser.old);
      await bare.query('set default_transaction_read_only = off; begin');
      const { rows: [{ xid }] } = await bare.query('select pg_current_xact_id()::text as xid');
      x.w.server('kill', 'old');
      x.w.server('start', 'old');
      await until('the old server', async () => { await x.connect(); return true; });
      const { rows: [{ xid: again }] } = await x.old.query('select pg_current_xact_id()::text as xid');
      console.log(`     a number that was not put on the disk first: ${xid}; after the crash the next one given out is ${again}`);
      // The new server dies: what was confirmed to it can be forgotten, and comes again.
      for (let i = 0; i < 2; i += 1) {
        await some(10);
        await until('some of it', async () => (await x.old.query('select 1 from proof.given')).rowCount > x.wrote.length - 15);
        x.w.server('kill', 'new');
        x.w.server('start', 'new');
        await until('the new server', async () => { await x.connect(); return true; });
      }
      await some(5);
      await x.arrived();
      await eachOnce(x, 'the new server killed twice');
      await equal(x, 'at the end');
      await x.must('end', '--leave');
      check((await s.exited).code === 0 && /taken away with back\.js end/.test(s.lines.at(-1)), 'when back.js end takes the feed away, the sender ends by itself with 0', s.lines);
      const resumed = await x.w.copy(['resume'], x.env);
      const { rows: [c] } = await x.old.query("select active from pg_replication_slots where slot_name = 'koott_copy'");
      check(resumed.code === 0 && c.active, 'and the first copy resumes', resumed.text);
    } finally { await x.close(); }
  },

  // ── Only one ───────────────────────────────────────────────────────────────────────────────
  async one() {
    const x = await world();
    const times = { alive: 6000, other: 12000, open: 15000 };
    try {
      await ledger(x);
      await x.must('mark');
      const a = await x.begin({ times });
      let n = 700001;
      const some = async (count) => { for (const end = n + count; n < end; n += 1) await work(x, n); };
      await some(5);
      const b = x.sender({ times });
      const busy = (async () => { while (!b.over) { await some(1); await sleep(50); } })();
      const how = await b.exited;
      await busy;
      check(how.code === 1 && /Another sender reads the feed/.test(b.lines.at(-1)) && !a.over && !b.steps.begun, 'a second sender ends by itself with 1, sent nothing, and the first goes on', [how, b.lines, a.lines]);
      await x.arrived();
      await eachOnce(x, 'with a second one beside it');
      a.kill('SIGTERM');
      await a.exited;

      // One stands still with a transaction noted and not completed, or not even noted; another takes over; then it wakes up.
      const changes = async () => { // a change alone could be written twice without any refusal
        for (let i = 1; i <= 3; i += 1) { await x.fresh.query('update public.sessions set price = $2 where id = $1', [idOf('sessions', 700001), `${i}.125`]); x.wrote.push(['UPDATE', idOf('sessions', 700001), `${i}.125`]); }
      };
      for (const [waitAt, late, what] of [['noted:2', false, 'it wakes up while the other one still asks'], ['noted:2', true, 'it wakes up after the old server gave its transaction up'], ['written:2', false, 'it wakes up with a change it had not noted yet, while the other one waits for that row']]) {
        const slow = x.sender({ times, waitAt });
        await some(1);
        await changes();
        await some(2);
        await until('it to stand', async () => (await x.top.query("select 1 from pg_stat_activity where application_name = 'koott-database-copy'")).rowCount && slow.steps[waitAt === 'noted:2' ? 'written' : 'begun'] === 2, 30000);
        await sleep(500);
        const next = x.sender({ times });
        await until('the other to take over', async () => next.steps.named, 30000);
        if (waitAt === 'written:2') await until('the other to wait for the row', async () => (await x.old.query("select 1 from pg_stat_activity where wait_event_type = 'Lock'")).rowCount, 30000, 50);
        if (late) await until('the other to send', async () => next.steps.completed, 40000);
        slow.kill('SIGCONT');
        const end = await slow.exited;
        check(end.code === 1, `${what}: it ends by itself with 1`, [end, slow.lines]);
        await some(3);
        await x.arrived();
        await eachOnce(x, what);
        next.kill('SIGTERM');
        await next.exited;
      }
    } finally { await x.close(); }
  },

  // ── The old side refuses, is slow, away, another ───────────────────────────────────────────
  async away() {
    const x = await world();
    try {
      const { w } = x;
      await ledger(x);
      await x.must('mark');
      let s = await x.begin({ times: { alive: 5000 } });
      let n = 700001;
      const some = async (count) => { for (const end = n + count; n < end; n += 1) await work(x, n); };
      const status = async (code, pattern, what) => { let r; await until(what, async () => { r = await x.run('status'); return pattern.test(r.text); }, 40000, 500).catch(() => {}); check(r.code === code && pattern.test(r.text), what, r.text); return r.text; };
      await some(5);
      await x.arrived();

      // Slow: somebody holds the table, longer than the new server waits for a silent reader.
      const holder = await w.open(w.superuser.old);
      await holder.query('set default_transaction_read_only = off; begin; lock table public.sessions');
      const { rows: [{ pid }] } = await x.fresh.query("select active_pid as pid from pg_replication_slots where slot_name = 'koott_back'");
      await some(3);
      await status(1, /^BEHIND/m, 'the old side is slow: status says BEHIND');
      await holder.query('rollback');
      await x.arrived();
      check((await x.fresh.query("select active_pid as pid from pg_replication_slots where slot_name = 'koott_back'")).rows[0].pid === pid, 'and the new server never took the sender for dead');
      await eachOnce(x, 'after a slow old side');

      // Off, and then read-only.
      w.server('kill', 'old');
      await some(3);
      const { rows: [off] } = await until('its words', async () => { const r = await x.fresh.query('select says from production_upgrade.back_sender where says is not null'); return r.rowCount && r; });
      check(/The old side: the database could not be reached/.test(off.says), 'the old side is off: the sender says so, and stays', off);
      docker(['start', `${w.name}-old`]);
      await until('the old server', async () => { await x.connect(); return true; });
      docker(['exec', `${w.name}-old`, 'touch', '/var/lib/postgresql/data/standby.signal']);
      docker(['restart', '-t', '20', `${w.name}-old`]);
      await until('a server that only reads', async () => (await (await w.open(w.superuser.old)).query('select pg_is_in_recovery() as yes')).rows[0].yes);
      await some(3);
      show('status, while the old side takes no writes:', await status(1, /NOT CONNECTED\. The sender runs, and tries again.*The old side: the database takes no writes now/, 'the old side takes no writes: status says that the sender runs and why it does not get on'));
      docker(['exec', `${w.name}-old`, 'rm', '/var/lib/postgresql/data/standby.signal']);
      docker(['restart', '-t', '20', `${w.name}-old`]);
      await until('the old server', async () => { await x.connect(); return !(await x.old.query('select pg_is_in_recovery() as yes')).rows[0].yes; });
      await x.arrived();
      await eachOnce(x, 'after the old side was off and read-only');

      // Refused.
      await x.old.query('begin');
      const there = uuid();
      await x.old.query("insert into public.users (id, email, role, is_active) values ($1, 'twice@example.invalid', 'client', true)", [there]);
      await x.old.query('commit');
      const here = uuid();
      await x.fresh.query("insert into public.users (id, email, role) values ($1, 'twice@example.invalid', 'client')", [here]);
      await some(2);
      const text = await status(1, /STOPPED AT A CHANGE/, 'the old side refuses a row: status says so');
      check(text.includes(`Row: ${here}`) && text.includes(there) && !text.includes('twice@'), 'with the table, both rows and the rule, and not what they say', text);
      const line = /skip (--yes=\S+) --by=AB/.exec((await x.run('skip')).text);
      const skipped = await x.run('skip', line[1], '--by=AB');
      check(skipped.code === 1 && new RegExp(`NOT brought: users ${here}`).test(skipped.text), 'skip passes over it, and the others go on', skipped.text);
      await x.old.query('delete from public.users where id = $1', [there]);
      await x.must('repair');

      // A change of a row the old side does not have, and a long value that does not come along with a new role.
      const lone = idOf('sessions', 700001);
      await x.old.query('alter table public.sessions disable trigger proof_note');
      await x.old.query('delete from public.sessions where id = $1', [lone]);
      await x.old.query('alter table public.sessions enable always trigger proof_note');
      await x.fresh.query("update public.sessions set status = 'cancelled', price = 77.0000001 where id = $1", [lone]);
      const long = uuid();
      await x.fresh.query("insert into public.users (id, email, role, profile_picture_url) select $1, 'long@example.invalid', 'hr', string_agg(md5(g::text), '') from generate_series(1, 400) g", [long]);
      await x.fresh.query("update public.users set role = 'finance' where id = $1", [long]);
      const named = await status(1, /ARRIVED[\s\S]*passed over/, 'a change of a row the old side lacks is named, and the feed goes on');
      check(named.includes(`sessions ${lone}`), 'by table and id', named);
      const repaired = await x.must('repair');
      const { rows: [l] } = await x.old.query('select length(profile_picture_url) as n, role from public.users where id = $1', [long]);
      check(l?.n === 12800 && l.role === 'finance', `a long value is there too when an account gets a role the old side knows${named.includes(`users ${long}`) ? ' (it was named, and repair brought it)' : ' (Postgres sent it along)'}`, [l, named, repaired.text]);
      await equal(x, 'after repair');

      // The new side restarts while the sender is in a long transaction.
      await x.old.query('truncate proof.given');
      x.wrote = [];
      await more(x.fresh, 'sessions', 750001, 758000, SMALL, { ...FREE, price: 'n + 0.12345678', scheduled_date: "date '2027-02-01' + (n % 300)::int" });
      for (let i = 750001; i <= 758000; i += 1) x.wrote.push(['INSERT', idOf('sessions', i), `${i}.12345678`]);
      await sleep(400);
      docker(['restart', '-t', '1', `${w.name}-new`]);
      await until('the new server', async () => { await x.connect(); return true; });
      await some(3);
      await x.arrived();
      await eachOnce(x, 'the new side restarted in the middle of a transaction of 8000 rows');

      // Nobody runs.
      s.kill('SIGTERM');
      await s.exited;
      await some(1);
      show('status, when no sender runs:', await status(1, /NOT CONNECTED\. NO SENDER RUNS\. The last one was heard of at/, 'no sender runs: status says so at once, and since when'));

      // Outcomes nobody can know.
      const row = (await x.fresh.query('select xid, upto::text, old_is from production_upgrade.back_sender')).rows[0];
      const halts = async (sql, params, what, pattern) => {
        await x.fresh.query(sql, params);
        s = x.sender();
        const how = await Promise.race([s.exited, sleep(20000)]);
        check(how?.code === 1 && pattern.test(s.lines.at(-1)) && !s.steps.begun, `${what}: it stops, says so, and sends nothing`, [how, s.lines]);
        return s.lines.at(-1);
      };
      show('an unknown outcome:', await halts("update production_upgrade.back_sender set xid = '99999999999'", [], 'the old side does not know the number', /Nobody can say.*does not know its number/));
      await halts("update production_upgrade.back_sender set xid = '3'", [], 'the old side has forgotten it', /Nobody can say/);
      await halts('update production_upgrade.back_sender set xid = $1, old_is = $2', [row.xid, row.old_is.replace(/.$/, '9')], 'the old database was restored since, or is another one', /restored since/);
      show('status then:', await status(1, /NOT CONNECTED\. NO SENDER RUNS\. The last one stopped by itself at .*Call the builder/, 'status says at once that none runs, and does not say to start it again'));
      await x.fresh.query('update production_upgrade.back_sender set old_is = $1', [row.old_is]);
      s = x.sender();
      await x.arrived();
      await eachOnce(x, 'and once that is right again it goes on');
      const text2 = [...x.said, ...x.senders.flatMap((y) => y.lines)].join('\n');
      check(![x.word, ...w.secrets].some((v) => text2.includes(v)) && !/@example\.invalid|Client7\d+/.test(text2), 'nothing printed holds a password or what a row says');
      check(!(w.log() + w.oldLog()).includes(x.word), 'nor does a server\'s log hold the password');
    } finally { await x.close(); }
  },

  // ── A day of standstill, in miniature ──────────────────────────────────────────────────────
  async day() {
    const x = await world();
    try {
      await ledger(x);
      await x.must('mark');
      const first = await x.begin();
      await x.arrived();
      first.kill('SIGTERM');
      await first.exited;
      const held = async () => Number((await x.fresh.query("select pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)::bigint as n from pg_replication_slots where slot_name = 'koott_back'")).rows[0].n);
      const mb = (n) => `${(n / 1048576).toFixed(0)} MB`;
      const before = await held();
      const small = 6000;
      await more(x.fresh, 'sessions', 700001, 700100, SMALL, { ...FREE, price: '1', scheduled_date: "date '2027-02-01' + (n % 300)::int" });
      for (let i = 700001; i <= 700100; i += 1) x.wrote.push(['INSERT', idOf('sessions', i), '1']);
      // Small transactions, one after the other.
      await x.fresh.query(`do $$ begin for i in 1..${small} loop perform set_config('koott.allow_write', 'on', false); update public.sessions set price = i + 0.1234567 where id = md5('sessions-' || (700001 + i % 100))::uuid; commit; end loop; end $$`);
      for (let i = 1; i <= small; i += 1) x.wrote.push(['UPDATE', idOf('sessions', 700001 + (i % 100)), `${i}.1234567`]);
      const big = 60000;
      await more(x.fresh, 'sessions', 800001, 800000 + big, SMALL, { ...FREE, price: 'n + 0.00000001', scheduled_date: "date '2027-02-01' + (n % 300)::int", report: "(select string_agg(md5(n::text || g::text), '') from generate_series(1, 55) g)" });
      for (let i = 800001; i <= 800000 + big; i += 1) x.wrote.push(['INSERT', idOf('sessions', i), `${i}.00000001`]);
      const after = await held();
      console.log(`     the new side's disk for the feed: ${mb(before)} before, ${mb(after)} after ${small} small transactions and one of ${big} rows (about ${mb(after - before)})`);
      const said = await x.run('status');
      check(said.code === 1 && /The new side holds \d+ MB of changes/.test(said.text), 'status names what the new side holds', said.text);
      const s = x.sender({ heapMb: 96, times: { alive: 6000 } });
      const began = Date.now();
      const count = async () => (await x.old.query('select count(*)::int as n from proof.given')).rows[0].n;
      await until('the small ones', async () => await count() >= small + 100, 120000, 50);
      const one = Date.now();
      await until('all of it', async () => await count() >= x.wrote.length, 240000, 100);
      const two = Date.now();
      console.log(`     speed: ${Math.round((small + 100) / ((one - began) / 1000))} transactions of one row a second; ${Math.round(big / ((two - one) / 1000))} rows a second in the large one; all in ${((two - began) / 1000).toFixed(1)} s`);
      await x.arrived();
      await eachOnce(x, 'after the standstill');
      check(s.peakMb < 260 && after - before > 100 * 1048576 && !s.over, `the sender's memory stayed at ${s.peakMb} MB at most, while the large transaction alone is over 100 MB`, [s.peakMb, after - before, s.over]);
      await until('the disk to be free', async () => { await x.top.query('select pg_log_standby_snapshot()'); await x.top.query('checkpoint'); return await held() < 20 * 1048576; }, 60000, 1000);
      check(true, `and the new side let go of it: ${mb(await held())} held`);
      await equal(x, 'then');
    } finally { await x.close(); }
  },

  // ── A connection that hangs ────────────────────────────────────────────────────────────────
  async hangs() {
    const x = await world();
    try {
      await ledger(x);
      await x.must('mark');
      const [o, f] = [await line(proof.ports.old), await line(proof.ports.fresh)];
      const env = { ...x.env, SENDER_LOGIN_URL: o.url(x.env.SENDER_LOGIN_URL), DATABASE_URL: f.url(x.env.DATABASE_URL) };
      const go = (more_ = {}) => { const s = startSender({ env, ...more_ }); x.senders.push(s); return s; };
      let n = 700001;
      const some = async (count) => { for (const end = n + count; n < end; n += 1) await work(x, n); };
      let s = go();
      await x.must('start');
      await some(3);
      await x.arrived();

      // Slow is not hanging: somebody holds the table for longer than a silent statement is left alone.
      const holder = await x.w.open(x.w.superuser.old);
      await holder.query('set default_transaction_read_only = off; begin; lock table public.sessions');
      await some(1);
      const { rows: [{ pid }] } = await x.fresh.query("select active_pid as pid from pg_replication_slots where slot_name = 'koott_back'");
      await sleep(45000);
      await holder.query('rollback');
      await x.arrived();
      check((await x.fresh.query("select active_pid as pid from pg_replication_slots where slot_name = 'koott_back'")).rows[0].pid === pid && s.lines.length < 6, 'a statement that waits 45 s for a lock is left alone', s.lines);

      o.still = true;
      let since = Date.now();
      await some(2);
      let r;
      await until('a reason', async () => { r = await x.run('status'); return /did not answer in time/.test(r.text); }, 150000, 1000);
      show(`status, ${seconds(since)} s after the line to the old side began to hang:`, r.text);
      check(r.code === 1 && seconds(since) <= 120 && /The sender runs, and tries again.*The old side: .*did not answer in time.*The new side keeps/.test(r.text), `the line to the old side hangs: status names the reason after ${seconds(since)} s`, r.text);
      const before = s.lines.length;
      await sleep(40000);
      check(s.lines.length === before && !s.over, 'it goes on trying, and says the same trouble once', s.lines.slice(before - 2));
      s.kill('SIGTERM');
      since = Date.now();
      let end = await Promise.race([s.exited, sleep(40000)]);
      check(end?.code === 0 && seconds(since) <= 20, `told to end while it tries: it ends in ${seconds(since)} s with 0`, [end, s.lines]);
      o.still = false;
      o.cut();
      s = go();
      await x.arrived();
      await eachOnce(x, 'after that');

      // Told to end just when the line hangs in the middle of a transaction, before anybody found out.
      o.still = true;
      await some(2);
      await until('it to wait for the old side', async () => s.steps.begun || s.steps.reading, 10000);
      await sleep(3000);
      s.kill('SIGTERM');
      since = Date.now();
      end = await Promise.race([s.exited, sleep(40000)]);
      check(end?.code === 0 && seconds(since) <= 20, `told to end in the middle of a transaction whose line hangs: it ends in ${seconds(since)} s with 0`, [end, s.lines]);
      o.still = false;
      o.cut();
      s = go();
      await x.arrived();
      await eachOnce(x, 'after that too');

      // The line to the new side.
      f.still = true;
      await some(2);
      since = Date.now();
      await until('it to notice', async () => s.lines.some((l) => /The new side: .*did not answer in time/.test(l)), 150000, 500);
      check(seconds(since) <= 120, `the line to the new side hangs: its log says so after ${seconds(since)} s`, s.lines);
      s.kill('SIGTERM');
      since = Date.now();
      end = await Promise.race([s.exited, sleep(40000)]);
      check(end?.code === 0 && seconds(since) <= 20, `told to end then: it ends in ${seconds(since)} s with 0`, [end, s.lines]);
      f.still = false;
      f.cut();
      s = go();
      await x.arrived();
      await eachOnce(x, 'after the line to the new side hung');
      s.kill('SIGTERM');
      await s.exited;

      // A person's look at the slot, the old side away, and another look later: nobody else sends.
      const look = async (ms) => {
        const u = new URL(x.env.DATABASE_URL);
        const by = new URL(x.env.BACK_LOGIN_URL);
        [u.username, u.password] = [by.username, by.password];
        const c = new (class extends Client { constructor(config) { super({ ...config, replication: 'database' }); } })({ connectionString: u.toString() });
        c.on('error', () => {});
        await c.connect();
        c.query("START_REPLICATION SLOT koott_back LOGICAL 0/0 (proto_version '1', publication_names 'koott_back')").catch(() => {});
        await sleep(ms);
        c.connection.stream.destroy();
      };
      const first = look(3000);
      await sleep(500);
      s = go({ times: { other: 9000, again: 1000, quiet: 2000, tick: 500 } });
      await until('it to find the slot taken', async () => s.lines.some((l) => /reads the feed just now/.test(l)), 10000, 50);
      o.still = true; // the first look ends while the old side does not answer
      o.cut();
      await first;
      const signs = s.alive;
      await sleep(12000);
      check(s.alive === signs, 'while the old side is away it gives no sign of life for the alarm, though it runs', [signs, s.alive]);
      const again = look(4000);
      await sleep(300);
      o.still = false;
      o.cut();
      await again;
      await x.arrived();
      check(!s.over, 'two short looks with the old side away in between do not end the only sender', [s.over, s.lines]);
      const calm = s.alive;
      await sleep(3000);
      check(s.alive - calm >= 3, 'with nothing to do it gives one each time', [calm, s.alive]);
      check(s.lines.some((l) => /^Still running\. Nothing new to send\. The old side has everything up to [0-9A-F]+\/[0-9A-F]+$/.test(l)), 'with nothing to send it says now and then that it lives', s.lines.slice(-4));
      await eachOnce(x, 'at the end');
      await equal(x, 'at the end');
    } finally { await x.close(); }
  },

  // ── The limit is reached ───────────────────────────────────────────────────────────────────
  async locked() {
    const x = await world();
    try {
      await ledger(x);
      await x.must('mark');
      // `again` 20 s instead of 5: then a whole minute can pass between two times that the row is refused.
      const s = await x.begin({ times: { again: 20000 } });
      await x.arrived();
      const holder = await x.w.open(x.w.superuser.old);
      await holder.query('set default_transaction_read_only = off');
      await holder.query('begin');
      const { rows: [{ id }] } = await holder.query('select id from public.clients order by id limit 1 for update');
      const { rows: [{ id: other }] } = await x.fresh.query('select id from public.clients where id <> $1 order by id limit 1', [id]);
      const before = s.steps.completed || 0;
      await x.fresh.query('begin');
      for (const [one, at] of [[other, 'a'], [id, 'b']]) await x.fresh.query('update public.clients set location = $2 where id = $1', [one, at]);
      await x.fresh.query('commit');
      await sleep(65000); // the minute in which it still got on is over
      const signs = s.alive;
      await sleep(160000);
      show('the sender:', s.lines.slice(-6).join('\n'));
      check((s.steps.completed || 0) === before && s.steps.begun > 2, 'a row of the old side stays locked: it tries, and completes nothing', s.steps);
      check(s.alive === signs && !s.lines.includes('Sending again.'), `and gives no sign of life in 160 s (${s.alive - signs}), nor says that it sends again`, s.lines);
      await holder.query('rollback');
      await x.arrived(120000);
      check((await x.old.query('select 1 from public.clients where (id, location) in (($1, $2), ($3, $4))', [other, 'a', id, 'b'])).rowCount === 2, 'the row is free: both changes are there');
      await until('a sign of life', async () => s.alive > signs, 130000, 500);
      check(true, 'and it gives signs of life again');
    } finally { await x.close(); }
  },
  async full() {
    const x = await world();
    try {
      await ledger(x);
      await x.top.query("alter system set max_slot_wal_keep_size = '160MB'");
      await x.top.query("alter system set max_wal_size = '96MB'");
      await x.top.query("alter system set min_wal_size = '32MB'");
      await x.top.query('select pg_reload_conf()');
      await x.must('mark');
      const s = await x.begin();
      await work(x, 700001);
      await x.arrived();
      s.kill('SIGTERM');
      await s.exited;
      const mb = (n) => Math.round(Number(n) / 1048576);
      const slot = async () => (await x.top.query("select wal_status, safe_wal_size, (select sum(size) from pg_ls_waldir()) as disk from pg_replication_slots where slot_name = 'koott_back'")).rows[0];
      await work(x, 700002);
      const said = await x.run('status');
      show('status, a sender that is gone:', said.text);
      check(said.code === 1 && /NO SENDER RUNS.*(about \d+ hour\(s\)|less than an hour) more\. After that the way back is LOST/.test(said.text), 'status says for how long the changes are still kept', said.text);
      // The live database writes on, all through the moment the limit is reached.
      let [most, slowest, rows, at] = [0, 0, 0, null];
      for (let i = 0; i < 45; i += 1) {
        const began = Date.now();
        await more(x.fresh, 'sessions', 800001 + i * 200, 800200 + i * 200, SMALL, { ...FREE, price: 'n + 0.00000001', scheduled_date: "date '2027-02-01' + (n % 300)::int", report: "(select string_agg(md5(n::text || g::text), '') from generate_series(1, 1200) g)" });
        slowest = Math.max(slowest, Date.now() - began);
        rows += 200;
        if (i % 3 === 2) await x.top.query('checkpoint');
        const is = await slot();
        most = Math.max(most, mb(is.disk));
        if (is.wal_status === 'lost' && at === null) at = i;
      }
      const is = await slot();
      const { rows: [{ n }] } = await x.fresh.query('select count(*)::int as n from public.sessions where id = any($1)', [Array.from({ length: 9000 }, (_, i) => idOf('sessions', 800001 + i))]);
      console.log(`     limit 160 MB: the way back was let go of in write ${at + 1} of 45; most on the disk ${most} MB, ${mb(is.disk)} MB at the end; slowest write of 200 rows ${slowest} ms`);
      check(is.wal_status === 'lost' && at > 5 && at < 40, 'beyond the limit the new side lets go of the way back', [is, at]);
      check(n === rows && rows === 9000, `and goes on writing: all ${rows} rows are there, written before, during and after`, [n, rows]);
      check(most < 160 + 96 + 64 && mb(is.disk) < 160, 'its disk held no more than the limit and what is written between two clean-ups, and less again afterwards', [most, mb(is.disk)]);
      const lost = await x.run('status');
      check(lost.code === 1 && /^LOST\. /m.test(lost.text), 'status says LOST', lost.text);
      const next = x.sender();
      const end = await Promise.race([next.exited, sleep(30000)]);
      check(end?.code === 1 && /^LOST\. /.test(next.lines.at(-1)) && !next.steps.begun, 'a sender that is started then says the same, sends nothing and ends with 1', [end, next.lines]);
      const left = await x.run('end', '--leave');
      check(left.code === 0, 'back.js end --leave takes the feed away', left.text);
    } finally { await x.close(); }
  },

  // ── The sender's own login ─────────────────────────────────────────────────────────────────
  async login() {
    const x = await world();
    try {
      await ledger(x);
      await x.must('mark');
      const chief = await x.w.open(x.env.OLD_DATABASE_URL);
      await chief.query('set default_transaction_read_only = off');
      const none = async () => !(await x.fresh.query("select 1 from pg_class where relname = 'back_sender'")).rowCount;
      const refused = async (what, sql, pattern, mend) => {
        await chief.query(sql);
        const r = await x.run('start');
        check(r.code === 1 && pattern.test(r.text) && /Nothing was started\. First: node scripts\/database-copy\/senderLogin\.js/.test(r.text) && await none(), `start is refused before anything is made: ${what}`, r.text);
        if (mend) await chief.query(mend);
      };
      await refused('without the setting', 'alter role koott_sender reset session_replication_role', /does not have the setting that keeps links and triggers off/);
      show('back.js start on a login without the setting:', x.said.at(-1));
      check((await x.giveLogin()).code === 0, 'senderLogin.js puts that right');
      await refused('row security holds for it', 'alter role koott_sender nobypassrls', /row security holds/, 'alter role koott_sender bypassrls');
      await refused('a right on one table is missing', 'revoke insert on public.payments from koott_sender', /may not read and write in payments/, 'grant insert on public.payments to koott_sender');
      check((await x.giveLogin('--away')).code === 0, 'taken away while nobody is signed in with it');
      await refused('there is none', 'select 1', /there is no login koott_sender/);
      // Made on another day by a login that may not give the setting: nothing half made.
      await x.old.query('revoke set on parameter session_replication_role from postgres_like');
      const not = await x.giveLogin();
      check(not.code === 1 && /Nothing was changed.*42501/.test(not.text) && !(await x.old.query("select 1 from pg_roles where rolname = 'koott_sender'")).rowCount, 'a login that may not give the setting makes nothing', not.text);
      await x.old.query('grant set on parameter session_replication_role to postgres_like');
      show('senderLogin.js:', (await x.giveLogin()).text);
      const pooled = await x.w.open(x.env.SENDER_LOGIN_URL);
      check((await pooled.query("select pg_get_userbyid(oid) from pg_roles where rolname = current_user")).rowCount === 1, 'its password lets it in');
      await pooled.end();
      await x.begin();
      let n = 700001;
      const some = async (count) => { for (const end = n + count; n < end; n += 1) await work(x, n); };
      await some(5);
      await x.arrived();
      await ownLogin(x, some);
      const words = new URL(x.env.SENDER_LOGIN_URL).password;
      check(![...x.said, ...x.senders.flatMap((s) => s.lines)].join('\n').includes(words) && !x.w.oldLog().includes(words), 'its password was never printed, and is not in the old server\'s log');
    } finally { await x.close(); }
  },

  // ── Supabase's own server ──────────────────────────────────────────────────────────────────
  async supabase() {
    const x = await world({ oldImage: 'supabase' });
    try {
      await ledger(x);
      const { rows: [who] } = await (await x.w.open(x.env.OLD_DATABASE_URL)).query("select current_user as u, rolsuper as super, has_function_privilege('pg_replication_origin_session_setup(text)', 'execute') as origin from pg_roles where rolname = current_user");
      check(who.u === 'postgres' && !who.super && !who.origin, 'the login is Supabase\'s `postgres`: no superuser, and it may not use Postgres\'s own mark (replication origin)', who);
      await x.must('mark');
      const s = await x.begin();
      let n = 700001;
      const some = async (count) => { for (const end = n + count; n < end; n += 1) await work(x, n); };
      await some(20);
      // An account that is held back, and a row that points at it: with links checked it would be refused.
      const held = uuid();
      await x.fresh.query("insert into public.users (id, email, role) values ($1, 'held@example.invalid', 'operations')", [held]);
      await more(x.fresh, 'clients', 700050, 700050, SMALL, { user_id: `'${held}'::uuid` });
      await x.arrived();
      check((await x.old.query('select 1 from public.clients where user_id = $1', [held])).rowCount === 1, 'a row that points at an account that is held back arrives: links are not checked in the sender\'s session');
      for (const step of ['noted', 'completed']) {
        await some(3);
        const { rows: [{ pid }] } = await x.fresh.query("select active_pid as pid from pg_replication_slots where slot_name = 'koott_back'");
        if (pid) { x.senders.at(-1).kill(); await x.senders.at(-1).exited; }
        await some(3);
        const d = x.sender({ dieAt: step });
        await d.exited;
        x.sender();
      }
      await some(5);
      await x.arrived();
      await eachOnce(x, 'killed four times');
      await equal(x, 'at the end');
      check(s.over.signal === 'SIGKILL', 'the first was killed');

      await ownLogin(x, some);
      // The first copy goes on before the opening: what the feed brought does not come back.
      const one = idOf('sessions', 700001);
      await x.fresh.query('update public.sessions set price = 5.5 where id = $1', [one]);
      const resumed = await x.w.copy(['resume'], x.env);
      check(resumed.code === 0, 'the first copy resumes', resumed.text);
      await until('the first copy', async () => (await x.w.copy(['status'], x.env)).code === 0, 60000, 500);
      check((await x.fresh.query('select price::text as p from public.sessions where id = $1', [one])).rows[0].p === '5.5', 'and what the sender had written on the old side does not come back over a later value');
    } finally { await x.close(); }
  },
};

if (!Object.hasOwn(PARTS, PART || '')) { console.log(`Say which part: ${Object.keys(PARTS).join(', ')}`); process.exit(2); }
const started = Date.now();
proof.atEnd(() => { killAll(); pairs.remove(proof.name); });
PARTS[PART]().catch((err) => check(false, `stopped: ${err.stack}`))
  .finally(() => { console.log(`${failed ? `${failed} FAILED, ` : 'All passed: '}${passed} checks in ${Math.round((Date.now() - started) / 1000)} s`); process.exit(failed ? 1 : 0); });
