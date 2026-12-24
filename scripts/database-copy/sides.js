/**
 * The two databases of the copy (story 2.1), where its commands may run, and the names it uses.
 *
 * Postgres itself copies: a publication and a slot in the old database, a subscription in the new
 * one. A login only for the copy joins them. All four have one name, NAME.
 *
 * Settings, read from the environment or .env, as scripts/migrate.js does:
 *   OLD_DATABASE_URL   the old database, as the login that owns its tables (`postgres` on Supabase).
 *                      The direct address of the database: the copy cannot go through a pooler
 *   DATABASE_URL       the new database, as koott_owner
 *   COPY_LOGIN_URL     the old database as the NEW database's server reaches it, with the copy's
 *                      own login, koott_copy, and the password start gives it. A hosted database
 *                      needs ?sslmode=require (or verify-full) at the end
 *   COPY_LOG           where the new database's server log is: container:<name>, rds:<instance>
 *                      (through the aws command) or file:<path> (a log that was downloaded)
 *   FRESH_DATABASE_URL a database made by the migrations alone, for scripts/production-upgrade/check.js
 *
 * Every address is refused by the rules of scripts/migrate.js, before anything connects: production
 * without --allow-production, a production project while KOOTT_ENV says otherwise, a remote
 * database nothing names. Nothing here prints a user, a password or what a row says.
 */
const { Client: PgClient } = require('pg');
const { describeTarget, refusals } = require('../migrate');
const { copiedTables } = require('../production-upgrade/check');
const { NOT_COPIED } = require('../production-upgrade/answers');
const { loadProduction, readColumn } = require('../production-upgrade/structure');

const NAME = 'koott_copy';
const TABLES = Object.freeze(copiedTables().sort());
/** The columns production has in each copied table: { clients: ['id', …] }. The new system has more. */
const PRODUCTION_COLUMNS = Object.freeze(Object.fromEntries(loadProduction().tables.map((t) => [t.name, t.columns.map((c) => readColumn(c).name)])));
/** All of production's tables, copied or not. */
const PRODUCTION_TABLES = Object.freeze(Object.keys(PRODUCTION_COLUMNS));

/** The column that says which row it is: the primary key. */
const keyColumn = (table) => (table === 'therapist_sheets' ? 'psychologist_id' : 'id');

const q = (name) => `"${String(name).replace(/"/g, '""')}"`;
const literal = (text) => `'${String(text).replace(/'/g, "''")}'`;
const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** A refusal or a known failure: its message may be printed. Every other error is not (safeError). */
class Say extends Error {}

/** Why these settings may not be used, in words; [] when they may. */
function problems({ env, allowProduction, needs = ['OLD_DATABASE_URL', 'DATABASE_URL'] }) {
  const out = needs.filter((name) => !env[name]).map((name) => `${name} is not set`);
  for (const name of ['OLD_DATABASE_URL', 'DATABASE_URL', 'COPY_LOGIN_URL'].filter((n) => env[n])) {
    // migrate.js words its reasons for DATABASE_URL.
    refusals({ connectionString: env[name], allowProduction, source: { ...env, DATABASE_URL: env[name] } })
      .forEach((reason) => out.push(reason.replace(/\bDATABASE_URL/g, name)));
  }
  if (out.length) return [...new Set(out)];
  if (needs.includes('OLD_DATABASE_URL') && needs.includes('DATABASE_URL') && describeTarget(env.OLD_DATABASE_URL) === describeTarget(env.DATABASE_URL)) {
    out.push('OLD_DATABASE_URL and DATABASE_URL are the same database');
  }
  if (env.COPY_LOGIN_URL && needs.includes('COPY_LOGIN_URL')) {
    const { user, password, host, ssl } = login(env.COPY_LOGIN_URL);
    if (user !== NAME) out.push(`COPY_LOGIN_URL must use the login ${NAME}, which is only for the copy`);
    if (!/^[\x21-\x7e]{16,}$/.test(password)) out.push('COPY_LOGIN_URL needs a password of 16 or more printable characters without spaces');
    if (host.includes('.') && !/^127\./.test(host) && !['require', 'verify-ca', 'verify-full'].includes(ssl.sslmode)) {
      out.push('COPY_LOGIN_URL is a remote address without TLS. Add ?sslmode=require');
    }
  }
  return out;
}

/** COPY_LOGIN_URL in parts. */
function login(url) {
  const u = new URL(url);
  return {
    user: decodeURIComponent(u.username), password: decodeURIComponent(u.password),
    host: u.hostname.replace(/^\[|\]$/g, ''), port: u.port || '5432', dbname: decodeURIComponent(u.pathname.slice(1)),
    ssl: Object.fromEntries([...u.searchParams].filter(([k]) => ['sslmode', 'sslrootcert'].includes(k))),
  };
}

/**
 * What the new database connects to the old one with. row_security=off: a table that would hide
 * rows from this login is then an error, not an empty table.
 */
function connectionText(url) {
  const { ssl, ...parts } = login(url);
  return Object.entries({ ...parts, ...ssl, connect_timeout: '10', application_name: NAME, options: '-c row_security=off' })
    .map(([k, v]) => `${k}='${String(v).replace(/[\\']/g, '\\$&')}'`).join(' ');
}

/** OLD_DATABASE_URL with the copy's own login: from here, not from the new database's server. */
function oldAsCopy(env) {
  const { user, password } = login(env.COPY_LOGIN_URL);
  const u = new URL(env.OLD_DATABASE_URL);
  u.username = encodeURIComponent(user);
  u.password = encodeURIComponent(password);
  return u.toString();
}

/**
 * One connection. The settings make a value read as text the same on both sides.
 * Every query has a time limit, so a lost network never leaves a command hanging.
 */
async function connect(connectionString, { Client = PgClient, limitMs = 10 * 60 * 1000 } = {}) {
  const client = new Client({ connectionString, application_name: 'koott-database-copy', connectionTimeoutMillis: 10000, query_timeout: limitMs, keepAlive: true });
  client.on('error', () => {});
  await client.connect();
  await client.query("select set_config('TimeZone', 'UTC', false), set_config('DateStyle', 'ISO, MDY', false), set_config('IntervalStyle', 'postgres', false), set_config('extra_float_digits', '1', false), set_config('bytea_output', 'hex', false), set_config('row_security', 'off', false)");
  return client;
}

/**
 * An error in words that hold nothing of a row. Postgres puts values into its messages and details
 * ("Key (email)=(…)"), so only its code and the names of things are used.
 */
function safeError(err) {
  if (err instanceof Say) return err.message;
  if (err.code && /^[0-9A-Z]{5}$/.test(err.code) && err.severity) {
    const where = [err.table && `table ${err.table}`, err.column && `column ${err.column}`, err.constraint && `rule ${err.constraint}`].filter(Boolean).join(', ');
    return `Postgres refused it (code ${err.code}${where ? `, ${where}` : ''})${KNOWN[err.code] ? `: ${KNOWN[err.code]}` : ''}`;
  }
  if (err.code && /^E[A-Z_]+$/.test(err.code)) return `the database could not be reached (${err.code})`;
  if (/timeout|terminated|ended|closed|ECONN/i.test(err.message || '')) return 'the database could not be reached, or did not answer in time';
  return `an error this command does not know (${err.name}${err.code ? `, ${err.code}` : ''})`;
}
const KNOWN = {
  '28P01': 'the password is wrong', '28000': 'this login may not connect', 42501: 'this login may not do that',
  '55P03': 'other work holds a table it needs. Run it again', '40P01': 'it and other work waited for each other. Run it again',
  '3D000': 'there is no such database', 23503: 'a row points at one that is not there', '57P03': 'the database is starting or stopping',
  53400: 'a limit of the server is reached', 53300: 'the server has no connection left',
};

module.exports = {
  NAME, TABLES, PRODUCTION_COLUMNS, PRODUCTION_TABLES, NOT_COPIED, keyColumn, Say, q, literal, pause, problems, login, connectionText, oldAsCopy, connect, safeError,
};
