#!/usr/bin/env node
/**
 * Gives koott_owner the two rights the copy needs on the new server (story 2.1). Run once by the
 * server's admin, after scripts/production-upgrade/upgrade.js and before `copy.js start`; safe to run again.
 *
 *   ADMIN_DATABASE_URL='postgresql://<admin>:<password>@<host>:5432/koott?sslmode=verify-full&sslrootcert=<file>' \
 *   node scripts/database-copy/rights.js [--database=koott] [--allow-production]
 *
 * The address names the database the copy goes into, not `postgres`. With --database that name takes the place of
 * the one in the address, so the address stored for bootstrap-database.js does for both (deploy/release/once.js).
 *
 *   pg_create_subscription                  to make the subscription
 *   production_upgrade.copy_applied_to()    to ask how far the copy has come (stuck.js). Postgres lets
 *                                           only a superuser ask that, and whoever is given it. The function runs as
 *                                           the admin, answers that one position, and nobody else may call it
 *
 * Nothing wider is given: not rds_superuser, and no right to move the position. The admin itself must
 * have both: pg_create_subscription with the option to give it on, and execute on
 * pg_replication_origin_progress(text, boolean). Not tried on a real RDS: this command says it when one is missing.
 * The function goes when the schema production_upgrade is dropped.
 */
const path = require('path');
const { Client: PgClient } = require('pg');
const { describeTarget, refusals } = require('../migrate');
const { NAME, safeError } = require('./sides');

const OWNER = 'koott_owner';
const GIVE = [
  `grant pg_create_subscription to ${OWNER}`,
  `create or replace function production_upgrade.copy_applied_to() returns pg_lsn language sql volatile security definer set search_path = pg_catalog, pg_temp
    as $$ select pg_catalog.pg_replication_origin_progress('pg_' || s.oid, false) from pg_catalog.pg_subscription s
      where s.subname = '${NAME}' and s.subdbid = (select d.oid from pg_catalog.pg_database d where d.datname = pg_catalog.current_database()) $$`,
  'revoke all on function production_upgrade.copy_applied_to() from public, anon, authenticated, service_role',
  `grant execute on function production_upgrade.copy_applied_to() to ${OWNER}`,
];

async function run({ argv, env, out, Client = PgClient }) {
  const NAMED = /^--database=([a-z_][a-z0-9_]{0,62})$/;
  const wrong = argv.find((a) => a !== '--allow-production' && !NAMED.test(a));
  if (wrong) { out(`unknown argument ${wrong}`); return 2; }
  let connectionString = env.ADMIN_DATABASE_URL;
  if (!connectionString) { out('Refusing: ADMIN_DATABASE_URL is not set'); return 2; }
  const refused = refusals({ connectionString, allowProduction: argv.includes('--allow-production'), source: { ...env, DATABASE_URL: connectionString } });
  if (refused.length) { refused.forEach((r) => out(`Refusing: ${r.replace(/DATABASE_URL/g, 'ADMIN_DATABASE_URL')}`)); return 2; }
  const named = argv.map((a) => NAMED.exec(a)?.[1]).find(Boolean);
  if (named) connectionString = Object.assign(new URL(connectionString), { pathname: `/${named}` }).toString(); // read above, so it is an address
  out(`New side: ${describeTarget(connectionString)}`);
  const client = new Client({ connectionString, application_name: 'koott-database-copy-rights', connectionTimeoutMillis: 10000 });
  client.on('error', () => {});
  try {
    await client.connect();
    const { rows: [is] } = await client.query("select to_regnamespace('production_upgrade') is not null as upgraded, has_function_privilege('pg_catalog.pg_replication_origin_progress(text, boolean)', 'execute') as may");
    if (!is.upgraded) { out('This database has no schema production_upgrade. First scripts/production-upgrade/upgrade.js, and the address must name that database. Nothing was changed.'); return 1; }
    if (!is.may) { out('This admin may not call pg_replication_origin_progress(text, boolean) itself, so it cannot give that on. Nothing was changed. Call the builder.'); return 1; }
    await client.query('begin');
    for (const sql of GIVE) await client.query(sql);
    await client.query('commit');
    out(`${OWNER} may now make the subscription, and ask how far the copy has come.`);
    return 0;
  } catch (err) {
    out(`Nothing was changed: ${safeError(err)}`);
    return 1;
  } finally { await client.end().catch(() => {}); }
}

module.exports = { run };

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env'), quiet: true });
  run({ argv: process.argv.slice(2), env: process.env, out: (line) => console.log(line) }).then((code) => process.exit(code));
}
