#!/usr/bin/env node
/**
 * Proves scripts/repair-bookings.js, the task for Operations and a release during ten bookings, on a real
 * Postgres and with real programs (parallel AWS story 7.3, criteria 7 and 9; story 2.3, the way back):
 *
 *   node deploy/local-aws/repairProof.js [repair] [release]     both without a word: about a minute and two
 *
 * Google, the mail server and Interakt are played on this machine (sessionWorkOutside.cjs) and count what
 * they get, Google's invitations too. The servers are its own (koott-repair-…, ownRun.js). Exit 0 when all pass.
 */
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const NO_DOTENV = path.join(ROOT, '__tests__', 'support', 'noDotenv.cjs');

// ── The API's side of a paid booking; told to stop, it stops as server.js does: what is begun has its time ──
if (process.argv[2] === 'koott-b') {
  const { createSessionFromSlotLock } = require('../../services/sessionCreationService');
  process.on('message', async (lock) => { const r = await createSessionFromSlotLock(lock); process.send({ booked: r.session?.id || null, order: lock.order_id }); });
  process.send({ ready: true });
  return;
}

const { fork } = require('child_process');
const { Client } = require('pg');
const stack = require('./stack');
const { readTables, rowFor } = require('./sampleRows');
const { got, of, world, interakt, listen, counts, outside, calendars } = require('./sessionWorkWorld').make();

let failed = 0;
const check = (ok, what, detail) => {
  if (!ok) failed += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${!ok && detail !== undefined ? `\n       ${JSON.stringify(detail).slice(0, 2500)}` : ''}`);
};
const is = (value, want, what) => check(JSON.stringify(value) === JSON.stringify(want), what, value);
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
async function until(fn, what, seconds = 30) {
  for (let i = 0; i < seconds * 20; i += 1) { if (await fn()) return; await sleep(50); }
  throw new Error(`waited ${seconds} s for ${what}`);
}
const running = new Set();
let settings;
const watch = (child) => {
  running.add(child);
  child.said = '';
  [child.stdout, child.stderr].forEach((s) => s.on('data', (d) => { child.said += d; }));
  child.ended = new Promise((resolve) => { child.on('close', (code, signal) => { running.delete(child); resolve(signal || code); }); });
  return child;
};
/** One command of koott-b, as a task of its image runs it. */
async function command(args, more = {}) {
  const child = watch(spawn(process.execPath, ['-r', NO_DOTENV, '-r', path.join(__dirname, 'repairOutside.cjs'), ...args], { cwd: ROOT, env: { ...settings, ...more }, stdio: ['ignore', 'pipe', 'pipe'] }));
  return { code: await child.ended, text: child.said };
}
const repair = (args = [], more) => command(['scripts/repair-bookings.js', ...args], more);
const sent = () => [...got.values()].reduce((sum, g) => [sum[0] + g.mails.length, sum[1] + g.whatsapps.length], [0, 0]);
const invited = () => [...calendars.values()].filter((e) => e.sent !== 'none').length;

async function prove(db, only) {
  const q = async (text, values) => (await db.query(text, values)).rows;
  const tables = new Map((await readTables(db)).map((t) => [t.name, t]));
  const have = {};
  const add = async (name, more) => {
    const row = { ...rowFor(tables.get(name), have), ...more };
    const names = Object.keys(row);
    return (await q(`insert into public."${name}" (${names.map((k) => `"${k}"`)}) values (${names.map((_, i) => `$${i + 1}`)}) returning *`, Object.values(row)))[0];
  };
  const ago = (hours) => new Date(Date.now() - hours * 36e5);
  const day = (n) => new Date(Date.now() + 330 * 60000 + n * 864e5).toISOString().slice(0, 10);
  const therapists = [];
  for (const [i, google] of [null, { access_token: 'own-google', refresh_token: 'r', expiry_date: Date.now() + 864e5 }].entries()) {
    therapists.push(await add('psychologists', { first_name: 'Anil', last_name: 'Test', email: `anil${i}@example.test`, phone: `+91900000001${i}`, google_calendar_credentials: google && JSON.stringify(google) }));
  }
  if (!(await q("select 1 from teams where name = 'Operations'")).length) await add('teams', { name: 'Operations' });
  const five = await add('packages', { psychologist_id: therapists[1].id, name: 'Five', package_type: 'package_5', session_count: 5, price: 6000 });

  let last = 0;
  /** A paid order of a client of its own, 10 days ahead. */
  async function order({ google = last % 2, pack = null, at = ago(2) } = {}) {
    last += 1;
    const n = last;
    const therapist = therapists[google];
    const user = await add('users', { email: `client${n}@example.test`, role: 'client' });
    const client = await add('clients', { user_id: user.id, first_name: `Meera${n}x`, last_name: 'Test', phone_number: `+9190001${String(n).padStart(5, '0')}` });
    const payment = await add('payments', {
      client_id: client.id, psychologist_id: therapist.id, razorpay_order_id: `order_${n}`, razorpay_payment_id: `pay_${n}`, transaction_id: `t_${n}`, amount: 1500, status: 'success',
      session_type: 'individual', package_id: pack, session_id: null, completed_at: at, created_at: at,
    });
    return { n, client, therapist, payment, day: day(10 + n), time: `${String(8 + (n % 10)).padStart(2, '0')}:00:00` };
  }
  async function booking({ linked = true, session = {}, ...more } = {}) {
    const o = await order(more);
    o.session = await add('sessions', {
      client_id: o.client.id, psychologist_id: o.therapist.id, payment_id: o.payment.id, package_id: more.pack || null, scheduled_date: o.day, scheduled_time: o.time, status: 'booked', session_type: 'individual', price: 1500, source: null,
      google_meet_link: null, google_meet_join_url: null, google_meet_start_url: null, google_calendar_event_id: null, package_group_id: null, notified_at: null, email_sent_at: ago(2), whatsapp_sent_at: ago(2), created_at: ago(2), ...session,
    });
    if (linked) await q('update payments set session_id = $1 where id = $2', [o.session.id, o.payment.id]);
    return o;
  }
  const all = async () => JSON.stringify(await Promise.all(['sessions', 'payments', 'client_packages', 'session_work', 'tasks'].map((t) => q(`select * from public."${t}" order by id`))));
  const now = async (o) => (await q('select s.*, p.session_id as linked from sessions s join payments p on p.id = s.payment_id where s.id = $1', [o.session.id]))[0];

  if (only.includes('repair')) {
    await q('delete from old_system_handover');
    await q('insert into old_system_handover (opened_at) values ($1)', [ago(24)]);
    const own = await booking({ google: 1 });
    const company = await booking({ google: 0 });
    const pack = await booking({ google: 1, pack: five.id, linked: false });
    const untold = await booking({ session: { google_meet_link: 'https://meet.example.test/held', google_calendar_event_id: 'held', email_sent_at: null, whatsapp_sent_at: null } });
    const open = await booking();
    await add('session_work', { session_id: open.session.id, kind: 'booked', name: `booked:${open.session.id}`, details: '{}', steps: '{}', created_at: ago(2), work_by: null, work_until: null, finished_at: null, ended: null, tried_at: null });
    const nothing = await order();
    const alone = [
      await booking({ session: { scheduled_date: day(-1) } }), await booking({ session: { status: 'cancelled' } }),
      await booking({ at: ago(48), session: { created_at: ago(48) } }), await booking({ session: { created_at: new Date() } }),
    ];
    const oldPayment = await order({ at: ago(48) });

    const before = await all();
    const list = await repair();
    is([list.code, [own, company, pack, untold, open].map((o) => list.text.includes(`session ${o.session.id}`)), list.text.includes(`payment ${nothing.payment.id}`)], [1, Array(5).fill(true), true], 'the list has each half done booking and the payment without a session, by id; exit 1');
    check(![...alone.map((o) => o.session.id), oldPayment.payment.id].some((x) => list.text.includes(x)), '  not the past, the cancelled, the copied and the new one', list.text);
    check(!/Meera|Anil|example\.test|\+91/.test(list.text) && await all() === before, '  no name, address, number or link, and nothing was written', list.text);
    const off = await repair(['--apply'], { LIVE_JOBS: 'off' });
    is([off.code, await all() === before], [2, true], '--apply where the jobs are off: exit 2, nothing written');
    if ((await q("select to_regclass('public.switch_doors') is not null as yes"))[0].yes) { // migration 0087
      await q("insert into switch_doors (jobs) values ('shut')");
      is([(await repair(['--apply'])).code, await all() === before], [2, true], '--apply with the jobs door shut: exit 2, nothing written');
      await q("update switch_doors set jobs = 'open'");
    }
    is([(await repair([], { KOOTT_ENV: 'production', NODE_ENV: 'production' })).code, (await repair([], { DATABASE_API_URL: 'http://127.0.0.1:9' })).code], [2, 2], 'production without --allow-production, and a database that does not answer: exit 2');

    const first = await repair(['--apply']);
    const rows = await Promise.all([own, company, pack].map(now));
    is([first.code, rows.map((r) => Boolean(r.google_meet_link && r.google_calendar_event_id && r.linked === r.id))], [1, [true, true, true]], '--apply: link, entry and payment are there, with the therapist’s Google and with the company’s');
    is([(await q('select id from client_packages')).map((p) => p.id), rows[2].package_group_id], [[pack.session.id], pack.session.id], '  the package is recorded, once');
    is([outside.made, invited(), sent()], [3, 0, [0, 0]], '  3 entries, 0 invitations of Google, 0 emails, 0 WhatsApp messages');
    is([(await now(untold)).google_meet_link, (await now(open)).google_meet_link, (await q('select count(*)::int as n from sessions'))[0].n], ['https://meet.example.test/held', null, 9], '  the link people hold, the booking its job works on, and the payment without a session are as they were');
    const after = await all();
    const second = await repair(['--apply']);
    is([second.code, /Repairing 0\./.test(second.text), await all() === after, outside.made, sent()], [1, true, true, 3, [0, 0]], 'a second run changes nothing, and lists what is left for a person');

    // ── The task for Operations, from the night's job ──
    const crawler = (more) => command(['worker.js', '--run', 'missing-links-crawler'], more);
    const tasks = async () => (await q("select auto_key from tasks where auto_key like 'booking_half_done:%' order by 1")).map((t) => t.auto_key);
    await crawler({ LIVE_JOBS: 'off' });
    is([await tasks(), sent()], [[], [0, 0]], 'the night’s job with the jobs off: no task, nothing sent');
    is([(await crawler()).code, (await crawler()).code, await tasks(), sent()], [0, 0, [untold, open].map((o) => `booking_half_done:${o.session.id}`).sort(), [0, 0]], 'run twice: one task for each booking, none for the payment, nothing sent to anybody');

    // ── The open work, for a way back ──
    const [line] = await q('select id from session_work');
    const other = await add('session_work', { session_id: untold.session.id, kind: 'moved', name: 'moved:x', details: '{}', steps: '{}', created_at: ago(1), work_by: null, work_until: null, finished_at: null, ended: null, tried_at: null });
    const work = await repair(['work']);
    is([work.code, [line.id, other.id].map((x) => work.text.includes(`line ${x}`))], [1, [true, true]], 'the open work is listed by line and kind; exit 1');
    is([(await repair(['close', other.id])).code, (await q('select id, ended from session_work order by created_at')).map((w) => w.ended)], [0, [null, 'done']], 'closing one closes that one only');
    is([(await repair(['close', line.id])).code, (await repair(['work'])).code, sent()], [0, 0, [0, 0]], 'the other closed too: nothing open, exit 0, nothing sent');
    await q('delete from session_work');
    await q('update sessions set notified_at = now(), google_meet_link = coalesce(google_meet_link, $1), google_calendar_event_id = coalesce(google_calendar_event_id, $2)', ['https://meet.example.test/held', 'held']);
    await q('update payments set session_id = $1 where id = $2', [untold.session.id, nothing.payment.id]);
    is((await repair()).code, 0, 'once nothing is half done: exit 0');
  }

  if (only.includes('release')) {
    // ── Ten bookings, the API stopped politely half way and killed after 2 seconds, nothing helped along ──
    await q('delete from session_work');
    outside.slowMs = 1500;
    const api = watch(fork(__filename, ['koott-b'], { cwd: ROOT, silent: true, execArgv: ['-r', NO_DOTENV, '-r', path.join(__dirname, 'repairOutside.cjs')], env: settings }));
    const answers = [];
    await new Promise((resolve) => { api.on('message', (m) => { if (m.ready) resolve(); else answers.push(m); }); });
    const ten = [];
    for (let i = 0; i < 10; i += 1) {
      const o = await order({ at: new Date() });
      const held = await add('slot_locks', { order_id: `order_${o.n}`, client_id: o.client.id, psychologist_id: o.therapist.id, scheduled_date: o.day, scheduled_time: o.time, status: 'PAYMENT_SUCCESS', slot_expires_at: new Date(Date.now() + 9e5) });
      ten.push({ ...o, lock: { ...held, scheduled_date: o.day } });
    }
    const begun = Date.now();
    ten.forEach((o) => api.send(o.lock));
    await until(() => ten.some((o) => of(o.n).mails.length) && answers.length === 10, 'ten answers and a first email');
    api.kill('SIGTERM');
    await sleep(2000);
    api.kill('SIGKILL');
    await api.ended;
    outside.slowMs = 100;
    const done = async () => (await q('select count(*)::int as n from sessions s join session_work w on w.session_id = s.id where w.ended = $1 and s.google_meet_link is not null and s.notified_at is not null', ['done']))[0].n;
    const whole = await done();
    const made = [outside.made, sent()];
    const off = await command(['worker.js', '--run', 'booking-sweeper'], { LIVE_JOBS: 'off' });
    is([await done(), [outside.made, sent()]], [whole, made], `stopped with ${whole} of 10 whole; the new worker with its jobs off (exit ${off.code}) finishes and sends nothing`);
    // It leaves work of the last minute alone, and what the killed program held has its 90 seconds: asked every 10 seconds
    let job;
    do { job = await command(['worker.js', '--run', 'booking-sweeper']); if (await done() < 10) await sleep(10000); } while (job.code === 0 && await done() < 10 && Date.now() - begun < 280e3);
    const seconds = Math.round((Date.now() - begun) / 1000);
    // The worker's own turns are 2 minutes apart: at worst one begins that much later than here
    check(job.code === 0 && await done() === 10 && seconds + 120 < 300, `the new worker has all ten whole ${seconds} s after they were booked: with up to 120 s until its next turn, within 5 minutes`, [job.code, await done(), seconds, job.text.slice(-800)]);
    check(ten.every((o) => { const [e, m, w] = counts(o.n); return e === 1 && m >= 2 && m <= 3 && w >= 1 && w <= 2; }), '  each 1 entry, and no message twice', ten.map((o) => counts(o.n)));
    // Noted is also one that did arrive, when the program was killed before it had the answer
    const noted = new Set((await q(`select p.razorpay_order_id as o from sessions s join payments p on p.id = s.payment_id where exists (select 1 from tasks t where t.auto_key like 'booking_email_not_known:' || s.id || '%')
      or exists (select 1 from whatsapp_messages w where w.subject = 'session:' || s.id and w.state in ('sending', 'not_known'))`)).map((r) => r.o));
    const short = ten.filter((o) => counts(o.n).join() !== '1,3,2');
    check(short.every((o) => noted.has(`order_${o.n}`)), `  ${short.length} lack a message that was out when the program was killed; each is among the ${noted.size} noted for staff as not known`, [short.map((o) => o.n), [...noted]]);
    is(ten.some((o) => [of(o.n).mails, of(o.n).whatsapps].some((l) => new Set(l).size !== l.length)), false, '  nobody got one twice');
  }
}

(async () => {
  const only = process.argv.slice(2).length ? process.argv.slice(2) : ['repair', 'release'];
  let db;
  const run = require('./ownRun').ownRun('koott-repair', { plain: [55884, 55885] });
  run.atEnd(() => running.forEach((child) => child.kill('SIGKILL')));
  try {
    const ports = [await listen(world), await listen(interakt)];
    const s = stack.start(run.plain, { stdio: 'ignore' });
    settings = {
      PATH: process.env.PATH, NODE_ENV: 'test', LIVE_JOBS: 'on', KOOTT_ENV: 'local', TZ: 'UTC',
      DATABASE_URL: s.DATABASE_URL, DATABASE_API_URL: s.DATABASE_API_URL, DATABASE_API_KEY: s.DATABASE_API_KEY,
      SUPABASE_URL: 'http://127.0.0.1:9', SUPABASE_ANON_KEY: 'none', SUPABASE_SERVICE_ROLE_KEY: 'none',
      AWS_ACCESS_KEY_ID: 'made-up', AWS_SECRET_ACCESS_KEY: 'made-up', AWS_CONFIG_FILE: '/dev/null', AWS_SHARED_CREDENTIALS_FILE: '/dev/null', AWS_EC2_METADATA_DISABLED: 'true',
      JWT_SECRET: 'prove', FRONTEND_URL: 'http://localhost:3000', ALLOWED_ORIGINS: 'http://localhost:3000',
      EMAIL_USER: 'koott@example.test', EMAIL_PASSWORD: 'none', EMAILS_OFF: 'off', COMPANY_ADMIN_EMAIL: 'staff@example.test',
      GOOGLE_CLIENT_ID: 'made-up', GOOGLE_CLIENT_SECRET: 'made-up', GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify({ client_email: 'robot@example.test', private_key: 'made-up' }),
      INTERAKT_API_KEY: 'made-up', OUTSIDE_PORT: String(ports[0]), INTERAKT_PORT: String(ports[1]),
    };
    db = new Client({ connectionString: s.DATABASE_URL });
    db.on('error', () => {});
    await db.connect();
    await prove(db, only);
  } catch (err) {
    check(false, `stopped: ${err.stack}`);
  } finally {
    running.forEach((child) => child.kill('SIGKILL'));
    if (db) await db.end().catch(() => {});
    [world, interakt].forEach((server) => { server.closeAllConnections(); server.close(); });
  }
  console.log(failed ? `${failed} failed` : 'all passed');
  process.exitCode = failed ? 1 : 0;
})();
