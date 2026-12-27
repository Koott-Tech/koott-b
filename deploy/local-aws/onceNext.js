/**
 * The part `next` of onceProof.js: another try after a return to the old system (story 2.3). The first try goes the whole
 * way: prepared, copied, the way back marked and carried by the real sender, opened, a row the site wrote, and back. Then
 * once.js make-next, which first refuses at every moment that is too early, and goes on after being killed at three. Then the copy into koott_next, once the
 * database API reads that one too, and `koott` as it was, value by value. The commands after a release run as the
 * release's own one-off task, as there. Not shown: the release itself, between the two (releaseProof.js).
 */
const { spawn } = require('child_process');
const crypto = require('crypto');
const path = require('path');
const { REST } = require('./copyPair');
const { docker } = require('./supabaseCopy');

const SITE_ROW = '10000000-0000-4000-8000-000000000001';
const LATE_ROW = '10000000-0000-4000-8000-000000000002';
const wait = (ms) => new Promise((done) => { setTimeout(done, ms); });

/** Everything `koott` holds, of every table, and what the server says of it. */
const WHOLE = `select md5(string_agg(t.nspname || '.' || t.relname || (xpath('/row/x/text()', query_to_xml(format('select md5(coalesce(string_agg(r::text, chr(10) order by r::text), '''')) as x from %I.%I r', t.nspname, t.relname), false, true, '')))[1]::text, ' ' order by t.nspname, t.relname)) || count(*) as is
  from (select n.nspname, c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind = 'r' and n.nspname in ('public', 'production_upgrade')) t`;

module.exports = async function another({ s, run, ROOT, COMMIT, w, is, go, check, open, url, secret, drop, root, old, passwords, everything, compose, port }) {
  const release = w.target('asha');
  const task = async (what, words, wanted, pattern) => {
    const r = await release.task({ id: 'sha256:first' }, ['node', ...words, '--allow-production'], { ms: 15 * 60000 });
    everything.push(r.out);
    if (what) check(r.code === wanted && pattern.test(r.out), `a release's task, ${words.join(' ')}: ${what}, exit code ${wanted}`, `exit ${r.code} ${r.why || ''}\n     ${r.out}`);
    return r;
  };
  const copy = (what, words, wanted, pattern) => task(what, ['scripts/database-copy/copy.js', ...words], wanted, pattern);
  const back = (what, words, wanted, pattern) => task(what, ['scripts/database-copy/back.js', ...words], wanted, pattern);
  const until = async (what, file, pattern) => { let r; for (let i = 0; i < 40; i += 1) { r = await task(null, [file, 'status']); if (r.code === 0) break; await wait(1000); } check(r.code === 0 && pattern.test(r.out), what, r.out); };
  const admin = () => secret('bootstrap/ADMIN_DATABASE_URL', url('koott_admin', s.DB_ADMIN_PASSWORD, 'postgres'));
  /** Both locks of scripts/switch/old-side.js, for a server that no other project's roles are on. */
  const closeOld = async (on) => {
    await root.query(`alter database old ${on ? 'set default_transaction_read_only = on' : 'reset default_transaction_read_only'}`);
    await old.query('set default_transaction_read_only = off');
    await old.query(`do $$ declare r text; begin for r in select rolname from pg_roles where rolname in ('anon', 'authenticated', 'service_role') loop
      execute format('${on ? 'revoke insert, update, delete, truncate on all tables in schema public from' : 'grant insert, update, delete, truncate on all tables in schema public to'} %I', r); end loop; end $$`);
  };
  /** make-next's own script, killed as soon as `when` is true of what it said or did. → what it said */
  const killed = async (when) => {
    const env = { PATH: process.env.PATH, NODE_ENV: 'production', KOOTT_ENV: 'production', ADMIN_DATABASE_URL: url('koott_admin', s.DB_ADMIN_PASSWORD, 'postgres'), DATABASE_URL: url('koott_owner', s.DB_OWNER_PASSWORD, 'koott') };
    const child = spawn(process.execPath, ['--require', path.join(ROOT, '__tests__/support/noDotenv.cjs'), 'scripts/database-copy/nextDatabase.js', '--allow-production'], { cwd: ROOT, env });
    let said = ''; let over = false;
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (d) => { said += d; });
    const ended = new Promise((done) => { child.on('exit', (code, signal) => { over = true; done(signal); }); });
    while (!over && !(await when(() => said))) await wait(3);
    child.kill('SIGKILL');
    const signal = await ended;
    everything.push(said);
    return signal === 'SIGKILL' ? said : `not killed: ${said}`;
  };

  // ── The first try, prepared as infra/README.md says ──────────────────────────────────────
  const must = async (...words) => { const r = await go(...words); if (r.code) throw new Error(`${words.join(' ')}: ${r.text}`); };
  for (const what of ['bootstrap', 'bootstrap-fresh', 'rebuild', 'upgrade']) await must(what);
  // Whether Amazon's master user holds this by itself is not known (infra/README.md): in each database, so in the next one too.
  const mayAsk = async (name) => (await open(name)).query('grant execute on function pg_replication_origin_progress(text, boolean) to koott_admin');
  await mayAsk('koott');
  await must('rights');
  drop('bootstrap/ADMIN_DATABASE_URL', 'bootstrap/DB_OWNER_PASSWORD', 'bootstrap/DB_AUTHENTICATOR_PASSWORD');
  await must('migrate');
  secret('task/FRESH_DATABASE_URL', url('koott_owner', s.DB_OWNER_PASSWORD, 'koott_fresh'));
  await must('migrate-fresh');
  await must('check');
  compose(['up', '-d', '--wait', 'rest']);
  secret('api/DATABASE_API_KEY', s.DATABASE_API_KEY);
  w.param('api', 'DATABASE_API_URL', `http://127.0.0.1:${run.plain.restPort}`);

  // ── A release, the copy, the opening ─────────────────────────────────────────────────────
  w.param('running', 'api', 'koott-production-api:7');
  w.images.set(`koott-b:${COMMIT}`, 'sha256:first');
  w.files.set(`${w.n.records}/releases/r1.json`, JSON.stringify({ id: 'r1', kind: 'release', state: 'good', images: { api: { ref: `koott-b:${COMMIT}`, id: 'sha256:first', commit: COMMIT } }, steps: [{ step: 'The database changes', seconds: 1 }] }));
  const word = crypto.randomBytes(18).toString('hex'); passwords.push(word);
  secret('task/OLD_DATABASE_URL', url('postgres_like', s.PGRST_JWT_SECRET, 'old'));
  secret('task/COPY_LOGIN_URL', `postgresql://koott_copy:${s.DB_AUTHENTICATOR_PASSWORD}@db:5432/old`);
  secret('task/BACK_LOGIN_URL', url('koott_back', word, 'koott'));
  const senders = crypto.randomBytes(18).toString('hex'); passwords.push(senders);
  secret('task/SENDER_LOGIN_URL', url('koott_sender', senders, 'old'));
  await root.query('alter role koott_admin replication');
  await old.query('grant set on parameter session_replication_role to postgres_like'); // as Supabase's `postgres` may
  admin();
  await is('the login of the way back', ['back-rights'], 0, /The login koott_back is there/);
  drop('bootstrap/ADMIN_DATABASE_URL');
  await old.query("update public.sessions set status = 'cancelled' where id = $1", [require('./productionRows').id('sessions', 7)]); // else a rule of the switch names it
  w.param('release', 'database-copy', 'on');
  await copy('begins, the database API reads koott too', ['start'], 0, /The copy has started: 37 tables/);
  await until('the first copy: HEALTHY', 'scripts/database-copy/copy.js', /HEALTHY/);
  admin();
  await is('refused while the copy runs, before anything is started', ['make-next'], 1, /says that the database copy runs/, 0);
  w.param('release', 'database-copy', 'off');
  await is('refused by the script while the copy stands', ['make-next'], 1, /the earlier copy still stands[^]*Still stored/);
  await task('the sender\'s own login', ['scripts/database-copy/senderLogin.js'], 0, /./);
  await closeOld(true);
  await copy('', ['stop'], 0, /./);
  await copy('', ['fill-in', '--last'], 0, /./);
  await copy('both sides are the same', ['compare'], 0, /match: \d+ rows/);
  await back('the way back begins here', ['mark'], 0, /Marked: 37 tables/);
  await task('the five rules', ['scripts/production-upgrade/rules.js', '--on'], 0, /./);
  const sender = spawn(process.execPath, ['--require', path.join(ROOT, '__tests__/support/noDotenv.cjs'), 'scripts/database-copy/sender.js', '--allow-production'], { cwd: ROOT, stdio: 'ignore',
    env: { PATH: process.env.PATH, NODE_ENV: 'production', KOOTT_ENV: 'production', ...Object.fromEntries([['DATABASE_URL', 'api'], ['SENDER_LOGIN_URL', 'task'], ['BACK_LOGIN_URL', 'task']].map(([k, at]) => [k, w.params.get(`/koott/production/${at}/${k}`).at(-1).Value])) } });
  run.atEnd(() => sender.kill('SIGKILL'));
  const senderEnded = new Promise((done) => { sender.on('exit', done); });
  await back('the sender carries it', ['start'], 0, /The feed has started/);
  await until('the way back: ARRIVED', 'scripts/database-copy/back.js', /ARRIVED/);
  await copy('the site is open', ['open'], 0, /Open: 37 tables/);
  const site = await open('koott', 'koott_owner', s.DB_OWNER_PASSWORD);
  await site.query("insert into public.users (id, email, role) values ($1, 'site@example.invalid', 'client')", [SITE_ROW]);
  await site.query("insert into public.coupons (code, discount_value) values ('MADEUPNEXT', 10)");

  // ── The return ───────────────────────────────────────────────────────────────────────────
  await copy('', ['close'], 0, /Closed: 37/);
  await copy('', ['remove', '--leave=all'], 0, /Removed, and looked at again/);
  await is('refused while the site was opened and no way back ended', ['make-next'], 1, /the site was opened on koott, and no way back to the old system ended there since/);
  await until('the site\'s row has arrived', 'scripts/database-copy/back.js', /ARRIVED/);
  await back('the way back ends', ['end', '--going-back'], 0, /Removed, and looked at again/);
  check(await Promise.race([senderEnded, wait(20000).then(() => 'still runs')]) === 0, 'the sender ended by itself, exit code 0');
  check((await old.query('select 1 from public.users where id = $1', [SITE_ROW])).rowCount === 1, 'the old side has the row the site wrote');
  await copy('Koott stays here after all', ['open'], 0, /Open: 37 tables/);
  await is('refused once the site is open on koott again, though a way back had ended', ['make-next'], 1, /no way back to the old system ended there since/);
  await copy('', ['close'], 0, /Closed: 37/);
  await is('closed alone is no return', ['make-next'], 1, /no way back to the old system ended there since/);
  await back('back once more, with nothing to carry', ['end', '--going-back'], 0, /Removed, and looked at again/);
  await closeOld(false);
  await old.query("insert into public.users (id, email, role) values ($1, 'late@example.invalid', 'client')", [LATE_ROW]);
  await copy('for good', ['start', '--old-system-leads-again', '--yes'], 1, /kept as it is: neither emptied nor filled again/);

  // ── Another try ──────────────────────────────────────────────────────────────────────────
  const watch = await open('koott');
  const whole = async () => (await watch.query(WHOLE)).rows[0].is;
  const was = await whole();
  for (const step of ['rebuild', 'upgrade']) {
    const said = await killed((so) => so().includes(`koott_next, ${step}:`));
    check(!said.startsWith('not killed'), `killed at ${step}`, said);
  }
  await is('stops where the admin may not ask how far a copy has come', ['make-next'], 1, /koott_next, rights:[^]*may not call pg_replication_origin_progress[^]*rights did not end well[^]*It is needed until make-next has ended with 0/);
  await mayAsk('koott_next');
  const inNext = await open('koott_next');
  const said = await killed(async () => (await inNext.query("select 1 from public.expense_categories where name = 'Razorpay fees'").catch(() => ({}))).rowCount);
  const { rows: [{ last, left }] } = await inNext.query("select (select max(file_name) from public.schema_migrations) as last, (select count(*)::int from public.expense_categories) as left");
  check(!said.startsWith('not killed') && last < '0067' && left === 1, 'killed between migrations 0027 and 0067: the row of 0027 is there', `${last}, ${left}`);
  await is('goes on and ends well', ['make-next'], 0, /rights:[^]*Applied \d+ migration\(s\)[^]*jobs door is SHUT[^]*bookings door is SHUT[^]*differences are answered; 5 rule\(s\) off\.[^]*koott_next is ready[^]*DELETE NOW[^\n]*ADMIN_DATABASE_URL/);
  await is('again: nothing is made twice', ['make-next'], 0, /Nothing to apply[^]*koott_next is ready/);
  drop('bootstrap/ADMIN_DATABASE_URL');
  check(await whole() === was, 'koott is as it was, every value of every table');
  secret('api/DATABASE_URL', url('koott_owner', s.DB_OWNER_PASSWORD, 'koott_next'));
  w.param('release', 'database-copy', 'on');
  await task('a release finds nothing to change', ['scripts/migrate.js'], 0, /First koott_fresh[^]*Now the database itself[^]*koott_next[^]*Nothing to apply/);
  await copy('refused while the database API still reads koott', ['start'], 1, /reads another database than DATABASE_URL names/);
  compose(['rm', '-sf', 'rest']);
  const rest = `${run.name}-rest2`;
  run.atEnd(() => { try { docker(['rm', '-f', rest]); } catch { /* it was never made */ } });
  docker(['run', '-d', '--pull', 'never', '--name', rest, '--network', `${run.name}_default`, '--memory', '256m', '-p', `127.0.0.1:${run.plain.restPort}:3000`, '-e', 'PGRST_DB_URI', '-e', 'PGRST_JWT_SECRET', '-e', 'PGRST_DB_SCHEMAS=public', '-e', 'PGRST_DB_ANON_ROLE=anon', REST],
    { env: { ...process.env, PGRST_DB_URI: `postgresql://authenticator:${s.DB_AUTHENTICATOR_PASSWORD}@db:5432/koott_next`, PGRST_JWT_SECRET: s.PGRST_JWT_SECRET } });
  for (let i = 0; i < 40; i += 1) { if (await fetch(`http://127.0.0.1:${run.plain.restPort}/plans?limit=1`, { headers: { authorization: `Bearer ${s.DATABASE_API_KEY}` } }).then((r) => r.ok, () => false)) break; await wait(500); }
  await copy('begins as the first time', ['start'], 0, /\/koott_next[^]*The copy has started: 37 tables/);
  await until('the second copy: HEALTHY', 'scripts/database-copy/copy.js', /HEALTHY/);
  await copy('both sides are the same', ['compare'], 0, /match: \d+ rows in 37 table/);
  const next = await open('koott_next');
  const { rows } = await next.query('select id::text from public.users where id = any($1) order by 1', [[SITE_ROW, LATE_ROW]]);
  check(rows.length === 2, 'koott_next has what the site took in the first try and what the old system took since', JSON.stringify(rows));
  const { rows: [{ n, doors }] } = await next.query("select (select count(*)::int from public.coupons where code = 'MADEUPNEXT') as n, (select bookings || ' ' || jobs from public.switch_doors) as doors");
  check(n === 0 && doors === 'shut shut', 'the coupon only the new side had is not there, and both doors are shut', `${n}, ${doors}`);
  check(await whole() === was, 'koott is still as it was, every value of every table, with that coupon');

  // ── A third one ──────────────────────────────────────────────────────────────────────────
  admin();
  w.param('release', 'database-copy', 'off');
  await is('a third try is refused', ['make-next'], 1, /koott_next is the database in use, so it is not made again\. A third try needs a third name/);
  // The way back of the second try begins with the same command as the first.
  await is('the login of the way back, also for koott_next', ['back-rights'], 0, /The login koott_back is there/);
  const asBack = await open('koott_next', 'koott_back', word);
  check((await asBack.query('select current_database() as db')).rows[0].db === 'koott_next', 'that login gets into koott_next');
  check(port === run.plain.dbPort, 'all on one server');
};
