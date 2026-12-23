#!/usr/bin/env node
/**
 * Proves that koott-b works on production's structure after the upgrade, with made-up rows in
 * every shape production has (story 2.4, criterion 7): the real API over HTTP, on a stack of its
 * own (project koott-struct-flow), removed at the end. About a minute:
 *
 *   node deploy/local-aws/upgradedFlow.js
 *   FLOW_LOGS=<folder> node ...     also keeps koott-b's own output there
 *
 *   1  the rebuild, the upgrade, the migrations, the rows; the rules still off, as while copying
 *   2  the reads: therapist list, one therapist, staff's sessions, one session, a client's
 *      sessions, the finance dashboard
 *   3  staff save the therapist: her expertise stays the text the old system reads
 *   4  the rows that break a rule are corrected, the rules go on, a client books, pays and cancels
 *
 * bookingFlow.js, whose parts it uses, proves the booking itself in depth.
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const jwt = require('jsonwebtoken');
const { Client } = require('pg');
const stack = require('./stack');
const standIns = require('./flowStandIns');
const { processes, running, koottSettings, until } = require('./bookingFlow');
const { productionRows, insertRows, id } = require('./productionRows');
const { loadProduction } = require('../../scripts/production-upgrade/structure');
const rules = require('../../scripts/production-upgrade/rules');

const AT = { project: 'koott-struct-flow', envFile: path.join(__dirname, '.env.upgraded'), dbPort: 55453, restPort: 55454, production: true };
const PORTS = { api: 55455, outside: 55456, nearby: 55457, tap: 55458 };

let passed = 0;
let failed = 0;
function check(ok, what, detail) {
  if (ok) passed += 1; else failed += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${!ok && detail !== undefined ? `\n       ${JSON.stringify(detail).slice(0, 1500)}` : ''}`);
}
const istDate = (plusDays) => new Date(Date.now() + 330 * 60000 + plusDays * 864e5).toISOString().slice(0, 10);
const [MEERA, DEV, CLIENT, FINANCE] = [id('psychologists', 3), id('psychologists', 4), id('users', 1), id('staff', 1)];

async function prove(open, folder) {
  const db = stack.start(AT, { stdio: 'ignore' });
  const superuser = await open(db.DATABASE_URL.replace(/koott_owner:[^@]+/, `postgres:${db.DB_SUPERUSER_PASSWORD}`));
  const rows = productionRows(loadProduction());
  await insertRows(superuser, rows);
  const q = async (text, params) => (await superuser.query(text, params)).rows;
  // What only the new system knows: who is shown, and a member of staff.
  await q('update public.psychologists set is_active = true, shown_on_site = true where id = any($1)', [[MEERA, DEV]]);
  await q("insert into public.users (id, email, role, name, is_active) values ($1, 'finance@example.invalid', 'admin', 'Sample Staff', true)", [FINANCE]);
  check(true, `1: ${rows.length} rows are in the upgraded database`);

  const world = await standIns.start({ dir: folder, ports: PORTS, databaseApi: db.DATABASE_API_URL });
  const secret = () => crypto.randomBytes(18).toString('hex');
  const made = { storage: secret(), auth: secret(), jwt: secret(), listing: secret(), revalidate: secret(), google: secret(), code: '482915' };
  const ports = [AT.dbPort, AT.restPort, ...Object.values(PORTS)];
  const koott = processes({ settings: koottSettings({ db, razorpay: world.razorpay, certFile: world.certFile, ports: PORTS, guardPorts: ports, made }), ports, dir: folder, guardLog: path.join(folder, 'outside.log'), name: 'upgraded' });
  try {
    await (await koott.api(PORTS.api)).ready;
    const token = (userId, role) => jwt.sign({ userId, role, iat_ms: Date.now(), jti: secret() }, made.jwt, { algorithm: 'HS256', expiresIn: '1h' });
    const tokens = { staff: token(FINANCE, 'admin'), client: token(CLIENT, 'client') };
    const ask = async (who, method, target, body) => {
      const res = await fetch(`http://127.0.0.1:${PORTS.api}${target}`, {
        method, body: body && JSON.stringify(body),
        headers: { 'x-forwarded-for': '203.0.113.9', origin: 'http://localhost:55489', ...(body && { 'content-type': 'application/json' }), ...(tokens[who] && { authorization: `Bearer ${tokens[who]}` }) },
      });
      return { status: res.status, body: await res.json().catch(() => null) };
    };

    // ── 2: the reads, with the rules off ─────────────────────────────────────────────────────
    const list = await ask(null, 'GET', '/api/public/psychologists');
    const people = list.body.data?.psychologists || [];
    const meera = people.find((p) => p.id === MEERA);
    check(list.status === 200 && people.length === 2 && people.find((p) => p.id === DEV)?.name === 'Dev Sample', '2: the public list has the therapists who are shown, and no other', list.body);
    const CONCERNS = ['Anxiety and stress', 'grief (loss)'];
    const area = (p) => JSON.stringify(p?.area_of_expertise);
    check(area(meera) === JSON.stringify(CONCERNS), '2: the first therapist\'s expertise, stored as text, is the list it would be if stored as one', meera);
    const details = await ask(null, 'GET', `/api/public/psychologists/${MEERA}/details`);
    check(details.status === 200 && area(details.body.data.psychologist) === JSON.stringify(CONCERNS), '2: one therapist\'s page has the same', details.body);
    const all = await ask('staff', 'GET', '/api/admin/sessions/all?limit=50');
    const listed = all.body.data?.sessions || [];
    const at = (n, from = listed) => from.find((s) => s.id === id('sessions', n));
    check(all.status === 200 && listed.length === rows.filter((r) => r.table === 'sessions' && r.row.session_type).length, '2: staff\'s list has every session that names its type, as in the old system', [all.status, listed.length, all.body.message]);
    check(at(3)?.scheduled_date === '2026-02-10' && at(3).scheduled_time === '10:30:00' && at(3).price === 1499.995 && at(4)?.scheduled_time === '10:30:00' && at(5)?.scheduled_time === null, '2: with dates and times as always, an empty time empty, and an amount with all its decimals', [at(3), at(5)]);
    const single = await ask('staff', 'GET', `/api/admin/sessions/${id('sessions', 3)}`);
    const got = single.body.data?.session || single.body.data;
    check(single.status === 200 && got?.scheduled_time === '10:30:00' && got.completion_date === '2026-02-10', '2: one session: its time, and the day it was completed', single.body);
    const mine = await ask('client', 'GET', '/api/clients/sessions?limit=50');
    const own = mine.body.data?.sessions || [];
    check(mine.status === 200 && at(3, own)?.scheduled_time === '10:30:00' && at(4, own)?.scheduled_date === '2026-02-12', '2: the client sees the same sessions', [mine.status, mine.body.message, own.length]);
    const finance = await ask('staff', 'GET', '/api/finance/dashboard?allTime=true');
    check(finance.status === 200 && finance.body.success, '2: the finance dashboard is read', finance.body);

    // ── 3: staff save the therapist ──────────────────────────────────────────────────────────
    const expertise = async (pid) => (await q('select area_of_expertise as text from public.psychologists where id = $1', [pid]))[0].text;
    const untouched = await ask('staff', 'PUT', `/api/admin/psychologists/${MEERA}`, { area_of_expertise: CONCERNS, card_intro: 'Made up' });
    check(untouched.status === 200 && (await expertise(MEERA)) === 'Anxiety and stress, grief (loss)', '3: staff save the therapist: the expertise is stored as the text it was', [untouched.body, await expertise(MEERA)]);
    const more = await ask('staff', 'PUT', `/api/admin/psychologists/${DEV}`, { area_of_expertise: ['Sleep', 'Work'], individual_session_price: 1500 });
    check(more.status === 200 && (await expertise(DEV)) === 'Sleep, Work', '3: a new list too', [more.body, await expertise(DEV)]);

    // ── 4: the rules, a booking and its cancelling ───────────────────────────────────────────
    const say = [];
    const switchOn = () => rules.run({ argv: ['--on'], env: { ...process.env, KOOTT_ENV: 'local', DATABASE_URL: db.DATABASE_URL }, Client, out: (l) => say.push(l) });
    const refused = await switchOn();
    await q("update public.sessions set status = 'cancelled' where id = $1", [id('sessions', 7)]);
    check(refused === 1 && (await switchOn()) === 0, '4: the rules go on once the double session is corrected', say);
    const day = istDate(3);
    const free = await ask('staff', 'PUT', `/api/admin/psychologists/${DEV}`, { availability: [{ date: day, timeSlots: { morning: ['9:00 AM', '10:00 AM', '11:00 AM'] } }] });
    const opened = await q('select 1 from public.availability where psychologist_id = $1 and date = $2', [DEV, day]);
    check(free.status === 200 && opened.length === 1, '4: staff open a day', free.body);
    const book = await ask('client', 'POST', '/api/payment/create-order', {
      psychologistId: DEV, scheduledDate: day, scheduledTime: '10:00:00', amount: 1500, sessionType: 'Individual Session', sessionMode: 'video', sessionPlace: 'online',
      clientName: 'Sample Client', clientEmail: 'clients1@example.invalid', clientPhone: '+12025550101', clientTimeZone: 'Asia/Kolkata',
    });
    const order = book.body.data?.orderId;
    check(book.status === 200 && order, '4: a client of production starts a booking', book.body);
    const paid = world.razorpay.pay(order);
    const { raw, headers } = world.razorpay.webhook('payment.captured', { payment: paid });
    const hook = await fetch(`http://127.0.0.1:${PORTS.api}/api/payment/webhook`, { method: 'POST', body: raw, headers });
    const booked = await until('the session', async () => (await q('select s.* from public.sessions s join public.payments p on p.id = s.payment_id where p.razorpay_order_id = $1', [order]))[0]);
    check(hook.status === 200 && booked.status === 'booked' && booked.scheduled_time === '10:00:00' && Number(booked.price) === 1500, '4: it is paid, and the session is there', booked);
    const cancelled = await ask('client', 'PUT', `/api/clients/sessions/${booked.id}/cancel`, { reason: 'Made up' });
    const [end] = await q('select status from public.sessions where id = $1', [booked.id]);
    check(cancelled.status === 200 && ['canceled', 'refunded'].includes(end.status), '4: and cancelled', [cancelled.body, end]);
  } finally {
    await koott.stop();
    await world.stop();
  }
}

async function main() {
  const started = Date.now();
  const clients = [];
  const open = async (connectionString) => { const c = new Client({ connectionString }); c.on('error', () => {}); await c.connect(); clients.push(c); return c; };
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'koott-upgraded-'));
  const remove = () => stack.remove(AT, { stdio: 'ignore' });
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => { for (const child of running) child.kill('SIGKILL'); remove(); fs.rmSync(folder, { recursive: true, force: true }); process.exit(1); });
  }
  try {
    remove(); // what a stopped run left
    await prove(open, folder);
  } catch (err) {
    check(false, `stopped: ${err.stack}`);
  } finally {
    await Promise.all(clients.map((c) => c.end().catch(() => {})));
    remove();
    fs.rmSync(folder, { recursive: true, force: true });
  }
  console.log(`${failed ? `${failed} FAILED, ` : 'All passed: '}${passed} checks in ${Math.round((Date.now() - started) / 1000)} s`);
  process.exit(failed ? 1 : 0);
}

main();
