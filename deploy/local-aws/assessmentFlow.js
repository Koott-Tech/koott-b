#!/usr/bin/env node
/**
 * Proves that the three assessment forms are stored once and reach staff once, whatever fails on
 * the way, that nobody else can read them, and that nothing a client writes is left in a log (story
 * 5.1, requirements 4, 6 and 7): the real API (`node server.js`) and two real workers (`node
 * worker.js`, live jobs on), a database of its own, and a mail server that fails when told to. About
 * three minutes for each database:
 *
 *   node deploy/local-aws/assessmentFlow.js            plain Postgres, then Supabase
 *   node deploy/local-aws/assessmentFlow.js plain      plain Postgres only (or: supabase)
 *   node deploy/local-aws/assessmentFlow.js --leak=api   puts one made-up name in that log on purpose,
 *                                           so the run must fail (or: worker, database)
 *   FLOW_LOGS=<folder> node ...             also keeps koott-b's own output there
 *
 * Exit 0: every check passed. Exit 1: a check failed, the run was stopped, or the command is wrong.
 *
 *   taps      each form is sent five times at once and stored once; a form with a mistake, a used key
 *             with other answers and a broken body are refused
 *   readers   signed out, koott-b shows no form; with the anon key, or signed in, PostgREST refuses
 *   away      the mail server is away: every report is kept, and late reports make one staff task
 *   refused   it is back, but refuses one of the two addresses: the other gets each report once
 *   database  locked, then stopped: the client is told, and the same form is stored once afterwards
 *   sent      all is well: every report reached both addresses exactly once
 *   search    no value of any form is in the logs of the API, the workers, Postgres and PostgREST, in
 *             a request to a stand-in, or in any other table. Error tracking is in koott-b's own log.
 *             A hit names the place and the kind of value, never the value (assessmentForms.js)
 *
 * Like bookingFlow.js, whose parts it uses, it starts a stack of its own (project
 * koott-local-aws-assess) and then a Supabase copy, one after the other, and removes each at the end,
 * pass or fail; what a killed run left is removed by the next. No other container is touched, no .env is read, and no process it starts can reach anything
 * but this proof's own ports; one attempt to do so fails the run. All people here are made up.
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { Client } = require('pg');
const stack = require('./stack');
const standIns = require('./flowStandIns');
const { startDatabase, removeDatabase, processes, running, koottSettings, guardChecks, until, sleep } = require('./bookingFlow');
const { makeForm, valuesOf, PHRASES, coupleCode, find } = require('./assessmentForms');

const NAME = 'koott-local-aws-assess';
const AT = {
  plain: { project: NAME, envFile: path.join(__dirname, '.env.assess'), dbPort: 55472, restPort: 55470 },
  supabase: { name: `${NAME}-supabase`, dbPort: 55473, restPort: 55471 },
};
/** Their containers, and the superuser who may read every table there. */
const INSIDE = {
  plain: { db: `${NAME}-db-1`, rest: `${NAME}-rest-1`, admin: 'postgres' },
  supabase: { db: `${NAME}-supabase-db`, rest: `${NAME}-supabase-rest`, admin: 'supabase_admin' },
};
const PORTS = { api: 55474, mail: 55475, outside: 55476, nearby: 55477, tap: 55478 };
const STAFF = ['staff.one@koott-flow.example', 'staff.two@koott-flow.example'];
const LEAKS = ['api', 'worker', 'database'];
const JOB = 'assessment-reports';
const LATE_TASK = "auto_key like 'assessment_reports_late:%'";

let failed = 0;
let which = ''; // 'plain' or 'supabase'
let step = '';
let folder = null; // this run's own, with its certificate
function check(ok, what, detail) {
  if (!ok) failed += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${which} ${step}: ${what}${!ok && detail !== undefined ? `\n       ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
  return ok;
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** What a container wrote: Postgres and PostgREST write to stderr. */
function docker(args, { errors = false, env = {} } = {}) {
  const r = spawnSync('docker', args, { encoding: 'utf8', timeout: 120000, maxBuffer: 256 * 1024 * 1024, env: { ...process.env, ...env } });
  if (r.status !== 0) throw new Error(`docker ${args[0]} failed`);
  return errors ? r.stdout + r.stderr : r.stdout;
}

async function runOn(leak) {
  const started = Date.now();
  const inside = INSIDE[which];
  let koott; let world; let mail;
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'koott-assess-'));
  const guardLog = path.join(folder, 'outside.log');
  try {
    step = 'start';
    removeDatabase(which, AT); // what a killed run left
    const db = await startDatabase(which, AT);
    const connect = async () => { const c = new Client({ connectionString: db.DATABASE_URL }); c.on('error', () => {}); await c.connect(); return c; };
    const sql = async (text, params) => { const c = await connect(); try { return (await c.query(text, params)).rows; } finally { await c.end(); } };
    world = await standIns.start({ dir: folder, ports: PORTS, databaseApi: db.DATABASE_API_URL });
    mail = await standIns.mailServer(PORTS.mail);
    const secret = () => crypto.randomBytes(18).toString('hex');
    const made = { storage: secret(), auth: secret(), jwt: secret(), listing: secret(), revalidate: secret(), google: secret(), code: '482915' };
    const ports = [AT[which].dbPort, AT[which].restPort, ...Object.values(PORTS)];
    const settings = {
      ...koottSettings({ db, razorpay: world.razorpay, certFile: world.certFile, ports: PORTS, guardPorts: ports, made }),
      LOG_LEVEL: 'trace', ERROR_TRACKING: 'on', SUPABASE_TIMEOUT_MS: '4000',
      EMAILS_OFF: 'off', SMTP_HOST: '127.0.0.1', SMTP_PORT: String(PORTS.mail), ASSESSMENT_REPORT_EMAIL: `Staff.One@Koott-Flow.example, ${STAFF[1]}`,
    };
    koott = processes({ settings, ports, dir: folder, guardLog, name: `assess-${which}` });
    await guardChecks(koott, check, folder);

    // ── koott-b, and what it is asked ─────────────────────────────────────────────────────────
    const forms = []; // every form made: { n, slug, form, stored }
    const newForm = (slug, stored = true) => { const f = { n: forms.length, slug, form: makeForm(forms.length, slug), stored }; forms.push(f); return f; };
    const first = newForm('big-five');
    const leaky = (where) => (leak === where ? { NODE_OPTIONS: '--import=data:text/javascript,setTimeout(()=>console.log(process.env.FLOW_LEAK),2000)', FLOW_LEAK: first.form.name } : {});
    const api = await koott.api(PORTS.api, leaky('api'));
    await api.ready;
    const workers = [[], []]; // each worker's processes, one after another
    const startWorker = (i) => workers[i].push(koott.start(['worker.js'], { LIVE_JOBS: 'on', ...(i === 1 && leaky('worker')) }));
    [0, 1].forEach(startWorker);
    const singles = [];
    /** `worker.js --run` until it had its turn: a worker may be at the job on the minute. */
    const oneLook = async () => {
      for (let i = 0; i < 20; i += 1) {
        const p = await koott.once(['worker.js', '--run', JOB], { LIVE_JOBS: 'on' });
        singles.push(p);
        if (!/another worker is running it/.test(p.text)) return;
        await sleep(500);
      }
      throw new Error('the job was never free');
    };
    let visitors = 0;
    /** Sends a body `times` times at once, as one visitor nobody else is: [[status, code], …]. */
    const send = (slug, body, times = 1) => {
      visitors += 1;
      const headers = { 'content-type': 'application/json', 'x-forwarded-for': `203.0.113.${visitors}` };
      return Promise.all(Array.from({ length: times }, async () => {
        const res = await fetch(`http://127.0.0.1:${PORTS.api}/api/assessment-reports/${slug}`, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });
        return [res.status, (await res.json()).code];
      }));
    };
    const allGood = (answers) => answers.every(([status]) => status === 200);
    const reports = () => sql('select id, request_key, partner, couple_code, email_attempts tries, email_error reason, emailed_at is not null sent, email_due_at is not null waiting, cardinality(email_sent_to) served from assessment_submissions order by id');
    const tasks = () => sql(`select title, details from tasks where ${LATE_TASK}`);
    /** Tried again now, not in minutes. Never one that is being sent: it has no reason yet. */
    const tryAgain = () => sql("update assessment_submissions set email_due_at = now() - interval '1 second' where email_due_at is not null and email_error is not null");
    /** A day and more ago, and each time another one is the oldest. */
    const makeLate = (i) => sql("update assessment_submissions a set created_at = now() - interval '30 hours' - ((n.r + $1) % 8) * interval '1 hour' from (select id, row_number() over (order by id) r from assessment_submissions) n where n.id = a.id", [i]);

    step = 'taps';
    const taps = [first, newForm('dass-21'), newForm('kalyana-raman')];
    for (const { slug, form } of taps) {
      const answers = await send(slug, form, 5);
      check(allGood(answers), `${slug}, sent five times at once: 200 each time`, answers);
    }
    for (let i = 0; i < 5; i += 1) { const { slug, form } = newForm(i % 2 ? 'dass-21' : 'big-five'); if (!allGood(await send(slug, form))) check(false, `${slug} is taken`); }
    const wrong = newForm('kalyana-raman', false);
    const answers = [
      ...await send(wrong.slug, { ...wrong.form, email: `${wrong.form.email} and more`, phone: 'x' }),
      ...await send('dass-21', { ...taps[1].form, answers: Object.fromEntries(Object.entries(taps[1].form.answers).map(([k, v]) => [k, 3 - v])) }),
      ...await send(wrong.slug, `{"name":"${wrong.form.name}"`),
    ];
    check(same(answers, [[400, 'VALIDATION_FAILED'], [409, 'ALREADY_SUBMITTED'], [400, 'BAD_REQUEST']]), 'a mistake, a used key with other answers, and a broken body are refused', answers);
    const stored = await reports();
    check(stored.length === 8 && new Set(stored.map((r) => r.request_key)).size === 8, '8 forms, one row each', stored.length);

    step = 'readers';
    const signedOut = await Promise.all(['', ...taps.map((t) => `/${t.slug}`), `/${stored[0].id}`].map(async (p) => (await fetch(`http://127.0.0.1:${PORTS.api}/api/assessment-reports${p}`)).status));
    check(signedOut.every((s) => s === 404), 'koott-b has no address that shows a form', signedOut);
    const ask = (token) => fetch(`${db.DATABASE_API_URL}/assessment_submissions?select=id`, { headers: { authorization: `Bearer ${token}` } });
    const strangers = [await ask(db.ANON_TOKEN), await ask(stack.roleToken('authenticated', db.PGRST_JWT_SECRET))];
    const own8 = await ask(db.DATABASE_API_KEY);
    check(strangers.every((r) => [401, 403].includes(r.status)) && own8.ok && (await own8.json()).length === 8, "PostgREST refuses the anon key and a signed-in user, and gives koott-b's own key all 8", [...strangers, own8].map((r) => r.status));

    step = 'away';
    await until('both workers\' minute, and a failed try of every report', async () => (await reports()).every((r) => r.tries >= 1 && r.reason === 'email-failed'), 90000);
    check(mail.mails.length === 0, 'every report is kept, with the reason email-failed');
    await makeLate(0);
    for (const i of [0, 1]) { // a new one looks at late reports at once, not within the hour
      const p = workers[i].at(-1);
      p.child.kill('SIGTERM');
      await p.exit;
      check(p.code === 0, `worker ${i + 1} stops cleanly`, [p.code, p.signal]);
      startWorker(i);
    }
    for (let i = 1; i <= 6; i += 1) { await makeLate(i); await oneLook(); }
    let open = await tasks();
    check(open.length === 1 && /: 8 waiting/.test(open[0].title) && /the mail server did not take the email/.test(open[0].details), 'six looks at 8 late reports make one staff task, with the right reason', open);

    step = 'refused';
    const mailsById = () => mail.mails.reduce((all, m) => { all[m.id] = [...(all[m.id] || []), ...m.to]; return all; }, {});
    const onlyOne = (rows) => rows.every((r) => same(mailsById()[`<assessment-${r.id}@koott.com>`], [STAFF[0]]));
    mail.mode('ok', STAFF[1]);
    await tryAgain();
    await Promise.all([oneLook(), oneLook()]);
    let rows = await until('one address to have every report', async () => { const all = await reports(); return all.every((r) => r.served === 1) && all; });
    check(onlyOne(rows) && mail.mails.length === 8, 'the other address got each report once, with two runs at a time', mail.mails.length);
    await tryAgain();
    await oneLook();
    const again = await until('a second try', async () => { const all = await reports(); return all.every((r, i) => r.tries > rows[i].tries && r.reason) && all; });
    check(again.every((r) => r.reason === 'recipient-refused' && !r.sent) && onlyOne(again) && mail.mails.length === 8, 'the next try writes to the refused address alone, and the reason is recipient-refused', [...new Set(again.map((r) => r.reason))]);
    check((await tasks()).length === 1, 'still one staff task');
    await sql(`delete from tasks where ${LATE_TASK}`); // stands for a new week
    for (let i = 1; i <= 3; i += 1) { await makeLate(i); await oneLook(); }
    open = await tasks();
    check(open.length === 1 && /ASSESSMENT_REPORT_EMAIL/.test(open[0].details), 'a new week makes one more, which names the setting to correct', open);

    step = 'database';
    const locked = newForm('dass-21');
    const gone = newForm('kalyana-raman');
    const holder = await connect();
    await holder.query('begin');
    await holder.query('lock table assessment_submissions in access exclusive mode');
    const whileLocked = await send(locked.slug, locked.form);
    await holder.query('rollback');
    await holder.end();
    check(same(whileLocked, [[503, 'NOT_SAVED']]), 'the table is locked: 503 NOT_SAVED', whileLocked);
    docker(['stop', '-t', '10', inside.db]);
    const whileGone = await send(gone.slug, gone.form);
    check(same(whileGone, [[503, 'NOT_SAVED']]), 'the database is stopped: 503 NOT_SAVED', whileGone);
    docker(['start', inside.db]);
    for (const { slug, form } of [locked, gone]) await until('the same form to be stored', async () => allGood(await send(slug, form)), 60000);
    rows = await reports();
    check(rows.length === 10 && new Set(rows.map((r) => r.request_key)).size === 10, 'the same two forms, sent again, are stored once each', rows.length);

    step = 'sent';
    mail.mode('ok');
    rows = await until('the workers to send every report', async () => { await tryAgain(); const all = await reports(); return all.every((r) => r.sent && !r.waiting) && all; }, 150000);
    await sleep(61000); // both workers look once more
    const got = mailsById();
    const wanted = Object.fromEntries(rows.map((r) => [`<assessment-${r.id}@koott.com>`, STAFF]));
    check(same(Object.keys(got).sort(), Object.keys(wanted).sort()) && Object.entries(wanted).every(([id, to]) => same([...(got[id] || [])].sort(), to)), `${rows.length} reports, 2 addresses: each has each report exactly once, and nobody else has one`, Object.values(got).map((to) => to.length));
    const pages = Object.fromEntries(rows.map((r) => [`<assessment-${r.id}@koott.com>`, r.partner ? 3 : 1]));
    check(mail.mails.every((m) => m.pdfs === pages[m.id]), 'one PDF in each mail, three for Kalyana Raman');

    step = 'search';
    if (leak === 'database') await sql('do $$ begin raise log \'%\', (select name from assessment_submissions order by created_at limit 1); end $$');
    if (leak) await sleep(2500);
    await koott.stop();
    const values = [PHRASES, ...forms.flatMap(({ n, slug, form }) => valuesOf(n, slug, form))];
    rows.filter((r) => r.couple_code).forEach((r) => values.push(coupleCode(forms.find((f) => f.form.request_key === r.request_key).n, r.couple_code)));
    const { password, pathname } = new URL(db.DATABASE_URL); // Supabase's superuser has the same one; plain asks for none in there
    const dump = (tables) => docker(['exec', '-e', 'PGPASSWORD', inside.db, 'pg_dump', '-U', inside.admin, '-d', pathname.slice(1), '--data-only', tables], { env: { PGPASSWORD: password } });
    const written = (list) => list.map((p) => p.text).join('\n');
    // First where they must be: a search that finds nothing there would prove nothing below.
    const own = find(dump('--table=public.assessment_submissions'), values);
    const kept = values.filter((v) => v.form === null || forms[v.form].stored);
    check(same(own.map((v) => [v.form, v.kind]), kept.map((v) => [v.form, v.kind])), `the search finds all ${kept.length} values where they belong, in assessment_submissions`, `${own.length} found`);
    const places = {
      "the API's log": written([api]),
      "worker 1's log": written(workers[0]),
      "worker 2's log": written(workers[1]),
      "the log of the job's single runs": written(singles),
      "Postgres's log": docker(['logs', inside.db], { errors: true }),
      "PostgREST's log": docker(['logs', inside.rest], { errors: true }),
      'the requests to the stand-ins': world.heard.join('\n'),
      'the other tables': dump('--exclude-table=public.assessment_submissions'),
    };
    for (const [place, text] of Object.entries(places)) {
      const hits = find(text, values);
      check(!hits.length, `${place}: ${hits.length || 'none'} of ${values.length} values in ${text ? text.split('\n').length : 0} lines`, hits.map((h) => `${h.kind}${h.form === null ? '' : ` of form ${h.form + 1}`}${h.line ? `, line ${h.line}` : ''}`).join('\n       '));
    }
    const reported = Object.values(places).join('\n').split('\n').filter((l) => l.includes('"event":"exception"')).length;
    check(reported > 0 && /ERROR:/.test(places["Postgres's log"]), `the logs were not empty of failures: ${reported} reports to error tracking, and Postgres's own errors`);
    const attempts = fs.existsSync(guardLog) ? fs.readFileSync(guardLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l).what) : [];
    check(!attempts.length, 'no process tried to reach an outside host', [...new Set(attempts)]);
  } catch (err) {
    check(false, `stopped: ${err.stack}`);
  } finally {
    if (koott) await koott.stop();
    if (mail) await mail.stop();
    if (world) await world.stop();
    removeDatabase(which, AT);
    fs.rmSync(folder, { recursive: true, force: true });
  }
  step = 'end';
  const left = [['ps', '-a', '--format', '{{.Names}}'], ['network', 'ls', '--format', '{{.Name}}'], ['volume', 'ls', '--format', '{{.Name}}']].flatMap((a) => docker(a).split('\n')).filter((n) => n.startsWith(NAME));
  check(!left.length, 'nothing of this proof is left in Docker', left);
  console.log(`     ${which}: ${Math.round((Date.now() - started) / 1000)} s${leak ? `, with a name put in a log on purpose: ${leak}` : ''}`);
}

async function main(args) {
  const started = Date.now();
  const only = Object.keys(AT).find((w) => args.includes(w));
  const leak = LEAKS.find((l) => args.includes(`--leak=${l}`));
  if (args.length > (only ? 1 : 0) + (leak ? 1 : 0)) {
    console.error(`Usage: node deploy/local-aws/assessmentFlow.js [plain | supabase] [--leak=${LEAKS.join(' | --leak=')}]`);
    process.exit(1);
  }
  for (which of only ? [only] : Object.keys(AT)) await runOn(leak);
  console.log(`${failed ? `${failed} FAILED` : 'All passed'} in ${Math.round((Date.now() - started) / 1000)} s`);
  process.exit(failed ? 1 : 0);
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    console.log(`stopped by ${signal}`);
    for (const child of running) child.kill('SIGKILL');
    if (folder) fs.rmSync(folder, { recursive: true, force: true });
    if (which) removeDatabase(which, AT);
    process.exit(1);
  });
}
main(process.argv.slice(2)).catch((err) => { console.error(err); process.exit(1); });
