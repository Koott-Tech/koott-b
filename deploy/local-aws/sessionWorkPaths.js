#!/usr/bin/env node
/**
 * Proves, for every way to a session but the one sessionWorkProof.js shows, that its Meet link and
 * messages are made once, wherever the program is killed (parallel AWS story 7.3, criteria 1, 2, 5, 8):
 *
 *   node deploy/local-aws/sessionWorkPaths.js [path|...]    all, or the paths named: about three minutes each
 *   CODE=<folder> node ... "time[|path|...]"                  only how long the answers take, of the koott-b there.
 *                                                           `site`: a booking on the site as it mostly goes
 *   BEFORE=<folder> RAZORPAY=<ms>|never node ... "time|path"  the same of two koott-b's, in turn on one database:
 *                                                           red by the rule below. RAZORPAY: how long it takes
 *                                                           to say what was paid; 0 when not given.
 *                                                           Also `held`, `poll`, `assessment`, `plan`, `byHand`,
 *                                                           `taken`: see TIMED
 *
 * THE RULE for the time to answer (criterion 8; the exception was decided on 26 December 2026): the
 * middle answer is at most 50 ms later than before the story. Where the browser confirms a payment
 * (`site`, `browser`, `assessment`, `plan`) koott-b asks Razorpay what was paid before it books, and the
 * time Razorpay needs for that one answer comes on top, 3,000 ms at most. On every other path it is
 * 50 ms, whatever Razorpay does. The 3 seconds are for all questions of a request together: `poll`, `byHand`
 * and `taken` with RAZORPAY=never are measured alone (before, they waited half a minute and more).
 *
 * koott-b's own controllers run in programs of their own, on a real Postgres. Every row begins with
 * POST /api/payment/create-order's own function. The program is killed before and after each request to
 * the database from the write of the session on, and while each thing outside has what it was given.
 *
 * WHAT MUST COME OUT was written down before the first run:
 *
 *   path                                        entries  emails                  WhatsApp         besides
 *   notice    Razorpay's notice, no held time   1        client, therapist,      client,          paid, on its session
 *                                                        staff                   therapist
 *   browser   the browser's call when the       1        the same                the same         paid, on its session
 *             notice's way gave no answer
 *   next      a client's next of a package      1        the same                the same         number 2, 1 of 3 left
 *   staffNext staff book one without a plan     1        the same                the same         number 2 (claim_next_session)
 *   move      a client moves a session          1, new   client, therapist       client,          old entry gone, 1 notice,
 *                                                                                therapist        receipt with the new time
 *   Killed while an email or a message was out: at most that one is missing, and noted as not known (an
 *   email: one task). Killed before the write: no session (not moved), nothing is sent, and asked again
 *   all of the above comes. One more run makes and sends nothing.
 *   refused   a client moves while Google refuses, and when it answers after all only with an error: people
 *             hear with the link they have, and later its entry goes along; no second link, no other message.
 *   back      staff move a session away, the client moves it exactly back: the one entry it has stands at
 *             the session's hour again, with the link it had; client and therapist hear once.
 *   others    moved away and back by staff: one entry, the one the session has. A deleted client: its
 *             work goes, its old entries are the job client-erasure's, nothing is sent. Rows from before
 *             the upgrade: nothing.
 *
 * Servers and people are its own (koott-work-paths-…, ownRun.js; sessionWorkWorld.js). Exit 0 when all pass.
 */
const crypto = require('crypto');
const path = require('path');
const { fork } = require('child_process');

const CODE = path.resolve(process.env.CODE || path.join(__dirname, '..', '..'));
const SECRET = 'proof-only';

// ── A koott-b process ────────────────────────────────────────────────────────────────────────────
if (process.argv[2] === 'koott-b') {
  const stop = require('./sessionWorkOutside.cjs');
  const at = (m) => require(path.join(CODE, m));
  const ways = at('controllers/razorpayWebhookController');
  const real = ways.processPaymentCaptured;
  let noAnswer = false;
  ways.processPaymentCaptured = (...a) => (noAnswer ? Promise.reject(new Error('the database gave no answer')) : real(...a));
  const HANDLERS = {
    order: at('controllers/paymentController').createPaymentOrder,
    browser: at('controllers/paymentController').handlePaymentSuccess,
    next: at('controllers/clientController').bookRemainingSession,
    move: at('controllers/clientController').rescheduleSession,
    poll: at('controllers/paymentStatusController').getBookingStatusByOrderId,
    reserve: at('controllers/assessmentBookingController').reserveAssessmentSlot,
    staffNext: at('controllers/adminController').bookPackageNextSession,
    staffMove: at('controllers/adminController').updateSession,
  };
  const calls = {
    stop: (more) => { const { seen } = stop; Object.assign(stop, { at: 0, seen: 0 }, more); return { seen }; },
    noAnswer: (on) => { noAnswer = on; },
    notice: (entity) => real({ payment: { entity } }, 'proof', true),
    refunds: () => at('utils/razorpayRefunds').checkOpenRefunds(),
    tidy: () => at('utils/whatsapp/record').tidyRecord(),
    sweep: () => at('services/sessionCreationService').sweepUnfinishedBookings({ leaveMs: 0, againMs: 200 }),
  };
  const handle = (name, req) => new Promise((resolve, reject) => {
    const begun = Date.now();
    const res = { statusCode: 200, headersSent: false, locals: {}, status(c) { this.statusCode = c; return this; }, set() { return this; }, setHeader() { return this; }, on() { return this; }, json(body) { resolve({ status: this.statusCode, body, ms: Date.now() - begun }); return this; } };
    Promise.resolve(HANDLERS[name]({ params: {}, query: {}, headers: {}, get: () => undefined, ip: '127.0.0.1', originalUrl: '/', method: 'POST', ...req }, res)).catch(reject);
  });
  process.on('message', async ({ n, call, args }) => {
    let answer;
    const begun = Date.now();
    try { answer = HANDLERS[call] ? await handle(call, ...args) : await calls[call](...args); } catch (e) { answer = { threw: e.message }; }
    process.send({ n, answer: { ms: Date.now() - begun, ...answer } });
  });
  process.send({ ready: true });
  return;
}

const { Client } = require('pg');
const stack = require('./stack');
const { readTables, rowFor } = require('./sampleRows');
const { of, outside, world, interakt, listen, calendars } = require('./sessionWorkWorld').make();

let failed = 0;
const check = (ok, what, detail) => {
  if (!ok) failed += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${!ok && detail !== undefined ? `\n       ${JSON.stringify(detail).slice(0, 3000)}` : ''}`);
};
const is = (got, want, what) => check(JSON.stringify(got) === JSON.stringify(want), what, got);
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
async function until(fn, what, seconds = 60) {
  for (let i = 0; i < seconds * 20; i += 1) { if (await fn()) return; await sleep(50); }
  throw new Error(`waited ${seconds} s for ${what}`);
}

const running = new Set();
const logs = [];
let settings;
async function koott(code = CODE) {
  const child = fork(__filename, ['koott-b'], { cwd: code, silent: true, execArgv: ['-r', path.join(__dirname, '../../__tests__/support/noDotenv.cjs')], env: { ...settings, CODE: code } });
  running.add(child);
  let said = '';
  [child.stdout, child.stderr].forEach((s) => s.on('data', (d) => { said = (said + d).slice(-4000); logs.push(String(d)); if (logs.length > 400) logs.shift(); }));
  const ended = new Promise((resolve) => { child.on('exit', (code, signal) => { running.delete(child); resolve(signal || code); }); });
  const waiting = new Map();
  let n = 0;
  await new Promise((resolve, reject) => {
    child.on('message', (m) => { if (m.ready) { resolve(); return; } waiting.get(m.n)(m.answer); waiting.delete(m.n); });
    ended.then((how) => { reject(new Error(`koott-b ended: ${how} ${said}`)); waiting.forEach((answer) => answer({ ended: how })); });
  });
  return { ended, kill: () => child.kill('SIGKILL'), said: () => said, do: (call, ...args) => new Promise((resolve) => { if (!child.connected) { resolve({ ended: 'gone' }); return; } n += 1; waiting.set(n, resolve); child.send({ n, call, args }, () => {}); }) };
}

async function prove(db, only) {
  let line = Promise.resolve(); // one connection, one question at a time
  const q = async (text, values) => { const asked = line.then(() => db.query(text, values)); line = asked.catch(() => {}); return (await asked).rows; };
  const tables = new Map((await readTables(db)).map((t) => [t.name, t]));
  const have = {};
  const add = async (name, more) => {
    const row = { ...rowFor(tables.get(name), have), ...more };
    const names = Object.keys(row);
    return (await q(`insert into public."${name}" (${names.map((k) => `"${k}"`)}) values (${names.map((_, i) => `$${i + 1}`)}) returning *`, Object.values(row)))[0];
  };
  const day = (n) => new Date(Date.now() + 330 * 60000 + n * 864e5).toISOString().slice(0, 10);
  const [DAY, DAY2] = [day(20), day(21)];
  const HOURS = JSON.stringify(['9:00 AM', '10:00 AM', '11:00 AM', '12:00 PM', '1:00 PM', '2:00 PM', '3:00 PM', '4:00 PM']);
  const staffUser = await add('users', { email: 'desk@example.test', role: 'admin' });
  const staff = { id: staffUser.id, role: 'admin', email: 'desk@example.test' };
  if (!(await q("select 1 from teams where name = 'Operations'")).length) await add('teams', { name: 'Operations' });
  let last = 0;
  const good = (r, what) => { if (!r || r.threw || r.ended || r.status >= 300 || r.body?.success === false || r.success === false) throw new Error(`${what}: ${JSON.stringify(r).slice(0, 500)}`); return r; };

  /** Somebody with a therapist of their own (every other one has Google), and an order of the site. */
  async function order(p, { pack = false, kind = null } = {}) {
    last += 1;
    const n = last;
    const google = n % 2 ? { access_token: 'own-google', refresh_token: 'r', expiry_date: Date.now() + 864e5 } : null;
    const t = await add('psychologists', {
      first_name: 'Anil', last_name: 'Test', email: `anil${n}@example.test`, phone: `+9190000${String(n).padStart(5, '0')}`, individual_session_price: 1500, is_active: true, shown_on_site: true,
      slug: `anil-${n}`, designation: 'Counselling Psychologist', google_calendar_credentials: google && JSON.stringify(google),
    });
    await add('users', { email: t.email, role: 'psychologist' });
    for (const date of [DAY, DAY2]) await add('availability', { psychologist_id: t.id, date, time_slots: HOURS });
    const user = await add('users', { email: `client${n}@example.test`, role: 'client' });
    const client = await add('clients', { user_id: user.id, first_name: `Meera${n}x`, last_name: 'Test', phone_number: `+9190001${String(n).padStart(5, '0')}` });
    const packageId = pack ? (await add('packages', { psychologist_id: t.id, name: 'Three', package_type: 'package_3', session_count: 3, price: 3900 })).id : 'individual';
    const amount = { plan: 5200, assessment: 5000 }[kind] || (pack ? 3900 : 1500);
    const c = { n, therapist: t.id, client: client.id, package: packageId, user: { id: user.id, role: 'client', client_id: client.id, email: user.email } };
    let more = {};
    if (kind === 'plan') more = { planSlug: (await add('plans', { slug: `four-${n}`, name: 'Four sessions', kind: 'package', price: amount, session_count: 4, validity_days: 60, status: 'on_sale', therapist_types: ['counselling'] })).slug };
    if (kind === 'assessment') {
      const { id } = await add('assessments', { slug: `test-${n}`, status: 'published', hero_title: 'An assessment', assessment_price: amount });
      const place = good(await p.do('reserve', { user: c.user, body: { assessment_id: id, psychologist_id: t.id, scheduled_date: DAY, scheduled_time: '11:00:00' } }), 'reserve-slot');
      more = { packageId: null, sessionType: 'Assessment Session', assessmentType: 'assessment', assessmentSessionId: place.body.data.assessmentSessionId };
    }
    const made = good(await p.do('order', { user: c.user, body: {
      psychologistId: t.id, scheduledDate: DAY, scheduledTime: '11:00:00', clientName: client.first_name, clientEmail: user.email, clientPhone: client.phone_number, clientTimeZone: 'Asia/Kolkata',
      packageId, sessionType: pack ? 'Package Session' : 'Individual Session', amount, ...more,
    } }), 'create-order');
    c.order = made.body.data.orderId;
    c.paid = { id: `pay_${crypto.randomBytes(7).toString('hex')}`, order_id: c.order, amount: amount * 100, currency: 'INR', status: 'captured', method: 'upi', fee: 3540, created_at: Math.floor(Date.now() / 1000) };
    outside.payments.set(c.paid.id, c.paid);
    return c;
  }
  const browserCall = (c) => ({ body: { razorpay_order_id: c.order, razorpay_payment_id: c.paid.id, razorpay_signature: crypto.createHmac('sha256', SECRET).update(`${c.order}|${c.paid.id}`).digest('hex') } });
  /** An order that is booked, linked and told; what went out until now does not count below. */
  async function booked(p, more) {
    const c = await order(p, more);
    good(await p.do('notice', c.paid), 'the first booking');
    await until(async () => (await q("select 1 from sessions s where s.client_id = $1 and s.notified_at is not null and not exists (select 1 from session_work w where w.session_id = s.id and w.finished_at is null)", [c.client])).length, `booking ${c.n}`);
    [c.first] = await q('select * from sessions where client_id = $1', [c.client]);
    c.base = { mails: of(c.n).mails.length, whatsapps: of(c.n).whatsapps.length, events: of(c.n).events.length };
    return c;
  }
  const nextOf = async (c) => { [c.purchase] = await q('select id from client_packages where client_id = $1', [c.client]); return c; };

  // ── The paths. `act`: what is asked; `row`: the session it leaves; `from`: where the kills begin ──
  const NONE = { mails: 0, whatsapps: 0, events: 0 };
  const PATHS = {
    notice: {
      what: 'Razorpay’s notice without a held time', emails: 3,
      begin: async (p) => { const c = await order(p); await q("update slot_locks set order_id = 'gone_' || order_id where order_id = $1", [c.order]); return { ...c, base: NONE }; },
      act: (p, c) => p.do('notice', c.paid),
      row: (c) => q('select s.*, p.status as paid, p.session_id as linked from sessions s join payments p on p.id = s.payment_id where p.razorpay_order_id = $1', [c.order]),
    },
    browser: {
      what: 'the browser’s call, the notice’s way without an answer', emails: 3,
      begin: async (p) => ({ ...(await order(p)), base: NONE }),
      act: async (p, c) => { await p.do('noAnswer', true); const r = await p.do('browser', browserCall(c)); await p.do('noAnswer', false); return r; },
      row: (c) => q('select s.*, p.status as paid, p.session_id as linked from sessions s join payments p on p.id = s.payment_id where p.razorpay_order_id = $1', [c.order]),
    },
    next: {
      what: 'a client books the next session of a package', emails: 3,
      begin: async (p) => nextOf(await booked(p, { pack: true })),
      act: (p, c) => p.do('next', { user: c.user, body: { package_id: c.purchase.id, scheduled_date: DAY2, scheduled_time: '15:00:00' } }),
      row: (c) => q('select * from sessions where client_id = $1 and id <> $2', [c.client, c.first.id]),
    },
    staffNext: {
      what: 'staff book the next session of a package without a plan', emails: 3,
      // One without a plan, as staff sell them: the only way to claim_next_session (0079, 0085)
      begin: async (p) => { const c = await booked(p); await q("update sessions set session_type = 'package', session_count = 3 where id = $1", [c.first.id]); return c; },
      act: (p, c) => p.do('staffNext', { user: staff, body: { session_id: c.first.id, scheduled_date: DAY2, scheduled_time: '15:00' } }),
      row: (c) => q('select * from sessions where client_id = $1 and id <> $2', [c.client, c.first.id]),
    },
    move: {
      what: 'a client moves a session', emails: 2,
      begin: (p) => booked(p),
      act: (p, c) => p.do('move', { user: c.user, params: { sessionId: c.first.id }, body: { new_date: DAY2, new_time: '15:00:00', psychologist_id: c.therapist } }),
      row: (c) => q("select * from sessions where id = $1 and status = 'rescheduled'", [c.first.id]),
    },
  };
  const there = (c) => [...calendars].filter(([, e]) => e.status !== 'cancelled' && JSON.stringify(e).includes(`Meera${c.n}x`));
  /** What was made since the act: [entries that are there, emails, WhatsApp]; the package's first entry is not counted. */
  const counts = (c, name) => {
    const g = of(c.n);
    return [there(c).length - (['next', 'staffNext'].includes(name) ? 1 : 0), g.mails.length - c.base.mails, g.whatsapps.length - c.base.whatsapps];
  };
  const openWork = async (c) => (await q('select w.id from session_work w join sessions s on s.id = w.session_id where s.client_id = $1 and w.finished_at is null', [c.client])).length;
  const later = () => q("update session_work set work_until = least(work_until, now()), created_at = created_at - interval '2 minutes' where finished_at is null");
  const finished = async (c, name) => (await PATHS[name].row(c)).length === 1 && !(await openWork(c));

  const [a, b] = [await koott(), await koott()];

  // ── How long the answer takes, with everything outside slow (criterion 8) ─────────────────────
  if (only.includes('time')) {
    const { BEFORE, RAZORPAY = '0' } = process.env;
    if (RAZORPAY !== 'never' && !(Number(RAZORPAY) >= 0)) throw new Error('RAZORPAY: a number of milliseconds, or never');
    const browser = (p, c) => p.do('browser', browserCall(c));
    const bought = (kind) => ({ begin: (p) => order(p, { kind }), act: browser });
    const TIMED = {
      site: { begin: (p) => order(p), act: browser },
      ...PATHS,
      held: { begin: (p) => order(p), act: PATHS.notice.act }, // Razorpay's notice, with a held time
      poll: { // the page after paying asks how it stands, and neither the browser's call nor the notice arrived
        // RAZORPAY=never: this folder's alone, as the version before gave up only in the real library, after 30
        // seconds. Then nothing is booked or marked, and the answer comes within 3.5 seconds
        begin: async (p) => { const c = await order(p); await q("update payments set created_at = created_at - interval '1 minute' where razorpay_order_id = $1", [c.order]); return c; },
        act: (p, c) => p.do('poll', { params: { orderId: c.order } }),
      },
      // Its answer has always waited for Google and the emails: only Razorpay is slow here, else that hides all
      assessment: { ...bought('assessment'), slowMs: 0 },
      plan: bought('plan'),
      byHand: { // staff booked something for the client since the order: asked when it was paid, and what went back
        begin: async (p) => { const c = await order(p); await add('sessions', { client_id: c.client, psychologist_id: c.therapist, scheduled_date: DAY2, scheduled_time: '15:00:00', status: 'booked', payment_id: null, created_at: new Date(Date.now() + 1000) }); return c; },
        act: browser, ends: 500,
      },
      taken: { // the hold is over and somebody else has the time: it goes back
        begin: async (p) => {
          const c = await order(p);
          const other = await add('clients', { user_id: (await add('users', { email: `other${c.n}@example.test`, role: 'client' })).id, first_name: 'Other', last_name: 'Test' });
          await add('sessions', { client_id: other.id, psychologist_id: c.therapist, scheduled_date: DAY, scheduled_time: '11:00:00', status: 'booked', payment_id: null });
          await q("update slot_locks set slot_expires_at = now() - interval '1 minute' where order_id = $1", [c.order]);
          return c;
        },
        act: browser, ends: 409,
      },
    };
    const named = only.filter((n) => n !== 'time');
    const razorpayNeeds = RAZORPAY === 'never' ? 3000 : Math.min(Number(RAZORPAY), 3000);
    const mayBeLater = (name) => 50 + (['site', 'browser', 'assessment', 'plan', 'byHand', 'taken'].includes(name) ? razorpayNeeds : 0);
    for (const [name, way] of Object.entries(TIMED).filter(([n]) => !named.length || named.includes(n))) {
      Object.assign(outside, { slowMs: 0, razorpayMs: 0, razorpaySilent: false });
      const silent = ['poll', 'byHand', 'taken'].includes(name) && RAZORPAY === 'never';
      const sides = { ...(BEFORE && !silent && { before: path.resolve(BEFORE) }), after: CODE };
      const some = [];
      // Made ready by the koott-b of this folder, whichever is measured
      const ready = await koott(path.join(__dirname, '..', '..'));
      for (let i = 0; i < 50 * Object.keys(sides).length; i += 1) some.push(await way.begin(ready));
      ready.kill();
      Object.assign(outside, { slowMs: way.slowMs ?? 3000, razorpayMs: Number(RAZORPAY) || 0, razorpaySilent: RAZORPAY === 'never' });
      const programs = {};
      for (const [side, code] of Object.entries(sides)) programs[side] = await koott(code);
      const took = Object.fromEntries(Object.keys(sides).map((side) => [side, []]));
      const orders = some.map((c) => c.order);
      while (some.length) {
        for (const side of Object.keys(sides)) {
          const r = await way.act(programs[side], some.shift());
          if (!way.ends) good(r, `${name} ${side}`); else if (r.status !== way.ends) throw new Error(`${name} ${side}: ${JSON.stringify(r).slice(0, 500)}`);
          took[side].push(r.ms);
        }
      }
      // Each was really booked: the page's question (`poll`) is answered with what was read before
      if (!silent) await until(async () => (await q("select 1 from payments where razorpay_order_id = any($1) and status = 'success'", [orders])).length === orders.length, `${name}: every order booked`, 10);
      else if (name === 'poll') is(await q('select p.status, p.session_id, p.razorpay_payment_id, l.status as hold, count(*)::int as n from payments p join slot_locks l on l.order_id = p.razorpay_order_id where p.razorpay_order_id = any($1) group by 1, 2, 3, 4', [orders]), [{ status: 'pending', session_id: null, razorpay_payment_id: null, hold: 'SLOT_HELD', n: orders.length }], `${name}, Razorpay silent: nothing is marked paid, failed or free`);
      if (silent && name === 'byHand') is(await q("select p.status, p.session_id, (select count(*)::int from tasks t where t.auto_key = 'paid-nothing:' || p.id) as tasks, count(*)::int as n from payments p where p.razorpay_order_id = any($1) group by 1, 2, 3", [orders]), [{ status: 'success', session_id: null, tasks: 1, n: orders.length }], 'byHand, Razorpay silent: nothing booked, each with one task for staff');
      if (silent && name === 'taken') {
        const asked = () => outside.asked.filter((what) => what === 'refund').length;
        const now = async () => [asked(), await q('select r.status, count(*)::int as n from refund_requests r join payments p on p.id = r.payment_id where p.razorpay_order_id = any($1) group by 1', [orders])];
        is(await now(), [0, [{ status: 'pending', n: orders.length }]], 'taken, Razorpay silent: no refund was sent, each waits');
        outside.razorpaySilent = false;
        outside.slowMs = 0;
        await q("update refund_requests set updated_at = now() - interval '3 minutes'");
        for (let i = 0; i < 2; i += 1) await Promise.all([a.do('refunds'), b.do('refunds')]);
        is(await now(), [orders.length, [{ status: 'refunded', n: orders.length }]], '  it answers again: refund-check, twice in two programs at once, sends each back once');
      }
      // The queues of these programs are not waited for: new ones take the next path
      Object.values(programs).forEach((p) => p.kill());
      const out = Object.fromEntries(Object.entries(took).map(([side, all]) => { const first = all[0]; all.sort((x, y) => x - y); return [side, { half: all[25], most: all[47], slowest: all[all.length - 1], first }]; }));
      console.log(`times ${JSON.stringify({ path: name, razorpay: RAZORPAY, ...out, load: Number(require('os').loadavg()[0].toFixed(1)) })}`);
      if (silent) check(took.after[took.after.length - 1] <= 3500, `${name}, Razorpay silent: each answer within 3.5 seconds`, out);
      else if (BEFORE) check(out.after.half - out.before.half <= mayBeLater(name), `${name}, Razorpay ${RAZORPAY}: the middle answer is at most ${mayBeLater(name)} ms later than before (${out.after.half - out.before.half})`, out);
    }
    return;
  }

  for (const [name, way] of Object.entries(PATHS)) {
    if (only.length && !only.includes(name)) continue;
    const claim = name === 'browser' || name === 'notice' ? 'rpc/claim_therapist_time' : 'rpc/claim_';
    const plain = await way.begin(a);
    await a.do('stop', { from: claim });
    const answer = await way.act(a, plain);
    check(!answer.threw && !(answer.status >= 300), `${name}: ${way.what}: answered`, answer);
    await until(() => finished(plain, name), `${name}: ${a.said()}`);
    const steps = (await a.do('stop', { from: 'nowhere' })).seen;
    is(counts(plain, name), [1, way.emails, 2], `  without a stop: 1 entry, ${way.emails} emails, 2 WhatsApp messages; ${steps} requests to the database`);

    const cases = [];
    for (let at = 1; at <= steps; at += 1) for (const when of ['before', 'after']) cases.push({ at, when, what: `${when} request ${at}` });
    for (const [kind, times] of [['events', 1], ['mails', way.emails], ['whatsapps', 2]]) for (let nth = 1; nth <= times; nth += 1) cases.push({ kind, nth, what: `${kind} ${nth} taken, no answer yet` });
    const waiting = new Map();
    outside.onGot = (kind, n, nth) => {
      const c = waiting.get(n);
      if (!c || c.kind !== kind || c.nth !== nth - c.base[kind]) return false;
      waiting.delete(n);
      c.p.kill();
      return true;
    };
    const todo = [...cases];
    const lane = async () => {
      for (let c = todo.shift(); c; c = todo.shift()) {
        Object.assign(c, await way.begin(a));
        c.p = await koott();
        if (c.kind) waiting.set(c.n, c); else await c.p.do('stop', { from: claim, at: c.at, when: c.when });
        way.act(c.p, c);
        await Promise.race([c.p.ended, until(() => finished(c, name), `an end of ${c.what}`)]);
        c.p.kill();
        c.before = counts(c, name);
        waiting.delete(c.n);
      }
    };
    await Promise.all([lane(), lane(), lane()]);
    outside.onGot = null;
    await later();
    const swept = await Promise.all([a.do('sweep'), b.do('sweep'), a.do('sweep')]);
    check(swept.every((r) => r.success), `  ${cases.length} more, each one’s program killed at another moment; three sweepers at once finish them`, swept);

    const table = {};
    const wrong = [];
    let notWritten = 0;
    for (const c of cases) {
      let rows = await way.row(c);
      if (!rows.length) {
        notWritten += 1;
        const sent = counts(c, name);
        if (sent[1] || sent[2] || c.at !== 1 || c.when !== 'before') { wrong.push([c.what, 'nothing was written', sent]); continue; }
        await way.act(a, c); // asked again
        await until(() => finished(c, name), `asked again after ${c.what}`);
        rows = await way.row(c);
      }
      const [row] = rows;
      const [events, mails, whatsapps] = counts(c, name);
      const g = of(c.n);
      const twice = [g.mails.slice(c.base.mails), g.whatsapps.slice(c.base.whatsapps)].some((l) => new Set(l).size !== l.length);
      const lines = await q('select kind, ended, steps from session_work where session_id = $1 order by created_at', [row.id]);
      const noted = name === 'move' ? Object.entries(lines.find((l) => l.kind === 'moved')?.steps || {}).filter(([k, v]) => k.startsWith('email:') && v === 'may have arrived').length : (`${row.email_error || ''}`.match(/may have arrived/g) || []).length;
      const waNoted = (await q("select count(*)::int as n from whatsapp_messages where subject = $1 and state in ('sending', 'not_known')", [`session:${row.id}`]))[0].n;
      const told = (await q('select count(*)::int as n from tasks where auto_key like $1', [`%_email_not_known:${row.id}%`]))[0].n;
      const now = there(c).filter(([key]) => key.split('|')[1] === row.google_calendar_event_id);
      let fine = rows.length === 1 && events === 1 && now.length === 1 && now[0][1].hangoutLink === row.google_meet_link && !twice && lines.every((l) => l.ended === 'done')
        && (mails === way.emails || (mails === way.emails - 1 && noted === 1)) && (whatsapps === 2 || (whatsapps === 1 && waNoted === 1)) && told === noted;
      if (row.linked !== undefined) fine = fine && row.paid === 'success' && row.linked === row.id;
      if (row.package_group_id) {
        // Without a plan the group is the first session, and there is no purchase to count down
        const bought = c.purchase ? (await q('select remaining_sessions from client_packages where id = $1', [c.purchase.id]))[0] : { remaining_sessions: 1 };
        if (row.package_group_id !== (c.purchase || c.first).id || row.package_session_number !== 2 || bought.remaining_sessions !== 1) { fine = false; c.notices = ['purchase', row.package_session_number, bought.remaining_sessions]; }
      }
      if (name === 'move') {
        const [{ n: notices }] = await q("select count(*)::int as n from notifications where related_id = $1 and title = 'Session Rescheduled'", [row.id]);
        const receipts = await q('select receipt_details from receipts where session_id = $1', [row.id]);
        // Killed between "it begins" and its write, the notice inside koott-b may be missing; never two
        if (notices > 1 || (notices < 1 && c.kind) || (receipts.length && receipts[0].receipt_details.session_date !== DAY2)) { fine = false; c.notices = [notices, receipts.length]; }
        c.noNotice = !notices;
      }
      if (!fine) wrong.push([c.what, c.before, [events, mails, whatsapps], { rows: rows.length, now: now.length, noted, waNoted, told, lines, paid: row.paid, linked: row.linked === row.id, notices: c.notices }]);
      const kind = `${events} entry, ${mails} emails${noted ? ` (${noted} not known, 1 task)` : ''}, ${whatsapps} WhatsApp${waNoted ? ` (${waNoted} not known)` : ''}${c.noNotice ? ', no notice inside koott-b' : ''}`;
      table[kind] = (table[kind] || 0) + 1;
    }
    is(wrong, [], `  each has 1 entry, the one the session has, no message twice, and one that is missing is noted${notWritten ? ` (${notWritten} was not written, and came when asked again)` : ''}`);
    Object.entries(table).forEach(([kind, times]) => console.log(`       ${String(times).padStart(3)} × ${kind}`));
    const all = () => outside.made + cases.reduce((sum, c) => sum + of(c.n).mails.length + of(c.n).whatsapps.length, 0);
    const before = all();
    await later();
    await b.do('sweep');
    is(all() - before, 0, '  one more run makes and sends nothing');
  }

  // ── Google refuses the entry of a move, and works later ───────────────────────────────────────
  if (!only.length || only.includes('refused') || only.includes('move')) for (const how of ['no', 'late']) {
    const c = await booked(a);
    const [[key, old]] = there(c);
    const link = c.first.google_meet_link;
    outside.refuse = how;
    const answer = await PATHS.move.act(a, c);
    const heard = () => [of(c.n).mails.length - c.base.mails, of(c.n).whatsapps.length - c.base.whatsapps];
    await sleep(1500);
    for (let i = 0; i < 40 && heard()[1] < 2; i += 1) {
      await q("update session_work set work_until = least(work_until, now()), created_at = created_at - interval '31 minutes' where finished_at is null and created_at > now() - interval '30 minutes'");
      await b.do('sweep');
      await sleep(250);
    }
    is([answer.status, heard(), await openWork(c)], [200, [2, 2], 1], `Google ${how === 'no' ? 'refuses' : 'makes the entry and answers with an error'}: people hear, the work stays open`);
    outside.refuse = null;
    await q('update session_work set work_until = least(work_until, now()) where finished_at is null');
    await Promise.all([a.do('sweep'), b.do('sweep')]);
    const [now] = await q('select * from sessions where id = $1', [c.first.id]);
    const left = there(c);
    is([heard(), await openWork(c), now.google_meet_link === link, now.google_calendar_event_id === key.split('|')[1], left.length, left[0]?.[1] === old, left[0]?.[1].start.dateTime.slice(0, 16)],
      [[2, 2], 0, true, true, 1, true, `${DAY2}T15:00`], '  it works again: the same link, its entry at the new time, no second entry or message');
  }

  // ── Moved away by staff, and exactly back by the client ───────────────────────────────────────
  if (!only.length || only.includes('back') || only.includes('move')) {
    const away = async () => {
      const c = await booked(a);
      good(await a.do('staffMove', { user: staff, params: { sessionId: c.first.id }, body: { scheduled_date: DAY, scheduled_time: '13:00:00' } }), 'staff move it');
      await until(() => there(c)[0]?.[1].start.dateTime.includes('T13:00') && of(c.n).whatsapps.length === c.base.whatsapps + 2, 'what follows the staff’s move');
      c.base = { ...c.base, mails: of(c.n).mails.length, whatsapps: of(c.n).whatsapps.length };
      return c;
    };
    const go = (p, c) => p.do('move', { user: c.user, params: { sessionId: c.first.id }, body: { new_date: DAY, new_time: '11:00:00', psychologist_id: c.therapist } });
    const ends = async (c) => {
      const [now] = await q('select * from sessions where id = $1', [c.first.id]);
      return [String(now.scheduled_time).slice(0, 5), there(c).map(([k, e]) => [k.split('|')[1] === now.google_calendar_event_id, e.hangoutLink === c.first.google_meet_link, now.google_meet_link === c.first.google_meet_link, e.start.dateTime.slice(0, 16)]),
        of(c.n).mails.length - c.base.mails, of(c.n).whatsapps.length - c.base.whatsapps, await openWork(c)];
    };
    const right = ['11:00', [[true, true, true, `${DAY}T11:00`]], 2, 2, 0];
    const plain = await away();
    await a.do('stop', { from: 'rpc/claim_' });
    good(await go(a, plain), 'back');
    await until(async () => !(await openWork(plain)), 'the work of the move back');
    const steps = (await a.do('stop', { from: 'nowhere' })).seen;
    is(await ends(plain), right, `staff move a session away and the client exactly back: its one entry stands at 11:00 again, with its link (${steps} requests)`);
    const cases = [];
    for (let at = 1; at <= steps; at += 1) cases.push(at);
    const wrong = [];
    const killed = [];
    const lane = async () => {
      for (let at = cases.shift(); at; at = cases.shift()) {
        const c = await away();
        const p = await koott();
        await p.do('stop', { from: 'rpc/claim_', at, when: 'after' });
        go(p, c);
        await Promise.race([p.ended, until(async () => (await ends(c)).join() === right.join(), `an end of ${at}`)]);
        p.kill();
        killed.push([at, c]);
      }
    };
    await Promise.all([lane(), lane(), lane()]);
    await later();
    await Promise.all([a.do('sweep'), b.do('sweep')]);
    // Killed after a message was written down as going out: nobody can know whether it left, so koott-b does
    // not send it a second time by itself, and staff hear of it (an email: a task; WhatsApp: a note on the
    // session, and one task). So one may be missing, only when it is noted so.
    await q("update whatsapp_messages set last_try_at = now() - interval '6 minutes' where state = 'sending'");
    good(await a.do('tidy'), 'the job whatsapp-record');
    const table = {};
    for (const [at, c] of killed) {
      const got = await ends(c);
      const steps1 = (await q("select steps from session_work where session_id = $1 and kind = 'moved'", [c.first.id]))[0].steps;
      const cut = (kind) => Object.entries(steps1).filter(([k, v]) => k.startsWith(kind) && v === 'may have arrived').map(([k]) => k.slice(kind.length));
      const [emails, whatsapps] = [cut('email:'), cut('whatsapp:')];
      const twice = [of(c.n).mails.slice(c.base.mails), of(c.n).whatsapps.slice(c.base.whatsapps)].some((l) => new Set(l).size !== l.length);
      const [{ whatsapp_error: note }] = await q('select whatsapp_error from sessions where id = $1', [c.first.id]);
      const [{ n: tasks }] = await q('select count(*)::int as n from tasks where auto_key like $1', [`%_email_not_known:${c.first.id}%`]);
      const [{ n: waTasks }] = await q('select count(*)::int as n from tasks where auto_key like $1', [`whatsapp_not_known:${c.first.id}:new-time:%`]);
      const noted = whatsapps.every((who) => String(note).includes(`${who}: not known`)) && tasks === emails.length && waTasks === (whatsapps.length ? 1 : 0);
      const fine = (sent, missing) => sent <= 2 && sent >= 2 - missing.length;
      if (JSON.stringify([got[0], got[1], got[4]]) !== JSON.stringify([right[0], right[1], 0]) || twice || !noted || !fine(got[2], emails) || !fine(got[3], whatsapps)) wrong.push([at, got, steps1, note, tasks, waTasks]);
      const kind = `${got[2]} emails${emails.length ? ` (${emails.length} not known)` : ''}, ${got[3]} WhatsApp${whatsapps.length ? ` (${whatsapps.length} not known)` : ''}`;
      table[kind] = (table[kind] || 0) + 1;
    }
    is(wrong, [], `  and the same, nobody told twice, and staff know of each message that may be missing, with the program killed after each of the ${killed.length} requests`);
    Object.entries(table).forEach(([kind, times]) => console.log(`       ${String(times).padStart(3)} × ${kind}`));
  }

  if (only.length && !only.includes('others')) return;

  // ── Moved away by the client, killed, and moved back by staff ─────────────────────────────────
  const back = await booked(a);
  const gone = await koott();
  await gone.do('stop', { from: 'rpc/claim_', at: 1, when: 'after' });
  PATHS.move.act(gone, back);
  await gone.ended;
  const moved = await a.do('staffMove', { user: staff, params: { sessionId: back.first.id }, body: { scheduled_date: DAY, scheduled_time: '11:00:00' } });
  check(!moved.threw && moved.status < 300, 'a client moves a session, the program is killed, and staff move it back', moved);
  await sleep(1500); // what follows the staff's answer
  await later();
  await b.do('sweep');
  const [is1] = await q('select * from sessions where id = $1', [back.first.id]);
  is([there(back).map(([k]) => k.split('|')[1]), await openWork(back)], [[is1.google_calendar_event_id], 0], '  one entry is there: the one the session has; no work is left');

  // ── A deleted client ─────────────────────────────────────────────────────────────────────────
  const left = await booked(a);
  const dead = await koott();
  await dead.do('stop', { from: 'rpc/claim_', at: 1, when: 'after' });
  PATHS.move.act(dead, left);
  await dead.ended;
  await later();
  const hold = [crypto.randomUUID()];
  const took = (await q('select take_session_work($1, $2, 90) as r', [left.first.id, hold[0]]))[0].r;
  const entries = took.work[0].details.entries;
  await q('insert into client_erasures (client_id, finished_at) values ($1, now())', [left.client]); // as erase_client ends (0080)
  const kept = (await q('select keep_session_work($1, $2, 90) as r', [left.first.id, hold[0]]))[0].r;
  const work = await q("select what ->> 'event' as event, what ->> 'psychologist_id' as therapist from client_erasure_work where client_id = $1 and kind = 'calendar' order by 1", [left.client]);
  const [{ finished_at: ended }] = await q('select finished_at from client_erasures where client_id = $1', [left.client]);
  is([(await q('select 1 from session_work where session_id = $1', [left.first.id])).length, kept, work.map((w) => [w.event, w.therapist]), ended],
    [0, false, [...entries].sort().map((e) => [e, left.therapist]), null], 'a deleted client: the work is gone, the program at it loses its hold, the old entries are the job’s');
  await b.do('sweep');
  is([of(left.n).mails.length, of(left.n).whatsapps.length], [left.base.mails, left.base.whatsapps], '  and nothing is sent');

  // ── Rows from before the upgrade ─────────────────────────────────────────────────────────────
  const old = await booked(a);
  await q("update sessions set notified_at = null, email_sent_at = null, whatsapp_sent_at = null, google_meet_link = null, status = 'rescheduled' where id = $1", [old.first.id]);
  const calls = outside.made;
  await b.do('sweep');
  is([outside.made - calls, of(old.n).mails.length - old.base.mails, of(old.n).whatsapps.length - old.base.whatsapps], [0, 0, 0], 'a session without a line, as a copied one: nothing is made or sent');

  // ── The next session of a package, twice at once, and the function’s rights ───────────────────
  const twice = await nextOf(await booked(a, { pack: true }));
  const two = await Promise.all([PATHS.next.act(a, twice), PATHS.next.act(b, twice)]);
  await until(async () => !(await openWork(twice)), 'the next session');
  is([two.map((r) => r.status).sort(), counts(twice, 'next')], [[200, 409], [1, 3, 2]], 'the next session asked for twice at once: one is booked, and told once');
  const rights = await q("select r, has_function_privilege(r, 'public.claim_next_session(uuid,date,date,text[],text[],timestamptz,text[],jsonb,jsonb)', 'execute') as may from unnest(array['anon', 'authenticated', 'service_role']) r");
  is(rights.map((r) => r.may), [false, false, true], 'claim_next_session of 0085: the service role’s only');
  const stored = JSON.stringify(await q('select * from session_work'));
  check(!/Meera|example\.test|meet\.|\+91/.test(stored), 'no name, address, number or link in session_work');
}

(async () => {
  let db;
  const run = require('./ownRun').ownRun('koott-work-paths', { plain: [55882, 55883] });
  run.atEnd(() => running.forEach((child) => child.kill('SIGKILL')));
  try {
    const ports = [await listen(world), await listen(interakt)];
    const s = stack.start(run.plain, { stdio: 'ignore' });
    settings = {
      PATH: process.env.PATH, NODE_ENV: 'test', LIVE_JOBS: 'on', KOOTT_ENV: 'local', TZ: 'UTC', CODE,
      DATABASE_URL: s.DATABASE_URL, DATABASE_API_URL: s.DATABASE_API_URL, DATABASE_API_KEY: s.DATABASE_API_KEY,
      SUPABASE_URL: 'http://127.0.0.1:9', SUPABASE_ANON_KEY: 'none', SUPABASE_SERVICE_ROLE_KEY: 'none',
      JWT_SECRET: 'prove', FRONTEND_URL: 'http://localhost:3000', ALLOWED_ORIGINS: 'http://localhost:3000',
      RAZORPAY_TEST_KEY_ID: 'rzp_test_proof', RAZORPAY_TEST_KEY_SECRET: SECRET, RAZORPAY_TEST_WEBHOOK_SECRET: SECRET,
      EMAIL_USER: 'koott@example.test', EMAIL_PASSWORD: 'none', EMAILS_OFF: 'off', COMPANY_ADMIN_EMAIL: 'staff@example.test',
      GOOGLE_CLIENT_ID: 'made-up', GOOGLE_CLIENT_SECRET: 'made-up', GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify({ client_email: 'robot@example.test', private_key: 'made-up' }),
      INTERAKT_API_KEY: 'made-up', OUTSIDE_PORT: String(ports[0]), INTERAKT_PORT: String(ports[1]),
    };
    db = new Client({ connectionString: s.DATABASE_URL });
    db.on('error', () => {});
    await db.connect();
    await prove(db, (process.argv[2] || '').split('|').filter(Boolean));
  } catch (err) {
    check(false, `stopped: ${err.stack}`, logs.join('').slice(-2500));
  } finally {
    running.forEach((child) => child.kill('SIGKILL'));
    if (db) await db.end().catch(() => {});
    [world, interakt].forEach((server) => { server.closeAllConnections(); server.close(); });
  }
  console.log(failed ? `${failed} failed` : 'all passed');
  process.exitCode = failed ? 1 : 0;
})();
