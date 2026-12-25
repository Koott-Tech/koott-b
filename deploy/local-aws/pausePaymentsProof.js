#!/usr/bin/env node
/**
 * No payment of the switch's pause is lost (story 2.3, criterion 6): scripts/switch/payments.js, and what
 * koott-b's own jobs do after the opening with payments that were begun before it.
 *
 *   node deploy/local-aws/pausePaymentsProof.js        (about a minute)
 *
 * A Postgres 17 of its own with two databases: `koott`, production's structure upgraded and migrated, and
 * `koott_old`, production's structure as it is. koott-b's real API, jobs and command run as processes of
 * their own; Razorpay is the stand-in of flowStandIns.js, asked over HTTPS as the real one. Made-up people.
 *
 * An order of the old system is made as its code makes it (koott-backend, controllers/paymentController.js
 * createPaymentOrder: receipt, notes, amount), and its row holds only production's columns, as the copy
 * brings it: no hold, no transaction id. The old program itself does not run here.
 *
 * Exit 0: every check passed. Nothing is left on this Mac.
 */
const crypto = require('crypto');
const fs = require('fs');
const https = require('https');
const path = require('path');
const jwt = require('jsonwebtoken');
const { Client } = require('pg');
const stack = require('./stack');
const { ownRun } = require('./ownRun');
const standIns = require('./flowStandIns');
const { processes, running, koottSettings, startDatabase, until, sleep } = require('./bookingFlow');
const { loadProduction, readColumn } = require('../../scripts/production-upgrade/structure');
const { look } = require('../../scripts/switch/payments');
const { generateTransactionId } = require('../../config/razorpay');

const run = ownRun('koott-pause-payments', { plain: [55491, 55490], ports: { api: 55492, outside: 55493, nearby: 55494, tap: 55495, site: 55496 } });
run.plain.production = true;
const { ports } = run;
const PRICE = 1200;
const PACKAGE_PRICE = 3000;

let failed = 0;
const check = (ok, what, detail) => { if (!ok) failed += 1; console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${!ok && detail !== undefined ? `\n       ${(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 2500)}` : ''}`); };
const is = (got, want, what) => check(JSON.stringify(got) === JSON.stringify(want), what, got);
const DAY = new Date(Date.now() + 330 * 60000 + 5 * 864e5).toISOString().slice(0, 10);
const PAST = new Date(Date.now() + 330 * 60000 - 864e5).toISOString().slice(0, 10);
const at = (h) => `${String(h).padStart(2, '0')}:00:00`;

async function prove(open) {
  const db = await startDatabase('plain', run);
  const oldUrl = db.DATABASE_URL.replace(/\/koott$/, '/koott_old');
  const step = async (what, script, env) => { const said = []; if ((await require(script).run({ argv: [], env: { ...process.env, KOOTT_ENV: 'local', ...env }, Client, out: (l) => said.push(l) })) !== 0) throw new Error(`${what}: ${said.join(' ')}`); };
  await step('the old database', '../../scripts/bootstrap-database', { ...db, DB_NAME: 'koott_old' });
  await step('its structure', '../../scripts/production-upgrade/rebuild', { DATABASE_URL: oldUrl });
  const fresh = await open(db.DATABASE_URL);
  const old = await open(oldUrl);
  const q = async (sql, params) => (await fresh.query(sql, params)).rows;
  const one = async (sql, params) => (await q(sql, params))[0] || null;

  const world = await standIns.start({ dir: run.folder, ports, databaseApi: db.DATABASE_API_URL });
  const pay = world.razorpay;
  const secret = () => crypto.randomBytes(18).toString('hex');
  const made = { storage: secret(), auth: secret(), jwt: secret(), listing: secret(), revalidate: secret(), google: secret(), code: '482915' };
  const guardPorts = [run.plain.dbPort, run.plain.restPort, ports.api, ports.outside, ports.nearby, ports.tap];
  const guardLog = path.join(run.folder, 'outside.log');
  const koott = processes({ settings: { ...koottSettings({ db, razorpay: pay, certFile: world.certFile, ports, guardPorts, made }), OLD_DATABASE_URL: oldUrl }, ports: guardPorts, dir: run.folder, guardLog, name: 'pause' });
  const job = (name) => koott.once(['worker.js', '--run', name], { LIVE_JOBS: 'on' });
  const command = async (...args) => { const p = await koott.once(['scripts/switch/payments.js', ...args]); if (process.env.SHOW) console.log(p.text); return p; };
  try {
    // ── People ───────────────────────────────────────────────────────────────────────────────
    const therapist = (await one(`insert into psychologists (first_name, last_name, email, password_hash, designation, individual_session_price, is_active, shown_on_site, slug) values ('Thara', 'Sample', 'thara@example.invalid', 'x', 'Counselling Psychologist', $1, true, true, 'thara-sample') returning id`, [PRICE])).id;
    await q('insert into availability (psychologist_id, date, time_slots) values ($1, $2, $3)', [therapist, DAY, JSON.stringify(['8:00 AM', '9:00 AM', '10:00 AM', '11:00 AM', '12:00 PM', '1:00 PM', '2:00 PM', '3:00 PM', '4:00 PM', '5:00 PM', '6:00 PM', '7:00 PM'])]);
    const packageId = (await one("insert into packages (psychologist_id, name, package_type, session_count, price) values ($1, 'Three sessions', 'package_3', 3, $2) returning id", [therapist, PACKAGE_PRICE])).id;
    let people = 0;
    const person = async () => {
      people += 1;
      const user = (await one("insert into users (email, role) values ($1, 'client') returning id", [`client${people}@example.invalid`])).id;
      const id = (await one("insert into clients (user_id, first_name, last_name, phone_number) values ($1, $2, 'Sample', $3) returning id", [user, `Client${people}`, `+1202555${String(100 + people).padStart(4, '0')}`])).id;
      return { id, user, email: `client${people}@example.invalid`, name: `Client${people} Sample`, phone: `+1202555${String(100 + people).padStart(4, '0')}` };
    };

    // ── The old system's order, asked of Razorpay over HTTPS ─────────────────────────────────
    const razorpay = (method, target, body) => new Promise((resolve, reject) => {
      const raw = JSON.stringify(body);
      const req = https.request({ host: '127.0.0.1', port: ports.outside, servername: 'api.razorpay.com', ca: fs.readFileSync(world.certFile), method, path: target, agent: false, headers: { host: 'api.razorpay.com', 'content-type': 'application/json', 'content-length': Buffer.byteLength(raw), authorization: `Basic ${Buffer.from(`${pay.keys.id}:${pay.keys.secret}`).toString('base64')}` } }, (res) => { let t = ''; res.on('data', (d) => { t += d; }); res.on('end', () => resolve(JSON.parse(t))); });
      req.on('error', reject);
      req.end(raw);
    });
    /** `row: false`: the old system could not store it, so only Razorpay knows of it. */
    async function oldOrder(time, { date = DAY, amount = PRICE, pack = null, notes: more = {}, status = 'pending', row = true, minutes = 12 } = {}) {
      const client = await person();
      const receipt = generateTransactionId();
      const notes = { scheduledDate: date, psychologistId: therapist, clientId: client.id, packageId: pack || '', scheduledTime: time, assessmentSessionId: '', assessmentType: '', sessionType: pack ? 'Package Session' : 'Individual Session', clientName: client.name, clientEmail: client.email, ...more };
      const order = (await razorpay('POST', '/v1/orders', { amount: amount * 100, currency: 'INR', receipt, payment_capture: 1, notes })).id;
      if (row) {
        await q(`insert into payments (client_id, psychologist_id, package_id, amount, currency, status, razorpay_order_id, razorpay_params, created_at) values ($1, $2, $3, $4, 'INR', $5, $6, $7, now() - $8 * interval '1 minute')`,
          [client.id, therapist, pack, amount, status, order, JSON.stringify({ orderId: order, amount: amount * 100, currency: 'INR', receipt, notes }), minutes]);
      }
      return { client, order, time, date };
    }
    const paid = (o, change = {}) => { o.pay = Object.assign(pay.pay(o.order), change); return o; };
    /** What a payment led to. */
    const led = async (o) => {
      const p = await one('select * from payments where razorpay_order_id = $1', [o.order]);
      if (!p) return null;
      const n = async (sql) => Number((await one(`select count(*)::int as n from ${sql}`, [p.id])).n);
      return {
        payment: p.status, sessions: await n('sessions where payment_id = $1'), linked: Boolean(p.session_id), receipts: await n('receipts where payment_id = $1'),
        purchases: Number((await one('select count(*)::int as n from client_packages where client_id = $1', [o.client.id])).n),
        tasks: await n("tasks where auto_key = 'paid-nothing:' || $1::text"), requests: await n('refund_requests where payment_id = $1'), back: pay.refundsOf(o.pay?.id).reduce((s, r) => s + r.amount, 0) / 100,
      };
    };
    const BOOKED = { payment: 'success', sessions: 1, linked: true, receipts: 1, purchases: 0, tasks: 0, requests: 0, back: 0 };
    const NOTHING = { payment: 'pending', sessions: 0, linked: false, receipts: 0, purchases: 0, tasks: 0, requests: 0, back: 0 };
    /** Every table's rows, to see that nothing was written. */
    const everything = async (c) => {
      const { rows } = await c.query("select tablename as t from pg_tables where schemaname = 'public' order by 1");
      const out = {};
      for (const { t } of rows) [out[t]] = (await c.query(`select count(*) || ' ' || md5(coalesce(string_agg(x::text, '' order by x::text), '')) as h from public."${t}" x`)).rows.map((r) => r.h);
      return out;
    };

    // ── Before the pause ─────────────────────────────────────────────────────────────────────
    const from = new Date(Date.now() - 30 * 60000).toISOString().replace(/\.\d+/, '');
    const api = await koott.api(ports.api);
    await api.ready;
    const ask = async (who, body) => {
      const token = jwt.sign({ userId: who.user, role: 'client', iat_ms: Date.now(), jti: secret() }, made.jwt, { algorithm: 'HS256', expiresIn: '1h' });
      const res = await fetch(`http://127.0.0.1:${ports.api}/api/payment/create-order`, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', 'x-forwarded-for': `203.0.113.${people + 10}`, origin: `http://localhost:${ports.site}`, authorization: `Bearer ${token}` } });
      return { status: res.status, body: await res.json() };
    };
    /** An order of the new system: the site's own request, with its hold. */
    async function newOrder(time) {
      const client = await person();
      const r = await ask(client, { psychologistId: therapist, scheduledDate: DAY, scheduledTime: time, amount: PRICE, sessionType: 'Individual Session', sessionMode: 'video', sessionPlace: 'online', clientName: client.name, clientEmail: client.email, clientPhone: client.phone, clientTimeZone: 'Asia/Kolkata' });
      if (r.status !== 200) throw new Error(`create-order: ${JSON.stringify(r)}`);
      return { client, order: r.body.data.orderId, time, date: DAY };
    }
    const started = { fresh: await newOrder(at(8)), late: await newOrder(at(9)), done: await newOrder(at(10)) };
    const notice = async (o) => { const { raw, headers } = pay.webhook('payment.captured', { payment: o.pay }); return (await fetch(`http://127.0.0.1:${ports.api}/api/payment/webhook`, { method: 'POST', body: raw, headers })).status; };
    paid(started.done);
    is(await notice(started.done), 200, 'before the pause: one of the new system is paid and told at once');
    await until('its receipt', async () => (await led(started.done)).receipts === 1);
    is(await led(started.done), BOOKED, '  it has its one session');
    api.child.kill('SIGTERM');
    await api.exit;

    // ── The pause: no koott-b runs, and people finish paying ─────────────────────────────────
    const o = {
      single: await oldOrder(at(11)), pack: await oldOrder(at(12), { amount: PACKAGE_PRICE, pack: packageId }), taken: await oldOrder(at(13)), told: await oldOrder(at(14)),
      race: await oldOrder(at(15)), raceTaken: await oldOrder(at(16)), closed: await oldOrder(at(17), { status: 'failed', minutes: 25 }), noRow: await oldOrder(at(18), { row: false }),
      left: await oldOrder(at(18)), past: await oldOrder(at(11), { date: PAST }), assessment: await oldOrder(at(18), { notes: { assessmentSessionId: crypto.randomUUID(), assessmentType: 'assessment' } }),
      holding: await oldOrder(at(19)), other: await oldOrder(at(19)), sentBack: await oldOrder(at(19), { row: false }),
    };
    const PAID = ['single', 'pack', 'taken', 'told', 'race', 'raceTaken', 'closed', 'noRow', 'past', 'assessment'];
    PAID.forEach((k) => paid(o[k]));
    paid(o.holding, { status: 'authorized', captured: false });
    paid(o.other, { amount: PRICE * 100 + 5000 });
    paid(o.sentBack, { status: 'refunded', amount_refunded: PRICE * 100, refund_status: 'full' });
    pay.pay(o.left.order, { fails: true });
    paid(started.fresh);
    // The hold of the new system's order ran out meanwhile.
    await q("update slot_locks set slot_expires_at = now() - interval '2 minutes', created_at = now() - interval '20 minutes' where order_id = any($1)", [[started.fresh.order, started.late.order]]);
    // Their times were given to somebody else, by staff.
    for (const k of ['taken', 'raceTaken']) await q("insert into sessions (client_id, psychologist_id, scheduled_date, scheduled_time, status, price, session_type) values ($1, $2, $3, $4, 'booked', 1, 'Individual Session')", [(await person()).id, therapist, DAY, o[k].time]);
    // The other sites on the same account: 120 orders, more than a page, and one link without an order.
    for (let i = 0; i < 120; i += 1) pay.pay((await razorpay('POST', '/v1/orders', { amount: 200000, currency: 'INR', receipt: `wix-${i}`, notes: { name: 'Private Person' } })).id);
    Object.assign(pay.pay(o.left.order), { order_id: null });

    const before = [await everything(fresh), await everything(old)];
    const open1 = await command('open');
    check(open1.code === 1 && /Open payments: 13 \(/.test(open1.text), '`open` counts the 13 open payments of the new database, exit 1', open1.text);
    const counts = await command('counts');
    check(counts.code === 1 && /1\. Open payments with a Razorpay order: 13: /.test(counts.text) && /STOP/.test(counts.text), '`counts` says stop: exit 1', counts.text);
    const first = await command('check', '--from', from);
    /** The kinds the list names a payment under. */
    const kindOf = (p, x) => (new RegExp(`^ {2}([bce]) {2}${x.pay.id} {2}${x.order} `, 'm').exec(p.text) || [])[1] || null;
    check(first.code === 1 && kindOf(first, o.noRow) === 'b' && kindOf(first, o.single) === 'b' && !kindOf(first, started.done), '`check` before any job: exit 1; one only Razorpay knows of is in b, and one that is booked is not listed', first.text);
    is([/ {2}d {3}121 {2}/.test(first.text), /example\.invalid|Sample|Private|\+1202|rzp_test|wix-/.test(first.text) || first.text.includes(pay.keys.secret)], [true, false], '  121 payments of other sites are counted over two pages, and nobody\'s name, address, number or key is printed');
    is([await everything(fresh), await everything(old)], before, '  no table of either database changed');
    const refusedWrite = await look(fresh, (read) => read("update payments set status = 'failed'")).then(() => 'written', (e) => e.code);
    is(refusedWrite, '25006', '  a write inside such a look is refused by Postgres itself');

    // ── The opening ──────────────────────────────────────────────────────────────────────────
    const again = await koott.api(ports.api);
    await again.ready;
    // Without the job's own lock too: two programs, and Razorpay's notice, at the same moment.
    const sweep = ['-e', "require('./services/slotLockService').cleanupAbandonedPendingPayments().then(() => new Promise((r) => { setTimeout(r, 6000); })).then(() => process.exit(0))"];
    await Promise.all([koott.once(sweep), koott.once(sweep), notice(o.race), notice(o.race), notice(o.raceTaken), notice(o.raceTaken)]);
    const jobs = async () => { const out = await Promise.all(['slot-lock-cleanup', 'slot-lock-cleanup', 'booking-recovery', 'booking-recovery'].map(job)); return out.map((p) => p.code); };
    is(await jobs(), [0, 0, 0, 0], 'after the opening: each job by two workers at once');
    await sleep(1500);
    const state = async () => { const out = {}; for (const [k, x] of [...Object.entries(o), ['fresh', started.fresh]]) out[k] = await led(x); return out; };
    const now = await state();
    for (const [k, what] of [['single', 'begun in the old system before the pause, paid in it, no hold'], ['told', 'another'], ['race', 'the same, found by two programs and two notices at once'], ['fresh', 'begun in the new system, its hold run out in the pause']]) is(now[k], BOOKED, `one session, once: ${what}`);
    is(now.pack, { ...BOOKED, purchases: 1 }, 'one session and one purchase: a package of three');
    for (const [k, what] of [['taken', 'its time was meanwhile taken'], ['raceTaken', 'the same, by two programs and two notices at once']]) is(now[k], { ...NOTHING, payment: 'refunded', requests: 1, back: PRICE }, `sent back once, nothing booked: ${what}`);
    is(now.left, { ...NOTHING, payment: 'failed' }, 'closed: nobody paid it');
    for (const [k, what] of [['past', 'its time had passed'], ['assessment', 'an assessment that is not there']]) is(now[k], { ...NOTHING, payment: 'success', tasks: 1 }, `one task for Finance, nothing booked: ${what}`);
    is([now.holding, now.other], [NOTHING, NOTHING], 'left as they are: authorised and not captured; another amount');
    is([now.closed, now.noRow], [{ ...NOTHING, payment: 'failed' }, null], 'the jobs do not see: one the old system had closed as failed; one without a row');

    await jobs(); await jobs();
    await sleep(1500);
    is(await state(), now, 'the jobs twice more: nothing changes');
    const mine = async (x) => (await q('select google_calendar_event_id as e from sessions where client_id = $1', [x.client.id])).map((r) => r.e);
    const events = [];
    for (const x of [o.single, o.pack, o.told, o.race, started.fresh]) events.push(...await mine(x));
    is([events.length, new Set(world.google.made).size === world.google.made.length], [5, true], '  no calendar event was made twice');

    const list = await command('check', '--from', from);
    const names = Object.fromEntries([...Object.entries(o), ['fresh', started.fresh], ['done', started.done]].filter(([, x]) => x.pay).map(([k, x]) => [k, kindOf(list, x)]));
    is(names, { single: null, pack: null, taken: null, told: null, race: null, raceTaken: null, closed: 'b', noRow: 'b', past: 'b', assessment: 'b', holding: 'e', other: 'c', sentBack: null, fresh: null, done: null }, '`check` now lists exactly what the jobs could not finish');
    check(list.code === 1 && / {2}a {5}6 {2}/.test(list.text) && /3 {2}ours, all of it sent back/.test(list.text) && (list.text.match(/Finance has a task for it/g) || []).length === 2, '  6 have their booking, 3 are sent back, 2 are with Finance already: exit 1', list.text);
    console.log(list.text.trim().split('\n').map((l) => `       | ${l}`).join('\n'));

    // Bought a year ago and again now: the session is there, the new purchase was never written.
    const secondBuy = paid(await oldOrder(at(19), { amount: PACKAGE_PRICE, pack: packageId, status: 'success' }));
    const { id: rowId } = await one('select id from payments where razorpay_order_id = $1', [secondBuy.order]);
    await q("insert into client_packages (client_id, psychologist_id, package_id, package_type, total_sessions, remaining_sessions, total_amount, amount_paid, created_at) values ($1, $2, $3, 'package_3', 3, 0, $4, $4, now() - interval '1 year')", [secondBuy.client.id, therapist, packageId, PACKAGE_PRICE]);
    await q("insert into sessions (client_id, psychologist_id, scheduled_date, scheduled_time, status, price, session_type, payment_id) values ($1, $2, $3, $4, 'booked', 1, 'Package Session', $5)", [secondBuy.client.id, therapist, DAY, at(19), rowId]);
    const twice = await command('check', '--from', from);
    is(kindOf(twice, secondBuy), 'b', '`check`: last year\'s purchase of the same package does not count for this payment');

    // ── The return: the feed has carried the new system's rows, in production's columns ───────
    is(await led(started.late), { ...NOTHING, payment: 'failed' }, 'begun in the new system and not paid when its hold ran out: the jobs close it');
    started.back = await newOrder(at(9));
    paid(started.back); // both are paid now, while the new system is paused for the return
    paid(started.late);
    const production = new Map(loadProduction().tables.map((t) => [t.name, t.columns.map((c) => readColumn(c).name)]));
    async function carry(table) {
      const has = new Set((await q("select column_name as c from information_schema.columns where table_schema = 'public' and table_name = $1", [table])).map((r) => r.c));
      const names = production.get(table).filter((c) => has.has(c)).map((c) => `"${c}"`).join(', ');
      await old.query(`delete from public."${table}"`);
      for (const { r } of await q(`select to_jsonb(x) as r from public."${table}" x`)) await old.query(`insert into public."${table}" (${names}) select ${names} from jsonb_populate_record(null::public."${table}", $1)`, [r]);
    }
    for (const t of ['users', 'psychologists', 'clients', 'packages', 'payments', 'sessions', 'client_packages']) await carry(t);
    const openOld = await command('open', '--old');
    check(openOld.code === 1 && /Open payments: 3 \(/.test(openOld.text), 'the return: `open --old` counts the 3 that are open in the old database', openOld.text);
    const back = await command('check', '--old', '--from', from);
    is([back.code, kindOf(back, started.back), kindOf(back, started.done), kindOf(back, o.single), kindOf(back, o.pack), kindOf(back, o.noRow)], [1, 'b', null, null, null, 'b'], '  `check --old`: one begun in the new system and paid in the pause is in b; what is booked is not listed');
    check(kindOf(back, started.late) === 'b' && /payment row [0-9a-f-]+, failed\)/.test(back.text), '  and so is one that was closed as failed before it was paid', back.text);
    const mixed = await Promise.all([command('open', '--old', '--allow-production'), koott.once(['scripts/switch/payments.js', 'open'], { DATABASE_URL: oldUrl }), koott.once(['scripts/switch/payments.js', 'check', '--from', from], { RAZORPAY_TEST_KEY_SECRET: 'wrong' })]);
    is(mixed.map((p) => p.code), [1, 2, 2], 'exit 2: the wrong database, and keys Razorpay does not take');

    // ── All done by hand: the list is empty ──────────────────────────────────────────────────
    const quiet = await command('check', ...[['--from', 3], ['--to', 2]].flatMap(([name, h]) => [name, new Date(Date.now() - h * 36e5).toISOString().replace(/\.\d+/, '')]));
    is([quiet.code, /End of the list: nothing for staff to do/.test(quiet.text)], [0, true], 'a time without payments: exit 0');
    const outside = fs.existsSync(guardLog) ? fs.readFileSync(guardLog, 'utf8') : '';
    check(!outside, 'no program tried to reach an outside host', outside);
    again.child.kill('SIGTERM');
    await again.exit;
  } finally {
    await koott.stop();
    await world.stop();
  }
}

(async () => {
  const clients = [];
  const open = async (connectionString) => { const c = new Client({ connectionString }); c.on('error', () => {}); await c.connect(); clients.push(c); return c; };
  run.atEnd(() => { for (const child of running) child.kill('SIGKILL'); });
  const begun = Date.now();
  try { await prove(open); } catch (err) { check(false, `stopped: ${err.stack}`); }
  await Promise.all(clients.map((c) => c.end().catch(() => {})));
  stack.remove(run.plain, { stdio: 'ignore' });
  console.log(`${failed ? `${failed} FAILED` : 'All passed'} in ${Math.round((Date.now() - begun) / 1000)} s`);
  process.exit(failed ? 1 : 0);
})();
