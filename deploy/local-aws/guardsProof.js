#!/usr/bin/env node
/**
 * Proves on a real Postgres what 0063 and utils/bookingGuard.js promise (story 5.8, criteria 1, 3, 4
 * and 10), when two programs ask at the same moment, and what guardsMoney.js adds: answers of
 * Razorpay that are lost, late or not yet listed; and guardsStops.js: a program killed at every single
 * write of a paid booking; and guardsCredit.js: one payment leads to one thing; and guardsOrders.js:
 * every kind of order the site makes, over HTTP, ended in every way. About five minutes a database on a quiet Mac:
 *
 *   node deploy/local-aws/guardsProof.js                plain Postgres, then the Supabase image
 *   node deploy/local-aws/guardsProof.js plain [case]   one of them, or only the cases named (a|b) (or: supabase)
 *   SHOW=1 node ...                                     prints what koott-b logs
 *   ROUNDS=5 node ...                                   fewer than 50 rounds of each case
 *   BEFORE=<folder> node ...                            instead: the release (guardsRelease.js), with
 *                                                       the koott-b in that folder as the code before
 *
 * Two processes, as the API and the worker are, run koott-b's own controllers against PostgREST; so
 * the lock in one program's memory (utils/therapistLock.js) cannot help. Razorpay is a ledger in
 * this process that pays back whatever it is asked, so only koott-b can stop a refund too many.
 *
 * The same moment is made, not hoped for: a third connection holds what both must pass. In half of
 * the rounds it is the lock that both must take (the therapist's, the purchase's, or the payment's
 * row); in the other half it is every write to the table they write, so that the first has read,
 * decided and is stopped at its last step. Both programs are started, have read the times or the
 * refunds, and wait; only when the database shows both waiting are they let go. Each of the two is
 * first in the queue in half of the rounds, so each case is proved both ways round. In
 * the cases marked "free run" nothing is held and both simply start together.
 *
 * It makes its own databases (koott-refund-guards-…, ownRun.js) and removes them at the end, pass or fail. No
 * other container is touched, no .env is read, and the two processes can reach only the proof's own
 * ports (flowGuard.cjs). Everybody is made up. Exit 0 when every round went as it should.
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { fork } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const ROUNDS = Number(process.env.ROUNDS) || 50;
const BEFORE = process.env.BEFORE && path.resolve(process.env.BEFORE);

// ── One of the two programs ──────────────────────────────────────────────────────────────────
function child() {
  const ROOT = process.env.PROOF_CODE;
  let asked = 0;
  const waiting = new Map();
  // guardsStops.js: every write has a number, and the program can be killed right after one of them,
  // or without one of them. Not armed, nothing changes.
  const steps = { names: [], answered: null, done: 0, busy: 0, mode: null, k: 0, armed: false };
  const die = () => process.send({ stopped: steps.names }, () => process.kill(process.pid, 'SIGKILL'));
  const never = () => new Promise(() => {});
  const step = async (name, go) => {
    if (!steps.armed) return go();
    steps.names.push(name);
    const n = steps.names.length;
    if (steps.mode === 'upto' && n > steps.k) return never();
    if (steps.mode === 'without' && n === steps.k) {
      let quiet = 0; // until what runs beside it is saved
      const wait = setInterval(() => { quiet = steps.busy ? 0 : quiet + 1; if (quiet === 6) { clearInterval(wait); die(); } }, 25);
      return never();
    }
    steps.busy += 1;
    const out = await go().finally(() => { steps.busy -= 1; steps.done += 1; });
    if (steps.mode === 'upto' && steps.done === steps.k) { die(); return never(); }
    return out;
  };
  const send = globalThis.fetch;
  globalThis.fetch = (input, options = {}) => {
    const method = (options.method || 'GET').toUpperCase();
    if (['GET', 'HEAD'].includes(method)) return send(input, options);
    return step(`${method} ${new URL(String(input.url || input)).pathname.split('/').slice(-2).join('/')}`, () => send(input, options));
  };
  const askParent = (what, args) => (what === 'refund' ? step('Razorpay refund', () => ask(what, args)) : ask(what, args));
  const ask = (what, args) => new Promise((resolve, reject) => {
    asked += 1;
    // As the SDK: a no has a status and Razorpay's words; no answer at all is a bare TypeError.
    waiting.set(asked, (v) => {
      if (v?.refused) reject(Object.assign(new Error(v.refused), { statusCode: 400, error: { description: v.refused } }));
      else if (v?.lost) reject(new TypeError("Cannot read properties of undefined (reading 'status')"));
      else resolve(v);
    });
    process.send({ ask: asked, what, args });
  });
  const put = (file, exports) => { const id = require.resolve(file); require.cache[id] = { id, filename: id, loaded: true, exports }; };
  const nothing = () => new Proxy({}, { get: (_t, k) => (k === 'then' ? undefined : async () => ({ success: true })) });
  put('razorpay', class {
    constructor() {
      this.api = { rq: { defaults: { headers: {} } } };
      this.orders = { create: (o) => askParent('order', o), fetchPayments: (id) => askParent('orderPayments', id) };
      this.payments = { all: (o) => askParent('allPayments', o), fetch: (id) => askParent('fetch', id), refund: (id, o) => askParent('refund', { id, ...o, key: this.api.rq.defaults.headers['X-Refund-Idempotency'] }), fetchMultipleRefund: (id, o) => askParent('refunds', { id, ...o }) };
      this.refunds = { fetch: (id) => askParent('oneRefund', id) };
    }
  });
  ['utils/emailService', 'utils/whatsapp', 'utils/meetLinkService', 'utils/userInteractionLogger', ...(process.env.CHANGE_LOG ? [] : ['utils/auditLogger']), 'services/sessionReminderService', 'services/receiptService']
    .forEach((m) => put(path.join(ROOT, m), nothing()));
  // With MEET=ask the proof decides how long a calendar call takes, and what happens during it.
  if (process.env.MEET === 'ask') put(path.join(ROOT, 'utils/meetLinkService'), new Proxy({}, { get: (_t, k) => (k === 'then' ? undefined : async (data) => askParent('meet', { call: k, data })) }));
  put(path.join(ROOT, 'utils/emailService'), new Proxy({}, { get: (_t, k) => (k === 'then' ? undefined : async (o) => { if (k === 'sendEmail') await askParent('mail', { to: o.to, subject: o.subject, about: o.about }); return { success: true }; }) }));
  ['log', 'warn', 'error', 'info'].forEach((k) => { console[k] = (...a) => { if (process.env.SHOW) process.stderr.write(`${k} ${a.map((x) => (typeof x === 'string' ? x : require('util').inspect(x))).join(' ')}\n`); }; });
  const at = (m) => require(path.join(ROOT, m));
  const HANDLERS = {
    order: () => at('controllers/paymentController').createPaymentOrder,
    move: () => at('controllers/clientController').rescheduleSession,
    staffMove: () => at('controllers/adminController').updateSession,
    cancel: () => at('controllers/clientController').cancelSession,
    staffCancel: () => at('controllers/sessionController').cancelRefundSession,
    bookNext: () => at('controllers/clientController').bookRemainingSession,
    noShow: () => at('controllers/sessionController').markSessionAsNoShow,
    packages: () => at('controllers/clientController').getClientPackages,
    refund: () => at('controllers/refundsController').refund,
    byHand: () => at('controllers/refundsController').manual,
    reject: () => at('controllers/refundsController').reject,
    refundList: () => at('controllers/refundsController').list,
    checkOne: () => at('controllers/refundsController').check,
    complete: () => at('controllers/sessionController').completeSession,
    del: () => at('controllers/sessionController').deleteSession,
    transfer: () => at('controllers/sessionController').transferSession,
    status: () => at('controllers/sessionController').updateSessionStatus,
    undo: () => at('controllers/sessionRevertController').revertSession,
    tUpdate: () => at('controllers/psychologistController').updateSession,
    tDelete: () => at('controllers/psychologistController').deleteSession,
    success: () => at('controllers/paymentController').handlePaymentSuccess,
    assess: () => at('controllers/assessmentBookingController').reserveAssessmentSlot,
    notice: () => at('controllers/razorpayWebhookController').handleRazorpayWebhook,
    staffNext: () => at('controllers/adminController').bookPackageNextSession,
    manual: () => at('controllers/adminController').createManualBooking,
    packagesLeft: () => at('controllers/adminController').getPackagesWithRemainingSessions,
    sessionById: () => at('controllers/sessionController').getSessionById,
    credit: () => at('controllers/clientController').bookSessionWithCredit,
    markPaid: () => at('controllers/financeController').markPayoutAsPaid,
  };
  const call = (name, req) => new Promise((resolve, reject) => {
    const res = { statusCode: 200, headersSent: false, locals: {}, status(c) { this.statusCode = c; return this; }, set() { return this; }, setHeader() { return this; }, on() { return this; }, json(body) { resolve({ status: this.statusCode, body }); return this; } };
    Promise.resolve(HANDLERS[name]()({ params: {}, query: {}, body: {}, headers: {}, get: () => undefined, ip: '127.0.0.1', originalUrl: '/', method: 'POST', ...req }, res)).catch(reject);
  });
  const DO = {
    pay: async (p) => ({ body: await at('controllers/razorpayWebhookController').processPaymentCaptured({ payment: { entity: p } }, 'proof', true) }),
    check: async () => ({ body: await at('services/autoTasksService').refundRequests({ id: 'finance' }) }),
    freeTimes: async (p) => ({ body: (await at('utils/sessionSlots').getBookableSlots(p.therapist, p.day, p.day, p.type)).flatMap((d) => d.slots.map((s) => s.time)) }),
    hook: async (p) => ({ body: await at('controllers/refundsController').refundWebhook(p.event, p.refund, p.payment) }),
    refundCheck: async () => ({ body: await at('utils/razorpayRefunds').checkOpenRefunds() }),
    allJobs: async () => {
      const out = [];
      for (const j of at('jobs/registry').JOBS) {
        try { await j.handler(); out.push({ name: j.name }); } catch (e) { out.push({ name: j.name, error: e.message || String(e) }); }
      }
      return { body: out };
    },
    stopAt: async (o) => { Object.assign(steps, { mode: o.mode || null, k: o.k || 0, armed: true }); return {}; },
    steps: async () => ({ body: steps.names.slice(0, steps.answered) }), // what comes after the answer is not the booking
    settled: async () => { for (let quiet = 0; quiet < 6; quiet = steps.busy ? 0 : quiet + 1) await new Promise((r) => { setTimeout(r, 25); }); return {}; },
    bookingJobs: async () => {
      for (const name of ['slot-lock-cleanup', 'booking-recovery', 'refund-check']) await at('jobs/registry').byName(name).handler();
      return {};
    },
    serve: async () => { at('server'); return {}; }, // guardsOrders.js: the whole API, over HTTP
    recover: async () => ({ body: await at('jobs/recoveryJob').runRecoveryJob() }),
  };
  process.on('message', async (m) => {
    if (m.answer) { waiting.get(m.answer)(m.value); waiting.delete(m.answer); return; }
    try {
      const out = DO[m.name] ? await DO[m.name](m.req) : await call(m.name, m.req);
      if (steps.armed && m.name !== 'stopAt') steps.answered ??= steps.names.length;
      process.send({ done: m.id, status: out.status, body: out.body });
    } catch (e) { process.send({ done: m.id, status: 0, body: { error: e.message || String(e) } }); }
  });
  // The code of today (BEFORE) has fewer of them.
  if (ROOT === path.join(__dirname, '..', '..')) Object.values(HANDLERS).forEach((h) => { if (typeof h() !== 'function') throw new Error(`no handler: ${h}`); });
  process.send({ ready: true });
}

// ── The proof ────────────────────────────────────────────────────────────────────────────────
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const uuid = () => crypto.randomUUID();
const istDay = (n) => new Date(Date.now() + 330 * 60000 + n * 864e5).toISOString().slice(0, 10);
const DAY = istDay(5);

async function prove(which, only) {
  const { Client } = require('pg');
  const stack = require('./stack');
  const supabaseCopy = require('./supabaseCopy');
  const migrate = require('../../scripts/migrate');
  const run = require('./ownRun').ownRun('koott-refund-guards', {
    ...(which === 'plain' ? { plain: [55610, 55611] } : { supabase: [55612, 55613] }), ports: { api: 55620, secondApi: 55621, nowhere: 55628, site: 55629 },
  });
  const { plain: PLAIN, supabase: SUPA } = run;
  const remove = () => (which === 'plain' ? stack.remove(PLAIN, { stdio: 'ignore' }) : supabaseCopy.remove(SUPA));
  const ports = PLAIN || SUPA;
  const dir = run.folder;
  const started = Date.now();
  let failed = 0;
  const say = (ok, what) => { if (!ok) failed += 1; console.log(`${ok ? 'ok  ' : 'FAIL'} ${which}: ${what}`); };
  const programs = [];
  const clients = [];
  const stop = async () => {
    programs.forEach((p) => p.kill('SIGKILL'));
    await Promise.all(clients.map((c) => c.end().catch(() => {})));
    remove();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  run.atEnd(() => programs.forEach((p) => p.kill('SIGKILL')));
  try {
    remove();
    let db;
    if (which === 'plain') db = stack.start(PLAIN, { stdio: 'ignore' });
    else {
      db = await supabaseCopy.start(SUPA);
      if ((await migrate.run({ argv: [], connectionString: db.DATABASE_URL, out: () => {} })) !== 0) throw new Error('the migrations did not finish');
      for (let i = 0; ; i += 1) {
        const r = await fetch(`${db.DATABASE_API_URL}/slot_locks?select=session_minutes&limit=1`, { headers: { authorization: `Bearer ${db.DATABASE_API_KEY}` } });
        if (r.ok) break;
        if (i > 100) throw new Error('PostgREST does not know the new columns');
        await sleep(200);
      }
    }
    const connect = async () => { const c = new Client({ connectionString: db.DATABASE_URL }); c.on('error', () => {}); await c.connect(); clients.push(c); return c; };
    const [main, holder] = [await connect(), await connect()];
    let line = Promise.resolve(); // one connection, one question at a time
    const q = async (sql, params) => {
      const asked = line.then(() => main.query(sql, params));
      line = asked.catch(() => {});
      return (await asked).rows;
    };
    const insert = async (table, row) => {
      const keys = Object.keys(row);
      await q(`insert into ${table} (${keys.join(', ')}) values (${keys.map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(row));
      return row;
    };

    // Razorpay: it remembers, and never says no. (Other files let it lose an answer, answer late, or list late.)
    const ledger = new Map(); // payment → { amount, refunds }
    const mails = [];
    const razorpay = {
      // Razorpay takes no order below 1 rupee
      order: (o) => (o.amount < 100 ? { refused: 'Order amount less than minimum amount allowed' } : { id: `order_${crypto.randomBytes(7).toString('hex')}`, amount: o.amount, currency: 'INR', receipt: o.receipt, status: 'created' }),
      fetch: (id) => ({ id, status: 'captured', amount: ledger.get(id)?.amount || 0, created_at: ledger.get(id)?.at, amount_refunded: (ledger.get(id)?.refunds || []).reduce((n, r) => n + r.amount, 0) }),
      orderPayments: () => ({ items: [] }),
      allPayments: () => ({ items: [] }),
      oneRefund: (id) => [...ledger.values()].flatMap((x) => x.refunds).find((r) => r.id === id) || { refused: 'The id provided does not exist' },
      meet: () => ({ success: false }),
      mail: (m) => { mails.push(m); return {}; },
      refunds: ({ id, skip = 0, count = 10 }) => ({ items: (ledger.get(id)?.refunds || []).slice(skip, skip + count) }),
      refund: ({ id, amount, notes }) => {
        if (!ledger.has(id)) ledger.set(id, { amount, refunds: [] });
        const r = { id: `rfnd_${crypto.randomBytes(7).toString('hex')}`, payment_id: id, amount, status: 'processed', notes: notes || {} };
        ledger.get(id).refunds.push(r);
        return r;
      },
    };
    const env = (more, code) => ({
      COMPANY_ADMIN_EMAIL: 'staff@example.test', // who hears of a payment for a taken time
      PROOF_CODE: code,
      PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: os.tmpdir(), TZ: 'UTC', NODE_ENV: 'development', KOOTT_ENV: 'local', LIVE_JOBS: 'off', EMAILS_OFF: 'on', REFUND_EMAILS: 'on',
      DATABASE_URL: db.DATABASE_URL, DATABASE_API_URL: db.DATABASE_API_URL, DATABASE_API_KEY: db.DATABASE_API_KEY,
      ...(process.env.SHOW && { SHOW: '1' }), STORAGE_URL: `http://127.0.0.1:${run.ports.nowhere}`, STORAGE_KEY: 'proof-only', AUTH_URL: `http://127.0.0.1:${run.ports.nowhere}`, AUTH_KEY: 'proof-only', JWT_SECRET: 'proof-only', FRONTEND_URL: `http://localhost:${run.ports.site}`,
      RAZORPAY_TEST_KEY_ID: 'rzp_test_proof', RAZORPAY_TEST_KEY_SECRET: 'proof-only', RAZORPAY_TEST_WEBHOOK_SECRET: 'proof-only',
      FLOW_PORTS: `${ports.dbPort},${ports.restPort}`, FLOW_LOG: path.join(dir, 'outside.log'), ...more,
    });
    const program = async (more = {}, code = ROOT) => {
      const p = fork(__filename, ['--program'], { env: env(more, code), execArgv: ['-r', path.join(ROOT, '__tests__/support/noDotenv.cjs'), '-r', path.join(__dirname, 'flowGuard.cjs')], cwd: code, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
      programs.push(p);
      let text = '';
      p.stderr.on('data', (d) => { text += d; if (process.env.SHOW) process.stderr.write(d); });
      let log = '';
      p.stdout.on('data', (d) => { log += d; });
      const open = new Map();
      let n = 0;
      await new Promise((resolve, reject) => {
        p.on('exit', (code) => reject(new Error(`a program stopped (${code}): ${text.slice(-1500)}`)));
        p.on('message', (m) => {
          if (m.ready) resolve();
          else if (m.stopped) p.steps = m.stopped;
          else if (m.ask) Promise.resolve(razorpay[m.what](m.args)).then((value) => { if (p.connected) p.send({ answer: m.ask, value }); });
          else { open.get(m.done)(m); open.delete(m.done); }
        });
      });
      p.said = () => log; // its log
      p.run = (name, req = {}) => new Promise((r) => { n += 1; open.set(n, r); p.send({ id: n, name, req }); });
      return p;
    };
    const [one, two] = await Promise.all([program({}, BEFORE || ROOT), program()]);

    // People, and a therapist with working hours for every round.
    let people = 0;
    const person = async (first) => {
      const [user, client] = [uuid(), uuid()];
      people += 1;
      const email = `${first.toLowerCase()}${people > 2 ? people : ''}@example.invalid`;
      await insert('users', { id: user, email, password_hash: 'x', role: 'client' });
      await insert('clients', { id: client, user_id: user, first_name: first, last_name: 'Example', phone_number: `+1202555${String(1000 + crypto.randomInt(9000))}`, email });
      return { client, first, email, user: { id: user, role: 'client', client_id: client, email } };
    };
    const [ravi, meera] = [await person('Ravi'), await person('Meera')];
    const staffId = uuid();
    await insert('users', { id: staffId, email: 'staff@example.invalid', password_hash: 'x', role: 'admin' });
    const staff = { id: staffId, role: 'admin', email: 'staff@example.invalid' };
    const HOURS = JSON.stringify(['9:00 AM', '10:00 AM', '11:00 AM', '12:00 PM', '1:00 PM', '2:00 PM', '3:00 PM', '4:00 PM']);
    let made = 0;
    const therapist = async () => {
      const id = uuid();
      made += 1;
      await insert('psychologists', { id, first_name: `T${made}`, last_name: 'Sample', email: `t${made}@example.invalid`, password_hash: 'x', individual_session_price: 1500, is_active: true, shown_on_site: true, slug: `t${made}-sample`, designation: 'Counselling Psychologist' });
      await insert('availability', { psychologist_id: id, date: DAY, time_slots: HOURS });
      return id;
    };
    const pack = async (t, type, price, count = 1) => (await insert('packages', { id: uuid(), psychologist_id: t, name: type, package_type: type, session_count: count, price })).id;
    const session = async (t, who, time, more = {}) => (await insert('sessions', { id: uuid(), psychologist_id: t, client_id: who.client, scheduled_date: DAY, scheduled_time: time, status: 'booked', session_type: 'Individual Session', price: 1500, ...more })).id;
    const order = (t, who, time, more = {}) => ['order', { user: who.user, body: { psychologistId: t, scheduledDate: DAY, scheduledTime: time, amount: 1500, sessionType: 'Individual Session', packageId: 'individual', clientName: who.first, clientEmail: who.email, clientPhone: '+12025550100', ...more } }];
    const move = (t, who, sid, time) => ['move', { user: who.user, params: { sessionId: sid }, body: { new_date: DAY, new_time: time, psychologist_id: t } }];
    const paid = (orderId, id = `pay_${crypto.randomBytes(7).toString('hex')}`) => { ledger.set(id, { amount: 150000, refunds: [] }); return ['pay', { id, order_id: orderId, amount: 150000, currency: 'INR', status: 'captured', method: 'card', fee: 3540 }]; };

    /** Both at once: held at `lock` until the database shows both waiting there, then let go. */
    let notTogether = 0;
    const both = async (locks, a, b, i) => {
      const flip = i % 2;
      const lock = locks && locks[Math.floor(i / 2) % locks.length];
      if (!lock) return Promise.all(flip ? [two.run(...a), one.run(...b)] : [one.run(...a), two.run(...b)]);
      await holder.query('begin');
      await holder.query(...lock);
      const { rows: [{ pid }] } = await holder.query('select pg_backend_pid() as pid');
      let finished = 0;
      const start = (p, what) => { const done = p.run(...what); done.then(() => { finished += 1; }); return done; };
      /** Until so many wait: for the holder, or behind somebody who does. */
      const waiting = async (want) => {
        for (const end = Date.now() + 5000; ;) {
          const [{ n }] = await q('select count(distinct pid)::int as n from pg_locks where not granted and pid <> $1', [pid]);
          if (n >= want) return true;
          if (finished || Date.now() > end) return false;
          await sleep(4);
        }
      };
      // Each of the two is the first in the queue in half of the rounds.
      const first = flip ? start(two, b) : start(one, a);
      const queued = await waiting(1);
      const second = flip ? start(one, a) : start(two, b);
      if (!queued || !(await waiting(2))) notTogether += 1;
      await holder.query('commit');
      return flip ? [await second, await first] : [await first, await second];
    };
    const writes = (tables) => [`lock table ${tables} in share mode`]; // reading goes on
    const atTherapist = (t) => [['select pg_advisory_xact_lock(hashtextextended($1, 0))', [`therapist:${t}`]], writes('sessions, slot_locks')];
    const atPurchase = (g) => [['select pg_advisory_xact_lock(hashtextextended($1, 0))', [`package:${g}`]], writes('sessions')];
    const atPayment = (p) => [['select 1 from payments where id = $1 for update', [p]], writes('refund_requests')];
    /** Live sessions and holds of a therapist that overlap each other, breaks counted: always none. */
    const LENGTH = "coalesce((select case when package_type like 'couple%' then 80 when package_type like 'psychiatry_15%' then 15 else 50 end from packages p where p.id = x.package_id), 50)";
    const overlaps = async (t) => (await q(`with busy as (
        select id::text as id, client_id, scheduled_time::text::time as s, ${LENGTH} as m from sessions x where psychologist_id = $1 and status in ('booked', 'rescheduled')
        union all select id::text, client_id, scheduled_time::text::time, coalesce(session_minutes, 50) from slot_locks where psychologist_id = $1 and status in ('SLOT_HELD', 'PAYMENT_PENDING', 'PAYMENT_SUCCESS') and slot_expires_at > now())
      select count(*)::int as n from busy a join busy b on a.id < b.id and a.s < b.s + make_interval(mins => b.m + 10) and b.s < a.s + make_interval(mins => a.m + 10)`, [t]))[0].n;

    const good = (r) => r.status === 200 && r.body.success !== false;
    const winner = (rs) => (good(rs[0]) === good(rs[1]) ? null : rs.findIndex(good));
    const count = async (sql, params) => (await q(`select count(*)::int as n from ${sql}`, params))[0].n;
    /** Two who want one time: exactly one gets it, the other is told by 409 and has nothing to pay. */
    const oneOfTwo = async (t, rs, orders) => {
      const w = winner(rs);
      const payments = await count("payments where psychologist_id = $1 and status = 'pending'", [t]);
      return { ok: w !== null && rs[1 - w].status === 409 && (await overlaps(t)) === 0 && payments === (orders ?? 1), won: w, detail: rs.map((r) => [r.status, r.body.message || r.body.error]) };
    };

    const CASES = {
      'two pay for the same time': async (i) => {
        const t = await therapist();
        return oneOfTwo(t, await both(atTherapist(t), order(t, ravi, '11:00:00'), order(t, meera, '11:00:00'), i));
      },
      'two pay for overlapping times (a couple’s 80 minutes from 10:30, 50 minutes from 11:00)': async (i) => {
        const t = await therapist();
        const couple = await pack(t, 'couple', 2500);
        return oneOfTwo(t, await both(atTherapist(t), order(t, ravi, '10:30:00', { packageId: couple, amount: 2500, sessionType: 'Couple Session' }), order(t, meera, '11:00:00'), i));
      },
      'one pays while the other moves a session there': async (i) => {
        const t = await therapist();
        const mine = await session(t, ravi, '09:00:00');
        const rs = await both(atTherapist(t), move(t, ravi, mine, '12:00:00'), order(t, meera, '12:00:00'), i);
        return oneOfTwo(t, rs, good(rs[1]) ? 1 : 0);
      },
      'two move a session to one time, one client and one staff': async (i) => {
        const t = await therapist();
        const [a, b] = [await session(t, ravi, '09:00:00'), await session(t, meera, '14:00:00')];
        return oneOfTwo(t, await both(atTherapist(t), move(t, ravi, a, '12:00:00'), ['staffMove', { user: staff, params: { sessionId: b }, body: { scheduled_date: DAY, scheduled_time: '12:20:00' } }], i), 0);
      },
      'one pays in the moment the other’s booking is finished, after its hold ran out': async (i) => {
        const t = await therapist();
        const held = (await one.run(...order(t, ravi, '11:00:00'))).body.data.orderId;
        await q("update slot_locks set slot_expires_at = now() - interval '1 minute' where order_id = $1", [held]);
        const pay = paid(held);
        const rs = await both(atTherapist(t), pay, order(t, meera, '11:00:00'), i);
        const [mine, theirs] = [rs[0].body.success === true, good(rs[1])];
        const back = ledger.get(pay[1].id).refunds.reduce((n, r) => n + r.amount, 0);
        const live = await count("sessions where psychologist_id = $1 and status = 'booked'", [t]);
        // Ravi has the session and Meera was told before paying; or Meera holds it and Ravi has all his money back.
        const ok = mine !== theirs && live === (mine ? 1 : 0) && back === (mine ? 0 : 150000) && (mine ? rs[1].status === 409 : true) && (await overlaps(t)) === 0;
        return { ok, won: mine ? 0 : 1, detail: [rs[0].body.message, rs[1].status, rs[1].body.message, `refunded ${back}`, `sessions ${live}`] };
      },
      'free run: one pays while the other’s booking, still held, is finished': async (i) => {
        const t = await therapist();
        const held = (await one.run(...order(t, ravi, '11:00:00'))).body.data.orderId;
        const pay = paid(held);
        const rs = await both(null, pay, order(t, meera, '11:00:00'), i);
        const live = await count("sessions where psychologist_id = $1 and status = 'booked'", [t]);
        return { ok: rs[0].body.success === true && rs[1].status === 409 && live === 1 && !ledger.get(pay[1].id).refunds.length, won: 0, detail: rs.map((r) => [r.status, r.body.message]) };
      },
      'two take a time just freed': async (i) => {
        const t = await therapist();
        const held = (await one.run(...order(t, ravi, '11:00:00'))).body.data.orderId;
        await one.run(...paid(held));
        const [{ id }] = await q('select id from sessions where psychologist_id = $1', [t]);
        const freed = await one.run(...(i % 2 ? move(t, ravi, id, '15:00:00') : ['cancel', { user: ravi.user, params: { sessionId: id }, body: {} }]));
        if (freed.status !== 200) return { ok: false, detail: freed };
        return oneOfTwo(t, await both(atTherapist(t), order(t, ravi, '11:00:00'), order(t, meera, '11:00:00'), i));
      },
      'two bookings of the last session of a package': async (i) => {
        const { t, group } = await purchase({ booked: 2 });
        const next = (time) => ['bookNext', { user: ravi.user, body: { package_id: group, scheduled_date: DAY, scheduled_time: time } }];
        const rs = await both(atPurchase(group), next('13:00:00'), next('15:00:00'), i);
        const w = winner(rs);
        return { ok: w !== null && rs[1 - w].status === 400 && (await count('sessions where package_group_id = $1', [group])) === 3, won: w, detail: rs.map((r) => [r.status, r.body.message]) };
      },
      'a cancelled session: the 15-minute check asks for its money while the client books its place again': async (i) => {
        const { t, group, sessions } = await purchase({ booked: 3 });
        await q("update sessions set status = 'canceled', updated_at = now() where id = $1", [sessions[1]]);
        const rs = await both(atPurchase(group), ['bookNext', { user: ravi.user, body: { package_id: group, scheduled_date: DAY, scheduled_time: '15:00:00' } }], ['check'], i);
        const [again, asked] = [await count("sessions where package_group_id = $1 and status = 'booked'", [group]) - 2, await count('refund_requests where session_id = $1', [sessions[1]])];
        await q("update sessions set updated_at = now() - interval '30 days' where psychologist_id = $1", [t]); // out of the next round's check
        return { ok: again + asked === 1 && (again ? rs[0].status === 200 : rs[0].status === 400), won: again ? 0 : 1, detail: [again, asked, rs.map((r) => [r.status, r.body.message || r.body])] };
      },
      'two refunds of one payment, together more than was paid: Refund and Refund': async (i) => refunds(i, 'refund', 'refund'),
      'the same: Refund and by hand': async (i) => refunds(i, 'refund', 'byHand'),
      'the same: by hand and by hand': async (i) => refunds(i, 'byHand', 'byHand'),
      'one refund pressed twice': async (i) => {
        const { payment, rzp, sessions } = await purchase({ booked: 3 });
        const [id] = await requests(payment, sessions.slice(0, 1));
        const rs = await both(atPayment(payment), press('refund', id, 1300), press('refund', id, 1300), i);
        const out = ledger.get(rzp).refunds.reduce((n, r) => n + r.amount, 0);
        return { ok: rs.filter(good).length === 1 && out === 130000, won: winner(rs), detail: [rs.map((r) => [r.status, r.body.message]), out] };
      },
    };
    async function purchase({ booked, type = 'package_3' }) {
      const t = await therapist();
      const p = await pack(t, type, 3900, 3);
      const [group, payment, rzp] = [uuid(), uuid(), `pay_${crypto.randomBytes(7).toString('hex')}`];
      ledger.set(rzp, { amount: 390000, refunds: [] });
      const sessions = [];
      await insert('client_packages', { id: group, client_id: ravi.client, psychologist_id: t, package_id: p, package_type: type, total_sessions: 3, remaining_sessions: 3 - booked, total_amount: 3900, amount_paid: 3900, status: 'active' });
      for (let n = 0; n < booked; n += 1) sessions.push(await session(t, ravi, `${String(9 + n).padStart(2, '0')}:00:00`, { package_id: p, package_group_id: group, session_count: 3, package_session_number: n + 1, price: n ? 0 : 3900, session_type: 'Package Session' }));
      await insert('payments', { id: payment, session_id: sessions[0], client_id: ravi.client, psychologist_id: t, package_id: p, amount: 3900, currency: 'INR', status: 'success', payment_method: 'card', transaction_id: `T${rzp}`, razorpay_order_id: `order_${rzp}`, razorpay_payment_id: rzp });
      await q('update sessions set payment_id = $1 where id = $2', [payment, sessions[0]]);
      await q('update client_packages set first_session_id = $1 where id = $2', [sessions[0], group]);
      return { t, group, payment, rzp, sessions, packageId: p };
    }
    const requests = async (payment, sessions, by = two) => {
      const ids = [];
      for (const s of sessions) {
        const r = await by.run('staffCancel', { user: staff, params: { sessionId: s }, body: {} });
        if (r.status !== 200) throw new Error(`cancel: ${JSON.stringify(r)}`);
        ids.push((await q('select id from refund_requests where session_id = $1', [s]))[0].id);
      }
      return ids;
    };
    const press = (how, id, amount) => [how, { user: staff, params: { id }, body: { amount, note: 'bank transfer' } }];
    async function refunds(i, a, b) {
      const { payment, rzp, sessions } = await purchase({ booked: 3 });
      const ids = await requests(payment, sessions.slice(0, 2));
      // ₹2,600 and ₹1,300.01: each alone is within ₹3,900, together one paisa past it.
      const rs = await both(atPayment(payment), press(a, ids[0], 2600), press(b, ids[1], 1300.01), i);
      const [{ total }] = await q("select coalesce(sum(amount_refunded), 0)::float as total from refund_requests where payment_id = $1 and status in ('processing', 'refunded')", [payment]);
      const sent = ledger.get(rzp).refunds.reduce((n, r) => n + r.amount, 0) / 100;
      const w = winner(rs);
      const told = w !== null && rs[1 - w].status === 400 && /^Only ₹[\d,.]+ of this payment is left to refund\.$/.test(rs[1 - w].body.message);
      return { ok: told && total <= 3900 && sent <= 3900, won: w, detail: [rs.map((r) => [r.status, r.body.message]), total, sent] };
    }

    if (BEFORE) {
      await require('./guardsRelease').run({
        q, insert, uuid, sleep, one, two, both, writes, say, which, only, ROUNDS, DAY, therapist, pack, session, order, move, paid, purchase, requests, press, overlaps, count, good, ledger, razorpay, ravi, meera, staff,
        reload: async (there) => {
          await q("notify pgrst, 'reload schema'");
          for (let i = 0; ; i += 1) {
            const r = await fetch(`${db.DATABASE_API_URL}/rpc/package_places_used?p_group=${uuid()}`, { headers: { authorization: `Bearer ${db.DATABASE_API_KEY}` } });
            if (r.ok === there) return;
            if (i > 100) throw new Error('PostgREST does not see the change');
            await sleep(200);
          }
        },
      });
    }
    if (!BEFORE) {
      Object.assign(CASES, require('./guardsMoney').cases({
        q, insert, one, two, both, program, therapist, pack, session, order, move, paid, purchase, requests, press, overlaps, count, good, winner, ledger, mails, razorpay, ravi, meera, staff, uuid, writes, sleep, DAY,
      }), require('./guardsDecisions').cases({
        q, insert, one, two, both, program, therapist, pack, session, order, paid, purchase, requests, press, count, good, winner, ledger, razorpay, ravi, meera, staff, uuid, writes, sleep, atPurchase, DAY, ROUNDS,
      }), require('./guardsStops').cases({
        q, one, two, program, therapist, pack, session, order, paid, count, ledger, razorpay, ravi, meera, staff, mails,
      }), require('./guardsCredit').cases({
        q, one, two, both, program, therapist, pack, session, order, paid, count, ledger, razorpay, ravi, meera, staff, uuid, writes, press, DAY,
      }), require('./guardsOrders').cases({
        q, holder, ownPorts: run.ports, insert, program, therapist, pack, count, ledger, razorpay, person, staff, uuid, sleep, DAY,
        databaseUrl: db.DATABASE_URL,
        // The database's own superuser, inside this run's container.
        superuser: (sql) => supabaseCopy.docker(['exec', '-i', PLAIN ? `${PLAIN.project}-db-1` : `${SUPA.name}-db`, 'sh', '-c', `PGPASSWORD="$POSTGRES_PASSWORD" exec psql -qAt -v ON_ERROR_STOP=1 -h 127.0.0.1 -U ${PLAIN ? 'postgres' : 'supabase_admin'} -d ${PLAIN ? 'koott' : 'postgres'}`], { input: sql }).trim(),
      }));
    }
    for (const [name, round] of Object.entries(BEFORE ? {} : CASES).filter(([n]) => !only || only.split('|').some((part) => n.includes(part)))) {
      const begun = Date.now();
      const won = [0, 0];
      const wrong = [];
      notTogether = 0;
      const rounds = round.once ? 1 : ROUNDS;
      for (let i = 0; i < rounds; i += 1) {
        const r = await round(i).catch((e) => ({ detail: `stopped: ${e.stack}` })); // the next cases still run
        if (r.ok) won[r.won ?? 0] += 1; else wrong.push(r.detail);
      }
      if (round.once) { say(!wrong.length, `${name}${round.rows ? `: ${round.rows} rows, ${((Date.now() - begun) / 1000).toFixed(0)} s` : ''}${wrong.length ? `\n       ${JSON.stringify(wrong[0])}` : ''}`); continue; }
      const held = name.startsWith('free run') ? 'started together' : `${ROUNDS - notTogether} of ${ROUNDS} with both seen waiting`;
      // eitherWay (guardsCredit.js): with one of the two first, the other is answered without waiting.
      const together = round.eitherWay ? notTogether > 0 && notTogether <= ROUNDS * 0.7 : !notTogether;
      say(!wrong.length && together, `${name}: ${ROUNDS - wrong.length} of ${ROUNDS} right (first ${won[0]}, second ${won[1]}); ${held}; ${((Date.now() - begun) / 1000).toFixed(0)} s${wrong.length ? `\n       ${wrong.slice(0, 3).map((w) => JSON.stringify(w)).join('\n       ')}` : ''}`);
    }

    // Criterion 1's table, under each setting.
    if (!BEFORE && (!only || only === 'table')) {
      console.log(`     ${which}: Ravi's ₹3,900 for three; one of them is cancelled`);
      console.log('     setting    | who    | session | request | suggested | Razorpay asked | left to book');
      const WANT = { staff: [1, 1300, 0, 0], share: [1, 1300, 1, 0], give_back: [0, 0, 0, 1] };
      for (const setting of ['staff', 'share', 'give_back']) {
        const p = await program({ PACKAGE_SESSION_REFUND: setting });
        const wrong = [];
        for (const who of ['client', 'staff']) {
          for (const n of [0, 1, 2]) {
            const { group, payment, rzp, sessions } = await purchase({ booked: 3 });
            const res = await p.run(who === 'client' ? 'cancel' : 'staffCancel', { user: who === 'client' ? ravi.user : staff, params: { sessionId: sessions[n] }, body: {} });
            const rows = await q('select amount_suggested::float as s from refund_requests where payment_id = $1', [payment]);
            const [{ used }] = await q('select package_places_used($1) as used', [group]);
            const got = [rows.length, rows[0]?.s || 0, ledger.get(rzp).refunds.length, 3 - used];
            if (res.status !== 200 || JSON.stringify(got) !== JSON.stringify(WANT[setting])) wrong.push([who, n + 1, res.status, res.body.message, got]);
            console.log(`     ${setting.padEnd(10)} | ${who.padEnd(6)} | A${n + 1}      | ${got[0]}       | ₹${String(got[1]).padEnd(8)} | ${String(got[2]).padEnd(14)} | ${got[3]}`);
          }
        }
        say(!wrong.length, `PACKAGE_SESSION_REFUND=${setting}${wrong.length ? `: ${JSON.stringify(wrong)}` : ''}`);
        p.removeAllListeners('exit');
        p.kill('SIGKILL');
      }
    }
    say(!fs.existsSync(path.join(dir, 'outside.log')), 'no process tried to reach an outside host');
  } catch (e) {
    say(false, `stopped: ${e.stack}`);
  } finally {
    await stop();
  }
  console.log(`     ${which}: ${Math.round((Date.now() - started) / 1000)} s; machine load ${os.loadavg()[0].toFixed(1)}`);
  return failed;
}

if (process.argv[2] === '--program') child();
else {
  const [which, only] = process.argv.slice(2);
  if (which && !['plain', 'supabase'].includes(which)) { console.error('Usage: node deploy/local-aws/guardsProof.js [plain | supabase] [case]'); process.exit(1); }
  (async () => {
    let failed = 0;
    for (const w of which ? [which] : ['plain', 'supabase']) failed += await prove(w, only);
    console.log(failed ? `${failed} FAILED` : 'All passed');
    process.exit(failed ? 1 : 0);
  })();
}
