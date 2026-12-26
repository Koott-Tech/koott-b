/**
 * Two Postgres servers of their own for the copy's proofs (story 2.1): `old`, production's
 * structure with made-up rows, and `new`, the same upgraded and migrated, empty. Everything made
 * here has one label; remove() goes by it. Ports on 127.0.0.1 only, 700 MB of memory each.
 *
 *   const pair = await start({ name, ports: { old, fresh }, size, limitMb, oldImage: 'supabase' });
 *   await pair.copy(['status'])        one command of scripts/database-copy: { code, text }
 *   pair.old, pair.fresh               superuser connections, for making and looking at rows
 *
 * The logins are what a hosted database gives, never a superuser: the old side's `postgres_like`
 * may make roles, stream changes and pass row security, as Supabase's `postgres`; the new side's
 * koott_owner is what scripts/bootstrap-database.js makes, plus what scripts/database-copy/rights.js gives.
 * As on AWS, the new server's log leaves out DETAIL and CONTEXT, and the commands get no COPY_LOG. Its address
 * is `logSetting`, for the proofs that read it all the same.
 * With oldImage 'supabase' the old side is Supabase's own server, and the login its own `postgres`.
 * With emptyOld the old side stays as the server made it: no table, no row.
 */
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { Client } = require('pg');
const { adminSql } = require('./stack');
const { docker } = require('./supabaseCopy');
const { fill, SMALL } = require('./madeUpProduction');
const { scramVerifier } = require('../../scripts/bootstrap-database');
const bootstrap = require('../../scripts/bootstrap-database');
const migrate = require('../../scripts/migrate');
const copy = require('../../scripts/database-copy/copy');
const rights = require('../../scripts/database-copy/rights');
const { NAME } = require('../../scripts/database-copy/sides');
const upgradeStep = (n) => require(`../../scripts/production-upgrade/${n}`);

const LABEL = 'in.koott.local-aws.copy-pair';
const IMAGE = 'postgres:17.12@sha256:1b1eb5b6a5814539681da4115da7c68dba070af277f94e0a771b05d3b2ff4b3a';
const SUPABASE = 'public.ecr.aws/supabase/postgres:17.11.0.018@sha256:7c31363a3f7434ff14945f1b8a4880e6eca8b362e197e88b87c476c77aa3cf8c';
const REST = 'postgrest/postgrest:v16.5@sha256:1347d7552b88f17832912c06afbf7c43209af6eeeb60834b04aae12c9bd9d5cc';
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

async function until(what, fn, ms = 60000, step = 250) {
  let last;
  for (const end = Date.now() + ms; Date.now() < end; await sleep(step)) {
    try { const got = await fn(); if (got) return got; } catch (err) { last = err; }
  }
  throw new Error(`waited ${ms / 1000} s for ${what}${last ? `: ${last.message}` : ''}`);
}

function remove(name) {
  const ours = ['--filter', `label=${LABEL}=${name}`];
  const ids = (args) => docker(args).split(/\s+/).filter(Boolean);
  const containers = ids(['ps', '-aq', ...ours]);
  if (containers.length) docker(['rm', '-f', '-v', ...containers]);
  const networks = ids(['network', 'ls', '-q', ...ours]);
  if (networks.length) docker(['network', 'rm', ...networks]);
}

async function start({ name, ports, size = SMALL, limitMb = 256, oldImage = 'plain', rest = null, emptyOld = false }) {
  remove(name); // what a stopped run left
  const secret = () => crypto.randomBytes(18).toString('hex');
  const word = { old: secret(), fresh: secret(), admin: secret(), owner: secret(), rest: secret(), oldOwner: secret(), copy: secret(), jwt: secret() };
  const label = ['--label', `${LABEL}=${name}`];
  const [base, link] = [`${name}-base`, `${name}-link`];
  docker(['network', 'create', ...label, base]);
  // With no way out of its own, so that Docker never serves this machine's ports through it: they stay when it is cut.
  docker(['network', 'create', '--internal', ...label, link]);
  const supabase = oldImage === 'supabase';
  const run = (side, image, port, more, env = {}) => docker(['run', '-d', ...label, '--name', `${name}-${side}`, '--network', base, '--memory', '700m', '--memory-swap', '700m', '-p', `127.0.0.1:${port}:5432`,
    '-e', 'POSTGRES_PASSWORD', ...Object.keys(env).flatMap((k) => ['-e', k]), image, ...more], { env: { ...process.env, POSTGRES_PASSWORD: word[side === 'old' ? 'old' : 'fresh'], ...env } });
  const settings = ['-c', 'wal_level=logical', '-c', 'shared_buffers=128MB', '-c', 'max_connections=60'];
  if (supabase) run('old', SUPABASE, ports.old, ['postgres', '-D', '/etc/postgresql', '-c', 'wal_level=logical'], { POSTGRES_HOST: '/var/run/postgresql', POSTGRES_INITDB_ARGS: '--allow-group-access --locale-provider=icu --encoding=UTF-8 --icu-locale=en_US.UTF-8' });
  else run('old', IMAGE, ports.old, ['postgres', ...settings, '-c', `max_slot_wal_keep_size=${limitMb}MB`, '-c', 'max_wal_size=256MB']);
  run('new', IMAGE, ports.fresh, ['postgres', ...settings, '-c', 'max_wal_size=512MB']);
  // The copy goes over a network of its own, so that a proof can cut it.
  ['old', 'new'].forEach((side) => docker(['network', 'connect', '--alias', `${name}-${side}-link`, link, `${name}-${side}`]));

  const clients = [];
  const open = async (url) => { const c = new Client({ connectionString: url, connectionTimeoutMillis: 5000 }); c.on('error', () => {}); await c.connect(); clients.push(c); return c; };
  const url = (user, password, port, db) => `postgresql://${user}:${password}@127.0.0.1:${port}/${db}`;
  const oldDb = supabase ? 'postgres' : 'old';
  const oldSuper = url(supabase ? 'supabase_admin' : 'postgres', word.old, ports.old, 'postgres');
  const freshSuper = url('postgres', word.fresh, ports.fresh, 'postgres');
  for (const u of [oldSuper, freshSuper]) await until('a server', async () => { const c = await open(u); await c.query('select 1'); return true; });
  await sleep(1500); // the image's first start restarts the server once
  const [oldAdmin, freshAdmin] = [await until('the old server', () => open(oldSuper)), await until('the new server', () => open(freshSuper))];

  if (!supabase) {
    await oldAdmin.query(`create role postgres_like login createrole createdb replication bypassrls password '${scramVerifier(word.oldOwner)}'`);
    await oldAdmin.query("create database old owner postgres_like template template0 encoding 'UTF8' locale_provider icu icu_locale 'en-US'");
  }
  // adminSql is for psql: its first line makes the role when it is missing.
  await freshAdmin.query('create role koott_admin');
  await freshAdmin.query(adminSql(word.admin).split('\n').slice(1).join('\n'));
  // As the RDS master user is expected to hold them.
  await freshAdmin.query('grant pg_create_subscription to koott_admin with admin option');
  const quiet = () => {};
  const must = async (what, code, lines) => { if (code) throw new Error(`${what}: ${lines.join('\n')}`); };
  for (const db of ['koott', 'fresh']) {
    const lines = [];
    await must('bootstrap', await bootstrap.run({ env: { KOOTT_ENV: 'local', ADMIN_DATABASE_URL: url('koott_admin', word.admin, ports.fresh, 'postgres'), DB_NAME: db, DB_OWNER_PASSWORD: word.owner, DB_AUTHENTICATOR_PASSWORD: word.rest }, out: (l) => lines.push(l) }), lines);
  }
  const owner = (db) => url('koott_owner', word.owner, ports.fresh, db);
  const env = {
    KOOTT_ENV: 'local', LOCAL_SERVICE_HOSTS: `${name}-old-link`,
    OLD_DATABASE_URL: supabase ? url('postgres', word.old, ports.old, 'postgres') : url('postgres_like', word.oldOwner, ports.old, oldDb),
    DATABASE_URL: owner('koott'), FRESH_DATABASE_URL: owner('fresh'),
    COPY_LOGIN_URL: `postgresql://${NAME}:${word.copy}@${name}-old-link:5432/${oldDb}`,
  };
  const step = async (what, database, argv = []) => {
    const lines = [];
    const code = await upgradeStep(what).run({ argv, env: { ...env, DATABASE_URL: database }, out: (l) => lines.push(l) });
    return { code, text: lines.join('\n') };
  };
  const good = async (what, database) => { const r = await step(what, database); if (r.code) throw new Error(`${what}: ${r.text}`); };
  if (!supabase) { const c = await open(oldSuper.replace(/\/postgres$/, '/old')); await c.query('create schema extensions; grant all on schema extensions to postgres_like'); }
  if (supabase && !emptyOld) await supabaseStructure(env.OLD_DATABASE_URL, open);
  if (!supabase && !emptyOld) await good('rebuild', env.OLD_DATABASE_URL);
  await good('rebuild', env.DATABASE_URL);
  await good('upgrade', env.DATABASE_URL);
  for (const db of ['koott', 'fresh']) { const lines = []; await must('migrate', await migrate.run({ argv: [], connectionString: owner(db), out: (l) => lines.push(l) }), lines); }

  const old = await open(oldSuper.replace(/\/postgres$/, `/${oldDb}`));
  const fresh = await open(freshSuper.replace(/\/postgres$/, '/koott'));
  await fresh.query("alter system set log_error_verbosity = 'terse'"); // not in the start command, which a proof could not change
  await fresh.query('select pg_reload_conf()');
  await fresh.query('grant execute on function pg_catalog.pg_replication_origin_progress(text, boolean) to koott_admin'); // as the RDS master user is expected to hold it
  const rows = emptyOld ? 0 : await fill(old, size);
  let api = null;
  if (rest) {
    docker(['run', '-d', ...label, '--name', `${name}-rest`, '--network', base, '--memory', '256m', '-p', `127.0.0.1:${rest}:3000`, '-e', 'PGRST_DB_URI', '-e', 'PGRST_JWT_SECRET', '-e', 'PGRST_DB_SCHEMAS=public', '-e', 'PGRST_DB_EXTRA_SEARCH_PATH=public,extensions', '-e', 'PGRST_DB_ANON_ROLE=anon', REST],
      { env: { ...process.env, PGRST_DB_URI: `postgresql://authenticator:${word.rest}@${name}-new:5432/koott`, PGRST_JWT_SECRET: word.jwt } });
    api = { url: `http://127.0.0.1:${rest}`, key: require('./stack').roleToken('service_role', word.jwt) };
    await until('PostgREST', async () => (await fetch(`${api.url}/users?limit=1`, { headers: { authorization: `Bearer ${api.key}` }, signal: AbortSignal.timeout(3000) })).ok);
  }
  quiet();
  return {
    name, env, old, fresh, rows, api, open, step, owner, secrets: Object.values(word),
    admin: url('koott_admin', word.admin, ports.fresh, 'koott'),
    superuser: { old: oldSuper.replace(/\/postgres$/, `/${oldDb}`), fresh: freshSuper.replace(/\/postgres$/, '/koott') },
    logSetting: `container:${name}-new`,
    /** What the new server's admin does once, with its own command. */
    giveRights: async () => {
      const lines = [];
      const code = await rights.run({ argv: [], env: { ...env, ADMIN_DATABASE_URL: url('koott_admin', word.admin, ports.fresh, 'koott') }, out: (l) => lines.push(l) });
      if (code) throw new Error(`rights: ${lines.join('\n')}`);
      return lines.join('\n');
    },
    /** One command of the copy, as its person runs it. */
    copy: async (argv, more = {}) => {
      const lines = [];
      const code = await copy.run({ argv, env: { ...env, ...more }, out: (l) => lines.push(l) });
      return { code, text: lines.join('\n') };
    },
    log: () => { const r = spawnSync('docker', ['logs', `${name}-new`], { encoding: 'utf8', timeout: 60000, maxBuffer: 1 << 28 }); return r.stdout + r.stderr; },
    oldLog: () => { const r = spawnSync('docker', ['logs', `${name}-old`], { encoding: 'utf8', timeout: 60000, maxBuffer: 1 << 28 }); return r.stdout + r.stderr; },
    server: (action, side) => docker([action, ...(['start', 'kill'].includes(action) ? [] : ['-t', '20']), `${name}-${side}`]),
    cut: () => docker(['network', 'disconnect', link, `${name}-old`]),
    mend: () => docker(['network', 'connect', '--alias', `${name}-old-link`, link, `${name}-old`]),
    close: async () => { await Promise.all(clients.map((c) => c.end().catch(() => {}))); remove(name); },
  };
}

/** Production's structure inside Supabase's own database, whose sort order and extras rebuild.js refuses. */
async function supabaseStructure(connectionString, open) {
  const { statements } = require('../../scripts/production-upgrade/rebuild');
  const { loadProduction, withAssumedDefaults } = require('../../scripts/production-upgrade/structure');
  const c = await open(connectionString);
  await c.query('begin');
  await c.query("select set_config('search_path', 'public, extensions', true)");
  for (const sql of statements(withAssumedDefaults(loadProduction()).production)) await c.query(sql);
  await c.query('commit');
}

module.exports = { start, remove, until, sleep, LABEL, IMAGE, SUPABASE, REST };
