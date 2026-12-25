#!/usr/bin/env node
/**
 * Proves that a booking's Meet link and messages are made once, whoever makes them and wherever one is
 * stopped, on a real Postgres and with real processes (parallel AWS story 7.3, criteria 3, 4 and 9):
 *
 *   node deploy/local-aws/sessionWorkProof.js     about six minutes on a quiet Mac
 *
 * Google, the mail server and Interakt are played on this machine (sessionWorkOutside.cjs) and count
 * what they get: nothing can reach anybody. The servers are its own (koott-session-work-…, ownRun.js),
 * removed at the end, pass or fail, so it can run beside another proof. Exit 0 when all pass.
 */
const http = require('http');
const path = require('path');
const { fork, spawn } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const OUTSIDE = path.join(__dirname, 'sessionWorkOutside.cjs');
const NO_DOTENV = path.join(ROOT, '__tests__', 'support', 'noDotenv.cjs');

// ── A koott-b process: the API's side of a booking, and a sweeper without the job's lock ─────────
if (process.argv[2] === 'koott-b') {
  const stop = require('./sessionWorkOutside.cjs');
  const { createSessionFromSlotLock, sweepUnfinishedBookings } = require('../../services/sessionCreationService');
  const calls = {
    stop: (more) => { const { seen } = stop; Object.assign(stop, { at: 0, seen: 0 }, more); return { seen }; },
    book: async (lock) => { const r = await createSessionFromSlotLock(lock); return { id: r.session?.id, error: r.error }; },
    sweep: () => sweepUnfinishedBookings({ leaveMs: 0, againMs: 200 }),
  };
  process.on('message', async ({ n, call, args }) => {
    let answer;
    try { answer = await calls[call](...args); } catch (e) { answer = { threw: e.message }; }
    process.send({ n, answer: answer || null });
  });
  process.send({ ready: true });
  return;
}

const { Client } = require('pg');
const stack = require('./stack');
const { readTables, rowFor } = require('./sampleRows');

let failed = 0;
const check = (ok, what, detail) => {
  if (!ok) failed += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${!ok && detail !== undefined ? `\n       ${JSON.stringify(detail).slice(0, 1500)}` : ''}`);
};
const is = (got, want, what) => check(JSON.stringify(got) === JSON.stringify(want), what, got);
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
async function until(fn, what, seconds = 30) {
  for (let i = 0; i < seconds * 20; i += 1) { if (await fn()) return; await sleep(50); }
  throw new Error(`waited ${seconds} s for ${what}`);
}

// ── What is outside. Every booking has a client of its own, so its number is in all that goes out ──
const got = new Map(); // number -> { events, mails, whatsapps }
const of = (n) => { if (!got.has(n)) got.set(n, { events: [], mails: [], whatsapps: [] }); return got.get(n); };
const numberIn = (text) => Number(/Meera(\d+)x/.exec(text)?.[1] || 0);
const calendars = new Map(); // `account|id` -> event
let slowMs = 0;
let onGot = null; // (kind, number, how many of that kind) => true: no answer
let made = 0;
async function took(kind, n) {
  const list = of(n)[kind];
  if (onGot?.(kind, n, list.length)) return true;
  await sleep(slowMs);
  return false;
}
const reading = (fn) => http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', () => fn(req, res, JSON.parse(body)));
});
const world = reading(async (req, res, b) => {
  const say = (status, data) => res.writeHead(status).end(JSON.stringify(data));
  if (req.url === '/mail') {
    const n = numberIn(b.subject + b.text);
    of(n).mails.push(b.to);
    if (!(await took('mails', n))) say(200, {});
    return;
  }
  const key = `${b.account}|${b.id || b.event.id}`;
  if (req.url === '/google/insert') {
    if (calendars.has(key)) { say(409, {}); return; }
    made += 1;
    const event = { ...b.event, status: 'confirmed', hangoutLink: `https://meet.example.test/${made}` };
    calendars.set(key, event);
    const n = numberIn(JSON.stringify(event));
    of(n).events.push(event);
    if (!(await took('events', n))) say(200, event);
    return;
  }
  const event = calendars.get(key);
  if (event && req.url === '/google/delete') event.status = 'cancelled';
  say(event ? 200 : 404, event || {});
});
const interakt = reading(async (req, res, b) => {
  const n = numberIn(JSON.stringify(b));
  of(n).whatsapps.push(b.template.name);
  if (!(await took('whatsapps', n))) res.writeHead(200).end(JSON.stringify({ result: true, id: 'm' }));
});
const listen = (server) => new Promise((r) => { server.listen(0, '127.0.0.1', () => r(server.address().port)); });

// ── Processes ────────────────────────────────────────────────────────────────────────────────────
const running = new Set();
const logs = [];
let settings;
const keep = (child) => {
  running.add(child);
  child.said = '';
  [child.stdout, child.stderr].forEach((s) => s.on('data', (d) => { child.said += d; logs.push(String(d)); }));
  child.ended = new Promise((resolve) => { child.on('exit', (code, signal) => { running.delete(child); resolve(signal || code); }); });
  return child;
};
async function koott() {
  const child = keep(fork(__filename, ['koott-b'], { cwd: ROOT, silent: true, execArgv: ['-r', NO_DOTENV], env: settings }));
  const waiting = new Map();
  let n = 0;
  await new Promise((resolve, reject) => {
    child.on('message', (m) => { if (m.ready) { resolve(); return; } waiting.get(m.n)(m.answer); waiting.delete(m.n); });
    child.ended.then((how) => { reject(new Error(`koott-b ended: ${how} ${child.said.slice(-500)}`)); waiting.forEach((answer) => answer({ ended: how })); });
  });
  return { child, ended: child.ended, kill: (s = 'SIGKILL') => child.kill(s), do: (call, ...args) => new Promise((resolve) => { n += 1; waiting.set(n, resolve); child.send({ n, call, args }); }) };
}
const runSweeper = () => keep(spawn(process.execPath, ['-r', NO_DOTENV, '-r', OUTSIDE, 'worker.js', '--run', 'booking-sweeper'], { cwd: ROOT, env: settings, stdio: ['ignore', 'pipe', 'pipe'] }));

async function prove(s, db) {
  const q = async (text, values) => (await db.query(text, values)).rows;
  const tables = new Map((await readTables(db)).map((t) => [t.name, t]));
  const have = {};
  const add = async (name, more) => {
    const row = { ...rowFor(tables.get(name), have), ...more };
    const names = Object.keys(row);
    return (await q(`insert into public."${name}" (${names.map((k) => `"${k}"`)}) values (${names.map((_, i) => `$${i + 1}`)}) returning *`, Object.values(row)))[0];
  };
  const therapists = [];
  for (const [i, google] of [null, { access_token: 'own-google', refresh_token: 'r', expiry_date: Date.now() + 864e5 }].entries()) {
    therapists.push(await add('psychologists', { first_name: 'Anil', last_name: 'Test', email: `anil${i}@example.test`, phone: `+91900000001${i}`, google_calendar_credentials: google && JSON.stringify(google) }));
  }

  let last = 0;
  /** Booking number n: a client, a paid order and its held time. Every other therapist has Google. */
  async function order() {
    last += 1;
    const n = last;
    const therapist = therapists[n % 2];
    const user = await add('users', { email: `client${n}@example.test`, role: 'client' });
    const client = await add('clients', { user_id: user.id, first_name: `Meera${n}x`, last_name: 'Test', phone_number: `+9190001${String(n).padStart(5, '0')}` });
    const day = new Date(Date.UTC(2027, 1, 1 + n * 3)) // no two of them ask for the same day at once
     .toISOString().slice(0, 10);
    const lock = { order_id: `order_${n}`, client_id: client.id, psychologist_id: therapist.id, scheduled_date: day, scheduled_time: `${String(8 + (n % 10)).padStart(2, '0')}:00:00` };
    await add('payments', { client_id: client.id, psychologist_id: therapist.id, razorpay_order_id: lock.order_id, transaction_id: `t_${n}`, amount: 1500, status: 'success', session_type: 'individual' });
    const held = await add('slot_locks', { ...lock, status: 'PAYMENT_SUCCESS', slot_expires_at: new Date(Date.now() + 9e5) });
    return { n, lock: { ...held, scheduled_date: day } };
  }
  const sessionOf = async (n) => (await q('select s.*, w.ended, w.steps from sessions s join payments p on p.id = s.payment_id left join session_work w on w.session_id = s.id where p.razorpay_order_id = $1', [`order_${n}`]))[0];
  const done = async (n) => (await sessionOf(n))?.ended === 'done';
  /** What a stopped program held is free, and what is open is old enough for the sweeper. */
  const later = () => q("update session_work set work_until = least(work_until, now()), created_at = created_at - interval '2 minutes' where finished_at is null");
  const counts = (n) => { const g = of(n); return [g.events.filter((e) => e.status !== 'cancelled').length, g.mails.length, g.whatsapps.length]; };
  const ALL = [1, 3, 2]; // one event; client, therapist, staff; client, therapist

  const [a, b] = [await koott(), await koott()];

  // ── No stop, and how many steps there are ────────────────────────────────────────────────────
  const plain = await order();
  await a.do('stop', { from: 'rpc/claim_therapist_time' });
  await a.do('book', plain.lock);
  await until(() => done(plain.n), 'the first booking');
  const steps = (await a.do('stop')).seen;
  is(counts(plain.n), ALL, `a booking without a stop: 1 event, 3 emails, 2 WhatsApp messages; ${steps} requests to the database`);

  // ── Two at once, in both orders ──────────────────────────────────────────────────────────────
  slowMs = 700;
  for (const [first, second] of [['the scheduled run', '--run'], ['--run', 'the scheduled run']]) {
    const some = [];
    for (let i = 0; i < 4; i += 1) some.push(await order());
    // The API is killed before it begins: all four are the sweepers'.
    for (const o of some) { const p = await koott(); await p.do('stop', { from: 'rpc/claim_therapist_time', at: 1, when: 'after' }); p.do('book', o.lock); await p.ended; }
    await later();
    const go = (who) => (who === '--run' ? runSweeper().ended : b.do('sweep').then((r) => (r.success ? 0 : r)));
    const one = go(first);
    await until(() => some.some((o) => of(o.n).mails.length), 'the first email');
    const two = go(second);
    is(await Promise.all([one, two]), [0, 0], `${first} is sending, ${second} starts: both end well`);
    is(some.map((o) => counts(o.n)), some.map(() => ALL), '  4 bookings: each 1 event, 3 emails, 2 WhatsApp messages');
  }
  const both = await order();
  a.do('book', both.lock);
  await until(() => of(both.n).mails.length, 'its first email');
  await later().catch(() => {}); // even when its time is over, it asks before each message
  const met = await Promise.all([b.do('sweep'), a.do('sweep')]);
  await until(() => done(both.n), 'the booking');
  check(met.every((r) => r.success), 'the API is at a booking, two sweepers start on it', met);
  const metCounts = counts(both.n);
  check(metCounts[0] === 1 && metCounts[1] <= 3 && metCounts[2] === 2, `  its claim taken away on top: ${metCounts.join(', ')}, nothing twice`, metCounts);
  slowMs = 0;

  // ── Killed at every request to the database, before it and after it ──────────────────────────
  const cases = [];
  for (let at = 1; at <= steps; at += 1) for (const when of ['before', 'after']) cases.push({ at, when, what: `${when} request ${at}` });
  // … and while each thing outside had what it was given, its answer not yet back.
  for (const [kind, times] of [['events', 1], ['mails', 3], ['whatsapps', 2]]) for (let nth = 1; nth <= times; nth += 1) for (let both2 = 0; both2 < 2; both2 += 1) cases.push({ kind, nth, what: `${kind} ${nth} taken, no answer yet` });
  const waiting = new Map();
  onGot = (kind, n, nth) => {
    const c = waiting.get(n);
    if (!c || c.kind !== kind || c.nth !== nth) return false;
    waiting.delete(n);
    c.p.kill();
    return true;
  };
  const todo = [...cases];
  const lane = async () => {
    for (let c = todo.shift(); c; c = todo.shift()) {
      Object.assign(c, await order());
      c.p = await koott();
      if (c.kind) waiting.set(c.n, c); else await c.p.do('stop', { from: 'rpc/claim_therapist_time', at: c.at, when: c.when });
      c.p.do('book', c.lock);
      await Promise.race([c.p.ended, until(() => done(c.n), 'an end', 60)]);
      c.survived = await done(c.n) && c.p.child.exitCode === null && c.p.child.signalCode === null;
      c.p.kill();
      c.before = counts(c.n);
    }
  };
  await Promise.all([lane(), lane(), lane()]);
  onGot = null;
  await later();
  const swept = await Promise.all([a.do('sweep'), b.do('sweep'), a.do('sweep')]);
  check(swept.every((r) => r.success), `${cases.length} bookings, each one's program killed at another moment; three sweepers at once finish them`, swept);
  const table = {};
  const wrong = [];
  for (const c of cases) {
    const row = await sessionOf(c.n);
    if (!row) { // killed before it was booked: there is no session, and nothing may be told
      if (counts(c.n).join() !== '0,0,0' || c.at !== 1 || c.when !== 'before') wrong.push([c.what, 'no session', counts(c.n)]);
      continue;
    }
    const [events, mails, whatsapps] = counts(c.n);
    const twice = [of(c.n).mails, of(c.n).whatsapps].some((l) => new Set(l).size !== l.length);
    const noted = (`${row.email_error || ''}`.match(/may have arrived/g) || []).length;
    const waNoted = (await q("select count(*)::int as n from whatsapp_messages where subject = $1 and state in ('sending', 'not_known')", [`session:${row.id}`]))[0].n;
    const told = (await q("select count(*)::int as n from tasks where auto_key like $1", [`booking_email_not_known:${row.id}%`]))[0].n;
    const fine = events === 1 && !twice && row.ended === 'done' && row.google_meet_link && row.notified_at
      && (mails === 3 || (mails === 2 && noted === 1)) && (whatsapps === 2 || (whatsapps === 1 && waNoted === 1)) && told === noted && Boolean(row.email_sent_at) === !/client: may/.test(row.email_error || '');
    if (!fine) wrong.push([c.what, c.before, [events, mails, whatsapps], { noted, waNoted, told, ended: row.ended, email_error: row.email_error, whatsapp_error: row.whatsapp_error }]);
    const kind = `${events} event, ${mails} emails${noted ? ` (${noted} not known, 1 task)` : ''}, ${whatsapps} WhatsApp${waNoted ? ` (${waNoted} not known)` : ''}`;
    table[kind] = (table[kind] || 0) + 1;
  }
  is(wrong, [], '  each has 1 event with its link, no message twice, and one that is missing is noted as not known');
  Object.entries(table).forEach(([kind, times]) => console.log(`       ${String(times).padStart(3)} × ${kind}`));
  const again = made + [...got.values()].reduce((sum, g) => sum + g.mails.length + g.whatsapps.length, 0);
  await q("update session_work set created_at = now() - interval '1 hour'");
  is([await runSweeper().ended, made + [...got.values()].reduce((sum, g) => sum + g.mails.length + g.whatsapps.length, 0) - again], [0, 0], '  one more run makes and sends nothing');

  // ── A release: ten bookings, the API and the worker stopped, nothing helped along ─────────────
  slowMs = 1500;
  const ten = [];
  for (let i = 0; i < 10; i += 1) ten.push(await order());
  await Promise.all(ten.map((o) => a.do('book', o.lock)));
  await until(() => ten.some((o) => of(o.n).mails.length), 'their first email');
  a.kill();
  await sleep(500);
  slowMs = 100;
  const start = Date.now();
  await q("update session_work set created_at = created_at - interval '1 minute' where finished_at is null");
  const job = runSweeper();
  const code = await job.ended;
  const seconds = Math.round((Date.now() - start) / 1000);
  const ends = await Promise.all(ten.map((o) => done(o.n)));
  check(code === 0 && ends.every(Boolean) && seconds < 300, `killed at ten bookings: \`--run booking-sweeper\` waits for what the killed one held, has all ten done after ${seconds} s, and then exits 0`, [code, ends]);
  check(ten.every((o) => { const [e, m, w] = counts(o.n); return e === 1 && m >= 2 && m <= 3 && w === 2; }), '  each 1 event, 2 WhatsApp messages and 3 emails, or 2 and one not known', ten.map((o) => counts(o.n)));

  // ── --run told to stop ───────────────────────────────────────────────────────────────────────
  slowMs = 1000;
  const eight = [];
  for (let i = 0; i < 8; i += 1) eight.push(await order());
  for (const o of eight) { const p = await koott(); await p.do('stop', { from: 'rpc/claim_therapist_time', at: 1, when: 'after' }); p.do('book', o.lock); await p.ended; }
  await later();
  const polite = runSweeper();
  await until(() => eight.some((o) => of(o.n).mails.length), 'its first email');
  polite.kill('SIGTERM');
  const stoppedWith = await polite.ended;
  const half = await Promise.all(eight.map((o) => done(o.n)));
  const cut = eight.filter((o, i) => !half[i] && counts(o.n).join() !== '0,0,0');
  check(stoppedWith === 1 && half.filter(Boolean).length === 3 && !cut.length, 'told to stop at 8 bookings, --run finishes the 3 it is at, begins no other, and exits 1 because work is left', [stoppedWith, half, cut.map((o) => counts(o.n))]);
  slowMs = 0;
  is([await runSweeper().ended, eight.map((o) => counts(o.n))], [0, eight.map(() => ALL)], '  the next run does the other 5: each 1, 3, 2');

  // ── Two hold it at once in the database ──────────────────────────────────────────────────────
  const [{ id: free }] = [await sessionOf(eight[0].n)];
  await q('update session_work set finished_at = null, ended = null where session_id = $1', [free]);
  const others = await Promise.all(Array.from({ length: 12 }, async () => { const c = new Client({ connectionString: s.DATABASE_URL }); c.on('error', () => {}); await c.connect(); return c; }));
  const took12 = await Promise.all(others.map((c) => c.query('select take_session_work($1, gen_random_uuid(), 60) as r', [free])));
  is(took12.filter((r) => r.rows[0].r.ok).length, 1, '12 connections ask for one session at the same moment: one has it');
  for (const [who, token] of [['nobody', null], ['anon', s.ANON_TOKEN], ['authenticated', stack.roleToken('authenticated', s.PGRST_JWT_SECRET)]]) {
    const no = [];
    for (const [what, body] of [['session_work'], ['rpc/take_session_work', { p_session: free, p_worker: free, p_seconds: 60 }]]) {
      const answer = await fetch(`${s.DATABASE_API_URL}/${what}`, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) }, body: body && JSON.stringify(body) });
      no.push((await answer.json()).code);
    }
    is(no, ['42501', '42501'], `asked over the API as ${who}: the work can neither be read nor taken`);
  }
  await Promise.all(others.map((c) => c.end()));

  const stored = JSON.stringify(await q('select * from session_work'));
  check(!/Meera|example\.test|meet\.|\+91/.test(stored), 'no name, address, number or link in session_work');
}

(async () => {
  let db;
  // Here and not above: this file is also its own koott-b process, which starts no servers.
  const run = require('./ownRun').ownRun('koott-session-work', { plain: [55880, 55881] });
  run.atEnd(() => running.forEach((child) => child.kill('SIGKILL')));
  try {
    const ports = [await listen(world), await listen(interakt)];
    const s = stack.start(run.plain, { stdio: 'ignore' });
    settings = {
      PATH: process.env.PATH, NODE_ENV: 'test', LIVE_JOBS: 'on', KOOTT_ENV: 'local', TZ: 'UTC',
      DATABASE_URL: s.DATABASE_URL, DATABASE_API_URL: s.DATABASE_API_URL, DATABASE_API_KEY: s.DATABASE_API_KEY,
      SUPABASE_URL: 'http://127.0.0.1:9', SUPABASE_ANON_KEY: 'none', SUPABASE_SERVICE_ROLE_KEY: 'none',
      JWT_SECRET: 'prove', FRONTEND_URL: 'http://localhost:3000', ALLOWED_ORIGINS: 'http://localhost:3000',
      EMAIL_USER: 'koott@example.test', EMAIL_PASSWORD: 'none', EMAILS_OFF: 'off', COMPANY_ADMIN_EMAIL: 'staff@example.test',
      GOOGLE_CLIENT_ID: 'made-up', GOOGLE_CLIENT_SECRET: 'made-up', GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify({ client_email: 'robot@example.test', private_key: 'made-up' }),
      INTERAKT_API_KEY: 'made-up', OUTSIDE_PORT: String(ports[0]), INTERAKT_PORT: String(ports[1]),
    };
    db = new Client({ connectionString: s.DATABASE_URL });
    db.on('error', () => {});
    await db.connect();
    await prove(s, db);
  } catch (err) {
    check(false, `stopped: ${err.stack}`, logs.join('').slice(-1500));
  } finally {
    running.forEach((child) => child.kill('SIGKILL'));
    if (db) await db.end().catch(() => {});
    [world, interakt].forEach((server) => { server.closeAllConnections(); server.close(); });
  }
  console.log(failed ? `${failed} failed` : 'all passed');
  process.exitCode = failed ? 1 : 0;
})();
