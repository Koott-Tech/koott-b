#!/usr/bin/env node
/**
 * The trial of the copy on the beta: one command of scripts/database-copy/copy.js INTO koott_next, while the beta's API,
 * jobs and database API stay on koott (story 10.1). Never in production.
 *
 *   node scripts/copy-trial/on-next.js status|start|fill-in|compare|history|remove|again [its words]
 *
 * At Amazon: node deploy/release/task.js copy <command> --next --target staging. Before it, once: once.js make-next.
 * A run there can be given plain words only, never the address of a database, so the address is made in here: the
 * one in use with the name koott_next, for this one process.
 *
 * DATABASE_API_URL is left out for the same process. copy.js start asks the database API whether it reads the database that
 * is filled, because the site opens on that one (start.js, sameForTheSite). Here the site stays where it is.
 *
 * It refuses unless KOOTT_ENV is staging, the database in use says that it is koott, and koott_next is there; and when
 * the old side is a known production project. Exit code: the one of copy.js; 2 when it refused or could not look.
 */
const path = require('path');
const settings = require('../../config/env');
const { problems, connect, leave, safeError, Say } = require('../database-copy/sides');
const { FIRST, NEXT, named } = require('../database-copy/nextDatabase');

const COMMANDS = ['status', 'start', 'fill-in', 'compare', 'history', 'remove', 'again'];
const FIRST_LINE = `INTO ${NEXT}, the beta stays on ${FIRST}.`;

async function run({ argv, env, out, Client, copy = require('../database-copy/copy').run }) {
  out(FIRST_LINE);
  const refuse = (why) => { out(`Refusing: ${why}. Nothing was changed.`); return 2; };
  if (settings.koottEnv(env) !== 'staging') return refuse('this is for the beta only, where KOOTT_ENV is staging');
  if (!COMMANDS.includes(argv[0])) return refuse(`say one of: ${COMMANDS.join(', ')}`);
  const live = ['OLD_DATABASE_URL', 'COPY_LOGIN_URL', 'DATABASE_URL'].filter((name) => settings.productionRefIn(env[name]));
  if (live.length) return refuse(`${live.join(', ')} names a production project. The trial has an old side of its own`);
  const wrong = problems({ env, allowProduction: false, needs: ['DATABASE_URL'] });
  if (wrong.length) return refuse(wrong.join('; '));
  let client;
  try {
    client = await connect(env.DATABASE_URL, { Client });
    const { rows: [is] } = await client.query('select current_database() as db, exists (select 1 from pg_database where datname = $1) as made', [NEXT]);
    if (is.db !== FIRST) throw new Say(`the database in use says that it is ${is.db}, not ${FIRST}`);
    if (!is.made) throw new Say(`there is no ${NEXT} yet. First: node deploy/release/once.js make-next`);
  } catch (err) {
    if (err instanceof Say) return refuse(err.message);
    out(`Could not look, so nothing was begun: ${safeError(err)}`);
    return 2;
  } finally { if (client) await leave(client); }
  const { DATABASE_API_URL: left, ...rest } = env;
  return copy({ argv, env: { ...rest, DATABASE_URL: named(env.DATABASE_URL, NEXT) }, out, Client });
}

module.exports = { run, COMMANDS, FIRST_LINE };

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env'), quiet: true });
  run({ argv: process.argv.slice(2), env: process.env, out: (line) => console.log(line) }).then((code) => process.exit(code));
}
