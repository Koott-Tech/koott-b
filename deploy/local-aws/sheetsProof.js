#!/usr/bin/env node
/**
 * Proves on a real Postgres what a completion and the therapists' sheets promise (story 5.2, criteria
 * 1, 6 and 7) when two programs, as the API and the worker are, work at the same moment. About a
 * minute a database on a quiet Mac:
 *
 *   node deploy/local-aws/sheetsProof.js            made by the migrations, upgraded from production's structure, and Supabase's image
 *   node deploy/local-aws/sheetsProof.js fresh      one of them (or: upgraded, supabase)
 *   ROUNDS=5 node ...    SHOW=1 node ...            fewer rounds; prints what koott-b logs
 *
 * Both programs run koott-b's own code against PostgREST. Google is __tests__/support/fakeGoogleSheets.cjs
 * in this process, one for both, slow by a few milliseconds that differ, so their calls mix. "The same
 * moment" is made for the completions: a third connection holds the session until both programs wait
 * for it. It makes its own database (koott-sheets-proof) and removes it at the end, pass or fail.
 * Everybody is made up. Exit 0 when all went as it should.
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { fork } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const ROUNDS = Number(process.env.ROUNDS) || 20;
const uuid = () => crypto.randomUUID();
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

// ── One of the two programs ──────────────────────────────────────────────────────────────────
function program() {
  const waiting = new Map();
  let asked = 0;
  const google = (name) => (args, options) => new Promise((resolve, reject) => {
    asked += 1;
    waiting.set(asked, ({ data, error }) => (error ? reject(Object.assign(new Error(error.message), error)) : resolve({ data })));
    process.send({ ask: asked, name, args, options });
  });
  const put = (file, exports) => { const id = require.resolve(file); require.cache[id] = { id, filename: id, loaded: true, exports }; };
  class OAuth2 { on() {} setCredentials(c) { this.credentials = c; } async getAccessToken() { return {}; } }
  put('googleapis', { google: {
    auth: { OAuth2, JWT: OAuth2 },
    sheets: () => ({ spreadsheets: { get: google('get'), batchUpdate: google('batchUpdate'), values: { batchGet: google('batchGet') } } }),
    drive: () => ({ files: { list: google('list'), create: google('create') } }),
    calendar: () => ({}),
  } });
  const nothing = new Proxy({}, { get: (_t, k) => (k === 'then' ? undefined : async () => ({ success: true })) });
  ['utils/emailService', 'utils/whatsapp', 'utils/meetLinkService', 'utils/auditLogger'].forEach((m) => put(path.join(ROOT, m), nothing));
  ['log', 'warn', 'error', 'info'].forEach((k) => { console[k] = (...a) => { if (process.env.SHOW) process.stderr.write(`${k} ${a.map((x) => (typeof x === 'string' ? x : require('util').inspect(x))).join(' ')}\n`); }; });
  const at = (m) => require(path.join(ROOT, m));
  const RealDate = Date;
  const handler = (get) => (req) => new Promise((resolve, reject) => {
    const res = { statusCode: 200, headersSent: false, locals: {}, status(c) { this.statusCode = c; return this; }, setHeader() {}, json(body) { resolve({ status: this.statusCode, body }); } };
    Promise.resolve(get()({ headers: {}, query: {}, params: {}, body: {}, method: 'POST', baseUrl: '', ...req }, res)).catch(reject);
  });
  const jobs = {
    therapist: handler(() => at('controllers/psychologistController').completeSession),
    admin: handler(() => at('controllers/sessionController').completeSession),
    edit: handler(() => at('controllers/adminController').updateSession),
    transfer: handler(() => at('controllers/sessionController').transferSession),
    hold: handler(() => at('controllers/sessionController').cancelOnlySession),
    refund: handler(() => at('controllers/sessionController').cancelRefundSession),
    own: handler(() => at('controllers/psychologistController').updateSession),
    keep: ({ id }) => at('utils/bookingGuard').keepNotesPrivate(id),
    write: ({ id, waitMs = 60000 }) => at('services/therapistSheets').writeSession(id, { waitMs }),
    job: () => at('services/therapistSheets').writeWaitingSessions({ pauseMs: 0 }),
    set: async (env) => { Object.assign(process.env, env); },
    clock: async ({ now }) => {
      const shift = now ? RealDate.parse(now) - RealDate.now() : 0;
      global.Date = now ? class extends RealDate { constructor(...a) { if (a.length) super(...a); else super(RealDate.now() + shift); } static now() { return RealDate.now() + shift; } } : RealDate;
    },
  };
  process.on('message', ({ answer, value, id, name, req }) => {
    if (answer) { waiting.get(answer)(value); waiting.delete(answer); return; }
    jobs[name](req || {}).then((out) => process.send({ done: id, out }), (err) => process.send({ done: id, error: String(err?.stack || err) }));
  });
  process.send({ ready: true });
}

// ── The proof ────────────────────────────────────────────────────────────────────────────────
async function prove(which) {
  const { Client } = require('pg');
  const stack = require('./stack');
  const supabaseCopy = require('./supabaseCopy');
  const { fakeGoogle } = require('../../__tests__/support/fakeGoogleSheets.cjs');
  const OWN = { project: 'koott-sheets-proof', envFile: path.join(__dirname, '.env.sheets'), dbPort: 55650, restPort: 55651, production: which === 'upgraded' };
  const SUPA = { name: 'koott-sheets-proof-supabase', dbPort: OWN.dbPort, restPort: OWN.restPort };
  const remove = () => (which === 'supabase' ? supabaseCopy.remove(SUPA) : stack.remove(OWN, { stdio: 'ignore' }));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'koott-sheets-'));
  const outside = path.join(dir, 'outside.log');
  let failed = 0;
  const say = (ok, what, detail) => { if (!ok) failed += 1; console.log(`${ok ? 'ok  ' : 'FAIL'} ${which}: ${what}${ok || detail === undefined ? '' : `\n       ${JSON.stringify(detail)}`}`); };
  const programs = [];
  const clients = [];
  const stop = async () => {
    programs.forEach((p) => p.kill('SIGKILL'));
    await Promise.all(clients.map((c) => c.end().catch(() => {})));
    remove();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  ['SIGTERM', 'SIGINT'].forEach((s) => process.once(s, () => stop().then(() => process.exit(1))));
  try {
    remove();
    let db;
    if (which !== 'supabase') db = stack.start(OWN, { stdio: 'ignore' });
    else {
      db = await supabaseCopy.start(SUPA);
      if ((await require('../../scripts/migrate').run({ argv: [], connectionString: db.DATABASE_URL, out: () => {} })) !== 0) throw new Error('the migrations did not finish');
      for (let i = 0; ; i += 1) {
        const r = await fetch(`${db.DATABASE_API_URL}/session_sheet_rows?select=waiting&limit=1`, { headers: { authorization: `Bearer ${db.DATABASE_API_KEY}` } });
        if (r.ok) break;
        if (i > 100) throw new Error('PostgREST does not know the new tables');
        await sleep(200);
      }
    }
    const connect = async () => { const c = new Client({ connectionString: db.DATABASE_URL }); c.on('error', () => {}); await c.connect(); clients.push(c); return c; };
    const [main, holder] = [await connect(), await connect()];
    const q = async (sql, params) => (await main.query(sql, params)).rows;
    const insert = async (table, row) => {
      const keys = Object.keys(row);
      await q(`insert into ${table} (${keys.join(', ')}) values (${keys.map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(row));
      return row.id;
    };

    let google = fakeGoogle({ wait: () => sleep(crypto.randomInt(2, 40)) });
    const calls = {
      get: (g) => g.sheets().spreadsheets.get, batchUpdate: (g) => g.sheets().spreadsheets.batchUpdate, batchGet: (g) => g.sheets().spreadsheets.values.batchGet,
      list: (g) => g.drive().files.list, create: (g) => g.drive().files.create,
    };
    const start = async () => {
      const p = fork(__filename, ['--program'], {
        cwd: ROOT, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        execArgv: ['-r', path.join(ROOT, '__tests__/support/noDotenv.cjs'), '-r', path.join(__dirname, 'flowGuard.cjs')],
        env: {
          PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: os.tmpdir(), TZ: 'UTC', NODE_ENV: 'development', KOOTT_ENV: 'local', EMAILS_OFF: 'on', JWT_SECRET: 'proof-only',
          DATABASE_URL: db.DATABASE_URL, DATABASE_API_URL: db.DATABASE_API_URL, DATABASE_API_KEY: db.DATABASE_API_KEY,
          STORAGE_URL: 'http://127.0.0.1:55658', STORAGE_KEY: 'proof-only', AUTH_URL: 'http://127.0.0.1:55658', AUTH_KEY: 'proof-only', FRONTEND_URL: 'http://localhost:55659', GOOGLE_REFRESH_TOKEN: 'made-up',
          FLOW_PORTS: `${OWN.dbPort},${OWN.restPort}`, FLOW_LOG: outside, ...(process.env.SHOW && { SHOW: '1' }),
        },
      });
      programs.push(p);
      let text = '';
      p.stderr.on('data', (d) => { text += d; if (process.env.SHOW) process.stderr.write(d); });
      const open = new Map();
      let n = 0;
      await new Promise((resolve, reject) => {
        p.on('exit', (code) => reject(new Error(`a program stopped (${code}): ${text.slice(-1500)}`)));
        p.on('message', (m) => {
          if (m.ready) resolve();
          else if (m.ask) {
            calls[m.name](google.module.google)(m.args, m.options).then(({ data }) => ({ data }), (e) => ({ error: { message: e.message, status: e.status, code: e.code } }))
              .then((value) => { if (p.connected) p.send({ answer: m.ask, value }); });
          } else { const [ok, no] = open.get(m.done); open.delete(m.done); if (m.error) no(new Error(m.error)); else ok(m.out); }
        });
      });
      p.run = (name, req = {}) => {
        const run = new Promise((ok, no) => { n += 1; open.set(n, [ok, no]); p.send({ id: n, name, req }); });
        run.catch(() => {}); // it is awaited later: until then its error must not end the proof
        return run;
      };
      return p;
    };
    const [one, two] = await Promise.all([start(), start()]);
    const both = (name, req) => Promise.all([one.run(name, req), two.run(name, req)]);

    const staff = await insert('users', { id: uuid(), email: 'staff@example.invalid', password_hash: 'x', role: 'admin' });
    let made = 0;
    const people = async () => {
      made += 1;
      const user = await insert('users', { id: uuid(), email: `c${made}@example.invalid`, password_hash: 'x', role: 'client' });
      return {
        client: await insert('clients', { id: uuid(), user_id: user, first_name: `Client${made}`, last_name: 'Sample' }),
        therapist: await insert('psychologists', { id: uuid(), first_name: `T${made}`, last_name: 'Sample', email: `t${made}@example.invalid`, password_hash: 'x' }),
      };
    };
    const book = async (p, more = {}) => insert('sessions', { id: uuid(), client_id: p.client, psychologist_id: p.therapist, status: 'booked', session_type: 'individual', price: 1500, scheduled_date: '2026-12-01', scheduled_time: `${String(8 + (made % 12)).padStart(2, '0')}:00`, ...more });
    const read = async (sid) => (await q('select s.*, to_jsonb(s) ->> \'completion_date\' as raw_day, r.spreadsheet_id as noted, r.waiting from sessions s left join session_sheet_rows r on r.session_id = s.id where s.id = $1', [sid]))[0];
    const asTherapist = (p, sid, body) => ['therapist', { user: { id: p.therapist, role: 'psychologist' }, params: { sessionId: sid }, body: { report: 'r', ...body } }];
    const asAdmin = (sid, body) => ['admin', { user: { id: staff, role: 'admin' }, params: { sessionId: sid }, body }];
    const places = (sid) => [...google.files.values()].flatMap((f) => [...(f.tabs || [])].flatMap(([tab, { rows }]) => rows.filter((r) => r[0] === sid).map((r) => ({ sheet: f.id, tab, status: r[23], day: r[24] }))));
    const waitingFor = async (n, ...asked) => {
      let early = null; // it answered without waiting: say what
      asked.forEach((a) => a.then((o) => { early = [o.status, o.body?.code, o.body?.message]; }));
      for (let i = 0; i < 400; i += 1) {
        const [{ c }] = await q('select count(*)::int c from pg_locks where not granted');
        if (c >= n) return;
        await sleep(10);
      }
      throw new Error(`the two programs never waited for the same session${early ? `: ${JSON.stringify(early)}` : ''}`);
    };

    // ── Criterion 1: two completions at the same moment ────────────────────────────────────────
    const bad = [];
    const won = { therapist: 0, admin: 0 };
    for (let i = 0; i < ROUNDS; i += 1) {
      const p = await people();
      const sid = await book(p);
      const words = (w) => ({ client_status: w === 'therapist' ? 'New' : 'Follow up', condition: `${w} condition`, summary: `${w} summary`, report: `${w} report`, message_to_operations: `${w} ops`, client_location: `${w} place` });
      const asks = [['therapist', one, asTherapist(p, sid, words('therapist'))], ['admin', two, asAdmin(sid, words('admin'))]];
      if (i % 2) asks.reverse();
      await holder.query('begin');
      await holder.query('select 1 from sessions where id = $1 for update', [sid]);
      const first = asks[0][1].run(...asks[0][2]);
      await waitingFor(1);
      const second = asks[1][1].run(...asks[1][2]);
      await waitingFor(2);
      await holder.query('commit');
      const out = await Promise.all([first, second]);
      const [ok, no] = out[0].status === 200 ? [0, 1] : [1, 0];
      const w = asks[ok][0];
      const s = await read(sid);
      const [{ location }] = await q('select location from clients where id = $1', [p.client]);
      won[w] += 1;
      const good = out[ok].status === 200 && out[no].status === 400 && out[no].body.code === 'ALREADY_COMPLETED' && s.condition === `${w} condition` && s.summary === `${w} summary`
        && s.to_operation === `${w} ops` && s.report === `${w} report\n\n--- Message to Operations ---\n${w} ops` && location === `${w} place`;
      if (!good) bad.push({ out: out.map((o) => [o.status, o.body.code]), s: [s.condition, s.summary, s.report, s.to_operation], location });
    }
    say(!bad.length && won.therapist > 0 && won.admin > 0, `two completions at the same moment, ${ROUNDS} times: one is saved whole, the other is refused with ALREADY_COMPLETED (saved: therapist ${won.therapist}, admin ${won.admin})`, bad.slice(0, 2));

    // A correction that lands between the reading and the saving is joined, not overwritten.
    {
      const p = await people();
      const sid = await book(p, { condition: 'before', summary: 'stored summary' });
      await holder.query('begin');
      await holder.query("update sessions set condition = 'corrected', report = E'--- Message to Operations ---\\ncorrected ops', updated_at = now() where id = $1", [sid]);
      const run = one.run(...asTherapist(p, sid, { therapy_trigger: 'trigger' }));
      await waitingFor(1);
      await holder.query('commit');
      const s = (await run).status === 200 && await read(sid);
      say(s && s.condition === 'corrected' && s.report === 'r\n\n--- Message to Operations ---\ncorrected ops' && s.therapy_trigger === 'trigger' && s.summary === 'stored summary', 'a correction made while the completion was being saved stays', s);
    }

    // ── A staff edit, and a change of therapist, in the moment of a completion ─────────────────
    {
      const wrong = [];
      const saved = { edit: 0, transfer: 0 };
      const refused = { edit: 0, transfer: 0 };
      for (let i = 0; i < ROUNDS * 2; i += 1) {
        const p = await people();
        const other = await people();
        const way = i % 2 ? 'edit' : 'transfer';
        const sid = await book(p, { scheduled_date: '2027-06-01', report: way === 'edit' && i % 4 > 1 ? 'before' : null });
        const staffAsk = [way, { user: { id: staff, role: 'admin' }, baseUrl: '/api/admin', params: { sessionId: sid }, body: way === 'edit' ? { report: 'staff', summary: 'staff', session_notes: 'staff' } : { new_psychologist_id: other.therapist } }];
        const therapistAsk = asTherapist(p, sid, { report: 'theirs', message_to_operations: 'ops', client_opening_statement: 'opening', summary: 'their summary', summary_notes: 'PRIV' });
        const asks = [['staff', two, staffAsk], ['therapist', one, therapistAsk]];
        if (i % 8 > 3) asks.reverse();
        await holder.query('begin');
        await holder.query('select 1 from sessions where id = $1 for update', [sid]);
        const first = asks[0][1].run(...asks[0][2]);
        await waitingFor(1, first);
        const second = asks[1][1].run(...asks[1][2]);
        await waitingFor(2, first, second);
        await holder.query('commit');
        const out = Object.fromEntries((await Promise.all([first, second])).map((o, n) => [asks[n][0], o]));
        const s = await read(sid);
        const theirs = s.status === 'completed' && s.psychologist_id === p.therapist && s.summary === 'their summary' && String(s.session_notes).includes('PRIV\n\n--- Report ---\ntheirs')
          && s.report === 'theirs\n\n--- Message to Operations ---\nops\n\n--- Client Opening Statement ---\nopening';
        const gone = way === 'transfer' && s.psychologist_id === other.therapist && s.status !== 'completed' && !JSON.stringify(s).includes('PRIV') && out.therapist.status === 404;
        (out.staff.status === 200 ? saved : refused)[way] += 1;
        if (!((theirs && out.therapist.status === 200 && (way === 'edit' ? [200, 409] : [409]).includes(out.staff.status)) || (gone && out.staff.status === 200))) wrong.push({ way, out: Object.entries(out).map(([k, o]) => [k, o.status, o.body.code]), s: [s.status, s.report, s.session_notes, s.summary] });
      }
      say(!wrong.length && Object.values({ ...saved }).every(Boolean) && Object.values(refused).every(Boolean), `a completion and a staff edit or a transfer at the same moment, ${ROUNDS} times each: the therapist's texts stay whole, and never go to another therapist (edits saved before it ${saved.edit}, refused ${refused.edit}; transfers ${saved.transfer}, ${refused.transfer})`, wrong.slice(0, 2));
    }

    // ── Private notes that stand alone, once the session is no longer completed ───────────────
    {
      const p = await people();
      const wrong = [];
      const alone = async (more = {}) => { const sid = await book(p, { status: 'completed', session_notes: 'PRIV', ...more }); await q('update sessions set updated_at = clock_timestamp() where id = $1', [sid]); return sid; };
      const by = (sid, body = {}, role = 'admin') => ({ user: { id: role === 'admin' ? staff : p.therapist, role }, baseUrl: '/api/admin', params: { sessionId: sid }, body });
      const WAYS = [['hold', 'on_hold'], ['refund', 'cancelled'], ['edit', 'booked', 'admin'], ['own', 'no_show', 'psychologist']];
      for (const [i, [way, status, role]] of WAYS.entries()) {
        const sid = await alone({ scheduled_date: `2027-05-0${i + 1}` });
        const out = await one.run(way, by(sid, role ? { status } : {}, role));
        const s = await read(sid);
        if (out.status !== 200 || s.status !== status || s.session_notes !== 'PRIV\n\n--- Report ---\n') wrong.push([way, out.status, out.body?.code, s.status, s.session_notes]);
      }
      const [kept, open] = [await alone({ scheduled_date: '2027-05-06' }), await book(p, { session_notes: 'booking', scheduled_date: '2027-05-07' })];
      await both('keep', { id: kept });
      await one.run('keep', { id: open });
      if ((await read(kept)).session_notes !== 'PRIV\n\n--- Report ---\n' || (await read(open)).session_notes !== 'booking') wrong.push(['keep']);
      say(!wrong.length, 'private notes that stand alone are marked as private on every way out of "completed"; a booking note stays as it is', wrong);

      const count = async () => {
        const said = [];
        const code = await require('../../scripts/count-odd-report-headings').run({ argv: [], env: { KOOTT_ENV: 'local', DATABASE_URL: db.DATABASE_URL }, Client, out: (l) => said.push(l) });
        return [code, ...(said.join('\n').match(/(\d+) sessions that are not completed .*; (\d+) of them/) || []).slice(1).map(Number), said.join('\n'),
          ...(said.join('\n').match(/(\d+) completed sessions .* in (\d+) one .* in (\d+) both/) || []).slice(1).map(Number), Number((said.join('\n').match(/(\d+) completed sessions hold the client's summary only/) || [])[1])];
      };
      const before = await count();
      await book(p, { status: 'on_hold', session_notes: 'PRIV', completion_date: '2026-12-01', scheduled_date: '2027-05-08' });
      await book(p, { status: 'on_hold', session_notes: ' ', scheduled_date: '2027-05-09' });
      await book(p, { status: 'on_hold', session_notes: 'same', report: 'same', scheduled_date: '2027-05-10' });
      for (const [i, [summary, session_summary]] of [['PRIV one', 'PRIV two'], ['Koott - A with B', 'PRIV'], [' PRIV\n', 'PRIV'], ['PRIV', ' '], ['PRIV', null]].entries()) {
        await book(p, { status: 'completed', summary, session_summary, scheduled_date: `2027-05-1${i + 1}` });
      }
      const after = await count();
      say(after[4] === before[4] + 2 && after[5] === before[5] + 1 && after[6] === before[6] + 1 && after[7] === before[7] + 2, 'two different summaries are counted, those with a title of ours apart, and those only in the first column', [before.slice(4), after.slice(4)]);
      say(before[0] === 0 && before[1] >= 1 && after[1] === before[1] + 1 && after[2] === before[2] + 1 && !/PRIV/.test(after[3]), 'the count of such texts from before is right, and prints numbers only', [before, after]);
    }

    // ── The dates ──────────────────────────────────────────────────────────────────────────────
    await both('set', { SHEET_WRITING: 'on' });
    for (const [now, day] of [['2027-01-31T18:29:00Z', '2027-01-31'], ['2027-01-31T19:30:00Z', '2027-02-01'], ['2027-12-31T18:31:00Z', '2028-01-01']]) {
      const p = await people();
      const sids = [await book(p), await book(p, { scheduled_time: '21:00' })];
      await both('clock', { now });
      const out = [await one.run(...asTherapist(p, sids[0])), await one.run(...asAdmin(sids[1], {}))];
      await both('clock', {});
      const seen = [];
      for (const sid of sids) {
        const wrote = await two.run('write', { id: sid });
        const s = await read(sid);
        const [{ due }] = await q("select count(*)::int due from sessions where id = $1 and completion_date >= $2 and completion_date < ($2::date + 1)", [sid, day]);
        seen.push({ raw: s.raw_day.slice(0, 10), due, places: places(sid).map((x) => [x.tab, x.day]), wrote: wrote.ok });
      }
      say(out.every((o) => o.status === 200) && seen.every((x) => x.raw === day && x.due === 1 && JSON.stringify(x.places) === JSON.stringify([[day.slice(0, 7), day]])), `completed at ${now} without a date: ${day} in the database, in a list of that day and in the sheet's tab, on both routes`, { out: out.map((o) => [o.status, o.body.message]), seen });
    }

    // ── Criterion 7: one row ───────────────────────────────────────────────────────────────────
    const wrong = [];
    const actions = {};
    for (let i = 0; i < ROUNDS; i += 1) {
      const p = await people();
      const sid = await book(p);
      const day = new Date(Date.now() - 86400000 * (i % 3)).toISOString().slice(0, 10);
      // The completion writes at once by itself; the job of the other program starts beside it, and a repeat.
      const [res] = await Promise.all([one.run(...asTherapist(p, sid, { completion_date: day })), sleep(crypto.randomInt(60)).then(() => two.run('job')), sleep(crypto.randomInt(60)).then(() => two.run('write', { id: sid }))]);
      const last = await one.run('write', { id: sid });
      actions[last.action] = (actions[last.action] || 0) + 1;
      const s = await read(sid);
      if (res.status !== 200 || places(sid).length !== 1 || !s.sheet_synced_at || s.waiting) wrong.push({ status: res.status, places: places(sid), synced: s.sheet_synced_at, waiting: s.waiting });
    }
    const books = (await q('select count(*)::int c, count(distinct spreadsheet_id)::int d from therapist_sheets'))[0];
    const files = [...google.files.values()].filter((f) => f.tabs).length;
    say(!wrong.length, `the write after a completion, the hourly job and a repeat together, ${ROUNDS} times: one row each`, wrong.slice(0, 2));
    say(books.c === files && books.d === files, `and one spreadsheet for each therapist (${files})`, { books, files });

    // Google saved it and the answer was lost, while the other program wants to write as well.
    const lost = [];
    for (let i = 0; i < 5; i += 1) {
      const p = await people();
      const sid = await book(p);
      await both('set', { SHEET_WRITING: 'off' });
      await one.run(...asTherapist(p, sid));
      await both('set', { SHEET_WRITING: 'on' });
      google.next('spreadsheets.batchUpdate', 'lost');
      const cut = await one.run('write', { id: sid });
      const other = await two.run('write', { id: sid, waitMs: 1500 });
      const between = await read(sid);
      await q("update sheet_writer set until = now() - interval '1 second'"); // its turn runs out
      const [a, b] = await both('write', { id: sid });
      if (cut.reason !== 'google-no-answer' || other.reason !== 'writer-busy' || between.sheet_synced_at || !between.waiting || !a.ok || !b.ok || places(sid).length !== 1) lost.push({ cut, other, a, b, places: places(sid) });
    }
    say(!lost.length, 'Google saved the row and its answer was lost, 5 times: not marked as written, nobody writes until that turn is over, then still one row', lost.slice(0, 2));

    // Undone, completed again in another month, given to another therapist: always one row.
    {
      const p = await people();
      const sid = await book(p);
      await one.run(...asTherapist(p, sid, { completion_date: '2026-11-30' }));
      await one.run('write', { id: sid });
      await q("update sessions set status = 'booked', completion_date = null where id = $1", [sid]);
      const undone = await read(sid);
      await two.run('job');
      const shown = places(sid);
      await one.run(...asAdmin(sid, { completion_date: '2026-12-02' }));
      await one.run('write', { id: sid });
      const moved = places(sid);
      const other = await people();
      await q('update sessions set psychologist_id = $2 where id = $1', [sid, other.therapist]);
      await both('job');
      await one.run('write', { id: sid });
      const given = places(sid);
      say(undone.waiting && !undone.sheet_synced_at && undone.noted && shown.length === 1 && shown[0].tab === '2026-11' && shown[0].status === 'booked' && shown[0].day === ''
        && moved.length === 1 && moved[0].tab === '2026-12' && moved[0].status === 'completed' && given.length === 1 && given[0].sheet !== moved[0].sheet, 'undone, completed again in another month, given to another therapist: the one row follows', { shown, moved, given });
    }

    // A session production wrote: copied with its mark, it is not written again; undone, its old row is found.
    {
      const p = await people();
      const sid = uuid();
      google.addSpreadsheet({ id: 'from-production', tabs: { '2026-12': [['Session ID'], ['TOTAL'], [sid]] } });
      await insert('therapist_sheets', { psychologist_id: p.therapist, spreadsheet_id: 'from-production' });
      await book(p, { id: sid, status: 'completed', completion_date: '2026-12-01', sheet_synced_at: '2026-12-01T10:00:00Z' });
      const before = google.calls.length;
      const job = await one.run('job');
      const quiet = google.calls.length === before;
      await q("update sessions set status = 'cancelled' where id = $1", [sid]);
      await two.run('job');
      say(job.idle && quiet && places(sid).length === 1 && places(sid)[0].status === 'cancelled', 'a session production wrote already is left alone, and its row is found when it is undone', { job, places: places(sid) });
    }

    // Other changes of a session do not send it to Google.
    {
      const [{ id: sid }] = await q("select id from sessions where status = 'completed' and sheet_synced_at is not null limit 1");
      await q("update sessions set notes = 'x' where id = $1", [sid]);
      say((await read(sid)).sheet_synced_at !== null, 'a change that is not in the list (status, date, therapist) marks nothing');
    }

    // ── The migration itself, not through the runner, which would skip it ─────────────────────────
    {
      const file = fs.readFileSync(path.join(ROOT, 'supabase', 'migrations', '0070_session_answers_and_therapist_sheets.sql'), 'utf8');
      const all = async () => JSON.stringify(await q(`select (select md5(string_agg(s::text, '|' order by id)) from sessions s) a, (select md5(string_agg(c::text, '|' order by id)) from clients c) b,
        (select md5(string_agg(t::text, '|' order by psychologist_id)) from therapist_sheets t) c, (select md5(string_agg(r::text, '|' order by session_id)) from session_sheet_rows r) d`));
      const before = await all();
      const twice = await main.query(file).then(() => main.query(file)).then(() => '', (e) => e.message);
      say(!twice && before === await all(), '0070 run twice more on a database with rows changes no row', twice);
    }

    // ── Who may read the new tables ────────────────────────────────────────────────────────────
    const ask = async (token, what, options = {}) => (await fetch(`${db.DATABASE_API_URL}/${what}`, { ...options, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } })).status;
    const seen = [];
    for (const t of ['therapist_sheets', 'session_sheet_rows', 'sheet_writer']) seen.push([await ask(db.ANON_TOKEN, `${t}?limit=1`), await ask(db.DATABASE_API_KEY, `${t}?limit=1`)]);
    seen.push([await ask(db.ANON_TOKEN, 'rpc/take_sheet_writer', { method: 'POST', body: JSON.stringify({ p_holder: uuid(), p_ms: 1 }) }), 200]);
    say(seen.every(([stranger, service]) => [401, 403, 404].includes(stranger) && service === 200), 'the new tables and the turn are for the service role only', seen);
    const went = fs.existsSync(outside) ? fs.readFileSync(outside, 'utf8') : '';
    say(!went, 'neither program tried to reach anything outside', went.slice(0, 500));
  } finally {
    await stop();
  }
  return failed;
}

if (process.argv[2] === '--program') program();
else if (require.main === module) {
  (async () => {
    let failed = 0;
    for (const which of process.argv[2] ? [process.argv[2]] : ['fresh', 'upgraded', 'supabase']) failed += await prove(which);
    console.log(failed ? `${failed} failed` : 'all passed');
    process.exit(failed ? 1 : 0);
  })().catch((err) => { console.error(err); process.exit(1); });
}
