#!/usr/bin/env node
/**
 * Are the people of the old staff list in the table finance_salary_employees of the copied database
 * (story 5.11)? The list used to be written into the code; it is read from git, into memory only.
 *
 *   DATABASE_URL='postgresql://...' KOOTT_ENV=local|staging|production node scripts/check-staff-list-saved.js
 *     --allow-production     needed with KOOTT_ENV=production; the user's own act (AD-22)
 *     --koott-b <folder>, --koott-b-commit <commit>   where the list is read from: this repo, the
 *                            last commit that holds it
 *
 * DATABASE_URL is given by hand: .env is not read, so it never looks at a database nobody named.
 * The database must not be a Supabase production project: this is for the new system's own.
 *
 * It prints the host and database it looks at, never the login, and how many people are present, not active, different or missing, with employee ids only,
 * never a name or an address. "Different" says in which fields; capital letters and spaces do not
 * count. It changes nothing: one read in a transaction that Postgres holds to reading. Finance staff
 * add a missing person on the Receipts page.
 *
 * Exit codes: 0 everyone is present; 1 somebody is not, or differs; 2 it cannot tell.
 */
const path = require('path');
const { Client } = require('pg');
const settings = require('../config/env');
const { refusals, describeTarget } = require('./migrate');
const { readList, KOOTT_B_FILE } = require('./staff-list/oldList');

const FIELDS = ['name', 'email', 'designation', 'location'];
const same = (a, b) => [a, b].map((v) => String(v ?? '').trim().replace(/\s+/g, ' ').toLowerCase()).reduce((x, y) => x === y);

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

/** { present, notActive, different, missing }: employee ids; different also says in which fields. */
function compare(people, rows) {
  const out = { present: [], notActive: [], different: [], missing: [] };
  people.forEach((person) => {
    const found = rows.filter((r) => same(r.employee_id, person.employeeId));
    const active = found.filter((r) => r.is_active);
    if (!found.length) { out.missing.push(person.employeeId); return; }
    if (!active.length) { out.notActive.push(person.employeeId); return; }
    const differs = active.map((r) => FIELDS.filter((f) => !same(r[f], person[f])));
    if (differs.length === 1 && !differs[0].length) out.present.push(person.employeeId);
    else out.different.push(`${person.employeeId} (${[...new Set(differs.flat())].concat(active.length > 1 ? `saved ${active.length} times` : []).join(', ')})`);
  });
  return out;
}

/** Every saved person, read in a transaction that cannot write. */
async function readRows(client) {
  await client.query('begin transaction read only');
  try {
    await client.query("set local statement_timeout = '30s'");
    // A login that may not see every row gets an error, not a shorter table.
    await client.query('set local row_security = off');
    return (await client.query('select employee_id, name, email, designation, location, is_active from public.finance_salary_employees')).rows;
  } finally {
    await client.query('rollback');
  }
}

function parseArgs(argv) {
  const args = { repo: path.join(__dirname, '..'), commit: null, allowProduction: false };
  for (let i = 0; i < argv.length; i += 1) {
    const name = { '--koott-b': 'repo', '--koott-b-commit': 'commit' }[argv[i]];
    if (argv[i] === '--allow-production') args.allowProduction = true;
    else if (name && argv[i + 1]) args[name] = argv[i += 1];
    else throw new Error(`unknown or incomplete argument ${argv[i]}`);
  }
  return args;
}

async function run(argv, { env = process.env, print = console.log } = {}) {
  let step = 'read the arguments';
  let client;
  try {
    const args = parseArgs(argv);
    const no = refusal(env, args.allowProduction);
    if (no) { print(`Refusing to run: ${no} Nothing done.`); return 2; }
    const { people, commit } = readList({ repo: args.repo, file: KOOTT_B_FILE, commit: args.commit });
    step = 'read the table';
    print(`Target: ${describeTarget(env.DATABASE_URL)}`);
    client = new Client({ connectionString: env.DATABASE_URL, application_name: 'koott-check-staff-list', connectionTimeoutMillis: 15000 });
    client.on('error', () => {});
    await client.connect();
    const rows = await readRows(client);
    const found = compare(people, rows);
    print(`The old list at ${commit.slice(0, 7)}: ${people.length} people. The table: ${rows.length} rows, ${rows.filter((r) => r.is_active).length} active.`);
    Object.entries({ present: 'present', notActive: 'not active', different: 'different', missing: 'missing' })
      .forEach(([key, label]) => print(`  ${label.padEnd(11)}${String(found[key].length).padStart(3)}${found[key].length ? `  ${found[key].join(', ')}` : ''}`));
    print('Nothing was changed.');
    return found.present.length === people.length ? 0 : 1;
  } catch (err) {
    // The text of a database error can name a person or the database: its code is enough.
    print(`CANNOT TELL: ${step === 'read the table' ? `could not ${step} (${err.code || err.name})` : err.message}`);
    return 2;
  } finally {
    if (client) await client.end().catch(() => {});
  }
}

module.exports = { run, compare, readRows };

if (require.main === module) run(process.argv.slice(2)).then((code) => { process.exitCode = code; });
