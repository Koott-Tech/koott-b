#!/usr/bin/env node
/**
 * Proves scripts/database-copy/tryRights.js on Postgres servers of its own (story 2.3), with no hosted database.
 *
 *   node deploy/local-aws/proveTryRights.js            plain Postgres 17: a login that may give the right on, one that
 *                                                      may only use it (as Supabase's `postgres` is described), one that
 *                                                      has nothing, a server where everybody may; and the two locks with
 *                                                      a real PostgREST
 *   node deploy/local-aws/proveTryRights.js supabase   Supabase's own server image, with its login `postgres`
 *
 * After every run the server's logins, rights, settings of logins and tables are what they were. Exit 0 when all pass.
 */
const crypto = require('crypto');
const { fork } = require('child_process');
const { Client } = require('pg');
const pairs = require('./copyPair');
const { docker } = require('./supabaseCopy');
const { roleToken } = require('./stack');
const keeping = require('./keepingPooler');
const { markSql } = require('../../utils/databaseMark');
const { run, WORD } = require('../../scripts/database-copy/tryRights');

// A run of its own that is killed or told to stop at a step.
if (process.argv[2] === 'child') {
  const [, , , signal, at] = process.argv;
  run({ argv: [WORD], env: process.env, out: (l) => process.send({ line: l }), at: (s) => { if (s === at) process.kill(process.pid, signal); }, onStop: (stop) => process.on('SIGTERM', stop) })
    .then((code) => { process.exitCode = code; process.disconnect(); });
} else {
  const PART = process.argv[2] || 'plain';
  let [passed, failed] = [0, 0];
  const check = (ok, what, detail) => { if (ok) passed += 1; else failed += 1; console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok || detail === undefined ? '' : `\n       ${String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 2000)}`}`); };
  const proof = require('./ownRun').ownRun(`koott-try-rights-${PART}`, { ports: { db: 55516, rest: 55517 } });
  const label = ['--label', `${pairs.LABEL}=${proof.name}`];
  const secret = () => crypto.randomBytes(18).toString('hex');
  const word = { root: secret(), login: secret(), rest: secret(), jwt: secret() };
  const url = (user, password, db) => `postgresql://${user}:${password}@127.0.0.1:${proof.ports.db}/${db}`;
  const clients = [];
  const open = async (address) => { const c = new Client({ connectionString: address, connectionTimeoutMillis: 5000 }); c.on('error', () => {}); await c.connect(); clients.push(c); return c; };
  const attempt = async (env, argv = [WORD]) => { const lines = []; const code = await run({ argv, env, out: (l) => lines.push(l) }); const text = lines.join('\n'); check(!Object.values(word).some((w) => text.includes(w)), 'no password in what it prints'); return { code, text }; };
  const show = (title, text) => console.log(`     ${title}\n${text.split('\n').map((l) => `       | ${l}`).join('\n')}`);
  const everything = async (root) => JSON.stringify((await root.query(`select (select json_agg(r order by rolname) from (select rolname, rolvaliduntil from pg_roles) r) as logins, (select json_agg(p order by parname) from (select parname, paracl::text from pg_parameter_acl) p) as rights,
    (select json_agg(s::text order by s::text) from pg_db_role_setting s) as settings, (select json_agg(relname order by relname) from pg_class where relnamespace = 'public'::regnamespace) as tables, (select json_agg(m::text order by m::text) from (select roleid, member from pg_auth_members) m) as members`)).rows[0]);
  const answers = (text) => Object.fromEntries([...text.matchAll(/^(1|2a|2b|3) .*: (WORKS|REFUSED \([^)]*\))/gm)].map((m) => [m[1], m[2]]));

  const main = {
    async plain() {
      docker(['network', 'create', ...label, proof.name]);
      docker(['run', '-d', ...label, '--name', `${proof.name}-db`, '--network', proof.name, '--memory', '400m', '-p', `127.0.0.1:${proof.ports.db}:5432`, '-e', 'POSTGRES_PASSWORD', pairs.IMAGE], { env: { ...process.env, POSTGRES_PASSWORD: word.root } });
      await pairs.until('the server', async () => { await open(url('postgres', word.root, 'postgres')); await pairs.sleep(1500); return true; });
      const root = await pairs.until('the server', () => open(url('postgres', word.root, 'postgres')));
      const env = (user) => ({ KOOTT_ENV: 'local', OLD_DATABASE_URL: url(user, word.login, user) });
      const make = async (user) => { await root.query(`create role ${user} login createrole password '${word.login}'`); await root.query(`create database ${user} owner ${user}`); await root.query(markSql(user, 'local')); };

      for (const [user, right, wanted, code, answer] of [
        ['gives_on', 'grant set on parameter session_replication_role to gives_on with grant option', { 1: 'REFUSED (42501)', '2a': 'WORKS', '2b': 'WORKS', 3: 'WORKS' }, 0, '3\\. .*2b works, but'],
        ['uses_only', 'grant set on parameter session_replication_role to uses_only', { 1: 'REFUSED (42501)', '2a': 'REFUSED (42501)', '2b': 'WORKS', 3: 'WORKS' }, 0, '2b\\. .*login of our own, not uses_only, though 3 works too'],
        ['has_none', null, { 1: 'REFUSED (42501)', '2a': 'REFUSED (42501)', '2b': 'REFUSED (42501)', 3: 'REFUSED (42501)' }, 1, 'none works'],
        ['like_all', 'grant set on parameter session_replication_role to public', { 1: 'WORKS', '2a': 'WORKS', '2b': 'WORKS', 3: 'WORKS' }, 0, '3\\. '],
      ]) {
        await make(user);
        if (right) await root.query(right);
        if (user === 'uses_only') await root.query('alter role uses_only bypassrls'); // who has it may give it on, as Supabase's `postgres`
        const mine = await open(url('postgres', word.root, user));
        const before = await everything(mine);
        const r = await attempt(env(user));
        show(user, r.text);
        check(new RegExp(`^Answer: ${answer}`, 'm').test(r.text), `${user}: and which way to take`, r.text);
        check(r.code === code && JSON.stringify(answers(r.text)) === JSON.stringify(wanted), `${user}: each way answered as this server really is, exit ${code}`, r);
        check(await everything(mine) === before, 'and the server is what it was: logins, rights, settings, tables');
        if (user === 'like_all') await root.query('revoke set on parameter session_replication_role from public');
      }

      // Through a pooler that keeps the server's connections: a new client can be in an old session.
      {
        const pooler = await keeping.start({ port: proof.ports.db });
        const through = { ...env('uses_only'), OLD_DATABASE_URL: pooler.url(env('uses_only').OLD_DATABASE_URL) };
        const pid = async () => { const x = new Client({ connectionString: through.OLD_DATABASE_URL }); x.on('error', () => {}); await x.connect(); const { rows: [r] } = await x.query('select pg_backend_pid() as pid'); await x.end(); await pairs.sleep(100); return r.pid; };
        const pids = [await pid(), await pid()];
        check(pids[0] === pids[1], 'the stand-in pooler gives a second client the session of the first', pids);
        const r = await attempt(through);
        show('uses_only, through the pooler', r.text);
        check(r.code === 0 && pooler.handedOn > 2 && JSON.stringify(answers(r.text)) === JSON.stringify({ 1: 'REFUSED (42501)', '2a': 'REFUSED (42501)', '2b': 'WORKS', 3: 'WORKS' }), `through it the answers are the same, though it handed on ${pooler.handedOn} old sessions`, r);
        const inside = await open(url('postgres', word.root, 'uses_only'));
        await pairs.sleep(300);
        const { rows: [left] } = await inside.query("select count(*)::int as n from pg_stat_activity where backend_type = 'client backend' and (usename is null or usename = 'koott_try')");
        check(left.n === 0, 'and the pooler keeps no session of the login that was taken away', left);
        // A login that may not end its own session gets the same one again and again.
        await inside.query('revoke execute on function pg_terminate_backend(int, bigint) from public');
        const stuck = await attempt(through);
        show('and when only old sessions are to be had', stuck.text);
        check(stuck.code === 1 && /^2b .*COULD NOT BE TOLD/m.test(stuck.text) && /^Answer: not known/m.test(stuck.text) && /nothing stays/.test(stuck.text), 'then it says that it could not be told, not REFUSED, with 1', stuck);
        await inside.query('grant execute on function pg_terminate_backend(int, bigint) to public');
        pooler.close();
      }

      // Killed, told to stop.
      const mine = await open(url('postgres', word.root, 'uses_only'));
      const before = await everything(mine);
      const child = async (signal, at) => { const lines = []; const p = fork(__filename, ['child', signal, at], { env: { PATH: process.env.PATH, HOME: '/var/empty', ...env('uses_only') } }); p.on('message', (m) => lines.push(m.line)); return new Promise((resolve) => { p.on('exit', (code, sig) => resolve({ code, sig, text: lines.join('\n') })); }); };
      for (const at of ['made', 'granted', 'altered']) {
        const r = await child('SIGTERM', at);
        // The word to stop is heard between two steps: at the next one.
        check(r.code === 1 && /nothing stays/.test(r.text) && await everything(mine) === before, `told to stop at "${at}": it takes everything away, exit 1`, r);
      }
      for (const at of ['made', 'granted', 'altered']) {
        const r = await child('SIGKILL', at);
        const { rows: [left] } = await mine.query("select rolvaliduntil < now() + interval '10 minutes' as ends, rolsuper or rolcreaterole or rolcreatedb or rolbypassrls or rolreplication as may from pg_roles where rolname = 'koott_try'");
        check(r.sig === 'SIGKILL' && left.ends && !left.may, `killed at "${at}": a login that may nothing and ends within 10 minutes stays`, [r, left]);
        const c = await attempt(env('uses_only'), at === 'altered' ? undefined : ['--clean']);
        check(c.code === 0 && await everything(mine) === before, at === 'altered' ? 'the next run takes it away first' : '--clean takes it away', c);
      }
      await root.query('create role koott_try');
      const other = await attempt(env('uses_only'));
      check(other.code === 1 && /did not make/.test(other.text) && (await root.query("select 1 from pg_roles where rolname = 'koott_try'")).rowCount === 1, 'a login of that name that is somebody else\'s is not touched', other);
      await root.query('drop role koott_try');

      // Where it may not run.
      for (const [what, comment, more, pattern] of [
        ['no word in the database, and a table in it', null, {}, /does not say that it is a test database, and is not empty/], ['it says production', markSql('uses_only', 'production'), {}, /says that it is production/], ['another word than KOOTT_ENV', markSql('uses_only', 'demo'), {}, /says that it is demo/],
      ]) {
        await root.query(comment || 'comment on database uses_only is null');
        if (!comment) await mine.query('create table public.somebodys (id int)');
        const r = await attempt({ ...env('uses_only'), ...more });
        if (!comment) await mine.query('drop table public.somebodys');
        check(r.code === 2 && pattern.test(r.text) && await everything(mine) === before, `refused: ${what}`, r);
      }
      await root.query(markSql('uses_only', 'local'));
      await root.query(markSql('postgres', 'local'));
      const chief = await attempt({ KOOTT_ENV: 'local', OLD_DATABASE_URL: url('postgres', word.root, 'postgres') });
      check(chief.code === 2 && /superuser/.test(chief.text), 'refused: a superuser', chief);

      // The locks, with the API the old system writes through.
      await root.query(`create role anon; create role authenticated; create role service_role bypassrls; create role authenticator login noinherit password '${word.rest}'; grant anon, authenticated, service_role to authenticator`);
      const db = await open(url('postgres', word.root, 'uses_only'));
      await db.query('grant usage on schema public to anon, authenticated, service_role; alter default privileges for role uses_only in schema public grant all on tables to anon, authenticated, service_role');
      const owner = await open(url('uses_only', word.login, 'uses_only'));
      await owner.query('create table public.bookings (id int primary key)');
      const blind = await attempt(env('uses_only'));
      check(blind.code === 1 && /may not act as anon|may not act as service_role/.test(blind.text) && !/LOCK\b.*:/.test(blind.text) && /nothing stays/.test(blind.text), 'a login that may not act as the service key gets no answer about the lock, not a wrong one', blind);
      await root.query('grant anon, authenticated, service_role to uses_only'); // as Supabase's `postgres` has them
      const r = await attempt(env('uses_only'));
      show('with the API\'s roles', r.text);
      check(/read-only: NO LOCK/.test(r.text) && /A REAL LOCK\. anon 42501, authenticated 42501, service_role 42501/.test(r.text), 'it says which lock is real', r);
      await root.query('alter database uses_only set default_transaction_read_only = on');
      docker(['run', '-d', ...label, '--name', `${proof.name}-rest`, '--network', proof.name, '--memory', '256m', '-p', `127.0.0.1:${proof.ports.rest}:3000`, '-e', 'PGRST_DB_URI', '-e', 'PGRST_JWT_SECRET', '-e', 'PGRST_DB_SCHEMAS=public', '-e', 'PGRST_DB_ANON_ROLE=anon', pairs.REST],
        { env: { ...process.env, PGRST_DB_URI: `postgresql://authenticator:${word.rest}@${proof.name}-db:5432/uses_only`, PGRST_JWT_SECRET: word.jwt } });
      const api = (method, body) => fetch(`http://127.0.0.1:${proof.ports.rest}/bookings`, { method, headers: { authorization: `Bearer ${roleToken('service_role', word.jwt)}`, 'content-type': 'application/json' }, ...(body && { body: JSON.stringify(body) }), signal: AbortSignal.timeout(5000) });
      await pairs.until('PostgREST', async () => (await api('GET')).ok);
      const { rows: [{ closed }] } = await (await open(url('uses_only', word.login, 'uses_only'))).query("select current_setting('default_transaction_read_only') as closed");
      const through = await api('POST', { id: 1 });
      check(closed === 'on' && through.status === 201 && (await owner.query('select 1 from bookings')).rowCount === 1, `the whole database set to read-only, PostgREST started after that: a booking through the service key is WRITTEN all the same (HTTP ${through.status})`);
      await owner.query('revoke insert, update, delete, truncate on all tables in schema public from public, anon, authenticated, service_role');
      const [post, patch, gone, get] = [await api('POST', { id: 2 }), await fetch(`http://127.0.0.1:${proof.ports.rest}/bookings?id=eq.1`, { method: 'PATCH', headers: { authorization: `Bearer ${roleToken('service_role', word.jwt)}`, 'content-type': 'application/json' }, body: '{"id":3}' }), await fetch(`http://127.0.0.1:${proof.ports.rest}/bookings?id=eq.1`, { method: 'DELETE', headers: { authorization: `Bearer ${roleToken('service_role', word.jwt)}` } }), await api('GET')];
      const codes = [(await post.json()).code, (await patch.json()).code, (await gone.json()).code];
      check(codes.join() === '42501,42501,42501' && get.ok, 'the rights to write taken away: new, changed and deleted rows are refused at once (42501), reading goes on', [codes, get.status]);
      await owner.query('insert into bookings values (9)');
      check(true, 'and the owner\'s login, which the sender would use, still writes');
    },
    async supabase() {
      docker(['run', '-d', ...label, '--name', `${proof.name}-db`, '--memory', '700m', '-p', `127.0.0.1:${proof.ports.db}:5432`, '-e', 'POSTGRES_PASSWORD', '-e', 'POSTGRES_HOST=/var/run/postgresql', '-e', 'POSTGRES_INITDB_ARGS=--allow-group-access --locale-provider=icu --encoding=UTF-8 --icu-locale=en_US.UTF-8', pairs.SUPABASE, 'postgres', '-D', '/etc/postgresql'], { env: { ...process.env, POSTGRES_PASSWORD: word.root } });
      await pairs.until('the server', async () => { await open(url('supabase_admin', word.root, 'postgres')); await pairs.sleep(1500); return true; }, 120000);
      const root = await pairs.until('the server', () => open(url('supabase_admin', word.root, 'postgres')));
      const env = { KOOTT_ENV: 'local', OLD_DATABASE_URL: url('postgres', word.root, 'postgres') };
      // As a new project is: no table, nobody who signs in, no word of ours.
      const before = await everything(root);
      const r = await attempt(env);
      show('Supabase\'s own server, new and empty, nothing prepared', r.text);
      check(/it is empty/.test(r.text) && /^Answer: 2b\. .*not postgres, though 3 works too/m.test(r.text), 'it runs there without any preparation, and the answer is a login of our own', r.text);
      const a = answers(r.text);
      check(Object.keys(a).length === 4 && a[3] === 'WORKS' && r.code === 0, 'all four are answered; signed in as `postgres` it works', r);
      check(/A REAL LOCK/.test(r.text), 'and the service key can be locked out by that login', r.text);
      check(await everything(root) === before, 'and the server is what it was');
      // Somebody who signs in, and no table: not empty. The table of Supabase's sign-in is made by a program that does not run here.
      await root.query('create schema if not exists auth');
      if (!(await root.query("select to_regclass('auth.users') is not null as yes")).rows[0].yes) await root.query('create table auth.users (id uuid primary key); grant select on auth.users to postgres; grant usage on schema auth to postgres');
      await root.query('insert into auth.users (id) values (gen_random_uuid())');
      const other = await attempt(env);
      check(other.code === 2 && /is not empty/.test(other.text), 'a project where somebody signs in, and that does not say what it is, is refused', other);
    },
  };
  if (!Object.hasOwn(main, PART)) { console.log(`Say which part: ${Object.keys(main).join(', ')}`); process.exit(2); }
  const started = Date.now();
  proof.atEnd(() => pairs.remove(proof.name));
  main[PART]().catch((err) => check(false, `stopped: ${err.stack}`)).finally(async () => {
    await Promise.all(clients.map((c) => c.end().catch(() => {})));
    pairs.remove(proof.name);
    console.log(`${failed ? `${failed} FAILED, ` : 'All passed: '}${passed} checks in ${Math.round((Date.now() - started) / 1000)} s`);
    process.exit(failed ? 1 : 0);
  });
}
