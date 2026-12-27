#!/usr/bin/env node
/**
 * Proves the closing of the old database and its opening again (story 2.3: scripts/database-copy/oldSide.js and
 * scripts/switch/old-side.js) on Supabase's own server image, with PostgREST as the stand-in for the old system, which writes
 * through it with the service key, and with Supabase's Storage. The new side, the copy and the return feed are real too.
 *
 *   node deploy/local-aws/proveOldSide.js
 *
 * The lines are pasted as they are printed, by the login `postgres`. Everything is on 127.0.0.1 and removed at the end.
 * Exit 0 when all pass.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const pairs = require('./copyPair');
const { docker } = require('./supabaseCopy');
const { roleToken } = require('./stack');
const back = require('../../scripts/database-copy/back');
const senderLogin = require('../../scripts/database-copy/senderLogin');
const backRights = require('../../scripts/database-copy/backRights');
const { run: oldSide, FILE } = require('../../scripts/switch/old-side');
const times = require('../../scripts/production-upgrade/times');

const STORAGE_IMAGE = 'public.ecr.aws/supabase/storage-api:v1.90.1';
const { until } = pairs;
let [passed, failed] = [0, 0];
const check = (ok, what, detail) => { if (ok) passed += 1; else failed += 1; console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok || detail === undefined ? '' : `\n       ${String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 2500)}`}`); return ok; };
const show = (title, text) => console.log(`     ${title}\n${text.split('\n').map((l) => `       | ${l}`).join('\n')}`);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Everything about rights, by a look of the proof's own: lists in one order, an empty list written out as what it means. */
const catalog = async (root) => (await root.query(`with acl as (
    select 'relation ' || c.oid::regclass as o, c.relowner::regrole::text as owner, coalesce(c.relacl, acldefault(case when c.relkind = 'S' then 's' else 'r' end::"char", c.relowner)) as acl from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind in ('r','p','v','f','m','S') and n.nspname not in ('pg_catalog','information_schema') and n.nspname !~ '^pg_'
    union all select 'column ' || a.attrelid::regclass || '.' || a.attname, '', a.attacl from pg_attribute a where a.attacl is not null and a.attrelid::regclass::text !~ '^(pg_|information_schema)'
    union all select 'function ' || p.oid::regprocedure, p.proowner::regrole::text, coalesce(p.proacl, acldefault('f', p.proowner)) from pg_proc p where p.pronamespace in ('public'::regnamespace, 'storage'::regnamespace)
    union all select 'default ' || concat_ws(' ', d.defaclrole::regrole, d.defaclnamespace::regnamespace, d.defaclobjtype), '', d.defaclacl from pg_default_acl d
    union all select 'schema ' || n.nspname, n.nspowner::regrole::text, n.nspacl from pg_namespace n where n.nspacl is not null)
  select o || ' owner ' || owner || ' ' || coalesce((select string_agg(a::text, ' ' order by a::text) from aclexplode(acl) a), '') as line from acl
  union all select 'setting ' || setdatabase || ' ' || setrole || ' ' || (select string_agg(c, ' ' order by c) from unnest(setconfig) c) from pg_db_role_setting order by 1`)).rows.map((r) => r.line);

async function prove(proof) {
  const { ports, folder, name } = proof;
  const w = await pairs.start({ name, ports: { old: ports.old, fresh: ports.fresh }, oldImage: 'supabase' });
  const label = ['--label', `${pairs.LABEL}=${name}`];
  try {
    const { old: root, fresh } = w;
    const [client, therapist] = [(await root.query('select id from public.clients order by id limit 1')).rows[0].id, (await root.query('select id from public.psychologists order by id limit 1')).rows[0].id];
    const word = { api: crypto.randomBytes(18).toString('hex'), jwt: crypto.randomBytes(24).toString('hex'), back: crypto.randomBytes(18).toString('hex') };
    const env = { ...w.env, LOCAL_SERVICE_HOSTS: `${name}-old-link,${name}-new-link`, BACK_LOGIN_URL: `postgresql://koott_back:${word.back}@${name}-new-link:5432/koott`, SENDER_LOGIN_URL: w.env.OLD_DATABASE_URL.replace(/\/\/[^@]+@/, `//koott_sender:${word.back}@`) };
    const said = [];
    const command = (run) => async (...argv) => { const lines = []; const code = await run({ argv, env, out: (l) => lines.push(l) }); const text = lines.join('\n'); said.push(text); return { code, text }; };
    const [side, feed, copy] = [command(oldSide), command(back.run), async (...argv) => { const r = await w.copy(argv, env); said.push(r.text); return r; }];
    const its = command(senderLogin.run);
    const must = async (r) => { const got = await r; if (got.code) throw new Error(got.text); return got; };
    /** As the SQL window sends it: all of it in one go, in a new session of `postgres`. */
    const paste = async (sql, url = env.OLD_DATABASE_URL) => { const c = await w.open(url); try { await c.query(sql); return null; } catch (err) { await c.query('rollback'); return err.message; } finally { await c.end(); } };
    const postgres = () => w.open(env.OLD_DATABASE_URL);

    // ── The old system's doors: PostgREST and Storage, both signed in before anything is closed ──
    await (await postgres()).query('create schema made_up_api; grant usage on schema made_up_api to anon, authenticated, service_role');
    await root.query(`alter user authenticator with password '${word.api}'; alter user supabase_storage_admin with password '${word.api}'; alter user supabase_auth_admin with password '${word.api}'`);
    docker(['run', '-d', ...label, '--name', `${name}-rest`, '--network', `${name}-base`, '--memory', '256m', '-p', `127.0.0.1:${ports.rest}:3000`, '-e', 'PGRST_DB_URI', '-e', 'PGRST_JWT_SECRET', '-e', 'PGRST_DB_SCHEMAS=public,made_up_api', '-e', 'PGRST_DB_POOL=3', '-e', 'PGRST_DB_ANON_ROLE=anon', pairs.REST],
      { env: { ...process.env, PGRST_DB_URI: `postgresql://authenticator:${word.api}@${name}-old:5432/postgres`, PGRST_JWT_SECRET: word.jwt } });
    const [service, anon] = [roleToken('service_role', word.jwt), roleToken('anon', word.jwt)];
    docker(['run', '-d', ...label, '--name', `${name}-storage`, '--network', `${name}-base`, '--memory', '500m', '-p', `127.0.0.1:${ports.storage}:5000`, ...['DATABASE_URL', 'AUTH_JWT_SECRET', 'ANON_KEY', 'SERVICE_KEY'].flatMap((k) => ['-e', k]),
      '-e', 'STORAGE_BACKEND=file', '-e', 'FILE_STORAGE_BACKEND_PATH=/tmp/files', '-e', 'TENANT_ID=stub', '-e', 'GLOBAL_S3_BUCKET=stub', '-e', 'STORAGE_S3_REGION=local', '-e', 'FILE_SIZE_LIMIT=1000000', '-e', 'VECTOR_ENABLED=false', STORAGE_IMAGE],
    { env: { ...process.env, DATABASE_URL: `postgresql://supabase_storage_admin:${word.api}@${name}-old:5432/postgres`, AUTH_JWT_SECRET: word.jwt, ANON_KEY: anon, SERVICE_KEY: service } });
    const ask = async (url, method, body, key = service, type = 'application/json', schema = 'public') => {
      const res = await fetch(url, { method, headers: { authorization: `Bearer ${key}`, apikey: key, 'content-type': type, prefer: 'return=representation', 'content-profile': schema, 'accept-profile': schema }, ...(body !== undefined && { body: type === 'application/json' ? JSON.stringify(body) : body }), signal: AbortSignal.timeout(20000) });
      const text = await res.text();
      let got; try { got = JSON.parse(text); } catch { got = text; }
      return { status: res.status, code: got?.code, body: got };
    };
    const api = (what, method = 'GET', body = undefined, key = service) => ask(`http://127.0.0.1:${ports.rest}/${what}`, method, body, key);
    const beside = (what, method, body) => ask(`http://127.0.0.1:${ports.rest}/${what}`, method, body, service, undefined, 'made_up_api');
    const files = (what, method, body, type) => ask(`http://127.0.0.1:${ports.storage}/${what}`, method, body, service, type);
    const booking = (day) => ({ client_id: client, psychologist_id: therapist, scheduled_date: `2031-02-${day}`, scheduled_time: '10:00', status: 'booked', price: 1000 });
    let nth = 0;
    const upload = () => { nth += 1; return files(`object/profile-pictures/made-up-${nth}.txt`, 'POST', `made up ${nth}`, 'text/plain'); };
    await until('PostgREST', async () => (await api('sessions?limit=1')).status === 200, 60000);
    await until('Storage', async () => (await files('status', 'GET')).status === 200, 120000).catch((err) => { show('storage', docker(['logs', '--tail', '30', `${name}-storage`])); throw err; });
    const bucket = await files('bucket', 'POST', { id: 'profile-pictures', name: 'profile-pictures', public: true });
    check(bucket.status === 200 && (await upload()).status === 200, 'before: Storage takes a file through the service key', bucket);
    check(await paste('alter role supabase_storage_admin set default_transaction_read_only = off') !== null, `Supabase's \`postgres\` may not change Storage's own login: ${await paste('alter role supabase_storage_admin set default_transaction_read_only = off')}`);

    // ── Rights that are harder to give back than Supabase's own ─────────────────────────────────
    const chief = await postgres();
    await chief.query(`create role made_up_shop login; create role made_up_helper login; create role made_up_all login;
      grant insert (location), update (location, phone_number) on public.clients to made_up_shop; revoke insert, update, delete, truncate on public.audit_logs from anon;
      grant insert, select on public.event_pages to made_up_shop with grant option;
      grant made_up_shop to postgres; set role made_up_shop; grant insert on public.event_pages to made_up_helper; reset role;
      create view public.made_up_clients as select id, location from public.clients;
      create function public.made_up_book(who uuid) returns void language sql security definer as $f$ insert into public.sessions (client_id, psychologist_id, scheduled_date, scheduled_time, status, price) values (who, '${therapist}', '2031-02-20', '10:00', 'booked', 1) $f$;
      create procedure public.made_up_step(a int) language sql security definer as $f$ select 1 $f$;
      create function public.made_up_look() returns bigint language sql stable security definer as $f$ select count(*) from public.sessions $f$;
      notify pgrst, 'reload schema'`);
    await until('the new function', async () => (await api('rpc/made_up_look', 'POST', {})).status === 200, 30000);

    // ── The copy, and a database that only seems to be closed ────────────────────────────────────
    await root.query("update public.sessions set status = 'cancelled' where id = $1", [require('./productionRows').id('sessions', 7)]); // staff put the double booking right, days before
    await w.giveRights();
    await must(copy('start'));
    await until('the first load', async () => (await copy('status')).code === 0, 180000, 500);
    const before = await catalog(root);
    await root.query('alter database postgres set default_transaction_read_only = on');
    docker(['restart', '-t', '5', `${name}-rest`]);
    await until('PostgREST', async () => (await api('sessions?limit=1')).status === 200, 60000);
    const seems = await api('sessions', 'POST', booking('01'));
    const look1 = await side('look');
    check(seems.status === 201 && look1.code === 1 && /tried as service_role: a write was let in, in \d+ table/.test(look1.text) && !/is not on for the whole/.test(look1.text), 'the read-only default alone: a booking through the service key is WRITTEN, and look says not closed, because it tried', [seems, look1.text]);
    show('look, with the read-only default alone:', look1.text);
    check((await side('lines', `--keep=${path.join(folder, 'late')}`)).code === 1 && /the first lock is on already/.test(said.at(-1)) && !fs.existsSync(path.join(folder, 'late', FILE)), 'lines makes no file when a lock is on already', said.at(-1));
    await root.query('alter database postgres reset default_transaction_read_only');
    check(same(await catalog(root), before), 'and the proof put that back');

    // ── Days before: what will stand in the way ─────────────────────────────────────────────────
    const days = await side('look');
    check(days.code === 1 && /Nothing will stand in the way/.test(days.text) && /as on every day before the closing/.test(days.text), 'on a day before, look finds nothing that will stand in the way, and says calmly that nothing is closed yet', days.text);
    const told = ['Postgres: 1', "Supabase's setting supautils\\.privileged_role: ", 'public belong to: postgres \\(\\d+\\)', '\\(bypassrls\\): (yes|UNKNOWN)', 'session_replication_role\\): (yes|UNKNOWN)', 'beside postgres.*: made_up_helper \\(1 table\\(s\\), NOT KNOWN: find out whose it is\\), made_up_shop \\(2 table\\(s\\), NOT KNOWN.*supabase_storage_admin \\(\\d+ table\\(s\\), one of Supabase', 'would give back: NOT what is there now: anon may write in \\d+ of \\d+'];
    check(told.every((x) => new RegExp(x).test(days.text)) && /Nothing was tried, only read/.test(days.text) && !/TRIED as/.test(days.text) && same(await catalog(root), before), 'it tells the version, the settings, the owners, what `postgres` may do and which logins nobody knows, and it only read', [told.filter((x) => !new RegExp(x).test(days.text)), days.text]);
    const really = [await chief.query("begin; create role made_up_sender login bypassrls; alter role made_up_sender set session_replication_role = 'replica'").then(() => 'may', (err) => err.code)];
    await chief.query('rollback');
    check(really[0] === 'may' || !/\(bypassrls\): yes[^]*session_replication_role\): yes/.test(days.text), `what it says about the sender's own login is not better than what happens (${really[0]})`, days.text);
    show('look, on a day before:', days.text);
    await root.query('create role cli_login_postgres login noinherit in role postgres');
    await chief.query(`create view made_up_api.clients_v as select id, location from public.clients; grant select, update on made_up_api.clients_v to service_role;
      create function made_up_api.book() returns void language sql security definer as $f$ update public.clients set location = 'made up' where id = '${client}' $f$;
      create function made_up_api.after() returns trigger language plpgsql security definer as $f$ begin return null; end $f$; create table made_up_api.box (id int); grant insert on made_up_api.box to service_role;
      create trigger made_up_tell after insert on made_up_api.box for each row execute function made_up_api.after();
      create view made_up_api.safe with (security_invoker = true) as select id, location from public.clients; grant update on made_up_api.safe to service_role`);
    const four = [/the login cli_login_postgres may act as postgres/, /view made_up_api\.clients_v \(service_role\)/, /routine made_up_api\.book\(\) \(anon, authenticated, service_role\)/, /trigger made_up_tell on made_up_api\.box \(service_role\)/];
    const early1 = await side('look');
    check(four.every((x) => x.test(early1.text)) && /WILL STAND IN THE WAY/.test(early1.text) && !/api\.safe/.test(early1.text), 'look names them days before: a login that may act as postgres, a view, a routine and a trigger of another schema', early1.text);
    show('look, with four things in the way:', early1.text.split('\n').filter((l) => /STAND IN/.test(l)).join('\n'));
    const notMade = await side('lines', `--keep=${path.join(folder, 'inTheWay')}`);
    check(notMade.code === 1 && four.every((x) => x.test(notMade.text)) && !/begin read write/.test(notMade.text) && !fs.existsSync(path.join(folder, 'inTheWay', FILE)), 'lines names all of them, exit 1, saves nothing and prints no line', notMade.text);
    const mine = [await chief.query('revoke postgres from cli_login_postgres').then(() => 'done', (err) => err.code), await chief.query('drop role cli_login_postgres').then(() => 'done', (err) => err.code)];
    check(mine.every((x) => x === '42501'), 'and `postgres` can neither take that login away nor drop it', mine);
    await root.query('drop role cli_login_postgres');
    await chief.query('drop view made_up_api.clients_v, made_up_api.safe; drop function made_up_api.book(); drop table made_up_api.box; drop function made_up_api.after()');
    check(same(await catalog(root), before), 'and the proof put that back');

    // ── The lines ─────────────────────────────────────────────────────────────────────────────
    const keep = `--keep=${path.join(folder, 'night')}`;
    const made = await side('lines', keep);
    check(made.code === 0 && made.text.endsWith('left out";') && !/OPENS the old/.test(made.text) && same(await catalog(root), before), 'lines saves what opens again, prints what closes last and alone, and changes nothing', made.text.slice(-1500));
    const kept = fs.readFileSync(path.join(folder, 'night', FILE), 'utf8');
    check((await side('lines', keep)).code === 1 && /never written over/.test(said.at(-1)) && fs.readFileSync(path.join(folder, 'night', FILE), 'utf8') === kept, 'a second time it refuses, and the file is what it was', said.at(-1));
    const block = async (which, place = keep) => (await must(command((c) => oldSide({ ...c, env: { KOOTT_ENV: 'local' } }))('show', which, place))).text;
    const [close, open] = [await block('close'), await block('open')];
    show('the block that closes:', close);
    show('the block that opens again:', open);
    check(!Object.values(word).concat(w.secrets).some((s) => kept.includes(s) || said.some((t) => t.includes(s))), 'no password in the file, nor in anything printed');
    check(/for the login postgres/.test(await paste(close, w.superuser.old)) && same(await catalog(root), before), 'pasted with another login it stops, and nothing is changed');
    check(/another database than/.test(await paste(close.replace(/<> '\d+'/, "<> '1'"))) && same(await catalog(root), before), 'pasted into another project it stops, and nothing is changed');

    const cut = Math.floor(close.split('\n').length / 2);
    for (const [what, part] of [['first', close.split('\n').slice(0, cut)], ['second', close.split('\n').slice(cut)]]) {
      const answer = await paste(part.join('\n'));
      check(answer !== null && same(await catalog(root), before), `only the ${what} half pasted: an error (${answer}), and nothing is changed`, answer);
    }
    const idle = await postgres();

    // ── Closed, while others are at work ───────────────────────────────────────────────────────
    const early = [];
    for (const n of [0, 1]) { const c = await w.open(env.OLD_DATABASE_URL.replace(/\/\/[^@]+@/, `//authenticator:${word.api}@`)); early[n] = c; await c.query('begin read write; set local role service_role'); }
    const row = (c, day) => { const b = booking(day); return c.query(`insert into public.sessions (${Object.keys(b)}) values (${Object.keys(b).map((_, i) => `$${i + 1}`)}) returning id`, Object.values(b)); };
    const wrote = (await row(early[0], '02')).rows[0].id;
    await early[1].query('select count(*) from public.sessions');
    const began = Date.now();
    check(await paste(close) === null, `closed with the pasted lines, in ${Date.now() - began} ms, although two transactions were open`);
    const second = await row(early[1], '03').then(() => 'taken', (err) => err.code);
    check(second === '42501', 'a transaction from before that had not written yet is refused at its first write', second);
    const again = await row(early[0], '04').then(() => 'taken', (err) => err.code);
    check(again === '42501', 'and one that had written cannot write a second time', again);
    await early[0].query('rollback'); await early[1].query('rollback');
    // Once more, as a booking that is completed just after the closing.
    await paste(open); await early[0].query('begin read write; set local role service_role');
    const late = (await row(early[0], '05')).rows[0].id;
    await paste(close);
    const look2 = await side('look');
    check(look2.code === 1 && /session \d+ wrote before and is not done/.test(look2.text), 'look names the session that wrote before and is not done', look2.text);
    await early[0].query('commit');
    const look3 = await side('look');
    check(look3.code === 0 && /TRIED as anon, authenticated, service_role: a write in every table/.test(look3.text) && /^CLOSED: /m.test(look3.text), 'when it is done: CLOSED, exit 0, and it was tried as all three', look3.text);
    show('look, closed:', look3.text);
    const [oldTimes, newTimes] = [await command(times.run)('--old-side'), await command(times.run)()];
    check(oldTimes.code === 0 && /^Old side \(OLD_DATABASE_URL\): .*, reading only\nAll [1-9]\d* times are kept whole\.$/.test(oldTimes.text), 'times.js --old-side reads the closed old side, and says whom it asked', oldTimes.text);
    check(newTimes.code === 1 && /^Target: /.test(newTimes.text) && /is a time without time zone here, not text/.test(newTimes.text), 'without the word it looks at DATABASE_URL, the new side, and refuses it', newTimes.text);
    const wrongLines = [];
    const wrongOld = await times.run({ argv: ['--old-side'], env: { ...env, OLD_DATABASE_URL: env.DATABASE_URL }, out: (l) => wrongLines.push(l) });
    check(wrongOld === 1 && /not text\. This look is for the copy's source, not for the new database\.$/.test(wrongLines.at(-1)), '--old-side with the new side in OLD_DATABASE_URL refuses, and does not name its own word as the way out', wrongLines);
    const alive = await idle.query('update public.clients set location = location where false').then(() => 'let in', (err) => err.code);
    check(alive === 'let in' && /Open now with the login that may still write: .*pg_terminate_backend/.test(look3.text), 'a session of `postgres` from before the closing can still write, and look names such sessions', [alive, look3.text]);
    await idle.end();

    const tries = [await api('sessions', 'POST', booking('06')), await api(`sessions?id=eq.${late}`, 'PATCH', { price: 1 }), await api(`sessions?id=eq.${late}`, 'DELETE'), await api('rpc/made_up_book', 'POST', { who: client }), await api('made_up_clients?id=eq.' + client, 'PATCH', { location: 'x' }), await api('sessions', 'POST', booking('06'), anon)];
    check(tries.every((t) => t.code === '42501') && (await api('sessions?limit=1')).status === 200, `the service key, through connections from before: a new, a changed and a deleted booking, a function that writes as its owner, a view, and the public key: all refused (42501), reading goes on`, tries);
    const still = await upload();
    docker(['restart', '-t', '5', `${name}-storage`]);
    await until('Storage', async () => (await files('status', 'GET')).status === 200, 120000);
    const noFile = await upload();
    check(still.status === 200 && noFile.status !== 200 && /REFUSED by the first lock/.test(look3.text), `the lock on the whole database: Storage takes files until it connects anew, and then no more (HTTP ${noFile.status}); look says so`, [still, noFile]);
    show('Storage says:', JSON.stringify(noFile.body));

    // ── A table that comes later ───────────────────────────────────────────────────────────────
    const c = await postgres();
    await c.query('set default_transaction_read_only = off');
    await c.query('create table public.made_up_later (id int)');
    check((await side('look')).code === 0, 'a table `postgres` makes later is closed too: the default rights went as well', said.at(-1));
    await c.query('drop table public.made_up_later');
    await c.query(`create view made_up_api.clients_v as select id, location from public.clients; grant select, update on made_up_api.clients_v to service_role; create function made_up_api.book() returns void language sql security definer as $f$ update public.clients set location = 'made up' where id = '${client}' $f$`);
    docker(['restart', '-t', '5', `${name}-rest`]); // it does not listen for a new schema on a read-only database
    await until('PostgREST', async () => (await api('sessions?limit=1')).status === 200, 60000);
    const through = await beside('clients_v?id=eq.' + client, 'PATCH', { location: 'made up' });
    const called = await beside('rpc/book', 'POST', {});
    check(through.status === 200 && called.status === 204 && (await side('look')).code === 1 && /2 thing\(s\) in another schema write in public/.test(said.at(-1)), 'through a view and a function of another schema the service key does write, and look says NOT CLOSED and names both', [through, called, said.at(-1)]);
    await c.query('drop view made_up_api.clients_v; drop function made_up_api.book()');
    await root.query('set default_transaction_read_only = off');
    await root.query('create table public.made_up_later (id int)');
    check((await side('look')).code === 1 && /in 1 table\(s\), such as made_up_later/.test(said.at(-1)), 'a table somebody else makes later comes with rights to write, and look names it', said.at(-1));
    await root.query('drop table public.made_up_later; grant insert on public.sessions to made_up_all');
    check((await side('look')).code === 1 && /made_up_all has the right to write in 1 table\(s\), such as sessions/.test(said.at(-1)), 'and another login with a right of its own is named', said.at(-1));
    await root.query('revoke insert on public.sessions from made_up_all; create role made_up_member login in role postgres');
    check((await side('look')).code === 1 && /made_up_member/.test(said.at(-1)), 'and a login that may act as `postgres`', said.at(-1));
    await root.query('drop role made_up_member');

    // ── The copy and the return feed work on under the lock ───────────────────────────────────────
    await until('the last changes', async () => (await copy('status')).code === 0, 90000, 500);
    check((await fresh.query('select 1 from public.sessions where id = $1', [late])).rowCount === 1 && (await fresh.query('select 1 from public.sessions where id = $1', [wrote])).rowCount === 0, 'the first copy goes on under the lock: the booking completed just after the closing arrived, the one given up did not');
    await must(copy('stop'));
    const looked = await copy('compare');
    check(looked.code === 0, 'and both sides are the same', looked.text);
    const rights = command((x) => backRights.run({ ...x, env: { ...env, ADMIN_DATABASE_URL: w.admin } }));
    await fresh.query('alter role koott_admin replication');
    await must(rights());
    await must(feed('mark'));
    const rules = await w.step('rules', env.DATABASE_URL, ['--on']);
    if (rules.code) throw new Error(rules.text);
    await must(feed('start'));
    await until('the feed', async () => (await feed('status')).code === 0, 90000, 300);
    const opened = await copy('open');
    check(opened.code === 0 && /Is the old side closed\? TRIED as anon, authenticated, service_role/.test(opened.text), 'copy.js open opens the new side, and says that it tried the old one', opened.text);
    const b = booking('10');
    const { rows: [{ id: fromNew }] } = await fresh.query(`insert into public.sessions (${Object.keys(b)}) values (${Object.keys(b).map((_, i) => `$${i + 1}`)}) returning id`, Object.values(b));
    await until('the feed', async () => (await feed('status')).code === 0, 90000, 300);
    check((await root.query('select 1 from public.sessions where id = $1', [fromNew])).rowCount === 1 && (await side('look')).code === 0, 'the return feed writes a booking of the new side into the closed old one, which stays closed', said.at(-1));
    // The sender's own login, made while the database is closed, and its session as sender.js begins it.
    await must(its());
    const left = await side('look');
    check(left.code === 0 && /LEFT OVER\? .*koott_sender/.test(left.text) && /^CLOSED: .*Only this login, koott_sender and Supabase/m.test(left.text), 'koott_sender without a sender is named as left over, and the database counts as closed', left.text);
    const sender = await w.open(env.SENDER_LOGIN_URL);
    await require('../../scripts/database-copy/backSend').ready(sender);
    await sender.query("set application_name = 'made-up-shop'; begin");
    const sent = await row(sender, '11').then(() => 'written', (err) => err.code || err.message);
    const busy = await side('look');
    show('look, while somebody is signed in as koott_sender and a way back runs:', busy.text);
    check(sent === 'written' && busy.code === 0 && /Signed in as koott_sender, and may write: session \d+ \(from \S+, program made-up-shop, since .* India\)\. That is right only while a way back runs/.test(busy.text) && !/LEFT OVER/.test(busy.text), 'its session writes in the closed database; look names it, and that a way back runs', [sent, busy.text]);
    const address = env.DATABASE_URL;
    delete env.DATABASE_URL;
    const blind = await side('look');
    env.DATABASE_URL = address;
    check(blind.code === 1 && /whether a way back runs is not known/.test(blind.text) && !/^CLOSED/m.test(blind.text), 'without the new database look does not know whether a way back runs, and does not say closed', blind.text);
    await sender.query('rollback');
    await sender.end();
    await must(its('--away'));

    // ── The return ────────────────────────────────────────────────────────────────────────────
    await must(copy('close'));
    await must(feed('end', '--going-back'));
    check((await side('same', keep)).code === 1 && /MISSING \d+: /.test(said.at(-1)), 'same says that the rights are not back yet', said.at(-1).slice(0, 600));
    check(await paste(await block('open')) === null, 'opened again with the lines of the same file');
    const now = await catalog(root);
    check((await side('same', keep)).code === 0 && /^THE SAME: all \d+ rights/m.test(said.at(-1)), 'same: every right and setting is what it was', said.at(-1));
    check(same(now, before), `and by the proof's own look at the catalog: ${before.length} lines about tables, sequences, columns, functions, schemas, default rights, owners and settings are the same as before`, [now.filter((l) => !before.includes(l)).slice(0, 5), before.filter((l) => !now.includes(l)).slice(0, 5)]);
    const open1 = [await api('sessions', 'POST', booking('12')), await api('rpc/made_up_book', 'POST', { who: client })];
    check(open1.every((t) => t.status < 300) && (await side('look')).code === 1, 'the old system books again, through the connections it had', open1);
    // Pasted whole, the file only opens; and what was dropped since then stops nothing.
    await paste(close);
    const spare = await postgres();
    await spare.query('set default_transaction_read_only = off');
    await spare.query('drop view public.made_up_clients');
    const [whole, given] = [await paste(kept), await side('same', keep)];
    check(whole === null && given.code === 0 && /GONE since then.*public\.made_up_clients/.test(given.text) && (await api('sessions', 'POST', booking('15'))).status === 201, 'the file pasted whole opens again; a view that was dropped since then stops nothing and is named', [whole, given.text]);
    await chief.query('create view public.made_up_clients as select id, location from public.clients');
    // With neither the file nor the snippet: the lines written in ANSWERS.md.
    await paste(close);
    const usual = /```sql\n(begin read write;\ngrant insert[^`]*)```/.exec(fs.readFileSync(path.join(__dirname, '../../scripts/database-copy/ANSWERS.md'), 'utf8'))[1];
    check(await paste(usual) === null && (await api('sessions', 'POST', booking('16'))).status === 201 && (await side('look')).code === 1 && /as on every day before/.test(said.at(-1)), 'without file and snippet: the lines in ANSWERS.md let the old system book again', said.at(-1));
    await paste(open);
    await chief.query('revoke insert, update, delete, truncate on public.audit_logs from anon');
    check((await side('same', keep)).code === 0 && same(await catalog(root), before), 'and with the file everything is again as it was', said.at(-1).slice(0, 900));
    const notYet = await upload();
    const ended = await (await postgres()).query("select pg_terminate_backend(pid) from pg_stat_activity where usename = 'supabase_storage_admin'");
    const taken = await until('Storage', async () => { const f = await upload(); return f.status === 200 && f; }, 30000);
    check(notYet.status !== 200 && ended.rowCount > 0 && taken.status === 200, 'Storage takes files again once it connects anew: `postgres` may end its sessions', [notYet, ended.rowCount]);

    // ── The other form: files go on ────────────────────────────────────────────────────────────
    const { wholeOf } = require('../../scripts/database-copy/look');
    const rows = await wholeOf(root);
    const keep2 = `--keep=${path.join(folder, 'files')}`;
    await must(its()); // this time the sender's login is there before the closing
    check((await side('lines', keep2, '--files-go-on')).code === 0, 'lines --files-go-on', said.at(-1).slice(-500));
    const close2 = await block('close', keep2);
    show('its lines about the first lock:', close2.split('\n').filter((l) => /read_only/.test(l)).join('\n'));
    check(await paste(close2) === null, 'pasted');
    const goesOn = await w.open(env.SENDER_LOGIN_URL);
    await goesOn.query('set default_transaction_read_only = off; begin');
    const wroteOn = await row(goesOn, '17').then(() => 'written', (err) => err.code || err.message);
    const stranger = await side('look');
    show('look, while somebody is signed in as koott_sender and no way back runs:', stranger.text);
    check(stranger.code === 1 && /koott_sender is signed in, and no way back runs/.test(stranger.text) && !/^CLOSED/m.test(stranger.text), 'somebody signed in as koott_sender when no way back runs: not closed', stranger.text);
    await goesOn.query('rollback');
    await goesOn.end();
    const saved2 = fs.readFileSync(path.join(keep2.slice('--keep='.length), FILE), 'utf8');
    check(wroteOn === 'written' && (await side('look')).code === 0 && !/koott_sender/.test(saved2), 'the closing leaves the sender\'s login its rights, and the saved state does not know it', [wroteOn, said.at(-1)]);
    await must(its('--away'));
    docker(['restart', '-t', '5', `${name}-rest`, `${name}-storage`]);
    await until('PostgREST', async () => (await api('sessions?limit=1')).status === 200, 60000);
    await until('Storage', async () => (await files('status', 'GET')).status === 200, 120000);
    const [file, refusedOne, look4] = [await upload(), await api('sessions', 'POST', booking('13')), await side('look')];
    check(file.status === 200 && refusedOne.code === '42501' && look4.code === 0 && /New files \(Supabase Storage\): still taken/.test(look4.text), 'files are taken, a booking is refused, and look says CLOSED', [file, refusedOne, look4.text]);
    const plain = await postgres();
    const hand = await plain.query('delete from public.sessions where false').then(() => 'let in', (err) => err.code);
    check(hand === '25006', 'a script that signs in as `postgres` and does not ask for writing is refused too', hand);
    check(await paste(await block('open', keep2)) === null && (await side('same', keep2)).code === 0 && same(await catalog(root), before), 'opened again: the rights are what they were');
    check(await wholeOf(root) === rows, 'closing, looking and opening changed no row: the hash back.js end keeps stays the same');
    check((await upload()).status === 200 && (await api('sessions', 'POST', booking('14'))).status === 201, 'and both take writes');
  } finally { await w.close(); }
}

const proof = require('./ownRun').ownRun('koott-old-side', { ports: { old: 55610, fresh: 55611, rest: 55612, storage: 55613 } });
prove(proof).then(() => { console.log(`${passed} checks passed, ${failed} failed`); process.exit(failed ? 1 : 0); }, (err) => { console.error(err); console.log(`${passed} checks passed, ${failed} failed, and it ended early`); process.exit(1); });
