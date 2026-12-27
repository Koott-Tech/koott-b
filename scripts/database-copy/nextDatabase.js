#!/usr/bin/env node
/**
 * Makes the database for another try after a return to the old system (story 2.3): koott_next, on the same server.
 * `koott` keeps what only the new system had, and is neither filled nor opened again (ANSWERS.md, 18). It is only read here.
 *
 *   ADMIN_DATABASE_URL=… DATABASE_URL=… node scripts/database-copy/nextDatabase.js [--allow-production]
 *
 * At Amazon: node deploy/release/once.js make-next --target <env> --commit <commit> [--allow-production]. What a person
 * does before and after it: infra/README.md, "Another try after a return".
 *
 * DATABASE_URL is the database in use, as koott_owner. Nobody gives the address of the new one: it is that one with the
 * name koott_next, so no stored word can point these steps at a database with people in it. The steps are those of the
 * first time, by the same scripts: bootstrap, rebuild, upgrade, rights, migrate, check with koott_fresh beside it. Then both
 * doors are shut (scripts/switch/doors.js): without that row the jobs would write to the copied clients at once.
 *
 * It asks the databases themselves and refuses, before anything is made:
 *   - unless the one in use is `koott`. So there is one more try and no third: that needs another name, in code
 *   - while the site is open on it, or anything of the earlier copy or its way back still stands on this server
 *   - when koott_next holds a row of a copied table that no migration wrote
 * Safe to run again: what is done stays, and later migrations are added. Exit code 0: ready; 1: not.
 */
const path = require('path');
const { NAME, BACK, TABLES, Say, q, problems, connect, leave, safeError } = require('./sides');
const { opening, noted } = require('./notes');
const { gate } = require('./writes');
const { isUpgraded } = require('../production-upgrade/command');

const [FIRST, NEXT, FRESH] = ['koott', 'koott_next', 'koott_fresh'];
const STEPS = {
  bootstrap: (o) => require('../bootstrap-database').run(o),
  rebuild: (o) => require('../production-upgrade/rebuild').run(o),
  upgrade: (o) => require('../production-upgrade/upgrade').run(o),
  rights: (o) => require('./rights').run(o),
  migrate: (o) => require('../migrate').run({ ...o, connectionString: o.env.DATABASE_URL, source: o.env }),
  doors: (o) => require('../switch/doors').run(o),
  check: (o) => require('../production-upgrade/check').run(o),
};
const named = (address, name) => Object.assign(new URL(address), { pathname: `/${name}` }).toString();

/** Subscriptions and slots are the whole server's, so those of another database show here too. */
const LEFT = `select current_database() as db, exists (select 1 from pg_database where datname = '${NEXT}') as made,
  exists (select 1 from pg_subscription where subname = '${NAME}') as copy, exists (select 1 from pg_replication_slots where slot_name = '${BACK}') as feed`;

/** Refuses unless another try may begin; answers whether koott_next is there already. */
async function mayBegin(client) {
  const { rows: [is] } = await client.query(LEFT);
  if (is.db === NEXT) throw new Say(`${NEXT} is the database in use, so it is not made again. A third try needs a third name, which no command here has. Call the builder`);
  if (is.db !== FIRST) throw new Say(`the database in use says that it is ${is.db}, not ${FIRST}`);
  const [notes, opened] = [await noted(client), await opening(client)];
  if (opened && !notes.returned) throw new Say(`the site was opened on ${FIRST}, and no way back to the old system ended there since (node scripts/database-copy/back.js end --going-back). What it took is in there, and a release would put an empty database in its place. ANSWERS.md, 18`);
  // The note goes when copy.js open lets the site in again. Open all the same: then this one is in use, whatever is noted.
  if (opened && (await gate(client)).off.length) throw new Say(`the site is open on ${FIRST}: its tables take writes. After a return copy.js close has ended there. ANSWERS.md, 18`);
  if (is.feed || notes.back_marked) throw new Say(`the way back of the earlier try still stands. First: node scripts/database-copy/back.js end${opened ? ' --going-back' : ''}. ANSWERS.md, 18`);
  if (is.copy) throw new Say('the earlier copy still stands, and once another database is in use no command takes it away. First: node scripts/database-copy/copy.js remove. ANSWERS.md, 18');
  return is.made;
}

/** Migration 0027 adds this row and 0067 takes it out: a run that ended between them leaves it, and the next one goes on. */
const OURS = { expense_categories: "where name is distinct from 'Razorpay fees'" };

/** What koott_next has: { upgraded, tables }. Refuses one with rows, whoever wrote them. */
async function lookAt(client) {
  const { rows: [{ db }] } = await client.query('select current_database() as db');
  if (db !== NEXT) throw new Say(`the address of ${NEXT} leads to ${db}`);
  const { rows } = await client.query("select relname::text as t from pg_class where relnamespace = 'public'::regnamespace and relkind in ('r', 'p')");
  for (const { t } of rows.filter((r) => TABLES.includes(r.t))) {
    if ((await client.query(`select 1 from public.${q(t)} ${OURS[t] || ''} limit 1`)).rowCount) throw new Say(`${NEXT} already holds rows, such as in ${t}. It is left as it is. On the beta, when only a new migration is missing: node deploy/release/task.js copy migrate --next --target staging. Else call the builder`);
  }
  return { upgraded: await isUpgraded(client), tables: rows.length };
}

async function run({ argv, env, out, Client, steps = STEPS }) {
  const wrong = argv.find((a) => a !== '--allow-production');
  if (wrong) { out(`unknown argument ${wrong}`); return 1; }
  const refused = problems({ env, allowProduction: argv.length > 0, needs: ['ADMIN_DATABASE_URL', 'DATABASE_URL'] });
  if (refused.length) { refused.forEach((r) => out(`Refusing: ${r}`)); return 1; }
  const next = named(env.DATABASE_URL, NEXT);
  const ask = async (address, work) => { const c = await connect(address, { Client }); try { return await work(c); } finally { await leave(c); } };
  const step = async (name, words = [], more = {}) => {
    out(`${NEXT}, ${name}:`);
    if (await steps[name]({ argv: [...words, ...argv], env: { ...env, DATABASE_URL: next, ...more }, out, Client })) throw new Say(`${name} did not end well. ${FIRST} was not touched. When that is put right, run this again`);
  };
  try {
    if (await ask(env.DATABASE_URL, mayBegin)) await ask(next, lookAt); // before anything is changed
    await step('bootstrap', [], { DB_NAME: NEXT });
    const is = await ask(next, lookAt);
    if (!is.upgraded && !is.tables) await step('rebuild');
    if (!is.upgraded) await step('upgrade');
    await step('rights', [`--database=${NEXT}`]);
    await step('migrate', ['--after-upgrade', '--only', NEXT]);
    for (const door of ['jobs', 'bookings']) await step('doors', [door, 'shut']);
    await step('check', [], { FRESH_DATABASE_URL: named(env.DATABASE_URL, FRESH) });
    out(`${NEXT} is ready: production's structure, no row, both doors shut. ${FIRST} is still the database in use. What comes now: infra/README.md, "Another try after a return".`);
    return 0;
  } catch (err) {
    out(`NOT ready: ${safeError(err)}`);
    return 1;
  }
}

module.exports = { run, STEPS, FIRST, NEXT, named };

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env'), quiet: true });
  run({ argv: process.argv.slice(2), env: process.env, out: (line) => console.log(line) }).then((code) => process.exit(code));
}
