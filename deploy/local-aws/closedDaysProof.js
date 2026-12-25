#!/usr/bin/env node
/**
 * Proves on a real Postgres, with real processes, that therapists are told once when their calendar closes
 * a day, and that what an event says stays in Google (parallel AWS story 5.12):
 *
 *   node deploy/local-aws/closedDaysProof.js                 all parts, about six minutes on a quiet Mac
 *   node deploy/local-aws/closedDaysProof.js words mails     only these (the migration always comes first)
 *   PROOF_OUT=<folder> node ...                              keeps the emails of `mails` there (html, text)
 *
 *   migration  0091 after all others: run again, taken back by the rollback in its file, put in again;
 *              who may use the two tables; the rows go with the therapist
 *   two        two processes run the job at the same moment, round after round, also when the mail server
 *              refuses the first time, and as `worker.js --run` with the job's lock
 *   killed     a process is killed at every request of a run to the database, before it and after it, and
 *              at the mail server; two others then finish what it left
 *   words      an event with a title, text, place and guest closes days on every way that syncs; none of
 *              its words is in the database, in what Postgres was ever asked, in an email or a log
 *   token      Google never gives a sync token, so each sync reads the calendar whole: told once all the same
 *   weeks      ten weeks of syncs and jobs with an event every Friday: one message. After 90 days all is gone
 *   mails      each kind of email, word for word as in the story
 *
 * Google and the mail server are played on this machine, over TLS; flowGuard.cjs refuses everything else.
 * The time is moved by giving koott-b's processes another Date. The servers are its own
 * (koott-closed-days-…, ownRun.js), removed at the end. Exit 0 when all pass.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');

// ── A koott-b process that does what it is told ──────────────────────────────────────────────────
if (process.argv[2] === 'koott-b') {
  const RealDate = Date;
  let shift = 0;
  globalThis.Date = class Moved extends RealDate {
    constructor(...args) { if (args.length) super(...args); else super(RealDate.now() + shift); }
    static now() { return RealDate.now() + shift; }
  };
  /** at: be killed at this request to the database (1: the first of the run), `before` or `after` it. */
  const stop = { at: 0, when: 'before' };
  let asked = [];
  let jitter = 0;
  const fetchNow = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (!String(url).startsWith(process.env.DATABASE_API_URL)) throw new Error('outside is refused');
    const request = { what: `${init.method || 'GET'} ${new URL(url).pathname.slice(1)}`, sending: /"sending_at":"/.test(String(init.body || '')), token: /google-\d/.test(url) };
    asked.push(request);
    const now = stop.at === asked.length;
    if (now && stop.when === 'before') process.kill(process.pid, 'SIGKILL');
    if (jitter) await new Promise((r) => { setTimeout(r, Math.random() * jitter); });
    const answer = await fetchNow(url, init);
    if (now) process.kill(process.pid, 'SIGKILL');
    request.status = answer.status;
    return answer;
  };
  const koottB = (file) => require(path.join(ROOT, file));
  koottB('utils/logger').installConsoleBridge();
  const { byName } = koottB('jobs/registry');
  // All of it now, so that a run's first request is the job's own.
  ['services/closedDayNotices', 'services/calendarSyncService', 'utils/emailService', 'controllers/tasksController'].forEach(koottB);
  const calls = {
    clock: (ms) => { shift = ms; },
    set: (more) => { Object.assign(stop, { at: 0, when: 'before' }, more); jitter = more.jitter || 0; },
    run: async (job) => { asked = []; const said = await byName(job).handler(); return { said, asked }; },
    button: async (id, from, to) => {
      let status = 200;
      const res = { status(s) { status = s; return res; }, json() { return res; } };
      await koottB('controllers/availabilityController').syncGoogleCalendar({ body: { psychologist_id: id, start_date: from, end_date: to } }, res);
      return status;
    },
  };
  process.on('message', async ({ n, call, args }) => {
    let answer;
    try { answer = await calls[call](...args); } catch (e) { answer = { threw: e.message }; }
    process.send({ n, answer: answer ?? null });
  });
  process.send({ ready: true });
  return;
}

const crypto = require('crypto');
const https = require('https');
const { fork, spawn, spawnSync } = require('child_process');
const { Client } = require('pg');
const stack = require('./stack');
const { certificate } = require('./flowStandIns');
const { shapeOf, differences } = require('./databaseShape');
const { readTables, rowFor } = require('./sampleRows');
const { mailServer } = require('../../__tests__/support/mailStandin.cjs');
const { addDaysYmd, todayIst } = require('../../utils/istDate');

const PARTS = ['two', 'killed', 'words', 'token', 'weeks', 'mails'];
const MIGRATION = path.join(ROOT, 'supabase', 'migrations', '0091_closed_calendar_days.sql');
const GUARDS = ['-r', path.join(ROOT, '__tests__', 'support', 'noDotenv.cjs'), '-r', path.join(__dirname, 'flowGuard.cjs')];
const SITE = 'http://localhost:3000';
const MINUTE = 60 * 1000;

let failed = 0;
const check = (ok, what, detail) => {
  if (!ok) failed += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${!ok && detail !== undefined ? `\n       ${JSON.stringify(detail).slice(0, 2500)}` : ''}`);
};
const is = (got, want, what) => check(JSON.stringify(got) === JSON.stringify(want), what, { got, want });
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const ist = (date, time) => Date.parse(`${date}T${time}:00+05:30`);
const daysFrom = (first, last) => { const all = []; for (let d = first; d <= last; d = addDaysYmd(d, 1)) all.push(d); return all; };

// ── Google Calendar ──────────────────────────────────────────────────────────────────────────────
/**
 * Keeps to what koott-b leans on: only the `fields` asked for, the days between timeMin and timeMax, and
 * with a sync token only what changed since. `from` is when an event comes into sight: a repeat of a
 * series is told of when it is three weeks away, so every Friday comes up again.
 */
function google() {
  const calendars = new Map(); // access token → { events: Map(id → event), problem, noToken, meanwhile }
  const world = { shift: 0, asked: 0, goneOn: 0, refused: 0 };
  const now = () => Date.now() + world.shift;
  const of = (who) => { if (!calendars.has(who)) calendars.set(who, { events: new Map(), problem: null }); return calendars.get(who); };
  const pick = (event, fields) => Object.fromEntries(Object.entries(event).filter(([k]) => fields.has(k)).map(([k, v]) => {
    if (k !== 'attendees') return [k, v];
    const wanted = fields.get(k).split(',');
    return [k, v.map((a) => Object.fromEntries(Object.entries(a).filter(([name]) => wanted.includes(name))))];
  }));
  async function answer(req) {
    const url = new URL(req.url, 'https://www.googleapis.com');
    if (url.pathname === '/token') { // after a 403 Google's library asks for a new access token; here it is the old one
      let form = '';
      for await (const part of req) form += part;
      return [200, { access_token: new URLSearchParams(form).get('refresh_token'), expires_in: 3599, token_type: 'Bearer' }];
    }
    const calendar = calendars.get(String(req.headers.authorization).replace('Bearer ', ''));
    if (!calendar || url.pathname !== '/calendar/v3/calendars/primary/events') return [404, { error: { code: 404, message: 'Not Found' } }];
    world.asked += 1;
    const q = url.searchParams;
    const { problem } = calendar;
    if (problem === 410) calendar.problem = null; // the others stay: Google's library asks again by itself
    await calendar.meanwhile?.();
    if (problem === 410 && q.get('syncToken')) return [410, { error: { code: 410, message: 'Sync token is no longer valid, a full sync is required.' } }];
    // Google's own rule (events.list, "syncToken"): these may not go along with a token.
    if (q.get('syncToken')) {
      world.goneOn += 1;
      if (['orderBy', 'timeMin', 'timeMax', 'q', 'updatedMin'].some((k) => q.has(k))) { world.refused += 1; return [400, { error: { code: 400, message: 'Bad Request' } }]; }
    }
    if (problem && problem !== 410) return [problem, { error: { code: problem, message: 'Google says no' } }];
    const fields = new Map([...q.get('fields').match(/items\((.*)\)$/)[1].matchAll(/([a-zA-Z]+)(?:\/\w+|\(([^)]*)\))?/g)].map((m) => [m[1], m[2] || '']));
    const start = (e) => Date.parse(e.start?.dateTime || `${e.start?.date}T00:00:00+05:30`);
    const since = Number(q.get('syncToken') || 0);
    const inSight = [...calendar.events.values()].filter((e) => e.from <= now());
    const items = since ? inSight.filter((e) => e.from > since)
      : inSight.filter((e) => Number.isNaN(start(e)) || start(e) <= Date.parse(q.get('timeMax')));
    return [200, { items: items.map((e) => pick(e, fields)), ...(!calendar.noToken && { nextSyncToken: String(now()) }) }];
  }
  /** Enters an event now, or changes the one with this id. */
  const enter = (who, id, event) => of(who).events.set(id, { id, status: 'confirmed', eventType: 'default', from: now(), ...event });
  return { world, of, enter, answer };
}
const wholeDays = (first, last = first, more = {}) => ({ start: { date: first }, end: { date: addDaysYmd(last, 1) }, summary: 'Leave', ...more });

// ── What came in at the mail server ──────────────────────────────────────────────────────────────
const undone = (text, how) => (/quoted-printable/i.test(how) ? Buffer.from(text.replace(/=\r?\n/g, '').replace(/=([0-9A-F]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))), 'latin1').toString()
  : /base64/i.test(how) ? Buffer.from(text, 'base64').toString() : text);
/** { to, subject, text, html } of a mail as it came over the wire. */
function read({ to, text: raw }) {
  const cut = (part) => { const at = part.indexOf('\n\n'); return [part.slice(0, at).replace(/\n[ \t]+/g, ' '), part.slice(at + 2)]; };
  const header = (head, name) => new RegExp(`^${name}: *(.*)$`, 'im').exec(head)?.[1] || '';
  const [head, body] = cut(raw.replace(/\r/g, '').replace(/^\.\./gm, '.')); // SMTP doubles a dot that begins a line
  const boundary = /boundary="([^"]+)"/.exec(head)?.[1];
  const parts = (boundary ? body.split(`--${boundary}`).slice(1, -1).map((p) => cut(p.replace(/^\n/, ''))) : [[head, body]])
    .map(([h, b]) => ({ type: header(h, 'Content-Type'), text: undone(b, header(h, 'Content-Transfer-Encoding')).replace(/\n$/, '') }));
  const part = (type) => parts.find((p) => p.type.startsWith(type))?.text || '';
  return { to: to.join(), subject: header(head, 'Subject'), text: part('text/plain'), html: part('text/html') };
}

// ── Processes ────────────────────────────────────────────────────────────────────────────────────
const running = new Set();
const logs = [];
let settings;
const keep = (child) => {
  running.add(child);
  child.said = '';
  [child.stdout, child.stderr].forEach((s) => s.on('data', (d) => { child.said += d; logs.push(String(d)); }));
  child.ended = new Promise((resolve) => { child.on('close', (code, signal) => { running.delete(child); resolve(signal || code); }); });
  return child;
};
let shift = 0; // how far koott-b's time is from this Mac's
async function koott() {
  const child = keep(fork(__filename, ['koott-b'], { cwd: ROOT, silent: true, execArgv: GUARDS, env: settings }));
  const waiting = new Map();
  let n = 0;
  const p = { child, ended: child.ended, kill: () => child.kill('SIGKILL'), do: (call, ...args) => new Promise((resolve) => { n += 1; waiting.set(n, resolve); child.send({ n, call, args }, () => {}); }) };
  await new Promise((resolve, reject) => {
    child.on('message', (m) => { if (m.ready) { resolve(); return; } waiting.get(m.n)(m.answer); waiting.delete(m.n); });
    child.ended.then((how) => { reject(new Error(`koott-b ended: ${how} ${child.said.slice(-800)}`)); waiting.forEach((answer) => answer({ ended: how })); });
  });
  await p.do('clock', shift);
  return p;
}
const worker = (job, more = {}) => keep(spawn(process.execPath, [...GUARDS, 'worker.js', '--run', job], { cwd: ROOT, env: { ...settings, ...more }, stdio: ['ignore', 'pipe', 'pipe'] })).ended;

async function prove(s, db, { mail, calendar, container, parts }) {
  let last = Promise.resolve(); // one after the other, on one connection
  const q = (text, values) => { last = last.catch(() => {}).then(async () => (await db.query(text, values)).rows); return last; };
  const one = async (text, values) => Object.values((await q(text, values))[0])[0];

  // ── The migration ────────────────────────────────────────────────────────────────────────────
  const sql = fs.readFileSync(MIGRATION, 'utf8');
  const back = sql.slice(sql.indexOf('-- Rollback')).split('\n').slice(1).filter((l) => l.startsWith('--   ')).map((l) => l.slice(5)).join('\n');
  const tables = new Map((await readTables(db)).map((t) => [t.name, t]));
  const have = {};
  const add = async (name, more) => {
    const row = { ...rowFor(tables.get(name), have), ...more };
    const names = Object.keys(row);
    const [made] = await q(`insert into public."${name}" (${names.map((k) => `"${k}"`)}) values (${names.map((_, i) => `$${i + 1}`)}) returning *`, Object.values(row));
    have[name] = made;
    return made;
  };
  const OURS = ['calendar_closed_days', 'calendar_closed_notices'];
  const files = fs.readdirSync(path.dirname(MIGRATION)).filter((f) => /^\d{4}_.*\.sql$/.test(f));
  is(await one('select count(*)::int from schema_migrations where file_name = any($1)', [files]), files.length, `migration: all ${files.length} files are in the database, 0091 the last`);
  const first = await shapeOf(db);
  const gone = await add('psychologists', { first_name: 'Asha', email: 'gone@example.test' });
  await q("insert into calendar_closed_days (psychologist_id, closed_date, event_code, first_day, last_day, ends_on) values ($1, '2027-01-11', 'code', '2027-01-11', '2027-01-15', '2027-01-15')", [gone.id]);
  await q("insert into calendar_closed_notices (psychologist_id, event_code, kind, about_day) values ($1, 'code', 'soon', '2027-01-15')", [gone.id]);
  const rows = async () => JSON.stringify([await q('select * from calendar_closed_days'), await q('select * from calendar_closed_notices')]);
  const before = await rows();
  await q(sql);
  is([differences(first, await shapeOf(db)), await rows() === before], [[], true], '  run a second time: no error, not one line of the structure or a row changed');

  const ask = async (who, table, method, body, more = '') => {
    const answer = await fetch(`${s.DATABASE_API_URL}/${table}${more}`, { method, headers: { 'content-type': 'application/json', prefer: 'return=representation', ...(who && { authorization: `Bearer ${who}` }) }, body: body && JSON.stringify(body) });
    const said = await answer.json();
    return answer.ok ? said.length : said.code;
  };
  const mine = `?psychologist_id=eq.${gone.id}`;
  const newRow = { calendar_closed_days: { psychologist_id: gone.id, closed_date: '2027-01-12', event_code: 'code', first_day: '2027-01-11', last_day: '2027-01-15', ends_on: '2027-01-15' }, calendar_closed_notices: { psychologist_id: gone.id, event_code: 'code', kind: 'evening', about_day: '2027-01-11' } };
  const all = (who) => Promise.all(OURS.map(async (t) => [await ask(who, t, 'GET', null, mine), await ask(who, t, 'POST', newRow[t]), await ask(who, t, 'PATCH', { event_code: 'x' }, mine), await ask(who, t, 'DELETE', null, mine)]));
  const no = Array(2).fill(Array(4).fill('42501'));
  for (const [who, token] of [['nobody', null], ['anon', s.ANON_TOKEN], ['authenticated', stack.roleToken('authenticated', s.PGRST_JWT_SECRET)]]) is(await all(token), no, `  over the API as ${who}: read, insert, change and delete are refused on both tables`);
  is(await all(s.DATABASE_API_KEY), Array(2).fill([1, 1, 2, 2]), '  as service_role all four work');
  is(await q(`select relname, relrowsecurity as rls, has_table_privilege('anon', oid, 'select, insert, update, delete, truncate, references, trigger') as anon,
    has_table_privilege('authenticated', oid, 'select, insert, update, delete, truncate, references, trigger') as authenticated, (select string_agg(policyname || ' ' || cmd || ' ' || roles::text, ', ') from pg_policies where tablename = relname) as policies
    from pg_class where relname = any($1) order by relname`, [OURS]), OURS.map((relname) => ({ relname, rls: true, anon: false, authenticated: false, policies: 'service_role_all ALL {service_role}' })), '  row level security is on, with one policy, for service_role (scripts/migrate.js makes it); anon and authenticated have no right of any kind');
  await ask(s.DATABASE_API_KEY, OURS[0], 'POST', newRow[OURS[0]]);
  await ask(s.DATABASE_API_KEY, OURS[1], 'POST', newRow[OURS[1]]);
  await q('delete from psychologists where id = $1', [gone.id]);
  is(await rows(), '[[],[]]', '  the therapist is deleted: the rows of both tables are gone');

  await q(back);
  const without = differences(first, await shapeOf(db));
  check(without.length > 20 && without.every((d) => d.only === 'a' && OURS.some((t) => d.line.includes(t))), `  taken back by the SQL in its file: the two tables are gone (${without.length} lines of the structure), nothing else changed`, without.filter((d) => d.only === 'b'));
  // Without its line in the ledger, so that migrate.js puts it in, which also makes the policy of each table.
  await q('delete from schema_migrations where file_name = $1', [path.basename(MIGRATION)]);
  const migrated = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'migrate.js')], { cwd: ROOT, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: 'development', KOOTT_ENV: 'local', ...s } });
  is([migrated.status, differences(first, await shapeOf(db))], [0, []], '  and put in again by scripts/migrate.js: the structure is what it was');
  for (let i = 0; i < 100 && (await ask(s.DATABASE_API_KEY, OURS[0], 'GET')) !== 0; i += 1) await sleep(100);

  // ── The world the other parts live in ────────────────────────────────────────────────────────
  const processesNow = [];
  const clock = async (ms) => {
    shift = ms ? ms - Date.now() : 0;
    calendar.world.shift = shift;
    await Promise.all(processesNow.map((p) => p.do('clock', shift)));
  };
  const at = (date, time) => clock(ist(date, time));
  const later = (minutes) => clock(Date.now() + shift + minutes * MINUTE);
  const [a, b] = [await koott(), await koott()];
  processesNow.push(a, b);
  const NOTICES = 'closed-day-notices';
  const went = (r) => { if (!r?.said?.success) throw new Error(`a run did not go well: ${JSON.stringify(r)} ${logs.join('').slice(-1500)}`); return r; };
  const job = async (name) => { const r = await a.do('run', name); if (r?.threw || r?.said?.success === false) throw new Error(`${name}: ${JSON.stringify(r)} ${logs.join('').slice(-1500)}`); };

  let number = 0;
  const client = await add('clients', { user_id: (await add('users', { email: 'client@example.test', role: 'client' })).id, first_name: 'Meera', last_name: 'Test' });
  /** A therapist who works Monday to Friday, 9 to 5, with a Google Calendar and open days from `from` on. */
  async function therapist({ from, days = 21, name = 'Asha', week = true } = {}) {
    number += 1;
    const email = `asha${number}@example.test`;
    const user = await add('users', { email, role: 'psychologist' });
    const hours = Object.fromEntries(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].map((d) => [d, week && !/^s/.test(d) ? [{ start: '09:00', end: '17:00' }] : []]));
    const row = await add('psychologists', { user_id: user.id, first_name: name, last_name: 'Test', email, shown_on_site: true, created_at: '2026-01-01T00:00:00Z', working_hours: JSON.stringify({ days: hours }), google_calendar_credentials: JSON.stringify({ access_token: `google-${number}`, refresh_token: `google-${number}` }) });
    calendar.of(`google-${number}`);
    const slots = ['9:00 AM', '10:00 AM', '11:00 AM', '12:00 PM', '1:00 PM', '2:00 PM', '3:00 PM', '4:00 PM'];
    if (from) for (const date of daysFrom(from, addDaysYmd(from, days))) if (![0, 6].includes(new Date(`${date}T12:00:00Z`).getUTCDay())) await q('insert into availability (psychologist_id, date, time_slots) values ($1, $2, $3)', [row.id, date, JSON.stringify(slots)]);
    return { id: row.id, user: user.id, email, google: `google-${number}` };
  }
  const session = (t, date, time) => add('sessions', { psychologist_id: t.id, client_id: client.id, status: 'booked', scheduled_date: date, scheduled_time: `${time}:00` });
  /** Writes down closed days as the sync does. */
  const closes = (t, first1, last1, { quiet = false, minutesAgo = 1 } = {}) => q(`insert into calendar_closed_days (psychologist_id, closed_date, event_code, first_day, last_day, ends_on, quiet, closed_at)
    select $1::uuid, d::date, encode(sha256(($1::uuid)::text::bytea), 'hex'), $2::date, $3::date, $3::date, $4, $5 from generate_series($2::date, $3::date, '1 day') d`, [t.id, first1, last1, quiet, new Date(Date.now() + shift - minutesAgo * MINUTE)]);
  const mailsTo = (t) => mail.got.mails.filter((m) => m.to.includes(t.email)).map(read);
  const titles = async (t) => (await q('select title from notifications where user_id = $1 order by created_at, title', [t.user])).map((r) => r.title);
  const tasksOf = async (t) => q("select details from tasks where link_id = $1 and auto_key like 'closed-days%' order by created_at", [t.id]);
  const messages = (t) => q("select * from calendar_closed_notices where psychologist_id = $1 and not skipped order by created_at", [t.id]);
  /** [rows, notices, tasks, emails] of a therapist */
  const counts = async (t) => [(await messages(t)).length, (await titles(t)).length, (await tasksOf(t)).length, mailsTo(t).length];
  const clear = async () => { for (const table of ['sessions', 'psychologists', 'notifications', 'tasks']) await q(`delete from ${table}`); mail.got.mails.length = 0; };

  // ── Two at the same moment ───────────────────────────────────────────────────────────────────
  if (parts.includes('two')) {
    const KINDS = { // [rows, notices, tasks, emails]
      soon: { want: [1, 1, 0, 1], make: async (t) => closes(t, '2027-01-11', '2027-01-15') },
      'soon, with sessions': { want: [1, 1, 1, 1], make: async (t) => { await session(t, '2027-01-12', '16:00'); await session(t, '2027-01-14', '11:00'); await closes(t, '2027-01-11', '2027-01-15'); } },
      evening: { want: [1, 1, 0, 1], make: async (t) => closes(t, '2027-01-05', '2027-01-06', { quiet: true, minutesAgo: 9000 }) },
      'start, with a session': { want: [1, 0, 1, 0], make: async (t) => { await session(t, '2027-01-12', '16:00'); await closes(t, '2027-01-12', '2027-01-12', { quiet: true }); } },
    };
    const ROUNDS = 40;
    const met = { rounds: 0, a: 0, b: 0, refusedFirst: 0 };
    const wrong = [];
    for (let i = 0; i < ROUNDS; i += 1) {
      const [kind, { make, want }] = Object.entries(KINDS)[i % 4];
      await at('2027-01-04', '18:03');
      const t = await therapist();
      await make(t);
      const refuses = i % 3 === 0 && want[3];
      mail.at.rcpt = refuses ? '451 later' : undefined;
      await Promise.all([a, b].map((p) => p.do('set', { jitter: [0, 4, 15][i % 3] })));
      let both = (await Promise.all([a, b].map((p) => p.do('run', NOTICES)))).map(went);
      if (both.some((r) => r.asked.some((x) => x.what === 'POST calendar_closed_notices' && x.status === 409))) met.rounds += 1;
      if (refuses) {
        const between = await counts(t);
        if (between[3] !== 0 || between[1] !== 1) wrong.push([i, kind, 'refused', between]);
        mail.at.rcpt = undefined;
        met.refusedFirst += 1;
        await later(5);
        both = (await Promise.all([a, b].map((p) => p.do('run', NOTICES)))).map(went);
      }
      if (both[0].said.sent) met.a += 1;
      if (both[1].said.sent) met.b += 1;
      const got = await counts(t);
      await later(20);
      (await Promise.all([a, b].map((p) => p.do('run', NOTICES)))).forEach(went);
      const after = await counts(t);
      if (`${got}` !== `${want}` || `${after}` !== `${want}`) wrong.push([i, kind, got, after]);
      await clear();
    }
    is(wrong, [], `two: ${ROUNDS} rounds, two processes at the same moment: each time one row, one notice, one email and one task where there is a session, also after both ran again`);
    check(met.rounds >= 20 && met.a && met.b, `  in ${met.rounds} rounds both reached for the same row and the database gave it to one; the first sent ${met.a} emails, the second ${met.b}; in ${met.refusedFirst} rounds the server refused first and the email went out on the next run`, met);

    await clock(0);
    const day = addDaysYmd(todayIst(), 3);
    const workers = [];
    for (let i = 0; i < 6; i += 1) {
      const t = await therapist();
      await session(t, day, '16:00');
      await closes(t, day, day);
      // The third is a process without the job's lock.
      const ends = await Promise.all([worker(NOTICES), worker(NOTICES), a.do('run', NOTICES).then((r) => (r.said.success ? 0 : 1))]);
      workers.push([ends, await counts(t)]);
      await clear();
    }
    is(workers, workers.map(() => [[0, 0, 0], [1, 1, 1, 1]]), '  6 rounds of two `worker.js --run closed-day-notices` and a process without its lock: the same');

    // Both syncs at once: which of them closes the hours is a matter of chance, the message is one.
    const syncs = [];
    for (let i = 0; i < 10; i += 1) {
      await at('2027-01-04', '10:00');
      await Promise.all([a, b].map((p) => p.do('set', { jitter: 15 })));
      const t = await therapist({ from: '2027-01-04' });
      await a.do('run', 'calendar-sync');
      calendar.enter(t.google, 'leave', wholeDays('2027-01-11', '2027-01-15'));
      await session(t, '2027-01-12', '16:00');
      await later(20);
      await Promise.all([a.do('run', 'calendar-sync'), b.do('button', t.id, '2027-01-04', '2027-01-25')]);
      await Promise.all([a, b].map((p) => p.do('run', NOTICES)));
      syncs.push([(await q('select count(*)::int as n from calendar_closed_days where psychologist_id = $1', [t.id]))[0].n, ...await counts(t), ...await titles(t)]);
      await clear();
    }
    is(syncs, syncs.map(() => [5, 1, 1, 1, 1, 'Koott closed 11 to 15 January for bookings']), '  10 rounds of the nightly sync and the button at once on one calendar, then the job in both: five days written down, one message');
    await Promise.all([a, b].map((p) => p.do('set', {})));
  }

  // ── Killed in the middle ─────────────────────────────────────────────────────────────────────
  if (parts.includes('killed')) {
    const KINDS = {
      soon: { want: [1, 1, 1], make: async (t) => { await session(t, '2027-01-12', '16:00'); await closes(t, '2027-01-11', '2027-01-15'); } },
      evening: { want: [1, 1, 0], make: async (t) => closes(t, '2027-01-05', '2027-01-06', { quiet: true, minutesAgo: 9000 }) },
    };
    for (const [kind, { make, want }] of Object.entries(KINDS)) {
      const begin = async () => { await clear(); await at('2027-01-04', '18:03'); const t = await therapist(); await make(t); return t; };
      let t = await begin();
      let p = await koott();
      const { asked } = went(await p.do('run', NOTICES));
      p.kill();
      const sending = asked.findIndex((x) => x.sending) + 1;
      is([await counts(t), sending > 0], [[...want, 1], true], `killed: a run for "${kind}" without a stop asks the database ${asked.length} times; at ${sending} it writes down that it is sending`);
      const cases = [];
      for (let n = 1; n <= asked.length; n += 1) for (const when of ['before', 'after']) cases.push({ n, when, what: `${when} request ${n}, ${asked[n - 1].what}`, unknown: n === sending && when === 'after' });
      cases.push({ mail: 'beforeData', what: 'at the mail server, before the email', unknown: true }, { mail: 'midData', what: 'in the middle of the email', unknown: true }, { mail: 'afterData', what: 'the server has it, no answer yet' });
      const wrong = [];
      const ends = {};
      for (const c of cases) {
        t = await begin();
        p = await koott();
        // Read when the mail server is at that point.
        if (c.mail) Object.defineProperty(mail.at, c.mail, { configurable: true, enumerable: true, get() { p.kill(); return c.mail === 'afterData' ? 'silent' : true; } });
        else await p.do('set', { at: c.n, when: c.when });
        p.do('run', NOTICES);
        const how = await Promise.race([p.ended, sleep(20000).then(() => 'still there')]);
        if (c.mail) delete mail.at[c.mail];
        const left = await counts(t);
        await later(11); // what it held is free
        (await Promise.all([a, b].map((x) => x.do('run', NOTICES)))).forEach(went);
        const got = await counts(t);
        const [row] = await messages(t);
        await later(70);
        (await Promise.all([a, b].map((x) => x.do('run', NOTICES)))).forEach(went);
        const end = await counts(t);
        // No email only where the program had said that it was sending: nobody can know it did not leave.
        const noted = Boolean(row?.sending_at && row?.failed_at && !row?.sent_at);
        const fine = how === 'SIGKILL' && `${got}` === `${[...want, c.unknown ? 0 : 1]}` && `${end}` === `${got}` && row.notice_at && Boolean(row.task_at) === Boolean(want[2]) && noted === Boolean(c.unknown || c.mail || (c.n > sending && !row.sent_at)) && (noted || row.sent_at);
        if (!fine) wrong.push([c.what, how, left, got, end, row]);
        const line = `${got[3]} email${noted ? ', noted as "may have arrived"' : ''}`;
        ends[line] = (ends[line] || 0) + 1;
      }
      is(wrong, [], `  killed at ${cases.length} moments, then two processes finish: always one row, one notice${want[2] ? ', one task' : ''}, and one email unless it was stopped while sending`);
      Object.entries(ends).forEach(([line, times]) => console.log(`       ${String(times).padStart(3)} × ${line}`));
    }
    await clear();
  }

  // ── What an event is called stays in Google ──────────────────────────────────────────────────
  if (parts.includes('words')) {
    await clock(0);
    const docker = (...args) => { const r = spawnSync('docker', args, { encoding: 'utf8', timeout: 120000, maxBuffer: 512 * 1024 * 1024 }); if (r.status !== 0) throw new Error(`docker ${args[0]}: ${r.stderr}`); return r.stdout + r.stderr; };
    const superuser = (text) => docker('exec', container, 'psql', '-q', '-U', 'postgres', '-d', 'koott', '-c', text);
    superuser("alter system set log_statement = 'all'");
    superuser('select pg_reload_conf()');
    const today = todayIst();
    let monday = addDaysYmd(today, 2);
    while (new Date(`${monday}T12:00:00Z`).getUTCDay() !== 1) monday = addDaysYmd(monday, 1);
    const SECRET = { summary: 'Scan at City Hospital', description: 'Fasting from midnight, bring the blue folder', location: '12 Lake View Road', attendees: [{ email: 'guest.person@example.test', displayName: 'Doctor Guestname', responseStatus: 'accepted' }], creator: { email: 'guest.person@example.test' } };
    const WORDS = ['Scan', 'City Hospital', 'Fasting', 'blue folder', 'Lake View', 'guest.person', 'Guestname', 'googleidofthescan'];
    const loud = { LOG_LEVEL: 'trace' };
    const logsFrom = logs.length;
    const mailsFrom = mail.got.mails.length;
    const who = {};
    for (const name of ['there at the start', 'the sync', 'the button', 'every week', 'no time', 'gone wrong', 'not written down']) who[name] = await therapist({ from: today, name: 'Ashawords' });
    for (const t of Object.values(who)) await session(t, monday, '16:00');
    const event = (name, more = {}) => calendar.enter(who[name].google, `googleidofthescan${number}`, wholeDays(monday, monday, { ...SECRET, ...more }));
    event('there at the start');
    is(await worker('calendar-sync', loud), 0, 'words: each calendar is read for the first time by `worker.js --run calendar-sync`');
    for (const name of Object.keys(who).slice(1)) event(name, name === 'every week' ? { recurringEventId: 'googleidofthescanseries' } : {});
    calendar.enter(who['no time'].google, 'googleidofthescanuntimed', { ...SECRET, start: undefined, end: undefined });
    calendar.of(who['gone wrong'].google).problem = 410;
    const inFive = addDaysYmd(today, 21);
    is(await a.do('button', who['the button'].id, today, inFive), 200, '  the button closes a day');
    is(await a.do('button', who['no time'].id, today, inFive), 500, '  an event without a time beside it: the day is closed, and the button says what is wrong');
    await q('alter table calendar_closed_days rename to away');
    await a.do('button', who['not written down'].id, today, inFive);
    await q('alter table away rename to calendar_closed_days');
    is(await worker('calendar-sync', loud), 0, '  the sync closes the others, one of them after Google took back its token');
    calendar.of(who['the sync'].google).problem = 500;
    is(await worker('calendar-sync', loud), 1, '  Google does not answer: the sync says so');
    calendar.of(who['the sync'].google).problem = null;
    calendar.of(who['the button'].google).problem = 403;
    is(await a.do('button', who['the button'].id, today, inFive), 500, '  and so does the button when Google refuses');
    calendar.of(who['the button'].google).problem = null;
    is(await worker('calendar-conflict-alert', loud), 0, '  the nightly look for clashes reads them all again');
    is((await q('select psychologist_id from calendar_closed_days where closed_date = $1', [monday])).length, 6, '  the day is written down for six of seven; the seventh had no table to write to');
    mail.at.rcpt = '550 5.1.1 no such mailbox';
    is(await worker(NOTICES, loud), 0, '  the job runs while the mail server refuses');
    mail.at.rcpt = undefined;
    mail.at.afterData = '451 try again';
    await worker(NOTICES, loud);
    mail.at.afterData = undefined;
    await at(addDaysYmd(monday, -1), '18:03');
    went(await a.do('run', NOTICES));
    await later(70);
    went(await a.do('run', NOTICES));
    await clock(0);
    const told = {};
    for (const [name, t] of Object.entries(who)) told[name] = await counts(t);
    // The email of the first message was in the server's hands twice: refused at its address, then after its text.
    check(Object.entries(told).filter(([name]) => !['not written down', 'there at the start'].includes(name)).every(([, [r, n, k, m]]) => r >= 1 && n >= 1 && k === 1 && m >= 1) && told['there at the start'][2] === 1 && told['there at the start'][3] === 1, '  the messages and tasks are there', told);

    const statements = docker('logs', container); // before pg_dump asks too
    const places = {
      'the whole database (pg_dump, every table and column)': docker('exec', container, 'pg_dump', '-U', 'postgres', '--data-only', '--inserts', 'koott'),
      'all that Postgres was asked (log_statement = all)': statements,
      "PostgREST's log": docker('logs', container.replace(/-db-1$/, '-rest-1')),
      'the emails, as they came and as they read': JSON.stringify([mail.got.mails.slice(mailsFrom), mail.got.mails.slice(mailsFrom).map(read)]),
      "koott-b's log, the worker's at its loudest": logs.slice(logsFrom).join(''),
    };
    for (const [place, text] of Object.entries(places)) {
      const low = text.toLowerCase();
      const hits = WORDS.filter((w) => low.includes(w.toLowerCase())).map((w) => { const i = low.indexOf(w.toLowerCase()); return `${w}: …${text.slice(Math.max(0, i - 80), i + 60)}`; });
      is(hits, [], `  none of its words in ${place}, ${Math.round(text.length / 1024)} kB`);
    }
    const [dump, , , mails, said] = Object.values(places);
    check([dump, statements, mails].every((x) => x.includes('Ashawords')) && said.includes('calendar'), '  (the search does look: it finds the therapist there)');
    const stored = (await q('select * from calendar_closed_days where psychologist_id = $1', [who['every week'].id]))[0];
    is([stored.repeats, stored.quiet, /^[0-9a-f]{64}$/.test(stored.event_code), Object.keys(stored).sort().join(' ')], [true, false, true, 'closed_at closed_date ends_on event_code first_day last_day psychologist_id quiet repeats several'], '  what is stored: the therapist, the day, a one-way code, the days of the event, whether it repeats or is several, quiet, and when');
    superuser('alter system reset log_statement');
    superuser('select pg_reload_conf()');
    await clear();
  }

  // ── A Google that gives no sync token ────────────────────────────────────────────────────────
  if (parts.includes('token')) {
    await at('2027-01-04', '09:00');
    const t = await therapist({ from: '2027-01-04' });
    calendar.of(t.google).noToken = true;
    await session(t, '2027-01-07', '16:00');
    calendar.enter(t.google, 'there', wholeDays('2027-01-07'));
    await job('calendar-sync');
    await later(3);
    await job(NOTICES);
    const [{ google_calendar_credentials: login }] = await q('select google_calendar_credentials from psychologists where id = $1', [t.id]);
    is([await titles(t), mailsTo(t).length, (await tasksOf(t)).length, Boolean(login.syncToken)], [[], 0, 1, false], 'token: Google gives none; what was there at the first reading: no message, one task for its session');
    await later(17);
    calendar.enter(t.google, 'leave', wholeDays('2027-01-11', '2027-01-15'));
    await job('calendar-sync');
    await later(3);
    await job(NOTICES);
    is(await titles(t), ['Koott closed 11 to 15 January for bookings'], '  an event entered after it is told soon');
    for (let i = 0; i < 8; i += 1) {
      await later(20);
      await job('calendar-sync');
      await a.do('button', t.id, '2027-01-04', '2027-01-25');
      await job(NOTICES);
    }
    is([await titles(t), mailsTo(t).length, (await tasksOf(t)).length], [['Koott closed 11 to 15 January for bookings'], 1, 1], '  8 more whole readings, by the job and by the button: nothing more');
    for (const date of ['2027-01-06', '2027-01-10']) { await at(date, '18:03'); await job('calendar-sync'); await job(NOTICES); }
    is(mailsTo(t).map((m) => m.subject), ['Koott closed 11 to 15 January for bookings', 'You are closed on Koott tomorrow, Thursday 7 January', 'You are closed on Koott tomorrow, Monday 11 January'], '  and the evening message comes for both');
    await clear();

    // The login may go or be made anew while Google is being read: what the sync keeps must not bring the old one back.
    const [OLD, NEW] = ['2027-01-02T03:04:05.678Z', '2027-01-04T09:00:01.234Z'];
    const saved = async (id) => (await q('select google_calendar_credentials as login from psychologists where id = $1', [id]))[0].login;
    const what = (login) => login && [login.access_token.replace(/\d+$/, ''), login.connected_at || null, Boolean(login.syncToken), Boolean(login.closedDaysSince)];
    const seen = [];
    for (const expired of [false, true]) for (const connected of [null, OLD]) for (const [change, then] of [['nothing', null], ['removed', null], ['anew', { access_token: 'anew-1', refresh_token: 'none', connected_at: NEW }]]) {
      await at('2027-01-04', '09:00');
      const x = await therapist({ from: '2027-01-04' });
      const login = { access_token: x.google, refresh_token: 'none', ...(connected && { connected_at: connected }), ...(expired && { syncToken: '1', syncRules: require('../../utils/calendarSyncToken').SYNC_RULES }) };
      await q('update psychologists set google_calendar_credentials = $2 where id = $1', [x.id, JSON.stringify(login)]);
      if (expired) calendar.of(x.google).problem = 410;
      if (change !== 'nothing') calendar.of(x.google).meanwhile = () => q('update psychologists set google_calendar_credentials = $2 where id = $1', [x.id, then && JSON.stringify(then)]);
      const { asked } = await a.do('run', 'calendar-sync');
      const want = { nothing: ['google-', connected, true, true], removed: null, anew: ['anew-', NEW, false, false] }[change];
      const got = what(await saved(x.id));
      if (JSON.stringify(got) !== JSON.stringify(want) || asked.some((request) => request.token)) seen.push([{ expired, connected, change }, got, asked.filter((request) => request.token)]);
      await clear();
    }
    is(seen, [], 'login: 12 syncs, with and without connected_at, also after Google took back its token: what is kept goes into the login the sync read; one removed or connected anew meanwhile stays as it is; no token is in an address');
  }

  // ── Ten weeks ────────────────────────────────────────────────────────────────────────────────
  if (parts.includes('weeks')) {
    await at('2027-01-04', '08:00');
    const [plain, withSession] = [await therapist({ from: '2027-01-04' }), await therapist({ from: '2027-01-04' })];
    await job('calendar-sync');
    for (const t of [plain, withSession]) {
      for (let i = 0, date = '2027-01-08'; i < 14; i += 1, date = addDaysYmd(date, 7)) {
        calendar.enter(t.google, `friday_${i}`, { ...wholeDays(date), recurringEventId: 'friday', from: Math.max(ist('2027-01-04', '08:30'), ist(addDaysYmd(date, -21), '00:01')) });
      }
    }
    await session(withSession, '2027-02-19', '16:00'); // booked by staff before that Friday is in sight
    let runs = 0;
    const seen = [];
    for (const [i, date] of daysFrom('2027-01-04', '2027-03-14').entries()) {
      const day = [['00:00', 'daily-availability'], ['00:15', 'calendar-sync'], ['00:18', NOTICES], ['09:00', 'calendar-sync'], ['09:03', NOTICES], ['14:00', 'calendar-sync'], ['14:03', NOTICES], ['17:45', 'calendar-sync'], ['17:48', NOTICES], ['18:03', NOTICES], ['19:33', NOTICES], ['20:58', NOTICES]];
      if (i === 30) calendar.of(plain.google).problem = 410; // all is read again
      if (i === 40) calendar.enter(plain.google, 'once', wholeDays('2027-02-22', '2027-02-23')); // a new event that does not repeat
      for (const [time, name] of day) {
        if (date === '2027-01-04' && time < '08:30') continue;
        await at(date, time);
        await job(name);
        runs += 1;
      }
      const n = mailsTo(plain).length + mailsTo(withSession).length;
      if (n !== seen.at(-1)?.[1]) seen.push([date, n]);
    }
    const fridays = await one('select count(*)::int from calendar_closed_days where psychologist_id = $1 and repeats and closed_date <= $2', [plain.id, '2027-03-14']);
    const open = await one("select count(*)::int from availability where psychologist_id = $1 and extract(dow from date) = 5 and date between '2027-01-08' and '2027-03-14' and time_slots <> '[]'", [plain.id]);
    is([fridays, open], [10, 0], `weeks: ten weeks, ${runs} syncs, jobs and nights: all ten Fridays were closed and written down`);
    const about = (t) => mailsTo(t).map((m) => m.subject);
    is(about(plain).filter((x) => /January/.test(x)), ['Koott closed 8 January for bookings'], '  one message about them in all, on the first Friday; none in the evening');
    is(about(plain).slice(1), ['Koott closed 22 to 23 February for bookings', 'You are closed on Koott tomorrow, Monday 22 February'], '  an event that does not repeat is told as usual meanwhile');
    is([about(withSession), (await tasksOf(withSession)).length], [['Koott closed 8 January for bookings', 'Koott closed 19 February for bookings'], 1], '  with a session on the seventh Friday: one more message and one task, for that Friday');
    is([await titles(plain), await titles(withSession)], [about(plain), about(withSession)], '  and the notices in the app are the same');
    const kept = async () => (await q("select count(*)::int as days, min(closed_date)::text as first, (select count(*)::int from calendar_closed_notices where psychologist_id = $1 and about_day = '2027-01-08') as message from calendar_closed_days where psychologist_id = $1", [plain.id]))[0];
    await at('2027-04-20', '10:00');
    await job(NOTICES);
    const some = await kept();
    check(some.days > 0 && some.first === '2027-01-22' && some.message === 1, '  90 days later the first Fridays are cleared away; the message stays while the event still has days', some);
    await q('update psychologists set google_calendar_credentials = null where id = $1', [plain.id]);
    await at('2027-07-30', '10:00');
    await job(NOTICES);
    await job(NOTICES);
    is([await kept(), await one('select count(*)::int from calendar_closed_notices')], [{ days: 0, first: null, message: 0 }, 0], '  and in the end all of it, also of a therapist whose calendar is no longer connected');
    await clear();
  }

  // ── The emails ───────────────────────────────────────────────────────────────────────────────
  if (parts.includes('mails')) {
    const SAME = { days: 'If you want to work on these days:', day: 'If you want to work on this day:' };
    const how = (one1) => `${one1 ? SAME.day : SAME.days}\n1. In Google Calendar, delete the event or move it to other days. Marking it as "free" is not enough.\n2. Then open Availability in Koott and add your hours again. They do not come back by themselves.`;
    const RIGHT = "If that is right, you don't need to do anything.";
    const STAY = `${RIGHT} Sessions that are already booked stay booked.`;
    const REPEATS = 'This event repeats. Koott closes these days each time. We write again only if a client is still booked on one of them.';
    const WEEK = 'An event in your Google Calendar covers these days, so clients cannot book you on Koott from Monday, 11 January to Friday, 15 January 2027.';
    const letter = (...paragraphs) => ['Hi Asha,', ...paragraphs].join('\n\n');
    await at('2027-01-04', '09:00');
    const t = {};
    for (const name of ['sessions', 'plain', 'repeats', 'oneday']) t[name] = await therapist({ from: '2027-01-04' });
    await session(t.sessions, '2027-01-12', '16:00');
    await session(t.sessions, '2027-01-14', '11:00');
    await job('calendar-sync');
    await later(60);
    calendar.enter(t.sessions.google, 'leave', wholeDays('2027-01-11', '2027-01-15'));
    calendar.enter(t.plain.google, 'leave', wholeDays('2027-01-11', '2027-01-15'));
    calendar.enter(t.repeats.google, 'friday_0', wholeDays('2027-01-08', '2027-01-08', { recurringEventId: 'friday' }));
    calendar.enter(t.oneday.google, 'leave', wholeDays('2027-01-11'));
    await job('calendar-sync');
    await later(3);
    await job(NOTICES);
    await at('2027-01-10', '18:03');
    await job(NOTICES);
    const WANT = {
      'soon-with-sessions': [t.sessions, 0, 'Koott closed 11 to 15 January for bookings', letter(WEEK, `${RIGHT} These sessions are still booked: Tuesday, 12 January at 4:00 PM and Thursday, 14 January at 11:00 AM. They stay as they are unless you ask us to move them. To have one moved, write to care@koott.in with its day and time.`, how())],
      'soon-without-sessions': [t.plain, 0, 'Koott closed 11 to 15 January for bookings', letter(WEEK, STAY, how())],
      'soon-repeating': [t.repeats, 0, 'Koott closed 8 January for bookings', letter('An event in your Google Calendar covers this day, so clients cannot book you on Koott on Friday, 8 January 2027.', REPEATS, STAY, how(true))],
      'evening-one-day': [t.oneday, 1, 'You are closed on Koott tomorrow, Monday 11 January', letter('Tomorrow, Monday, 11 January, clients cannot book you on Koott, because of your Google Calendar.', STAY, how(true))],
      'evening-several-days': [t.plain, 1, 'You are closed on Koott tomorrow, Monday 11 January', letter('Tomorrow, Monday, 11 January, clients cannot book you on Koott, because of your Google Calendar. You are closed until Friday, 15 January.', STAY, how())],
    };
    const LINK = `${SITE}/psychologist/availability`;
    const plainOf = (html) => html.replace(/<br>/g, '\n').replace(/<\/p><p>/g, '\n\n').replace(/<[^>]+>/g, '').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
    for (const [name, [who, nth, subject, text]] of Object.entries(WANT)) {
      const got = mailsTo(who)[nth] || {};
      const inApp = (await q('select message from notifications where user_id = $1 and title = $2', [who.user, subject]))[0]?.message;
      is([got.subject, got.text, plainOf(got.html || ''), got.html?.includes(`href="${LINK}"`), inApp], [subject, `${text}\n\n${LINK}`, `${text}\n\nOpen Availability`, true, text], `mails: ${name}: the story's words in the email (text and html, with the link) and in the app (without it)`);
      if (process.env.PROOF_OUT) {
        fs.mkdirSync(process.env.PROOF_OUT, { recursive: true });
        fs.writeFileSync(path.join(process.env.PROOF_OUT, `${name}.html`), got.html || '');
        fs.writeFileSync(path.join(process.env.PROOF_OUT, `${name}.txt`), `Subject: ${got.subject}\n\n${got.text}\n`);
      }
    }
    is(await Promise.all(Object.values(t).map(async (x) => (await counts(x)).slice(1))), [[2, 1, 2], [2, 0, 2], [1, 0, 1], [2, 0, 2]], '  and no other notice, task or email');
    is((await tasksOf(t.sessions)).map((x) => x.details), ['Google Calendar closed these days for Asha Test: Monday, 11 January to Friday, 15 January 2027.\n\nStill booked:\n- Tuesday, 12 January 2027 at 4:00 PM\n- Thursday, 14 January 2027 at 11:00 AM\n\nAsk the therapist whether these sessions should be moved.'], '  the task names the therapist, the days and the sessions');
  }
}

(async () => {
  const asked = process.argv.slice(2);
  if (asked.some((p) => !PARTS.includes(p))) { console.error(`Usage: node deploy/local-aws/closedDaysProof.js [${PARTS.join(' | ')}]`); process.exitCode = 1; return; }
  const started = Date.now();
  let db; let mail; let server;
  // Here and not above: this file is also its own koott-b process, which starts no servers.
  const run = require('./ownRun').ownRun('koott-closed-days', { plain: [55890, 55891] });
  run.atEnd(() => running.forEach((child) => child.kill('SIGKILL')));
  const outside = path.join(run.folder, 'outside.log');
  try {
    const cert = certificate(run.folder);
    const calendar = google();
    mail = await mailServer({ tls: cert, secure: true });
    server = https.createServer(cert, async (req, res) => { const [status, body] = await calendar.answer(req); res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body)); });
    await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
    const s = stack.start(run.plain, { stdio: 'ignore' });
    settings = {
      PATH: process.env.PATH, NODE_ENV: 'production', LIVE_JOBS: 'on', KOOTT_ENV: 'local', TZ: 'UTC', LOG_LEVEL: 'info',
      DATABASE_URL: s.DATABASE_URL, DATABASE_API_URL: s.DATABASE_API_URL, DATABASE_API_KEY: s.DATABASE_API_KEY,
      SUPABASE_URL: 'http://127.0.0.1:9', SUPABASE_ANON_KEY: 'none', SUPABASE_SERVICE_ROLE_KEY: 'none',
      JWT_SECRET: crypto.randomBytes(18).toString('hex'), FRONTEND_URL: SITE, ALLOWED_ORIGINS: SITE,
      EMAIL_USER: 'koott@example.test', EMAIL_PASSWORD: 'none', EMAILS_OFF: 'off', SMTP_HOST: '127.0.0.1', SMTP_PORT: String(mail.port), SMTP_SECURE: 'on', COMPANY_ADMIN_EMAIL: 'staff@example.test',
      GOOGLE_CLIENT_ID: 'made-up', GOOGLE_CLIENT_SECRET: 'made-up', NODE_EXTRA_CA_CERTS: cert.file,
      FLOW_PORTS: [s.DB_PORT, s.REST_PORT, mail.port].join(), FLOW_STAND_INS: JSON.stringify(Object.fromEntries(['www', 'oauth2'].map((h) => [`${h}.googleapis.com`, server.address().port]))), FLOW_LOG: outside,
    };
    db = new Client({ connectionString: s.DATABASE_URL });
    db.on('error', () => {});
    await db.connect();
    await prove(s, db, { mail, calendar, container: `${run.name}-db-1`, parts: asked.length ? asked : PARTS });
    // koott-b reads all after a refusal, so a refused request would show nowhere else.
    if (calendar.world.goneOn) is(calendar.world.refused, 0, `Google took all ${calendar.world.goneOn} requests that went on from a token`);
    const tried = fs.existsSync(outside) ? fs.readFileSync(outside, 'utf8') : '';
    is(tried, '', 'no process tried to reach anything outside this Mac');
  } catch (err) {
    check(false, `stopped: ${err.stack}`, logs.join('').slice(-2000));
  } finally {
    running.forEach((child) => child.kill('SIGKILL'));
    if (db) await db.end().catch(() => {});
    if (mail) await mail.close();
    if (server) { server.closeAllConnections(); server.close(); }
  }
  console.log(`${failed ? `${failed} failed` : 'all passed'}, ${Math.round((Date.now() - started) / 1000)} s`);
  process.exitCode = failed ? 1 : 0;
})();
