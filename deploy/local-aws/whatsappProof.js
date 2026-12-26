#!/usr/bin/env node
/**
 * Proves that one event gives one WhatsApp message, on a real Postgres and with real processes
 * (parallel AWS story 7.1, criteria 5, 6 and 8). About three minutes on a quiet Mac:
 *
 *   node deploy/local-aws/whatsappProof.js
 *   node deploy/local-aws/whatsappProof.js again     only the messages that staff send again (story 7.3)
 *
 * Two koott-b processes at a time send through utils/whatsapp; some are killed in the middle.
 * Interakt is a socket on this machine and AWS a stand-in for its library, and both count what they
 * get: no message can reach anybody. The servers are its own (ownRun.js), removed
 * at the end, pass or fail.
 *
 * Exit 0 when all pass.
 */
const http = require('http');
const net = require('net');
const path = require('path');
const { fork } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const SEEN = '2026-12-20T10:00:00.000001+00:00'; // a session's updated_at
const PHONE = '+919000000001';
const THERAPIST_PHONE = '+919000000002';
// Random ids and clock times can hold "90000" by chance.
const withoutIds = (text) => text.replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi, '<id>').replace(/"time":\d+/g, '"time":0');
const PERSONAL = ['9000000', '90000', 'Meera', 'Anil', 'Vimal', 'meet.google.com/a', '482913', 'Rest well', 'made-up-key'];
const AWS_ID = '0e2e0701-0000-4000-8000-000000000001';

// ── A koott-b process ────────────────────────────────────────────────────────────────────────
if (process.argv[2] === 'koott-b') {
  const https = require('https');
  const Module = require('module');
  https.Agent.prototype.createConnection = () => net.connect(Number(process.env.INTERAKT_PORT), '127.0.0.1');
  const load = Module._load;
  Module._load = function stand(request, ...rest) {
    if (request !== '@aws-sdk/client-socialmessaging') return load.call(this, request, ...rest);
    return {
      SendWhatsAppMessageCommand: class { constructor(input) { this.input = input; } },
      SocialMessagingClient: class {
        async send({ input }) {
          await fetch(`http://127.0.0.1:${process.env.AWS_PORT}`, { method: 'POST', body: Buffer.from(input.message) });
          return { messageId: AWS_ID };
        }
      },
    };
  };
  // The database's answers, spoiled on demand: `fail` never reaches it, `lose` does and the answer is lost.
  const real = globalThis.fetch;
  const spoil = { at: 0, mode: null, seen: 0, table: '' };
  globalThis.fetch = async (url, ...rest) => {
    const to = String(url?.url || url);
    if (!to.startsWith(process.env.DATABASE_API_URL) || !to.includes(spoil.table)) return real(url, ...rest);
    spoil.seen += 1;
    const now = spoil.mode && (!spoil.at || spoil.seen === spoil.at);
    if (now && spoil.mode === 'fail') throw new TypeError('fetch failed');
    const answer = await real(url, ...rest);
    if (now) throw new TypeError('fetch failed');
    return answer;
  };
  const whatsapp = require('../../utils/whatsapp');
  const calls = {
    spoil: (mode = null, at = 0, table = '') => { const { seen } = spoil; Object.assign(spoil, { mode, at, table, seen: 0 }); return { seen }; },
    tidy: () => require('../../utils/whatsapp/record').tidyRecord(),
    remind: () => require('../../services/sessionReminderService').checkAndSendReminders(),
    // The real routes with their rights, behind the parsers of server.js
    listen: () => new Promise((resolve) => {
      const app = require('../../__tests__/support/journeyApp.cjs').buildApp({ '/api/admin': require('../../routes/admin') });
      const server = app.listen(0, '127.0.0.1', () => resolve(server.address().port));
    }),
  };
  process.on('message', async ({ n, call, args }) => {
    let answer;
    try { answer = await (calls[call] || whatsapp[call])(...args); } catch (e) { answer = { threw: e.message }; }
    process.send({ n, answer: answer || null });
  });
  process.send({ ready: true });
  return;
}

const { Client } = require('pg');
const stack = require('./stack');
const { ownRun } = require('./ownRun');
const { readTables, rowFor } = require('./sampleRows');

let failed = 0;
const check = (ok, what, detail) => {
  if (!ok) failed += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${!ok && detail !== undefined ? `\n       ${JSON.stringify(detail)}` : ''}`);
};
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
async function until(fn, what) {
  for (let i = 0; i < 300; i += 1) { if (await fn()) return; await sleep(50); }
  throw new Error(`waited 15 s for ${what}`);
}

const interakt = { got: [], answer: 'yes' };
interakt.server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', async () => {
    const asked = JSON.parse(body);
    interakt.got.push(asked.template.name);
    const answer = typeof interakt.answer === 'function' ? await interakt.answer(asked) : interakt.answer;
    if (answer === 'hang') return;
    if (answer === 'drop') { req.socket.destroy(); return; }
    const no = answer === 'no';
    res.writeHead(no ? 400 : 200).end(JSON.stringify(no ? { result: false, message: `Meera Test ${PHONE}` } : { result: true, id: 'm-1' }));
  });
});
const aws = { got: 0 };
aws.server = http.createServer((req, res) => { req.resume(); req.on('end', () => { aws.got += 1; res.end('ok'); }); });
const listen = (server) => new Promise((r) => { server.listen(0, '127.0.0.1', () => r(server.address().port)); });

const logs = [];
const running = new Set();
const run = ownRun('koott-whatsapp-proof', { plain: [55870, 55871] });
const STACK = run.plain;
run.atEnd(() => running.forEach((child) => child.kill('SIGKILL')));
async function startProcess(s, more = {}) {
  const child = fork(__filename, ['koott-b'], {
    cwd: ROOT, silent: true, execArgv: ['-r', path.join(ROOT, '__tests__', 'support', 'noDotenv.cjs')],
    env: {
      PATH: process.env.PATH, NODE_ENV: 'test', LOG_LEVEL: 'debug', LIVE_JOBS: 'off', KOOTT_ENV: 'local', TZ: 'UTC',
      DATABASE_URL: s.DATABASE_URL, DATABASE_API_URL: s.DATABASE_API_URL, DATABASE_API_KEY: s.DATABASE_API_KEY,
      SUPABASE_URL: 'http://127.0.0.1:9', SUPABASE_ANON_KEY: 'none', SUPABASE_SERVICE_ROLE_KEY: 'none',
      JWT_SECRET: 'prove', FRONTEND_URL: 'http://localhost:3000', ALLOWED_ORIGINS: 'http://localhost:3000',
      INTERAKT_API_KEY: 'made-up-key', INTERAKT_PORT: String(interakt.port), AWS_PORT: String(aws.port), ...more,
    },
  });
  running.add(child);
  child.stdout.on('data', (d) => logs.push(String(d)));
  child.stderr.on('data', (d) => logs.push(String(d)));
  const waiting = new Map();
  let ready;
  const up = new Promise((resolve, reject) => { ready = resolve; child.on('exit', (code) => reject(new Error(`koott-b ended with ${code}`))); });
  child.on('message', (m) => { if (m.ready) ready(); else { waiting.get(m.n)(m.answer); waiting.delete(m.n); } });
  let n = 0;
  const p = {
    do: (call, ...args) => new Promise((resolve) => { n += 1; waiting.set(n, resolve); child.send({ n, call, args }); }),
    kill: () => { running.delete(child); child.kill('SIGKILL'); },
  };
  await up;
  child.removeAllListeners('exit');
  return p;
}

const details = (session, over = {}, event = {}) => ({
  event: { session, therapist: 't1', ...event }, clientName: 'Meera Test', psychologistName: 'Dr Anil Test', therapistName: 'Dr Anil Test',
  recipientName: 'Meera Test', recipientRole: 'client', date: '2027-01-12', time: '16:00:00', meetLink: 'https://meet.google.com/abc-defg-hij', ...over,
});

const is = (got, want, what) => check(JSON.stringify(got) === JSON.stringify(want), what, got);

/** Sessions to talk about, with whatever rows they need. */
async function people(db) {
  const inserted = {};
  for (const t of await readTables(db)) {
    if (!['clients', 'psychologists', 'users', 'sessions', 'packages'].includes(t.name)) continue;
    const add = (row) => db.query(`insert into public."${t.name}" (${Object.keys(row).map((k) => `"${k}"`)}) values (${Object.keys(row).map((_, i) => `$${i + 1}`)}) returning *`, Object.values(row));
    const row = rowFor(t, inserted);
    if (t.name === 'clients') Object.assign(row, { first_name: 'Meera', last_name: 'Test', phone_number: PHONE });
    if (t.name === 'psychologists') Object.assign(row, { first_name: 'Vimal', last_name: 'Test', phone: THERAPIST_PHONE });
    if (t.name !== 'sessions' && !Object.keys(row).length) continue;
    if (t.name === 'users') {
      inserted.staff = {};
      for (const role of ['operations', 'admin']) inserted.staff[role] = (await add({ ...rowFor(t, inserted), email: `${role}@e2e.test`, role, is_active: true })).rows[0].id;
    }
    if (t.name !== 'sessions') { inserted[t.name] = (await add(row)).rows[0]; continue; }
    const ist = new Date(Date.now() + (5.5 * 3600 + 3600) * 1000).toISOString();
    Object.assign(row, { client_id: inserted.clients.id, psychologist_id: inserted.psychologists.id, status: 'booked', scheduled_date: ist.slice(0, 10), scheduled_time: ist.slice(11, 19), whatsapp_sent_at: new Date().toISOString() });
    inserted.sessions = [];
    for (let i = 0; i < 240; i += 1) {
      const at = i < 3 ? row : { ...row, scheduled_date: `2027-${String(Math.floor(i / 28) + 2).padStart(2, '0')}-${String(i % 28 + 1).padStart(2, '0')}`, scheduled_time: `${String(i % 12 + 8).padStart(2, '0')}:00:00` };
      const id = { ...at };
      if (i < 3) id.scheduled_time = `${ist.slice(11, 16)}:0${i}`;
      inserted.sessions.push((await add(id)).rows[0].id);
    }
  }
  return inserted;
}

async function prove(s, db, inserted) {
  const ids = inserted.sessions.slice(0, 160);
  const line = async (id) => (await db.query('select state, reason, tries, sender from whatsapp_messages where subject = $1 order by created_at', [`session:${id}`])).rows;
  const count = async () => { const n = [interakt.got.length, aws.got]; interakt.got.length = 0; aws.got = 0; return n; };

  let a = await startProcess(s);
  let b = await startProcess(s);

  const many = ids.slice(3, 23);
  const all = () => Promise.all(many.flatMap((id) => [a, b].flatMap((p) => [p.do('sendBookingConfirmation', PHONE, details(id)), p.do('sendSessionNotificationPsychologist', PHONE, details(id))])));
  const first = await all();
  is(await count(), [40, 0], 'two processes, 20 bookings told by both at once: 40 messages (client and therapist), not 80');
  is(first.filter((r) => r.success && !r.repeated).length, 40, '  and 40 callers sent, the other 40 know that it is done or under way');
  a.kill(); b.kill();
  a = await startProcess(s); b = await startProcess(s, { WHATSAPP_SEND_BOOKING_CONFIRMATION: 'aws', WHATSAPP_AWS_PHONE_NUMBER_ID: 'phone-number-id-1', WHATSAPP_AWS_TPL_BOOKING_CONFIRMATION: 't' });
  const later = await all();
  is(await count(), [0, 0], 'the same again after a restart, one process now set to AWS: none, on neither side');
  is(later.filter((r) => r.success && r.repeated).length, 80, '  and all 80 callers hear that it went');

  const [refused, stopped, lost, moved] = ids.slice(23, 27);
  interakt.answer = 'no';
  await a.do('sendBookingConfirmation', PHONE, details(refused));
  is([await count(), await line(refused)], [[3, 0], [{ state: 'refused', reason: 'http_400', tries: 3, sender: 'interakt' }]], 'refused by Interakt: three tries, refused');
  const c = await startProcess(s, { WHATSAPP_SEND_BOOKING_CONFIRMATION: 'aws', WHATSAPP_AWS_PHONE_NUMBER_ID: 'phone-number-id-1', WHATSAPP_AWS_TPL_BOOKING_CONFIRMATION: 't' });
  await Promise.all([b, c].map((p) => p.do('sendBookingConfirmation', PHONE, details(refused))));
  is([await count(), await line(refused)], [[0, 1], [{ state: 'accepted', reason: null, tries: 4, sender: 'aws' }]], '  after the change to AWS two processes send it again: one message');

  interakt.answer = 'hang';
  a.do('sendBookingConfirmation', PHONE, details(stopped));
  await until(() => interakt.got.length === 1, 'the request');
  is(await line(stopped), [{ state: 'sending', reason: null, tries: 1, sender: 'interakt' }], 'the line stands before the answer comes');
  a.kill();
  interakt.answer = 'yes';
  a = await startProcess(s);
  const after = await Promise.all([a, b].map((p) => p.do('sendBookingConfirmation', PHONE, details(stopped))));
  is([await count(), after.map((r) => Boolean(r.unknown))], [[1, 0], [true, true]], 'killed while Interakt had the message: neither process sends it again');
  await db.query("update whatsapp_messages set last_try_at = now() - interval '6 minutes' where subject = $1", [`session:${stopped}`]);
  const tidied = await Promise.all([a.do('tidy'), b.do('tidy')]);
  is(tidied.reduce((n, t) => n + t.notKnown, 0), 1, '  the job marks it once, though both processes run it');
  await a.do('sendBookingConfirmation', PHONE, details(stopped));
  const note = async (id) => (await db.query('select whatsapp_error from sessions where id = $1', [id])).rows[0].whatsapp_error;
  is([await count(), (await line(stopped))[0].state, await note(stopped)], [[0, 0], 'not_known', 'client: not known, it may have arrived'], '  not known, noted on the session, and still not sent again');

  interakt.answer = 'drop';
  const dropped = await a.do('sendBookingConfirmation', PHONE, details(lost));
  interakt.answer = 'yes';
  await Promise.all([a, b].map((p) => p.do('sendBookingConfirmation', PHONE, details(lost))));
  is([await count(), dropped.unknown, (await line(lost))[0].state, await note(lost)], [[1, 0], true, 'not_known', 'client: not known, it may have arrived'], 'the answer is lost: one message, not known, noted');
  for (const again of ['press-1', 'press-1', 'press-2']) await Promise.all([a, b].map((p) => p.do('sendBookingConfirmation', PHONE, details(lost, {}, { again }))));
  is((await count()).reduce((n, x) => n + x), 2, '  staff send it again on purpose, the first press four times and the second twice by two processes: one more for each press');
  is((await db.query("select auto_key from tasks where auto_key like 'whatsapp_not_known:%' order by 1")).rows.map((t) => t.auto_key), [stopped, lost].map((id) => `whatsapp_not_known:${id}:booking:2027-01-12T16:00`).sort(), '  and Operations have one task for each of the two sessions');

  await a.do('sendBookingConfirmation', PHONE, details(moved));
  for (const date of ['2027-01-13', '2027-01-14', '2027-01-13']) {
    await Promise.all([a, a, b].map((p) => p.do('sendRescheduleNotification', PHONE, details(moved, { date }, { change: true }))));
  }
  is(await count(), [4, 0], 'booked, moved, moved on and moved back, each told three times by two processes: 4 messages');

  interakt.answer = 'drop';
  await Promise.all([a, b].map((p) => p.do('remind')));
  interakt.answer = 'yes';
  await Promise.all([a, b].map((p) => p.do('remind')));
  is(await count(), [3, 0], 'the reminder job in two processes, twice, the answers lost the first time: 3 sessions, 3 reminders');

  // The notice in the app hangs on the client's login (a foreign key), not on the client.
  const login = inserted.users.id;
  await db.query('update clients set user_id = $1 where id = $2', [login, inserted.clients.id]);
  const soon = new Date(Date.now() + (5.5 * 3600 + 5400) * 1000).toISOString();
  await db.query('update sessions set reminder_sent = false, scheduled_date = $2, scheduled_time = $3 where id = $1', [ids[1], soon.slice(0, 10), `${soon.slice(11, 16)}:30`]);
  const reminded = await Promise.all([a, b].map((p) => p.do('remind')));
  const notices = (await db.query("select user_id, related_id from notifications where type = 'session_reminder_2h'")).rows;
  is([await count(), reminded.filter((r) => r?.success === false || r?.threw), notices], [[1, 0], [], [{ user_id: login, related_id: ids[1] }]], 'a reminder that arrives: one message, one notice in the app for the client, and the job did not fail');

  interakt.answer = 'no';
  const code = '11111111-1111-4111-8111-111111111111';
  await a.do('sendOtp', PHONE, '482913', code);
  is(await count(), [1, 0], 'a refused login code is not tried again');

  await db.query("update whatsapp_messages set created_at = now() - interval '91 days' where subject = $1", [`code:${code}`]);
  const total = async () => (await db.query('select count(*)::int as n from whatsapp_messages')).rows[0].n;
  const before = await total();
  await a.do('tidy');
  is(before - await total(), 1, 'a line of 91 days is deleted, the others stay');

  // ── What was found in the review of 24 December ───────────────────────────────────────────────
  interakt.answer = 'yes';
  const left = ids.slice(30);
  const next = () => left.shift();
  const book = (p, id) => p.do('sendBookingConfirmation', PHONE, details(id));
  const go = (p, id, date, event) => p.do('sendRescheduleNotification', PHONE, details(id, { date }, { change: true, ...event }));

  const old = next();
  await db.query("update sessions set whatsapp_sent_at = now() - interval '20 days' where id = $1", [old]);
  await a.do('sendSessionReminder', PHONE, details(old));
  await Promise.all([a, b].flatMap((p) => [book(p, old), p.do('sendSessionNotificationPsychologist', PHONE, details(old))]));
  is(await count(), [1, 0], 'a booking told before the record, asked again after its reminder has a line: only the reminder');

  for (const from of [SEEN, undefined]) {
    const id = next();
    await go(a, id, '2027-03-13', { from });
    await book(b, id);
    await Promise.all([a, b].map((p) => go(p, id, '2027-03-13', { from })));
    is(await count(), [1, 1], `one move told three times, a late booking message in between (${from ? 'with' : 'without'} its version): the move once, the booking once`);
  }

  const refusedOnes = left.splice(0, 20);
  interakt.answer = 'no';
  await Promise.all(refusedOnes.map((id) => a.do('sendRescheduleNotification', PHONE, details(id, {}, { change: true, from: SEEN }))));
  await count();
  interakt.answer = 'yes';
  await Promise.all(refusedOnes.flatMap((id) => [a, b, a, b].map((p) => p.do('sendRescheduleNotification', PHONE, details(id, {}, { change: true, from: SEEN })))));
  is(await count(), [20, 0], '20 refused messages, each taken up by two processes twice at once: 20 messages');

  // One answer of the database spoiled at each step in turn; then both processes are asked again.
  const KINDS = {
    booking: (p, id) => book(p, id), move: (p, id) => go(p, id, '2027-03-20', { from: SEEN }), 'move without its version': (p, id) => go(p, id, '2027-03-20'),
    reminder: (p, id) => p.do('sendSessionReminder', PHONE, details(id)),
  };
  for (const [kind, send] of Object.entries(KINDS)) {
    await a.do('spoil'); await send(a, next());
    const steps = (await a.do('spoil')).seen;
    await count();
    const wrong = [];
    for (const mode of ['fail', 'lose']) {
      for (let at = 1; at <= steps; at += 1) {
        const id = next();
        await a.do('spoil', mode, at);
        const answer = await send(a, id);
        await a.do('spoil');
        const n = (await count())[0];
        await Promise.all([a, b].map((p) => send(p, id)));
        const more = (await count())[0];
        if (n !== 1 || more !== 0 || !answer.success) wrong.push([mode, at, n, more, answer]);
      }
    }
    is([steps > 1, wrong], [true, []], `${kind}: one of its ${steps} requests to the database fails, or its answer is lost, each in turn: always one message, and the caller hears it`);
  }
  const codes = [];
  for (const [i, mode] of ['fail', 'lose', 'fail', 'lose'].entries()) {
    await a.do('spoil', mode, i < 2 ? 1 : 2);
    const answer = await a.do('sendOtp', PHONE, '482913', `22222222-2222-4222-8222-22222222222${i}`);
    await a.do('spoil');
    codes.push([answer.success, ...await count()]);
  }
  is(codes, Array(4).fill([true, 1, 0]), 'a login code: "sent" is said only when it went, also when the answer to its line is lost');

  const away = [next(), next(), next()];
  await a.do('spoil', 'fail', 0, 'whatsapp_messages');
  const without = await Promise.all([book(a, away[0]), go(a, away[1], '2027-03-21', { from: SEEN }), a.do('sendSessionReminder', PHONE, details(away[2]))]);
  await a.do('spoil');
  is([await count(), without.map((r) => r.reason), await away.reduce(async (all, id) => [...await all, await note(id)], [])], [[0, 0], Array(3).fill('no_record'), Array(3).fill('client: not sent (no_record)')], 'the record stays away: nothing goes, and the nightly mail finds it on the session');
  await a.do('spoil', 'fail');
  const dark = await book(a, away[0] = next());
  await a.do('spoil');
  await until(async () => await note(away[0]), 'the note');
  is([dark.reason, await count(), await note(away[0])], ['no_record', [0, 0], 'client: not sent (no_record)'], 'the whole database away: the note comes when it is back');

  // More lines than one answer of the database holds (1,000).
  const [crowd, busy] = [next(), next()];
  const fill = (id, count, more) => db.query(`insert into whatsapp_messages (event, message_type, subject, recipient, starts_at, therapist_id, sender, state, tries, created_at, last_try_at)
    select $1 || '/many/' || n, 'SESSION_REMINDER', $1, 'client', '2027-01-12T16:00', 't1', 'interakt', ${more} from generate_series(1, ${count}) n`, [`session:${id}`]);
  await fill(crowd, 1250, "'sending', 1, now(), now() - interval '6 minutes'");
  await fill(crowd + 'x', 1250, "'accepted', 1, now() - interval '91 days', now()");
  const cleared = await Promise.all([a.do('tidy'), b.do('tidy')]);
  const left1 = (await db.query("select count(*) filter (where state = 'sending')::int as sending, count(*) filter (where created_at < now() - interval '90 days')::int as old from whatsapp_messages")).rows[0];
  is([cleared.reduce((n, t) => n + t.notKnown, 0), left1, await note(crowd)], [1250, { sending: 0, old: 0 }, 'client: not known, it may have arrived'], '1,250 stopped and 1,250 old lines, the job in both processes: each stopped one is told once, none is left over');
  for (const date of ['2027-03-13', '2027-03-14']) await go(a, busy, date);
  await fill(busy, 1250, "'accepted', 1, now(), now()");
  await go(b, busy, '2027-03-14');
  await go(b, busy, '2027-03-13');
  is(await count(), [3, 0], 'a session with 1,250 later lines: the same move is not told again, the way back is');

  const rows = withoutIds(JSON.stringify((await db.query('select * from whatsapp_messages')).rows));
  await sleep(300);
  const said = withoutIds(logs.join(''));
  is(PERSONAL.filter((p) => rows.includes(p)), [], `nothing about a person in the ${before - 1} lines of the record`);
  is(PERSONAL.filter((p) => said.includes(p)), [], `nothing about a person in ${said.split('\n').filter(Boolean).length} lines of the log`);
  check(said.includes('whatsapp.accepted') && said.includes('whatsapp.not-known') && said.includes('whatsapp.refused'), '  which tell how each message ended');
}

/** Staff send a message again, over HTTP: two people at two koott-b processes at the same moment. */
async function proveAgain(s, db, inserted) {
  const ROUNDS = 20;
  const left = inserted.sessions.slice(160);
  const from = logs.length;
  const processes = [await startProcess(s), await startProcess(s)];
  const ports = await Promise.all(processes.map((p) => p.do('listen')));
  const roles = ['operations', 'admin'];
  const tokens = roles.map((role) => require('jsonwebtoken').sign({ userId: inserted.staff[role], role }, 'prove', { expiresIn: '1h' }));
  let asked = 0;
  /** who: 0 or 1, the person and the process */
  const press = async (who, id, to, body) => {
    asked += 1;
    const res = await fetch(`http://127.0.0.1:${ports[who]}/api/admin/sessions/${id}/whatsapp-again`, {
      method: 'POST', body: JSON.stringify({ to, ...body }),
      headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:3000', Authorization: `Bearer ${tokens[who]}`, 'X-Forwarded-For': `10.5.${asked >> 8}.${asked & 255}` },
    });
    const answer = await res.json();
    return { said: answer.code || (answer.data?.repeated ? 'repeated' : res.status), seen: answer.seen };
  };
  const yes = (who, id, seen, to = 'client') => press(who, id, to, { sure: true, seen });
  const messages = () => interakt.got.splice(0).length;
  const slowly = () => sleep(30).then(() => 'yes');
  const each = (got) => got.reduce((all, x) => ({ ...all, [x]: (all[x] || 0) + 1 }), {});

  const refused = left.splice(0, ROUNDS);
  interakt.answer = 'no';
  messages();
  const first = await Promise.all(refused.map((id, i) => yes(i % 2, id, 'none')));
  const questions = await Promise.all(refused.map((id, i) => press(i % 2, id, 'client')));
  is([each(first.map((x) => x.said)), each(questions.map((x) => x.said)), messages()], [{ NOT_SENT: ROUNDS }, { ASK_FIRST: ROUNDS }, ROUNDS * 3], `${ROUNDS} messages that staff send again are refused, three tries each, and the next press asks again`);
  interakt.answer = slowly;
  const race = [];
  for (const [i, id] of refused.entries()) {
    const [old, fresh] = await Promise.all([yes(i % 2, id, 'none'), yes(1 - i % 2, id, questions[i].seen)]);
    race.push(`${messages()} message, new yes ${fresh.said}, old yes ${['ASK_FIRST', 'STILL_GOING'].includes(old.said) ? 'not sent' : old.said}`);
  }
  is(each(race), { '1 message, new yes 200, old yes not sent': ROUNDS }, `  the old yes again beside another person's yes to the new question, ${ROUNDS} rounds: one message each`);
  await Promise.all(refused.flatMap((id) => processes.map((p) => p.do('sendBookingConfirmation', PHONE, details(id, {}, { again: 'none' })))));
  is(messages(), 0, '  and the database gives the refused line to nobody again, whoever asks for it');

  const twice = [];
  for (const id of left.splice(0, ROUNDS)) {
    const both = await Promise.all([0, 1].map((who) => yes(who, id, 'none')));
    twice.push(`${messages()} message, ${both.filter((x) => x.said === 200).length} sent it, ${both.filter((x) => ['repeated', 'STILL_GOING'].includes(x.said)).length} heard of it${both.some((x) => x.said === 'NOT_KNOWN') ? ', one heard that nobody knows' : ''}`);
  }
  is(each(twice), { '1 message, 1 sent it, 1 heard of it': ROUNDS }, `two people say yes to the same question at once, ${ROUNDS} rounds: one message each`);

  // Both messages are answered at the same moment, so both notes are written at the same moment.
  const UNKNOWN = 'not known, it may have arrived';
  const wrong = [];
  for (const [i, id] of left.splice(0, ROUNDS).entries()) {
    const lost = [null, THERAPIST_PHONE, PHONE][i % 3]; // whose answer is lost
    await db.query('update sessions set whatsapp_sent_at = null, whatsapp_error = $2 where id = $1', [id, `client: ${UNKNOWN}; therapist: not sent (x)`]);
    const waiting = [];
    interakt.answer = (body) => new Promise((resolve) => {
      waiting.push(() => resolve(lost?.endsWith(body.phoneNumber) ? 'drop' : 'yes'));
      if (waiting.length === 2) waiting.forEach((go) => go());
    });
    const both = await Promise.all([yes(i % 2, id, 'none', 'client'), yes(1 - i % 2, id, 'none', 'therapist')]);
    const { rows: [row] } = await db.query('select whatsapp_error, whatsapp_sent_at is not null as told from sessions where id = $1', [id]);
    const got = [messages(), both.map((x) => x.said), row.whatsapp_error, row.told];
    const want = {
      null: [2, [200, 200], null, true],
      [THERAPIST_PHONE]: [2, [200, 'NOT_KNOWN'], `therapist: not sent (x); therapist: ${UNKNOWN}`, true],
      [PHONE]: [2, ['NOT_KNOWN', 200], `client: ${UNKNOWN}`, false],
    }[lost];
    if (JSON.stringify(got) !== JSON.stringify(want)) wrong.push({ round: i, got, want });
  }
  is(wrong, [], `client and therapist sent again at once, ${ROUNDS} rounds, in two of three one answer is lost: what is settled goes from the note, what is not known stays`);
  await sleep(300);
  is(PERSONAL.filter((p) => withoutIds(logs.slice(from).join('')).includes(p)), [], '  and nothing about a person in the log of it');
}

(async () => {
  interakt.port = await listen(interakt.server);
  aws.port = await listen(aws.server);
  let db;
  try {
    stack.remove(STACK, { stdio: 'ignore' });
    const s = stack.start(STACK, { stdio: 'ignore' });
    db = new Client({ connectionString: s.DATABASE_URL });
    db.on('error', () => {});
    await db.connect();
    const inserted = await people(db);
    if (process.argv[2] !== 'again') await prove(s, db, inserted);
    await proveAgain(s, db, inserted);
  } catch (err) {
    check(false, `stopped: ${err.stack}`);
  } finally {
    running.forEach((child) => child.kill('SIGKILL'));
    if (db) await db.end().catch(() => {});
    stack.remove(STACK, { stdio: 'ignore' });
    interakt.server.closeAllConnections(); interakt.server.close();
    aws.server.closeAllConnections(); aws.server.close();
  }
  console.log(failed ? `${failed} failed` : 'all passed');
  process.exitCode = failed ? 1 : 0;
})();
