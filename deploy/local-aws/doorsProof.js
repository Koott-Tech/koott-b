#!/usr/bin/env node
/**
 * Proves the two doors of the switch (parallel AWS story 2.3, criteria 7 and 8; migration 0087) on a
 * real Postgres, over HTTP, with two `node server.js` and two `node worker.js`:
 *
 *   node deploy/local-aws/doorsProof.js [night] [lost]   without a word both: about four minutes and two
 *                                                   night: the doors shut and open; lost: programs that are cut
 *                                                   off, killed or too old, and 0087 taken back under them
 *   node deploy/local-aws/doorsProof.js migration   0087 alone, on plain Postgres and on Supabase's: applied
 *                                                   after later files are recorded, run twice, taken back
 *
 * The bookings door is shut while 20 bookings are under way: ten at the order, ten paid and reported by
 * Razorpay. WHAT MUST COME OUT, written down before the first run:
 *   - each is complete (200, everything there) or refused (503, nothing there, no order at Razorpay);
 *     some of each, or the proof says nothing;
 *   - `doors.js status` ends with 0 only when nothing is under way; from then on no row of a copied
 *     table changes and nothing is sent, whatever is asked for: order, notice, payment, staff edit,
 *     therapist's save, the status page that can finish a booking;
 *   - reading and signing in with a password work;
 *   - a program that stood still while the door was shut lets nothing in when it goes on, and one
 *     that starts while it is shut lets nothing in either;
 *   - 10 seconds after the database cannot be reached any more every change is refused, though the door
 *     is open; when it is back they go through;
 *   - a koott-b that cannot ask about the doors is noticed by the number that is heard of, and a job that
 *     lost the connection of its lock by the worker's own line;
 *   - a program that was killed at its work is named until a person says that it is stopped; when the lines
 *     cannot be written no job run is lost on a normal day;
 *   - two workers run no job. After the opening every notice Razorpay sends again makes its one
 *     session, told once, and the first job of both is noted once;
 *   - with the tables closed by the database itself (0077) the door refuses first, and signing in works.
 *
 * Google, mail, Interakt and Razorpay are played here (sessionWorkWorld.js). The servers are its own
 * (ownRun.js), removed at the end. Exit 0 when all pass.
 */
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const { Client } = require('pg');
const stack = require('./stack');
const { readTables, rowFor } = require('./sampleRows');
const { of, world, interakt, listen } = require('./sessionWorkWorld').make();

const ROOT = path.join(__dirname, '..', '..');
const SECRET = 'proof-only';
const PASSWORD = 'Seventeen-green-kettles';
const NO_DOTENV = path.join(ROOT, '__tests__', 'support', 'noDotenv.cjs');

let failed = 0;
const check = (ok, what, detail) => {
  if (!ok) failed += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${!ok && detail !== undefined ? `\n       ${JSON.stringify(detail).slice(0, 2500)}` : ''}`);
};
const is = (got, want, what) => check(JSON.stringify(got) === JSON.stringify(want), what, got);
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
async function until(fn, what, seconds = 60) {
  for (let i = 0; i < seconds * 10; i += 1) { if (await fn()) return; await sleep(100); }
  throw new Error(`waited ${seconds} s for ${what}`);
}

// ── Razorpay ─────────────────────────────────────────────────────────────────────────────────────
const razorpay = { slowMs: 0, orders: [], paid: new Map() };
const razorpayServer = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', async () => {
    const b = JSON.parse(body);
    if (req.url === '/order') {
      const order = { id: `order_${crypto.randomBytes(7).toString('hex')}`, amount: b.amount, currency: 'INR', status: 'created' };
      razorpay.orders.push(order.id);
      await sleep(razorpay.slowMs);
      res.end(JSON.stringify(order));
      return;
    }
    res.end(JSON.stringify({ items: razorpay.paid.has(b.id) ? [razorpay.paid.get(b.id)] : [] }));
  });
});

// ── Programs ─────────────────────────────────────────────────────────────────────────────────────
const running = new Set();
let settings;
function program(args, more = {}) {
  const child = spawn(process.execPath, ['-r', NO_DOTENV, '-r', path.join(__dirname, 'doorsOutside.cjs'), ...args], { cwd: ROOT, env: { ...settings, ...more }, stdio: ['ignore', 'pipe', 'pipe'] });
  running.add(child);
  child.said = '';
  [child.stdout, child.stderr].forEach((s) => s.on('data', (d) => { child.said += d; }));
  child.ended = new Promise((resolve) => { child.on('exit', (code, signal) => { running.delete(child); resolve(signal || code); }); });
  return child;
}
const events = (child, event) => child.said.split('\n').filter((l) => l.includes(`"event":"${event}"`)).map((l) => JSON.parse(l));
async function api() {
  const [port] = require('./ownRun').freePorts(1);
  const child = program(['server.js'], { PORT: String(port) });
  const at = `http://127.0.0.1:${port}`;
  await until(async () => { if (child.exitCode !== null) throw new Error(`the API ended: ${child.said.slice(-1500)}`); return (await fetch(`${at}/health`).catch(() => ({}))).ok; }, 'the API');
  const ask = async (method, url, { token, body, headers = {} } = {}) => {
    const begun = Date.now();
    const res = await fetch(at + url, { method, headers: { Origin: 'http://localhost:3000', ...(body !== undefined && { 'Content-Type': 'application/json' }), ...(token && { Authorization: `Bearer ${token}` }), ...headers }, ...(body !== undefined && { body: typeof body === 'string' ? body : JSON.stringify(body) }) });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, body: json, begun, ended: Date.now() };
  };
  return { child, port, ask };
}
async function doors(...args) {
  const child = spawn(process.execPath, ['-r', NO_DOTENV, 'scripts/switch/doors.js', ...args], { cwd: ROOT, env: settings, stdio: ['ignore', 'pipe', 'pipe'] });
  let said = '';
  [child.stdout, child.stderr].forEach((s) => s.on('data', (d) => { said += d; }));
  const code = await new Promise((r) => { child.on('exit', r); });
  const last = said.trim().split('\n').at(-1);
  return { code, said, json: last.startsWith('{') ? JSON.parse(last) : null };
}

const FILE_0087 = '0087_two_doors_for_the_switch.sql';
const sqlOf0087 = () => fs.readFileSync(path.join(ROOT, 'supabase/migrations', FILE_0087), 'utf8');
/** The lines of the file that take it back. */
const backOf0087 = () => sqlOf0087().split('-- Rollback')[1].split('\n').slice(1).map((l) => l.replace(/^--\s*/, '')).join('\n');
const migrate = (url, ...args) => new Promise((resolve) => {
  const child = spawn(process.execPath, ['-r', NO_DOTENV, 'scripts/migrate.js', ...args], { cwd: ROOT, env: { PATH: process.env.PATH, KOOTT_ENV: 'local', NODE_ENV: 'test', DATABASE_URL: url }, stdio: ['ignore', 'pipe', 'inherit'] });
  let said = '';
  child.stdout.on('data', (d) => { said += d; });
  child.on('exit', (code) => resolve([code, said]));
});

/** Which parts to run: without a word all. */
const part = (name) => process.argv.length < 3 || process.argv.includes(name);

async function prove(db, s) {
  let line = Promise.resolve();
  const q = async (text, values) => { const asked = line.then(() => db.query(text, values)); line = asked.catch(() => {}); return (await asked).rows; };
  const tables = new Map((await readTables(db)).map((t) => [t.name, t]));
  const have = {};
  const add = async (name, more) => {
    const row = { ...rowFor(tables.get(name), have), ...more };
    const names = Object.keys(row);
    return (await q(`insert into public."${name}" (${names.map((k) => `"${k}"`)}) values (${names.map((_, i) => `$${i + 1}`)}) returning *`, Object.values(row)))[0];
  };
  const day = (n) => new Date(Date.now() + 330 * 60000 + n * 864e5).toISOString().slice(0, 10);
  const DAY = day(20);
  const tokenOf = (id, role) => require('jsonwebtoken').sign({ userId: id, role, iat_ms: Date.now() }, settings.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' });
  if (!(await q("select 1 from teams where name = 'Operations'")).length) await add('teams', { name: 'Operations' });
  const passwordHash = await require('bcryptjs').hash(PASSWORD, 10);
  const desk = await add('users', { email: 'desk@example.test', role: 'admin', password_hash: passwordHash, is_active: true });
  const staff = tokenOf(desk.id, 'admin');

  let last = 0;
  async function person() {
    last += 1;
    const n = last;
    const t = await add('psychologists', { first_name: 'Anil', last_name: 'Test', email: `anil${n}@example.test`, phone: `+9190000${String(n).padStart(5, '0')}`, individual_session_price: 1500, is_active: true, shown_on_site: true, slug: `anil-${n}`, designation: 'Counselling Psychologist', google_calendar_credentials: null });
    await add('availability', { psychologist_id: t.id, date: DAY, time_slots: JSON.stringify(['9:00 AM', '10:00 AM', '11:00 AM', '12:00 PM', '1:00 PM']) });
    const user = await add('users', { email: `client${n}@example.test`, role: 'client' });
    const client = await add('clients', { user_id: user.id, first_name: `Meera${n}x`, last_name: 'Test', phone_number: `+9190001${String(n).padStart(5, '0')}`, phone_verified_at: new Date().toISOString() });
    return { n, therapist: t.id, therapistToken: tokenOf(t.id, 'psychologist'), client: client.id, token: tokenOf(user.id, 'client'), body: {
      psychologistId: t.id, scheduledDate: DAY, scheduledTime: '11:00:00', clientName: client.first_name, clientEmail: user.email, clientPhone: client.phone_number, clientTimeZone: 'Asia/Kolkata',
      packageId: 'individual', sessionType: 'Individual Session', amount: 1500,
    } };
  }
  const order = (p, c) => p.ask('POST', '/api/payment/create-order', { token: c.token, body: c.body });
  const pay = (c, id) => { c.order = id; c.paid = { id: `pay_${crypto.randomBytes(7).toString('hex')}`, order_id: id, amount: 150000, currency: 'INR', status: 'captured', method: 'upi', fee: 3540, created_at: Math.floor(Date.now() / 1000) }; razorpay.paid.set(id, c.paid); };
  const notice = (p, c) => {
    const body = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: c.paid } } });
    return p.ask('POST', '/api/payment/webhook', { body, headers: { 'x-razorpay-signature': crypto.createHmac('sha256', SECRET).update(body).digest('hex'), 'x-razorpay-event-id': c.paid.id } });
  };
  const success = (p, c) => p.ask('POST', '/api/payment/success', { body: { razorpay_order_id: c.order, razorpay_payment_id: c.paid.id, razorpay_signature: crypto.createHmac('sha256', SECRET).update(`${c.order}|${c.paid.id}`).digest('hex') } });
  const sessionsOf = (c) => q('select s.*, p.status as paid, p.session_id as linked from sessions s left join payments p on p.id = s.payment_id where s.client_id = $1', [c.client]);
  const told = (c) => [of(c.n).mails.length, of(c.n).whatsapps.length];

  const [a, b] = [await api(), await api()];
  const people = [];
  for (let i = 0; i < 24; i += 1) people.push(await person());

  const TABLES = require('../../scripts/database-copy/sides').TABLES.filter((t) => tables.has(t)); // a few are only in production's structure
  let st;

  if (part('night')) {
    // ── Without a row ──────────────────────────────────────────────────────────────────────────────
    const [plain, held, late] = [people[20], people[21], people[22]];
    const first = await order(a, plain);
    is(first.status, 200, 'without a row an order is taken as before');
    pay(plain, first.body?.data?.orderId);
    is((await notice(b, plain)).status, 200, '  and its payment makes the session');
    st = await doors('status');
    is([st.code, st.json.row, st.json.programs, (await q('select 1 from switch_door_programs')).length], [0, false, 0, 0], '  status: no row, exit 0; the programs have written nothing');
    is([(await doors('jobs', 'open')).code, (await doors('bookings', 'open')).code, (await q('select 1 from switch_doors')).length], [0, 0, 0], '  opening what is open makes no row');

    // The table of the lines cannot be written: without a row, and with both doors open, no job run is lost by it
    const stuck = new Client({ connectionString: s.DATABASE_URL });
    await stuck.connect();
    const whileStuck = async (more) => {
      await stuck.query('begin');
      await stuck.query('lock table switch_door_programs in access exclusive mode');
      try {
        const at = Date.now();
        const w = program(['worker.js', '--run', 'refund-check'], { SLOW_JOB_MS: '7000', ...more });
        const code = await w.ended;
        return { code, ran: w.said.includes('slow job ends'), line: events(w, 'job.line').some((l) => l.job === 'refund-check'), skipped: events(w, 'job.skipped')[0]?.reason, s: Math.round((Date.now() - at) / 1000) };
      } finally { await stuck.query('rollback'); }
    };
    let one = await whileStuck();
    is([one.code, one.ran, one.line], [0, true, false], `no row and the lines cannot be written: a job runs as ever (${one.s} s for one of 7 s)`);
    await q("insert into switch_doors default values");
    one = await whileStuck();
    is([one.code, one.ran, one.line], [0, true, true], `  both doors open: it runs, the log says that it is not written down, and the run ends (${one.s} s)`);
    check(one.s < 25, '  soon after the job', one);
    await stuck.query('begin');
    await stuck.query('lock table switch_door_programs in access exclusive mode');
    await sleep(12000);
    const taken = (await order(a, people[23])).status;
    await stuck.query('rollback');
    is(taken, 200, '  and the API still takes an order after 12 s of that');
    await q('delete from slot_locks where client_id = $1', [people[23].client]);
    await q('delete from payments where client_id = $1', [people[23].client]);
    await q("update switch_doors set bookings = 'shut'");
    one = await whileStuck();
    is([one.code, one.ran, one.skipped], [1, false, 'door-unread'], '  bookings shut: it is held back, exit 1');
    await stuck.end();
    await q('delete from switch_doors');
    await q('delete from switch_door_programs');
    await sleep(3000); // the API programs ask every 2 seconds

    // Paid and not yet reported: ten for the shutting, one that only the status page could finish, one for the browser
    for (const c of [...people.slice(10, 20), held, late]) { const r = await order(a, c); if (r.status !== 200) throw new Error(JSON.stringify(r)); pay(c, r.body.data.orderId); }

    // ── Jobs shut, then two workers ────────────────────────────────────────────────────────────────
    let turned = await doors('jobs', 'shut');
    is(turned.code, 0, `jobs shut: ${turned.said.split('\n')[1]}`);
    const workers = [program(['worker.js']), program(['worker.js'])];
    const heldBack = (w) => events(w, 'job.skipped').filter((l) => l.reason === 'door-shut').map((l) => l.job);
    const AT_START = require('../../jobs/registry').JOBS.filter((j) => j.atStart).map((j) => j.name);
    // One of the two may find a job's lock taken by the other, which then asks the door: 'locked' is right as well.
    const triedAll = (w) => AT_START.every((j) => events(w, 'job.skipped').some((l) => l.job === j && ['door-shut', 'locked'].includes(l.reason)));
    await until(() => workers.every(triedAll) && AT_START.every((j) => workers.some((w) => heldBack(w).includes(j))), 'both workers at their start');
    check(AT_START.length >= 2, `two workers start: what runs at the start is held back (${AT_START.join(', ')})`);
    const byHand = program(['worker.js', '--run', 'auto-tasks']);
    is([await byHand.ended, events(byHand, 'job.skipped')[0]?.reason], [0, 'door-shut'], '  worker.js --run is held back too');
    await sleep(3000); // an API program knows after 2 seconds
    is((await a.ask('POST', '/api/tasks/auto/run', { token: staff, body: {} })).status, 503, '  and a job started by staff on the website');

    // ── Bookings shut while 20 are under way ───────────────────────────────────────────────────────
    razorpay.slowMs = 3000;
    const ordersBefore = razorpay.orders.length;
    const asked = [];
    const send = async () => {
      for (let i = 0; i < 10; i += 1) {
        const p = i % 2 ? a : b;
        asked.push({ kind: 'order', c: people[i], done: order(p, people[i]) }, { kind: 'notice', c: people[10 + i], done: notice(p, people[10 + i]) });
        await sleep(400);
      }
    };
    const sending = send();
    await sleep(900);
    turned = await doors('bookings', 'shut');
    const shutAt = Date.now();
    is(turned.code, 0, `bookings shut: ${turned.said.split('\n')[1]}`);
    const early = await doors('status');
    check(early.code === 1 && early.json.waitsFor.length > 0, '  status right after: something is still under way, exit 1', early.said);
    await sending;
    await until(async () => (st = await doors('status')).code === 0, 'status 0');
    const settledAt = Date.now();
    for (const x of asked) x.r = await x.done;
    check(asked.every((x) => x.r.ended <= settledAt), `  status ends with 0 after ${((settledAt - shutAt) / 1000).toFixed(1)} s, and no answer came later`);
    const wrong = [];
    const count = { order: [0, 0], notice: [0, 0] };
    for (const { kind, c, r } of asked) {
      const rows = await sessionsOf(c);
      const [pays, locks] = [await q('select status, razorpay_order_id from payments where client_id = $1', [c.client]), await q('select order_id from slot_locks where client_id = $1', [c.client])];
      const done = r.status === 200;
      count[kind][done ? 0 : 1] += 1;
      let fine;
      if (kind === 'order') fine = done ? pays.length === 1 && locks.length === 1 && pays[0].razorpay_order_id === r.body.data.orderId && locks[0].order_id === r.body.data.orderId : r.status === 503 && !pays.length && !locks.length;
      else fine = done ? rows.length === 1 && rows[0].paid === 'success' && rows[0].linked === rows[0].id : r.status === 503 && !rows.length && pays[0].status === 'pending' && !told(c)[0];
      if (!done && (r.body.code !== 'NOT_SAVED' || r.body.message !== 'Service temporarily unavailable. Please try again later.')) fine = false;
      if (!fine) wrong.push([kind, r.status, r.body, rows.length, pays, locks.length]);
    }
    is(wrong, [], `20 bookings: orders ${count.order[0]} complete and ${count.order[1]} refused, notices ${count.notice[0]} complete and ${count.notice[1]} refused; none half`);
    check([...count.order, ...count.notice].every((n) => n > 0), '  some of each', count);
    is(razorpay.orders.length - ordersBefore, count.order[0], '  Razorpay was asked for no order that was refused');
    const lastIn = Math.max(...asked.filter((x) => x.r.status === 200).map((x) => x.r.begun));
    check(lastIn - shutAt < 10000, `  the last one let in began ${lastIn - shutAt} ms after the door was shut (at most 10 s)`);
    razorpay.slowMs = 0;

    // A client whose package is not written down yet: her page adds it, with the door open (the control is below)
    const pack = await add('packages', { psychologist_id: people[23].therapist, package_type: 'package_4', session_count: 4, price: 4000 });
    await add('sessions', { client_id: people[23].client, psychologist_id: people[23].therapist, package_id: pack.id, status: 'booked', scheduled_date: day(30), scheduled_time: '09:00:00', payment_id: null, package_group_id: null });
    const packagesOf = async (p) => [(await p.ask('GET', '/api/clients/packages', { token: people[23].token })).status, (await q('select 1 from client_packages where client_id = $1', [people[23].client])).length];

    // ── Shut: nothing changes ──────────────────────────────────────────────────────────────────────
    const LOGS = ['audit_logs', 'security_logs', 'user_interaction_logs']; // who read and signed in
    const print = async () => {
      const out = {};
      for (const t of [...TABLES.filter((x) => !LOGS.includes(x)), 'slot_locks', 'session_work', 'tasks']) [{ h: out[t] }] = await q(`select count(*) || ':' || coalesce(md5(string_agg(x::text, '|' order by x::text)), '') as h from public."${t}" x`);
      return out;
    };
    const sent = () => people.reduce((n, c) => n + told(c)[0] + told(c)[1] + of(c.n).events.length, 0);
    const [rowsThen, sentThen, ordersThen] = [await print(), sent(), razorpay.orders.length];
    const booked = (await sessionsOf(plain))[0];
    await sleep(6500); // older than PAYMENT_RECONCILE_AFTER_MS: with the door open the status page finishes it
    for (const [i, p] of [a, b].entries()) {
      const refusals = {
        'an order': order(p, people[23]), 'Razorpay’s notice': notice(p, held), 'the browser’s call after paying': success(p, late),
        'a staff edit': p.ask('PUT', `/api/admin/sessions/${booked.id}`, { token: staff, body: { scheduled_date: DAY, scheduled_time: '12:00:00' } }),
        'a therapist’s save': p.ask('PUT', '/api/psychologists/availability', { token: plain.therapistToken, body: { date: DAY, add: ['16:00'] } }),
        'a client’s move': p.ask('PUT', `/api/clients/sessions/${booked.id}/reschedule`, { token: plain.token, body: { new_date: DAY, new_time: '12:00:00', psychologist_id: plain.therapist } }),
        'a new account': p.ask('POST', '/api/auth/register/client', { body: {} }), 'Google’s return': p.ask('GET', '/api/oauth2/callback?code=x&state=y'),
      };
      const got = {};
      for (const [k, r] of Object.entries(refusals)) got[k] = [(await r).status, (await r).body?.code];
      is(Object.values(got).every(([x, y]) => x === 503 && y === 'NOT_SAVED') ? 'all' : got, 'all', `shut, program ${i + 1}: ${Object.keys(got).join(', ')}: refused with the one answer`);
      const reads = {
        'the therapists': '/api/public/psychologists', 'the plans': '/api/plans', 'a client’s sessions': ['/api/clients/sessions', plain.token], 'the therapist’s sessions': ['/api/psychologists/sessions', plain.therapistToken],
        'staff’s sessions': ['/api/admin/sessions/all', staff], 'finance’s month': [`/api/finance/dashboard?dateFrom=${day(-60).slice(0, 7)}-01`, staff], 'the days with a fresh calendar': `/api/availability/psychologist/${plain.therapist}/range?startDate=${DAY}&endDate=${DAY}&sync=1`,
        'the status of a paid order': `/api/payment/booking-status/${held.order}`,
      };
      const read = {};
      for (const [k, r] of Object.entries(reads)) { const [url, token] = [].concat(r); read[k] = (await p.ask('GET', url, { token })).status; }
      is(Object.values(read).every((x) => x === 200) ? 'all' : read, 'all', `  reading works: ${Object.keys(read).join(', ')}`);
      const login = await p.ask('POST', '/api/auth/login', { body: { email: 'desk@example.test', password: PASSWORD } });
      is(login.status, 200, '  staff sign in with their password');
    }
    is([await packagesOf(a), await packagesOf(b)], [[200, 0], [200, 0]], 'a client looks at a package that is not written down yet: shown, not added');
    const young = await api();
    is([(await order(young, people[23])).status, (await notice(young, held)).status, (await young.ask('GET', '/api/plans')).status], [503, 503, 200], 'a program that starts while the door is shut: refuses from its first request on, and reads');
    await sleep(2500);
    const lines = async () => (await q('select count(*)::int as n from switch_door_programs where turn is not null'))[0].n;
    const three = await lines();
    young.child.kill('SIGTERM');
    is([three, await young.child.ended, await lines()], [3, 0, 2], '  told to stop it takes its line away');
    await sleep(1500);
    is([await print(), sent(), razorpay.orders.length], [rowsThen, sentThen, ordersThen], '  no row of a copied table changed (but the logs of who read), nothing was sent, no order made');

    // ── A program that stands still ────────────────────────────────────────────────────────────────
    is((await doors('bookings', 'open')).code, 0, 'bookings open');
    await sleep(4500);
    is((await a.ask('POST', '/api/coupons/validate', { token: plain.token, body: { code: 'NONE', amount: 1500 } })).status, 200, '  the program goes on');
    b.child.kill('SIGSTOP');
    await sleep(300);
    is((await doors('bookings', 'shut')).code, 0, 'one of the two programs stands still, and bookings are shut');
    await sleep(4000);
    st = await doors('status');
    is([st.code, st.json.waitsFor.map((p) => p.knows)], [1, [false]], '  status: one program has not said that it knows, exit 1');
    const waiting = order(b, people[23]);
    await sleep(7000);
    b.child.kill('SIGCONT');
    is([(await waiting).status, (await q('select 1 from payments where client_id = $1', [people[23].client])).length], [503, 0], '  it goes on 11 s later: the order that waited for it is refused');
    await until(async () => (st = await doors('status')).code === 0, 'status 0');
    is([(await doors('jobs', 'open')).code, (await q('select jobs from switch_doors'))[0].jobs], [1, 'shut'], 'jobs open is refused while bookings are shut');

    // ── Open again ─────────────────────────────────────────────────────────────────────────────────
    const noJob = workers.map((w) => [events(w, 'job.done').filter((l) => l.job !== 'listing-refresh').length, events(w, 'job.failed').length]);
    is([noJob, (await q('select first_job_at from switch_doors'))[0].first_job_at], [[[0, 0], [0, 0]], null], 'until now neither worker has run a job, and none is noted');
    is((await doors('bookings', 'open')).code, 0, 'bookings open');
    await sleep(3500);
    const again = asked.filter((x) => x.r.status === 503);
    const answers = [];
    for (const x of again) answers.push((await (x.kind === 'order' ? order(a, x.c) : notice(b, x.c))).status);
    is(answers.every((x) => x === 200) ? 'all' : answers, 'all', '  every booking that was refused goes through when it is asked for or reported again');
    is([(await success(a, late)).status, (await notice(a, late)).status, (await notice(b, held)).status], [200, 200, 200], '  and the two payments that waited');
    const paid = [plain, held, late, ...people.slice(10, 20)];
    await until(async () => (await Promise.all(paid.map(sessionsOf))).every((r) => r.length === 1 && r[0].notified_at), 'the messages');
    await sleep(1500);
    is(paid.map((c) => told(c).join()).filter((x) => x !== '3,2'), [], `  ${paid.length} payments, ${paid.length} sessions, each told once: 3 emails and 2 WhatsApp messages`);
    is((await a.ask('PUT', '/api/psychologists/availability', { token: plain.therapistToken, body: { date: DAY, add: ['16:00'] } })).status, 200, '  a therapist saves');
    is(await packagesOf(a), [200, 1], '  the package is added at the next look');
    is((await b.ask('PUT', `/api/admin/sessions/${booked.id}`, { token: staff, body: { scheduled_date: DAY, scheduled_time: '12:00:00' } })).status, 200, '  staff move a session');
    st = await doors('status');
    is([st.code, st.json.jobs, st.json.firstJobAt], [0, 'shut', null], '  jobs are still held back');

    // ── The database is away, the door open ────────────────────────────────────────────────────────
    const rest = (what) => require('./supabaseCopy').docker([what, `${s.project}-rest-1`]);
    const orderNow = async (p) => { const r = await order(p, people[23]); return [r.status, r.body?.code]; };
    rest('pause');
    try {
      await sleep(11000);
      is([await orderNow(a), await orderNow(b)], [[503, 'NOT_SAVED'], [503, 'NOT_SAVED']], 'the database cannot be reached for 11 s: both programs refuse, though the door is open');
    } finally { rest('unpause'); }
    await until(async () => (await orderNow(a))[0] === 200, 'an order after the database is back', 30);
    check(true, '  and take an order when it is back');

    is((await doors('jobs', 'open')).code, 0, 'jobs open');
    await until(() => workers.some((w) => events(w, 'job.done').some((l) => l.job !== 'listing-refresh')), 'the first job', 130);
    const [noted] = await q('select first_job_at, first_job from switch_doors');
    check(Boolean(noted.first_job_at && noted.first_job), `  no restart was needed: the first job ran and is noted (${noted.first_job})`);
    await Promise.all(['auto-tasks', 'slot-lock-cleanup', 'whatsapp-record'].map((j) => program(['worker.js', '--run', j]).ended));
    is(await q('select first_job_at, first_job from switch_doors'), [noted], '  more jobs do not change what is noted');
    // Many first jobs at one moment: one is noted
    await q('update switch_doors set first_job_at = null, first_job = null');
    const many = await Promise.all(Array.from({ length: 8 }, async (_, i) => { const c = new Client({ connectionString: s.DATABASE_URL }); await c.connect(); try { await c.query("select switch_doors_job($1, gen_random_uuid(), '{}')", [`job-${i}`]); return (await c.query('select first_job, first_job_at from switch_doors')).rows[0]; } finally { await c.end(); } }));
    is(new Set(many.map((r) => JSON.stringify(r))).size, 1, '  of eight at the same moment one is noted');

    // ── A job that runs when the door is shut ──────────────────────────────────────────────────────
    const { lockKeyOf } = require('../../jobs/registry');
    const job = new Client({ connectionString: s.DATABASE_URL });
    await job.connect();
    await job.query('select pg_advisory_lock($1, $2)', lockKeyOf('refund-check'));
    await doors('bookings', 'shut');
    await doors('jobs', 'shut');
    await until(async () => (st = await doors('status')).json.jobsRunning.join() === 'refund-check' && !st.json.waitsFor.length, 'only that job');
    is(st.code, 1, 'a job that still runs when its door is shut is named by status, exit 1');
    await job.end();
    await until(async () => (st = await doors('status')).code === 0, 'status 0');
    check(true, '  and with its end status is 0');
    // Opened, so that the workers may have jobs when they are told to stop
    await doors('bookings', 'open');
    await doors('jobs', 'open');
    workers.forEach((w) => w.kill('SIGTERM'));
    await Promise.all(workers.map((w) => w.ended));
    is((await q('select jobs from switch_door_programs where turn is null')).length, 0, '  a worker that stops leaves no line behind');
  }

  if (part('lost')) {
    // ── A job whose lock is lost, a worker that dies ───────────────────────────────────────────────
    await doors('jobs', 'shut'); // makes the row
    is([(await doors('bookings', 'open')).code, (await doors('jobs', 'open')).code], [0, 0], 'both doors open');
    const slow = program(['worker.js', '--run', 'refund-check'], { SLOW_JOB_MS: '14000' });
    await until(() => slow.said.includes('slow job begins'), 'the slow job');
    await doors('jobs', 'shut');
    await q("select pg_terminate_backend(pid) from pg_stat_activity where application_name = 'koott-worker'");
    const seen = [];
    while (!slow.said.includes('slow job ends')) { st = await doors('status'); if (!slow.said.includes('slow job ends')) seen.push([st.code, st.json.jobsRunning.join()].join(' ')); await sleep(200); }
    is([seen.length > 5, [...new Set(seen)]], [true, ['1 refund-check']], `its lock is cut and it runs on: status names it each of ${seen.length} times, exit 1`);
    is([await slow.ended, (await doors('status')).code], [0, 0], '  when it has ended its line is gone, status 0');
    await doors('jobs', 'open');
    const dies = program(['worker.js', '--run', 'refund-check'], { SLOW_JOB_MS: '60000' });
    await until(() => dies.said.includes('slow job begins'), 'the slow job');
    dies.kill('SIGKILL');
    await dies.ended;
    await doors('jobs', 'shut');
    is((await doors('status')).code, 1, '  a worker that was killed at its job is still waited for');
    const old = () => q("update switch_door_programs set seen_at = seen_at - interval '40 days' where turn is null or busy > 0");
    const [{ program: dead }] = await q('select program from switch_door_programs where turn is null');
    is((await doors('stopped', dead, '--by=AB')).code, 1, '  nobody can say that it is stopped while it was heard of just now');
    // A second one, of the same job
    await doors('jobs', 'open');
    await q("select pg_terminate_backend(pid) from pg_stat_activity where application_name = 'koott-worker'");
    const dies2 = program(['worker.js', '--run', 'refund-check'], { SLOW_JOB_MS: '60000' });
    await until(() => dies2.said.includes('slow job begins'), 'the slow job');
    dies2.kill('SIGKILL');
    await dies2.ended;
    await doors('jobs', 'shut');
    const [{ program: dead2 }] = await q('select program from switch_door_programs where turn is null and program <> $1', [dead]);
    await old();
    st = await doors('status', '--programs=2');
    is([st.code, st.json.lost.map((l) => l.program).sort(), st.json.jobsRunning, [dead, dead2].every((x) => st.said.includes(`stopped ${x} --by=AB`))], [2, [dead, dead2].sort(), ['refund-check'], true], '  40 days later: status 2, and both are named with what to do');
    is([(await doors('stopped', dead, '--by=AB')).code, (st = await doors('status')).code, st.json.lost.map((l) => l.program)], [0, 2, [dead2]], '  one is said to be stopped: the other still counts');
    is([(await doors('stopped', dead2, '--by=CD')).code, (await doors('stopped', dead2, '--by=CD')).code, (st = await doors('status')).code], [0, 1, 0], '  the other too, once: status 0');
    is(st.json.stopped.map((x) => [x.program, x.by, x.jobs]), [[dead, 'AB', ['refund-check']], [dead2, 'CD', ['refund-check']]], '  status shows who said it of which program and job');

    // ── An API program that is killed with a change in hand ────────────────────────────────────────
    const third = await api();
    razorpay.slowMs = 20000;
    const cut = order(third, people[23]).catch(() => null);
    await sleep(4000);
    third.child.kill('SIGKILL');
    await Promise.all([third.child.ended, cut]);
    razorpay.slowMs = 0;
    await old();
    await doors('bookings', 'shut');
    await sleep(13000);
    st = await doors('status', '--programs=2');
    is([st.code, st.json.programs, st.json.lost.map((l) => [l.kind, l.busy])], [2, 2, [['api', 1]]], 'an API program killed with a change in hand, long ago: status 2 also with the right number, and it is named');
    is([(await doors('stopped', st.json.lost[0].program, '--by=AB')).code, (await doors('status', '--programs=2')).code], [0, 0], '  a person says that it is stopped: 0');
    await doors('bookings', 'open');

    // ── A koott-b that does not know of the doors ──────────────────────────────────────────────────
    await q('alter function switch_doors_seen(uuid, integer, integer) rename to switch_doors_seen_later');
    await q("notify pgrst, 'reload schema'");
    await sleep(2500);
    const blind = await api();
    await doors('bookings', 'shut');
    await sleep(12500);
    await q("update switch_door_programs set seen_at = seen_at - interval '2 minutes'");
    st = await doors('status', '--programs=0');
    is([st.code, st.json.lost.length], [2, 2], 'two programs that were never told of the shut door and are silent: status 2 names both, also with --programs=0');
    await q('delete from switch_door_programs'); // as if only the one below ran
    is([(await order(blind, people[23])).status, (await doors('status')).code, (await doors('status', '--programs=3')).code, (await doors('status', '--programs=0')).code], [200, 2, 1, 0], 'a program that cannot ask still takes an order: status 2, with the number that runs 1; 0 only when told that none runs');
    await q('alter function switch_doors_seen_later(uuid, integer, integer) rename to switch_doors_seen');
    await q("notify pgrst, 'reload schema'");
    await until(async () => (st = await doors('status', '--programs=3')).code === 0, 'status 0');
    is([(await order(blind, people[23])).status, st.json.programs], [503, 3], '  when it can ask it refuses, three are heard of, status 0');
    is([(await doors('status', '--programs=2')).code, (await doors('status', '--programs=4')).code], [1, 1], '  one more or one fewer than given: 1');
    blind.child.kill('SIGTERM');
    await blind.child.ended;

    // ── 0087 taken back and in again under running programs ───────────────────────────────────────
    await doors('bookings', 'open');
    await sleep(3000);
    await q('delete from switch_doors'); // step 1 of the file, and then step 2
    await sleep(10000);
    await db.query(backOf0087());
    await q('delete from schema_migrations where file_name = $1', [FILE_0087]);
    await sleep(12000); // longer than an answer counts
    const fresh = [await person(), await person(), await person()];
    is([(await order(a, fresh[0])).status, (await order(b, fresh[1])).status], [200, 200], '0087 is taken back as its file says: two running programs go on taking orders');
    is((await migrate(s.DATABASE_URL))[0], 0, '  and applied again under them');
    await sleep(2000);
    await doors('bookings', 'shut');
    await until(async () => (st = await doors('status', '--programs=2')).code === 0, 'status 0');
    is([(await order(a, fresh[2])).status, (await order(b, fresh[2])).status], [503, 503], '  they know of the doors again without a restart: shut, both refuse');

    // ── The database itself refuses (0077) ─────────────────────────────────────────────────────────
    await q('create schema if not exists production_upgrade');
    await q('create table production_upgrade.state (tables text[])');
    await q('insert into production_upgrade.state values ($1)', [TABLES]);
    await db.query(fs.readFileSync(path.join(ROOT, 'supabase/migrations/0077_only_the_copy_writes.sql'), 'utf8'));
    for (const t of TABLES) await q(`do $$ begin if exists (select 1 from pg_trigger where tgrelid = 'public.${t}'::regclass and tgname = 'copy_refuses_writes') then alter table public."${t}" enable trigger copy_refuses_writes; end if; end $$`);
    const made = razorpay.orders.length;
    is([(await order(a, people[23])).status, razorpay.orders.length - made], [503, 0], 'the tables are closed by the database too: the door refuses first, before Razorpay is asked');
    const inAndOut = await a.ask('POST', '/api/auth/login', { body: { email: 'desk@example.test', password: PASSWORD } });
    is([inAndOut.status, (await a.ask('GET', '/api/admin/sessions/all', { token: staff })).status, (await a.ask('POST', '/api/auth/logout', { token: staff, body: {} })).status], [200, 200, 200], '  signing in, reading and signing out work');
    const refused = await doors('bookings', 'open');
    is([refused.code, /still closed/.test(refused.said)], [1, true], '  bookings open is refused until copy.js open');

    // ── Rights ─────────────────────────────────────────────────────────────────────────────────────
    const rights = await q(`select r, has_table_privilege(r, 'public.switch_doors', 'select') as t, has_function_privilege(r, 'public.switch_doors_seen(uuid,integer,integer)', 'execute') as f,
      has_function_privilege(r, 'public.switch_doors_job(text,uuid,text[])', 'execute') and has_function_privilege(r, 'public.switch_doors_worker(uuid,text[])', 'execute') and has_table_privilege(r, 'public.switch_door_stopped', 'insert') as j from unnest(array['anon', 'authenticated', 'service_role']) r`);
    is(rights.map((r) => [r.t, r.f, r.j]), [[false, false, false], [false, false, false], [true, true, true]], 'the row and its functions: the service role’s only');
  }

  a.child.kill('SIGTERM');
  is(await a.child.ended, 0, 'the API stops as before');
}

/** 0087 is applied after the files with a higher number, as on every database that has those already; run again; taken back. */
async function lateMigration(url, name) {
  const db = new Client({ connectionString: url });
  await db.connect();
  const shape = async () => (await db.query(`select (select array_agg(table_name || '.' || column_name || ' ' || data_type || ' ' || coalesce(column_default, '-') order by 1::text, table_name, ordinal_position) from information_schema.columns where table_name like 'switch_door%') as columns,
    (select array_agg(proname || ' ' || coalesce(proacl::text, '-') order by proname) from pg_proc where proname like 'switch_doors_%') as functions,
    (select array_agg(relname || ' ' || relrowsecurity || ' ' || coalesce(relacl::text, '-') order by relname) from pg_class where relname in ('switch_doors', 'switch_door_programs', 'switch_door_stopped')) as tables`)).rows[0];
  const then = await shape();
  check(then.functions?.length === 3 && then.tables?.length === 3, `${name}: 0087 is there`, then);
  await db.query(backOf0087());
  await db.query('delete from schema_migrations where file_name = $1', [FILE_0087]);
  is(await shape(), { columns: null, functions: null, tables: null }, '  taken back by the lines in the file, nothing of it is left');
  const later = fs.readdirSync(path.join(ROOT, 'supabase/migrations')).filter((f) => f.endsWith('.sql') && f > FILE_0087).sort();
  is((await db.query('select file_name from schema_migrations where file_name > $1', [FILE_0087])).rows.map((r) => r.file_name).sort(), later, `  the ${later.length} files with a higher number are recorded`);
  check(later.length > 0, '  and there are some');
  const [code, said] = await migrate(url);
  check(code === 0 && /Applied 1 migration/.test(said), '  scripts/migrate.js applies the lower number that comes later, exit 0', said);
  is(await shape(), then, '  and it is as it was');
  await db.query("insert into switch_doors (bookings, jobs, turn) values ('shut', 'shut', 7)");
  await db.query(sqlOf0087());
  await db.query(sqlOf0087());
  is((await db.query('select bookings, jobs, turn from switch_doors')).rows, [{ bookings: 'shut', jobs: 'shut', turn: 7 }], '  the file run twice more: no error, and a shut door stays shut');
  is([await shape(), (await migrate(url, '--status'))[0]], [then, 0], '  nothing else changed; migrate.js --status ends with 0');
  await db.end();
}

(async () => {
  let db;
  const only0087 = process.argv[2] === 'migration';
  const run = require('./ownRun').ownRun('koott-doors', { plain: [55892, 55893], ...(only0087 && { supabase: [55894, 55895] }) });
  run.atEnd(() => running.forEach((child) => child.kill('SIGKILL')));
  try {
    if (only0087) {
      await lateMigration(stack.start(run.plain, { stdio: 'ignore' }).DATABASE_URL, 'plain Postgres');
      const { DATABASE_URL } = await require('./supabaseCopy').start(run.supabase);
      if ((await require('../../scripts/migrate').run({ argv: [], connectionString: DATABASE_URL, out: () => {} })) !== 0) throw new Error('the migrations did not finish');
      await lateMigration(DATABASE_URL, 'Supabase');
      return;
    }
    const ports = [await listen(world), await listen(interakt), await listen(razorpayServer)];
    const s = stack.start(run.plain, { stdio: 'ignore' });
    settings = {
      PATH: process.env.PATH, NODE_ENV: 'test', LIVE_JOBS: 'on', KOOTT_ENV: 'local', TZ: 'UTC',
      DATABASE_URL: s.DATABASE_URL, DATABASE_API_URL: s.DATABASE_API_URL, DATABASE_API_KEY: s.DATABASE_API_KEY,
      SUPABASE_URL: 'http://127.0.0.1:9', SUPABASE_ANON_KEY: 'none', SUPABASE_SERVICE_ROLE_KEY: 'none',
      JWT_SECRET: 'prove', FRONTEND_URL: 'http://localhost:3000', ALLOWED_ORIGINS: 'http://localhost:3000',
      RAZORPAY_TEST_KEY_ID: 'rzp_test_proof', RAZORPAY_TEST_KEY_SECRET: SECRET, RAZORPAY_TEST_WEBHOOK_SECRET: SECRET,
      EMAIL_USER: 'koott@example.test', EMAIL_PASSWORD: 'none', EMAILS_OFF: 'off', COMPANY_ADMIN_EMAIL: 'staff@example.test',
      GOOGLE_CLIENT_ID: 'made-up', GOOGLE_CLIENT_SECRET: 'made-up', GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify({ client_email: 'robot@example.test', private_key: 'made-up' }),
      INTERAKT_API_KEY: 'made-up', OUTSIDE_PORT: String(ports[0]), INTERAKT_PORT: String(ports[1]), RAZORPAY_PORT: String(ports[2]),
      AWS_ACCESS_KEY_ID: 'made-up', AWS_SECRET_ACCESS_KEY: 'made-up', AWS_CONFIG_FILE: '/dev/null', AWS_SHARED_CREDENTIALS_FILE: '/dev/null', AWS_EC2_METADATA_DISABLED: 'true',
    };
    db = new Client({ connectionString: s.DATABASE_URL });
    db.on('error', () => {});
    await db.connect();
    await prove(db, { ...s, project: run.plain.project });
  } catch (err) {
    check(false, `stopped: ${err.stack}`, [...running].map((c) => c.said.slice(-1200)));
  } finally {
    running.forEach((child) => child.kill('SIGKILL'));
    if (db) await db.end().catch(() => {});
    [world, interakt, razorpayServer].forEach((server) => { server.closeAllConnections(); server.close(); });
    console.log(failed ? `${failed} failed` : 'all passed');
    process.exitCode = failed ? 1 : 0;
  }
})();
