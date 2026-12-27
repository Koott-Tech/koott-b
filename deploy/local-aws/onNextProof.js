#!/usr/bin/env node
/**
 * Proves deploy/release/task.js and scripts/copy-trial/on-next.js together: the trial of the copy into koott_next on a beta
 * whose site stays on koott. The made-up AWS of __tests__/support/awsWorld.cjs, whose one-off tasks really run here,
 * on a Postgres of this proof's own.
 *
 *   node deploy/local-aws/onNextProof.js             each task as a process of this Mac; about 3 minutes
 *   node deploy/local-aws/onNextProof.js migration   the same start, then a release with a made-up new migration: what
 *                                                    refuses after it, copy migrate --next, and another round. That release
 *                                                    is a copy of this folder in the run's own, so no file is added here
 *
 * Shown: `koott` stays value by value; a copy command without --next can neither touch nor remove the trial, also while it
 * stands still; after copy remove --next, copy again --next begins anew. Not shown: Amazon and Supabase themselves.
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { Client } = require('pg');
const stack = require('./stack');
const { ownRun, onFreePorts } = require('./ownRun');
const { productionRows, insertRows } = require('./productionRows');
const { createAws } = require('../../__tests__/support/awsWorld.cjs');
const { run: once } = require('../release/once');
const { run: starter } = require('../release/task');
const { scramVerifier } = require('../../scripts/bootstrap-database');
const rebuild = require('../../scripts/production-upgrade/rebuild');
const { loadProduction } = require('../../scripts/production-upgrade/structure');

const own = ownRun('koott-on-next-proof', { plain: [55750, 55751] });
const ROOT = path.join(__dirname, '..', '..');
const COMMIT = 'c'.repeat(40);
let failed = 0; let passed = 0;
function check(ok, what, detail = '') {
  if (ok) passed += 1; else failed += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok ? '' : `\n     ${detail}`}`);
}
/** Everything a database holds in its own tables, as one word. */
const WHOLE = `select md5(string_agg(n.nspname || '.' || c.relname || (xpath('/row/x/text()', query_to_xml(format('select md5(coalesce(string_agg(r::text, chr(10) order by r::text), '''')) as x from %I.%I r', n.nspname, c.relname), false, true, '')))[1]::text, ' ' order by n.nspname, c.relname)) || count(*) as is
  from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind = 'r' and n.nspname not in ('pg_catalog', 'information_schema')`;

async function prove(s, clients) {
  const port = own.plain.dbPort;
  const url = (user, password, name) => `postgresql://${user}:${password}@127.0.0.1:${port}/${name}`;
  const open = async (name) => { const c = new Client({ connectionString: url('postgres', s.DB_SUPERUSER_PASSWORD, name) }); c.on('error', () => {}); await c.connect(); clients.push(c); return c; };
  const root = await open('postgres');
  await root.query('grant pg_create_subscription to koott_admin with admin option');
  await root.query(`create role postgres_like login createrole createdb replication bypassrls password '${scramVerifier(s.PGRST_JWT_SECRET)}'`);
  await root.query("create database old owner postgres_like template template0 encoding 'UTF8' locale_provider icu icu_locale 'en-US'");
  const old = await open('old');
  await old.query('create schema extensions authorization postgres_like');
  const said = [];
  if (await rebuild.run({ argv: [], env: { KOOTT_ENV: 'local', DATABASE_URL: url('postgres_like', s.PGRST_JWT_SECRET, 'old') }, out: (l) => said.push(l) })) throw new Error(said.join('\n'));
  await insertRows(old, productionRows(loadProduction()));

  // ── The beta ─────────────────────────────────────────────────────────────────────────────
  const w = createAws('staging');
  w.outputs = [{ OutputKey: 'OnceRole', OutputValue: 'arn:aws:iam::x:role/once' }];
  w.scheduler = () => {};
  w.define(w.n.task, 'task', 'x@sha256:none', { environment: [{ name: 'KOOTT_ENV', value: 'staging' }] });
  w.images.set(`koott-b:first-${COMMIT}`, 'sha256:first'); w.images.set(`koott-b:${COMMIT}`, 'sha256:first');
  ['api', 'jobs', 'site'].forEach((app) => w.param('running', app, 'none'));
  const secret = (key, value) => w.param(...key.split('/'), value, 'SecureString');
  const passwords = [s.DB_ADMIN_PASSWORD, s.DB_OWNER_PASSWORD, s.DB_AUTHENTICATOR_PASSWORD, s.PGRST_JWT_SECRET, s.DB_SUPERUSER_PASSWORD, 'c0py-'.repeat(5)];
  const owner = (name) => url('koott_owner', s.DB_OWNER_PASSWORD, name);
  secret('api/DATABASE_URL', owner('koott'));
  // Nothing answers there: whoever asked the database API would be refused.
  secret('api/DATABASE_API_KEY', s.DATABASE_API_KEY); w.param('api', 'DATABASE_API_URL', 'http://127.0.0.1:9');
  secret('bootstrap/ADMIN_DATABASE_URL', url('koott_admin', s.DB_ADMIN_PASSWORD, 'postgres'));
  secret('bootstrap/DB_OWNER_PASSWORD', s.DB_OWNER_PASSWORD);
  secret('bootstrap/DB_AUTHENTICATOR_PASSWORD', s.DB_AUTHENTICATOR_PASSWORD);
  secret('task/FRESH_DATABASE_URL', owner('koott_fresh'));
  let ran = []; let folder = ROOT; // the folder that stands for the image of the last release
  w.oneOff = (command, d) => {
    ran.push(command.slice(1).join(' '));
    const [c] = d.containerDefinitions;
    const env = Object.fromEntries(c.environment.filter((e) => e.value !== undefined).map((e) => [e.name, e.value]));
    for (const { name, valueFrom } of c.secrets) env[name] = w.params.get(valueFrom).at(-1).Value;
    const r = spawnSync(process.execPath, ['--require', path.join(ROOT, '__tests__/support/noDotenv.cjs'), ...command.slice(1)], { cwd: folder, encoding: 'utf8', timeout: 5 * 60000, killSignal: 'SIGKILL', maxBuffer: 1 << 26, env: { PATH: process.env.PATH, NODE_ENV: 'production', ...env } });
    return { code: r.status, out: `${r.stdout}${r.stderr}`.trim() };
  };
  const everything = [];
  const go = async (program, argv) => {
    const lines = []; ran = [];
    const code = await program({ argv, call: w.callAs('a-person'), say: (l) => lines.push(l), sleep: w.sleep, now: () => w.time });
    everything.push(...lines);
    return { code, text: lines.join('\n'), lines };
  };
  const must = async (what) => { const r = await go(once, [what, '--target', 'staging', '--commit', COMMIT]); if (r.code) throw new Error(r.text); };
  const task = (...words) => go(starter, [...words, '--target', 'staging']);
  const is = async (what, words, code, pattern) => {
    const r = await task(...words);
    check(r.code === code && pattern.test(r.text) && (!words.includes('--next') || r.lines[0] === 'INTO koott_next, the beta stays on koott.'), `${words.join(' ')}: ${what}, exit code ${code}`, `exit ${r.code}\n     ${r.text}`);
    return r;
  };
  for (const what of ['bootstrap', 'bootstrap-fresh', 'migrate', 'migrate-fresh']) await must(what);

  // ── Right after the first release ────────────────────────────────────────────────────────
  const release = async () => {
    const r = await w.target('asha').task({ id: 'sha256:first' }, ['node', 'scripts/migrate.js'], { ms: 15 * 60000 });
    if (r.code) throw new Error(r.out);
  };
  await release();
  w.param('running', 'api', 'koott-staging-api:7');
  w.files.set(`${w.n.records}/releases/r1.json`, JSON.stringify({ id: 'r1', kind: 'release', state: 'good', images: { api: { ref: `koott-b:${COMMIT}`, id: 'sha256:first', commit: COMMIT } }, changesWentIn: true }));
  await is('the answer of the beta', ['opened'], 1, /NOT KNOWN[^]*That is the right answer on the beta/);
  await is('without an old side it says so', ['copy', 'status'], 2, /did not know OLD_DATABASE_URL[^]*OLD_DATABASE_URL is not set/);
  await is('shows the same once more', ['last'], 2, /^copy status, on staging[^]*OLD_DATABASE_URL is not set/);
  secret('task/OLD_DATABASE_URL', url('postgres_like', s.PGRST_JWT_SECRET, 'old'));
  secret('task/COPY_LOGIN_URL', `postgresql://koott_copy:${'c0py-'.repeat(5)}@db:5432/old`); // by its name in the network: from 127.0.0.1 this server asks for no password
  await release();
  await is('with one, before the start', ['copy', 'status'], 0, /NO COPY/);
  await is('before make-next', ['copy', 'status', '--next'], 2, /there is no koott_next yet/);

  // ── The trial ────────────────────────────────────────────────────────────────────────────
  const koott = await open('koott');
  const whole = async () => (await koott.query(WHOLE)).rows[0].is;
  const was = await whole();
  const same = async (when) => { const now = await whole(); check(now === was, `koott is as it was, every value of every table: ${when}`, `${was}, ${now}`); };
  const first = await go(once, ['make-next', '--target', 'staging', '--commit', COMMIT]);
  check(first.code === 1 && /may not call pg_replication_origin_progress/.test(first.text), 'make-next stops where the admin may not ask how far a copy has come', first.text);
  await (await open('koott_next')).query('grant execute on function pg_replication_origin_progress(text, boolean) to koott_admin');
  const made = await go(once, ['make-next', '--target', 'staging', '--commit', COMMIT]);
  check(made.code === 0, 'once.js make-next on the beta', made.text);
  await is('empty', ['copy', 'status', '--next'], 0, /NO COPY/);
  await is('begins, and does not ask the database API', ['copy', 'start', '--next'], 0, /\/koott_next[^]*The copy has started: 37 tables/);
  const healthy = async (when) => { let r; for (let i = 0; i < 60; i += 1) { r = await task('copy', 'status', '--next'); if (r.code === 0) break; await new Promise((d) => { setTimeout(d, 1000); }); } check(r.code === 0 && /HEALTHY/.test(r.text), `copy status --next: HEALTHY ${when}`, r.text); };
  await healthy('after the start');
  await is('the values only the new system has', ['copy', 'fill-in', '--next'], 0, /Filled in \d+|Nothing was missing/);
  await is('both are the same', ['copy', 'compare', '--next'], 0, /match: \d+ rows in 37 table/);
  await is('has that comparison', ['copy', 'history', '--next'], 0, /Clean days in a row/);
  await same('while the copy runs into koott_next');

  if (process.argv[2] === 'migration') {
    // ── A release with a new migration ──────────────────────────────────────────────────────
    folder = path.join(own.folder, 'next-release');
    const LEFT_OUT = ['.git', 'node_modules', 'infra'];
    fs.cpSync(ROOT, folder, { recursive: true, filter: (from) => !LEFT_OUT.includes(path.relative(ROOT, from)) });
    fs.symlinkSync(fs.realpathSync(path.join(ROOT, 'node_modules')), path.join(folder, 'node_modules'));
    const FILE = '9999_made_up.sql';
    fs.writeFileSync(path.join(folder, 'supabase', 'migrations', FILE), 'create table public.made_up_later (id bigint primary key);\nalter table public.made_up_later enable row level security;\ncreate index made_up_later_idx on public.clients (id);\n');
    await release();
    const nextDb = await open('koott_next');
    const ledger = async (c) => (await c.query(`select count(*)::int as n, md5(string_agg(file_name || checksum, ' ' order by file_name)) as is, bool_or(file_name = $1) as has,
      md5(string_agg(s::text, ' ' order by file_name) filter (where file_name <> $1)) as earlier from public.schema_migrations s`, [FILE])).rows[0];
    const rows = async () => (await nextDb.query('select count(*)::int as n from public.clients')).rows[0].n;
    check((await ledger(koott)).has && !(await ledger(nextDb)).has, 'the release brought it into koott, not into koott_next');
    const after = await whole();
    await is('waits for the copy to be taken away', ['copy', 'migrate', '--next'], 2, /the copy into koott_next still stands[^]*Nothing was changed/);
    await is('taken away', ['copy', 'remove', '--next', '--leave=all'], 0, /Removed, and looked at again/);
    await is('refuses, and names the way on', ['copy', 'again', '--next'], 1, /does not have every migration[^]*copy migrate --next --target staging/);
    const refused = await go(once, ['make-next', '--target', 'staging', '--commit', COMMIT]);
    check(refused.code === 1 && /already holds rows[^]*copy migrate --next/.test(refused.text), 'make-next refuses too, and names the way on', refused.text);
    const [had, was] = [await rows(), await ledger(nextDb)];
    await nextDb.query('create table public.made_up_later (x int)'); // in the way of the new file
    await is('a file that fails there', ['copy', 'migrate', '--next'], 1, /9999_made_up\.sql[^]*does NOT have every migration\. koott was not touched/);
    check(!(await ledger(nextDb)).has, 'the file that failed is not in its ledger');
    await nextDb.query('drop table public.made_up_later');
    await is('brings it in', ['copy', 'migrate', '--next'], 0, /Applied 1 migration[^]*koott_next has every migration of this release/);
    const [here, there] = [await ledger(koott), await ledger(nextDb)];
    check(there.has && here.n === there.n && here.is === there.is, 'the ledgers of koott and koott_next name the same files, with the same checksums', JSON.stringify([here, there]));
    check(there.n === was.n + 1 && there.earlier === was.earlier, 'every earlier line of its ledger is as it was', JSON.stringify([was, there]));
    check(had > 0 && await rows() === had, 'the copied rows were left as they were', String(had));
    await is('has nothing more to do', ['copy', 'migrate', '--next'], 0, /koott_next has every migration/);
    await is('works again', ['copy', 'again', '--next'], 0, /Emptied: [1-9]\d* rows[^]*The copy has started: 37 tables/);
    await healthy('after the migration');
    await is('the values only the new system has, again', ['copy', 'fill-in', '--next'], 0, /Filled in \d+|Nothing was missing/);
    await is('every row is there', ['copy', 'compare', '--next'], 0, /match: [1-9]\d* rows in 37 table/);
    check(await rows() === had, 'as many clients as before', String(had));
    check(await whole() === after, 'koott is as the release left it, every value of every table');
    const lines = everything.join('\n');
    check(!passwords.some((p) => lines.includes(p)) && !/postgresql:\/\//.test(lines), 'no password and no address was printed');
    return;
  }

  // ── A command without --next ─────────────────────────────────────────────────────────────
  const trial = async () => {
    const { rows: [n] } = await root.query("select (select count(*)::int from pg_subscription where subname = 'koott_copy') as sub, (select count(*)::int from pg_replication_slots where slot_name = 'koott_copy') as slot, (select count(*)::int from pg_roles where rolname = 'koott_copy') as login");
    const { rows: [{ pub }] } = await old.query("select count(*)::int as pub from pg_publication where pubname = 'koott_copy'");
    return `${n.sub}${n.slot}${n.login}${pub}`;
  };
  const next = await open('koott_next');
  w.param('release', 'database-copy', 'on');
  for (const how of ['at work', 'standing still']) {
    if (how === 'standing still') {
      await next.query('alter subscription koott_copy disable');
      for (let i = 0; i < 100 && (await root.query("select 1 from pg_replication_slots where slot_name = 'koott_copy' and active")).rowCount; i += 1) await new Promise((d) => { setTimeout(d, 200); });
    }
    for (const [words, code] of [[['remove'], 1], [['remove', '--leave=all'], 1], [['start'], 1], [['fill-in'], 1], [['status'], 2], [['compare'], 2]]) {
      await is(`refused with the trial ${how}`, ['copy', ...words], code, /goes into koott_next, not into koott\. Nothing was changed/);
    }
    check(await trial() === '1111', `subscription, slot, login and publication of the trial are all there, ${how}`, await trial());
  }
  await next.query('alter subscription koott_copy enable');
  await healthy('after all that');
  await same('after the commands without --next');

  // ── Taken away, and begun anew ───────────────────────────────────────────────────────────
  await is('taken away', ['copy', 'remove', '--next', '--leave=all'], 0, /Removed, and looked at again/);
  check(await trial() === '0000', 'nothing of the trial is left on either side', await trial());
  await is('refuses the full koott_next', ['copy', 'start', '--next'], 1, /already holds rows/);
  await is('empties koott_next and begins anew', ['copy', 'again', '--next'], 0, /Emptied: [1-9]\d* rows[^]*The copy has started: 37 tables/);
  await healthy('after again');
  await is('the same once more', ['copy', 'compare', '--next'], 0, /match: \d+ rows in 37 table/);
  await is('taken away for good', ['copy', 'remove', '--next', '--leave=all'], 0, /Removed, and looked at again/);
  await same('at the end');
  const all = everything.join('\n');
  check(!passwords.some((p) => all.includes(p)) && !/postgresql:\/\//.test(all), 'no password and no address was printed');
}

async function main() {
  const began = Date.now();
  const clients = [];
  const remove = () => stack.remove(own.plain, { stdio: 'ignore' });
  try {
    const [s, env] = onFreePorts(own.plain, ['dbPort'], () => {
      const made = stack.newSettings(own.plain);
      const its = { PATH: process.env.PATH, HOME: process.env.HOME, ...Object.fromEntries(Object.entries(made).map(([k, v]) => [k, String(v)])) };
      stack.compose(own.plain, ['up', '-d', '--wait', 'db'], { env: its, stdio: 'ignore' });
      return [made, its];
    }, remove);
    stack.compose(own.plain, ['exec', '-T', 'db', 'psql', '-q', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', 'postgres'], { env, input: stack.adminSql(s.DB_ADMIN_PASSWORD), stdio: ['pipe', 'ignore', 'inherit'] });
    await prove(s, clients);
  } catch (err) {
    check(false, `stopped: ${err.stack}`);
  } finally {
    await Promise.all(clients.map((c) => c.end().catch(() => {})));
  }
  console.log(`${failed ? `${failed} FAILED, ` : 'All passed: '}${passed} checks in ${Math.round((Date.now() - began) / 1000)} s`);
  process.exit(failed ? 1 : 0);
}

main();
