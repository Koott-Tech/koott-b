#!/usr/bin/env node
/**
 * Proves deploy/release/once.js for the database production is copied into (stories 2.4, 2.1 and 10.2): the same
 * commands in the order of infra/README.md, against the made-up AWS of __tests__/support/awsWorld.cjs, whose one-off
 * tasks really run here, on a Postgres of this proof's own.
 *
 *   node deploy/local-aws/onceProof.js                  each task as a process of this Mac; about 2 minutes
 *   ONCE_IMAGE=<image of koott-b> node …/onceProof.js   each in a container of that image, as ECS starts it: read-only disk,
 *                                                       user 1000, 512 MB. The image has to be here already
 *
 *   node deploy/local-aws/onceProof.js next             another try after a return to the old system: onceNext.js; not with ONCE_IMAGE
 *
 * A task gets what its definition says and nothing else: the plain words, and the secrets it names, read from where
 * they stand, and only when the role that starts it may read that place (infra/lib/services.js). The environment is
 * called production all the way, so every command needs --allow-production here as there.
 * At the end releases with a made-up new migration, by the release's own target (targets/aws.js) and its own words:
 * koott_fresh goes along, so the check and the start of the copy still pass. Then a broken koott_fresh in every state
 * the row of the opening can have, without and with a person's word, and every fault koott_fresh can have. Last a
 * koott_fresh that is gone: made again after a release, before and after the opening, with koott as it was.
 * In each of these states also `release-task.js opened`: only before the first opening may a release pass without therapists.
 * And one of each email, to a made-up mail server on this Mac (support/mailStandin.cjs), which counts what comes for whom.
 * Not shown by it: that AWS takes any of this, and what a real RDS lets its admin give.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { Client } = require('pg');
const stack = require('./stack');
const { ownRun, onFreePorts } = require('./ownRun');
const { productionRows, insertRows, id } = require('./productionRows');
const { createAws } = require('../../__tests__/support/awsWorld.cjs');
const { run: once } = require('../release/once');
const { runWithFresh, FRESH_SAYS } = require('../../scripts/migrate');
const { noteOpening, forgetOpening } = require('../../scripts/database-copy/notes');
const { scramVerifier } = require('../../scripts/bootstrap-database');
const rebuild = require('../../scripts/production-upgrade/rebuild');
const { copiedTables } = require('../../scripts/production-upgrade/check');
const { loadProduction } = require('../../scripts/production-upgrade/structure');

const run = ownRun('koott-once-proof', { plain: [55740, 55741] });
const ROOT = path.join(__dirname, '..', '..');
const IMAGE = process.env.ONCE_IMAGE;
const NEXT = process.argv[2] === 'next';
const COMMIT = 'c'.repeat(40);
/** As infra/lib/services.js gives them. */
const MAY_READ = { 'role/once': ['api', 'bootstrap', 'task/BACK_LOGIN_URL'], 'role/x': ['api', 'task'] };

/** A mail server in a process of its own: a task that runs holds this one up. `heard()` → { logins, to } so far. */
const MAILBOX = 'mailbox@koott.test';
async function mailServer() {
  const child = spawn(process.execPath, ['-e', `const { authority, mailServer } = require(${JSON.stringify(path.join(ROOT, '__tests__/support/mailStandin.cjs'))});
    const say = (x) => process.stdout.write(JSON.stringify(x) + '\\n');
    mailServer({ tls: authority().certificate({ name: 'localhost' }) }).then((s) => { say(s.port); process.stdin.on('data', () => say({ logins: s.got.logins.length, to: s.got.mails.map((m) => m.to.join()) })).on('end', () => process.exit(0)); });`], { stdio: ['pipe', 'pipe', 'inherit'] });
  const lines = require('readline').createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const next = async () => JSON.parse((await lines.next()).value);
  return { port: await next(), heard: () => { child.stdin.write('?\n'); return next(); }, close: () => child.stdin.end() };
}

/** A migration of a later release. A copied table is not touched by it. */
const LATER = '9999_made_up_by_once_proof.sql';
const LATER_SQL = 'create table public.made_up_by_once_proof (id int primary key);\nalter table public.made_up_by_once_proof enable row level security;\nrevoke all on table public.made_up_by_once_proof from anon, authenticated;\n';
/** Where the code of a one-off task stands: of a later release it is this checkout and that one file more. */
let code = ROOT;
let more = [];
function laterRelease(folder) {
  const file = path.join(folder, LATER);
  fs.writeFileSync(file, LATER_SQL);
  if (IMAGE) { more = ['-v', `${file}:/app/supabase/migrations/${LATER}:ro`]; return; }
  code = path.join(folder, 'koott-b');
  fs.cpSync(ROOT, code, { recursive: true, filter: (from) => !/^(node_modules|\.git|infra|\.env.*)$/.test(path.relative(ROOT, from)) });
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(code, 'node_modules'));
  fs.copyFileSync(file, path.join(code, 'supabase/migrations', LATER));
}

let failed = 0; let passed = 0;
function check(ok, what, detail = '') {
  if (ok) passed += 1; else failed += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok ? '' : `\n     ${detail}`}`);
}

async function prove(s, clients, folder, env) {
  const port = run.plain.dbPort;
  const url = (user, password, name) => `postgresql://${user}:${password}@127.0.0.1:${port}/${name}`;
  const open = async (name, user = 'postgres', password = s.DB_SUPERUSER_PASSWORD) => { const c = new Client({ connectionString: url(user, password, name) }); c.on('error', () => {}); await c.connect(); clients.push(c); return c; };
  const root = await open('postgres');
  // As the RDS master user is expected to hold them, and may give them on.
  await root.query('grant pg_create_subscription to koott_admin with admin option');
  // The old side: production's structure with made-up rows, and a login as Supabase's `postgres`.
  await root.query(`create role postgres_like login createrole createdb replication bypassrls password '${scramVerifier(s.PGRST_JWT_SECRET)}'`);
  await root.query("create database old owner postgres_like template template0 encoding 'UTF8' locale_provider icu icu_locale 'en-US'");
  const old = await open('old');
  await old.query('create schema extensions authorization postgres_like');
  const said = [];
  if (await rebuild.run({ argv: [], env: { KOOTT_ENV: 'local', DATABASE_URL: url('postgres_like', s.PGRST_JWT_SECRET, 'old') }, out: (l) => said.push(l) })) throw new Error(said.join('\n'));
  await insertRows(old, productionRows(loadProduction()));

  // ── The made-up AWS ──────────────────────────────────────────────────────────────────────
  const w = createAws('production');
  w.outputs = [{ OutputKey: 'OnceRole', OutputValue: 'arn:aws:iam::x:role/once' }];
  w.scheduler = () => {};
  const never = () => { throw new Error('a service was looked after'); };
  w.define(w.n.task, 'task', 'x@sha256:none', { environment: [{ name: 'KOOTT_ENV', value: 'production' }, { name: 'TRUST_PROXY_HOPS', value: '2' }] });
  w.images.set(`koott-b:first-${COMMIT}`, 'sha256:first');
  ['api', 'jobs', 'site'].forEach((app) => w.param('running', app, 'none'));
  const secret = (key, value) => w.param(...key.split('/'), value, 'SecureString');
  const drop = (...keys) => keys.forEach((k) => w.params.delete(`/koott/production/${k}`));
  const passwords = [s.DB_ADMIN_PASSWORD, s.DB_OWNER_PASSWORD, s.DB_AUTHENTICATOR_PASSWORD, s.PGRST_JWT_SECRET, s.DB_SUPERUSER_PASSWORD];
  secret('api/DATABASE_URL', url('koott_owner', s.DB_OWNER_PASSWORD, 'koott'));
  secret('api/JWT_SECRET', 'made-up-value-jwt');
  secret('bootstrap/ADMIN_DATABASE_URL', url('koott_admin', s.DB_ADMIN_PASSWORD, 'postgres'));
  secret('bootstrap/DB_OWNER_PASSWORD', s.DB_OWNER_PASSWORD);
  secret('bootstrap/DB_AUTHENTICATOR_PASSWORD', s.DB_AUTHENTICATOR_PASSWORD);

  let started = 0;
  w.oneOff = (command) => {
    started += 1;
    const d = [...w.definitions.values()].at(-1); // registered just before
    const [c] = d.containerDefinitions;
    const env = Object.fromEntries(c.environment.map((e) => [e.name, e.value]));
    const role = d.executionRoleArn.slice(d.executionRoleArn.lastIndexOf(':') + 1);
    for (const { name, valueFrom } of c.secrets) {
      if (![valueFrom.split('/')[3], valueFrom.split('/').slice(3).join('/')].some((at) => MAY_READ[role].includes(at))) return { code: null, out: `AccessDenied: ${role} may not read ${valueFrom}` };
      env[name] = w.params.get(valueFrom).at(-1).Value;
    }
    const spoken = JSON.stringify(d);
    if (passwords.some((p) => spoken.includes(p))) return { code: null, out: 'A PASSWORD STANDS IN THE TASK DEFINITION' };
    const options = { encoding: 'utf8', timeout: 5 * 60000, killSignal: 'SIGKILL', maxBuffer: 1 << 26 };
    if (!IMAGE) {
      const [, ...args] = command;
      const r = spawnSync(process.execPath, ['--require', path.join(ROOT, '__tests__/support/noDotenv.cjs'), ...args], { ...options, cwd: code, env: { PATH: process.env.PATH, NODE_ENV: 'production', ...env } });
      return { code: r.status, out: `${r.stdout}${r.stderr}`.trim() };
    }
    // Inside, the database is its neighbour. COPY_LOGIN_URL is read by the database's own server, not here.
    for (const [k, v] of Object.entries(env)) if (k !== 'COPY_LOGIN_URL') env[k] = v.replace(`@127.0.0.1:${port}/`, '@db:5432/');
    const r = spawnSync('docker', ['run', '--rm', '--pull', 'never', '--init', '--name', `${run.name}-task`, '--network', `${run.name}_default`, '--read-only', '--user', '1000:1000', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--memory', '512m',
      ...more, ...Object.keys(env).flatMap((k) => ['-e', k]), IMAGE, ...command], { ...options, env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env } });
    return { code: r.status, out: `${r.stdout}${r.stderr}`.trim() };
  };
  const everything = [];
  const saidNothing = () => {
    const all = everything.join('\n');
    check(!passwords.some((p) => all.includes(p)) && !/postgresql:\/\/|@koott\.test/.test(all), 'no password and no address was printed');
  };
  /** One command as the user types it: { code, text, ran }. */
  const go = async (...words) => {
    const lines = []; const before = started;
    const code = await once({ argv: [...words, '--target', 'production', '--commit', COMMIT, '--allow-production'], call: w.callAs('a-person'), say: (l) => lines.push(l), sleep: w.sleep, now: () => w.time, build: { buildApi: never } });
    everything.push(...lines);
    return { code, text: lines.join('\n'), ran: started - before };
  };
  const is = async (what, words, code, pattern, ran = 1) => { const r = await go(...words); check(r.code === code && r.ran === ran && pattern.test(r.text), `once.js ${words.join(' ')}: ${what}, exit code ${code}`, `exit ${r.code}, ${r.ran} task(s)\n     ${r.text}`); return r; };
  const tables = async (name) => { const c = await open(name); return Number((await c.query("select count(*) as n from information_schema.tables where table_schema = 'public'")).rows[0].n); };

  if (NEXT) {
    await require('./onceNext')({ s, run, ROOT, COMMIT, w, is, go, check, open, url, secret, drop, root, old, passwords, everything, port,
      compose: (words) => stack.compose(run.plain, words, { env, stdio: 'ignore' }) });
    saidNothing();
    return;
  }

  // ── In the order of infra/README.md, with each step out of order first ───────────────────
  await is('the logins and the database', ['bootstrap'], 0, /database koott now says that it is production[^]*Still stored under \/koott\/production\/bootstrap\/: ADMIN_DATABASE_URL\.[^]*DELETE NOW[^\n]*DB_AUTHENTICATOR_PASSWORD, \/koott\/production\/bootstrap\/DB_OWNER_PASSWORD\.$/);
  drop('bootstrap/DB_OWNER_PASSWORD', 'bootstrap/DB_AUTHENTICATOR_PASSWORD');
  await is('a second one, without the two passwords', ['bootstrap-fresh'], 0, /made database koott_fresh/);
  await is('refused on the empty database', ['migrate'], 1, /not production's structure, upgraded/);
  await is('refused before rebuild', ['upgrade'], 1, /not production's structure \(/);
  await is('refused before upgrade', ['rights'], 1, /no schema production_upgrade[^]*Still stored/);
  check(await tables('koott') === 0, 'after the four that came too early the database is still empty');
  await is('the structure', ['rebuild'], 0, /Rebuilt 41 tables, empty/);
  await is('a second time refused', ['rebuild'], 1, /already has 41 table/);
  await is('still refused between the two', ['migrate'], 1, /not production's structure, upgraded/);
  await is('made ready', ['upgrade'], 0, /Upgraded production's empty structure/);
  await is('a second time changes nothing', ['upgrade'], 0, /Already upgraded\. Nothing was changed/);
  await is('refused when the admin itself may not ask how far a copy has come', ['rights'], 1, /may not call pg_replication_origin_progress[^]*Still stored/);
  // Whether Amazon's master user may is not known (infra/README.md). Here the server's superuser lets it, in this database.
  await (await open('koott')).query('grant execute on function pg_replication_origin_progress(text, boolean) to koott_admin');
  await is('the two rights, with the address stored for bootstrap', ['rights'], 0, /koott_owner may now make the subscription[^]*DELETE NOW[^\n]*ADMIN_DATABASE_URL\. Then have Secrets Manager/);
  drop('bootstrap/ADMIN_DATABASE_URL');
  await is('refused once the admin\'s address is gone', ['rights'], 1, /bootstrap\/ADMIN_DATABASE_URL is not stored\. .*Nothing was started/, 0);
  const migrated = await is('every migration', ['migrate'], 0, /Applied \d+ migration\(s\)/);
  check(!/DELETE NOW|Still stored/.test(migrated.text), 'with nothing left under bootstrap the last lines say nothing of it', migrated.text);
  await is('refused without the second address', ['check'], 1, /task\/FRESH_DATABASE_URL is not stored/, 0);
  secret('task/FRESH_DATABASE_URL', url('koott_owner', s.DB_OWNER_PASSWORD, 'koott'));
  await is('refused when its address names the other database', ['migrate-fresh'], 1, /does not name the database koott_fresh/);
  secret('task/FRESH_DATABASE_URL', url('koott_owner', s.DB_OWNER_PASSWORD, 'koott_fresh'));
  await is('the migrations alone', ['migrate-fresh'], 0, /Applied \d+ migration\(s\)/);
  const checked = await is('every difference is answered', ['check'], 0, /All \d+ differences are answered; 5 rule\(s\) off\./);
  check(!/NOT CHECKED/.test(checked.text), 'the check had the second database beside it', checked.text);

  // ── One of each email ────────────────────────────────────────────────────────────────────
  const mail = await mailServer();
  clients.push({ end: async () => mail.close() });
  passwords.push('made-up-mail-word');
  await is('refused without the login', ['emails'], 1, /EMAIL_USER, EMAIL_PASSWORD, FRONTEND_URL\. When/, 0);
  // From inside a container this Mac has another name.
  Object.entries({ EMAIL_USER: MAILBOX, SMTP_HOST: IMAGE ? 'host.docker.internal' : '127.0.0.1', SMTP_PORT: String(mail.port), SMTP_ALLOW_UNVERIFIED: 'on', FRONTEND_URL: 'https://koott.example', COMPANY_ADMIN_EMAIL: 'staff@koott.test', EMAILS_OFF: 'on' }).forEach(([k, v]) => w.param('api', k, v));
  secret('api/EMAIL_PASSWORD', 'made-up-mail-word');
  await is('refused by the script while emails are off', ['emails'], 2, /Refused: EMAILS_OFF is on/);
  check((await mail.heard()).logins === 0, 'the mail server heard nothing');
  drop('api/EMAILS_OFF');
  const emailsGo = async (when, times) => {
    await is(`${when}, one of each`, ['emails'], 0, /(\d+) emails with made-up people now go to the mailbox koott-b sends from\.[^]*\b(\d+) of \2 were sent\./);
    const { to } = await mail.heard();
    check(to.length === 59 * times && to.every((t) => t === MAILBOX), `${when}: 59 came, all for that mailbox`, `${to.length}: ${[...new Set(to)].join()}`);
  };
  await emailsGo('before the first release', 1);

  // ── The copy ─────────────────────────────────────────────────────────────────────────────
  secret('task/OLD_DATABASE_URL', url('postgres_like', s.PGRST_JWT_SECRET, 'old'));
  // By its name in the network: from 127.0.0.1 this server asks for no password, and Postgres wants a subscription to use one.
  secret('task/COPY_LOGIN_URL', `postgresql://koott_copy:${s.DB_AUTHENTICATOR_PASSWORD}@db:5432/old`);
  await is('nothing there', ['copy', 'status'], 0, /NO COPY/);
  await is('refused while a release would not know of it', ['copy', 'start'], 1, /database-copy is not "on"/, 0);
  w.param('release', 'database-copy', 'on');
  await is('begins', ['copy', 'start'], 0, /The copy has started: 37 tables/);
  let r;
  for (let i = 0; i < 30; i += 1) { r = await go('copy', 'status'); if (r.code !== 3) break; await new Promise((done) => { setTimeout(done, 1000); }); }
  check(r.code === 0 && /HEALTHY[^]*copy\.behind/.test(r.text), 'once.js copy status: HEALTHY, exit code 0', r.text);
  await is('both sides are the same', ['copy', 'compare'], 0, /match: \d+ rows in 37 table/);
  const fresh = await open('koott');
  const lost = id('sessions', 3);
  await fresh.query('begin');
  await fresh.query('set local session_replication_role = replica');
  await fresh.query('delete from public.sessions where id = $1', [lost]);
  await fresh.query('commit');
  await is('a lost row is named', ['copy', 'compare', 'sessions'], 1, new RegExp(`missing on the new side: ${lost}`));
  await is('and brought back', ['copy', 'repair', 'sessions', lost], 0, /./);
  await is('and all is the same again', ['copy', 'compare'], 0, /match: \d+ rows/);

  // ── With production's rows in it nothing may make it again ───────────────────────────────
  for (const what of ['bootstrap', 'rebuild', 'upgrade', 'migrate']) await is('refused while the copy runs', [what], 1, /says that the database copy runs/, 0);
  const rows = async () => Number((await fresh.query('select (select count(*) from public.sessions) + (select count(*) from public.clients) as n')).rows[0].n);
  const before = await rows();
  w.param('release', 'database-copy', 'off');
  await is('refused by the database itself, whatever the word says', ['rebuild'], 1, /already has \d+ table/);
  await is('changes nothing', ['upgrade'], 0, /Already upgraded/);
  check(before > 0 && await rows() === before, `the ${before} copied rows looked at are still there`);
  await is('is taken away', ['copy', 'remove', '--leave=all'], 0, /Removed, and looked at again/);

  await root.query("create database other owner koott_owner template template0 encoding 'UTF8' locale_provider icu icu_locale 'en-US'");
  secret('api/DATABASE_URL', url('koott_owner', s.DB_OWNER_PASSWORD, 'other'));
  await is('refused: nobody says what this database is', ['rebuild'], 1, /does not say that it is production/);
  await root.query("comment on database other is 'koott environment: staging'");
  await is('refused: it says that it is staging', ['rebuild'], 1, /says that it is staging, and KOOTT_ENV is production/);
  check(await tables('other') === 0, 'and it is still empty');

  w.param('running', 'api', 'koott-production-api:7');
  for (const words of [['bootstrap'], ['rebuild'], ['upgrade'], ['rights'], ['migrate'], ['check'], ['copy', 'start'], ['copy', 'status']]) await is('refused after a release', words, 1, /There was a release already/, 0);

  // ── Releases between the preparation and the night ───────────────────────────────────────
  secret('api/DATABASE_URL', url('koott_owner', s.DB_OWNER_PASSWORD, 'koott'));
  laterRelease(folder);
  const release = w.target('asha');
  /** A release's own one-off task, as deploy/release/steps.js starts it. */
  const task = async (what, words, wanted, pattern) => {
    const r = await release.task({ id: 'sha256:first' }, ['node', ...words, '--allow-production'], { ms: 15 * 60000 });
    everything.push(r.out);
    check(r.code === wanted && pattern.test(r.out), `a release's task, ${words.join(' ')}: ${what}, exit code ${wanted}`, `exit ${r.code} ${r.why || ''}\n     ${r.out}`);
  };
  const has = async () => { const found = []; for (const name of ['koott', 'koott_fresh']) { const c = await open(name); found.push((await c.query('select count(*)::int as n from public.schema_migrations where file_name = $1', [LATER])).rows[0].n); await c.end(); clients.pop(); } return found.join(); };
  // Empty again, as after the preparation: the copy begins with no row on the new side.
  await (await open('koott')).query(`set session_replication_role = replica; truncate ${copiedTables().map((t) => `public."${t}"`).join(', ')} cascade`);
  drop('task/FRESH_DATABASE_URL');
  await task('without the second address only the database itself', ['scripts/migrate.js'], 0, /^applied 9999_made_up/m);
  secret('task/FRESH_DATABASE_URL', url('koott_owner', s.DB_OWNER_PASSWORD, 'koott_fresh'));
  check(await has() === '1,0', 'koott_fresh is behind', await has());
  await task('refused, koott_fresh is behind', ['scripts/database-copy/copy.js', 'start'], 1, /check\.js does not pass\. Nothing was started/);
  await task('with it stored the next release brings koott_fresh up', ['scripts/migrate.js'], 0, /First koott_fresh[^]*applied 9999_made_up[^]*Now the database itself[^]*Nothing to apply/);
  check(await has() === '1,1', 'both have it', await has());
  await (await open('koott')).query(`drop table public.made_up_by_once_proof; delete from public.schema_migrations where file_name = '${LATER}'`);
  await (await open('koott_fresh')).query(`drop table public.made_up_by_once_proof; delete from public.schema_migrations where file_name = '${LATER}'`);
  await task('one release, both databases', ['scripts/migrate.js'], 0, /First koott_fresh[^]*applied 9999_made_up[^]*Now the database itself[^]*applied 9999_made_up/);
  await task('every difference is answered', ['scripts/production-upgrade/check.js'], 0, /All \d+ differences are answered; 5 rule\(s\) off\.$/);
  /** What a release goes by when no therapist and no post is there yet (scripts/release-task.js). It takes no flag. */
  const opened = async (what, line) => { const r = await release.task({ id: 'sha256:first' }, ['node', 'scripts/release-task.js', 'opened']); everything.push(r.out); check(r.code === (/^NOT/.test(line) ? 1 : 0) && r.out.split('\n').some((l) => l.startsWith(line)), `was the site opened? ${what}: ${line}`, `exit ${r.code}\n     ${r.out}`); };
  await opened('before the copy', 'NEVER OPENED.');
  await task('begins', ['scripts/database-copy/copy.js', 'start'], 0, /The copy has started: 37 tables/);
  let last;
  for (let i = 0; i < 30; i += 1) { last = await release.task({ id: 'sha256:first' }, ['node', 'scripts/database-copy/copy.js', 'status', '--allow-production']); if (last.code !== 3) break; await new Promise((done) => { setTimeout(done, 1000); }); }
  check(last.code === 0 && /HEALTHY/.test(last.out), "a release's task, copy.js status: HEALTHY, exit code 0", last.out);
  await task('both sides are the same', ['scripts/database-copy/copy.js', 'compare'], 0, /match: \d+ rows/);

  // ── A koott_fresh that cannot be brought up, by what the row of the opening says ───────────
  const own = await open('koott'); const locks = await open('koott'); const second = await open('koott_fresh');
  const asOwner = await open('koott', 'koott_owner', s.DB_OWNER_PASSWORD);
  const copy = (...words) => release.task({ id: 'sha256:first' }, ['node', 'scripts/database-copy/copy.js', ...words, '--allow-production']);
  const without = async () => { for (const c of [own, second]) await c.query(`drop table if exists public.made_up_by_once_proof; delete from public.schema_migrations where file_name = '${LATER}'`); };
  const right = url('koott_owner', s.DB_OWNER_PASSWORD, 'koott_fresh'); const gone = right.replace(`:${port}/`, ':1/');
  /** One release beside a koott_fresh that is not reachable: does it stop, with koott as it was, or go on and say so? */
  const beside = async (what, words, goesOn, why = /./) => {
    await without();
    const r = await release.task({ id: 'sha256:first' }, ['node', 'scripts/migrate.js', ...words, '--allow-production'], { ms: 60000 });
    everything.push(r.out);
    const is = [r.code, r.out.split('\n').at(-1), await has()];
    check(why.test(r.out) && JSON.stringify(is) === JSON.stringify(goesOn ? [0, FRESH_SAYS.behind, '1,0'] : [1, FRESH_SAYS.stopped, '0,0']), `koott_fresh away, ${what}${words.length ? ', with the word' : ''}: ${goesOn ? 'koott is migrated, exit code 0, said' : 'stopped, koott untouched'}`, `${JSON.stringify(is)}\n     ${r.out}`);
  };
  secret('task/FRESH_DATABASE_URL', gone);
  const states = [
    ['the first copy runs', async () => {}, false],
    ['the copy is only stopped', () => copy('stop'), false],
    // copy.js open asks for the whole switch (proveCopy.js shows it). What it writes and a return deletes, by its own functions:
    ['opened', () => noteOpening(asOwner), true],
    ['closed again', () => copy('close'), true],
    ['the row is locked away (timeout)', async () => {}, false,
      // For longer than the 5 seconds of the question. Held on, it would hold up the migrations themselves too, as a lock on any table does.
      () => locks.query('begin; lock table public.old_system_handover in access exclusive mode; select pg_sleep(12); commit'), /could not be read \(canceling statement due to statement timeout\)/],
    ['the row may not be read (42501)', () => own.query('revoke select on public.old_system_handover from koott_owner'), false, undefined, /could not be read \(permission denied/],
    ['the row is deleted by a return', async () => { await own.query('grant select on public.old_system_handover to koott_owner'); return copy('resume', '--old-system-leads-again', '--yes'); }, false],
    ['the copy is removed', () => copy('remove', '--leave=all'), false],
    ['no table', () => own.query('alter table public.old_system_handover rename to old_system_handover_away'), false],
    ['never a copy, and no row', () => own.query('alter table public.old_system_handover_away rename to old_system_handover'), false],
  ];
  const SAYS = { 'the row is deleted by a return': 'RETURNED.', 'the copy is removed': 'RETURNED.', 'never a copy, and no row': 'RETURNED.', 'the first copy runs': 'NEVER OPENED.', 'the copy is only stopped': 'NEVER OPENED.', 'the row may not be read (42501)': 'NOT KNOWN', 'no table': 'NOT KNOWN' };
  for (const [what, make, wasOpened, lock, why] of states) {
    const made = await make();
    check(!made || made.code === undefined || made.code === 0, `made: ${what}`, made?.out);
    if (!lock) await opened(what, SAYS[what] || 'OPENED.');
    for (const words of [[], ['--fresh-may-wait']]) {
      const held = lock?.();
      if (held) await new Promise((done) => { setTimeout(done, 500); });
      await beside(what, words, wasOpened || words.length > 0, why);
      await held;
    }
  }

  // ── After the opening, every fault of koott_fresh ──────────────────────────────────────────
  await noteOpening(asOwner);
  await beside('opened', [], true);
  secret('task/FRESH_DATABASE_URL', url('koott_owner', s.DB_OWNER_PASSWORD, 'other'));
  await beside('opened, and its address names another database', [], true);
  secret('task/FRESH_DATABASE_URL', right);
  /** In this process, with a shorter time than the two minutes. */
  const inside = async (what, pattern, { freshMs = 3000, dir = path.join(code, 'supabase/migrations'), after = '1,0' } = {}) => {
    const lines = []; const began = Date.now();
    const exit = await runWithFresh({ argv: ['--allow-production'], connectionString: url('koott_owner', s.DB_OWNER_PASSWORD, 'koott'), source: { KOOTT_ENV: 'production', FRESH_DATABASE_URL: right }, dir, freshMs, out: (l) => lines.push(l) });
    const took = Date.now() - began; everything.push(...lines);
    check(exit === 0 && lines.at(-1) === FRESH_SAYS.behind && pattern.test(lines.join('\n')) && took < 15000 && await has() === after, `opened, ${what}: koott is migrated, exit code 0, said, in time`, `${exit}, ${took} ms, ${await has()}\n     ${lines.join('\n     ')}`);
  };
  const files = path.join(folder, 'migrations');
  fs.cpSync(path.join(ROOT, 'supabase/migrations'), files, { recursive: true });
  fs.writeFileSync(path.join(files, LATER), LATER_SQL);
  await without();
  await second.query('select pg_advisory_lock($1::int, $2::int)', [0x6b6d6967, 1]);
  await inside('koott_fresh is locked by another run', /not done within 3 s/, { dir: files });
  await second.query('select pg_advisory_unlock($1::int, $2::int)', [0x6b6d6967, 1]);
  await without();
  await second.query('create table public.made_up_by_once_proof (id int)');
  await inside('a file fails in koott_fresh', /FAILED 9999_made_up_by_once_proof\.sql: .*already exists/, { dir: files });
  await without();
  await own.query('create table public.made_up_by_once_proof (id int)');
  await task('opened, and a file fails in koott itself: the release stops, and koott_fresh was not begun', ['scripts/migrate.js'], 1, /^FAILED 9999_made_up_by_once_proof\.sql(?![^]*(Now koott_fresh|KOOTT_FRESH))/m);
  await without();
  // Slow only there: in koott it is done at once.
  fs.writeFileSync(path.join(files, LATER), `do $$ begin if current_database() = 'koott_fresh' then perform pg_sleep(60); end if; end $$;\n${LATER_SQL}`);
  await inside('a file is slow in koott_fresh', /not done within 3 s|statement timeout/, { dir: files });
  await second.query("select pg_terminate_backend(pid) from pg_stat_activity where datname = 'koott_fresh' and application_name = 'koott-migrate'");
  await without();
  await root.query("select pg_terminate_backend(pid) from pg_stat_activity where datname = 'koott_fresh'");
  await root.query('alter database koott_fresh rename to koott_fresh_away');
  await task('koott_fresh is gone', ['scripts/migrate.js'], 0, /database "koott_fresh" does not exist[^]*KOOTT_FRESH IS BEHIND/);
  await root.query('alter database koott_fresh_away rename to koott_fresh');
  check(await has() === '1,0', 'koott has it and koott_fresh has not', await has());

  // ── The command that the warning names ───────────────────────────────────────────────────────
  await is('refused, no release has a record', ['migrate-fresh'], 1, /No release here has a record/, 0);
  w.images.set(`koott-b:${COMMIT}`, 'sha256:first');
  w.files.set(`${w.n.records}/releases/r1.json`, JSON.stringify({ id: 'r1', kind: 'release', state: 'good', images: { api: { ref: `koott-b:${COMMIT}`, id: 'sha256:first', commit: COMMIT } }, steps: [{ step: 'The database changes', seconds: 1 }] }));
  await is('brings koott_fresh up after a release', ['migrate-fresh'], 0, /applied 9999_made_up/);
  check(await has() === '1,1', 'both have it again', await has());

  // ── koott_fresh is gone: made again, before the opening while the copy is on, and after it ─────
  const koott = async () => (await own.query(`select (select jsonb_agg(m order by file_name) from public.schema_migrations m)::text
    || (select jsonb_agg(c order by table_name, ordinal_position) from information_schema.columns c where table_schema = 'public')::text
    || (select jsonb_agg(p order by p.oid) from pg_proc p where pronamespace = 'public'::regnamespace)::text
    || (select count(*) from public.sessions) || shobj_description((select oid from pg_database where datname = 'koott'), 'pg_database')
    || (select jsonb_agg(x order by x.rolname) from (select rolname, rolpassword, rolbypassrls, rolsuper, rolcreaterole, rolcreatedb, rolreplication, (select setconfig from pg_db_role_setting where setrole = r.oid and setdatabase = 0) as its from pg_authid r where rolname !~ '^pg_') x)::text
    || (select jsonb_agg(a order by a.oid) from (select oid, relname, relacl::text, relrowsecurity from pg_class where relnamespace = 'public'::regnamespace) a)::text as is`)).rows[0].is;
  await own.query("set timezone = 'UTC'");
  for (const [when, make] of [['before the opening', () => forgetOpening(asOwner)], ['after the opening', () => noteOpening(asOwner)]]) {
    await make();
    w.param('release', 'database-copy', 'on');
    await root.query('drop database koott_fresh with (force)');
    const was = await koott();
    await is(`${when}: gone, and this alone does not bring it back`, ['migrate-fresh'], 1, /database "koott_fresh" does not exist/);
    await is(`${when}: without the admin's address`, ['bootstrap-fresh'], 1, /bootstrap\/ADMIN_DATABASE_URL is not stored/, 0);
    secret('bootstrap/ADMIN_DATABASE_URL', url('koott_admin', s.DB_ADMIN_PASSWORD, 'postgres'));
    await is(`${when}: made again`, ['bootstrap-fresh'], 0, /made database koott_fresh[^]*koott_fresh now says that it is production[^]*\nDELETE NOW[^\n]*ADMIN_DATABASE_URL\. Then have Secrets Manager[^\n]*$/);
    drop('bootstrap/ADMIN_DATABASE_URL');
    await is(`${when}: every file again`, ['migrate-fresh'], 0, /Applied \d+ migration\(s\)/);
    check(await has() === '1,1', `${when}: both have it again`, await has());
    check(typeof was === 'string' && await koott() === was, `${when}: koott's structure, ledger, mark, rights and logins are as they were`);
    await task(`${when}: every difference is answered with the new koott_fresh`, ['scripts/production-upgrade/check.js'], 0, /All \d+ differences are answered; 5 rule\(s\) off\.$/);
  }

  await emailsGo('after a release', 2);

  saidNothing();
}

async function main() {
  const began = Date.now();
  const clients = [];
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'koott-once-proof-'));
  const remove = () => stack.remove(run.plain, { stdio: 'ignore' });
  try {
    const [s, env] = onFreePorts(run.plain, ['dbPort'], () => {
      const made = stack.newSettings(run.plain);
      const its = { PATH: process.env.PATH, HOME: process.env.HOME, ...Object.fromEntries(Object.entries(made).map(([k, v]) => [k, String(v)])) };
      stack.compose(run.plain, ['up', '-d', '--wait', 'db'], { env: its, stdio: 'ignore' });
      return [made, its];
    }, remove);
    stack.compose(run.plain, ['exec', '-T', 'db', 'psql', '-q', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', 'postgres'], { env, input: stack.adminSql(s.DB_ADMIN_PASSWORD), stdio: ['pipe', 'ignore', 'inherit'] });
    await prove(s, clients, folder, env);
  } catch (err) {
    check(false, `stopped: ${err.stack}`);
  } finally {
    await Promise.all(clients.map((c) => c.end().catch(() => {})));
    fs.rmSync(folder, { recursive: true, force: true });
  }
  console.log(`${failed ? `${failed} FAILED, ` : 'All passed: '}${passed} checks in ${Math.round((Date.now() - began) / 1000)} s, ${IMAGE ? 'each task in a container of the image' : 'each task as a process of this Mac'}`);
  process.exit(failed ? 1 : 0);
}

main();
