/**
 * The two databases of the copy (story 2.1), where its commands may run, and the names it uses.
 *
 * Postgres itself copies: a publication and a slot in the old database, a subscription in the new
 * one. A login only for the copy joins them. All four have one name, NAME.
 *
 * Settings, read from the environment or .env, as scripts/migrate.js does:
 *   OLD_DATABASE_URL   the old database, as the login that owns its tables (`postgres` on Supabase).
 *                      Its direct address, or, where only IPv4 is there, Supabase's session pooler:
 *                      postgres.<project>@….pooler.supabase.com:5432. Never the transaction pooler (port
 *                      6543), which gives each query another session. How it must end: see TLS below
 *   DATABASE_URL       the new database, as koott_owner
 *   COPY_LOGIN_URL     the old database as the NEW database's server reaches it, with the copy's
 *                      own login, koott_copy, and the password start gives it. Always the direct
 *                      address: Postgres cannot copy through a pooler, of either kind. A hosted
 *                      database needs ?sslmode=require (or verify-full) at the end
 *   BACK_LOGIN_URL     only for the return feed (back.js): the NEW database with the login koott_back, which
 *                      backRights.js makes. On this Mac as the OLD one's server reaches it; for hosted
 *                      databases the address of DATABASE_URL, because only our own sender uses it there
 *   SENDER_LOGIN_URL   only for the return feed between hosted databases: the OLD database with the login
 *                      koott_sender, which senderLogin.js makes and sender.js writes with. Host, port and end as in
 *                      OLD_DATABASE_URL; behind the session pooler the login is koott_sender.<project>
 *   COPY_LOG           not needed: stuck.js finds out where and why the copy stopped. Where the new
 *                      database's server log can be read, status looks there when it found nothing:
 *                      container:<name>, rds:<instance> (through the aws command, which koott-b's
 *                      image does not have) or file:<path> (a log that was downloaded)
 *   FRESH_DATABASE_URL a database made by the migrations alone, for scripts/production-upgrade/check.js
 *
 * TLS. Postgres reads COPY_LOGIN_URL, and to it `require` means encrypted, whoever answers. Node reads
 * the others (here, in scripts/migrate.js and scripts/production-upgrade), and to its pg package
 * `require` also means: with a certificate this machine knows. Supabase's comes from an authority of its
 * own, so OLD_DATABASE_URL must end in
 *   ?sslmode=verify-full&sslrootcert=<file>    that authority's certificate, from Supabase's dashboard
 * Without the file only ?sslmode=require&uselibpqcompat=true connects: encrypted, but nobody checks who
 * answers, and the login that owns the live database is sent there. Without sslmode nothing is encrypted.
 *
 * Every address is refused by the rules of scripts/migrate.js, before anything connects: production
 * without --allow-production, a production project while KOOTT_ENV says otherwise, a remote
 * database nothing names. Nothing here prints a user, a password or what a row says.
 */
const { Client: PgClient } = require('pg');
const settings = require('../../config/env');
const { describeTarget, refusals } = require('../migrate');
const { copiedTables } = require('../production-upgrade/check');
const { NOT_COPIED } = require('../production-upgrade/answers');
const { loadProduction, readColumn } = require('../production-upgrade/structure');

const NAME = 'koott_copy';
/** The return feed, new to old (story 2.3, back.js): its publication, slot, subscription and login. */
const BACK = 'koott_back';
/** The login on the OLD side with which our own sender writes (senderLogin.js). */
const SENDER = 'koott_sender';
const LOGINS = Object.freeze({ COPY_LOGIN_URL: NAME, BACK_LOGIN_URL: BACK });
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

const STRONG = /^[\x21-\x7e]{16,}$/;
const WEAK = 'needs a password of 16 or more printable characters without spaces';
/** Why these settings may not be used, in words; [] when they may. */
function problems({ env, allowProduction, needs = ['OLD_DATABASE_URL', 'DATABASE_URL'] }) {
  const out = needs.filter((name) => !env[name]).map((name) => `${name} is not set`);
  for (const name of ['OLD_DATABASE_URL', 'DATABASE_URL', 'SENDER_LOGIN_URL', ...Object.keys(LOGINS)].filter((n) => env[n] && (!['BACK_LOGIN_URL', 'SENDER_LOGIN_URL'].includes(n) || needs.includes(n)))) {
    // migrate.js words its reasons for DATABASE_URL.
    refusals({ connectionString: env[name], allowProduction, source: { ...env, DATABASE_URL: env[name] } })
      .forEach((reason) => out.push(reason.replace(/\bDATABASE_URL/g, name)));
  }
  if (out.length) return [...new Set(out)];
  const remote = (host) => host.includes('.') && !/^127\./.test(host);
  const toOld = ['OLD_DATABASE_URL', 'SENDER_LOGIN_URL'].filter((n) => needs.includes(n));
  for (const name of [...toOld, ...Object.keys(LOGINS)].filter((n) => needs.includes(n) && env[n])) {
    if (login(env[name]).port === '6543') out.push(`${name} is a transaction pooler (port 6543), which gives each query another session. Use the ${name in LOGINS ? 'direct address' : 'direct address or the session pooler'}, port 5432`);
  }
  for (const name of toOld) {
    const { host, ssl } = login(env[name]);
    if (remote(host) && ['', 'disable'].includes(ssl.sslmode || '')) out.push(`${name} is a remote address without TLS. End it in ?sslmode=verify-full&sslrootcert=<file>, as scripts/database-copy/sides.js says`);
    if (needs.includes('DATABASE_URL') && describeTarget(env[name]) === describeTarget(env.DATABASE_URL)) out.push(`${name} and DATABASE_URL are the same database`);
  }
  if (needs.includes('SENDER_LOGIN_URL')) {
    const { user, password } = login(env.SENDER_LOGIN_URL);
    if (user.replace(/\.[^.]+$/, '') !== SENDER) out.push(`SENDER_LOGIN_URL must use the login ${SENDER}, which is only for the sender (behind the pooler ${SENDER}.<project>)`);
    if (!STRONG.test(password)) out.push(`SENDER_LOGIN_URL ${WEAK}`);
  }
  for (const [name, own] of Object.entries(LOGINS).filter(([n]) => env[n] && needs.includes(n))) {
    const { user, password, host, ssl } = login(env[name]);
    if (user !== own) out.push(`${name} must use the login ${own}, which is only for the copy`);
    if (!STRONG.test(password)) out.push(`${name} ${WEAK}`);
    if (/\.pooler\./.test(host)) out.push(`${name} is a pooler. Postgres copies only from the direct address of the database`);
    if (remote(host) && !['require', 'verify-ca', 'verify-full'].includes(ssl.sslmode)) {
      out.push(`${name} is a remote address without TLS. Add ?sslmode=require`);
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
function connectionText(url, name = NAME) {
  const { ssl, ...parts } = login(url);
  return Object.entries({ ...parts, ...ssl, connect_timeout: '10', application_name: name, options: '-c row_security=off' })
    .map(([k, v]) => `${k}='${String(v).replace(/[\\']/g, '\\$&')}'`).join(' ');
}

/**
 * OLD_DATABASE_URL with the copy's own login: from here, not from the new database's server. A pooler
 * knows the project by the end of the login's name: postgres.<project> becomes koott_copy.<project>.
 */
function oldAsCopy(env) {
  const { user, password } = login(env.COPY_LOGIN_URL);
  const u = new URL(env.OLD_DATABASE_URL);
  const [, project = ''] = /(\.[^.]+)$/.exec(decodeURIComponent(u.username)) || [];
  u.username = encodeURIComponent(user + project);
  u.password = encodeURIComponent(password);
  return u.toString();
}

/**
 * The settings among `names` that do not stay on this machine, by the rule scripts/migrate.js has for
 * KOOTT_ENV=local: this machine, or a container LOCAL_SERVICE_HOSTS names. Under any other KOOTT_ENV all of
 * them count, because 127.0.0.1 can be a tunnel.
 */
function hosted(env, names) {
  const elsewhere = settings.koottEnv(env) !== null && settings.koottEnv(env) !== 'local';
  return names.filter((n) => env[n] && (elsewhere || !settings.isLocalStack(env[n], env)));
}

/** With these a value has one text, whoever asks; and rows a login may not see are an error, not left out. */
const SAME_TEXT = { TimeZone: 'UTC', DateStyle: 'ISO, MDY', IntervalStyle: 'postgres', extra_float_digits: '1', bytea_output: 'hex', row_security: 'off' };
/** `local`: for this transaction only. */
const asText = (local, more = {}) => `select ${Object.entries({ ...SAME_TEXT, ...more }).map(([k, v]) => `set_config('${k}', '${v}', ${local})`).join(', ')}`;

/**
 * One connection. The settings make a value read as text the same on both sides.
 * Every query has a time limit, so a lost network never leaves a command hanging.
 */
async function connect(connectionString, { Client = PgClient, limitMs = 10 * 60 * 1000 } = {}) {
  const client = new Client({ connectionString, application_name: 'koott-database-copy', connectionTimeoutMillis: 10000, query_timeout: limitMs, keepAlive: true });
  client.on('error', () => {});
  await client.connect();
  await client.query(asText(false));
  return client;
}

/**
 * Ends a connection and leaves nothing set in it. Behind a pooler the session goes on for somebody else,
 * and one that may write on a closed old side (start.js, remove) must not.
 */
async function leave(client) {
  let timer;
  await Promise.race([client.query('discard all').catch(() => {}), new Promise((resolve) => { timer = setTimeout(resolve, 3000); })]);
  clearTimeout(timer);
  await client.end().catch(() => {});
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
  if (CERTIFICATE.has(err.code)) return `the server's certificate was not accepted (${err.code}). For Supabase the address must end in ?sslmode=verify-full&sslrootcert=<file>, as scripts/database-copy/sides.js says`;
  if (err.code && /^E[A-Z_]+$/.test(err.code)) return `the database could not be reached (${err.code})`;
  if (/timeout|terminated|ended|closed|not queryable|ECONN/i.test(err.message || '')) return 'the database could not be reached, or did not answer in time';
  return `an error this command does not know (${err.name}${err.code ? `, ${err.code}` : ''})`;
}
const CERTIFICATE = new Set(['SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'CERT_HAS_EXPIRED', 'ERR_TLS_CERT_ALTNAME_INVALID']);
const KNOWN = {
  '28P01': 'the password is wrong', '28000': 'this login may not connect', 42501: 'this login may not do that',
  '55P03': 'other work holds a table it needs. Run it again', '40P01': 'it and other work waited for each other. Run it again',
  '3D000': 'there is no such database', 23503: 'a row points at one that is not there', '57P03': 'the database is starting or stopping',
  25006: 'the database takes no writes now', 53400: 'a limit of the server is reached', 53300: 'the server has no connection left',
};

module.exports = {
  NAME, BACK, SENDER, TABLES, PRODUCTION_COLUMNS, PRODUCTION_TABLES, NOT_COPIED, keyColumn, Say, q, literal, pause, problems, hosted, login, connectionText, oldAsCopy, asText, connect, leave, safeError,
};
