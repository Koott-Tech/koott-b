#!/usr/bin/env node
/**
 * Proves on a real Postgres what 0071 and services/staffBookings.js promise (story 5.3, criteria 2 to 4
 * and 7 to 12) and what 0079 promises (Book next without a plan), services/shareMissingTasks.js (sessions without a share) and services/payoutsWithoutARate.js (payouts that wait for a rate), with two programs at the same moment and a program killed at every write:
 *
 *   node deploy/local-aws/dailyToolsProof.js            plain Postgres, about three minutes
 *   node deploy/local-aws/dailyToolsProof.js supabase   the same on Supabase's image
 *   node deploy/local-aws/dailyToolsProof.js before <folder of koott-b from before this story>
 *                                                       that koott-b on a database without and with 0071
 *   ROUNDS=4 node ...                                   fewer than 10 rounds of each race
 *   SHOW=1 node ...                                     prints what koott-b logs
 *
 * Two processes run koott-b's own controllers against PostgREST. Everything that would leave them
 * (email, WhatsApp, Google) is caught and counted here. The same moment is made: a third connection
 * holds the table both must write, until the database shows both waiting. It makes its own database
 * (koott-daily-tools-…, ownRun.js) and removes it at the end, pass or fail; no other container is touched and no
 * .env is read. Everybody is made up. Exit 0 when all went as it should.
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { fork } = require('child_process');

const ROOT = process.env.PROOF_ROOT || path.join(__dirname, '..', '..');
const ROUNDS = Number(process.env.ROUNDS) || 10;
const REQUEST_MS = 60 * 1000; // one call of a program

// ── One of the two programs ──────────────────────────────────────────────────────────────────
function child() {
  const at = (m) => require(path.join(ROOT, m));
  const stops = { at: null, n: 0 };
  const die = () => process.send({ stopped: true }, () => process.kill(process.pid, 'SIGKILL'));
  const send = globalThis.fetch;
  // Killed right after its write number `at` (0: before the first one).
  globalThis.fetch = async (input, options = {}) => {
    const read = ['GET', 'HEAD'].includes((options.method || 'GET').toUpperCase());
    if (stops.at === null || read) return send(input, options);
    if (stops.at === 0) { die(); return new Promise(() => {}); }
    const out = await send(input, options);
    stops.n += 1;
    if (stops.n === stops.at) { die(); return new Promise(() => {}); }
    return out;
  };
  const put = (file, exports) => { const id = require.resolve(file); require.cache[id] = { id, filename: id, loaded: true, exports }; };
  let events = 0;
  const ANSWERS = {
    generateSessionMeetLink: () => { events += 1; return { success: true, meetLink: `https://meet.google.com/p${process.pid}-${events}`, eventId: `evt_${process.pid}_${events}`, eventLink: 'https://calendar.example.invalid/e' }; },
    // Answers as utils/emailService.js does: which copy went. Without that the booking's work sends again.
    sendSessionConfirmation: async ({ sendOnly = ['client', 'therapist', 'staff'], begin, ended }) => {
      const copies = {};
      for (const who of sendOnly) {
        if (begin && !(await begin(who))) continue;
        copies[who] = 'sent';
        if (ended) await ended(who, 'sent');
      }
      return { success: true, copies, clientEmailSent: true, psychologistEmailSent: true };
    },
    sendCustomEmail: () => ({ accepted: ['x'], rejected: [] }),
  };
  const caught = (who) => new Proxy({}, {
    get: (_t, k) => (k === 'then' || typeof k === 'symbol' ? undefined : async (...args) => {
      process.send({ told: `${who} ${k}`, about: args[0]?.sessionId || (typeof args[0] === 'string' ? args[0] : null) });
      if (k === 'sendCustomEmail') await new Promise((r) => { setTimeout(r, 50); });
      return ANSWERS[k] ? ANSWERS[k](...args) : { success: true };
    }),
  });
  put(path.join(ROOT, 'utils/emailService'), caught('email'));
  put(path.join(ROOT, 'utils/whatsapp'), caught('whatsapp'));
  put(path.join(ROOT, 'utils/meetLinkService'), caught('meet'));
  put(path.join(ROOT, 'services/sessionReminderService'), { checkAndSendReminderForSessionId: async () => ({}) });
  ['utils/auditLogger', 'utils/userInteractionLogger'].forEach((m) => put(path.join(ROOT, m), new Proxy({}, { get: (_t, k) => (k === 'then' ? undefined : async () => ({ success: true })) })));
  ['log', 'warn', 'error', 'info'].forEach((k) => { console[k] = (...a) => { if (process.env.SHOW) process.stderr.write(`${k} ${a.map((x) => (typeof x === 'string' ? x : require('util').inspect(x))).join(' ')}\n`); }; });
  const ADMIN = 'controllers/adminController';
  const HANDLERS = {
    manual: [ADMIN, 'createManualBooking'], 'manual-package': [ADMIN, 'createManualPackageBooking'], 'record-only': [ADMIN, 'createRecordOnlyBooking'], 'record-only-package': [ADMIN, 'createRecordOnlyPackage'],
    edit: [ADMIN, 'updateSession'], cancel: ['controllers/sessionController', 'cancelRefundSession'], next: [ADMIN, 'bookPackageNextSession'], byClient: ['controllers/clientController', 'bookRemainingSession'], packages: [ADMIN, 'getPackagesWithRemainingSessions'], newClient: [ADMIN, 'createUser'],
    list: ['controllers/sessionController', 'getAllSessions'], one: ['controllers/sessionController', 'getSessionById'], financeOne: ['controllers/financeController', 'getSessionDetails'], money: ['controllers/financeController', 'getDoctorFinanceProfile'], commission: ['controllers/financeController', 'updateSessionCommission'],
  };
  const call = (name, req) => new Promise((resolve, reject) => {
    const res = { statusCode: 200, headersSent: false, locals: {}, status(c) { this.statusCode = c; return this; }, set() { return this; }, setHeader() { return this; }, on() { return this; }, json(body) { resolve({ status: this.statusCode, body }); return this; } };
    const [file, fn] = HANDLERS[name];
    Promise.resolve(at(file)[fn]({ params: {}, query: {}, body: {}, headers: {}, get: () => undefined, ip: '127.0.0.1', originalUrl: '/', baseUrl: '/api/admin', method: 'POST', ...req }, res)).catch(reject);
  });
  const DO = {
    stopAt: async ({ at: n }) => { Object.assign(stops, { at: n, n: 0 }); return {}; },
    report: async ({ date }) => ({ body: await at('services/dailyBookingReport').sendDailyBookingReport({ date }) }),
    check: async ({ date }) => ({ body: await at('services/dailyBookingReport').checkDailyBookingReport({ date }) }),
    gather: async ({ date }) => { const r = await at('services/dailyBookingReport').gather(date); return { body: { today: r.today.groups.flatMap((g) => g.slots.map((s) => s.id)), past: r.past.groups.flatMap((g) => g.slots.map((s) => s.id)) } }; },
    lostWork: async () => ({ body: await at('services/staffBookings').finishLostWork() }),
    shareTasks: async () => ({ body: await at('services/shareMissingTasks').run(await at('utils/people').teamByName('Finance')) }),
    tellFinance: async () => ({ body: await at('services/payoutsWithoutARate').tellFinance() }),
    repair: async ({ id }) => ({ body: await at('services/sessionMeetRepairService').regenerateSessionMeet(id) }),
  };
  process.on('message', async (m) => {
    try {
      const out = DO[m.name] ? await DO[m.name](m.req) : await call(m.name, m.req);
      process.send({ done: m.id, status: out.status, body: out.body });
    } catch (e) { process.send({ done: m.id, status: 0, body: { error: e.message || String(e) } }); }
  });
  process.send({ ready: true });
}

// ── The proof ────────────────────────────────────────────────────────────────────────────────
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const uuid = () => crypto.randomUUID();
const istDay = (n) => new Date(Date.now() + 330 * 60000 + n * 864e5).toISOString().slice(0, 10);

async function prove(which, before = null) {
  const { Client } = require('pg');
  const stack = require('./stack');
  const supabaseCopy = require('./supabaseCopy');
  const migrate = require('../../scripts/migrate');
  const run = require('./ownRun').ownRun(before ? 'koott-daily-tools-before' : 'koott-daily-tools', {
    ...(which === 'plain' ? { plain: before ? [55624, 55625] : [55616, 55617] } : { supabase: [55620, 55621] }), ports: { nowhere: 55628, site: 55629 },
  });
  const { plain: PLAINLY, supabase: SUPA } = run;
  const PORTS = PLAINLY || SUPA;
  const remove = () => (which === 'plain' ? stack.remove(PLAINLY, { stdio: 'ignore' }) : supabaseCopy.remove(SUPA));
  const dir = run.folder;
  let failed = 0;
  const say = (ok, what, detail) => { if (!ok) failed += 1; console.log(`${ok ? 'ok  ' : 'FAIL'} ${which}: ${what}${ok || detail === undefined ? '' : `\n       ${JSON.stringify(detail).slice(0, 1200)}`}`); };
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
    if (which === 'plain') db = stack.start(PLAINLY, { stdio: 'ignore' });
    else {
      db = await supabaseCopy.start(SUPA);
      if ((await migrate.run({ argv: [], connectionString: db.DATABASE_URL, out: () => {} })) !== 0) throw new Error('the migrations did not finish');
      for (let i = 0; ; i += 1) { // until PostgREST knows the new table
        const r = await fetch(`${db.DATABASE_API_URL}/daily_report_sends?select=report_date&limit=1`, { headers: { authorization: `Bearer ${db.DATABASE_API_KEY}` } });
        if (r.ok) break;
        if (i > 100) throw new Error('PostgREST does not know the new table');
        await sleep(200);
      }
    }
    const connect = async () => { const c = new Client({ connectionString: db.DATABASE_URL, statement_timeout: 30000 }); c.on('error', () => {}); await c.connect(); clients.push(c); return c; };
    const [main, holder] = [await connect(), await connect()];
    let line = Promise.resolve();
    const q = async (sql, params) => { const asked = line.then(() => main.query(sql, params)); line = asked.catch(() => {}); return (await asked).rows; };
    const insert = async (table, row) => {
      const keys = Object.keys(row);
      await q(`insert into ${table} (${keys.join(', ')}) values (${keys.map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(row));
      return row;
    };

    const told = []; // { what, about }
    const outside = path.join(dir, 'outside.log');
    const program = async (root = before || ROOT) => {
      const p = fork(__filename, ['--program'], {
        env: {
          PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: os.tmpdir(), TZ: 'UTC', NODE_ENV: 'development', KOOTT_ENV: 'local', LIVE_JOBS: 'off', EMAILS_OFF: 'on', PROOF_ROOT: root, SHARE_TASKS_SINCE: istDay(-60),
          DATABASE_URL: db.DATABASE_URL, DATABASE_API_URL: db.DATABASE_API_URL, DATABASE_API_KEY: db.DATABASE_API_KEY, ...(process.env.SHOW && { SHOW: '1' }),
          STORAGE_URL: `http://127.0.0.1:${run.ports.nowhere}`, STORAGE_KEY: 'proof-only', AUTH_URL: `http://127.0.0.1:${run.ports.nowhere}`, AUTH_KEY: 'proof-only', JWT_SECRET: 'proof-only', FRONTEND_URL: `http://localhost:${run.ports.site}`,
          RAZORPAY_TEST_KEY_ID: 'rzp_test_proof', RAZORPAY_TEST_KEY_SECRET: 'proof-only', RAZORPAY_TEST_WEBHOOK_SECRET: 'proof-only',
          DAILY_REPORT_RECIPIENTS: 'report@example.invalid', DAILY_REPORT_ALERT_RECIPIENTS: 'alert@example.invalid',
          FLOW_PORTS: `${PORTS.dbPort},${PORTS.restPort}`, FLOW_LOG: outside,
        },
        execArgv: ['-r', path.join(root, '__tests__/support/noDotenv.cjs'), '-r', path.join(__dirname, 'flowGuard.cjs')], cwd: root, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      });
      programs.push(p);
      let text = '';
      p.stderr.on('data', (d) => { text += d; if (process.env.SHOW) process.stderr.write(d); });
      const open = new Map();
      let n = 0;
      p.gone = new Promise((r) => { p.on('exit', () => { open.forEach((f) => f({ status: 0, body: { stopped: true } })); r(); }); });
      await new Promise((resolve, reject) => {
        p.on('exit', (code) => reject(new Error(`a program stopped (${code}): ${text.slice(-1500)}`)));
        p.on('message', (m) => {
          if (m.ready) resolve();
          else if (m.told) told.push({ what: m.told, about: m.about });
          else if (m.stopped) p.stopped = true;
          else { open.get(m.done)?.(m); open.delete(m.done); }
        });
      });
      p.run = (name, req = {}) => new Promise((resolve) => {
        n += 1;
        const id = n;
        const late = setTimeout(() => { open.delete(id); resolve({ status: 0, body: { error: `no answer to ${name} within ${REQUEST_MS / 1000} s` } }); }, REQUEST_MS);
        open.set(id, (m) => { clearTimeout(late); resolve(m); });
        p.send({ id, name, req });
      });
      return p;
    };
    const [one, two] = await Promise.all([program(), program()]);
    /** Until nothing more is told for half a second: the messages no answer waits for are out. */
    const settled = async () => { for (let before = -1; before !== told.length;) { before = told.length; await sleep(500); } };

    const [staffId, userId, clientId] = [uuid(), uuid(), uuid()];
    await insert('users', { id: staffId, email: 'staff@example.invalid', password_hash: 'x', role: 'admin' });
    await insert('users', { id: userId, email: 'ravi@example.invalid', password_hash: 'x', role: 'client' });
    await insert('clients', { id: clientId, user_id: userId, first_name: 'Ravi', last_name: 'Example', phone_number: '+12025550100', child_name: 'x', child_age: 0 });
    const staff = { id: staffId, role: 'admin', email: 'staff@example.invalid' };
    const finance = { ...staff, role: 'finance' };
    let made = 0;
    const therapist = async () => {
      made += 1;
      return (await insert('psychologists', { id: uuid(), first_name: `T${made}`, last_name: 'Sample', email: `t${made}@example.invalid`, phone: '+12025550101', password_hash: 'x', individual_session_price: 1500, is_active: true, slug: `t${made}-sample`, designation: 'Counselling Psychologist' })).id;
    };
    const FORMS = {
      manual: { n: 1, tells: true, body: { session_type: 'individual', scheduled_date: istDay(10), scheduled_time: '11:00', amount: 1500, payment_received_date: istDay(-1), payment_method: 'upi', emergency_contact: 'Amma 555' }, id: (b) => b.data?.id },
      'manual-package': { n: 3, tells: true, body: { session_type: 'package_3', schedules: [10, 17, 24].map((d) => ({ date: istDay(d), time: '11:00' })), amount: 3000, payment_received_date: istDay(-1), payment_method: 'cash', emergency_contact: 'Amma 555' }, id: (b) => b.data?.package_group_id },
      'record-only': { n: 1, body: { session_type: 'individual', scheduled_date: istDay(-10), scheduled_time: '11:00', status: 'completed', amount: 1500, payment_received_date: istDay(-11), payment_method: 'cash' }, id: (b) => b.data?.id },
      'record-only-package': { n: 3, body: { session_type: 'package', total_sessions: 3, total_amount: 3000, payment_received_date: istDay(-30), payment_method: 'cash', records: [-30, -20, -10].map((d) => ({ scheduled_date: istDay(d), scheduled_time: '10:00', status: 'completed' })) }, id: (b) => b.data?.package_group_id },
    };
    const form = (name, t, key, more = {}) => [name, { user: staff, body: { client_id: clientId, psychologist_id: t, request_key: key, ...FORMS[name].body, ...more } }];
    /** What this therapist's bookings left: sessions, payments, purchases; paid; places. */
    const kept = async (t) => {
      const [r] = await q(`select (select count(*)::int from sessions where psychologist_id = $1) as sessions,
        (select count(*)::int from payments where psychologist_id = $1) as payments, (select coalesce(sum(amount), 0)::int from payments where psychologist_id = $1) as paid,
        (select count(*)::int from client_packages c where exists (select 1 from sessions s where s.package_group_id = c.id and s.psychologist_id = $1)) as purchases,
        (select count(*)::int from client_packages where psychologist_id = $1) as all_purchases`, [t]);
      return r;
    };
    const idsOf = async (t) => (await q('select id from sessions where psychologist_id = $1 order by scheduled_date', [t])).map((r) => r.id);
    const whole = (name, k) => k.sessions === FORMS[name].n && k.payments === 1 && k.paid === (FORMS[name].body.amount || FORMS[name].body.total_amount)
      && k.purchases === k.all_purchases && k.purchases === (FORMS[name].n > 1 ? 1 : 0);
    const nothing = (k) => k.sessions + k.payments + k.all_purchases === 0;
    const setsOf = (from) => {
      const since = told.slice(from);
      const count = (w) => since.filter((x) => x.what === w).length;
      return { events: count('meet generateSessionMeetLink'), emails: count('email sendSessionConfirmation'), toClient: count('whatsapp sendBookingConfirmation'), toTherapist: count('whatsapp sendSessionNotificationPsychologist'), all: since.length };
    };
    const oneSet = (name, s) => (FORMS[name].tells ? [s.events, s.emails, s.toClient, s.toTherapist, s.all / 4].every((c) => c === FORMS[name].n) : s.all === 0);

    if (before) {
      await oldProgram({ q, main, one, therapist, form, insert, staff, finance, settled, say, told, clientId });
      return failed ? 1 : 0; // `finally` removes the database
    }

    /** Both held until both wait for the same table, then let go. */
    let notTogether = 0;
    const both = async (table, a, b, i) => {
      await holder.query('begin');
      await holder.query(`lock table ${table} in share mode`);
      const pid = (await holder.query('select pg_backend_pid() as pid')).rows[0].pid;
      const answers = i % 2 ? [two.run(...a), one.run(...b)] : [one.run(...a), two.run(...b)];
      let together = false;
      for (const end = Date.now() + 5000; !together && Date.now() < end;) {
        together = (await q('select count(distinct pid)::int as n from pg_locks where not granted and pid <> $1', [pid]))[0].n >= 2;
        if (!together) await sleep(5);
      }
      if (!together) notTogether += 1;
      await holder.query('commit');
      return Promise.all(answers);
    };

    // ── criterion 12: the same form twice ──
    const totals = {};
    for (const name of Object.keys(FORMS)) {
      const bad = [];
      const from = told.length;
      for (let i = 0; i < ROUNDS; i += 1) {
        const [t, key, start] = [await therapist(), uuid(), told.length];
        const send = form(name, t, key);
        const [a, b] = await both(i % 4 < 2 ? 'manual_booking_requests' : 'payments', send, send, i);
        await settled();
        const c = await two.run(...send); // the answer was lost: sent again
        const fine = [a, b, c].every((r) => r.status === (name === 'manual' || name === 'record-only' ? 201 : 200) && r.body.success && FORMS[name].id(r.body) === FORMS[name].id(a.body))
          && [a, b].filter((r) => r.body.duplicate_submission).length === 1 && c.body.duplicate_submission === true;
        const [k, s] = [await kept(t), setsOf(start)];
        if (!fine || !whole(name, k) || !oneSet(name, s)) bad.push({ i, answers: [a, b, c].map((r) => [r.status, r.body.message, r.body.duplicate_submission]), k, s });
      }
      totals[name] = setsOf(from);
      say(!bad.length, `${name}: the same form at the same moment and once more, ${ROUNDS} rounds: one booking, one payment, one set of messages, the same answer (caught: ${JSON.stringify(totals[name])})`, bad[0]);
    }
    say(notTogether <= 1, `both programs were waiting at the same moment (${notTogether} rounds were not)`);

    // Two different forms for one time.
    {
      const bad = [];
      for (let i = 0; i < ROUNDS; i += 1) {
        const t = await therapist();
        const [a, b] = await both('sessions', form('manual', t, uuid()), form('manual-package', t, uuid()), i);
        const k = await kept(t);
        if ([a, b].filter((r) => r.status === 409).length !== 1 || k.payments !== 1 || ![1, 3].includes(k.sessions)) bad.push({ a: [a.status, a.body.message], b: [b.status, b.body.message], k });
      }
      say(!bad.length, `two forms for the same time, ${ROUNDS} rounds: one is booked, the other is refused and leaves nothing`, bad[0]);
      await settled();
    }

    // ── a program killed after each of its writes ──
    {
      const bad = [];
      let stops = 0;
      let lost = 0;
      for (const name of ['manual-package', 'manual', 'record-only-package']) {
        for (let at = 0; at < 60; at += 1) {
          const [t, key, start] = [await therapist(), uuid(), told.length];
          const p = await program();
          await p.run('stopAt', { at });
          const first = await p.run(...form(name, t, key));
          await settled();
          const ended = !p.stopped;
          p.kill('SIGKILL');
          await p.gone;
          if (ended) break;
          stops += 1;
          const half = await kept(t);
          if (!nothing(half) && !whole(name, half)) bad.push({ name, at, half });
          await q("update manual_booking_requests set work_until = now() - interval '1 second' where request_key = $1 and finished_at is null", [key]);
          // The form again and the worker's job, both at once.
          const [again] = await Promise.all([one.run(...form(name, t, key)), two.run('lostWork')]);
          await settled();
          const [k, s] = [await kept(t), setsOf(start)];
          const max = FORMS[name].tells ? FORMS[name].n : 0;
          const missing = FORMS[name].tells ? 4 * max - s.all : 0;
          lost += missing;
          // A message noted and not yet sent when the program stopped is the one that may be missing. An event may be made again.
          const right = [s.emails, s.toClient, s.toTherapist].every((c) => c <= max) && s.events <= max + 1 && missing <= 1;
          if (![200, 201].includes(again.status) || (first.status && FORMS[name].id(first.body) !== FORMS[name].id(again.body)) || !whole(name, k) || !right) bad.push({ name, at, again: [again.status, again.body.message], k, s });
        }
      }
      say(!bad.length && stops > 15, `killed after each write (${stops} stops, 3 forms): nothing or all is there, the form sent again shows the one booking, no message twice (${lost} noted but not sent)`, bad.slice(0, 3));
    }

    // ── sessions held without a share ──
    {
      const tasksOf = async (t) => q("select * from tasks where auto_key like 'no_share:' || $1 || ':%' order by auto_key", [t]);
      const counted = (rows) => rows.reduce((n, r) => n + (r.status === 'todo' ? parseInt(r.title, 10) : 0), 0);
      // Koott's part is above the price and there is no rate: ₹0, and it does not wait (story 5.8).
      const allKootts = (t) => insert('doctor_commissions', { psychologist_id: t, commission_amounts: JSON.stringify({ individual: 400, package: 90000 }), effective_from: istDay(-90), created_at: istDay(-90) });
      const bad = [];
      let last;
      for (let i = 0; i < ROUNDS; i += 1) {
        const t = await therapist();
        await allKootts(t);
        const sold = await one.run(...form('record-only-package', t, uuid()));
        const [a, b] = await both('tasks', ['shareTasks'], ['shareTasks'], i);
        const rows = await tasksOf(t);
        const ids = await idsOf(t);
        const [{ events }] = await q("select count(*)::int as events from task_events where action = 'created' and task_id = any($1)", [rows.map((r) => r.id)]);
        if (sold.status !== 200 || [a, b].some((r) => r.status === 0) || events !== rows.length || counted(rows) !== 3 || !ids.every((id) => rows.some((r) => r.details.includes(id)))) bad.push({ sold: sold.body, a, b, rows });
        last = { t, ids };
      }
      say(!bad.length, `a package of 3 sold and held with only Koott's part entered, the job twice at the same moment, ${ROUNDS} rounds: its sessions are in one task a month, made once`, bad[0]);
      const typed = await one.run('commission', { user: finance, method: 'PUT', params: { sessionId: last.ids[0] }, body: { session_amount: 900, commission_amount: 900, doctor_wallet: 0 } });
      await one.run('shareTasks');
      const after = await tasksOf(last.t);
      say(typed.status === 200 && counted(after) === 2, 'a ₹0 that finance typed is not counted any more', [typed, after]);
      await insert('doctor_commissions', { psychologist_id: last.t, commission_amounts: JSON.stringify({ individual: 400 }), doctor_commission_packages: JSON.stringify({ package_3_first_session: 1800, package_3_followup: 1800 }) });
      await Promise.all([one.run('shareTasks'), two.run('shareTasks')]);
      const closed = await tasksOf(last.t);
      say(closed.length > 0 && closed.every((r) => r.status === 'done' && r.completed_at), 'the rate is added: its tasks close by themselves', closed);
      const many = await therapist();
      await allKootts(many);
      await q(`insert into sessions (client_id, psychologist_id, session_type, session_count, price, status, scheduled_date, scheduled_time)
        select $1, $2, 'package', 3, 1000, 'completed', $3::date + (i % 50), make_time((i / 50) % 24, 0, 0) from generate_series(0, 1149) i`, [clientId, many, istDay(-55)]);
      const ran = await two.run('shareTasks');
      const rows = await tasksOf(many);
      say(ran.status !== 0 && counted(rows) === 1150 && rows.every((r) => r.details.length < 10000), '1,150 such sessions: every one is counted', [ran, rows.map((r) => r.title)]);
      await q("delete from sessions where psychologist_id = $1", [many]);
    }

    // ── payouts that wait for a rate (story 5.8) ──
    {
      const team = (await q("select id from teams where name = 'Finance'"))[0].id;
      const [inTeam, notInTeam] = [uuid(), uuid()];
      await insert('users', { id: inTeam, email: 'money@example.test', password_hash: 'x', role: 'finance' });
      await insert('users', { id: notInTeam, email: 'head@example.test', password_hash: 'x', role: 'admin' });
      await insert('team_members', { team_id: team, person_type: 'user', person_id: inTeam });
      // The therapists of the parts above have no rates either: Koott's part is entered for them, so that only this part's wait.
      await q("insert into doctor_commissions (psychologist_id, commission_amounts) select id, '{\"individual\": 0, \"package\": 0}' from psychologists");
      const rowsOf = async (t) => q("select n.recipient_id, n.dedupe_key, k.title, k.status from tasks k left join task_notifications n on n.task_id = k.id where k.auto_key = 'no_rate:' || $1", [t]);
      const mails = () => told.filter((x) => x.what === 'email sendEmail').length;
      const bad = [];
      let last;
      for (let i = 0; i < ROUNDS; i += 1) {
        const t = await therapist();
        await one.run(...form('record-only-package', t, uuid()));
        await settled();
        const start = mails();
        const [a, b] = await both('tasks', ['tellFinance'], ['tellFinance'], i);
        await settled();
        const first = await rowsOf(t);
        // The next day: as if today's notices were yesterday's. Both again, held at the notices.
        await q("update task_notifications n set dedupe_key = n.dedupe_key || ':before' from tasks k where k.id = n.task_id and k.auto_key = 'no_rate:' || $1", [t]);
        await q("update tasks set created_at = created_at - interval '1 day' where auto_key = 'no_rate:' || $1", [t]);
        const [c, d] = await both('task_notifications', ['tellFinance'], ['tellFinance'], i);
        await settled();
        const second = (await rowsOf(t)).filter((r) => !r.dedupe_key.endsWith(':before'));
        const once = (list) => [inTeam, notInTeam].every((p) => list.filter((r) => r.recipient_id === p).length === 1) && new Set(list.map((r) => r.recipient_id)).size === list.length;
        const sent = mails() - start;
        // Two addresses can be written to, twice: today and the next day.
        if (![a, b, c, d].every((r) => r.body?.success) || !once(first) || !once(second) || sent !== 4 || !/: 3 payouts wait, no rate entered$/.test(first[0]?.title)) bad.push({ a, b, c, d, first, second, sent });
        last = t;
        await one.run('tellFinance');
        await settled();
        if (mails() - start !== 4) bad.push({ again: mails() - start });
        if (i < ROUNDS - 1) await q("delete from sessions where psychologist_id = $1", [t]);
      }
      say(!bad.length, `payouts that wait for a rate, the job twice at the same moment on the first day and on the next, ${ROUNDS} rounds: one task, each person told once a day`, bad[0]);
      await insert('doctor_commissions', { psychologist_id: last, commission_amounts: JSON.stringify({ package: 0 }), doctor_commission_packages: JSON.stringify({ package_3_first_session: 1800, package_3_followup: 1800 }) });
      await Promise.all([one.run('tellFinance'), two.run('tellFinance')]);
      say((await rowsOf(last)).every((r) => r.status === 'done'), 'the rate is entered: its task closes by itself', await rowsOf(last));
    }

    // ── criterion 9: a new client with their record ──
    {
      const from = told.length;
      const t = await therapist();
      const person = { user: staff, body: { email: 'New.Person@example.invalid', first_name: 'New', last_name: 'Person', phone_number: '+12025550177', refuse_known_phone: true } };
      const [a, b] = await Promise.all([one.run('newClient', person), two.run('newClient', person)]);
      const good = [a, b].find((r) => r.status === 201);
      const other = [a, b].find((r) => r.status === 409);
      const id = good?.body.data.user.profile.id;
      say(Boolean(good && other?.body.code === 'CLIENT_EXISTS'), 'a new client, the form sent twice at the same moment: made once, the other answer is CLIENT_EXISTS', [a, b]);
      const offered = (await one.run('newClient', { ...person, body: { ...person.body, email: 'other@example.invalid' } })).body;
      say(offered.code === 'CLIENT_EXISTS' && offered.existing_clients[0].id === id && offered.existing_clients[0].phone_number === '+12025550177', 'the same phone with another email offers that client', offered);
      const rec = await one.run('record-only', { user: staff, body: { ...FORMS['record-only'].body, client_id: id, psychologist_id: t, request_key: uuid() } });
      const pack = await one.run('record-only-package', { user: staff, body: { ...FORMS['record-only-package'].body, client_id: id, psychologist_id: await therapist(), request_key: uuid() } });
      await settled();
      say(rec.status === 201 && pack.status === 200 && told.length === from, `criterion 9: client, record and package record saved, caught messages: ${told.length - from}`, [rec, pack]);
      const [login] = await q('select u.email, c.id from users u join clients c on c.user_id = u.id where c.id = $1', [id]);
      say(Boolean(login), 'the client has their login');
      const [stored] = await q('select session_type from sessions where id = $1', [rec.body.data.id]);
      const opened = await one.run('one', { user: staff, params: { sessionId: rec.body.data.id } });
      const listed = (await one.run('list', { user: staff, query: { psychologist_id: t, limit: '50' } })).body.data.sessions.some((x) => x.id === rec.body.data.id);
      say(stored.session_type === 'individual' && opened.status === 200 && listed, 'a single record has its type: it is in the list and opens by its id', [stored, opened.status, listed]);

      // Stopped after each write; then the same form again, from two programs at the same moment.
      const ends = [];
      for (let at = 1; at <= 3; at += 1) {
        const body = { ...person.body, email: `cut${at}@example.invalid`, phone_number: `+1202555018${at}` };
        const p = await program();
        await p.run('stopAt', { at });
        await p.run('newClient', { user: staff, body });
        p.kill('SIGKILL');
        await p.gone;
        const again = await Promise.all([one, two].map((x) => x.run('newClient', { user: staff, body })));
        const [k] = await q('select count(distinct u.id)::int as logins, count(c.id)::int as clients from users u left join clients c on c.user_id = u.id where u.email = $1', [body.email]);
        const usable = again.every((r) => r.status === 201 || (r.body.code === 'CLIENT_EXISTS' && r.body.existing_clients.length === 1));
        ends.push([at, again.map((r) => r.status).sort().join('+'), k.logins, k.clients, usable]);
      }
      say(ends[0][1] === '201+409' && ends.every(([, , l, c, usable]) => l === 1 && c === 1 && usable), 'a new client, killed after each write: the same form finishes it, one login and one client', ends);
    }

    // ── criteria 10, 7 and 2: past dates, lengths, the contact ──
    {
      const t = await therapist();
      const booked = await one.run(...form('manual-package', t, uuid()));
      await settled();
      const [s1] = await idsOf(t);
      const read = async (id) => (await q('select *, scheduled_date::text as day from sessions where id = $1', [id]))[0];
      const old = (await read(s1)).google_calendar_event_id;
      let from = told.length;
      const edit = (id, date, time) => one.run('edit', { user: staff, params: { sessionId: id }, body: { scheduled_date: date, scheduled_time: time, status: 'rescheduled' } });
      const moved = await edit(s1, istDay(-1), '10:00');
      await settled();
      const after = await read(s1);
      say(Boolean(booked.body.success && old) && moved.status === 200 && after.day === istDay(-1) && after.google_calendar_event_id === null && after.reminder_sent === true
        && told.slice(from).map((x) => x.what).join() === 'meet deleteCalendarEvent', `criterion 10, reschedule to yesterday: saved; the only outside call takes the old event away without telling its guests; messages: ${told.slice(from).filter((x) => !x.what.startsWith('meet')).length}`, [moved.body, after, told.slice(from)]);
      const [, s2] = (await idsOf(t)).filter((id) => id !== s1).slice(0, 2).reverse();
      const clash = await edit(s2, istDay(-1), '10:20');
      say(clash.status === 409 && (await read(s2)).day !== istDay(-1), 'criterion 10: a clash yesterday is refused', clash.body);
      const repaired = await one.run('repair', { id: s1 });
      say(repaired.body.success === false && told.slice(from).length === 1, 'a later repair makes no event for it');

      // Book next, on a purchase with places left.
      const [plan, buy] = [uuid(), uuid()];
      const t2 = await therapist();
      await insert('packages', { id: plan, psychologist_id: t2, name: 'p', package_type: 'package_3', session_count: 3, price: 3000 });
      await insert('client_packages', { id: buy, client_id: clientId, package_id: plan, psychologist_id: t2, package_type: 'package_3', total_sessions: 3, remaining_sessions: 2, status: 'active' });
      await insert('sessions', { id: uuid(), psychologist_id: t2, client_id: clientId, package_id: plan, package_group_id: buy, package_session_number: 1, session_count: 3, scheduled_date: istDay(-20), scheduled_time: '10:00', status: 'completed', session_type: 'package', price: 3000 });
      const next = (date, time, more = {}) => one.run('next', { user: staff, body: { client_id: clientId, package_id: plan, package_group_id: buy, scheduled_date: date, scheduled_time: time, ...more } });
      from = told.length;
      const past = await next(istDay(-1), '10:00');
      await settled();
      say(past.status === 200 && told.length === from, `criterion 10, Book next yesterday: saved, caught messages: ${told.length - from}`, [past.body, told.slice(from)]);
      const long = await next(istDay(8), '10:00', { duration_minutes: 80 });
      await settled();
      const kind = await one.run(...form('manual', t2, uuid(), { scheduled_date: istDay(8), scheduled_time: '11:15' }));
      const free = await one.run(...form('manual', t2, uuid(), { scheduled_date: istDay(8), scheduled_time: '11:30' }));
      say(long.status === 200 && long.body.data.session.duration_minutes === 80 && kind.status === 409 && free.status === 201, 'criterion 7: a length of 80 minutes keeps 11:15 from the next booking and gives 11:30', [long.status, kind.body, free.body]);

      // What the lists of this database answer.
      const single = (await one.run('one', { user: staff, params: { sessionId: s2 } })).body.data.session;
      const list = (await one.run('list', { user: finance, query: { limit: '500' } })).body.data.sessions;
      const forFinance = await one.run('financeOne', { user: finance, params: { sessionId: s2 } });
      const edited = await one.run('edit', { user: finance, baseUrl: '/api/finance', params: { sessionId: s2 }, body: { price: 10 } });
      say(single.emergency_contact === 'Amma 555' && list.length > 20 && forFinance.status === 200 && edited.status === 200 && ![list, forFinance.body, edited.body].some((x) => JSON.stringify(x).includes('Amma')), 'criterion 2: staff see the contact in the single session; the list and finance do not have it');
      const from5 = (w) => list.filter((s) => s.booked_by === w).length;
      say(single.booked_by === 'staff' && from5('staff') > 0 && from5('record') > 0 && list.every((s) => ['staff', 'record', null].includes(s.booked_by)), `criterion 11: the list says who booked it (${from5('staff')} staff, ${from5('record')} record, ${from5(null)} not known)`);
    }

    // ── criterion 8: a booking becomes a couple package ──
    {
      const t = await therapist();
      await insert('doctor_commissions', { psychologist_id: t, commission_amount_individual: 0, commission_amount_package: 0, is_active: true, effective_from: '2025-01-01', doctor_commission_first_session: 400, doctor_commission_followup: 300, doctor_commission_individual: 300,
        doctor_commission_packages: JSON.stringify({ package_3_first_session: 900, package_3_followup: 600, couple_package_3_first_session: 1650, couple_package_3_followup: 1500, couple_package_4_followup: 2400, couple_session: 700 }) });
      await one.run(...form('manual-package', t, uuid()));
      await settled();
      const second = (await idsOf(t))[1];
      const shown = async () => {
        const s = (await one.run('list', { user: staff, query: { psychologist_id: t, limit: '50' } })).body.data.sessions.find((x) => x.id === second);
        const m = (await one.run('money', { user: finance, params: { psychologistId: t } })).body.data.sessions.find((x) => x.session_id === second);
        return [s.session_type, s.session_count, m.is_couple, m.package_label, m.doctor_amount].join('|');
      };
      const change = (body) => one.run('edit', { user: staff, params: { sessionId: second }, body });
      const stored = async () => (await q("select to_jsonb(s) - 'updated_at' as s from sessions s where id = $1", [second]))[0].s;
      const seen = [await shown()];
      const from = told.length;
      for (const body of [{ session_type: 'couple', session_count: 3 }, { session_count: 4 }]) { await change(body); seen.push(await shown()); }
      const before = await stored();
      const same = await change({ session_type: 'couple', session_count: 4 });
      const unchanged = same.status < 300 && JSON.stringify(await stored()) === JSON.stringify(before);
      await change({ session_type: 'couple', session_count: 1 });
      seen.push((await shown()).split('|').slice(0, 3).join('|'));
      await settled();
      say(unchanged && told.length === from && seen[0].startsWith('package|3|false|Package 2/3|') && /^couple\|3\|true\|Couple Package 2\/3\|(500|550)$/.test(seen[1]) && seen[2] === 'couple|4|true|Couple Package 2/4|600' && seen[3] === 'couple|1|true',
        `criterion 8: a session of a package becomes a couple package of 3, of 4, and one couple session; the list, finance and the therapist's money follow (${seen.join(', ')}); saved again as it is, nothing changes`, { seen, unchanged, same: same.body });
    }

    // ── criterion 8 and Finance at the same moment. koott-b writes no unpaid ledger row itself: the
    //    rows here are like those that came with production's data. The sessions are the site's. ──
    {
      const t = await therapist();
      await insert('doctor_commissions', { psychologist_id: t, commission_amount_individual: 0, commission_amount_package: 0, is_active: true, effective_from: '2025-01-01', doctor_commission_first_session: 400, doctor_commission_followup: 300, doctor_commission_individual: 300,
        doctor_commission_packages: JSON.stringify({ package_3_first_session: 900, package_3_followup: 600, couple_package_3_first_session: 1650, couple_package_3_followup: 1500 }) });
      let n = 0;
      const held = async (ledger) => { // the second session of a package, held, with a row of the old system
        n += 1;
        const key = uuid();
        await one.run(...form('manual-package', t, key, { schedules: [0, 1, 2].map((d) => ({ date: istDay(50 + n * 3 + d), time: '11:00' })) }));
        const { id } = (await q("select s.id from sessions s join manual_booking_requests r on r.session_id = s.package_group_id where r.request_key = $1 and s.package_session_number = 2", [key]))[0];
        await q("update sessions set status = 'completed', completion_date = now() where id = $1", [id]);
        await insert('commission_history', { session_id: id, psychologist_id: t, session_amount: 1000, commission_amount: 800, payment_status: 'pending', notes: null, ...ledger });
        return id;
      };
      const pays = async (id) => (await one.run('money', { user: finance, params: { psychologistId: t } })).body.data.sessions.find((x) => x.session_id === id).doctor_amount;
      const rows = async (id) => (await q('select count(*)::int as n from commission_history where session_id = $1', [id]))[0].n;
      const couple = (p, id) => p.run('edit', { user: staff, params: { sessionId: id }, body: { session_type: 'couple', session_count: 3 } });
      const types = (p, id, amount = 1000) => p.run('commission', { user: finance, params: { sessionId: id }, body: { session_amount: amount, commission_amount: 1000 }, method: 'PUT' });

      const seen = [];
      for (const ledger of [{}, { payment_status: 'Paid' }, { notes: 'MANUAL_COMMISSION_EDIT' }, { notes: 'x|SEQ:first' }]) {
        const id = await held(ledger);
        const r = await couple(one, id);
        seen.push([r.status, await rows(id), await pays(id)].join('/'));
      }
      say(seen.join() === '200/0/500,200/1/200,200/1/200,200/1/200', `couple package after it was held: the old system amount goes; paid out, typed by hand and First chosen stay (${seen.join(', ')})`, seen);

      // Finance's row is written and not yet committed; the change waits for it, and then leaves it.
      {
        const id = await held({});
        await holder.query('begin');
        await holder.query("update commission_history set session_amount = 1000, commission_amount = 1000, notes = 'MANUAL_COMMISSION_EDIT' where session_id = $1", [id]);
        const other = await held({});
        const edit = couple(two, id);
        let waited = false;
        for (const end = Date.now() + 5000; !waited && Date.now() < end;) { waited = (await q('select count(*)::int as n from pg_locks where not granted'))[0].n > 0; await sleep(10); }
        const beside = await couple(one, other); // the wait is for that one row, not for the table
        await holder.query('commit');
        const r = await edit;
        say(waited && beside.status === 200 && r.status === 200 && await rows(id) === 1 && await pays(id) === 0, 'an amount of 0 typed at that very moment stays 0; another session is changed meanwhile', { waited, status: r.status, pays: await pays(id) });
      }
      // Both for real, at many offsets: whoever is told yes is right.
      const ends = [];
      for (let i = 0; i < 24; i += 1) {
        const id = await held({});
        const [slow, wait] = [i % 2 === 0, (i >> 1) * 4];
        const later = async (yes, f) => { if (yes) await sleep(wait); return f(); };
        const [f, e] = await Promise.all([later(!slow, () => types(one, id)), later(slow, () => couple(two, id))]);
        const got = await pays(id);
        const type = (await q('select session_type from sessions where id = $1', [id]))[0].session_type;
        const right = f.status === 200 ? got === 0 : got === (type === 'couple' ? 500 : 200);
        ends.push([f.status, e.status, type, got, right]);
      }
      const both200 = ends.filter(([f, e]) => f === 200 && e === 200).length;
      say(ends.every(([f, e, type, , right]) => right && [200, 409].includes(f) && (e === 200 ? type === 'couple' : e === 409)), `Finance and staff at the same moment, 24 times: a typed amount that was accepted counts, else the couple rate (both accepted: ${both200}, Finance refused: ${ends.filter(([f]) => f === 409).length})`, ends);

      // The old amount cannot be deleted: the change is not saved either.
      {
        const id = await held({});
        await q("create function proof_no() returns trigger language plpgsql as $$ begin raise exception 'no'; end $$");
        await q('create trigger proof_no before delete on commission_history for each row execute function proof_no()');
        const r = await couple(one, id);
        await q('drop function proof_no() cascade');
        const type = (await q('select session_type from sessions where id = $1', [id]))[0].session_type;
        say(r.status === 500 && /nothing was changed/.test(JSON.stringify(r.body)) && type === 'package' && await rows(id) === 1, 'the old amount cannot be forgotten: staff are told, and nothing is saved', [r.status, type]);
      }
      await settled();

      // Only the real change. [type, count] before, the update, gone?
      {
        const wrong = [];
        for (const [type, count, set, gone] of [
          ['package', 3, "session_type = 'couple'", true], ['couple', 1, 'session_count = 3', true], ['couple', 3, 'session_count = 4', true], [null, 3, "session_type = 'couple'", true],
          ['couple', 3, "session_type = 'couple', session_count = 3", false], ['couple', 3, "session_type = 'Couple Package'", false], ['couple', 3, 'session_count = 1', false], ['couple', 3, "session_type = 'package'", false],
          ['package', 3, 'session_count = 4', false], ['package', 1, "session_type = 'couple'", false], ['couple', 3, "status = 'no_show', session_notes = 'x', price = 5, updated_at = now()", false],
        ]) {
          const id = await held({});
          await q('update sessions set session_type = $2, session_count = $3 where id = $1', [id, type, count]);
          await q("insert into commission_history (session_id, psychologist_id, session_amount, commission_amount, payment_status) values ($1, $2, 1000, 800, 'pending') on conflict do nothing", [id, t]);
          await q(`update sessions set ${set} where id = $1`, [id]);
          if ((await rows(id) === 0) !== gone) wrong.push([type, count, set]);
        }
        say(!wrong.length, 'the trigger: only a session that becomes a couple package, or one of another size', wrong);
      }

      // How often it runs in an update of 5,000 sessions: Postgres counts that itself.
      {
        await q(`insert into sessions (client_id, psychologist_id, scheduled_date, scheduled_time, status, session_type, session_count)
          select $1, $2, date '1980-01-01' + n, '10:00', 'completed', case when n % 2 = 0 then 'couple' else 'package' end, 3 from generate_series(1, 5000) n`, [clientId, t]);
        const runs = async (set, where = "scheduled_date < '2000-01-01'") => {
          const plan = (await q(`explain (analyze, format json) update sessions set ${set} where ${where}`))[0]['QUERY PLAN'][0];
          return (plan.Triggers || []).find((x) => x['Trigger Name'] === 'sessions_became_couple_package')?.Calls || 0;
        };
        const calls = [await runs("session_notes = 'bulk', updated_at = now()"), await runs('session_type = session_type, session_count = session_count'), await runs('session_count = 4', "id = (select id from sessions where session_type = 'couple' and scheduled_date = '1980-01-03')")];
        say(calls.join() === '0,0,1', `an update of all sessions does not touch the ledger (calls: 0 for other columns, 0 for the same values, 1 for a real change)`, calls);
        await q("delete from sessions where scheduled_date < '2000-01-01'");
      }

      // Rows that are copied (story 2.1): by real replication from a second database, and by its repair.
      {
        const [{ on }] = await q("select tgenabled::text as on from pg_trigger where tgname = 'sessions_became_couple_package'");
        const fixed = await held({});
        await holder.query('begin');
        await holder.query('alter table sessions disable trigger sessions_became_couple_package');
        await holder.query("update sessions set session_type = 'couple' where id = $1", [fixed]);
        await holder.query('alter table sessions enable trigger sessions_became_couple_package');
        await holder.query('commit');
        say(on === 'O' && await rows(fixed) === 1, 'an ordinary trigger; a repair that turns it off for its own step (as 2.1 does) drops nothing');
        if (which === 'plain') {
          const id = await held({});
          const asRoot = (database, sql) => stack.compose(PLAINLY, ['exec', '-T', 'db', 'psql', '-q', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', database], { env: { PATH: process.env.PATH, HOME: process.env.HOME, ...db }, input: sql, stdio: ['pipe', 'ignore', 'inherit'] });
          asRoot('postgres', 'create database old_side;');
          asRoot('old_side', `create table public.sessions (id uuid primary key, session_type text, session_count integer);
            insert into public.sessions values ('${id}', 'package', 3);
            create publication proof_copy for table public.sessions;
            select pg_create_logical_replication_slot('proof_copy', 'pgoutput');`);
          asRoot('koott', "create subscription proof_copy connection 'host=/var/run/postgresql dbname=old_side user=postgres' publication proof_copy with (create_slot = false, copy_data = false);");
          asRoot('old_side', "update public.sessions set session_type = 'couple';");
          let type;
          for (const end = Date.now() + 20000; type !== 'couple' && Date.now() < end; await sleep(100)) type = (await q('select session_type from sessions where id = $1', [id]))[0].session_type;
          const left = await rows(id);
          asRoot('koott', 'drop subscription proof_copy;');
          asRoot('postgres', 'drop database old_side;');
          await q("update sessions set session_type = 'package' where id = $1", [id]);
          await q("update sessions set session_type = 'couple' where id = $1", [id]);
          say(type === 'couple' && left === 1 && await rows(id) === 0, 'the same change arriving by replication leaves the amount; made here it drops it', { type, left });
        }
      }
    }

    // ── one payment, one session (0063, story 5.8), also inside a staff booking ──
    {
      const t = await therapist();
      const first = await one.run(...form('manual', t, uuid()));
      const pay = (await q('select payment_id from sessions where psychologist_id = $1', [t]))[0].payment_id;
      const row = (group) => ({ id: uuid(), client_id: clientId, psychologist_id: t, scheduled_date: istDay(12), scheduled_time: '11:00', status: 'booked', session_type: 'individual', price: 0, payment_id: pay, ...(group && { package_group_id: group }) });
      const ask = async (group) => {
        const own = uuid();
        const work = { kind: 'manual', work: false, payment: { id: own, client_id: clientId, psychologist_id: t, amount: 1, status: 'success', transaction_id: own }, sessions: [{ row: row(group), from: istDay(11), to: istDay(13), live: true }] };
        const out = (await q('select book_by_staff($1, $2, $3, $4, $5, now(), $6, $7) as r', [null, staffId, uuid(), ['booked'], ['SLOT_HELD'], [], JSON.stringify(work)]))[0].r;
        return [out.reason, (await q('select count(*)::int as n from payments where id = $1', [own]))[0].n].join();
      };
      const answers = [await ask(null), await ask(uuid())];
      await settled();
      say(first.status === 201 && answers.every((a) => a === 'payment_used,0'), 'a payment that has its session gets no second one, and nothing of that booking is left', answers);
    }

    // ── criteria 3 and 4: the report ──
    {
      const [day, before] = [istDay(40), istDay(39)];
      const people = await Promise.all([therapist(), therapist(), therapist(), therapist()]);
      await q(`insert into sessions (booking_created_at, psychologist_id, client_id, scheduled_date, scheduled_time, status, session_type, price)
        select now() - i * interval '1 minute', ($1::uuid[])[1 + i % 4], $2, $3::date, '08:00'::time + (i / 4) * interval '1 minute', case when i % 10 = 9 then 'cancelled' else 'booked' end, 'Individual Session', 0 from generate_series(0, 2399) i`, [people, clientId, day]);
      await q(`insert into sessions (psychologist_id, client_id, scheduled_date, scheduled_time, status, session_type, price)
        select ($1::uuid[])[1 + i % 4], $2, $3::date, '08:00'::time + i * interval '1 minute', case when i < 8 then 'completed' when i = 8 then 'no_show' when i = 9 then 'cancelled' else 'booked' end, 'Individual Session', 0 from generate_series(0, 11) i`, [people, clientId, before]);
      const got = (await one.run('gather', { date: day })).body;
      const inList = new Set();
      for (let page = 1; page <= 6; page += 1) {
        const r = await one.run('list', { user: staff, query: { date: day, page: String(page), limit: '500' } });
        r.body.data.sessions.forEach((s) => inList.add(s.id));
      }
      say(got.today.length === 2160 && inList.size === 2160 && got.today.every((id) => inList.has(id)) && got.past.length === 12, `criterion 3: the report's ${got.today.length} rows of the day are the admin list's ${inList.size}, and ${got.past.length} of the day before`);

      let from = told.length;
      const sent = () => told.slice(from).filter((x) => x.what === 'email sendCustomEmail').length;
      const [a, b] = await both('daily_report_sends', ['report', { date: day }], ['report', { date: day }], 0);
      const c = await two.run('report', { date: day });
      say(sent() === 1 && [a, b].filter((r) => r.body.sent).length === 1 && c.body.reason === 'already-sent', `criterion 4: two workers at the same moment and a third run: ${sent()} email`, [a, b, c]);

      // Killed after each of its writes: claimed, noted as sending, noted as sent.
      const ends = [];
      for (let at = 0; at < 4; at += 1) {
        const date = istDay(41 + at);
        from = told.length;
        const p = await program();
        await p.run('stopAt', { at });
        await p.run('report', { date });
        p.kill('SIGKILL');
        await p.gone;
        await q("update daily_report_sends set claimed_at = now() - interval '20 minutes', sending_at = sending_at - interval '20 minutes' where report_date = $1", [date]);
        const later = await two.run('report', { date });
        await two.run('report', { date });
        ends.push([at, later.body.reason || 'sent', sent()]);
      }
      // Stopped and back at once: not yet, but looked after once its claim is old.
      const day2 = istDay(46);
      from = told.length;
      const p2 = await program();
      await p2.run('stopAt', { at: 1 });
      await p2.run('report', { date: day2 });
      p2.kill('SIGKILL');
      await p2.gone;
      const atOnce = [(await two.run('report', { date: day2 })).body.reason, (await two.run('check', { date: day2 })).body.reason];
      await q("update daily_report_sends set claimed_at = now() - interval '11 minutes' where report_date = $1", [day2]);
      const looked = await Promise.all([one.run('check', { date: day2 }), two.run('check', { date: day2 })]);
      say(atOnce.join() === 'in-progress,nothing-to-do' && looked.filter((r) => r.body.sent).length === 1 && sent() === 1, 'criterion 4, killed and back at once: the check sends it once its claim is 10 minutes old', { atOnce, looked: looked.map((r) => r.body) });
      say(JSON.stringify(ends) === JSON.stringify([[0, 'sent', 1], [1, 'sent', 1], [2, 'unclear', 1], [3, 'already-sent', 1]]), 'criterion 4, killed after each write: sent later, or someone is told; never two reports', ends);
    }

    // ── Book next for a package without a plan (0079) ──
    {
      const next = (session, d, time = '11:00', more = {}) => ['next', { user: staff, body: { session_id: session, scheduled_date: istDay(d), scheduled_time: time, ...more } }];
      const sale = async (t, more = {}) => (await one.run(...form('manual', t, uuid(), { session_type: 'package_7', amount: 7000, ...more }))).body.data.id;
      const rowsOf = (t) => q('select id, package_group_id as g, package_session_number as n, price::float as price, status, session_count as size, package_id from sessions where psychologist_id = $1 order by created_at, scheduled_date', [t]);
      const numbers = (rows) => rows.map((r) => r.n).sort().join();
      const statuses = (answers) => answers.map((a) => a.status).sort().join();
      const race = async (n, what, expected, run) => {
        const bad = [];
        for (let i = 0; i < n; i += 1) { const got = await run(i); if (got !== expected) bad.push(got); }
        say(!bad.length, `${what}, ${n} times at the same moment: ${expected}`, bad.slice(0, 3));
      };

      await race(ROUNDS, 'a package of 7 without a plan, its first session in no group: two next sessions', '200,200 | places 1,2,3 | 1 group, the first one | paid 7000, priced 7000 | 2 sets', async (i) => {
        const t = await therapist();
        const first = await sale(t);
        await settled();
        const from = told.length;
        const answers = await both('sessions', next(first, 12), next(first, 14), i);
        await settled();
        const [rows, k, s] = [await rowsOf(t), await kept(t), setsOf(from)];
        const groups = new Set(rows.map((r) => r.g));
        return `${statuses(answers)} | places ${numbers(rows)} | ${groups.size} group, ${groups.has(first) ? 'the first one' : 'another'} | paid ${k.paid}, priced ${rows.reduce((x, r) => x + r.price, 0)} | ${[s.events, s.emails, s.toClient, s.toTherapist].every((c) => c === 2) ? '2 sets' : JSON.stringify(s)}`;
      });
      await race(ROUNDS, 'one time for both', '200,409 | places 1,2', async (i) => {
        const t = await therapist();
        const first = await sale(t);
        const answers = await both('sessions', next(first, 12), next(first, 12, '11:30'), i);
        return `${statuses(answers)} | places ${numbers(await rowsOf(t))}`;
      });
      await race(ROUNDS, 'one place left', '200,400 | places 1,2,3', async (i) => {
        const t = await therapist();
        const first = await sale(t, { session_type: 'package_3', amount: 3000 });
        await one.run(...next(first, 12));
        const answers = await both('sessions', next(first, 14), next(first, 16), i);
        const again = await one.run(...next(first, 18));
        return `${statuses(answers)}${again.status === 400 ? '' : ` then ${again.status}`} | places ${numbers(await rowsOf(t))}`;
      });
      await race(ROUNDS, 'a second purchase of the same size by the same client, said to be its own', '200,200 | 1,2 and 1,2 | 2 lines, 5 left on each', async (i) => {
        const t = await therapist();
        const [a, b] = [await sale(t), await sale(t, { scheduled_date: istDay(11) })];
        const answers = await both('sessions', next(a, 14, '11:00', { separate_package: true }), next(b, 16, '11:00', { separate_package: true }), i);
        const rows = await rowsOf(t);
        const lines = (await one.run('packages', { user: staff })).body.data.packages.filter((p) => p.psychologist_id === t);
        return `${statuses(answers)} | ${numbers(rows.filter((r) => r.g === a))} and ${numbers(rows.filter((r) => r.g === b))} | ${lines.length} lines, ${[...new Set(lines.map((l) => l.package.remaining_sessions))]} left on each`;
      });
      // Rows of the old system: no other way to have them than to write them.
      const older = (t, id, n, more = {}) => insert('sessions', { id, client_id: clientId, psychologist_id: t, session_type: 'package', session_count: 5, status: 'completed', scheduled_date: istDay(-20 + n), scheduled_time: '10:00', price: n === 1 ? 5000 : 0, ...more });
      await race(ROUNDS, 'an old group without numbers', '200,200 | places 1,2,3,4 | by date', async (i) => {
        const [t, x, y] = [await therapist(), uuid(), uuid()];
        await older(t, x, 1, { package_group_id: x });
        await older(t, y, 2, { package_group_id: x });
        const answers = await both('sessions', next(y, 12), next(x, 14), i);
        const rows = await rowsOf(t);
        return `${statuses(answers)} | places ${numbers(rows)} | ${rows.find((r) => r.id === x).n === 1 && rows.find((r) => r.id === y).n === 2 ? 'by date' : 'mixed'}`;
      });
      await race(ROUNDS, 'two old sessions in no group, and nobody said whether they are one package', '409 PACKAGE_MAYBE_SPLIT,409 PACKAGE_MAYBE_SPLIT | 2 sessions, 0 in a group', async () => {
        const [t, x, y] = [await therapist(), uuid(), uuid()];
        await older(t, x, 1);
        await older(t, y, 2);
        const answers = await Promise.all([one.run(...next(x, 12)), two.run(...next(y, 14))]); // nothing is written, so nothing to hold
        const rows = await rowsOf(t);
        return `${answers.map((a) => `${a.status} ${a.body.code}`).join()} | ${rows.length} sessions, ${rows.filter((r) => r.g).length} in a group`;
      });
      await race(ROUNDS, 'the client books the one place given back in a package booked all at once', '200,400 | places 1,2,3 | paid once, priced once', async (i) => {
        const t = await therapist();
        for (const d of [12, 13]) await insert('availability', { psychologist_id: t, date: istDay(d), time_slots: '["11:00 AM","12:00 PM"]' });
        const group = (await one.run(...form('manual-package', t, uuid()))).body.data.package_group_id;
        const second = (await rowsOf(t)).find((r) => r.n === 2).id;
        await one.run('edit', { user: staff, params: { sessionId: second }, body: { status: 'cancelled' } });
        const mine = (d) => ['byClient', { user: { id: uuid(), client_id: clientId, role: 'client' }, body: { package_id: group, scheduled_date: istDay(d), scheduled_time: '11:00' } }];
        const answers = await both('sessions', mine(12), mine(13), i);
        await settled();
        const [rows, k] = [await rowsOf(t), await kept(t)];
        const live = rows.filter((r) => r.status !== 'cancelled');
        return `${statuses(answers)} | places ${numbers(live)} | ${k.paid === 3000 ? 'paid once' : k.paid}, ${rows.reduce((x, r) => x + r.price, 0) === 3000 ? 'priced once' : 'priced again'}${live.every((r) => r.g === group && r.package_id === null) ? '' : ' in another group'}`;
      });
      {
        const [t, x, y, z] = [await therapist(), uuid(), uuid(), uuid()];
        for (const [i, id] of [x, y].entries()) await older(t, id, i + 1);
        await older(t, z, 3, { package_group_id: z, session_count: 2 });
        await older(t, uuid(), 4, { package_group_id: z, session_count: 2 });
        const said = [];
        const code = await require('../../scripts/count-packages-without-plan').run({ argv: [], env: { KOOTT_ENV: 'local', DATABASE_URL: db.DATABASE_URL }, Client, out: (l) => said.push(l) });
        const lines = [x, y, z].map((id) => said.find((l) => l.startsWith(id))?.slice(38) || 'not listed');
        const [open] = said.slice(-2);
        const listed = (await one.run('packages', { user: staff })).body.data.packages.filter((p) => p.package.source === 'grouped' && p.package.can_book_next).length;
        say(code === 0 && lines.join() === '1 of 5 used, stands alone beside another one,1 of 5 used, stands alone beside another one,not listed' && open.startsWith(`${listed} packages`), `the count for production agrees with the staff list: ${open}`, { code, lines, open, listed });
      }
      {
        const [t, x] = [await therapist(), uuid()];
        await older(t, x, 1);
        await q('insert into payments (id, session_id, client_id, psychologist_id, amount, status, transaction_id) values ($1, $2, $3, $4, 5000, $5, $6)', [uuid(), x, clientId, t, 'refunded', `old-${x}`]);
        const gone = await one.run(...next(x, 12));
        const [row] = await rowsOf(t);
        say(gone.body.code === 'PACKAGE_REFUNDED' && row.g === null && row.n === null, 'all its money went back: refused, and the group written before that is undone', [gone, row]);
      }
      {
        // Money, expected before the run: ₹7,000 for 7; the client's first session pays ₹500, each later one ₹400.
        const [t, user, fresh] = [await therapist(), uuid(), uuid()];
        await insert('users', { id: user, email: `${user}@example.invalid`, password_hash: 'x', role: 'client' });
        await insert('clients', { id: fresh, user_id: user, first_name: 'Nila', last_name: 'Example', phone_number: '+12025550102', child_name: 'x', child_age: 0 });
        await insert('doctor_commissions', { psychologist_id: t, commission_amounts: '{}', doctor_commission_packages: JSON.stringify({ package_7_first_session: 2900, package_7_followup: 2800 }) });
        const totals = async () => { const s = (await one.run('money', { user: finance, params: { psychologistId: t } })).body.data.summary; return [s.gross_revenue, s.doctor_earnings, s.company_earnings].join('/'); };
        const first = await sale(t, { client_id: fresh });
        const seen = [await totals()];
        const second = (await one.run(...next(first, 12))).body.data.session.id;
        seen.push(await totals());
        const off = await one.run('cancel', { user: staff, params: { sessionId: second } });
        seen.push(off.status, await totals());
        const [request] = await q('select amount_paid::float as paid, amount_suggested::float as share, status from refund_requests where session_id = $1', [second]);
        seen.push([request?.paid, request?.share, request?.status].join('/'));
        const third = await one.run(...next(first, 14));
        seen.push(third.body.data?.session?.package_session_number, third.body.data?.packageInfo?.remainingSessions);
        const want = ['7000/500/6500', '7000/900/6100', 200, '7000/500/6500', '7000/1000/pending', 3, 4];
        say(JSON.stringify(seen) === JSON.stringify(want), `the sale counts once; sale/therapist/Koott, then one session cancelled by staff (Cancel & refund) for its seventh, and the next one gets place 3: ${seen.join(', ')}`, { seen, want });
      }
      {
        const t = await therapist();
        const record = (status, d, time) => one.run(...form('record-only', t, uuid(), { status, scheduled_date: istDay(d), scheduled_time: time, meet_link: 'https://meet.example.com/a' }));
        const [over, coming] = [await record('completed', 12, '11:00'), await record('booked', 12, '11:00')];
        const taken = [await record('booked', 12, '11:30'), await one.run(...form('manual', t, uuid(), { scheduled_date: istDay(12), scheduled_time: '10:30' }))];
        say([over, coming, ...taken].map((r) => r.status).join() === '400,201,409,409', 'a record of a coming session: not as completed; as Booked it holds its time against a record and a booking', [over, coming, ...taken]);
        await race(ROUNDS, 'a record of a coming session and a booking of the same time', '201,409 | 1 session', async (i) => {
          const u = await therapist();
          const at = { scheduled_date: istDay(12), scheduled_time: '11:00' };
          const answers = await both('sessions', form('record-only', u, uuid(), { status: 'booked', ...at }), form('manual', u, uuid(), at), i);
          return `${statuses(answers)} | ${(await rowsOf(u)).length} session`;
        });
      }
    }

    // ── the migration ──
    {
      const count = async () => (await q('select (select count(*) from sessions)::int as s, (select count(*) from manual_booking_requests)::int as r, (select count(*) from daily_report_sends)::int as d'))[0];
      const before = await count();
      await main.query(fs.readFileSync(path.join(ROOT, 'supabase/migrations/0071_daily_tools.sql'), 'utf8'));
      await main.query(fs.readFileSync(path.join(ROOT, 'supabase/migrations/0079_next_session_without_plan.sql'), 'utf8'));
      say(JSON.stringify(await count()) === JSON.stringify(before), '0071 and 0079 again on the filled database change nothing');
      for (const role of ['anon', 'authenticated']) {
        const denied = await holder.query('begin').then(() => holder.query(`set local role ${role}`)).then(() => holder.query('select 1 from daily_report_sends')).then(() => false, (e) => e.code === '42501');
        await holder.query('rollback');
        const noCall = await holder.query('begin').then(() => holder.query(`set local role ${role}`)).then(() => holder.query("select staff_booking_row('packages', '{}')")).then(() => false, (e) => e.code === '42501');
        await holder.query('rollback');
        const noForget = await holder.query('begin').then(() => holder.query(`set local role ${role}`)).then(() => holder.query('select forget_old_rate(gen_random_uuid())')).then(() => false, (e) => e.code === '42501');
        await holder.query('rollback');
        const noNext = await holder.query('begin').then(() => holder.query(`set local role ${role}`)).then(() => holder.query("select claim_next_session(gen_random_uuid(), current_date, current_date, '{}', '{}', now(), '{}', '{}')")).then(() => false, (e) => e.code === '42501');
        await holder.query('rollback');
        say(denied && noCall && noForget && noNext, `${role} can neither read the new table nor call the new functions`);
      }
    }
    const leaks = fs.existsSync(outside) ? fs.readFileSync(outside, 'utf8').trim() : '';
    say(!leaks, 'nothing was asked outside this Mac', leaks);
  } catch (e) {
    say(false, `stopped: ${e.stack || e}`);
  } finally {
    await stop();
  }
  console.log(failed ? `${failed} failed` : 'all passed');
  return failed ? 1 : 0;
}

/**
 * koott-b from before this story, on a database without 0071 and then with it (0071 goes in before
 * the code): the same calls, the answers and the rows compared. Only the amount of a session that
 * becomes a couple package may differ.
 */
async function oldProgram({ q, main, one, therapist, form, insert, staff, finance, settled, say, told, clientId }) {
  const sql = fs.readFileSync(path.join(__dirname, '../../supabase/migrations/0071_daily_tools.sql'), 'utf8');
  const back = sql.slice(sql.indexOf('-- Rollback')).split('\n').slice(1).map((l) => l.replace(/^--\s?/, '')).join('\n');
  const NEW = ['emergency_contact', 'booked_by', 'kind', 'answer', 'work_by', 'work_until', 'steps', 'finished_at'];
  // session_number in the list: rows of one insert have the same created_at, so their random ids decide it.
  NEW.push('session_number');
  const round = async () => {
    const names = new Map();
    const plain = (x) => JSON.stringify(x, (k, v) => (NEW.includes(k) || /_at$|token|password|^iat$/.test(k) ? undefined : v))
      .replace(/[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}/g, (id) => { if (!names.has(id)) names.set(id, `#${names.size}`); return names.get(id); })
      .replace(/\d{4}-\d\d-\d\dT[\d:.]+(Z|\+00:00)/g, 'time').replace(/(RECORD|MANUAL)\w*-[\w-]+|p\d+-\d+|evt_\d+_\d+|\d{13,}|\bT\d+\b|\bt\d+-sample|\bt\d+@/g, 'n');
    const seen = [];
    const run = async (label, name, req) => { const r = await one.run(name, req); await settled();
      // Rows of the same moment come in any order: they are compared as a set.
      const list = r.body?.data?.sessions;
      seen.push([label, r.status, Array.isArray(list) ? JSON.stringify([list.map((x) => plain(x).replace(/#\d+/g, '#')).sort(), plain({ ...r.body.data, sessions: 0 })]) : plain(r.body)]);
      return r;
    };
    const t = await therapist();
    const other = await therapist();
    const from = told.length;
    const single = (await run('manual', ...form('manual', t, uuid()))).body.data;
    const same = uuid();
    await run('package', ...form('manual-package', t, same, { schedules: [40, 41, 42].map((d) => ({ date: istDay(d), time: '12:00' })) }));
    await run('package again', ...form('manual-package', t, same, { schedules: [40, 41, 42].map((d) => ({ date: istDay(d), time: '12:00' })) }));
    await run('record', ...form('record-only', t, uuid()));
    await run('record package', ...form('record-only-package', t, uuid()));
    const ids = (await q("select id from sessions where psychologist_id = $1 and status in ('booked', 'scheduled') order by scheduled_date", [t])).map((r) => r.id);
    const [, second, third, fourth] = ids;
    for (const id of [second, third]) await insert('commission_history', { session_id: id, psychologist_id: t, session_amount: 1000, commission_amount: 800, payment_status: 'pending' });
    const edit = (label, id, body) => run(label, 'edit', { user: staff, params: { sessionId: id }, body });
    await edit('notes', second, { session_notes: 'x' });
    await edit('price', second, { price: 900 });
    await edit('a package of 4', second, { session_type: 'package', session_count: 4 });
    await edit('moved', fourth, { scheduled_date: istDay(44), scheduled_time: '15:00' });
    await edit('to the past', fourth, { scheduled_date: istDay(-3), scheduled_time: '15:00' });
    await edit('other therapist', single.id, { psychologist_id: other });
    await edit('no-show', fourth, { status: 'no_show' });
    await edit('one couple session', single.id, { session_type: 'couple', session_count: 1 });
    await run('Finance types', 'commission', { user: finance, method: 'PUT', params: { sessionId: second }, body: { session_amount: 1000, commission_amount: 700 } });
    await run('list', 'list', { user: staff, query: { psychologist_id: t, limit: '50' } });
    await run('money', 'money', { user: finance, params: { psychologistId: t } });
    const kept = {};
    for (const [table, by] of [['sessions', 'psychologist_id'], ['payments', 'psychologist_id'], ['client_packages', 'psychologist_id'], ['commission_history', 'psychologist_id']]) {
      kept[table] = (await q(`select to_jsonb(x) as row from ${table} x where ${by} = any($1)`, [[t, other]])).map((r) => plain(r.row).replace(/#\d+/g, '#')).sort();
    }
    seen.push(['rows', 0, JSON.stringify(kept)]);
    seen.push(['told', 0, told.slice(from).map((x) => x.what).sort().join()]);
    const couple = await one.run('edit', { user: staff, params: { sessionId: third }, body: { session_type: 'couple', session_count: 3 } });
    await settled();
    const [left] = await q('select count(*)::int as n from commission_history where session_id = $1', [third]);
    // The next round starts from the same.
    await q('delete from sessions where client_id = $1', [clientId]);
    await q('delete from client_packages where client_id = $1', [clientId]);
    await q('delete from payments where client_id = $1', [clientId]);
    return { seen, couple: [couple.status, left.n] };
  };
  const reload = async () => { await main.query("notify pgrst, 'reload schema'"); await sleep(3000); };
  await main.query(back);
  await reload();
  const [{ gone }] = await q("select to_regclass('daily_report_sends') is null and not exists (select 1 from pg_trigger where tgname = 'sessions_became_couple_package') as gone");
  say(gone, 'the rollback written in 0071 takes everything out again');
  const without = await round();
  await main.query(sql);
  await reload();
  const withIt = await round();
  const other = without.seen.filter(([label, status, body], i) => status !== withIt.seen[i][1] || body !== withIt.seen[i][2]).map(([label, status, body]) => {
    const [, s2, b2] = withIt.seen.find(([l]) => l === label);
    const at = [...body].findIndex((c, k) => c !== b2[k]);
    return [label, status, s2, body.slice(Math.max(0, at - 80), at + 120), b2.slice(Math.max(0, at - 80), at + 120)];
  });
  const statuses = without.seen.filter(([, s]) => s).map(([l, s]) => `${l} ${s}`).join(', ');
  say(!other.length && without.seen.filter(([, s]) => s).every(([l, s]) => (l === 'package again' ? s === 409 : s < 300)), `koott-b from before this story answers and saves the same with 0071 (${statuses})`, other.length ? other : statuses);
  say(without.couple.join() === '200,1' && withIt.couple.join() === '200,0', 'the one difference: a couple package drops the old amount for it too', [without.couple, withIt.couple]);
}

if (process.argv.includes('--program')) child();
else prove(process.argv[2] === 'supabase' ? 'supabase' : 'plain', process.argv[2] === 'before' ? path.resolve(process.argv[3]) : null).then((code) => process.exit(code));
