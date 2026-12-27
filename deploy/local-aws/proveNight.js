#!/usr/bin/env node
/**
 * Proves the night's script (story 2.3, scripts/switch/night.js): the switch, the way back before the opening and
 * the return after it, on two Postgres 17 servers of its own with made-up rows.
 *
 *   node deploy/local-aws/proveNight.js round     from the old system to the new one and back, twice, with bookings
 *                                                 arriving until each pause; two people at one step; both pauses timed
 *   node deploy/local-aws/proveNight.js kills     the switch, and every step killed at every moment it has
 *   node deploy/local-aws/proveNight.js killsback the same for the return
 *   node deploy/local-aws/proveNight.js again     after a return the old program does not start: the new system opens
 *                                                 again, each step killed at every moment, and returns once more
 *   node deploy/local-aws/proveNight.js goback    the way back before the opening, from seven points of the night,
 *                                                 killed at every moment too
 *   node deploy/local-aws/proveNight.js refusals  what it refuses
 *   node deploy/local-aws/proveNight.js sender    the round once, with our own sender for the return feed, as between
 *                                                 hosted databases
 *   node deploy/local-aws/proveNight.js lost      the return when the new side threw the waiting changes away: a booking is
 *                                                 missing on the old side, is named, and is left behind on purpose; then
 *                                                 the new system opens again without a feed, and returns once more
 *   node deploy/local-aws/proveNight.js byhand    the same, and somebody ends the feed by hand in between
 *   node deploy/local-aws/proveNight.js down      the return when no program of the new system runs any more; what its
 *                                                 jobs left; and from again-look to the old system after all
 *   node deploy/local-aws/proveNight.js late      the old side takes a booking while the new system opens again:
 *                                                 again-open and copy.js open refuse, until a person says that they looked
 *   node deploy/local-aws/proveNight.js size      the round once, with as many rows as production has
 *   closing and opening the old side on Supabase's own server: proveOldSide.js
 *
 * night.js runs as a program of its own for each step, as a person types it, with the real programs behind it. The
 * new system is the real API and the real worker. Played here: the old program (it answers /health and writes
 * bookings as production's columns stand), Razorpay (flowStandIns.js), what a visitor sees
 * (release-task.js shown), and the content load's write; its undo is the real one.
 *
 * Counts and money are worked out here from what was booked, never read from the scripts. SHOW=1 prints all of their
 * output. Exit 0 when all pass; nothing is left on this Mac.
 */
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { fork, spawn } = require('child_process');
const { Pool } = require('pg');

const ROOT = path.join(__dirname, '..', '..');

// ── night.js as a program: node proveNight.js --night '{"argv":[…],"dieAt":3}' ─────────────────
if (process.argv[2] === '--night') {
  const { argv, seen, times, sender } = JSON.parse(process.argv[3]);
  const newLoad = require('../../scripts/wix-backup/new-load');
  // `seen`: moments it was killed at before. It dies at the first other one.
  const at = async (moment) => {
    await new Promise((r) => { process.send({ moment }, r); });
    if (seen && !seen.includes(moment)) process.kill(process.pid, 'SIGKILL');
  };
  const load = async ({ argv: [what], env, out, Client: C = require('pg').Client }) => {
    if (what === 'tell') { out('told'); return 0; }
    const c = new C({ connectionString: env.DATABASE_URL });
    await c.connect();
    try {
      const { rows: [{ there }] } = await c.query("select to_regclass('content_load.kept') is not null as there");
      const n4 = there ? (await c.query('select count(*)::int as n from content_load.kept')).rows[0].n : 0;
      if (what === 'report') { out(n4 ? 'Everything is there already. No change.' : 'It would write 4 rows.'); return 0; }
      await c.query('set koott.allow_write = on');
      return (await newLoad.undo(c, out)).length ? 1 : 2;
    } finally { await c.end(); }
  };
  // The way between hosted databases, which these servers on this Mac would not choose by themselves.
  const back = (o) => require('../../scripts/database-copy/back').run({ ...o, way: require('../../scripts/database-copy/backSend') });
  require('../../scripts/switch/night').run({ argv, env: process.env, out: (l) => process.send({ line: String(l) }), pieces: { newLoad: load, shown: async ({ out }) => { out(process.env.SITE_SHOWS === '1' ? 'MISSING: played' : 'The site shows therapists and posts.'); return Number(process.env.SITE_SHOWS || 0); }, ...(sender && { back }) }, times, at })
    .then((code) => { process.send({ code }, () => process.exit(code)); }, (err) => { process.send({ line: err.stack }, () => process.exit(9)); });
  return;
}

const pairs = require('./copyPair');
const { FULL, SMALL } = require('./madeUpProduction');
const standIns = require('./flowStandIns');
const { processes, running, koottSettings } = require('./bookingFlow');
const { TABLES } = require('../../scripts/database-copy/sides');
const newLoad = require('../../scripts/wix-backup/new-load');
const { startSender, killAll } = require('./aSender');

const { until, sleep } = pairs;
const PART = process.argv[2];
const proof = require('./ownRun').ownRun('koott-night', { ports: { old: 55601, fresh: 55602, rest: 55603, api: 55604, outside: 55605, nearby: 55606, tap: 55607, site: 55608, oldApp: 55609 } });
const { name: NAME, ports: PORTS, folder } = proof;
const nights = new Set();
let passed = 0;
let failed = 0;
const said = [];
let kills = 0;
function check(ok, what, detail) {
  if (ok) passed += 1; else failed += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${!ok && detail !== undefined ? `\n       ${String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(-3500)}` : ''}`);
  return ok;
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const secret = () => crypto.randomBytes(18).toString('hex');
const PRICE = 1200;
const day = (n) => new Date(Date.now() + 330 * 60000 + n * 864e5).toISOString().slice(0, 10);
const HOURS = ['8:00 AM', '9:00 AM', '10:00 AM', '11:00 AM', '12:00 PM', '1:00 PM', '2:00 PM', '3:00 PM', '4:00 PM', '5:00 PM'];

async function world({ size = SMALL } = {}) {
  const pair = await pairs.start({ name: NAME, ports: { old: PORTS.old, fresh: PORTS.fresh }, rest: PORTS.rest, size });
  const w = { ...pair };
  const { old } = w;
  const backWord = secret();
  const appWord = secret();
  const senderWord = secret();
  // The old program's own login. It may write every table, as the service key may.
  await old.query(`create role old_app login bypassrls password '${appWord}'`);
  await old.query('grant usage on schema public to old_app; grant all on all tables in schema public to old_app; grant usage on all sequences in schema public to old_app; grant pg_signal_backend, pg_create_subscription to postgres_like; grant set on parameter session_replication_role to postgres_like');
  // Before the evening staff put the double booking right, and settled what was open.
  await old.query("update public.sessions set status = 'cancelled' where id = $1", [require('./productionRows').id('sessions', 7)]);
  await old.query("update public.payments set status = 'failed' where status = 'pending'");
  const therapist = (await old.query("insert into public.psychologists (first_name, last_name, email, password_hash, designation) values ('Thara', 'Sample', 'thara@example.invalid', 'x', 'Counselling Psychologist') returning id")).rows[0].id;
  for (let i = 5; i < 29; i += 1) await old.query('insert into public.availability (psychologist_id, date, time_slots) values ($1, $2, $3)', [therapist, day(i), JSON.stringify(HOURS)]);

  const outside = await standIns.start({ dir: folder, ports: PORTS, databaseApi: w.api.url });
  const pay = outside.razorpay;
  const made = { storage: secret(), auth: secret(), jwt: secret(), listing: secret(), revalidate: secret(), google: secret(), code: '482915' };
  const guardPorts = ['old', 'fresh', 'rest', 'api', 'outside', 'nearby', 'tap', 'oldApp'].map((k) => PORTS[k]);
  const guardLog = path.join(folder, 'outside.log');
  const settings = koottSettings({ db: { DATABASE_URL: w.env.DATABASE_URL, DATABASE_API_URL: w.api.url, DATABASE_API_KEY: w.api.key }, razorpay: pay, certFile: outside.certFile, ports: PORTS, guardPorts, made });
  const koott = processes({ settings, ports: guardPorts, dir: folder, guardLog, name: 'night' });
  const nightEnv = {
    ...settings, ...w.env, LOCAL_SERVICE_HOSTS: `${NAME}-old-link,${NAME}-new-link`, BACK_LOGIN_URL: `postgresql://koott_back:${backWord}@${NAME}-new-link:5432/koott`, FLOW_LOG: guardLog,
    ...(PART === 'sender' && { SENDER_LOGIN_URL: w.env.OLD_DATABASE_URL.replace(/\/\/[^@]+@/, `//koott_sender:${senderWord}@`) }),
    STORAGE_MODE: 'both', AWS_ACCESS_KEY_ID: 'made-up', AWS_SECRET_ACCESS_KEY: 'made-up', AWS_SESSION_TOKEN: '', AWS_PROFILE: '', AWS_CONFIG_FILE: '/dev/null', AWS_SHARED_CREDENTIALS_FILE: '/dev/null', AWS_EC2_METADATA_DISABLED: 'true',
  };

  /** One command of the night, as a person types it: { code, text, moments, killed }. */
  function night(argv, { seen = null, env = {}, killAfter = null, quiet = 150e3 } = {}) {
    const p = fork(__filename, ['--night', JSON.stringify({ argv, seen, sender: PART === 'sender', times: { again: 300, quiet, arrive: 60e3 } })], { cwd: ROOT, env: { ...nightEnv, ...env }, execArgv: ['-r', path.join(ROOT, '__tests__/support/noDotenv.cjs'), '-r', path.join(__dirname, 'flowGuard.cjs')], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    nights.add(p);
    const r = { lines: [], moments: [], p };
    p.stderr.on('data', (d) => r.lines.push(`stderr: ${d}`));
    p.on('message', (m) => { if (m.line !== undefined) r.lines.push(m.line); if (m.moment) r.moments.push(m.moment); });
    const timer = killAfter === null ? null : setTimeout(() => p.kill('SIGKILL'), killAfter);
    r.done = new Promise((resolve) => { p.on('close', (code, signal) => { clearTimeout(timer); nights.delete(p); Object.assign(r, { code, killed: signal === 'SIGKILL', text: r.lines.join('\n') }); said.push(r.text); if (process.env.SHOW) console.log(`     $ night.js ${argv.join(' ')}${r.killed ? '   KILLED' : ''}\n${r.text.replace(/^/gm, '       | ')}`); resolve(r); }); });
    return r;
  }
  w.typed = (argv, more) => night(argv, more).done;
  w.night = night;

  // ── The old program ───────────────────────────────────────────────────────────────────────
  const tally = { sessions: 0, payments: 0, money: 0 };
  let app = null;
  let slot = 0;
  let people = 0;
  const pool = new Pool({ connectionString: `postgresql://old_app:${appWord}@127.0.0.1:${PORTS.old}/old`, max: 2 });
  pool.on('error', () => {});
  const person = async (db) => {
    people += 1;
    const user = (await db.query("insert into public.users (email, role) values ($1, 'client') returning id", [`night${people}@example.invalid`])).rows[0].id;
    const phone = `+1202555${String(1000 + people).slice(-4)}`;
    const id = (await db.query("insert into public.clients (user_id, first_name, last_name, phone_number) values ($1, $2, 'Sample', $3) returning id", [user, `Night${people}`, phone])).rows[0].id;
    return { id, user, email: `night${people}@example.invalid`, name: `Night${people} Sample`, phone, n: people };
  };
  const basic = { authorization: `Basic ${Buffer.from(`${pay.keys.id}:${pay.keys.secret}`).toString('base64')}` };
  /** An order as the old system makes it. */
  async function oldOrder({ status = 'pending', minutes = 1 } = {}) {
    slot += 1;
    const [date, time] = [day(30 + Math.floor(slot / 10)), `${String(8 + (slot % 10)).padStart(2, '0')}:00:00`];
    const client = await person(pool);
    const receipt = require('../../config/razorpay').generateTransactionId();
    const notes = { scheduledDate: date, scheduledTime: time, psychologistId: therapist, clientId: client.id, packageId: '', assessmentSessionId: '', assessmentType: '', sessionType: 'Individual Session' };
    const [, { id: order }] = await pay.answer('POST', new URL('https://api.razorpay.com/v1/orders'), basic, { amount: PRICE * 100, currency: 'INR', receipt, payment_capture: 1, notes });
    const { rows: [p] } = await pool.query(`insert into public.payments (client_id, psychologist_id, amount, currency, status, razorpay_order_id, razorpay_params, created_at) values ($1, $2, $3, 'INR', $4, $5, $6, now() - $7 * interval '1 minute') returning id`,
      [client.id, therapist, PRICE, status, order, JSON.stringify({ orderId: order, amount: PRICE * 100, currency: 'INR', receipt, notes }), minutes]);
    tally.payments += 1;
    return { client, order, date, time, row: p.id };
  }
  async function oldBooking() {
    const o = await oldOrder();
    const paid = pay.pay(o.order);
    const c = await pool.connect();
    try {
      await c.query('begin');
      const { rows: [s] } = await c.query("insert into public.sessions (client_id, psychologist_id, scheduled_date, scheduled_time, status, price, payment_id) values ($1, $2, $3, $4, 'booked', $5, $6) returning id", [o.client.id, therapist, o.date, o.time, PRICE, o.row]);
      await c.query("update public.payments set status = 'success', session_id = $2, provider_payment_id = $3, completed_at = now() where id = $1", [o.row, s.id, paid.id]);
      await c.query('commit');
    } catch (err) { await c.query('rollback').catch(() => {}); throw err; } finally { c.release(); }
    tally.sessions += 1; tally.money += PRICE;
  }
  w.oldApp = {
    url: `http://127.0.0.1:${PORTS.oldApp}`,
    async resume() {
      if (app) return;
      app = http.createServer((_q, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"status":"ok"}'); });
      await new Promise((r) => { app.listen(PORTS.oldApp, '127.0.0.1', r); });
    },
    async suspend() { if (!app) return; app.closeAllConnections(); await new Promise((r) => { app.close(r); }); app = null; },
    book: oldBooking, order: oldOrder,
  };
  /** Bookings one after the other until stop(); stop() says how many were taken and which failed. */
  w.arriving = (one) => {
    let on = true;
    const got = { taken: 0, failed: [] };
    const loop = (async () => { while (on) { try { await one(); got.taken += 1; } catch (err) { got.failed.push(err.message); } await sleep(250); } })();
    return { got, stop: async () => { on = false; await loop; return got; } };
  };

  // ── The new system ────────────────────────────────────────────────────────────────────────
  const hook = { raw: null };
  let place = 0;
  w.newSystem = {
    async start({ again = false } = {}) {
      // What only the new system has, and staff give there.
      if (!again) await w.fresh.query("update public.psychologists set individual_session_price = $2, is_active = true, shown_on_site = true, slug = 'thara-sample' where id = $1", [therapist, PRICE]);
      this.api = await koott.api(PORTS.api, {});
      await this.api.ready;
      this.worker = koott.start(['worker.js'], { LIVE_JOBS: 'on', PORT: '0' });
    },
    async stop() { for (const p of [this.worker, this.api]) if (p) { p.child.kill('SIGTERM'); const t = setTimeout(() => p.child.kill('SIGKILL'), 20000); await p.exit; clearTimeout(t); } this.api = null; this.worker = null; },
    async order() {
      const client = await person(w.fresh);
      place += 1;
      const token = require('jsonwebtoken').sign({ userId: client.user, role: 'client', iat_ms: Date.now(), jti: secret() }, made.jwt, { algorithm: 'HS256', expiresIn: '1h' });
      const body = { psychologistId: therapist, scheduledDate: day(5 + Math.floor((place - 1) / 10)), scheduledTime: `${String(8 + ((place - 1) % 10)).padStart(2, '0')}:00:00`, amount: PRICE, sessionType: 'Individual Session', sessionMode: 'video', sessionPlace: 'online', clientName: client.name, clientEmail: client.email, clientPhone: client.phone, clientTimeZone: 'Asia/Kolkata' };
      const res = await fetch(`http://127.0.0.1:${PORTS.api}/api/payment/create-order`, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', 'x-forwarded-for': `203.0.${Math.floor(client.n / 200)}.${10 + (client.n % 200)}`, origin: `http://localhost:${PORTS.site}`, authorization: `Bearer ${token}` } });
      const answer = await res.json().catch(() => null);
      if (res.status !== 200) throw new Error(`create-order ${res.status}: ${JSON.stringify(answer)}`);
      tally.payments += 1;
      return { order: answer.data.orderId };
    },
    async notice(o) { hook.raw = pay.webhook('payment.captured', { payment: o.pay }); return (await fetch(`http://127.0.0.1:${PORTS.api}/api/payment/webhook`, { method: 'POST', body: hook.raw.raw, headers: hook.raw.headers })).status; },
    async book() {
      const o = await this.order();
      o.pay = pay.pay(o.order);
      const status = await this.notice(o);
      if (status !== 200) throw new Error(`webhook ${status}`);
      tally.sessions += 1; tally.money += PRICE;
    },
  };
  w.pay = pay;
  w.tally = tally;
  w.therapist = therapist;

  // ── What was worked out ───────────────────────────────────────────────────────────────────
  const totals = async (c) => (await c.query("select (select count(*)::int from public.sessions) as sessions, (select count(*)::int from public.payments) as payments, (select coalesce(sum(amount), 0)::float8 from public.payments where status = 'success') as money")).rows[0];
  const base = await totals(old);
  w.expect = async (c, what, also = {}) => {
    const want = { sessions: base.sessions + tally.sessions + (also.sessions || 0), payments: base.payments + tally.payments + (also.payments || 0), money: base.money + tally.money + (also.money || 0) };
    const got = await totals(c);
    return check(same(got, want), `${what}: ${want.sessions} sessions, ${want.payments} payments, ${want.money} rupees paid, as worked out`, { got, want });
  };
  /** Both sides row by row, by a look that shares no code with the scripts. */
  w.sameRows = async (what) => {
    const out = [];
    for (const t of TABLES) {
      const { rows: cs } = await old.query("select column_name::text as c from information_schema.columns where table_schema = 'public' and table_name = $1", [t]);
      const cols = cs.map((x) => x.c).filter((x) => x !== 'password_hash');
      const read = async (c) => { await c.query("set timezone = 'UTC'"); return new Map((await c.query({ text: `select ${cols.map((x) => `"${x}"::text`).join(', ')} from public."${t}"`, rowMode: 'array' })).rows.map((r) => [r[cols.indexOf(cols.includes('id') ? 'id' : 'psychologist_id')], r.map((v) => (/^\d\d:\d\d$/.test(v || '') ? `${v}:00` : v)).join('\u0001')])); };
      const [a, b] = [await read(old), await read(w.fresh)];
      for (const id of new Set([...a.keys(), ...b.keys()])) if (a.get(id) !== b.get(id)) out.push(`${t} ${id}`);
    }
    return check(!out.length, `${what}: every row and value of ${TABLES.length} tables is the same on both sides`, out.slice(0, 20));
  };

  // ── What people do by hand ────────────────────────────────────────────────────────────────
  w.rights = async () => {
    await w.fresh.query('alter role koott_admin replication; grant execute on function pg_catalog.pg_replication_origin_progress(text, boolean) to koott_admin'); // as the RDS master user is expected to hold them
    await w.giveRights();
    const lines = [];
    const code = await require('../../scripts/database-copy/backRights').run({ argv: [], env: { ...nightEnv, ADMIN_DATABASE_URL: w.admin }, out: (l) => lines.push(l) });
    if (code) throw new Error(`backRights: ${lines.join('\n')}`);
  };
  w.copyRuns = async () => {
    const r = await w.copy(['start'], nightEnv);
    if (r.code) throw new Error(`copy start: ${r.text}`);
    await until('the first load', async () => (await w.copy(['status'], nightEnv)).code === 0, 180000, 500);
  };
  w.load = async () => {
    const c = await w.open(w.env.DATABASE_URL);
    try {
      await c.query("insert into public.internal_webhooks (name, url, secret) values ('listing_changed', $1, 'made-up') on conflict (name) do update set url = excluded.url", [`http://127.0.0.1:${PORTS.api}/api/internal/listing-changed`]);
      await c.query('begin');
      await c.query('set local koott.allow_write = on');
      await c.query(newLoad.KEPT);
      for (const id of [...(await c.query('select id from public.psychologists where email <> $1 order by id limit 3', ['thara@example.invalid'])).rows.map((r) => r.id)]) {
        await c.query(`with was as (select id, jsonb_build_object('description', description, 'updated_at', updated_at) as v from public.psychologists where id = $1), now as (update public.psychologists set description = 'Loaded text', updated_at = now() where id = $1 returning id, updated_at)
          insert into content_load.kept (table_name, row_id, how, was, is_now) select 'psychologists', was.id, 'changed', was.v, jsonb_build_object('description', 'Loaded text', 'updated_at', now.updated_at) from was, now`, [id]);
      }
      const { rows: [page] } = await c.query("insert into public.event_pages (slug, title, content, is_published) values ('loaded-page', 'Loaded page', '{}', true) returning id");
      await c.query("insert into content_load.kept (table_name, row_id, how, was, is_now) select 'event_pages', x.id, 'added', null, to_jsonb(x) from public.event_pages x where id = $1", [page.id]);
      await c.query('commit');
    } finally { await c.end(); }
  };
  let papers = 0;
  w.fileReport = (more = {}) => {
    papers += 1;
    const file = path.join(folder, `report-${papers}-copy.json`);
    fs.writeFileSync(file, JSON.stringify({ action: 'copy', from: 'supabase', to: 's3', stage: 'paused', clean: true, exit: 0, startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), equal: 12, productionRead: false, ...more }));
    return file;
  };
  /** A freshly made new database on the same server, for another switch. */
  w.anew = async () => {
    const { rows: [{ url }] } = await w.fresh.query("select current_setting('port') as url");
    if (!url) throw new Error('no server');
    await w.fresh.end().catch(() => {});
    const server = await w.open(w.superuser.fresh.replace(/\/koott$/, '/postgres'));
    await server.query('drop database koott with (force)');
    const lines = [];
    const good = (what, code) => { if (code) throw new Error(`${what}: ${lines.join('\n')}`); };
    const out = (l) => lines.push(l);
    const [, , adminWord, ownerWord, restWord] = w.secrets;
    good('bootstrap', await require('../../scripts/bootstrap-database').run({ env: { KOOTT_ENV: 'local', ADMIN_DATABASE_URL: w.admin.replace(/\/koott$/, '/postgres'), DB_NAME: 'koott', DB_OWNER_PASSWORD: ownerWord, DB_AUTHENTICATOR_PASSWORD: restWord }, out }));
    if (!adminWord) throw new Error('no admin');
    for (const s of ['rebuild', 'upgrade']) good(s, (await w.step(s, w.env.DATABASE_URL)).code);
    good('migrate', await require('../../scripts/migrate').run({ argv: [], connectionString: w.env.DATABASE_URL, out }));
    w.fresh = await w.open(w.superuser.fresh);
    require('./supabaseCopy').docker(['restart', '-t', '5', `${NAME}-rest`]);
    await until('PostgREST', async () => (await fetch(`${w.api.url}/users?limit=1`, { headers: { authorization: `Bearer ${w.api.key}` }, signal: AbortSignal.timeout(3000) })).ok);
    await w.rights();
  };
  w.end = async () => { await koott.stop(); await w.oldApp.suspend(); await pool.end().catch(() => {}); await outside.stop(); await w.close(); };
  // What a person does at Supabase: pastes the lines that old-side.js saved, with the login they are made for.
  w.keep = path.join(folder, 'old-side');
  const paste = async (block) => {
    const lines = [];
    const code = await require('../../scripts/switch/old-side').run({ argv: ['show', block, `--keep=${w.keep}`], env: nightEnv, out: (l) => lines.push(l) });
    if (code) throw new Error(lines.join('\n'));
    const c = await w.open(nightEnv.OLD_DATABASE_URL);
    try { await c.query(lines.join('\n')); } finally { await c.end(); }
  };
  w.back = async (argv) => { const lines = []; const code = await require('../../scripts/database-copy/back').run({ argv, env: nightEnv, out: (l) => lines.push(l) }); return { code, text: lines.join('\n') }; };
  w.shut = () => paste('close');
  w.unshut = () => paste('open');
  w.guardLog = guardLog;
  w.nightEnv = nightEnv;
  await w.rights();
  await w.oldApp.resume();
  await w.copyRuns();
  return w;
}

// ── One night ────────────────────────────────────────────────────────────────────────────────
const CEO = '--decided-by=ceo-and-founder';
const clock = (minutes = 0) => new Date(Date.now() - minutes * 60e3).toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour12: false, hour: '2-digit', minute: '2-digit' });
const words = (w) => ({
  'old-lines': [`--keep=${w.keep}`],
  'login-code': ['--template-approved-seen-by=AB', `--code-came-at=${clock()}`, '--code-seen-by=AB', '--phone-ends=47'],
  gates: [`--old-api=${w.oldApp.url}`], payments: ['--wait=1m'], files: () => [`--file-report=${w.fileReport()}`],
  tables: ['--razorpay-holds=5000', '--by=AB', '--yes=the-first-copy-ends-here'], programs: ['--programs=1'], open: [CEO, '--passwords-closed-by=AB', '--yes=open-for-everybody'],
  'again-look': ['--yes=the-old-system-did-not-start'], 'again-code': ['--template-approved-seen-by=AB', `--code-came-at=${clock()}`, '--code-seen-by=AB'], 'again-programs': ['--programs=1'], 'again-open': [CEO, '--yes=open-for-everybody'],
  'back-pause': ['--programs=1'], 'back-end': [CEO, '--render-looked-at-by=AB', '--yes=no-way-forward'],
});
const THERE = ['prepare', 'gates', 'login-code', 'old-lines', 'payments', 'close-old', 'times', 'stop-copy', 'compare', 'check', 'files', 'mark', 'content', 'rules', 'feed', 'counts', 'tables', 'programs', 'shown', 'open', 'jobs', 'list', 'remove-copy'];
const BACK = ['back-pause', 'back-payments', 'back-work', 'back-files', 'back-stop', 'back-stopped', 'back-close', 'back-end', 'back-remove', 'back-open-old', 'back-list'];
const AGAIN = ['again-look', 'again-feed', 'again-tables', 'again-code', 'again-programs', 'again-open', 'again-content'];
const lineOf = (w, step) => { const x = words(w)[step]; return [step, ...((typeof x === 'function' ? x() : x) || [])]; };

/** What the people do before a step. */
async function hands(w, step) {
  if (step === 'close-old') {
    await w.oldApp.suspend();
    const first = await w.typed(['close-old']);
    check(first.code === 1 && /Not closed yet, as expected\. Paste this\..*revoke .*SQL editor/s.test(first.text) && !/ONLY ONE|call the builder/.test(first.text), 'close-old before the block was pasted: not passed, and it says what to paste', first.text);
    await w.shut();
  }
  if (['content', 'again-content'].includes(step)) await w.load();
  if (['programs', 'again-programs'].includes(step)) await w.newSystem.start();
  if (step === 'back-stopped') await w.newSystem.stop();
  if (PART !== 'sender') return;
  if (step === 'gates') {
    const none = await w.typed(lineOf(w, 'gates'));
    check(none.code === 1 && /there is no login koott_sender.*RED: 11\./s.test(none.text) && !/RED[^\n]*: ([1-9]|10)\./.test(none.text), 'gates: without the login of the sender the eleventh is red, and only that', none.text);
    const lines = [];
    const code = await require('../../scripts/database-copy/senderLogin').run({ argv: [], env: w.nightEnv, out: (l) => lines.push(l) });
    check(code === 0, 'senderLogin.js makes it', lines.join('\n'));
  }
  const run = async () => { w.sender = startSender({ env: w.nightEnv }); await sleep(2500); };
  if (step === 'feed') {
    const none = await w.typed(['feed']);
    check(none.code === 1 && /NO SENDER RUNS|no sender has taken it up/.test(none.text), 'without the sender\'s task the step feed is not done', none.text);
    await run();
  }
  if (step === 'tables') {
    w.sender.kill();
    await w.sender.exited;
    const none = await until('it to be noticed', async () => { const r = await w.typed(lineOf(w, 'tables')); if (r.code === 0) throw new Error('OPENED WITHOUT A SENDER'); return r; }, 5000);
    check(none.code === 1 && /NO SENDER RUNS|First: feed/.test(none.text), 'the sender died: the tables are not given to the new system', none.text);
    await run();
  }
}
/** A step to its end. With `kill` it is killed at each of its moments first, one after the other. */
async function step(w, name, { kill = false, argv = lineOf(w, name), want = 0 } = {}) {
  let killed = 0;
  const seen = [];
  while (kill) {
    const r = await w.typed(argv, { seen });
    if (!r.killed) { if (r.code !== want) check(false, `${name}, after ${killed} kills`, r.text); return { ...r, killed }; }
    killed += 1;
    seen.push(r.moments.at(-1));
    if (killed > 60) throw new Error(`${name} never ends`);
    const look = await w.typed([]);
    if (look.code !== 0) check(false, `where we are, after ${name} was killed at ${r.moments.at(-1)}`, look.text);
  }
  const r = await w.typed(argv);
  if (r.code !== want) throw Object.assign(new Error(`${name}: exit code ${r.code}\n${r.text}`), { r });
  return { ...r, killed };
}
async function through(w, steps, opts = {}) {
  for (const s of steps) { await hands(w, s); const { killed } = await step(w, s, opts); kills += killed; if (opts.kill) console.log(`     ${s}: killed at each of its ${killed} moments, and finished after that`); }
}
const nextIs = async (w, what) => (await w.typed([])).text.includes(`NEXT: ${what}.`);
const lengths = async (w, from, to) => {
  const { rows } = await w.fresh.query('select step, extract(epoch from sum(ended_at - began_at))::float8 as s from production_upgrade.switch_steps where ended_at is not null group by step order by min(id)');
  const { rows: [{ s }] } = await w.fresh.query('select extract(epoch from (select max(ended_at) from production_upgrade.switch_steps where step = $2 and code = 0) - (select min(began_at) from production_upgrade.switch_steps where step = $1))::float8 as s', [from, to]);
  const names = rows.map((r) => r.step);
  return { whole: s, text: rows.slice(names.indexOf(from), names.indexOf(to) + 1).map((r) => `${r.step} ${r.s.toFixed(1)} s`).join(', ') };
};

/** The return, from the pause of the new system to the end of the feed: both sides closed, and equal. */
async function goingBack(w, say, come, k) {
  const waits = await w.newSystem.order(); // begun, and paid in the pause
  await sleep(500);
  await step(w, 'back-pause', k);
  const c = await come.stop();
  check(c.taken > 2 && c.failed.every((x) => /503/.test(x)), say(`D, ${c.taken} bookings came on the new system until its pause; ${c.failed.length} refused`), c.failed);
  // One whose order was taken and whose notice met the shut door is paid and not booked: found by the list.
  const open = await w.typed(['back-payments', '--wait=0m']);
  const many = /Open payments: (\d+)/.exec(open.text)?.[1];
  check(open.code === 1 && Number(many) >= 1, say(`D, ${many} payment(s) still open are named, and stop it`), open.text);
  await step(w, 'back-payments', { ...k, argv: ['back-payments', '--wait=0m', `--go-on-with-open=${many}`, '--finance-has-the-list=AB'] });
  w.pay.pay(waits.order);
  await through(w, BACK.slice(2, 7), k);
  await w.expect(w.old, say('D, the old side before the feed ends'));
  await w.expect(w.fresh, say('D, the new side'));
  check(!(await w.old.query("select 1 from public.psychologists where description = 'Loaded text' union all select 1 from public.event_pages where slug = 'loaded-page'")).rows.length, say('D, no text of the content load is left on the old side'));
  await through(w, ['back-end'], k);
  if (PART === 'sender') check(!(await w.old.query("select 1 from pg_roles where rolname = 'koott_sender'")).rowCount && /Looked up: the login koott_sender is gone/.test(said.join('\n')), say('D, the login of the sender is gone from the old side'));
}
/** `kill`: 'there' or 'back', the half whose steps are killed at every moment. `more`: another end, after back-end. */
async function round(w, n, { kill = null, more = null } = {}) {
  let k = { kill: kill === 'there' };
  const say = (t) => `round ${n}: ${t}`;
  await w.expect(w.old, say('A, the old system leads'));
  let come = w.arriving(w.oldApp.book);
  await through(w, ['prepare', 'gates', 'login-code', 'old-lines'], k);
  await until('a booking', () => come.got.taken > 2);
  // The old system closed one 25 minutes after it began; its client pays in the middle of the pause.
  const late = await w.oldApp.order({ status: 'failed', minutes: 25 });
  await until('the open ones to be done', async () => (await w.typed(lineOf(w, 'payments'))).code === 0, 90000);
  await w.oldApp.suspend(); // the program stops, and with it the bookings
  const b = await come.stop();
  check(b.taken > 2 && !b.failed.length, say(`${b.taken} bookings came until the old program stopped, none failed`), b.failed);
  await through(w, ['close-old', 'times', 'stop-copy', 'compare'], k);
  const no = await w.oldApp.book().then(() => null, (err) => err.message);
  check(/read-only|permission denied/.test(no || ''), say('the old side refuses a booking now'), no);
  await w.sameRows(say('B, after the comparison'));
  await w.expect(w.fresh, say('B, the new side'));
  await through(w, ['check', 'files', 'mark', 'content', 'rules', 'feed', 'counts'], k);
  w.pay.pay(late.order);
  await through(w, ['tables', 'programs', 'shown'], k);
  const shut = await w.newSystem.order().then(() => null, (err) => err.message);
  check(/503/.test(shut || ''), say('while bookings are shut the new system refuses one'), shut);
  await through(w, ['open'], k);
  const pause = await lengths(w, 'close-old', 'open');
  if (!kill) check(pause.whole < 600, say(`nobody could book for ${pause.whole.toFixed(0)} s: ${pause.text}`));
  const opened = Date.now();
  await until('the first booking', () => w.newSystem.book().then(() => true), 20000);
  check(Date.now() - opened < 10000, say(`a booking is refused for ${Math.round((Date.now() - opened) / 1000)} s after the opening, and then no more: by itself`));
  come = w.arriving(() => w.newSystem.book());
  await until('bookings on the new system', () => { if (come.got.taken > 2) return true; throw new Error([...new Set(come.got.failed)].join(' | ')); });
  await step(w, 'jobs', k);
  const list = await w.typed(['list']);
  check(list.code === 1 && list.text.includes(late.row), say('C, the payment made in the pause stands on the list for staff'), list.text);
  await step(w, 'list', { ...k, argv: ['list', '--staff-has-the-list=AB'] });
  await step(w, 'remove-copy', k);
  const gone = (await w.old.query("select (select count(*)::int from pg_replication_slots) as slots, (select count(*)::int from pg_publication) as publications")).rows[0];
  check(same(gone, { slots: 0, publications: 0 }), say('C, the first copy is away though the old side is closed: no list there grows any more'), gone);
  const done = await w.typed([]);
  check(done.code === 0 && /The switch is done/.test(done.text), say('C, the switch is done'), done.text);

  if (kill === 'there') return;

  // ── And back ──
  k = { kill: kill === 'back' };
  await goingBack(w, say, come, k);
  if (more) { await more(say); return; }
  await through(w, ['back-remove'], k);
  const paste = await w.typed(['back-open-old']);
  check(paste.code === 1 && /still closed.*SQL editor/s.test(paste.text), say('back-open-old asks for the block that opens the old side'), paste.text);
  const branch = await w.typed([]);
  check(/Only when the old program does not start.*again-look/.test(branch.text), say('D, the look names the branch for an old program that does not start'), branch.text);
  await w.unshut();
  const asks = await w.typed(['back-open-old']);
  check(asks.code === 1 && /Render/.test(asks.text), say('the old database is open, and the step asks for the old program'), asks.text);
  await w.oldApp.resume();
  await step(w, 'back-open-old', k);
  const back = await lengths(w, 'back-pause', 'back-open-old');
  if (!kill) check(back.whole < 600, say(`on the way back nobody could book for ${back.whole.toFixed(0)} s: ${back.text}`));
  const staff = await w.typed(['back-list']);
  check(staff.code === 1 && / b +[1-9]/.test(staff.text), say('E, the payment made in the second pause stands on the list'), staff.text);
  await step(w, 'back-list', { ...k, argv: ['back-list', '--staff-has-the-list=AB'] });
  await w.oldApp.book();
  await w.expect(w.old, say('E, the old system leads and takes a booking'));
  const over = await w.typed(['prepare']);
  check(over.code === 1 && /not used any more|kept as it is/.test(over.text), say('E, this new database takes no second switch'), over.text);
  const { rows: stages } = await w.fresh.query('select stage from production_upgrade.switch_stage order by since');
  check(same(stages.map((s) => s.stage), ['before', 'paused', 'switched', 'paused_back', 'gone_back']), say('the stages, each once and in this order'), stages);
}

/** The switch until everybody can book. */
async function untilOpen(w) {
  await through(w, THERE.slice(0, THERE.indexOf('close-old')));
  await w.oldApp.suspend();
  await through(w, THERE.slice(THERE.indexOf('close-old'), THERE.indexOf('open') + 1));
}
/** back-payments with whatever is on its list. */
async function payAll(w) {
  const open = await w.typed(['back-payments', '--wait=0m']);
  const n = /Open payments: (\d+)/.exec(open.text)?.[1];
  await step(w, 'back-payments', { argv: ['back-payments', '--wait=0m', ...(n && n !== '0' ? [`--go-on-with-open=${n}`] : []), '--finance-has-the-list=AB'] });
}
/** After back-end: the old side is opened, its program starts, and the return is done. */
async function toOldSystem(w) {
  if (await nextIs(w, 'back-remove')) await through(w, ['back-remove']);
  await w.unshut();
  await w.oldApp.resume();
  await through(w, ['back-open-old']);
  await step(w, 'back-list', { argv: ['back-list', '--staff-has-the-list=AB'] });
  const done = await w.typed([]);
  check(done.code === 0 && /The return is done/.test(done.text), 'the return is done', done.text);
}

/** After a return that left a row behind the old program does not start: the new system opens without a way back, and returns once more. */
async function withoutFeed(w, id) {
  await through(w, ['again-look']);
  const argv = ['again-feed', '--no-way-back-any-more=AB'];
  const asks = await w.typed(argv);
  check(asks.code === 1 && /not the same on the old side/.test(asks.text) && /could go back only with those entered by hand/.test(asks.text), 'again-feed: no new way back can begin, and the word does not count before that is said', asks.text);
  await step(w, 'again-feed', { argv });
  const open = await w.typed(['again-tables']);
  check(open.code === 0 && /NO WAY BACK/.test(open.text) && open.text.includes(id), '  copy.js open goes on without one, and names what was missing there', open.text);
  await through(w, ['again-code', 'again-programs', 'again-open']);
  await until('the API to know', () => w.newSystem.book().then(() => true), 15000);
  check(/To the old system after all: .*back-pause/.test((await w.typed([])).text), '  the new system takes bookings, and the look names back-pause');
  await through(w, ['back-pause']);
  await payAll(w);
  await through(w, ['back-work', 'back-files', 'back-stop', 'back-stopped']);
  const left = await w.typed(['back-close', '--leave-the-feed=AB']);
  check(left.code === 1 && left.text.includes(id) && /DOES NOT HAVE/.test(left.text), '  back-close names every row the old system does not have', left.text);
  await step(w, 'back-close', { argv: ['back-close', '--leave-the-feed=AB'] });
  await through(w, ['back-end']);
}

const PARTS = {
  async round() {
    const w = await world();
    try {
      await round(w, 1);
      await w.anew();
      // The old program's own job closes what stayed open for 10 minutes; its clients' payments are on the list of the return.
      await w.old.query("update public.payments set status = 'failed' where status = 'pending'");
      await w.copyRuns();
      await round(w, 2);
      await end(w);
    } finally { await w.end(); }
  },
  async kills(kill = 'there') {
    const w = await world();
    try { await round(w, 1, { kill }); check(kills > 30, `${kills} kills in all`); await end(w); } finally { await w.end(); }
  },
  killsback: () => PARTS.kills('back'),
  /** After a return the old program does not start: the new system goes on, with a way back that works. Then it takes one. */
  async again() {
    const w = await world();
    try {
      await round(w, 1, { more: async (say) => {
        await through(w, AGAIN, { kill: true });
        let come = w.arriving(() => w.newSystem.book());
        await until('bookings on the new system', () => { if (come.got.taken > 2) return true; throw new Error([...new Set(come.got.failed)].join(' | ')); });
        const list = await w.typed(['again-list', '--staff-has-the-list=AB']);
        check(list.code === 0, say('F, the old program did not start: the new system took bookings again, and its list is done'), list.text);
        const say2 = (t) => say(`F, second return: ${t}`);
        await come.stop();
        await step(w, 'back-pause');
        const stay = await w.typed(['stay', CEO, '--programs=1', '--yes=open-for-everybody']);
        check(stay.code === 0, say2('begun, and stay leads forward again although an earlier return had ended'), stay.text);
        come = w.arriving(() => w.newSystem.book());
        await until('bookings on the new system once more', () => { if (come.got.taken > 2) return true; throw new Error([...new Set(come.got.failed)].join(' | ')); });
        await goingBack(w, say2, come, {});
        await w.sameRows(say2('after the end'));
        // Now the old system does take one, and then it stops for good.
        await w.unshut();
        await w.oldApp.resume();
        await w.oldApp.book();
        await w.oldApp.suspend();
        await w.shut();
        const no = await w.typed(lineOf(w, 'again-look'));
        check(no.code === 1 && /REFUSED FOR GOOD/.test(no.text), say2('the old system took one booking: the new one refuses for good'), no.text);
        const open = await w.copy(['open'], w.nightEnv);
        check(open.code !== 0 && /took writes since/.test(open.text), say2('  and so does copy.js open by itself'), open.text);
        await w.unshut();
        await w.expect(w.old, say2('that booking is in the old system, which leads'));
      } });
      await end(w);
    } finally { await w.end(); }
  },
  /** The slot of the feed is lost while a booking waits in it. `byHand`: somebody ends the feed with back.js. */
  async lost(byHand = false) {
    const w = await world();
    try {
      await untilOpen(w);
      await until('the API to know', () => w.newSystem.book().then(() => true), 15000);
      await step(w, 'jobs');
      await until('the feed', async () => (await w.back(['status'])).code === 0, 60000, 300);
      if (!byHand) { // the texts of koott.in are back on both sides before the loss, so the old side only lacks rows
        const c = await w.open(w.env.DATABASE_URL);
        try { await c.query('set koott.allow_write = on'); await newLoad.undo(c, () => {}); } finally { await c.end(); }
        await until('the texts to arrive', async () => (await w.back(['status'])).code === 0, 60000, 300);
      }
      await w.old.query('alter subscription koott_back disable');
      await until('it to let go', async () => !(await w.fresh.query("select 1 from pg_replication_slots where slot_name = 'koott_back' and active")).rowCount);
      await w.newSystem.book(); // only the new side has this one, for good
      const admin = await w.open(w.admin);
      await admin.query("select pg_drop_replication_slot('koott_back')");
      await admin.end();
      await through(w, ['back-pause']);
      const stay = await w.typed(['stay', CEO, '--programs=1', '--yes=open-for-everybody', '--no-way-back-any-more=AB']);
      check(stay.code === 1 && /no booking and no payment reaches the old system/.test(stay.text), 'stay with a lost feed: refused, and it says what that gives up, although the word stood there', stay.text);
      await payAll(w);
      await through(w, ['back-work', 'back-files', 'back-stop', 'back-stopped']);
      const first = await w.typed(['back-close', '--leave-the-feed=AB']);
      const { rows: [{ id }] } = await w.fresh.query('select id::text as id from public.sessions order by created_at desc limit 1');
      check(first.code === 1 && first.text.includes(id) && /DOES NOT HAVE/.test(first.text), 'back-close: the booking that is lost for the old system is named, and the word does not count before that', first.text);
      const go = await w.typed(['back-close', '--leave-the-feed=AB']);
      check(go.code === 0 && /KEEP THIS LIST/.test(go.text), '  said once more it leaves them behind', go.text);
      if (byHand) {
        const end = await w.back(['end', '--going-back', '--leave']);
        check(end.code === 0, 'somebody ends the feed by hand', end.text);
        check(await nextIs(w, 'back-end'), '  and night.js goes on with its own step');
      }
      await through(w, ['back-end']);
      const look = await w.typed([]);
      let lacks = 1;
      if (byHand) {
        check(/NEXT: back-remove/.test(look.text) && !/again-look/.test(look.text), 'rows are different there too: the way forward is not offered any more', look.text);
        const no = await w.typed(lineOf(w, 'again-look'));
        check(no.code === 1 && /REFUSED FOR GOOD/.test(no.text), '  and refused', no.text);
      } else {
        check(/NEXT: back-remove/.test(look.text) && /again-look/.test(look.text), 'the old side only lacks rows, so the way forward is still offered', look.text);
        await withoutFeed(w, id);
        lacks = 2;
      }
      await toOldSystem(w);
      await w.expect(w.old, 'the old system leads, without what was named', { sessions: -lacks, payments: -lacks, money: -lacks * PRICE });
      await w.expect(w.fresh, '  which the new database keeps');
      await end(w);
    } finally { await w.end(); }
  },
  byhand: () => PARTS.lost(true),
  async down() {
    const w = await world();
    try {
      await through(w, THERE.slice(0, THERE.indexOf('close-old')));
      await w.oldApp.suspend();
      await through(w, THERE.slice(THERE.indexOf('close-old'), THERE.indexOf('open')));
      // Somebody opens the bookings by hand, without the step open.
      const lines = [];
      const door = await require('../../scripts/switch/doors').run({ argv: ['bookings', 'open'], env: w.nightEnv, out: (l) => lines.push(l) });
      check(door === 0, 'the bookings are opened by hand, before the step open', lines.join('\n'));
      const says = await w.typed([]);
      const doors = require('../../scripts/switch/doors');
      await doors.run({ argv: ['bookings', 'shut'], env: w.nightEnv, out: () => {} });
      check(/not by the step open.*doors\.js bookings shut/.test(says.text) && await nextIs(w, 'open'), '  the look says how to come back to the step open, and it is next then', says.text);
      await doors.run({ argv: ['bookings', 'open'], env: w.nightEnv, out: () => {} });
      const back = await w.typed(['go-back', CEO, '--yes=back-to-the-old-system']);
      check(back.code === 1 && /night\.js back-pause/.test(back.text), '  go-back refuses and names back-pause', back.text);
      await until('the API to know', () => w.newSystem.book().then(() => true), 15000);
      await until('the feed', async () => (await w.back(['status'])).code === 0, 60000, 300);
      await w.newSystem.stop();
      const one = await w.typed(['back-pause', '--programs=1'], { quiet: 5000 });
      check(one.code === 1 && /--programs=0 when none runs at all/.test(one.text), 'no program runs any more: back-pause with a number is not done, and says what to type', one.text);
      const away = { OLD_DATABASE_URL: w.nightEnv.OLD_DATABASE_URL.replace(/(@[^/?]+)\/[^/?]+/, '$1/not_there') };
      const none = await w.typed(['back-pause', '--programs=0'], { env: away });
      check(none.code === 0, '  with 0 it is, even while the old database cannot be reached', none.text);
      const where = await w.typed([], { env: away });
      check(where.code === 2 && /NEXT: back-payments/.test(where.text), '  and the look names the next step', where.text);
      const look = await w.typed([]);
      const stay = await w.typed(['stay', CEO, '--programs=1', '--yes=open-for-everybody']);
      check(!/night\.js stay|step stay/.test(look.text) && stay.code === 1 && /never opened by the step open.*night\.js back-payments/.test(stay.text), 'the step open never opened it: stay is not offered, refuses, and names the return', `${look.text}\n${stay.text}`);
      check(/Do NOT open the new system by hand/.test(where.text), '  and without the old database nobody is told to open it by hand', where.text);
      await payAll(w);
      await through(w, ['back-work', 'back-files']);
      await w.fresh.query("insert into public.unknown_payments (razorpay_payment_id, razorpay_order_id) values ('pay_madeup0late1', 'order_madeup0late1')");
      const left = await w.typed(['back-stop']);
      check(left.code === 1 && /pay_madeup0late1/.test(left.text) && /--staff-has-the-list=AB/.test(left.text), 'back-stop: what the jobs left after the looks is named', left.text);
      await step(w, 'back-stop', { argv: ['back-stop', '--staff-has-the-list=AB'] });
      await through(w, ['back-stopped', 'back-close', 'back-end', 'back-remove']);
      await w.unshut();
      const dead = await w.typed(['back-open-old']);
      check(dead.code === 1 && /again-look/.test(dead.text), 'the old program does not start: the branch is named after the failure too', dead.text);
      await w.shut();
      await through(w, ['again-look']);
      const over = await w.typed(['back-open-old']);
      check(over.code === 1 && /still closed.*SQL editor/s.test(over.text), 'after again-look the old system can be opened after all', over.text);
      await through(w, ['again-look', 'again-feed']);
      const no = await w.typed(['back-open-old']);
      check(no.code === 1 && /night\.js back-pause/.test(no.text), 'once the new way back has begun it goes by back-pause', no.text);
      await step(w, 'back-pause', { argv: ['back-pause', '--programs=0'] });
      await payAll(w);
      await through(w, ['back-work', 'back-files', 'back-stop', 'back-stopped', 'back-close', 'back-end']);
      await toOldSystem(w);
      await w.expect(w.old, 'the old system leads, with every booking');
      await end(w);
    } finally { await w.end(); }
  },
  async late() {
    const w = await world();
    try {
      await round(w, 1, { more: async (say) => {
        await through(w, AGAIN.slice(0, AGAIN.indexOf('again-open')));
        await w.unshut();
        await w.oldApp.book();
        await w.shut();
        const { rows: [{ id }] } = await w.old.query('select id::text as id from public.sessions order by created_at desc limit 1');
        const no = await w.typed(lineOf(w, 'again-open'));
        const { rows: [is] } = await w.fresh.query('select bookings from public.switch_doors');
        check(no.code === 1 && no.text.includes(id) && is.bookings === 'shut', say('F, the old side took a booking before again-open: it is named, and nothing opens'), no.text);
        check(/night\.js back-pause/.test(no.text), say('  and the way to the old system is named'), no.text);
        await through(w, ['back-pause']);
        await payAll(w);
        await through(w, ['back-work', 'back-files', 'back-stop', 'back-stopped']);
        const ask = await w.typed(['back-close']);
        check(ask.code === 1 && ask.text.includes(id) && /only there/.test(ask.text), say('F, back-close names it once more'), ask.text);
        // The tables are closed now, so copy.js open has the word on this second opening.
        await w.newSystem.start({ again: true });
        const stay = (...more) => w.typed(['stay', CEO, '--programs=1', '--yes=open-for-everybody', ...more]);
        const refused = await stay();
        const line = refused.text.split('\n').findLast((l) => /night\.js stay .*--looked-at=/.test(l)) || '';
        const n = /--looked-at=(\d+) --by=AB/.exec(line)?.[1];
        const shutStill = async () => { const { rows: [d] } = await w.fresh.query("select bookings, (select stage from production_upgrade.switch_stage order by since desc limit 1) as stage, (select count(*)::int from pg_trigger where tgname = 'copy_refuses_writes' and tgenabled = 'O') as closed from public.switch_doors"); return d.bookings === 'shut' && d.stage === 'paused_back' && d.closed > 0; };
        check(refused.code === 1 && /open did not finish: .*written or deleted by the old system/.test(refused.text) && refused.text.includes(id) && Number(n) > 0 && await shutStill(), say(`F, stay shows the refusal of copy.js open, with the row and the line to type (${n} rows); nothing opened, and the stage is as before`), refused.text);
        const other = await stay('--looked-at=0', '--by=AB');
        check(other.code === 1 && await shutStill(), say('  another number than was named opens nothing'), other.text);
        const go = await stay(`--looked-at=${n}`, '--by=AB');
        check(go.code === 0 && /Opened although .*Enter now what is missing here/.test(go.text) && go.text.includes(id), say('  with the words it opens, and says what to enter'), go.text);
        await until('the API to know', () => w.newSystem.book().then(() => true), 15000);
        await through(w, ['back-pause']);
        await payAll(w);
        await through(w, ['back-work', 'back-files', 'back-stop', 'back-stopped']);
        const more = await w.typed(['back-close']);
        check(more.code === 1 && more.text.includes(id), say('F, the return begins anew, and back-close names it again'), more.text);
        await step(w, 'back-close', { argv: ['back-close', '--leave-the-feed=AB'] });
        await through(w, ['back-end']);
        check(!/again-look/.test((await w.typed([])).text), say('F, nobody knows who wrote it: the way forward is not offered any more'));
        const never = await w.typed(lineOf(w, 'again-look'));
        check(never.code === 1 && /REFUSED FOR GOOD/.test(never.text), say('  and refused'), never.text);
        await toOldSystem(w);
        await w.expect(w.old, say('F, the old system leads, with that booking'));
      } });
      await end(w);
    } finally { await w.end(); }
  },
  async sender() {
    const w = await world();
    try { await round(w, 1); await end(w); } finally { killAll(); await w.end(); }
  },
  async size() {
    const w = await world({ size: FULL });
    try { await round(w, 1); await end(w); } finally { await w.end(); }
  },
  async goback() {
    const w = await world();
    const go = ['go-back', CEO, '--yes=back-to-the-old-system', `--old-api=${w.oldApp.url}`];
    try {
      for (const [i, to] of ['payments', 'close-old', 'stop-copy', 'mark', 'content', 'rules', 'counts', 'programs'].entries()) {
        await w.oldApp.resume();
        await through(w, THERE.slice(0, THERE.indexOf(to) + 1));
        const last = to === 'programs';
        if (to === 'content') check((await w.copy(['compare'], w.nightEnv)).code === 1, 'a comparison after the load differs. The gates of the next night are green all the same');
        if (last) await w.newSystem.stop();
        const seen = [];
        let r;
        for (;;) { // each of its moments, and the old program still away
          r = await w.typed(go, { seen });
          if (!r.killed) break;
          seen.push(r.moments.at(-1));
          if (seen.length > 60) throw new Error('go-back never ends');
        }
        if (to !== 'payments') {
          check(r.code === 1 && /still closed.*SQL editor/s.test(r.text), `go-back after ${to}: it asks for the block that opens the old side`, r.text);
          await w.unshut();
          r = await w.typed(go);
          check(r.code === 1 && /Resume/.test(r.text), `go-back after ${to}: it asks for the old program`, r.text);
          await w.oldApp.resume();
          r = await w.typed(go);
        }
        check(r.code === 0, `go-back after ${to}: done, after ${seen.length} kills: ${seen.map((m) => m.replace('go-back:', '')).join(', ')}`, r.text);
        await w.oldApp.book();
        await w.expect(w.old, '  a booking is taken by the old system');
        const left = await w.old.query("select 1 from public.psychologists where description = 'Loaded text' union all select 1 from public.event_pages where slug = 'loaded-page'");
        check(!left.rows.length, '  and no text of the content load is on the old side');
        if (!last) {
          await until('the copy', async () => (await w.copy(['status'])).code === 0, 60000, 300);
          await w.expect(w.fresh, '  the first copy brings it to the new side');
          check(await nextIs(w, 'prepare'), '  the night begins again with prepare');
        } else {
          const over = await w.typed(['prepare']);
          check(over.code === 1 && /freshly made database/.test(over.text), '  the first copy ended with the step tables: this database takes no second try', over.text);
        }
        if (i === 0) check((await w.typed(go)).code === 0, '  and typed once more it changes nothing');
      }
    } finally { await w.end(); }
  },
  async refusals() {
    const w = await world();
    const no = async (what, argv, code, pattern, more) => { const r = await w.typed(argv, more); return check(r.code === code && pattern.test(r.text), what, r.text); };
    try {
      const notes = async () => (await w.fresh.query("select to_regclass('production_upgrade.switch_steps') is not null as yes")).rows[0].yes;
      await no('without a word: where we are, and what is next', [], 0, /NEXT: prepare\./);
      check(!(await notes()), '  and it writes nothing');
      await no('a step nobody knows', ['close'], 1, /There is no step close/);
      await no('a word nobody knows', ['prepare', '--force'], 1, /unknown argument --force/);
      await no('without the return feed\'s login', ['prepare'], 2, /BACK_LOGIN_URL/, { env: { BACK_LOGIN_URL: '' } });
      await no('production without its word', ['prepare'], 2, /production/, { env: { KOOTT_ENV: 'production' } });
      await no('the two databases the wrong way round', [], 2, /not the new database/, { env: { DATABASE_URL: w.env.OLD_DATABASE_URL, OLD_DATABASE_URL: w.env.DATABASE_URL } });
      for (const s of ['close-old', 'tables', 'open', 'jobs']) await no(`${s}, before its turn`, lineOf(w, s), 1, /it is not its turn\. First: prepare/);
      await no('a return, before the opening', lineOf(w, 'back-pause'), 1, /not opened yet/);
      await no('the end of a return that did not begin', lineOf(w, 'back-end'), 1, /no return has begun/);
      await no('stay, without a return', ['stay', CEO, '--programs=1', '--yes=open-for-everybody'], 1, /no return has begun/);
      check(!(await notes()), '  and none of these wrote anything');
      // The doors' row was made on a quiet day, and a job worked since (doors.js, MAKE THE ROW EARLY).
      await w.fresh.query("insert into public.switch_doors default values on conflict do nothing");
      await w.fresh.query("update public.switch_doors set first_job_at = now() - interval '2 days', first_job = 'listing-refresh'");
      await step(w, 'prepare');
      check(!(await w.fresh.query('select first_job_at as at from public.switch_doors')).rows[0].at, 'a job of an earlier day does not count tonight');
      await w.fresh.query('alter role koott_back nologin');
      await no('gates, the login of the return feed is refused', lineOf(w, 'gates'), 1, /RED: 9\./);
      await w.fresh.query('alter role koott_back login');
      await no('gates without the old address', ['gates'], 1, /--old-api= is missing/);
      await no('gates, STORAGE_MODE not both', lineOf(w, 'gates'), 1, /RED: 7\./, { env: { STORAGE_MODE: 's3' } });
      // The copy of three days ago, with a comparison each day: [days ago, answer].
      const history = async (runs) => {
        await w.fresh.query("delete from production_upgrade.copy_notes where what like 'run %'");
        await w.fresh.query("update production_upgrade.copy_notes set at = clock_timestamp() - interval '3 days' where what = 'copy_started'");
        for (const [ago, answer] of runs) await w.fresh.query("insert into production_upgrade.copy_notes (what, at, details) values ('run ' || gen_random_uuid(), clock_timestamp() - $1::int * interval '1 day', $2)", [ago, JSON.stringify({ answer })]);
      };
      await history([[2, 'match'], [1, 'differ'], [1, 'match']]);
      await no('gates, a comparison since the start said differ, and was put right', lineOf(w, 'gates'), 1, /green: 2\..*NOT CLEAN since the copy started .* differ on .*RED: 3\./s);
      await history([[2, 'match']]);
      await no('gates, a day without a comparison', lineOf(w, 'gates'), 1, /green: 2\..*NOT CLEAN since the copy started .*No whole comparison that was finished on .*RED: 3\./s);
      await history([[2, 'match'], [1, 'could not compare']]);
      const red = await w.typed(lineOf(w, 'gates'));
      check(red.code === 1 && /RED: 3\./.test(red.text), 'gates, a day on which it only could not compare', red.text);
      // The way on that the refusal names, as it is typed.
      const lines = ['again --yes', 'fill-in', 'compare'].map((l) => l.split(' '));
      check(lines.every((l) => red.text.includes(`node scripts/database-copy/copy.js ${l.join(' ')}`)), '  and the refusal names the new copy and what comes after it, whole', red.text);
      const ran = [];
      for (const l of lines) {
        ran.push((await w.copy(l, w.nightEnv)).code);
        if (l[0] === 'again') await until('the new copy', async () => (await w.copy(['status'], w.nightEnv)).code === 0, 90000, 500);
      }
      const anew = await w.typed(lineOf(w, 'gates'));
      check(same(ran, [0, 0, 0]) && anew.code === 0 && /green: 3\./.test(anew.text) && /Clean on 1 day\(s\)/.test(anew.text), '  typed after prepare it works, and one clean day is enough', [ran, anew.text]);
      await w.fresh.query("delete from production_upgrade.copy_notes where what = 'copy_started'");
      const unknown = await w.copy(['history'], w.nightEnv);
      check(unknown.code === 0 && /is not known here.*first comparison/.test(unknown.text) && /NOT CLEAN since the first comparison/.test(unknown.text), '  without the note of the start history says so, and counts the days before the new copy too', unknown.text);
      await w.fresh.query("insert into production_upgrade.copy_notes (what, at, details) values ('copy_started', clock_timestamp(), '{}')");
      await w.fresh.query("update production_upgrade.switch_steps set ended_at = ended_at - interval '13 hours' where step = 'gates'"); // they are of another evening
      await history([[3, 'match'], [2, 'match'], [1, 'match']]);
      await no('gates, no fresh database beside', lineOf(w, 'gates'), 2, /RED, it could not be looked at: 5\./, { env: { FRESH_DATABASE_URL: '' } });
      const four = await step(w, 'gates');
      check(/green: 3\./.test(four.text) && /Clean on 4 day\(s\)/.test(four.text), 'gates: four clean days with that of tonight are said, and no number is asked for', four.text);
      await no('payments, before a login code came', lineOf(w, 'payments'), 1, /First: login-code/);
      await no('login-code, of 13 hours ago', ['login-code', '--template-approved-seen-by=AB', `--code-came-at=${clock(13 * 60)}`, '--code-seen-by=AB'], 1, /is not tonight/);
      await no('login-code, nobody saw the approval', ['login-code', `--code-came-at=${clock()}`, '--code-seen-by=AB'], 1, /--template-approved-seen-by= is missing/);
      await no('login-code, a whole number, which is not repeated', [...lineOf(w, 'login-code').slice(0, -1), '--phone-ends=2025550147'], 1, /^(?![\s\S]*2025550147)[\s\S]*--phone-ends= has not the form/);
      await no('login-code, codes switched off', lineOf(w, 'login-code'), 1, /WHATSAPP_SEND_OTP is off/, { env: { WHATSAPP_SEND_OTP: 'off' } });
      await step(w, 'login-code');
      await no('payments, before the lines are saved', lineOf(w, 'payments'), 1, /First: old-lines/);
      await step(w, 'old-lines');
      const open = await w.oldApp.order({ minutes: 90 });
      await no('payments, one open', lineOf(w, 'payments'), 1, /settle each in the old system/);
      await w.old.query("update public.payments set status = 'failed' where id = $1", [open.row]);
      await step(w, 'payments');
      await no('close-old while the old program answers', lineOf(w, 'close-old'), 1, /still answers/);
      await w.oldApp.suspend();
      const odd = http.createServer((_q, res) => { res.writeHead(502); res.end('bad gateway'); });
      await new Promise((r) => { odd.listen(PORTS.oldApp, '127.0.0.1', r); });
      await no('close-old when nobody can say whether it is stopped', lineOf(w, 'close-old'), 2, /CANNOT TELL whether the old program is stopped/);
      odd.closeAllConnections(); await new Promise((r) => { odd.close(r); });
      await w.shut();
      // Two people, the same step, at the same moment.
      const both = await Promise.all([w.typed(lineOf(w, 'close-old')), w.typed(lineOf(w, 'close-old'))]);
      check(same(both.map((r) => r.code).sort(), [0, 0]) || (same(both.map((r) => r.code).sort(), [0, 1]) && both.some((r) => /somebody else runs/.test(r.text))), 'two people at one step: one does it, the other is told', both.map((r) => r.text));
      check((await w.fresh.query("select count(*)::int as n from production_upgrade.switch_steps where step = 'close-old' and code = 0")).rows[0].n === 1, '  and it was done once');
      const long = w.night(lineOf(w, 'times'));
      await until('it to begin', () => long.moments.length);
      const second = await w.typed(lineOf(w, 'times'));
      check([0, 1].includes(second.code) && (await long.done).code === 0, '  the same a little later', second.text);
      await step(w, 'stop-copy');
      await w.fresh.query("set session_replication_role = replica"); // past the gate, as damage would come
      await w.fresh.query("update public.clients set first_name = 'Changed' where id = (select id from public.clients order by id limit 1)");
      await no('compare, one value differs', ['compare'], 1, /differ/);
      await no('  the word alone opens nothing while it differs', ['compare', CEO], 1, /clients: 1 row\(s\) differ: .*\(first_name\)/);
      await w.fresh.query("update public.clients c set first_name = $1 where id = (select id from public.clients order by id limit 1)", [(await w.old.query('select first_name from public.clients order by id limit 1')).rows[0].first_name]);
      await w.fresh.query('set session_replication_role = origin');
      await no('compare, clean after the repair: it names what differed, and asks for the decision', ['compare'], 1, /match: .*ATTENTION: 2 WHOLE COMPARISON.*clients: 1 row\(s\) differ: .*\(first_name\).*--decided-by=ceo-and-founder/s);
      const hand = await w.copy(['compare'], w.nightEnv);
      check(hand.code === 0 && await nextIs(w, 'compare'), '  a clean comparison made by hand does not lead round that', hand.text);
      await step(w, 'compare', { argv: ['compare', CEO] });
      check(await nextIs(w, 'check'), '  with the word of the CEO and founder it goes on');
      // Another one by hand after the step, and repaired before anybody looks.
      const name = async (to) => { await w.fresh.query('set session_replication_role = replica'); await w.fresh.query('update public.clients set first_name = $1 where id = (select id from public.clients order by id limit 1)', [to]); await w.fresh.query('set session_replication_role = origin'); };
      await name('Changed');
      const byHand = [(await w.copy(['compare'], w.nightEnv)).code];
      await name((await w.old.query('select first_name from public.clients order by id limit 1')).rows[0].first_name);
      byHand.push((await w.copy(['compare'], w.nightEnv)).code);
      check(same(byHand, [1, 0]) && await nextIs(w, 'compare'), 'one made by hand after the step differed, and was repaired: the step is the next one again', byHand);
      await no('  the word of before does not count for it', ['compare', CEO], 1, /ATTENTION: 3 WHOLE COMPARISON.*counts only for what this step has said before/s);
      await step(w, 'compare', { argv: ['compare', CEO] });
      await through(w, ['check']);
      for (const [what, more] of [['not clean', { clean: false }], ['begun before the pause', { startedAt: '2026-01-01T00:00:00Z' }], ['the wrong way', { from: 's3', to: 'supabase' }]]) await no(`files, a report that is ${what}`, ['files', `--file-report=${w.fileReport(more)}`], 1, /does not count/);
      await no('files, no such report', ['files', `--file-report=${folder}/report-none.json`], 1, /There is no report/);
      await through(w, ['files', 'mark']);
      await no('content, not loaded', ['content'], 1, /The load is not finished/);
      // Somebody opens the old side behind everybody's back.
      await w.unshut();
      await no('the old side was opened by hand after the mark: nothing leads forward', [], 0, /STOP: the step close-old does not hold any more.*NEXT: go-back/s);
      await no('  and content is refused', ['content'], 1, /Nothing leads forward/);
      await w.shut();
      await hands(w, 'content');
      // AWS compares by itself at 03:30: after the load both sides differ, and only by that.
      const byItself = await w.copy(['compare'], w.nightEnv);
      check(byItself.code === 1 && /only in the tables that the content load of switch night wrote: event_pages, psychologists\./.test(byItself.text), 'a comparison after the content load differs only by the load, and says so', byItself.text);
      check(await nextIs(w, 'content'), '  and the night goes on');
      await step(w, 'content');
      await step(w, 'rules');
      await no('feed is next, tables is refused', lineOf(w, 'tables'), 1, /First: feed/);
      await step(w, 'feed');
      const pending = (await w.old.query('select id from public.payments where razorpay_order_id is not null limit 1')).rows[0].id;
      const setTo = async (s) => { await w.fresh.query('set session_replication_role = replica'); const was = (await w.fresh.query('select status from public.payments where id = $1', [pending])).rows[0].status; await w.fresh.query('update public.payments set status = $2 where id = $1', [pending, s]); await w.fresh.query('set session_replication_role = origin'); return was; };
      const was = await setTo('pending');
      await no('counts, a payment is open', ['counts'], 1, /STOP: the first number must be 0/);
      await setTo(was);
      await step(w, 'counts');
      await no('tables, without what Razorpay holds', ['tables', '--yes=the-first-copy-ends-here'], 1, /Say either/);
      await no('tables without its word', ['tables'], 1, /--yes= is missing/);
      await no('tables with the word of another step', ['tables', '--yes=open-for-everybody'], 1, /not the one of this step/);
      await w.fresh.query('alter role koott_back nologin');
      await w.fresh.query("select pg_terminate_backend(active_pid) from pg_replication_slots where slot_name = 'koott_back' and active");
      const cut = await w.typed(lineOf(w, 'tables'));
      check(cut.code === 1 && !/^DONE/m.test(cut.text), 'tables, while the return feed does not run', cut.text);
      await w.fresh.query('alter role koott_back login');
      await until('the feed', async () => { const r = await w.typed([]); return /NEXT: (tables|feed)\./.test(r.text) && (await w.fresh.query("select active from pg_replication_slots where slot_name = 'koott_back'")).rows[0]?.active; }, 60000, 1000);
      const stage = (await w.fresh.query('select stage from production_upgrade.switch_stage order by since desc limit 1')).rows[0].stage;
      check(stage === 'paused', '  and the stage says that the switch has not happened', stage);
      // Another one is in the middle of its work from here until after the opening.
      const slow = spawn(process.execPath, ['-r', path.join(ROOT, '__tests__/support/noDotenv.cjs'), path.join(ROOT, 'scripts/database-copy/copy.js'), 'compare'], { cwd: ROOT, env: w.nightEnv, stdio: ['ignore', 'pipe', 'pipe'] });
      proof.atEnd(() => slow.kill('SIGKILL'));
      const ended = new Promise((r) => { slow.on('close', r); });
      const isInside = async () => (await w.fresh.query("select 1 from production_upgrade.copy_notes where details->>'reason' = 'it was interrupted'")).rowCount;
      check(!(await isInside()), 'no comparison was cut off before');
      await until('the comparison to begin', isInside, 20000, 5);
      slow.kill('SIGSTOP');
      check(Boolean(await isInside()) && await nextIs(w, 'tables'), 'a comparison runs: the look goes on');
      await through(w, ['tables', 'programs']);
      await no('shown, a list is missing on the site', ['shown'], 1, /MISSING: played.*refresh.*go-back/s, { env: { SITE_SHOWS: '1' } });
      await no('  and open waits for it', lineOf(w, 'open'), 1, /First: shown/);
      await step(w, 'shown');
      await no('open looks at the site itself', lineOf(w, 'open'), 2, /Nobody knows what the site shows/, { env: { SITE_SHOWS: '2' } });
      await no('open without the word for the passwords', ['open', CEO, '--yes=open-for-everybody'], 1, /--passwords-closed-by= is missing/);
      await w.fresh.query("update public.payments set status = 'pending' where id = $1", [pending]);
      await no('open, a payment is open again', lineOf(w, 'open'), 1, /STOP: the first number must be 0/);
      await w.fresh.query('update public.payments set status = $2 where id = $1', [pending, was]);
      await w.fresh.query("update production_upgrade.switch_steps set said = said || jsonb_build_object('codeCame', now() - interval '13 hours') where step = 'login-code'");
      await no('open, the login code is of another night', lineOf(w, 'open'), 1, /NOT READY: the login code that was seen is not from tonight/);
      await no('open, decided by the stand-in', ['open', '--decided-by=stand-in', '--passwords-closed-by=AB', '--yes=open-for-everybody'], 1, /--decided-by= has not the form/);
      await step(w, 'login-code');
      check(await nextIs(w, 'open'), '  and a code seen again changes nothing of the order');
      // Somebody opens the old side, and it takes a booking.
      await w.unshut(); await w.oldApp.book(); await w.shut();
      const { rows: [wrote] } = await w.old.query('select s.id::text as id, s.payment_id::text as payment, s.client_id::text as client, c.user_id::text as "user" from public.sessions s join public.clients c on c.id = s.client_id order by s.created_at desc limit 1');
      const late = await w.typed(lineOf(w, 'open'));
      check(late.code === 1 && late.text.includes(wrote.id) && /night\.js go-back/.test(late.text), 'open, the old side took a booking after the comparison: named, nothing opens, and go-back is the way', late.text);
      await w.old.query('begin; set local transaction read write');
      await w.old.query('update public.payments set session_id = null where id = $1', [wrote.payment]);
      for (const [t, id] of [['sessions', wrote.id], ['payments', wrote.payment], ['clients', wrote.client], ['users', wrote.user]]) await w.old.query(`delete from public.${t} where id = $1`, [id]);
      await w.old.query('commit');
      await step(w, 'open');
      const inside = await isInside();
      slow.kill('SIGCONT');
      check(Boolean(inside) && [0, 1, 2].includes(await ended) && await nextIs(w, 'jobs'), '  copy.js open and the step open were done while it ran, and its end changes nothing');
      await no('go-back, after the opening', ['go-back', CEO, '--yes=back-to-the-old-system'], 1, /bookings were open to everybody.*back-pause/s);
      await no('open once more: done already', lineOf(w, 'open'), 0, /was done at .* still holds/);
      await through(w, ['jobs', 'back-pause']);
      await no('a step forward, while a return has begun', ['list'], 1, /a return has begun/);
      await w.newSystem.book().then(() => check(false, 'no booking in the pause'), () => check(true, 'no booking in the pause'));
      const stay = await step(w, 'stay', { kill: true, argv: ['stay', CEO, '--programs=1', '--yes=open-for-everybody'] });
      check(stay.code === 0, `stay, killed at each of its ${stay.killed} moments: the new system goes on`, stay.text);
      await until('the API to know', () => w.newSystem.book().then(() => true), 15000); // it asks every 2 seconds
      check(await nextIs(w, 'list'), '  a booking is taken, and the switch goes on where it was');
      // The old database is away during a return.
      await through(w, ['back-pause']);
      const away = { OLD_DATABASE_URL: w.nightEnv.OLD_DATABASE_URL.replace(/(@[^/?]+)\/[^/?]+/, '$1/not_there') };
      const goOn = ['stay', CEO, '--programs=1', '--yes=open-for-everybody'];
      const gone = await w.typed(goOn, { env: away });
      check(gone.code === 2 && !/Not back after all/.test(gone.text) && /stays paused/.test(gone.text) && /doors\.js bookings open .*doors\.js jobs open/.test(gone.text), 'stay while the old database is away: refused, not offered again, and how it is opened by hand', gone.text);
      for (const door of ['bookings', 'jobs']) await require('../../scripts/switch/doors').run({ argv: [door, 'open'], env: w.nightEnv, out: () => {} });
      await until('the API to know', () => w.newSystem.book().then(() => true), 15000);
      const known = await w.typed(goOn);
      check(known.code === 0 && await nextIs(w, 'list'), '  opened by hand it takes a booking, and stay looks at the rest once the old database answers', known.text);
      await end(w);
    } finally { await w.end(); }
  },
};
async function end(w) {
  const text = said.join('\n');
  check(![/@example\.invalid/, /\+1202555/, /Night\d/, /Loaded text/].some((p) => p.test(text)) && !w.secrets.some((s) => text.includes(s)), `${said.length} outputs hold no password and nothing a row says`);
}

const started = Date.now();
if (!Object.hasOwn(PARTS, PART || '')) { console.error(`Usage: node deploy/local-aws/proveNight.js ${Object.keys(PARTS).join(' | ')}`); process.exit(1); }
proof.atEnd(() => { killAll(); nights.forEach((p) => p.kill('SIGKILL')); running.forEach((p) => p.kill('SIGKILL')); pairs.remove(NAME); });
PARTS[PART]().catch((err) => check(false, `stopped: ${err.stack}`))
  .finally(() => { console.log(`${failed ? `${failed} FAILED, ` : 'All passed: '}${passed} checks in ${Math.round((Date.now() - started) / 1000)} s`); process.exit(failed ? 1 : 0); });
