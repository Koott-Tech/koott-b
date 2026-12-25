#!/usr/bin/env node
/**
 * Gives an empty Postgres 17 what Supabase gives for free, so the migrations and PostgREST run
 * on it as they do on Supabase (story 1.2; AD-15, AD-16). Run once per database server by its
 * admin login, before scripts/migrate.js; safe to run again.
 *
 *   ADMIN_DATABASE_URL='postgresql://<admin>:<password>@<host>:5432/postgres?sslmode=verify-full&sslrootcert=<file>' \
 *   DB_OWNER_PASSWORD=… DB_AUTHENTICATOR_PASSWORD=… node scripts/bootstrap-database.js
 *
 * RDS for PostgreSQL 15 and later refuses a connection without TLS, here and in DATABASE_URL
 * afterwards. <file> is AWS's certificate bundle, which Node does not know by itself:
 * https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem. Leave both options out for a
 * server on this machine.
 *
 *   DB_NAME                    the database to make (default koott)
 *   DB_ICU_LOCALE              its sort order (default en-US, as local Supabase); `none` takes the
 *                              server's own
 *   --allow-production         needed for production, and only the user runs it there (AD-22)
 *
 * Before it connects it refuses what scripts/migrate.js refuses, by the same rules (its
 * refusals()), read against ADMIN_DATABASE_URL: production without --allow-production; a
 * production project while KOOTT_ENV says local, demo or staging; a remote database nothing
 * names; an address without a host or a user. So a real server needs KOOTT_ENV set. Once
 * connected it refuses a Supabase database, before it makes anything: Supabase has all this.
 *
 * THE SORT ORDER CANNOT BE CHANGED LATER: Postgres sets it when a database is created. A database
 * of this name with another one stops this script. So let this script make the database; on RDS,
 * do not give this name as the instance's initial database, which would get the server's order.
 *
 * It makes:
 *   anon, authenticated, service_role   no login; service_role passes row level security
 *   authenticator                       PostgREST's login: may only become one of those three
 *   koott_owner                         owns the database and runs the migrations; not a
 *                                       superuser, may not create roles or databases
 *   the database, the `extensions` schema with pgcrypto and uuid-ossp, Supabase's default grants
 *   on new tables, sequences and functions, and the settings that change an answer or a time limit
 *
 * The admin needs CREATEROLE and CREATEDB, as the RDS master user has, never superuser.
 *
 * service_role ON RDS: AWS describes the master user without BYPASSRLS, and Postgres 16 and later
 * let only a holder give it. So expect the note that this admin may not grant it.
 * scripts/migrate.js then gives service_role a policy on every table: the same rows, still no right
 * to change a table (being a member of the owner would give that). The stack on this Mac works that
 * way too, and prove.js asks every table on it.
 *
 * TO ANSWER ON A REAL RDS FIRST (story 10.1): AWS's pages do not say. In psql, as the master user:
 *   1. May it make a database that sorts by ICU?
 *        create database koott_try template template0 encoding 'UTF8' locale_provider icu icu_locale 'en-US';
 *        select datname, datlocprovider, datlocale from pg_database;   -- koott_try | i | en-US
 *      then `drop database koott_try;`. Refused? DB_ICU_LOCALE=none, and some lists sort differently.
 *   2. Does it hold BYPASSRLS after all? Either answer works; it only tells which path runs.
 *        select rolbypassrls from pg_roles where rolname = current_user;
 *
 * The comparison is with local Supabase. Epic 2 reads production's own order before the copy:
 *   select datlocprovider, datlocale, datcollate from pg_database where datname = current_database();
 *
 * Passwords are sent as SCRAM verifiers, so none reaches the server's log or pg_stat_statements,
 * and nothing here prints one. A password left unset keeps the role's present one; for a login that
 * is not there yet it stops the run before anything is made.
 *
 * It writes KOOTT_ENV into the database as what this database is (utils/databaseMark.js).
 */
const crypto = require('crypto');
const path = require('path');
const { refusals, describeTarget } = require('./migrate');
const { koottEnv } = require('../config/env');
const { markSql, markIn } = require('../utils/databaseMark');

const OWNER = 'koott_owner';
const API_ROLES = Object.freeze(['anon', 'authenticated', 'service_role']);
/** Default grants: pg_default_acl's letter for each kind of new object, and its name in SQL. */
const GRANTED = Object.freeze({ r: 'tables', S: 'sequences', f: 'functions' });
const NAME = /^[a-z_][a-z0-9_]{0,62}$/;

const literal = (s) => `'${String(s).replace(/'/g, "''")}'`;

/** The SCRAM-SHA-256 verifier Postgres stores for a password (printable ASCII only). */
function scramVerifier(password, salt = crypto.randomBytes(16), iterations = 4096) {
  if (!/^[\x21-\x7e]{16,}$/.test(password)) throw new Error('a database password must be 16 or more printable characters without spaces');
  const hmac = (key, text) => crypto.createHmac('sha256', key).update(text).digest();
  const salted = crypto.pbkdf2Sync(password, salt, iterations, 32, 'sha256');
  const stored = crypto.createHash('sha256').update(hmac(salted, 'Client Key')).digest('base64');
  return `SCRAM-SHA-256$${iterations}:${salt.toString('base64')}$${stored}:${hmac(salted, 'Server Key').toString('base64')}`;
}

const withDatabase = (url, name) => {
  const u = new URL(url);
  u.pathname = `/${name}`;
  return u.toString();
};

async function makeRoles(c, { ownerPassword, authenticatorPassword, out }) {
  const { rows } = await c.query('select rolname, rolbypassrls from pg_roles where rolname = any($1)', [[...API_ROLES, 'authenticator', OWNER]]);
  const have = new Map(rows.map((r) => [r.rolname, r]));
  // A login made without a password lets nobody in, and that shows only when the database API starts.
  const open = [['authenticator', authenticatorPassword, 'DB_AUTHENTICATOR_PASSWORD'], [OWNER, ownerPassword, 'DB_OWNER_PASSWORD']].filter(([role, password]) => !have.has(role) && !password);
  if (open.length) throw new Error(`${open.map(([, , name]) => name).join(' and ')} not set: ${open.map(([role]) => role).join(' and ')} would be made without a password. Nothing was made`);
  const make = async (name, attributes) => {
    if (have.has(name)) return;
    await c.query(`create role ${name} ${attributes}`);
    out(`made role ${name}`);
  };
  await make('anon', 'nologin');
  await make('authenticated', 'nologin');
  await make('service_role', 'nologin');
  await make('authenticator', 'login noinherit');
  await make(OWNER, 'login');

  // The admin made the owner; it acts for it below (its database, its default grants).
  await c.query(`grant ${OWNER} to current_user with inherit true, set true`);

  if (!(have.get('service_role') || {}).rolbypassrls) {
    try {
      await c.query('alter role service_role bypassrls');
    } catch (err) {
      if (err.code !== '42501') throw err;
      out('Note: this admin may not grant BYPASSRLS; scripts/migrate.js gives service_role a policy on each table instead');
    }
  }

  // PostgREST logs in as authenticator and becomes the role its token names, nothing else.
  await c.query(`grant ${API_ROLES.join(', ')} to authenticator with inherit false, set true`);

  if (authenticatorPassword) await c.query(`alter role authenticator password ${literal(scramVerifier(authenticatorPassword))}`);
  if (ownerPassword) await c.query(`alter role ${OWNER} password ${literal(scramVerifier(ownerPassword))}`);

  // Supabase's time limits. service_role has none of its own, so it keeps authenticator's.
  await c.query("alter role anon set statement_timeout = '3s'");
  await c.query("alter role authenticated set statement_timeout = '8s'");
  await c.query("alter role authenticator set statement_timeout = '8s'");
  await c.query("alter role authenticator set lock_timeout = '8s'");
  await c.query(`alter role ${OWNER} set search_path = "$user", public, extensions`);
}

async function makeDatabase(c, { name, icuLocale, out }) {
  const { rows } = await c.query('select datlocprovider, datlocale, datcollate from pg_database where datname = $1', [name]);
  if (!rows.length) {
    const locale = icuLocale ? ` locale_provider icu icu_locale ${literal(icuLocale)}` : '';
    await c.query(`create database ${name} owner ${OWNER} template template0 encoding 'UTF8'${locale}`);
    out(`made database ${name}`);
    return true;
  }
  if (icuLocale && (rows[0].datlocprovider !== 'i' || rows[0].datlocale !== icuLocale)) {
    throw new Error(`database ${name} exists and sorts by ${rows[0].datlocale || rows[0].datcollate}, not ICU ${icuLocale}. That cannot be changed: drop it if it is empty, or set DB_ICU_LOCALE=none to keep its order`);
  }
  await c.query(`alter database ${name} owner to ${OWNER}`);
  return false;
}

/**
 * The word that says what this database is (utils/databaseMark.js), so that no script fills or empties
 * production because of a wrong setting. A word that is there is never changed, and one that differs
 * from KOOTT_ENV stops the run. An older database with tables gets none by itself, except as
 * production: saying staging about it could be wrong.
 */
async function mark(c, { name, environment, isNew, out }) {
  const { rows: [row] } = await c.query("select shobj_description(oid, 'pg_database') as said, exists (select 1 from pg_class where relnamespace = 'public'::regnamespace and relkind in ('r', 'p')) as used from pg_database where datname = current_database()");
  const is = markIn(row?.said);
  if (is && environment && is !== environment) throw new Error(`database ${name} says that it is ${is}, and KOOTT_ENV is ${environment}`);
  if (is) return;
  if (!environment || (row?.used && !isNew && environment !== 'production')) {
    out(`Note: database ${name} does not say what it is${environment ? ', and it has tables already' : ', because KOOTT_ENV is not set'}. With real people in it, it counts as production`);
    return;
  }
  await c.query(markSql(name, environment));
  out(`database ${name} now says that it is ${environment}`);
}

/** Inside the new database, as its owner. In one transaction: stopped half-way, none of it is there. */
async function fillDatabase(c, { name, environment, isNew, out }) {
  await c.query('begin');
  await c.query(`set local role ${OWNER}`);
  // Supabase's values: UTC, and floats written with 15 digits.
  await mark(c, { name, environment, isNew, out });
  await c.query(`alter database ${name} set timezone = 'UTC'`);
  await c.query(`alter database ${name} set extra_float_digits = 0`);

  await c.query('create schema if not exists extensions');
  await c.query(`grant usage on schema extensions, public to ${API_ROLES.join(', ')}`);
  await c.query('create extension if not exists pgcrypto with schema extensions');
  await c.query('create extension if not exists "uuid-ossp" with schema extensions');

  // Each kind once only: migration 0046 later takes functions back from anon and authenticated.
  const { rows } = await c.query(
    "select defaclobjtype::text as kind from pg_default_acl where defaclrole = $1::regrole and defaclnamespace = 'public'::regnamespace", [OWNER],
  );
  const missing = Object.entries(GRANTED).filter(([kind]) => !rows.some((r) => r.kind === kind)).map(([, things]) => things);
  for (const things of missing) {
    await c.query(`alter default privileges in schema public grant all on ${things} to ${API_ROLES.join(', ')}`);
  }
  await c.query('commit');
  if (missing.length) out(`set the default grants on new ${missing.join(', ')}`);
}

/** Supabase has these roles, grants and extensions already, under its own rules. */
async function refuseSupabase(c) {
  const { rows } = await c.query("select 1 from pg_roles where rolname = 'supabase_admin'");
  if (rows.length) throw new Error('this is a Supabase database (it has the role supabase_admin). It needs no bootstrap, and nothing was changed');
}

/** One run. Returns the exit code; everything it touches is passed in, for the tests. */
async function run({ argv = [], env = {}, Client = require('pg').Client, out = (line) => console.log(line) } = {}) {
  const name = env.DB_NAME || 'koott';
  const icuLocale = env.DB_ICU_LOCALE || 'en-US';
  const unknown = argv.find((a) => a !== '--allow-production');
  if (unknown) { out(`unknown argument ${unknown}`); return 1; }
  if (!env.ADMIN_DATABASE_URL) { out('ADMIN_DATABASE_URL is not set'); return 1; }
  if (!NAME.test(name)) { out('DB_NAME must be a plain lower-case name'); return 1; }

  // migrate.js words them for its own setting.
  const named = (text) => text.replace(/\bDATABASE_URL/g, 'ADMIN_DATABASE_URL');
  out(named(`Target: ${describeTarget(env.ADMIN_DATABASE_URL)}, to make database ${name}`));
  const refused = refusals({
    connectionString: env.ADMIN_DATABASE_URL, allowProduction: argv.includes('--allow-production'), source: env,
  });
  if (refused.length) {
    refused.forEach((reason) => out(`Refusing: ${named(reason)}`));
    return 1;
  }

  const connect = async (connectionString) => {
    const c = new Client({ connectionString, application_name: 'koott-bootstrap' });
    await c.connect();
    return c;
  };
  let client;
  try {
    client = await connect(env.ADMIN_DATABASE_URL);
    await refuseSupabase(client);
    await makeRoles(client, {
      ownerPassword: env.DB_OWNER_PASSWORD,
      authenticatorPassword: env.DB_AUTHENTICATOR_PASSWORD,
      out,
    });
    const isNew = await makeDatabase(client, { name, icuLocale: icuLocale === 'none' ? null : icuLocale, out });
    await client.end();
    client = await connect(withDatabase(env.ADMIN_DATABASE_URL, name));
    await fillDatabase(client, { name, environment: koottEnv(env), isNew, out });
    out(`Database ${name} is ready for scripts/migrate.js as ${OWNER}.`);
    return 0;
  } catch (err) {
    out(`Failed: ${err.message}`);
    return 1;
  } finally {
    if (client) await client.end().catch(() => {});
  }
}

module.exports = { run, scramVerifier, OWNER, API_ROLES };

if (require.main === module) {
  // The same .env as migrate.js, so a KOOTT_ENV or production ref set there counts here too.
  require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });
  run({ argv: process.argv.slice(2), env: process.env }).then((code) => process.exit(code));
}
