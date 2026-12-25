#!/usr/bin/env node
/**
 * Proves on a real Postgres what 0080 promises (story 5.8): a deleted client is nowhere in the database
 * any more, and no amount, date or number of finance has moved.
 *
 *   node deploy/local-aws/deleteClientProof.js              plain Postgres 17, about a minute
 *   node deploy/local-aws/deleteClientProof.js production   one that began as production's structure
 *   node deploy/local-aws/deleteClientProof.js supabase     Supabase's image
 *   SHOW=1 node ...                                         prints what koott-b logs
 *
 * Two made-up people have a row in every table that can hold a client, and in every column of it a mark
 * and the person's name, email and phone. One is deleted through the staff address. Then:
 *   the whole database, every row as text, is searched for the person
 *   every column that has to stay is compared, row by row, and the other person's rows whole
 *   finance's own answers, every screen and month, are compared before and after
 * It also proves the refusals, two deletions at once, a booking in the same moment (both ways round), a
 * payment that arrives afterwards, the work outside the database with a stop in between, and that the
 * person can come back as somebody new.
 *
 * koott-b runs in a process of its own that can reach only this proof's ports (flowGuard.cjs); Google,
 * Razorpay, mail and files are caught there. It makes its own database (koott-delete-client*) and
 * removes it at the end, pass or fail (ownRun.js). Exit 0 when all went as it should.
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
  const outside = { removed: [], events: [], rows: [], mails: 0, stopAfter: null };
  const count = () => { if (outside.stopAfter !== null) { outside.stopAfter -= 1; if (outside.stopAfter < 0) process.kill(process.pid, 'SIGKILL'); } };
  const silent = new Proxy({}, { get: (_t, k) => (k === 'then' || typeof k === 'symbol' ? undefined : async () => { outside.mails += 1; return { success: false }; }) });
  ['utils/emailService', 'utils/whatsapp'].forEach((m) => put(m, silent));
  put('utils/meetLinkService', { deleteCalendarEvent: async (event) => { outside.events.push(event); count(); return { success: event !== 'evt-stuck' }; } });
  put('config/razorpay', { getRazorpayInstance: () => ({ payments: { fetch: async (id) => ({ id, amount: 100000, amount_refunded: 0 }) } }), getRazorpayConfig: () => ({}) });
  const storage = at('utils/storage');
  storage.remove = async (bucket, keys) => { outside.removed.push(...keys.map((k) => `${bucket}/${k}`)); count(); return { data: [], error: null }; };
  storage.list = async (bucket, prefix) => ({ data: outside.removed.some((r) => r.startsWith(`${bucket}/${prefix}/`)) ? [] : [{ name: 'note.pdf' }], error: null });
  const google = at('services/googleSheets');
  let asked = null;
  google.openSpreadsheet = async () => ['2026-09', '2026-10', '2026-11', '2026-12'].map((title, i) => ({ sheetId: i + 1, title, columns: 29 }));
  google.readRanges = async (_id, ranges) => ranges.map((r) => (r.includes('2026-10') ? [['Session ID'], ['TOTAL'], [asked]] : [['Session ID'], ['TOTAL']]));
  google.change = async (_id, requests) => { outside.rows.push(JSON.stringify(requests)); count(); };
  const sheets = at('services/therapistSheets');
  const write = sheets.writeSession;
  sheets.writeSession = (id, o) => { asked = id; return write(id, o); };

  const user = { id: process.env.PROOF_ADMIN, role: 'superadmin', email: 'admin@staff.example.test' };
  const call = async (handler, req) => {
    let out;
    const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { out = { status: this.statusCode, body: b }; return this; }, set() { return this; }, setHeader() {} };
    await handler({ user, query: {}, params: {}, body: {}, headers: {}, baseUrl: '', method: 'GET', originalUrl: '/proof', ...req }, res);
    return out;
  };
  const DO = {
    remove: ({ userId, route }) => call(at(`controllers/${route || 'admin'}Controller`).deleteUser, { params: { userId }, method: 'DELETE' }),
    share: async ({ session, body }) => { // the address finance uses, with its own router
      const app = require('express')();
      app.use(require('express').json(), (req, _res, next) => { req.user = user; next(); });
      const layer = at('routes/finance').stack.find((l) => l.route?.path === '/sessions/:sessionId/commission' && l.route.methods.put);
      app.put(`/api/finance${layer.route.path}`, ...layer.route.stack.map((l) => l.handle));
      const server = app.listen(Number(process.env.PROOF_PORT), '127.0.0.1');
      await new Promise((resolve) => { server.once('listening', resolve); });
      try {
        const r = await fetch(`http://127.0.0.1:${process.env.PROOF_PORT}/api/finance/sessions/${session}/commission`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
        return { status: r.status, body: await r.json() };
      } finally { server.close(); }
    },
    ask: async (questions) => {
      const handlers = { ...at('controllers/financeController'), ...at('controllers/financialStatementsController'), settlements: at('controllers/razorpaySettlementController').getSummary, tds: at('controllers/tdsController').getTds };
      const out = {};
      for (const [name, handler, req] of questions) out[name] = await call(handlers[handler], req);
      return out;
    },
    snapshot: ([year, month]) => at('services/monthlyFinanceSnapshotService').generateMonthlySnapshot(year, month).then(() => null),
    captured: async ({ order, payment, amount }) => at('controllers/razorpayWebhookController').processPaymentCaptured({ payment: { entity: {
      id: payment, order_id: order, amount, currency: 'INR', status: 'captured', method: 'upi', fee: 2360, email: process.env.PROOF_EMAIL, contact: '+919876501234', created_at: Math.floor(Date.now() / 1000) } } }, `evt_${payment}`, true),
    job: () => at('jobs/clientErasureJob').runClientErasure(),
    autoTasks: () => at('services/autoTasksService').runAutoTasks(),
    signIn: async (email) => Boolean(await at('services/accountPasswords').findSignInAccount(email)),
    token: async ({ id, role }) => {
      const token = require('jsonwebtoken').sign({ userId: id, id, role }, process.env.JWT_SECRET, { expiresIn: '1h' });
      let next = false; let status = 200;
      const res = { status(c) { status = c; return this; }, json() { return this; } };
      await at('middleware/auth').authenticateToken({ headers: { authorization: `Bearer ${token}` }, cookies: {}, method: 'GET', path: '/proof', get: () => undefined }, res, () => { next = true; });
      return next ? 'in' : status;
    },
    stopAfter: async (n) => { outside.stopAfter = n; },
    outside: async () => outside,
  };
  process.on('message', async ({ n, name, args }) => {
    try { process.send({ done: n, out: await DO[name](args) }); } catch (err) { process.send({ done: n, error: err.stack || String(err) }); }
  });
  process.send({ ready: true });
}

// ── The proof ────────────────────────────────────────────────────────────────────────────────
const uuid = () => crypto.randomUUID();
const MARK = 'ZQMARK';
const words = (s) => String(s || '').split(' ').filter(Boolean);
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const TABLES = "select c.relname as t from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r' order by 1";

async function prove(which) {
  const { Client } = require('pg');
  const stack = require('./stack');
  const supabaseCopy = require('./supabaseCopy');
  const { KEPT } = require('../../__tests__/support/clientData.cjs');
  const run = require('./ownRun').ownRun(`koott-delete-client${which === 'plain' ? '' : `-${which}`}`, {
    ...(which === 'supabase' ? { supabase: [55644, 55645] } : { plain: which === 'plain' ? [55640, 55641] : [55642, 55643] }), ports: { nowhere: 55648, site: 55649, api: 55647 },
  });
  if (which === 'production') run.plain.production = true;
  const ports = run.plain || run.supabase;
  const removeAll = () => (which === 'supabase' ? supabaseCopy.remove(run.supabase) : stack.remove(ports, { stdio: 'ignore' }));
  const dir = run.folder;
  const clients = [];
  const programs = [];
  let failed = 0;
  let passed = 0;
  const say = (ok, what, detail) => {
    if (ok) passed += 1; else failed += 1;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok || detail === undefined ? '' : `\n       ${JSON.stringify(detail).slice(0, 1500)}`}`);
  };
  const same = (what, got, want) => say(JSON.stringify(got) === JSON.stringify(want), what, { got, want });
  /** A part that breaks off counts as failed, and the next one still runs. */
  const part = async (name, work) => { try { await work(); } catch (err) { say(false, `${name} broke off`, err.stack || String(err)); } };
  const stop = async () => {
    programs.forEach((p) => p.kill('SIGKILL'));
    await Promise.all(clients.map((c) => c.end().catch(() => {})));
    removeAll();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  run.atEnd(() => programs.forEach((p) => p.kill('SIGKILL')));
  try {
    removeAll();
    let db;
    if (which === 'supabase') {
      db = await supabaseCopy.start(run.supabase);
      if ((await require('../../scripts/migrate').run({ argv: [], connectionString: db.DATABASE_URL, out: () => {} })) !== 0) throw new Error('the migrations did not finish');
    } else db = stack.start(ports, { stdio: process.env.SHOW ? 'inherit' : 'ignore' });
    for (let i = 0; ; i += 1) {
      const r = await fetch(`${db.DATABASE_API_URL}/client_erasures?select=client_id&limit=1`, { headers: { authorization: `Bearer ${db.DATABASE_API_KEY}` } }).catch(() => ({}));
      if (r.ok) break;
      if (i > 150) throw new Error('PostgREST does not know the new table');
      await sleep(200);
    }
    const connect = async () => { const c = new Client({ connectionString: db.DATABASE_URL, statement_timeout: 30000 }); c.on('error', () => {}); await c.connect(); clients.push(c); return c; };
    const main = await connect();
    const q = async (sql, params) => (await main.query(sql, params)).rows;

    const columns = {};
    for (const c of await q("select table_name, column_name, data_type, is_nullable, column_default, is_generated from information_schema.columns where table_schema = 'public'")) (columns[c.table_name] = columns[c.table_name] || []).push(c);
    const insert = async (table, row, on = main) => {
      const keys = Object.keys(row).filter((k) => columns[table].some((c) => c.column_name === k));
      const value = (k) => (columns[table].find((c) => c.column_name === k).data_type === 'jsonb' && row[k] !== null ? JSON.stringify(row[k]) : row[k]);
      await on.query(`insert into public.${table} (${keys.map((k) => `"${k}"`).join(', ')}) values (${keys.map((_, i) => `$${i + 1}`).join(', ')})`, keys.map(value));
      return row;
    };

    const admin = uuid();
    const therapist = uuid();
    await insert('users', { id: admin, email: 'admin@staff.example.test', role: 'superadmin', name: 'Staff Admin' });
    await insert('psychologists', { id: therapist, first_name: 'Meera', last_name: 'Therapist', email: 'meera@therapist.example.test', is_active: true });
    await insert('doctor_commissions', { id: uuid(), psychologist_id: therapist, is_active: true, effective_from: '2026-01-01', doctor_commission_first_session: 500, doctor_commission_followup: 600,
      doctor_commission_first_session_package: 900, doctor_commission_followup_package: 900, commission_amounts: { individual: 400, package_3: 1800 }, doctor_commission_packages: { package_3_first_session: 900, package_3_followup: 900 } });
    const pack = uuid();
    await insert('packages', { id: pack, psychologist_id: therapist, name: 'Package of 3', package_type: 'package_3', session_count: 3, price: 4500 });
    const coupon = uuid();
    await insert('coupons', { id: coupon, code: 'WELCOME', discount_type: 'flat', discount_value: 100 });
    await insert('therapist_sheets', { psychologist_id: therapist, spreadsheet_id: 'sheet-1' });

    /** A row whose every other text and JSON names the person. */
    const marked = async (table, person, row) => {
      const kept = new Set([...words(KEPT[table]?.keep), ...Object.keys(KEPT[table]?.part || {})]);
      const text = `${MARK} ${person.first} ${person.last} ${person.email} ${person.phone}`;
      const full = { ...row };
      for (const c of columns[table] || []) {
        if (c.column_name in full || kept.has(c.column_name) || c.is_generated === 'ALWAYS') continue;
        if (c.data_type === 'text') full[c.column_name] = text;
        else if (c.data_type === 'jsonb') full[c.column_name] = { [MARK]: text, deep: [{ who: text, tel: Number(person.phone.slice(-10)) }] };
        else if (c.data_type === 'ARRAY') full[c.column_name] = [text];
        else if (c.data_type === 'integer' && c.is_nullable === 'YES' && !c.column_default) full[c.column_name] = 7;
      }
      return insert(table, full);
    };

    /** One made-up client with a past in every table. */
    async function somebody(p) {
      const id = { user: uuid(), client: uuid(), visit: uuid(), sessions: [], payments: [] };
      const file = (bucket, name) => `/api/files/${bucket}/${p.key}-${name}.pdf`;
      await marked('users', p, { id: id.user, email: p.email, role: 'client', phone_number: p.phone, name: `${p.first} ${p.last}`, google_id: `google-${p.key}`, profile_picture_url: `/api/images/profile-pictures/${p.key}.jpg`, is_active: true });
      await marked('clients', p, { id: id.client, user_id: id.user, email: p.email, phone_number: p.phone, first_name: p.first, last_name: p.last, child_name: `Child ${p.last}`, google_id: `google-${p.key}`, created_at: '2026-08-20T10:00:00+05:30' });

      const pay = async (over) => {
        const payment = uuid();
        const order = `order_${payment.slice(0, 12)}`;
        await marked('payments', p, {
          id: payment, client_id: id.client, psychologist_id: therapist, status: 'success', currency: 'INR', provider: 'razorpay', razorpay_order_id: order, razorpay_payment_id: `pay_${payment.slice(0, 12)}`,
          transaction_id: `TXN${payment.slice(0, 8)}1`, session_type: 'Individual Session', tax_amount: 0, receipt_url: null, booking_for: { name: `${p.first} ${p.last}` }, notes: `${MARK} ${p.first}`, reference_number: `${p.key}@okbank`,
          razorpay_params: { orderId: order, amount: 1, currency: 'INR', notes: { scheduledDate: '2026-10-01', clientName: `${p.first} ${p.last}`, clientEmail: p.email, clientId: id.client } },
          razorpay_response: { payment: { entity: { id: `pay_${payment.slice(0, 12)}`, method: 'upi', fee: 2360, tax: 360, email: p.email, contact: p.phone, vpa: `${p.key}@upi`, notes: { clientName: p.first }, card: { name: p.first } } } }, ...over,
        });
        id.payments.push(payment);
        return payment;
      };
      const hold = async (date, over = {}, paid = {}) => {
        const session = uuid();
        const booked = `${date.slice(0, 8)}01T09:00:00+05:30`;
        const row = await marked('sessions', p, {
          id: session, client_id: id.client, psychologist_id: therapist, session_type: 'Individual Session', status: 'completed', source: 'website', price: 1000, session_count: 1, scheduled_date: date,
          original_scheduled_date: date, scheduled_time: '10:00:00', created_at: booked, updated_at: booked, booking_created_at: booked, completion_date: `${date}T12:00:00+05:30`, booking_for: { name: p.first }, no_show_by: null, booked_by: 'website',
          package_cancel_rule: null, google_calendar_event_id: `evt-${session.slice(0, 8)}, evt-b-${session.slice(0, 8)}`, session_notes: `${MARK} see ${file('session-attachments', session.slice(0, 6))}`,
          wix_booking_id: null, wix_order_number: null, wix_payload: { bookingType: 'INDIVIDUAL', contactDetails: { firstName: p.first, email: p.email } }, whatsapp_retry_count: 0, sheet_synced_at: booked, therapist_session_sequence: 'first', ...over });
        id.sessions.push(session);
        if (paid) {
          const payment = await pay({ amount: row.price, session_id: session, created_at: booked, completed_at: booked, updated_at: booked, ...paid });
          await q('update public.sessions set payment_id = $1, updated_at = $3 where id = $2', [payment, session, booked]);
          const short = payment.replace(/\D/g, '').slice(0, 6);
          await marked('receipts', p, { id: uuid(), session_id: session, payment_id: payment, receipt_number: `R-${session}`, short_receipt_number: `RCP-${short}`, file_path: `old/${session}.pdf`, file_url: null, client_id: id.client, amount: row.price, currency: 'INR',
            receipt_details: { receipt_number: `RCP-${short}`, client_name: `${p.first} ${p.last}`, client_email: p.email, client_phone: p.phone, amount: row.price, payment_date: booked, psychologist_name: 'Meera Therapist', item_description: 'Individual Therapy', whatever_new: p.first } });
        }
        return session;
      };
      const settle = (session, koott, over = {}) => marked('commission_history', p, { id: uuid(), session_id: session, psychologist_id: therapist, session_amount: 1000, commission_amount: koott, payment_status: 'paid', notes: `MANUAL_COMMISSION_EDIT|SEQ:first ${MARK} ${p.first}`, created_at: '2026-10-05T10:00:00+05:30', ...over });

      const first = await hold('2026-09-10', { is_first_session: true }, { receipt_url: file('manual-bookings', 'proof'), provider: 'manual', razorpay_order_id: null, razorpay_payment_id: null });
      await settle(first, 500);
      await settle(await hold('2026-10-12'), 400, { notes: `${MARK}` });
      // A package of three, paid on its first session.
      const purchase = uuid();
      const group = [];
      for (const [i, date] of ['2026-10-14', '2026-10-21', '2026-11-04'].entries()) {
        group.push(await hold(date, { session_type: 'package_3', package_id: pack, package_group_id: purchase, package_session_number: i + 1, session_count: 3, price: i ? 0 : 4500 }, i ? null : { session_type: 'package_3', session_count: 3, package_id: pack }));
        await settle(group[i], i ? 0 : 1800, { session_amount: i ? 0 : 4500 });
      }
      const boughtBy = id.payments[id.payments.length - 1];
      await marked('client_packages', p, { id: purchase, client_id: id.client, psychologist_id: therapist, package_id: pack, first_session_id: group[0], package_type: 'package_3', total_sessions: 3, session_count: 3, remaining_sessions: 0, price: 4500, amount_paid: 4500, total_amount: 4500, status: 'completed', payment_id: boughtBy, purchased_at: '2026-10-01T10:00:00+05:30' });
      // Cancelled and paid back; a no-show with its fee; one cancelled that nobody paid; one cancelled late.
      const back = await hold('2026-11-10', { status: 'cancelled', completion_date: null }, { status: 'refunded' });
      await marked('refund_requests', p, { id: uuid(), session_id: back, payment_id: id.payments[id.payments.length - 1], client_id: id.client, psychologist_id: therapist, amount_paid: 1000, amount_suggested: 1000, amount_refunded: 1000, status: 'refunded', source: 'client', requested_by_type: 'client', requested_by_id: id.user, razorpay_refund_id: `rfnd_${back.slice(0, 12)}`, refunded_at: '2026-11-11T10:00:00+05:30', decided_by: admin });
      const away = await hold('2026-11-17', { status: 'no_show', no_show_by: 'client' });
      await settle(away, 400);
      await pay({ amount: 500, session_id: away, provider: 'manual', razorpay_order_id: null, razorpay_payment_id: null, notes: `No-show reschedule fee (additional payment collected before rescheduling a no-show session) ${MARK}`, created_at: '2026-11-18T09:00:00+05:30' });
      await hold('2026-11-20', { status: 'cancelled', completion_date: null }, null);
      await hold('2026-11-21', { status: 'cancelled', completion_date: null }); // too late for a refund: Koott keeps the money
      // An order never paid, and an assessment that was.
      id.unpaid = await pay({ amount: 1000, status: 'pending', razorpay_payment_id: null, created_at: '2026-12-01T09:00:00+05:30', completed_at: null });
      const assessment = uuid();
      const assessed = await pay({ amount: 700, session_type: 'assessment', created_at: '2026-11-22T09:00:00+05:30' });
      await marked('assessment_sessions', p, { id: assessment, assessment_id: null, client_id: id.client, user_id: id.user, psychologist_id: therapist, payment_id: assessed, email: p.email, first_name: p.first, last_name: p.last, amount: 700, status: 'completed', completion_date: '2026-11-25T10:00:00+05:30', scheduled_date: '2026-11-25', scheduled_time: '10:00:00', session_number: 1, google_calendar_event_id: `evt-assessment-${p.key}`, report: `${MARK} see ${file('session-attachments', 'assessment')}` });
      await q('update public.payments set assessment_session_id = $1 where id = $2', [assessment, assessed]);
      await marked('coupon_redemptions', p, { id: uuid(), coupon_id: coupon, client_id: id.client, session_id: first, payment_id: id.payments[0], original_amount: 1100, discount_amount: 100, final_amount: 1000 });
      for (const payment of id.payments.slice(0, 2)) await marked('booking_attribution', p, { payment_id: payment, client_id: id.client, psychologist_id: therapist, environment: 'production' });

      // What the person said, and where they were written down.
      const conversation = uuid();
      await marked('conversations', p, { id: conversation, client_id: id.client, psychologist_id: therapist, session_id: first });
      await marked('messages', p, { id: uuid(), conversation_id: conversation, sender_id: id.user, sender_type: 'client', content: `${MARK} ${p.first} ${file('session-attachments', 'chat')}` });
      await marked('free_assessments', p, { id: uuid(), client_id: id.client, user_id: id.user, psychologist_id: therapist, session_id: null, status: 'completed', scheduled_date: '2026-09-01', scheduled_time: '10:00' });
      await marked('slot_locks', p, { id: uuid(), client_id: id.client, psychologist_id: therapist, scheduled_date: '2026-10-12', scheduled_time: '10:00', status: 'SESSION_CREATED', slot_expires_at: '2026-10-01T10:00:00Z', order_id: `order_x_${p.key}`, date: '2026-10-12' });
      await marked('safety_alerts', p, { id: uuid(), client_id: id.client, raised_by_type: 'psychologist', raised_by_id: therapist, status: 'closed' });
      id.lead = uuid();
      await marked('leads', p, { id: id.lead, client_id: null, name: `${p.first} ${p.last}`, email: p.email.toUpperCase(), phone: p.phone.replace('+91', '0'), stage: 'converted', owner_type: 'user', owner_id: admin });
      await marked('booking_leads', p, { id: uuid(), phone: p.phone, client_id: null, status: 'open' });
      await marked('lead_attribution', p, { phone: p.phone, anonymous_id: id.visit, environment: 'production' });
      await marked('assessment_submissions', p, { id: uuid(), email: p.email, phone: p.phone, request_key: `key-${p.key}`, answers: { a: MARK }, assessment: 'x', dob: null, assessment_date: null });
      await marked('event_registrations', p, { id: uuid(), event_slug: 'x', user_id: id.user, email: p.email, phone: p.phone, whatsapp_e164: p.phone });
      await marked('newsletter_subscribers', p, { id: uuid(), email: p.email });
      await marked('email_verifications', p, { id: uuid(), email: p.email, expires_at: '2026-09-01' });
      await marked('phone_verifications', p, { id: uuid(), phone: p.phone, code_hash: 'x', expires_at: '2026-09-01' });
      await marked('account_lockouts', p, { id: uuid(), email: p.email });
      await insert('password_help_sent', { account: `users:${id.user}`, sent_at: '2026-09-01' });
      await insert('password_reset_sent', { account: `users:${id.user}`, sent_at: '2026-09-01' });
      await insert('password_links', { token_hash: `hash-${p.key}`, account_table: 'users', account_id: id.user, expires_at: '2026-09-01' });
      await marked('user_sessions', p, { id: uuid(), user_id: id.user, token_hash: `t-${p.key}`, expires_at: '2027-01-01' });
      await marked('revoked_tokens', p, { id: uuid(), user_id: id.user, token_hash: `r-${p.key}`, expires_at: '2027-01-01' });
      await marked('manual_booking_requests', p, { request_key: `request-${p.key}`, session_id: first, created_by: admin, steps: [MARK], work_by: null });
      await marked('whatsapp_messages', p, { id: uuid(), event: `reminder:${first}`, message_type: 'x', subject: `session:${first}`, recipient: 'client', sender: 'off', state: 'off' });
      await marked('notifications', p, { id: uuid(), user_id: id.user, type: 'x' });
      await marked('notifications', p, { id: uuid(), user_id: admin, type: 'x', client_id: id.client });
      await insert('analytics_identities', { anonymous_id: id.visit, user_id: id.user });
      await insert('analytics_events', { event_id: `e1-${id.visit.slice(-8)}`, event_name: 'page_view', occurred_at: '2026-09-01', anonymous_id: id.visit, user_id: null, page_path: '/x' });
      await insert('analytics_events', { event_id: `e2-${id.visit.slice(-8)}`, event_name: 'purchase', occurred_at: '2026-09-01', anonymous_id: id.visit, user_id: id.user, payment_id: id.payments[0], value: 1000 });
      await insert('visitor_attribution', { anonymous_id: id.visit, user_id: id.user, environment: 'production', fbclid: MARK });
      await insert('consent_records', { anonymous_id: id.visit, user_id: id.user, analytics: true, advertising: true, version: '1', source: 'banner' });
      await insert('analytics_outbox', { event_id: `o-${p.key}`, event_name: 'purchase', provider: 'meta', payment_id: id.payments[0], payload: { email: p.email }, status: 'sent' });
      await insert('slot_events', { psychologist_id: therapist, slot_date: '2026-09-10', slot_time: '10:00', event: 'booked', actor: 'client', actor_id: id.user, source: 'website', occurred_at: `2026-09-0${p.key.length}` });
      await insert('admin_inbox_seen', { user_id: admin, item_key: `lead:${id.lead}` });
      await insert('session_sheet_rows', { session_id: first, spreadsheet_id: 'sheet-1', waiting: false });
      // Logs: by the person, about the person, and naming the person.
      await insert('audit_logs', { id: uuid(), user_id: id.user, user_email: p.email, action: 'X', resource: 'session', resource_id: first, details: { note: p.first } });
      await insert('audit_logs', { id: uuid(), user_id: admin, user_email: 'admin@staff.example.test', action: 'RECORD_CHANGED', resource: 'client', resource_id: id.client, details: { field: 'phone_number', from: p.phone, to: MARK } });
      await insert('audit_logs', { id: uuid(), user_id: admin, user_email: 'admin@staff.example.test', action: 'EXPORT', resource: 'x', resource_id: 'x', endpoint: `/api/x?q=${p.email}`, details: { asked: `${p.first} ${p.last}` } });
      await insert('security_logs', { id: uuid(), event_type: 'x', user_id: id.user, details: { a: p.email } });
      if (columns.user_interaction_logs) await insert('user_interaction_logs', { id: uuid(), user_id: id.client, action: 'x', details: { a: p.email }, created_at: '2026-09-01' });
      if (columns.user_interaction_logs) await insert('user_interaction_logs', { id: uuid(), user_id: null, action: 'x', error_message: `for ${p.email}`, created_at: '2026-09-01' });
      if (columns.wix_bookings) {
        await marked('wix_bookings', p, { id: uuid(), wix_booking_id: `wix-${id.client.slice(-8)}`, client_email: p.email, client_phone: p.phone, price: '1000', status: 'CONFIRMED', synced_at: '2026-09-01', created_at: '2026-09-01', updated_at: '2026-09-01', start_time: null, end_time: null });
      }
      // Staff's own texts.
      const task = async (over) => { const t = uuid(); await insert('tasks', { id: t, title: `Call ${p.first} ${p.last}`, details: `${p.phone.replace(/(\d{5})(\d{5})$/, '$1 $2')} or ${p.email.toUpperCase()}`, checklist: [{ text: `Ask ${p.first} ${p.last}` }], assignee_type: 'user', assignee_id: admin, creator_type: 'system', ...over }); await insert('task_comments', { id: uuid(), task_id: t, author_type: 'user', author_id: admin, body: `${p.first} ${p.last} said yes` }); return t; };
      id.linkedTask = await task({ link_type: 'client', link_id: id.client, link_label: `${p.first} ${p.last}` });
      id.moneyTask = await task({ link_type: 'client', link_id: id.client, link_label: p.first, auto_key: `paid-nothing:${id.payments[0]}`, status: 'done', title: `Paid by ${p.first}` });
      id.otherTask = await task({});
      await insert('expenses', { id: uuid(), category: 'Refunds', description: `Taxi for ${p.first} ${p.last}`, amount: 250, total_amount: 250, date: '2026-10-10', status: 'approved', approval_status: 'approved', title: `for ${p.email}` });
      await insert('income_entries', { id: uuid(), source: 'Other', income_source: 'Other', description: `From ${p.first} ${p.last}`, amount: 90, date: '2026-10-11', created_by: admin });
      return id;
    }

    const ANNA = { key: 'zarintha', first: 'Zarintha', last: 'Quillfeather', email: 'zarintha.quill+a@person.example.test', phone: '+919876501234' };
    const BINU = { key: 'binu', first: 'Binu', last: 'Bystander', email: 'binu@person.example.test', phone: '+919812300045' };
    const anna = await somebody(ANNA);
    const binu = await somebody(BINU);

    const whole = async () => { const out = {}; for (const { t } of await q(TABLES)) out[t] = (await q(`select to_jsonb(x) as r from public."${t}" x order by to_jsonb(x)::text`)).map((x) => x.r); return out; };
    const PERSON = /ZQMARK|zarintha|quill|98765[ .()-]*01234/i;
    const naming = (all, pattern) => Object.entries(all).flatMap(([t, rows]) => rows.filter((r) => pattern.test(JSON.stringify(r))).map((r) => `${t}: ${(JSON.stringify(r).match(new RegExp(`"[^"]*":\\s*[^{}]{0,40}(?:${pattern.source})`, 'i')) || [''])[0].slice(0, 90)}`));

    const env = {
      PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: os.tmpdir(), TZ: 'UTC', NODE_ENV: 'development', KOOTT_ENV: 'local', LIVE_JOBS: 'off', EMAILS_OFF: 'on', SHEET_WRITING: 'on',
      DATABASE_URL: db.DATABASE_URL, DATABASE_API_URL: db.DATABASE_API_URL, DATABASE_API_KEY: db.DATABASE_API_KEY, ...(process.env.SHOW && { SHOW: '1' }),
      STORAGE_URL: `http://127.0.0.1:${run.ports.nowhere}`, STORAGE_KEY: 'proof-only', AUTH_URL: `http://127.0.0.1:${run.ports.nowhere}`, AUTH_KEY: 'proof-only', JWT_SECRET: 'proof-only-0123456789-0123456789-0123456789', FRONTEND_URL: `http://localhost:${run.ports.site}`,
      RAZORPAY_TEST_KEY_ID: 'rzp_test_proof', RAZORPAY_TEST_KEY_SECRET: 'proof-only', RAZORPAY_TEST_WEBHOOK_SECRET: 'proof-only',
      FLOW_PORTS: `${ports.dbPort},${ports.restPort},${run.ports.api}`, PROOF_PORT: String(run.ports.api), FLOW_LOG: path.join(dir, 'outside.log'), PROOF_ADMIN: admin, PROOF_EMAIL: ANNA.email,
    };
    const start = async () => {
      const p = fork(__filename, ['--program'], { env, cwd: ROOT, execArgv: ['-r', path.join(ROOT, '__tests__/support/noDotenv.cjs'), '-r', path.join(__dirname, 'flowGuard.cjs')], stdio: ['ignore', process.env.SHOW ? 'inherit' : 'ignore', 'pipe', 'ipc'] });
      programs.push(p);
      let text = '';
      p.stderr.on('data', (d) => { text += d; if (process.env.SHOW) process.stderr.write(d); });
      const open = new Map();
      let n = 0;
      await new Promise((resolve, reject) => {
        p.on('exit', (code) => { open.forEach((f) => f({ out: 'stopped' })); reject(new Error(`koott-b stopped (${code}): ${text.slice(-1500)}`)); });
        p.on('message', (m) => { if (m.ready) resolve(); else { open.get(m.done)?.(m); open.delete(m.done); } });
      });
      p.run = (name, args) => new Promise((resolve, reject) => { n += 1; open.set(n, (m) => (m.error ? reject(new Error(m.error)) : resolve(m.out))); p.send({ n, name, args }); });
      return p;
    };
    let koott = await start();

    // ── 1. Refused, and nothing changes ─────────────────────────────────────────────────────────
    const tomorrow = new Date(Date.now() + 26 * 3600 * 1000 + 330 * 60000).toISOString().slice(0, 10);
    const singles = anna.sessions[1];
    const plan = uuid();
    await insert('plans', { id: plan, slug: 'proof', name: 'Proof', kind: 'package', price: 3000, session_count: 3, validity_days: 90 });
    const bought = async (over = {}) => { // a plan of three, paid and with nothing booked from it
      const [payment, purchase] = [uuid(), uuid()];
      await insert('payments', { id: payment, client_id: anna.client, plan_id: plan, amount: 3000, status: 'success', razorpay_order_id: `order_${payment.slice(0, 8)}`, session_count: 3, created_at: '2026-12-02' });
      await insert('client_packages', { id: purchase, client_id: anna.client, plan_id: plan, payment_id: payment, session_count: 3, total_sessions: 3, price: 3000, amount_paid: 3000, status: 'active', expires_at: '2036-01-01', ...over });
      return async () => { await q('delete from public.client_packages where id = $1', [purchase]); await q('delete from public.payments where id = $1', [payment]); };
    };
    const change = (sql, params, undo, undoParams) => async () => { await q(sql, params); return () => q(undo, undoParams); };
    const CASES = [
      ['a refund waits', [['REFUND_OPEN', 1]], change("update public.refund_requests set status = 'pending' where client_id = $1", [anna.client], "update public.refund_requests set status = 'refunded' where client_id = $1", [anna.client])],
      ['a refund is on its way', [['REFUND_OPEN', 1]], change("update public.refund_requests set status = 'processing' where client_id = $1", [anna.client], "update public.refund_requests set status = 'refunded' where client_id = $1", [anna.client])],
      ['a time is held', [['PAYMENT_IN_PROGRESS', 1]], change("update public.slot_locks set status = 'SLOT_HELD', slot_expires_at = now() + interval '5 minutes' where client_id = $1", [anna.client], "update public.slot_locks set status = 'SESSION_CREATED', slot_expires_at = '2026-10-01T10:00:00Z' where client_id = $1", [anna.client])],
      ['an order was made a minute ago', [['PAYMENT_IN_PROGRESS', 1]], change("update public.payments set created_at = now() - interval '1 minute' where id = $1", [anna.unpaid], "update public.payments set created_at = '2026-12-01T09:00:00+05:30' where id = $1", [anna.unpaid])],
      ['Finance has not decided about a payment', [['PAYMENT_UNDECIDED', 1]], change("update public.tasks set status = 'todo' where id = $1", [anna.moneyTask], "update public.tasks set status = 'done' where id = $1", [anna.moneyTask])],
      ['a session tomorrow', [['SESSION_TO_COME', 1]], change("update public.sessions set status = 'booked', scheduled_date = $2, completion_date = null where id = $1", [singles, tomorrow], "update public.sessions set status = 'completed', scheduled_date = '2026-10-12', completion_date = '2026-10-12T12:00:00+05:30' where id = $1", [singles])],
      ['an assessment tomorrow', [['SESSION_TO_COME', 1]], change("update public.assessment_sessions set status = 'booked', scheduled_date = $2 where client_id = $1", [anna.client, tomorrow], "update public.assessment_sessions set status = 'completed', scheduled_date = '2026-11-25' where client_id = $1", [anna.client])],
      ['a session that passed and was not closed', [['SESSION_NOT_CLOSED', 1]], change("update public.sessions set status = 'booked' where id = $1", [singles], "update public.sessions set status = 'completed' where id = $1", [singles])],
      ['one of three package sessions was never booked', [['SESSIONS_LEFT', 1]], async () => {
        const [row] = await q('select to_jsonb(s) as r from public.sessions s where id = $1', [anna.sessions[4]]);
        await q('update public.sessions set client_id = null, package_group_id = null where id = $1', [anna.sessions[4]]);
        return () => q('update public.sessions set client_id = $2, package_group_id = $3 where id = $1', [anna.sessions[4], anna.client, row.r.package_group_id]);
      }],
      ['three sessions left in a plan', [['SESSIONS_LEFT', 3]], () => bought()],
      ['a session whose therapist was not paid', [['THERAPIST_NOT_PAID', 1]], change("update public.commission_history set payment_status = 'pending' where session_id = $1", [singles], "update public.commission_history set payment_status = 'paid' where session_id = $1", [singles])],
      ['a paid session whose therapist has no rate: ₹0, and nobody said that this is right', [['THERAPIST_NOT_PAID', 1]], async () => {
        const [other, session, payment] = [uuid(), uuid(), uuid()];
        await insert('psychologists', { id: other, first_name: 'Proof', last_name: 'Norate', email: `${other}@proof.invalid` });
        await insert('sessions', { id: session, client_id: anna.client, psychologist_id: other, session_type: 'Individual Session', session_count: 1, price: 900, status: 'completed', scheduled_date: '2026-10-20', scheduled_time: '09:00', whatsapp_retry_count: 0 });
        await insert('payments', { id: payment, client_id: anna.client, session_id: session, amount: 900, status: 'success' });
        await q('update public.sessions set payment_id = $2 where id = $1', [session, payment]);
        return async () => { await q('update public.sessions set payment_id = null where id = $1', [session]); await q('delete from public.payments where id = $1', [payment]); await q('delete from public.sessions where id = $1', [session]); await q('delete from public.psychologists where id = $1', [other]); };
      }],
      ['two reasons at once', [['REFUND_OPEN', 1], ['THERAPIST_NOT_PAID', 1]], async () => {
        await q("update public.refund_requests set status = 'failed' where client_id = $1", [anna.client]);
        await q("update public.commission_history set payment_status = 'pending' where session_id = $1", [singles]);
        return async () => { await q("update public.refund_requests set status = 'refunded' where client_id = $1", [anna.client]); await q("update public.commission_history set payment_status = 'paid' where session_id = $1", [singles]); };
      }],
    ];
    CASES.push(['a client cancelled a paid session, and the daily look has not made the request yet', [['REFUND_OPEN', 1]],
      change("update public.sessions set status = 'canceled', updated_at = now() where id = $1", [singles], "update public.sessions set status = 'completed' where id = $1", [singles])]);
    for (const [i, [what, reasons, make]] of CASES.entries()) await part(what, async () => {
      const undo = await make();
      const before = JSON.stringify(await whole());
      const out = await koott.run('remove', { userId: anna.user, route: i % 2 ? 'admin' : 'superadmin' });
      same(`refused: ${what}`, [out.status, out.body.success, out.body.code, (out.body.reasons || []).map((r) => [r.code, r.count])], [409, false, reasons[0][0], reasons]);
      say(before === JSON.stringify(await whole()), `  and nothing changed: ${what}`);
      await undo();
    });
    // Settled in another way: these must not stand in the way.
    const reasonsNow = async () => (await q('select public.client_erasure_reasons($1, $2) as r', [anna.client, []]))[0].r;
    let undo = await bought({ expires_at: '2026-12-03' });
    same('a plan that ended has nothing left', await reasonsNow(), []);
    await undo();
    undo = await bought();
    await q("update public.payments set status = 'refunded' where plan_id = $1", [plan]);
    same('a plan that was paid back has nothing left', await reasonsNow(), []);
    await undo();

    same('a client whose money is settled has nothing against it', await reasonsNow(), []);
    // Every open request counts, also one that the client's own list does not show.
    const [was] = await q('select to_jsonb(r) as r from public.refund_requests r where client_id = $1', [anna.client]);
    const unseen = [];
    let kinds = 0;
    for (const status of ['pending', 'processing', 'failed']) for (const source of ['client', 'system', 'staff', 'client_request']) for (const rule of [null, 'staff', 'share']) for (const online of [was.r.razorpay_payment_id, null]) for (const by of ['client', 'session', 'payment']) {
      kinds += 1;
      await q('update public.refund_requests set status = $2, source = $3, package_rule = $4, razorpay_payment_id = $5, client_id = $6, session_id = $7, payment_id = $8 where id = $1',
        [was.r.id, status, source, rule, online, by === 'client' ? anna.client : null, by === 'session' ? was.r.session_id : null, by === 'payment' ? was.r.payment_id : null]);
      if ((await reasonsNow())[0]?.code !== 'REFUND_OPEN') unseen.push([status, source, rule, Boolean(online), by]);
    }
    same(`${kinds} kinds of open refund requests refuse, whoever opened them`, unseen, []);
    await q('update public.refund_requests set status = $2, source = $3, package_rule = $4, razorpay_payment_id = $5, client_id = $6, session_id = $7, payment_id = $8 where id = $1',
      [was.r.id, was.r.status, was.r.source, was.r.package_rule, was.r.razorpay_payment_id, was.r.client_id, was.r.session_id, was.r.payment_id]);
    // A package staff sold, without a purchase row: known by its sessions.
    const [sold, soldPayment] = [uuid(), uuid()];
    await insert('sessions', { id: sold, client_id: anna.client, psychologist_id: therapist, session_type: 'package_3', session_count: 3, price: 4500, status: 'cancelled', scheduled_date: '2026-11-23', scheduled_time: '09:00', whatsapp_retry_count: 0 });
    same('a package that was cancelled and never paid has nothing left', await reasonsNow(), []);
    await insert('payments', { id: soldPayment, client_id: anna.client, session_id: sold, amount: 4500, status: 'success', session_type: 'package_3' });
    same('the same, paid: three are left', await reasonsNow(), [{ code: 'SESSIONS_LEFT', count: 3 }]);
    await q('delete from public.payments where id = $1', [soldPayment]);
    await q('delete from public.sessions where id = $1', [sold]);

    // ── 2. Two at the same moment ───────────────────────────────────────────────────────────────
    const [one, two] = [await connect(), await connect()];
    const waiting = async (n = 1) => { for (let i = 0; i < 100; i += 1) { if ((await q('select count(distinct pid)::int as n from pg_locks where not granted'))[0].n >= n) return true; await sleep(50); } return false; };
    const newSession = (id) => ({ id, client_id: anna.client, psychologist_id: therapist, session_type: 'Individual Session', status: 'booked', price: 1000, scheduled_date: tomorrow, scheduled_time: '10:00', whatsapp_retry_count: 0 });
    const booking = uuid();
    await one.query('begin');
    await insert('sessions', newSession(booking), one);
    const during = koott.run('remove', { userId: anna.user });
    say(await waiting(), 'a deletion waits for a booking that is being made');
    await one.query('commit');
    const refused = await during;
    same('  and then sees it', [refused.status, refused.body.code], [409, 'SESSION_TO_COME']);
    await q('delete from public.sessions where id = $1', [booking]);

    const ordering = uuid();
    await one.query('begin');
    await insert('payments', { id: ordering, client_id: anna.client, psychologist_id: therapist, amount: 1000, status: 'pending', razorpay_order_id: 'order_now' }, one);
    const meanwhile = koott.run('remove', { userId: anna.user });
    say(await waiting(), 'a deletion waits for an order that is being made');
    await one.query('commit');
    const stopped = await meanwhile;
    same('  and then sees it', [stopped.status, stopped.body.code], [409, 'PAYMENT_IN_PROGRESS']);
    await q('delete from public.payments where id = $1', [ordering]);

    // ── 3. The deletion, with a booking behind it ───────────────────────────────────────────────
    // A month's stored figures are finance's own copy: made before, compared after.
    for (const m of [9, 10, 11]) await koott.run('snapshot', [2026, m]);
    const MONTHS = [['2026-09-01', '2026-09-30'], ['2026-10-01', '2026-10-31'], ['2026-11-01', '2026-11-30'], ['2026-12-01', '2026-12-31'], ['2026-09-01', '2026-12-31']];
    const questions = [
      ...MONTHS.flatMap(([dateFrom, dateTo]) => {
        const query = { dateFrom, dateTo, limit: 500, includeUnpaid: 'true' };
        const name = `${dateFrom} to ${dateTo}`;
        return [
          [`${name} dashboard`, 'getDashboard', { query: { ...query, includeCharts: 'true' } }], [`${name} revenue`, 'getRevenue', { query }],
          [`${name} sessions booked`, 'getSessions', { query: { ...query, dateBasis: 'booked' } }], [`${name} sessions held`, 'getSessions', { query }],
          [`${name} earnings`, 'getCommissions', { query }], [`${name} profile`, 'getDoctorFinanceProfile', { params: { psychologistId: therapist }, query }],
          [`${name} bookings`, 'getDoctorBookings', { params: { psychologistId: therapist }, query }],
          [`${name} pending`, 'getPendingPayouts', { query }], [`${name} completed`, 'getDoctorPayouts', { query: { ...query, status: 'completed' } }],
          [`${name} profit and loss`, 'profitLoss', { query: { from: dateFrom, to: dateTo } }], [`${name} balance sheet`, 'balanceSheetReport', { query: { as_of: dateTo } }],
          [`${name} expenses`, 'getExpenses', { query }], [`${name} income`, 'getIncome', { query }], [`${name} payouts`, 'getPayouts', { query }],
          [`${name} settlements`, 'settlements', { query: { from: dateFrom, to: dateTo } }], [`${name} tds`, 'tds', { query: { fy: '2026' } }],
        ];
      }),
      ...anna.sessions.map((sessionId, i) => [`session ${i + 1}`, 'getSessionDetails', { params: { sessionId } }]),
      ['ever', 'getDashboard', { query: { allTime: 'true' } }],
    ];
    const financeBefore = await koott.run('ask', questions);
    const answered = Object.entries(financeBefore).filter(([, a]) => a?.status === 200).length;
    same(`finance answers all ${questions.length} questions`, Object.entries(financeBefore).filter(([, a]) => a?.status !== 200).map(([k, a]) => [k, a?.status, a?.body?.message]), []);
    const before = await whole();
    say(naming(before, PERSON).length > 60, `the person is in ${new Set(naming(before, PERSON).map((x) => x.split(':')[0])).size} tables before`);

    await two.query('begin');
    const nothing = (await two.query("select id from public.sessions where client_id = $1 and price = 0 and status = 'completed'", [anna.client])).rows.map((r) => r.id);
    const held = (await two.query('select public.erase_client($1, $2, $3, $4) as r', [anna.user, anna.client, admin, nothing])).rows[0].r;
    same('the database deletes the client', held.ok, true);
    const late = insert('sessions', newSession(uuid()), one).then(() => 'booked', (err) => err.code);
    say(await waiting(), 'a booking waits for a deletion that is running');
    await two.query('rollback');
    same('  the deletion came to nothing: the booking is made', await late, 'booked');
    same('  and the next deletion sees it', [(await koott.run('remove', { userId: anna.user })).status], [409]);
    await q("delete from public.sessions where client_id = $1 and status = 'booked'", [anna.client]);
    same('  a step that came to nothing left nothing', JSON.stringify(await whole()) === JSON.stringify(before), true);

    const both = await Promise.all([koott.run('remove', { userId: anna.user }), koott.run('remove', { userId: anna.user, route: 'superadmin' })]);
    same('two staff at the same moment: one deletes, the other hears it is gone', both.map((r) => r.status).sort(), [200, 404]);
    const answer = both.find((r) => r.status === 200)?.body || {};
    say(answer.data?.recordKept === true && answer.data.outside > 10, `the answer: ${answer.message}`, answer);
    const again = insert('sessions', newSession(uuid()), one).then(() => 'booked', (err) => err.code);
    same('a booking after it is refused by the database', await again, 'KB080');
    same('  and so is an order', await insert('payments', { id: uuid(), client_id: anna.client, amount: 5, status: 'pending' }, one).then(() => 'made', (err) => err.code), 'KB080');
    await sleep(300); // the audit entry

    // ── 4. Nowhere any more, and no figure moved ────────────────────────────────────────────────
    await part('part 4', async () => {
    const after = await whole();
    const { client_erasure_work: work, ...inside } = after;
    same('nowhere in the database is the person', naming(inside, new RegExp(PERSON.source.replace('ZQMARK|', ''), 'i')), []);
    const mineBefore = (t, r) => (t === 'clients' ? r.id === anna.client : r.client_id === anna.client || anna.payments.includes(r.payment_id) || anna.payments.includes(r.id) || anna.sessions.includes(r.session_id));
    const moved = [];
    let compared = 0;
    for (const [table, rules] of Object.entries(KEPT)) {
      for (const row of (before[table] || []).filter((r) => mineBefore(table, r))) {
        const key = table === 'booking_attribution' ? 'payment_id' : 'id';
        const now = after[table].find((r) => r[key] === row[key]);
        if (!now) { moved.push(`${table} gone`); continue; }
        for (const c of words(rules.keep).filter((k) => k in row && !(table === 'clients' && ['updated_at', 'erased_at'].includes(k)))) { compared += 1; if (JSON.stringify(row[c]) !== JSON.stringify(now[c])) moved.push(`${table}.${c}: ${JSON.stringify(row[c])} → ${JSON.stringify(now[c])}`); }
        for (const c of words(rules.empty).filter((k) => k in row)) if (now[c] !== null) moved.push(`${table}.${c} is not empty`);
      }
    }
    same(`${compared} kept values are what they were`, moved, []);
    const [paid] = after.payments.filter((r) => r.id === anna.payments[1]);
    same('a payment still says how it was paid and what Razorpay took', [paid.razorpay_response, paid.razorpay_params.notes, paid.notes, paid.reference_number], [{ payment: { entity: { id: paid.razorpay_payment_id, fee: 2360, tax: 360, method: 'upi' } } }, { clientId: anna.client, scheduledDate: '2026-10-01' }, null, null]);
    same('a proof that went is still known as staff\'s', after.payments.find((r) => r.id === anna.payments[0]).razorpay_params.notes.manual, true);
    same('the fee for the no-show is still known as one', after.payments.filter((r) => r.client_id === anna.client && r.notes).map((r) => r.notes), ['No-show reschedule fee']);
    same('a receipt keeps its number and amount, and names nobody', after.receipts.filter((r) => r.payment_id === anna.payments[0]).map((r) => [r.receipt_details.amount, 'client_name' in r.receipt_details, 'whatever_new' in r.receipt_details, r.receipt_details.receipt_number === r.short_receipt_number]), [[1000, false, false, true]]);
    same('a share typed by hand keeps its marks only', [...new Set(after.commission_history.filter((r) => anna.sessions.includes(r.session_id)).map((r) => r.notes))].sort(), ['MANUAL_COMMISSION_EDIT|SEQ:first', null].sort());
    const isBinu = (r) => /binu|98123/i.test(JSON.stringify(r)) || [binu.client, binu.user, ...binu.sessions, ...binu.payments].some((x) => JSON.stringify(r).includes(x));
    const others = (all) => Object.fromEntries(Object.entries(all).map(([t, rows]) => [t, rows.filter(isBinu)]));
    say(JSON.stringify(others(before)) === JSON.stringify(others(after)), `the other person's ${Object.values(others(before)).flat().length} rows are untouched`);
    same('the task about the client went, the one about money stays without a name', [after.tasks.some((t) => t.id === anna.linkedTask), after.tasks.find((t) => t.id === anna.moneyTask)?.title, after.tasks.find((t) => t.id === anna.otherTask)?.title], [false, 'Paid by [deleted client]', 'Call [deleted client]']);
    const visits = after.analytics_events.filter((e) => e.event_id.endsWith(anna.visit.slice(-8)));
    same('the two visits are still one visitor, that no browser is', [visits.length, new Set(visits.map((v) => v.anonymous_id)).size, visits.some((v) => v.anonymous_id === anna.visit || v.user_id)], [2, 1, false]);

    const forget = (text) => text.replaceAll(`${ANNA.first} ${ANNA.last}`, 'Deleted client').replaceAll(`"${ANNA.first}"`, '"Deleted"').replaceAll(`"${ANNA.last}"`, '"client"').replaceAll(JSON.stringify(ANNA.email), 'null').replaceAll(JSON.stringify(ANNA.phone), 'null');
    const financeAfter = await koott.run('ask', questions);
    /** Where two answers differ. What a person was shown by, and what was free text, is not money. */
    const differ = (a, b, at = '') => {
      if (JSON.stringify(a) === JSON.stringify(b)) return [];
      if (a && b && typeof a === 'object' && typeof b === 'object' && Array.isArray(a) === Array.isArray(b)) return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap((k) => differ(a[k], b[k], `${at}.${k}`));
      return [`${at.replace(/\.\d+(?=\.|$)/g, '')}: ${JSON.stringify(a)?.slice(0, 60)} → ${JSON.stringify(b)?.slice(0, 60)}`];
    };
    const NOT_MONEY = /\.(payment_proof_url|receipt_url|razorpay_params(\.[\w.]+)?|razorpay_response(\.[\w.]+)?|notes|client_notes|description|title|reference_number|phone_number|child_name|child_age|client_message|updated_at|user_id|user|email|timestamp|session_notes|summary|summary_notes|session_summary|report|feedback|client_feedback|google_[a-z_]+|file_url|booking_for|client_phone|user\.email|last_updated_at|[a-z_]*notes)$/;
    const changes = [...new Set(questions.flatMap(([name]) => differ(JSON.parse(forget(JSON.stringify(financeBefore[name]))), financeAfter[name]).map((d) => `${name.replace(/^[\d-]+ to [\d-]+ /, '')}${d}`)))];
    same(`finance answers the same after, in ${answered} answers`, changes.filter((c) => !NOT_MONEY.test(c.split(': ')[0])), []);
    console.log(`     only these texts are different: ${[...new Set(changes.map((c) => c.split(': ')[0].split('.').pop()))].sort().join(', ')}`);
    });

    // ── 5. Nobody signs in as the person, and nothing asks about them ───────────────────────────
    await part('part 5', async () => {
    same('no sign-in with the email', await koott.run('signIn', ANNA.email), false);
    same('a session that was open, and one made for the kept row, are not let in', [await koott.run('token', { id: anna.user, role: 'client' }), await koott.run('token', { id: anna.client, role: 'client' })], [401, 401]);
    same('the other person is let in', await koott.run('token', { id: binu.user, role: 'client' }), 'in');
    const tasks = async () => (await q("select count(*)::int as n from public.tasks where link_id = any($1)", [[anna.client, ...anna.sessions]]))[0].n;
    await koott.run('autoTasks');
    same('the automatic tasks leave a deleted client alone', await tasks(), 1); // the kept one about money
    });

    // ── 6. A payment that arrives afterwards ────────────────────────────────────────────────────
    await part('part 6', async () => {
    const [{ razorpay_order_id: order }] = await q('select razorpay_order_id from public.payments where id = $1', [anna.unpaid]);
    const notice = { order, payment: 'pay_late', amount: 100000 };
    const answers = [await koott.run('captured', notice), await koott.run('captured', notice)];
    same('Razorpay\'s notice is taken, twice', answers.map((a) => Boolean(a.closed || a.success)), [true, true]);
    const lateTask = await q("select title, details from public.tasks where auto_key = $1", [`paid-nothing:${anna.unpaid}`]);
    say(lateTask.length === 1 && /deleted before the payment arrived/.test(lateTask[0].details), 'Finance has one task about it', lateTask);
    await q("update public.payments set razorpay_response = $2 where id = $1", [anna.unpaid, JSON.stringify({ id: 'pay_late', method: 'upi', email: ANNA.email, contact: ANNA.phone })]);
    same('and the notice does not bring the email back', (await q('select status, razorpay_response as r from public.payments where id = $1', [anna.unpaid]))[0], { status: 'success', r: { id: 'pay_late', method: 'upi' } });
    });

    // ── 7. Outside the database, with a stop in between ─────────────────────────────────────────
    await part('part 7', async () => {
    const kinds = Object.fromEntries((await q('select kind, count(*)::int as n from public.client_erasure_work group by 1 order by 1')).map((r) => [r.kind, r.n]));
    say(['file', 'folder', 'calendar', 'sheet'].every((k) => kinds[k] > 0), `written down for outside: ${JSON.stringify(kinds)}`);
    same("  the assessment's calendar entry and file too, and nobody else's", (await q("select what ->> 'event' as event, what ->> 'key' as key from public.client_erasure_work where what::text like '%assessment%' order by kind")).map((r) => r.event || r.key), [`evt-assessment-${ANNA.key}`, `${ANNA.key}-assessment.pdf`]);
    await insert('client_erasure_work', { client_id: anna.client, kind: 'calendar', what: { event: 'evt-stuck', psychologist_id: therapist } });
    await koott.run('stopAfter', 3);
    same('koott-b stops in the middle of it', await koott.run('job'), 'stopped');
    const left = (await q('select count(*)::int as n from public.client_erasure_work'))[0].n;
    say(left > 0, `  ${left} are still to do`);
    koott = await start();
    for (let i = 0; i < 6; i += 1) await koott.run('job');
    same('the next runs finish all but the one Google refuses', (await q('select kind, what, tries from public.client_erasure_work')).map((r) => [r.kind, r.what.event, r.tries]), [['calendar', 'evt-stuck', 1]]);
    const outside = await koott.run('outside');
    say(outside.rows.length > 0 && outside.rows.every((r) => !PERSON.test(r)) && outside.rows.every((r) => r.includes('Deleted client')), `the therapist's sheet is written again without the person (${outside.rows.length} rows)`);
    same('not finished while one is left', (await q('select finished_at from public.client_erasures'))[0].finished_at, null);
    await q("update public.client_erasure_work set what = '{\"event\": \"evt-fine\"}', next_try_at = now()");
    await koott.run('job');
    say((await q('select finished_at from public.client_erasures'))[0].finished_at !== null, 'finished when nothing is left');
    });

    // ── 8. The same person comes back ───────────────────────────────────────────────────────────
    await part('part 8', async () => {
    const [newUser, newClient] = [uuid(), uuid()];
    await insert('users', { id: newUser, email: ANNA.email, phone_number: ANNA.phone, google_id: `google-${ANNA.key}`, role: 'client' });
    await insert('clients', { id: newClient, user_id: newUser, first_name: ANNA.first, last_name: ANNA.last, email: ANNA.email, phone_number: ANNA.phone, google_id: `google-${ANNA.key}` });
    const theirs = [];
    for (const [t, cs] of Object.entries(columns)) for (const c of cs.filter((x) => ['client_id', 'user_id'].includes(x.column_name) && x.data_type === 'uuid')) { const [{ n }] = await q(`select count(*)::int as n from public."${t}" where ${c.column_name} in ($1, $2)`, [newUser, newClient]); if (n && t !== 'clients') theirs.push(t); }
    same('the same email, phone and Google account make a new client with nothing of the old one', theirs, []);
    // With nothing to keep, nothing is kept.
    const gone = await koott.run('remove', { userId: newUser });
    same('a client without money leaves no row at all', [gone.status, gone.body.data?.recordKept, (await q('select 1 from public.clients where id = $1', [newClient])).length], [200, false, 0]);
    same('the first deletion stays written down beside it', (await q('select count(*)::int as n from public.client_erasures'))[0].n, 2);
    });

    // ── 9. The deletion comes first, and is finished while others wait for it ────────────────────
    await part('part 9', async () => {
    const three = await connect();
    const four = await connect();
    for (const money of [true, false]) {
      const [user, client, old] = [uuid(), uuid(), uuid()];
      const mail = `chitra-${money}@person.example.test`;
      await insert('users', { id: user, email: mail, role: 'client' });
      await insert('clients', { id: client, user_id: user, first_name: 'Chitra', last_name: 'Racer', email: mail });
      if (money) await insert('payments', { id: old, client_id: client, amount: 900, status: 'pending', razorpay_order_id: 'order_race', created_at: '2026-12-01' });
      await two.query('begin');
      const out = (await two.query('select public.erase_client($1, $2, $3, $4) as r', [user, client, admin, []])).rows[0].r;
      const ends = (p) => p.then(() => 'made', (err) => err.code);
      const session = ends(insert('sessions', { ...newSession(uuid()), client_id: client, scheduled_time: '15:00' }, one));
      const order = ends(insert('payments', { id: uuid(), client_id: client, amount: 1000, status: 'pending', razorpay_order_id: 'order_race_2' }, three));
      const notice = money ? ends(four.query("update public.payments set status = 'success', razorpay_response = $2 where id = $1", [old, JSON.stringify({ id: 'pay_race', email: mail })])) : null;
      const waited = await waiting(money ? 3 : 2);
      await two.query('commit');
      const got = [out.ok, out.record_kept, waited, await session, await order, await notice];
      // With nothing kept there is no client row to belong to: a foreign key refuses.
      same(`a booking and an order${money ? ', and a notice,' : ''} during a deletion wait for it, and nothing is booked (${money ? 'money stays' : 'no money'})`, got, money ? [true, true, true, 'KB080', 'KB080', 'made'] : [true, false, true, '23503', '23503', null]);
      same('  and nothing of theirs is there', [(await q('select 1 from public.sessions where client_id = $1', [client])).length, (await q('select status, razorpay_response as r from public.payments where client_id = $1', [client]))],
        [0, money ? [{ status: 'success', r: { id: 'pay_race' } }] : []]);
    }
    });

    // ── 10. Somebody else with the name, the child or the phone ─────────────────────────────────
    await part('part 10', async () => {
    const person = async (first, last, over = {}) => {
      const [user, client] = [uuid(), uuid()];
      const email = `p-${user.slice(0, 8)}@person.example.test`;
      await insert('users', { id: user, email, role: 'client', name: `${first} ${last}` });
      await insert('clients', { id: client, user_id: user, first_name: first, last_name: last, email, ...over });
      return { user, client };
    };
    const task = async (title, over = {}) => { const id = uuid(); await insert('tasks', { id, title, assignee_type: 'user', assignee_id: admin, creator_type: 'system', ...over }); return id; };
    const about = (p) => ({ link_type: 'client', link_id: p.client });
    const title = async (id) => (await q('select title from public.tasks where id = $1', [id]))[0]?.title;
    const remove = async (p) => { const r = await koott.run('remove', { userId: p.user }); return [r.status, r.body.data?.namesLeft]; };
    const paidTask = (key) => ({ auto_key: key, status: 'done' }); // a task about money stays

    const maria = await person('Maria', 'Jose');
    const thomas = await person('Maria', 'Jose Thomas');
    const file = (name) => `/api/files/session-attachments/${name}.pdf`;
    const session = (p, over) => insert('sessions', { id: uuid(), client_id: p.client, psychologist_id: therapist, session_type: 'Individual Session', status: 'cancelled', price: 0, scheduled_date: '2026-11-02', scheduled_time: '08:00', whatsapp_retry_count: 0, ...over });
    await session(maria, { report: `see ${file('of-maria')} and ${file('of-thomas')}`, client_note: file('typed-by-the-client') });
    await session(thomas, { report: `see ${file('of-thomas')}` });
    const [chat, paidBack, request] = [uuid(), uuid(), uuid()];
    await insert('conversations', { id: chat, client_id: maria.client, psychologist_id: therapist });
    await insert('messages', { id: uuid(), conversation_id: chat, sender_id: maria.user, sender_type: 'client', content: `look at ${file('pasted-in-the-chat')}` });
    await insert('payments', { id: paidBack, client_id: maria.client, amount: 1500, status: 'refunded', created_at: '2026-11-01' });
    await insert('refund_requests', { id: request, client_id: maria.client, payment_id: paidBack, amount_paid: 1500, amount_suggested: 1500, amount_refunded: 1500, status: 'refunded' });
    const his = await task('Refund Maria Jose Thomas 1500', about(thomas));
    const hers = await task('Call Maria Jose, not MARIA  JOSE THOMAS. Maria paid', { ...about(maria), ...paidTask(`paid-nothing:${paidBack}`) });
    const refund = await task('Refund failed for maria  jose', { link_type: 'url', link_url: `/admin/bookings?refund=${request}`, auto_key: `refund-failed:${request}:rfnd_1` });
    const loose = await task('Maria Jose rang about Friday');
    const expense = uuid();
    await insert('expenses', { id: expense, category: 'Fees', title: 'Fees', description: 'Anjali S Kumar, October', vendor_supplier: 'Anjali S Kumar', amount: 100, total_amount: 100, date: '2026-10-10' });
    const shop = uuid();
    await insert('expenses', { id: shop, category: 'Office', title: 'Chairs', description: 'Chairs', vendor_supplier: 'Asha Devi Stores', amount: 100, total_amount: 100, date: '2026-10-10' });
    await insert('psychologists', { id: uuid(), first_name: 'Anjali', last_name: 'S Kumar', email: 'anjali@therapist.example.test', is_active: true });

    same('a name inside another client\'s longer name: one text keeps it for staff to look at', await remove(maria), [200, 1]);
    same('  the other client\'s task is as it was', await title(his), 'Refund Maria Jose Thomas 1500');
    same('  in the client\'s own task the name goes, and the longer one stays whole', await title(hers), 'Call [deleted client], not MARIA  JOSE THOMAS. [deleted client] paid');
    same('  also in one known by the refund only', await title(refund), 'Refund failed for [deleted client]');
    say((await q("select 1 from public.client_erasure_work where client_id = $1 and kind = 'folder' and what ->> 'key' = $2", [maria.client, refund])).length === 1, '  and the files on that task are deleted too');
    same('  a text that can mean either is left', await title(loose), 'Maria Jose rang about Friday');
    same('  of the files only the client\'s own: not one of another client, nor a link typed or pasted', (await q("select what ->> 'key' as k from public.client_erasure_work where client_id = $1 and kind = 'file'", [maria.client])).map((r) => r.k), ['of-maria.pdf']);
    same('a client whose name begins a therapist\'s name', await remove(await person('Anjali', 'S')), [200, 0]);
    same('a client named as a supplier', await remove(await person('Asha', 'Devi')), [200, 0]);
    same('  the expenses are as they were', (await q('select description, vendor_supplier from public.expenses where id = any($1) order by 1', [[expense, shop]])), [{ description: 'Anjali S Kumar, October', vendor_supplier: 'Anjali S Kumar' }, { description: 'Chairs', vendor_supplier: 'Asha Devi Stores' }]);

    const family = { phone_number: '+919845011223' };
    const mother = await person('Rekha', 'Nair', { ...family, child_name: 'Nila Roy' });
    const father = await person('Suresh', 'Roy', { ...family, child_name: ' nila  ROY' });
    const fathers = await task('Nila Roy, 98450 11223', about(father));
    const mothers = await task('Nila Roy, 98450 11223, Rekha Nair', { ...about(mother), ...paidTask(`refund-package:${uuid()}`) });
    const lead = uuid();
    await insert('leads', { id: lead, name: 'Suresh Roy', phone: '9845011223', stage: 'new' });
    same('two parents of one child, with one phone: the father\'s text keeps the child', await remove(mother), [200, 1]);
    same('  his task and his lead are as they were, hers names nobody', [await title(fathers), (await q('select name from public.leads where id = $1', [lead]))[0]?.name, await title(mothers)],
      ['Nila Roy, 98450 11223', 'Suresh Roy', '[deleted client], [deleted client], [deleted client]']);

    // However the name is written: with a dot, a bracket, marks, a single letter, and wherever it stands.
    const NAMED = [['Leena', 'J.'], ['Rahul', '(Appu)'], ['Anu', 'S'], ['അനു', 'ദേവി'], ['Zoya', 'K. Pillai'], ['Renée', "D'Souza"], ['Asif-Ali', 'Khan']];
    for (const [first, last] of NAMED) {
      const who = await person(first, last);
      const full = `${first} ${last}`;
      const texts = [`${full} rang`, `Please call ${full}`, `The client (${full}) rang`, `${full}, about Friday`, `${full} and again ${full}!`, `Call ${first}  ${last} now`, `CALL ${full.toUpperCase()} NOW`, `"${full}": ask`, `one\n${full}\ntwo`];
      const ids = [];
      for (const [k, text] of texts.entries()) ids.push(await task(k % 2 ? text : 'Call back', { details: text, checklist: [{ text }] }));
      same(`${full}: gone from ${texts.length} texts of staff, 0 left`, await remove(who), [200, 0]);
      const left = await q("select title, details, checklist from public.tasks where id = any($1) and (concat_ws(' ', title, details, checklist::text) ~* $2 or details !~ '\\[deleted client\\]')", [ids, first]);
      same('  and the words around it are there', [left, (await q('select details from public.tasks where id = $1', [ids[3]]))[0].details], [[], '[deleted client], about Friday']);
    }
    // Without its dot, and a longer word that only begins like the name.
    const [bare, longer, english] = [await task('Leeba J rang, then Leeba J.'), await task('അനി ദേവിക വിളിച്ചു'), await task('Leeba Jacob rang')];
    same('without its dot it is the same name', [await remove(await person('Leeba', 'J.')), await title(bare), await title(english)], [[200, 0], '[deleted client] rang, then [deleted client]', 'Leeba Jacob rang']);
    same('a longer Malayalam word is left whole, and counted: it can be the name with an ending', [await remove(await person('അനി', 'ദേവി')), await title(longer)], [[200, 1], 'അനി ദേവിക വിളിച്ചു']);
    // Too plain to take out of everybody's texts: never 0 while one stands there.
    const [may, single] = [await task('May I call on Friday?'), await task('Sulochana rang')];
    same('a name that is also plain words is counted', [await remove(await person('May', 'I')), await title(may)], [[200, 1], 'May I call on Friday?']);
    same('a client with one name only: counted', [await remove(await person('Sulochana', '')), await title(single)], [[200, 1], 'Sulochana rang']);

    // ₹0 because no rate was found refuses; ₹0 that finance typed is a decision.
    const [noRate, soldTo, given] = [uuid(), await person('Devika', 'Settled'), uuid()];
    await insert('psychologists', { id: noRate, first_name: 'Proof', last_name: 'Withoutrate', email: `${noRate}@therapist.example.test` });
    await insert('payments', { id: given, client_id: soldTo.client, amount: 900, status: 'success', created_at: '2026-10-19' });
    const heldOne = uuid();
    await session(soldTo, { id: heldOne, psychologist_id: noRate, payment_id: given, status: 'completed', price: 900, scheduled_date: '2026-10-20' });
    same('a therapist without a rate: refused', await remove(soldTo), [409, null]);
    same('  finance types ₹0', (await koott.run('share', { session: heldOne, body: { commission_amount: 900, session_amount: 900, doctor_wallet: 0 } })).status, 200);
    same('  it is saved, and nothing is paid out by it', await q('select payment_status, commission_amount::int as koott, (select count(*)::int from public.payouts where psychologist_id = $2) as payouts from public.commission_history where session_id = $1', [heldOne, noRate]), [{ payment_status: 'pending', koott: 900, payouts: 0 }]);
    same('  and the client can be deleted', await remove(soldTo), [200, 0]);

    // A first name that very many have.
    await q("insert into public.clients (id, first_name, last_name) select gen_random_uuid(), 'Fathima', 'Number' || g from generate_series(1, 2000) g");
    const many = await person('Fathima', 'Zed');
    const own = await task(`${'Fathima Number7 and Fathima Zed. '.repeat(50)}`.trim().slice(0, 290), { ...about(many), ...paidTask(`refund-package:${uuid()}`) });
    const at = Date.now();
    const done = await remove(many);
    const took = Date.now() - at;
    say(done[0] === 200 && took < 4000 && /^Fathima Number7 and \[deleted client\]\./.test(await title(own)), `2,000 others with the same first name: ${took} ms`, [done, await title(own)]);
    });

    const reached = fs.existsSync(env.FLOW_LOG) ? fs.readFileSync(env.FLOW_LOG, 'utf8').trim() : '';
    same('nothing tried to reach the outside', reached, '');
    console.log(`\n${which}: ${passed} passed, ${failed} failed`);
  } finally { await stop(); }
  return failed ? 1 : 0;
}

if (process.argv[2] === '--program') program();
else {
  const which = process.argv[2] || 'plain';
  if (!['plain', 'production', 'supabase'].includes(which)) { console.error('Usage: node deploy/local-aws/deleteClientProof.js [plain | production | supabase]'); process.exit(1); }
  prove(which).then((code) => process.exit(code), (err) => { console.error(err); process.exit(1); });
}
