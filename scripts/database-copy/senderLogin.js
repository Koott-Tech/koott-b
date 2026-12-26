#!/usr/bin/env node
/**
 * Makes the login with which the return feed's own sender writes into the OLD database (story 2.3, sender.js), and takes
 * it away. Only between hosted databases. Run by whoever has OLD_DATABASE_URL, any day before `back.js start`; safe to
 * run again, also with another password.
 *
 *   OLD_DATABASE_URL=… SENDER_LOGIN_URL=… node scripts/database-copy/senderLogin.js [--allow-production]
 *   OLD_DATABASE_URL=… node scripts/database-copy/senderLogin.js --away [--also-open] [--allow-production]
 *
 * What koott_sender may: read, add, change and remove rows in the tables of the feed, whatever their row security says,
 * and nothing else (MAY, below; a login of that name that holds more is refused, by name). It makes and drops nothing, and has 5 connections. Links and triggers are off in its sessions from
 * the start: Supabase lets nobody but `postgres` set that, but lets `postgres` give it to a login (tryRights.js, 2b).
 * After making it this command signs in as the sender will, and looks.
 *
 * Closing the old side (scripts/switch/old-side.js) leaves it alone. `back.js end` takes it away, when the old side can be
 * reached. --away is for the other cases: the way back was never started, or ended with --new-side-only.
 *
 * Exit codes: 0 done, 1 not, 2 refused. Printed: never the password; the server gets only its verifier.
 */
const path = require('path');
const { Client: PgClient } = require('pg');
const { describeTarget } = require('../migrate');
const { scramVerifier } = require('../bootstrap-database');
const { SENDER, TABLES, Say, q, literal, pause, problems, login, connect, leave, safeError } = require('./sides');

const MAKE = 'node scripts/database-copy/senderLogin.js';
const SETTING = 'session_replication_role';
/** All that koott_sender may hold, for making it, for the look before the feed begins, and for old-side.js look. */
const MAY = { attributes: 'login bypassrls', connections: 5, setting: `${SETTING}=replica`, rights: ['select', 'insert', 'update', 'delete'], tables: TABLES, schema: 'usage' };
const ON = `on table ${MAY.tables.map((t) => `public.${q(t)}`).join(', ')}`;

/** By Postgres's own list of what a login owns and was given (pg_shdepend), so nothing is forgotten. */
const HOLDS = `with r as (select * from pg_roles where rolname = $1), db as (select oid from pg_database where datname = current_database()),
    feed as (select c.oid, c.relname::text as name, c.relacl from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p') and c.relname = any($2)),
    settings as (select c as line, split_part(c, '=', 1) as name, s.setdatabase from pg_db_role_setting s cross join lateral unnest(s.setconfig) c where s.setrole = (select oid from r) and s.setdatabase in (0, (select oid from db)))
  select r.rolcanlogin as login, r.rolbypassrls as sees, r.rolconnlimit as connections, has_schema_privilege(r.oid, 'public', 'usage') as enters,
    (select split_part(line, '=', 2) from (select s.line, s.setdatabase from settings s where s.name = '${SETTING}') x order by setdatabase desc limit 1) as role,
    array(select t from unnest($2::text[]) t where not (${MAY.rights.map((w) => `has_table_privilege(r.oid, format('public.%I', t), '${w}')`).join(' and ')})) as closed,
    array_remove(array[case when r.rolsuper then 'superuser' end, case when r.rolcreaterole then 'createrole' end, case when r.rolcreatedb then 'createdb' end, case when r.rolreplication then 'replication' end], null) as attributes,
    array(select s.line from settings s where s.line <> '${MAY.setting}' order by 1) as settings,
    array(select m.roleid::regrole::text from pg_auth_members m where m.member = r.oid order by 1) as groups,
    array(select x.rolname::text from pg_auth_members m join pg_roles x on x.oid = m.member where m.roleid = r.oid and not x.rolsuper and x.rolname <> current_user order by 1) as members,
    array(select case d.deptype when 'o' then 'it owns ' else 'it has a right on ' end || case when d.dbid in (0, db.oid) then pg_describe_object(d.classid, d.objid, d.objsubid) else 'something in the database ' || (select datname from pg_database where oid = d.dbid) end
      from pg_shdepend d where d.refclassid = 'pg_authid'::regclass and d.refobjid = r.oid and not (d.deptype = 'a' and d.dbid = db.oid and d.objsubid = 0
        and ((d.classid = 'pg_class'::regclass and d.objid in (select oid from feed)) or (d.classid = 'pg_namespace'::regclass and d.objid = 'public'::regnamespace))) order by 1) as things,
    array(select 'it has the right ' || lower(a.privilege_type) || case when a.is_grantable then ', and may give it on,' else '' end || ' on ' || o.name
      from (select name, relacl as acl, array[${MAY.rights.map((w) => `'${w.toUpperCase()}'`).join(', ')}] as may from feed union all select 'schema public', nspacl, array['${MAY.schema.toUpperCase()}'] from pg_namespace where nspname = 'public') o cross join lateral aclexplode(o.acl) a
      where a.grantee = r.oid and (a.is_grantable or a.privilege_type <> all (o.may)) order by 1) as rights
  from r, db`;

/** What the login is, in words: { login, lacks, more }, or null when there is none. Read by any login of the old side. */
async function holds(old) {
  const { rows: [is] } = await old.query({ text: HOLDS, values: [SENDER, MAY.tables] });
  if (!is) return null;
  const { attributes = [], settings = [], groups = [], members = [], things = [], rights = [], connections = MAY.connections } = is;
  return {
    login: is.login,
    lacks: [
      !is.login && `${SENDER} may not sign in`,
      is.role !== 'replica' && `${SENDER} does not have the setting that keeps links and triggers off (${SETTING} = replica). With them on, a row could be refused because it points at an account that is held back, or be changed on arrival`,
      !is.sees && `row security holds for ${SENDER}, so it would not find some rows`,
      (!is.enters || is.closed.length > 0) && `${SENDER} may not read and write in ${is.enters ? is.closed.slice(0, 5).join(', ') : 'schema public'}`,
    ].filter(Boolean),
    more: [
      ...attributes.map((a) => `it has the attribute ${a}`),
      ...(connections !== MAY.connections ? [`it may have ${connections < 0 ? 'any number of' : connections} connections`] : []),
      ...settings.filter((x) => !x.startsWith(`${SETTING}=`)).map((x) => `it has the setting ${x}`),
      ...groups.map((g) => `it is a member of ${g}`),
      ...members.map((m) => `${m} is a member of it`),
      ...things, ...rights,
    ],
  };
}
const tooMuch = (more) => `${SENDER} holds more than the sender needs: ${more.join('; ')}`;
const TOO_MUCH = `Find out who gave it that. Then ${MAKE} --away, and make it again`;

/** Why the sender cannot begin with it, in words; [] when it can. */
async function wrongWith(old) {
  const is = await holds(old);
  if (!is) return [`there is no login ${SENDER}`];
  return [...is.lacks, ...(is.more.length ? [`${tooMuch(is.more)}. ${TOO_MUCH}`] : [])];
}

/** All of `work` or none of it. */
async function whole(old, work) {
  await old.query('begin read write');
  try {
    for (const sql of work) await old.query(sql);
    await old.query('commit');
  } catch (err) { await old.query('rollback').catch(() => {}); throw err; }
}

/** Ends its sessions, and says how many are left. Who made a login may give himself what is needed for that. */
async function endSessions(old, waitMs = 10000) {
  const open = async () => (await old.query('select pid from pg_stat_activity where usename = $1', [SENDER])).rows.length;
  const cut = () => old.query('select pg_terminate_backend(pid) from pg_stat_activity where usename = $1', [SENDER]);
  if (!(await open())) return 0;
  await cut().catch(() => old.query(`grant ${SENDER} to current_user with inherit true, set true`).then(cut).catch(() => {}));
  for (const end = Date.now() + waitMs; ; await pause(200)) {
    const left = await open();
    if (!left || Date.now() > end) return left;
  }
}

/**
 * { was, stays }: whether it was there, and what of it stays, in words. First it is shut out, and that holds whatever
 * comes then: Postgres drops no login that owns something, such as a table it made for itself.
 * `cascade`: what it gave on to others goes too. Without it one such right keeps the login open and whole.
 */
async function takeAway(old, { waitMs } = {}) {
  if (!(await holds(old))) return { was: false, stays: null };
  await whole(old, [`alter role ${SENDER} nologin`, `revoke all ${ON} from ${SENDER} cascade`, `revoke all on schema public from ${SENDER} cascade`]).catch((err) => {
    throw new Say(`the login ${SENDER} could not be shut out of the old side: ${safeError(err)}. It may still write there`);
  });
  const open = await endSessions(old, waitMs);
  try { await old.query(`drop role ${SENDER}`); return { was: true, stays: null }; } catch (err) {
    const { more } = await holds(old);
    const still = open ? `${open} session(s) of it could not be ended, and may use what it holds beside the feed's tables. ` : '';
    if (err.code !== '2BP01') return { was: true, stays: `the login ${SENDER} can no longer sign in or write in the feed's tables, and could not be dropped: ${safeError(err)}. ${still}Run it again` };
    return { was: true, stays: `the login ${SENDER} can no longer sign in${open ? '' : ' or write'}; it stands there because ${more.join('; ')}. ${still}Look whether anybody needs that: drop owned deletes it. To finish, in the old database (in Supabase's SQL window): grant ${SENDER} to current_user with inherit true, set true; drop owned by ${SENDER}; drop role ${SENDER};` };
  }
}

/** Signs in as the sender will. A pooler may hand on a session from before: ended, and asked again. */
async function signIn({ old, env, Client }) {
  const { ready, OLD_IS } = require('./backSend');
  const { rows: [{ is }] } = await old.query(OLD_IS);
  for (let left = 5; ; left -= 1) {
    const own = await connect(env.SENDER_LOGIN_URL, { Client, limitMs: 30000 });
    try {
      if ((await own.query(OLD_IS)).rows[0].is !== is) throw Object.assign(new Say('SENDER_LOGIN_URL is another database than OLD_DATABASE_URL'), { final: true });
      return await ready(own);
    } catch (err) {
      if (!(err instanceof Say) || err.final || !left) throw err;
      await own.query('select pg_terminate_backend(pg_backend_pid())').catch(() => {});
    } finally { await leave(own); }
  }
}

async function run({ argv, env, out, Client = PgClient }) {
  const away = argv.includes('--away');
  const wrong = argv.find((a) => !(away ? ['--allow-production', '--away', '--also-open'] : ['--allow-production']).includes(a));
  if (wrong) { out(`unknown argument ${wrong}`); return 2; }
  const refused = problems({ env, allowProduction: argv.includes('--allow-production'), needs: ['OLD_DATABASE_URL', ...(away ? [] : ['SENDER_LOGIN_URL'])] });
  if (refused.length) { refused.forEach((r) => out(`Refusing: ${r}`)); return 2; }
  out(`Old side: ${describeTarget(env.OLD_DATABASE_URL)}`);
  let [old, made] = [null, false];
  try {
    old = await connect(env.OLD_DATABASE_URL, { Client, limitMs: 60000 });
    await old.query("set default_transaction_read_only = off; set lock_timeout = '10s'"); // the old side may be closed already
    if (away) {
      const { rows: open } = await old.query('select 1 from pg_stat_activity where usename = $1', [SENDER]);
      if (open.length && !argv.includes('--also-open')) throw new Say(`${SENDER} is signed in: the sender is at work, or a pooler still keeps a session of it. While a way back runs, back.js end takes the login away. When node scripts/database-copy/back.js status says NO FEED: the same command with --also-open`);
      const { was, stays } = await takeAway(old);
      out(stays ? `NOT GONE: ${stays}` : was ? `The login ${SENDER} is gone.` : `There was no login ${SENDER}. Nothing was changed.`);
      return stays ? 1 : 0;
    }
    const there = await holds(old);
    if (there?.more.length) throw new Say(`there is a login ${SENDER} already. ${tooMuch(there.more)}. ${TOO_MUCH}`);
    // A verifier, not the password: neither the server's log nor its statistics can hold it.
    const word = literal(scramVerifier(login(env.SENDER_LOGIN_URL).password));
    await whole(old, [
      `${there ? 'alter' : 'create'} role ${SENDER} ${MAY.attributes} connection limit ${MAY.connections} password ${word}`,
      `alter role ${SENDER} set ${MAY.setting}`,
      `grant ${MAY.schema} on schema public to ${SENDER}`,
      `grant ${MAY.rights.join(', ')} ${ON} to ${SENDER}`,
    ]);
    made = true;
    const missing = await wrongWith(old);
    if (missing.length) throw new Say(missing.join('; '));
    await signIn({ old, env, Client });
    out(`The login ${SENDER} is there. Signed in with it: links and triggers are off, and it may read and write in the ${TABLES.length} tables of the feed. back.js end takes it away.`);
    return 0;
  } catch (err) {
    out(`${made ? `The login ${SENDER} was made, and cannot be used yet` : 'Nothing was changed'}: ${safeError(err)}${!made && !away && err.code === '42501' ? `. The login of OLD_DATABASE_URL must be the one that owns the tables, and may make logins (\`postgres\` on Supabase); a login ${SENDER} that somebody else made he must take away` : ''}`);
    return 1;
  } finally { if (old) await leave(old); }
}

module.exports = { run, holds, wrongWith, tooMuch, takeAway, MAKE };

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env'), quiet: true });
  run({ argv: process.argv.slice(2), env: process.env, out: (line) => console.log(line) }).then((code) => process.exit(code));
}
