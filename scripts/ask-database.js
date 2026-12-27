#!/usr/bin/env node
/**
 * Three questions to the new database that change nothing. At Amazon it is reached only from inside, so
 * deploy/release/task.js starts this as a one-off task:
 *
 *   DATABASE_URL=… KOOTT_ENV=… node scripts/ask-database.js <word> [--allow-production]
 *
 *   staff-list <salt> <list>   is everybody of the old staff list in finance_salary_employees (5.11)? The list
 *                     holds real people and is in git's history only, never in the image. So the Mac gives an
 *                     employee id and one short digest for each field (wordsFor), and here the same is worked
 *                     out from the rows. 0 everybody is there, 1 somebody is not, or differs
 *   reports-waiting   which assessment reports the jobs would send (2.1). 0 none waits, 1 some do
 *   tied-logins       how many therapists are tied to a login of another role (5.10):
 *                     known-passwords/tied-logins.sql. 0 counted
 *
 * 2 it refuses, or cannot tell. It needs DATABASE_URL alone, refuses production's Supabase project, and prints
 * employee ids, numbers of reports, times, roles and counts: never a name or an address.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const settings = require('../config/env');
const { refusals, describeTarget } = require('./migrate');

const FIELDS = ['name', 'email', 'designation', 'location'];
const plain = (v) => String(v ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
const same = (a, b) => plain(a) === plain(b);

/** Why this must not run here, or null. Names settings, never a value. */
function refusal(env, allowProduction) {
  const url = env.DATABASE_URL;
  if (!String(url || '').trim()) return 'DATABASE_URL is not set. Name the database by hand; .env is not read.';
  const known = settings.KNOWN_PRODUCTION_SUPABASE_REFS;
  if (settings.productionRefIn(url, known) || settings.productionRefIn(env.PGOPTIONS, known) || (settings.isSupabase(url) && settings.koottEnv(env) === 'production')) {
    return "DATABASE_URL names a production Supabase project. This command is for the new system's own database.";
  }
  return refusals({ connectionString: url, productionRefs: settings.productionSupabaseRefs(env), allowProduction, source: env })[0] || null;
}

/** work(client) in one transaction that Postgres holds to reading. */
async function reading(client, work) {
  await client.query('begin transaction read only');
  try {
    await client.query("set local statement_timeout = '30s'");
    // A login that may not see every row gets an error, not a shorter table.
    await client.query('set local row_security = off');
    return await work();
  } finally {
    await client.query('rollback');
  }
}

/** Connects as `name`, → what work(client) gives. */
async function connected(url, name, work, Client = require('pg').Client) {
  const client = new Client({ connectionString: url, application_name: name, connectionTimeoutMillis: 15000 });
  client.on('error', () => {});
  try {
    await client.connect();
    return await work(client);
  } finally {
    await client.end().catch(() => {});
  }
}

// ── The staff list ──────────────────────────────────────────────────────────────
/** Every saved person. */
const readRows = (client) => reading(client, async () => (await client.query('select employee_id, name, email, designation, location, is_active from public.finance_salary_employees')).rows);

/** { present, notActive, different, missing }: employee ids; different also says in which fields. */
function compare(people, rows, sameField = (saved, person, field) => same(saved, person[field])) {
  const out = { present: [], notActive: [], different: [], missing: [] };
  people.forEach((person) => {
    const found = rows.filter((r) => same(r.employee_id, person.employeeId));
    const active = found.filter((r) => r.is_active);
    if (!found.length) { out.missing.push(person.employeeId); return; }
    if (!active.length) { out.notActive.push(person.employeeId); return; }
    const differs = active.map((r) => FIELDS.filter((f) => !sameField(r[f], person, f)));
    if (differs.length === 1 && !differs[0].length) out.present.push(person.employeeId);
    else out.different.push(`${person.employeeId} (${[...new Set(differs.flat())].concat(active.length > 1 ? `saved ${active.length} times` : []).join(', ')})`);
  });
  return out;
}

/** Prints what compare() found. → the exit code */
function tell({ people, rows, found, list, print }) {
  print(`${list}: ${people.length} people. The table: ${rows.length} rows, ${rows.filter((r) => r.is_active).length} active.`);
  Object.entries({ present: 'present', notActive: 'not active', different: 'different', missing: 'missing' })
    .forEach(([key, label]) => print(`  ${label.padEnd(11)}${String(found[key].length).padStart(3)}${found[key].length ? `  ${found[key].join(', ')}` : ''}`));
  return found.present.length === people.length ? 0 : 1;
}

/**
 * Four characters: enough to see a difference (one in 65536 stays unseen), too few to say which text it was.
 * The id and the field are in it, so two people in one place do not look alike.
 */
const DIGEST = 4;
const digest = (salt, id, field, value) => crypto.createHash('sha256').update(JSON.stringify([salt, plain(id), field, plain(value)])).digest('hex').slice(0, DIGEST);

/** On the Mac: the list as the words of a task, without a readable name or address. One word, because each costs signs of the limit. */
function wordsFor(people, salt = crypto.randomBytes(8).toString('hex')) {
  return [salt, people.map((p) => `${encodeURIComponent(p.employeeId)}:${FIELDS.map((f) => digest(salt, p.employeeId, f, p[f])).join('')}`).join(',')];
}

const SALT = /^[0-9a-f]{16}$/;
const PERSON = new RegExp(`^([\\w.!~*'()%-]+):([0-9a-f]{${FIELDS.length * DIGEST}})$`);
/** Those words again → { salt, people }, or null. */
function peopleOf([salt, list, ...more]) {
  const parts = String(list).split(',').map((w) => PERSON.exec(w));
  if (more.length || !SALT.test(salt) || !parts.every(Boolean)) return null;
  try {
    return { salt, people: parts.map(([, id, all]) => ({ employeeId: decodeURIComponent(id), ...Object.fromEntries(FIELDS.map((f, i) => [f, all.slice(i * DIGEST, (i + 1) * DIGEST)])) })) };
  } catch { return null; }
}

async function staffList(client, { salt, people }, print) {
  const rows = await readRows(client);
  const found = compare(people, rows, (saved, person, field) => digest(salt, person.employeeId, field, saved) === person[field]);
  return tell({ people, rows, found, list: 'The old list', print });
}

// ── The reports ─────────────────────────────────────────────────────────────────
/** What services/assessmentReportService.js can make a report of (COMPOSE). Any other fails at every try. */
const REPORTS = ['big_five', 'dass21', 'kalyana_raman'];
const MOST = 100;
/** The job takes every row with a due date once that has come, whatever else stands in it. Emptied: nothing to send. */
const WAITING = `select id::text as id, to_char(email_due_at at time zone 'Asia/Kolkata', 'YYYY-MM-DD HH24:MI') as due,
    email_due_at > now() as later, assessment = any($1) as known, cardinality(email_sent_to) > 0 as partly
  from public.assessment_submissions where email_due_at is not null order by email_due_at, id`;

async function reportsWaiting(client, _, print) {
  const [all, rows] = await reading(client, async () => [
    (await client.query('select count(*)::int as n from public.assessment_submissions')).rows[0].n,
    (await client.query(WAITING, [REPORTS])).rows,
  ]);
  const go = rows.filter((r) => r.known);
  print(`Assessment reports: ${all} in all, ${rows.length} with a due date.`);
  print(`  would go out                 ${go.length}${go.some((r) => r.later) ? `, ${go.filter((r) => r.later).length} of them only when their time comes` : ''}`);
  print(`  due, but would NOT go out    ${rows.length - go.length}${go.length < rows.length ? ': no report can be made of that kind of assessment' : ''}`);
  rows.slice(0, MOST).forEach((r) => print(`  ${r.id}  due ${r.due} IST${r.known ? '' : '  would NOT go out'}${r.known && r.partly ? '  goes only to addresses that do not have it yet' : ''}`));
  if (rows.length > MOST) print(`  and ${rows.length - MOST} more`);
  if (go.length) print('They go out once the jobs run, emails are on and ASSESSMENT_REPORT_EMAIL is set. Test submissions go out too.');
  return rows.length ? 1 : 0;
}

// ── The tied logins ─────────────────────────────────────────────────────────────
async function tiedLogins(client, _, print) {
  const sql = fs.readFileSync(path.join(__dirname, 'known-passwords', 'tied-logins.sql'), 'utf8');
  const { rows } = await reading(client, () => client.query(sql));
  print(`Therapists tied to a login of another role: ${rows.reduce((n, r) => n + r.therapists, 0)}`);
  rows.forEach((r) => print(`  ${r.role || 'no role'}: ${r.therapists}, of them with another email there: ${r.with_another_email}`));
  return 0;
}

const nothing = (words) => (words.length ? null : {});
const WORDS = { 'staff-list': [peopleOf, staffList], 'reports-waiting': [nothing, reportsWaiting], 'tied-logins': [nothing, tiedLogins] };

async function run(argv, { env = process.env, print = console.log, Client } = {}) {
  const [word, ...words] = argv.filter((a) => a !== '--allow-production');
  const [read, work] = (Object.hasOwn(WORDS, word || '') && WORDS[word]) || [];
  const given = read && read(words);
  // Not what was typed: it could be anything.
  const no = !read ? `the first word is one of ${Object.keys(WORDS).join(', ')}.` : !given ? `${word} was given words it does not take.` : refusal(env, argv.includes('--allow-production'));
  if (no) { print(`Refusing to run: ${no} Nothing done.`); return 2; }
  print(`Target: ${describeTarget(env.DATABASE_URL)}`);
  try {
    const code = await connected(env.DATABASE_URL, `koott-ask-${word}`, (client) => work(client, given, print), Client);
    print('Nothing was changed.');
    return code;
  } catch (err) {
    // The text of a database error can name a person or the database: its code is enough.
    print(`CANNOT TELL: the database could not be read (${err.code || err.name})`);
    return 2;
  }
}

module.exports = { run, refusal, connected, readRows, compare, tell, wordsFor, REPORTS };

if (require.main === module) run(process.argv.slice(2)).then((code) => { process.exitCode = code; });
