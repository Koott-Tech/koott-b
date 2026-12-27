#!/usr/bin/env node
/**
 * The trial of the copy on the beta: one command of scripts/database-copy/copy.js INTO koott_next, while the beta's API,
 * jobs and database API stay on koott (story 10.1). Never in production.
 *
 *   node scripts/copy-trial/on-next.js status|start|fill-in|compare|history|remove|again [its words]
 *   node scripts/copy-trial/on-next.js migrate
 *
 * At Amazon: node deploy/release/task.js copy <command> --next --target staging. Before it, once: once.js make-next.
 * A run there can be given plain words only, never the address of a database, so the address is made in here: the
 * one in use with the name koott_next, for this one process.
 *
 * DATABASE_API_URL is left out for the same process. copy.js start asks the database API whether it reads the database that
 * is filled, because the site opens on that one (start.js, sameForTheSite). Here the site stays where it is.
 *
 * `migrate` is not of copy.js: a release brings a new migration into koott and koott_fresh, not into koott_next, and then
 * neither `again` nor make-next takes it. This applies the same files there, by scripts/migrate.js, with its rows or without.
 * Started by a person and never by a release, so nothing that fails here stops one. Not while the copy stands: a file that
 * changes rows would make both sides differ.
 *
 * It refuses unless KOOTT_ENV is staging, the database in use says that it is koott, and koott_next is there; and when
 * the old side is a known production project. Exit code: the one of copy.js or migrate.js; 2 when it refused or could not look.
 */
const path = require('path');
const settings = require('../../config/env');
const { problems, connect, leave, safeError, Say } = require('../database-copy/sides');
const { FIRST, NEXT, STEPS, named } = require('../database-copy/nextDatabase');

const COMMANDS = ['status', 'start', 'fill-in', 'compare', 'history', 'remove', 'again', 'migrate'];
const FIRST_LINE = `INTO ${NEXT}, the beta stays on ${FIRST}.`;

async function run({ argv, env, out, Client, copy = require('../database-copy/copy').run, migrate = STEPS.migrate }) {
  out(FIRST_LINE);
  const refuse = (why) => { out(`Refusing: ${why}. Nothing was changed.`); return 2; };
  if (settings.koottEnv(env) !== 'staging') return refuse('this is for the beta only, where KOOTT_ENV is staging');
  if (!COMMANDS.includes(argv[0])) return refuse(`say one of: ${COMMANDS.join(', ')}`);
  if (argv[0] === 'migrate' && argv.length > 1) return refuse('migrate takes no other word');
  const live = ['OLD_DATABASE_URL', 'COPY_LOGIN_URL', 'DATABASE_URL'].filter((name) => settings.productionRefIn(env[name]));
  if (live.length) return refuse(`${live.join(', ')} names a production project. The trial has an old side of its own`);
  const wrong = problems({ env, allowProduction: false, needs: ['DATABASE_URL'] });
  if (wrong.length) return refuse(wrong.join('; '));
  let client;
  try {
    client = await connect(env.DATABASE_URL, { Client });
    const { rows: [is] } = await client.query(`select current_database() as db, exists (select 1 from pg_database where datname = $1) as made,
      exists (select 1 from pg_subscription s join pg_database d on d.oid = s.subdbid where d.datname = $1) as copy`, [NEXT]);
    if (is.db !== FIRST) throw new Say(`the database in use says that it is ${is.db}, not ${FIRST}`);
    if (!is.made) throw new Say(`there is no ${NEXT} yet. First: node deploy/release/once.js make-next`);
    if (argv[0] === 'migrate' && is.copy) throw new Say(`the copy into ${NEXT} still stands. First: node deploy/release/task.js copy remove --next --target staging`);
  } catch (err) {
    if (err instanceof Say) return refuse(err.message);
    out(`Could not look, so nothing was begun: ${safeError(err)}`);
    return 2;
  } finally { if (client) await leave(client); }
  const { DATABASE_API_URL: left, ...rest } = env;
  const its = { env: { ...rest, DATABASE_URL: named(env.DATABASE_URL, NEXT) }, out, Client };
  if (argv[0] !== 'migrate') return copy({ argv, ...its });
  const code = await migrate({ argv: ['--after-upgrade', '--only', NEXT], ...its });
  out(code ? `${NEXT} does NOT have every migration. ${FIRST} was not touched, and releases go on. When the cause is put right, run this again.`
    : `${NEXT} has every migration of this release. Now: node deploy/release/task.js copy again --next --target staging`);
  return code;
}

module.exports = { run, COMMANDS, FIRST_LINE };

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env'), quiet: true });
  run({ argv: process.argv.slice(2), env: process.env, out: (line) => console.log(line) }).then((code) => process.exit(code));
}
