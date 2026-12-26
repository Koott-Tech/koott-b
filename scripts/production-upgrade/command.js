/**
 * What the four commands in this folder share: where they may run, and how (story 2.4).
 *
 * Each connects to DATABASE_URL as the role that owns the database (koott_owner, never a
 * superuser) and refuses what scripts/migrate.js refuses, by the same rules: production without
 * --allow-production, a production Supabase project while KOOTT_ENV says otherwise, a remote
 * database nothing names. Nothing here prints a user, a password or a row's content.
 */
const path = require('path');
const { describeTarget, refusals } = require('../migrate');
const { koottEnv } = require('../../config/env');
const { throughPg } = require('../../utils/databaseMark');

/** What shows that a database started as production's structure (upgrade.sql makes it). */
const MARKER = 'production_upgrade.state';
const isUpgraded = async (client) => (await client.query(`select to_regclass('${MARKER}') is not null as yes`)).rows[0].yes;

/** Runs work(client) for a command; answers its exit code. Words only on `out`. */
async function runCommand({ argv, flags = [], env, Client = require('pg').Client, out, name }, work) {
  const unknown = argv.find((a) => a !== '--allow-production' && !flags.includes(a));
  if (unknown) { out(`unknown argument ${unknown}`); return 1; }
  if (!env.DATABASE_URL) { out('DATABASE_URL is not set'); return 1; }
  out(`Target: ${describeTarget(env.DATABASE_URL)}`);
  const refused = refusals({ connectionString: env.DATABASE_URL, allowProduction: argv.includes('--allow-production'), source: env });
  if (refused.length) {
    refused.forEach((reason) => out(`Refusing: ${reason}`));
    return 1;
  }
  const client = new Client({ connectionString: env.DATABASE_URL, application_name: `koott-${name}` });
  client.on('error', () => {});
  try {
    await client.connect();
    return await work(client);
  } catch (err) {
    out(`Failed: ${err.message}`);
    return 1;
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * Before rebuild and upgrade: why this is not the database KOOTT_ENV means, or null. The database says itself
 * what it was made as (utils/databaseMark.js); on a server it must say so, because bootstrap-database.js wrote it.
 */
async function anotherDatabase(client, env) {
  const named = koottEnv(env);
  const is = await throughPg(client).mark();
  if (is === named || (!named && is !== 'production')) return null;
  if (is) return `this database says that it is ${is}, and KOOTT_ENV is ${named || 'not set'}`;
  return ['staging', 'production'].includes(named) ? `this database does not say that it is ${named}, so scripts/bootstrap-database.js did not make it` : null;
}

/** All of work or none of it: one transaction, which waits at most 5 seconds for a table. */
async function whole(client, work) {
  await client.query('begin');
  try {
    await client.query("set local lock_timeout = '5s'");
    await client.query("select set_config('search_path', 'public, extensions', true)");
    await client.query("select pg_advisory_xact_lock(hashtextextended('koott production upgrade', 0))");
    const answer = await work();
    await client.query('commit');
    return answer;
  } catch (err) {
    await client.query('rollback').catch(() => {});
    throw err;
  }
}

/** For `if (require.main === module)`: the same .env as migrate.js. */
function start(run) {
  require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env'), quiet: true });
  run({ argv: process.argv.slice(2), env: process.env, out: (line) => console.log(line) }).then((code) => process.exit(code));
}

module.exports = { runCommand, anotherDatabase, whole, start, isUpgraded, MARKER };
