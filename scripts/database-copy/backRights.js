#!/usr/bin/env node
/**
 * Makes the login of the return feed on the new server (story 2.3). Run once by the server's admin
 * before `back.js mark`; safe to run again, also with another password.
 *
 *   ADMIN_DATABASE_URL='postgresql://<admin>:<password>@<host>:5432/koott?…' BACK_LOGIN_URL=… \
 *   node scripts/database-copy/backRights.js [--database=koott] [--away] [--allow-production]
 *
 * At Amazon, where the database lets in nobody from outside and only one role may read both addresses:
 *   node deploy/release/once.js back-rights       --target <env> --commit <commit> [--allow-production]
 *   node deploy/release/once.js back-rights-away  the same words, after `back.js end`
 *
 * The address names the new database, not `postgres`. With --database that name takes the place of the one in the
 * address, so the address stored for bootstrap-database.js does here too.
 *
 * koott_back may sign in and stream changes, and has no right on any table. Still, whoever may stream can
 * read every change of the whole server, so keep its password like the admin's. On this Mac the old server signs in
 * with it, between hosted databases our own sender (sender.js), from inside the new one's network. koott_owner may not
 * make logins, so back.js cannot do this. --away drops the login again, after `back.js end`.
 *
 * On RDS nobody may give REPLICATION: Amazon's own role rds_replication stands for it, and its admin may give that.
 */
const path = require('path');
const { Client: PgClient } = require('pg');
const { describeTarget, refusals } = require('../migrate');
const { scramVerifier } = require('../bootstrap-database');
const { BACK, q, literal, problems, login, safeError } = require('./sides');

async function run({ argv, env, out, Client = PgClient }) {
  const allowProduction = argv.includes('--allow-production');
  const away = argv.includes('--away');
  const NAMED = /^--database=([a-z_][a-z0-9_]{0,62})$/;
  const wrong = argv.find((a) => !['--allow-production', '--away'].includes(a) && !NAMED.test(a));
  if (wrong) { out(`unknown argument ${wrong}`); return 2; }
  let connectionString = env.ADMIN_DATABASE_URL;
  if (!connectionString) { out('Refusing: ADMIN_DATABASE_URL is not set'); return 2; }
  const refused = [
    ...refusals({ connectionString, allowProduction, source: { ...env, DATABASE_URL: connectionString } }).map((r) => r.replace(/DATABASE_URL/g, 'ADMIN_DATABASE_URL')),
    ...(away ? [] : problems({ env, allowProduction, needs: ['BACK_LOGIN_URL'] })),
  ];
  if (refused.length) { refused.forEach((r) => out(`Refusing: ${r}`)); return 2; }
  const named = argv.map((a) => NAMED.exec(a)?.[1]).find(Boolean);
  if (named) connectionString = Object.assign(new URL(connectionString), { pathname: `/${named}` }).toString(); // read above, so it is an address
  out(`New side: ${describeTarget(connectionString)}`);
  const client = new Client({ connectionString, application_name: 'koott-back-rights', connectionTimeoutMillis: 10000 });
  client.on('error', () => {});
  try {
    await client.connect();
    const { rows: [is] } = await client.query("select current_database() as db, exists (select 1 from pg_roles where rolname = $1) as there, exists (select 1 from pg_replication_slots where slot_name = $1) as slot, exists (select 1 from pg_roles where rolname = 'rds_replication') as rds", [BACK]);
    if (away) {
      if (is.slot) { out('The return feed still has its slot. First: node scripts/database-copy/back.js end. Nothing was changed.'); return 1; }
      if (is.there) {
        // Both or neither: the drop fails when the login holds something elsewhere.
        await client.query('begin');
        await client.query(`revoke all on database ${q(is.db)} from ${BACK}`);
        await client.query(`drop role ${BACK}`);
        await client.query('commit');
      }
      out(is.there ? `The login ${BACK} is gone.` : `There was no login ${BACK}. Nothing was changed.`);
      return 0;
    }
    await client.query('begin');
    // A verifier, not the password: neither the server's log nor its statistics can hold it.
    const word = literal(scramVerifier(login(env.BACK_LOGIN_URL).password));
    await client.query(is.there ? `alter role ${BACK} password ${word}` : `create role ${BACK} login${is.rds ? '' : ' replication'} connection limit 10 password ${word}`);
    if (is.rds) await client.query(`grant rds_replication to ${BACK}`);
    await client.query(`grant connect on database ${q(is.db)} to ${BACK}`);
    await client.query('commit');
    out(`The login ${BACK} is there. It may stream changes.`);
    return 0;
  } catch (err) {
    out(`Nothing was changed: ${safeError(err)}${err.code === '42501' ? '. The admin needs CREATEROLE, and REPLICATION itself (on RDS: rds_replication, with the right to give it)' : ''}`);
    return 1;
  } finally { await client.end().catch(() => {}); }
}

module.exports = { run };

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env'), quiet: true });
  run({ argv: process.argv.slice(2), env: process.env, out: (line) => console.log(line) }).then((code) => process.exit(code));
}
