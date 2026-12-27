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
 * Of a database at Amazon, which this Mac does not reach: node deploy/release/task.js staff-list. Both use
 * the reading and comparing of ask-database.js.
 *
 * Exit codes: 0 everyone is present; 1 somebody is not, or differs; 2 it cannot tell.
 */
const path = require('path');
const { describeTarget } = require('./migrate');
const { refusal, connected, compare, readRows, tell } = require('./ask-database');
const { readList, KOOTT_B_FILE } = require('./staff-list/oldList');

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
  try {
    const args = parseArgs(argv);
    const no = refusal(env, args.allowProduction);
    if (no) { print(`Refusing to run: ${no} Nothing done.`); return 2; }
    const { people, commit } = readList({ repo: args.repo, file: KOOTT_B_FILE, commit: args.commit });
    step = 'read the table';
    print(`Target: ${describeTarget(env.DATABASE_URL)}`);
    const rows = await connected(env.DATABASE_URL, 'koott-check-staff-list', readRows);
    const code = tell({ people, rows, found: compare(people, rows), list: `The old list at ${commit.slice(0, 7)}`, print });
    print('Nothing was changed.');
    return code;
  } catch (err) {
    // The text of a database error can name a person or the database: its code is enough.
    print(`CANNOT TELL: ${step === 'read the table' ? `could not ${step} (${err.code || err.name})` : err.message}`);
    return 2;
  }
}

module.exports = { run, compare, readRows };

if (require.main === module) run(process.argv.slice(2)).then((code) => { process.exitCode = code; });
