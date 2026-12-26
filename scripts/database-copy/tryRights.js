#!/usr/bin/env node
/**
 * Asks a hosted TEST database whether the return feed's sender may switch off links and triggers there (story 2.3).
 * Without that there is no way back in the form of sender.js: a row may point at an account that is held back.
 *
 *   node scripts/database-copy/tryRights.js --try-on-test-database     tries, in this order, and answers each
 *   node scripts/database-copy/tryRights.js --clean                    takes away what a killed run left
 *
 *   1    a login of our own sets session_replication_role by itself
 *   2a   `postgres` gives it the right: grant set on parameter
 *   2b   `postgres` sets it for that login: alter role … set
 *   3    the sender signs in as `postgres`; and what then keeps everybody else from writing
 *
 * When 2b and 3 both work, 2b is the way: a login of our own that only the sender has, not `postgres`. It must then also
 * be allowed past the row rules of Supabase's tables (bypassrls), so that is asked too.
 *
 * "Works" is never taken from Postgres's word: a trigger and a link on tables of the test's own must stay silent,
 * and were seen to act just before. Refused: with Postgres's code (42501: may not).
 *
 * Best on a new, empty Supabase project. It needs no table and no preparation:
 *   1. Supabase: New project, region Mumbai, a password of letters and digits only.
 *   2. There, "Connect": the address of the session pooler (port 5432). Database settings: download the certificate.
 *   3. In koott-b's folder, in the Mac's Terminal (zsh); the password is asked for and stands in no history:
 *        read -rs "P?Password: "; KOOTT_ENV=demo OLD_DATABASE_URL="postgresql://postgres.<project>:$P@<host>:5432/postgres?sslmode=verify-full&sslrootcert=<file>" node scripts/database-copy/tryRights.js --try-on-test-database; unset P
 *   4. The line "Answer:" is the answer, and the last line must say "nothing stays".
 *   5. Take it all away: Supabase, the project's general settings, Delete project; and delete the certificate's file.
 *
 * It refuses every production Supabase project, KOOTT_ENV=production, a database that says it is something else than
 * KOOTT_ENV, and one that says nothing and is not empty. Such a test database is given its word once, with its address
 * in DATABASE_URL: KOOTT_ENV=demo node scripts/beta/mark.js demo
 *
 * A pooler may hand on a session that began earlier, and `alter role … set` counts only for later ones. So each answer
 * is taken in a session that began after the change; when none can be had: COULD NOT BE TOLD.
 *
 * What is written: tables only inside transactions that are rolled back. One thing must be really there for a moment,
 * the login koott_try: it owns nothing, may read nothing, has a password nobody is told and is dead after 10
 * minutes. It is taken away at the end, also after an error, Ctrl-C or TERM, and looked for again. After a kill or a
 * lost network it is all that can stay; --clean, or the next run, takes it away. By hand, as `postgres`:
 *   revoke set on parameter session_replication_role from koott_try; drop role koott_try;
 *
 * Exit codes: 0 one of them works; 1 none does, or something could not be told or stayed; 2 it may not run here.
 * Printed: names and codes. Never a password.
 */
const path = require('path');
const crypto = require('crypto');
const { Client: PgClient } = require('pg');
const { describeTarget } = require('../migrate');
const { scramVerifier } = require('../bootstrap-database');
const { koottEnv } = require('../../config/env');
const { throughPg } = require('../../utils/databaseMark');
const { Say, problems, pause, login, connect, leave, safeError } = require('./sides');

const TRY = 'koott_try';
const OURS = 'made by scripts/database-copy/tryRights.js'; // the login says so itself: another one of that name is never touched
const WORD = '--try-on-test-database';
const SETTING = 'session_replication_role';
/** As the sender makes its session (backSend.js). */
const SESSION = `set ${SETTING} = replica`;
/** Whom the old system's API (PostgREST, with the service key) writes as. */
const API = ['anon', 'authenticated', 'service_role'];
const WHERE = 'OLD_DATABASE_URL';

const one = async (client, sql, values) => (await client.query(sql, values)).rows[0];

/** Two tables of this session only, a link between them, and a trigger that writes 1 into `seen`. */
const TABLES = `create temp table koott_try_parent (id int primary key) on commit drop;
  create temp table koott_try_child (id int primary key, parent int references koott_try_parent (id), seen int not null default 0) on commit drop;
  create function pg_temp.koott_try_seen() returns trigger language plpgsql as $f$ begin new.seen := 1; return new; end $f$;
  create trigger koott_try_seen before insert on koott_try_child for each row execute function pg_temp.koott_try_seen()`;

/** Do they act in this session? { trigger, link }, both true or false. Everything is rolled back. */
async function act(client) {
  await client.query('begin read write');
  try {
    await client.query(TABLES);
    const { seen } = await one(client, 'insert into koott_try_child (id) values (1) returning seen');
    await client.query('savepoint link');
    const link = await client.query('insert into koott_try_child (id, parent) values (2, 99)').then(() => false, (err) => { if (err.code === '23503') return true; throw err; });
    return { trigger: seen === 1, link };
  } finally { await client.query('rollback').catch(() => {}); }
}
/** { works } or { code, why } for a session that was made as `ready` makes it. */
async function silent(client, ready = () => client.query(SESSION)) {
  try { await ready(); } catch (err) { if (err.code === '42501') return { code: err.code, why: 'it may not set it' }; throw err; }
  const is = await act(client);
  if (!is.trigger && !is.link) return { works: true };
  return { code: 'no error', why: `accepted, and without effect: ${[is.trigger && 'the trigger', is.link && 'the link'].filter(Boolean).join(' and ')} still acts` };
}

const endItself = (client) => client.query('select pg_terminate_backend(pg_backend_pid())').catch(() => {});
/**
 * Did this session begin after `moment`? Asked in itself. An older one was kept by a pooler: the login ends it, so that
 * the pooler has to make another.
 */
async function begunAfter(client, moment) {
  const { late } = await one(client, 'select backend_start > $1::timestamptz as late from pg_stat_activity where pid = pg_backend_pid()', [moment]);
  if (!late) await endItself(client);
  return late;
}
const OLD_SESSION = { unknown: true, why: 'the pooler gave only sessions that began before the change. Run it again with the direct address of the database' };

/** Takes the login of an earlier or this run away, and looks again. */
async function clean(admin) {
  const there = () => one(admin, "select shobj_description(oid, 'pg_authid') as said from pg_roles where rolname = $1", [TRY]);
  const is = await there();
  if (is) {
    if (is.said !== OURS) throw new Say(`there is a login ${TRY} that this script did not make. It is not touched, and nothing was tried`);
    await admin.query('select pg_terminate_backend(pid) from pg_stat_activity where usename = $1', [TRY]).catch(() => {});
    // The rights first: a login that holds one cannot be dropped. Who may not give it, never gave it.
    await admin.query(`revoke set on parameter ${SETTING} from ${TRY}`).catch((err) => { if (err.code !== '42501') throw err; });
    await admin.query(`drop role ${TRY}`);
  }
  const { rows: [left] } = await admin.query(`select exists (select 1 from pg_roles where rolname = $1) as login,
    exists (select 1 from pg_parameter_acl p, aclexplode(p.paracl) a where a.grantee <> 0 and not exists (select 1 from pg_roles r where r.oid = a.grantee)) as rights,
    exists (select 1 from pg_class where relname like 'koott\\_try\\_%' and relpersistence <> 't') as tables`, [TRY]);
  const stays = Object.entries(left).filter(([, yes]) => yes).map(([what]) => what);
  if (stays.length) throw new Say(`NOT taken away: ${stays.join(', ')}. Run it again with --clean`);
  return Boolean(is);
}

/** Nothing in it that could be somebody's: no table, view or the like in public, and nobody who signs in. */
async function empty(admin) {
  const { rows: [is] } = await admin.query("select exists (select 1 from pg_class where relnamespace = to_regnamespace('public')) as things, to_regclass('auth.users') is not null as auth");
  return !is.things && !(is.auth && (await admin.query('select 1 from auth.users limit 1')).rows.length);
}

/** May a login of our own write into Supabase's tables, which have row rules? { yes } or { code }. Taken back at once. */
async function pastRules(admin) {
  try { await admin.query(`alter role ${TRY} bypassrls`); } catch (err) { if (err.code !== '42501') throw err; return { code: err.code }; }
  await admin.query(`alter role ${TRY} nobypassrls`);
  return { yes: true };
}

/** What keeps the others out while the sender is `postgres` itself. Rolled back. */
async function locks(admin, out) {
  const { rows } = await admin.query('select rolname::text as r from pg_roles where rolname = any($1) order by 1', [API]);
  const api = rows.map((x) => x.r);
  if (!api.includes('service_role')) { out('   The lock: not told. This database has no service_role, so no API writes here.'); return false; }
  const writes = async (role) => {
    await admin.query('savepoint w');
    // Not to be taken for a write that was refused.
    if (role) await admin.query(`set local role ${role}`).catch((err) => { throw err.code === '42501' ? new Say(`this login may not act as ${role}, so the locks cannot be told`) : err; });
    try {
      await admin.query('insert into public.koott_try_lock (id) values (1)');
      return null;
    } catch (err) { if (err.code === '42501') return err.code; throw err; } finally { await admin.query('rollback to savepoint w'); }
  };
  await admin.query('set default_transaction_read_only = on'); // of this session; the whole database closed gives every session the same
  try {
    await admin.query('begin read write'); // as PostgREST begins each request that writes
    await admin.query('create table public.koott_try_lock (id int)');
    // As the old system's tables have them. A new project may give the API nothing, and then a lock would be seen where none is.
    await admin.query(`grant select, insert, update, delete on public.koott_try_lock to ${api.join(', ')}`);
    const closed = await writes('service_role');
    out(closed ? `   The database set to read-only: the service key is refused already (${closed}), for another reason.`
      : '   The database set to read-only: NO LOCK. The API begins its writes with READ WRITE, and the service key wrote.');
    await admin.query(`revoke insert, update, delete, truncate on public.koott_try_lock from public, ${api.join(', ')}`);
    const after = [];
    for (const role of api) after.push([role, await writes(role)]);
    const self = await writes(null);
    const real = after.every(([, code]) => code) && !self;
    out(`   The rights to write taken from ${api.join(', ')}: ${real ? `A REAL LOCK. ${after.map(([r, code]) => `${r} ${code}`).join(', ')}; \`postgres\` still writes` : `NO LOCK. ${after.map(([r, code]) => `${r} ${code || 'wrote'}`).join(', ')}, postgres ${self || 'wrote'}`}.`);
    const { rows: [other] } = await admin.query(`select count(*)::int as n from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p') and c.relowner <> (select oid from pg_roles where rolname = current_user)`);
    if (other.n) out(`   Look at: ${other.n} table(s) in public belong to somebody else, whose rights this login may not be able to take away.`);
    out('   Not locked out by either: whoever has the password of `postgres` (scripts, the dashboard). It gets a new one when the old side is closed.');
    return real;
  } finally {
    await admin.query('rollback').catch(() => {});
    await admin.query('set default_transaction_read_only = off').catch(() => {});
  }
}

/** Which way the sender takes. One of our own goes before `postgres`: its password is only the sender's, and it can be taken away alone. */
function verdict(is, past, name) {
  const own = ['1', '2b', '2a'].find((way) => is[way].works);
  if (own && past.yes) return `${own}. The sender gets a login of our own, not ${name}${is[3].works ? ', though 3 works too' : ''}.`;
  const open = ['1', '2a', '2b'].filter((way) => is[way].unknown);
  if (open.length) return `not known. ${open.join(', ')} could not be told${is[3].works ? '; 3 works' : ''}. Run it again with the direct address of the database.`;
  if (is[3].works) return `3. The sender signs in as ${name}${own ? `: ${own} works, but a login of our own would not get past the row rules` : ': a login of our own may not switch them off'}.`;
  if (own) return `not yet. ${own} works, but such a login would not get past the row rules, and ${name} may not switch them off. Call the builder.`;
  return 'none works, so sender.js cannot carry the way back here. The other way: way-back-plan-b.md';
}

/** `at`: for the proof only, told each step. */
async function run({ argv, env, out, Client = PgClient, at = () => {}, onStop = () => {} }) {
  const only = argv.length === 1 ? argv[0] : null;
  if (![WORD, '--clean'].includes(only)) { out(`Say ${WORD}, or --clean. Nothing was done`); return 2; }
  const refused = problems({ env, allowProduction: false, needs: [WHERE] });
  if (refused.length) { refused.forEach((r) => out(`Refusing: ${r}`)); return 2; }
  const url = env[WHERE];
  out(`Test database: ${describeTarget(url)}`);

  let told = false;
  onStop(() => { told = true; });
  const step = (name) => { at(name); if (told) throw new Say('told to stop'); };
  const open = (address) => connect(address, { Client, limitMs: 30000 });
  let admin = null;
  let own = null;
  let mayClean = false;
  const answers = {};
  const answer = (name, what, is) => { answers[name] = is; out(`${name.padEnd(3)}${what}: ${is.works ? 'WORKS. The trigger and the link stayed silent' : is.unknown ? `COULD NOT BE TOLD: ${is.why}` : `REFUSED (${is.code}): ${is.why}`}.`); };
  let code = 1;
  try {
    admin = await open(url);
    const mark = await throughPg(admin).mark();
    const blank = !mark && Boolean(koottEnv(env)) && await empty(admin);
    if (!blank && (!mark || mark === 'production' || mark !== koottEnv(env))) {
      out(`Refusing: this database ${mark ? `says that it is ${mark}` : 'does not say that it is a test database, and is not empty'}, and KOOTT_ENV is ${koottEnv(env) || 'not set'}. Nothing was changed. An empty one needs no word. Another test project gets it once: KOOTT_ENV=demo node scripts/beta/mark.js demo`);
      return 2;
    }
    const { rows: [who] } = await admin.query("select current_user::text as name, rolsuper as super, current_setting('server_version') as version, current_setting('supautils.privileged_role', true) as privileged from pg_roles where rolname = current_user");
    if (blank) out('It does not say what it is, and it is empty: nothing of anybody is in it.');
    out(`Signed in as ${who.name}, Postgres ${who.version}${who.privileged ? `; Supabase's privileged role: ${who.privileged}` : ''}`);
    if (who.super) { out('Refusing: a superuser may do everything, so this would answer nothing. Use the login the sender will have'); return 2; }
    await admin.query('set default_transaction_read_only = off');
    mayClean = true;
    if (await clean(admin)) out('What an earlier run left was taken away first.');
    if (only === '--clean') { mayClean = false; out('Nothing of this script is there.'); return 0; }

    const word = crypto.randomBytes(24).toString('hex');
    const { until } = await one(admin, "select (clock_timestamp() + interval '10 minutes')::text as until");
    await admin.query('begin');
    await admin.query(`create role ${TRY} login connection limit 3 valid until '${until}' password '${scramVerifier(word)}'`);
    await admin.query(`comment on role ${TRY} is '${OURS}'`);
    await admin.query('commit');
    step('made');
    const u = new URL(url);
    const [, project = ''] = /(\.[^.]+)$/.exec(login(url).user) || []; // a pooler knows the project by it
    u.username = `${TRY}${project}`;
    u.password = word;
    /** A new session of our own login that began after everything done so far. false: none was to be had. */
    const again = async () => {
      const { now } = await one(admin, 'select clock_timestamp()::text as now');
      for (let i = 0; i < 6; i += 1) {
        if (own) { await leave(own); own = null; await pause(i * 200); }
        own = await open(u.toString());
        if (await begunAfter(own, now)) { await own.query('set default_transaction_read_only = off'); return true; }
      }
      return false;
    };

    if (!(await again())) throw new Say(`no new session for the login ${TRY} was to be had, so nothing can be told. Use the direct address of the database`);
    for (const [client, name] of [[own, TRY], [admin, who.name]]) {
      const is = await act(client);
      if (!is.trigger || !is.link) throw new Say(`trigger and link do not act for ${name} to begin with, so nothing can be told`);
    }
    out('Before: the trigger and the link act, for both logins.');
    answer('1', 'A login of our own sets it', await silent(own));
    step('one');

    let is;
    try { await admin.query(`grant set on parameter ${SETTING} to ${TRY}`); is = await again() ? await silent(own) : OLD_SESSION; } catch (err) { if (err.code !== '42501') throw err; is = { code: err.code, why: `${who.name} may not give that right` }; }
    answer('2a', `${who.name} gives it the right`, is);
    step('granted');
    await admin.query(`revoke set on parameter ${SETTING} from ${TRY}`).catch((err) => { if (err.code !== '42501') throw err; });

    try { await admin.query(`alter role ${TRY} set ${SETTING} = 'replica'`); is = await again() ? await silent(own, () => {}) : OLD_SESSION; } catch (err) { if (err.code !== '42501') throw err; is = { code: err.code, why: `${who.name} may not set it for another login` }; }
    answer('2b', `${who.name} sets it for that login`, is);
    const past = await pastRules(admin);
    out(`   That login past the row rules of the tables (bypassrls): ${past.yes ? 'it may be given that' : `REFUSED (${past.code}): ${who.name} may not give it`}.`);
    step('altered');

    is = await silent(admin);
    await admin.query(`set ${SETTING} = origin`).catch(() => {});
    answer('3', `The sender signs in as ${who.name}`, is);
    if (is.works) await locks(admin, out);
    step('three');
    const says = verdict(answers, past, who.name);
    code = Object.values(answers).some((a) => a.works) && !says.startsWith('not known') ? 0 : 1;
    out(`Answer: ${says}`);
  } catch (err) {
    out(`Stopped: ${safeError(err)}`);
    code = 1;
  } finally {
    // Ended by itself: a pooler would keep it, and who made the login may not end its sessions.
    if (own) { await endItself(own); await leave(own); }
    if (mayClean) {
      try {
        // The first connection may be the one that was lost.
        await clean(admin).catch(async (err) => { if (err instanceof Say) throw err; await leave(admin); admin = await open(url); await admin.query('set default_transaction_read_only = off'); return clean(admin); });
        out('Everything was taken away again, and looked for: nothing stays.');
      } catch (err) { out(`Could not take it away: ${safeError(err)}. The login ${TRY} is dead 10 minutes after the start. Run: node scripts/database-copy/tryRights.js --clean`); code = 1; }
    }
    if (admin) await leave(admin);
  }
  return code;
}

module.exports = { run, verdict, TRY, WORD, SESSION };

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env'), quiet: true });
  run({ argv: process.argv.slice(2), env: process.env, out: (line) => console.log(line), onStop: (stop) => ['SIGTERM', 'SIGINT'].forEach((s) => process.on(s, stop)) }).then((code) => process.exit(code));
}
