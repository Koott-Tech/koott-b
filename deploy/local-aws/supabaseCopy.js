#!/usr/bin/env node
/**
 * An empty Supabase database of its own, with every migration, to compare plain Postgres with
 * (story 1.2): Supabase's Postgres image as its CLI starts it, and the PostgREST it runs. The
 * local Supabase (supabase_*_koott-b) is never touched.
 *
 *   node deploy/local-aws/supabaseCopy.js start    makes it; its settings go to .env.supabase
 *                                                  (git ignores it), with the names .env uses
 *   node deploy/local-aws/supabaseCopy.js remove   removes its two containers, network and data,
 *                                                  found by the label it gave them
 *
 * Needs the image the Supabase CLI already pulled (IMAGE). Ports on 127.0.0.1 only.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { Client } = require('pg');
const { roleToken } = require('./stack');
const { onFreePorts } = require('./ownRun');
const { scramVerifier } = require('../../scripts/bootstrap-database');
const migrate = require('../../scripts/migrate');

const IMAGE = 'public.ecr.aws/supabase/postgres:17.11.0.018@sha256:7c31363a3f7434ff14945f1b8a4880e6eca8b362e197e88b87c476c77aa3cf8c';
const REST_IMAGE = 'postgrest/postgrest:v16.5@sha256:1347d7552b88f17832912c06afbf7c43209af6eeeb60834b04aae12c9bd9d5cc';
const COPY = Object.freeze({ name: 'koott-local-aws-supabase', envFile: path.join(__dirname, '.env.supabase'), dbPort: 55433, restPort: 55431 });

/** On everything made here, with the copy's name; remove() goes by it, never by a container's name. */
const LABEL = 'in.koott.local-aws.supabase-copy';

const docker = (args, opts = {}) => {
  const r = spawnSync('docker', args, { encoding: 'utf8', timeout: 120000, ...opts });
  if (r.status !== 0) throw new Error(`docker ${args[0]} failed: ${r.stderr}`);
  return r.stdout || '';
};

/** Resolves once fn answers without an error, or throws its last error after a minute. */
async function until(fn, ms = 60000) {
  const end = Date.now() + ms;
  for (;;) {
    try { return await fn(); } catch (err) { if (Date.now() > end) throw err; }
    await new Promise((r) => { setTimeout(r, 250); });
  }
}

/** The empty database and its PostgREST. Returns the settings koott-b would use for it. */
async function start(copy = COPY) {
  const password = crypto.randomBytes(24).toString('hex');
  const secret = crypto.randomBytes(24).toString('hex');
  // Values go through the environment, not the command line.
  const env = (more) => ({ env: { ...process.env, ...more } });
  const label = ['--label', `${LABEL}=${copy.name}`];
  docker(['network', 'create', ...label, copy.name]);
  /** A container that could not get its port is there all the same: found by our label, and removed. */
  const onPort = (port, part, go) => onFreePorts(copy, [port], go, () => {
    const made = docker(['ps', '-aq', '--filter', `label=${LABEL}=${copy.name}`, '--filter', `name=^/${copy.name}-${part}$`]).trim();
    if (made) docker(['rm', '-f', '-v', made]);
  });
  onPort('dbPort', 'db', () => docker(['run', '-d', ...label, '--name', `${copy.name}-db`, '--network', copy.name, '--memory', '768m', '-p', `127.0.0.1:${copy.dbPort}:5432`,
    '-e', 'POSTGRES_PASSWORD', '-e', 'POSTGRES_HOST=/var/run/postgresql',
    '-e', 'POSTGRES_INITDB_ARGS=--allow-group-access --locale-provider=icu --encoding=UTF-8 --icu-locale=en_US.UTF-8',
    IMAGE], env({ POSTGRES_PASSWORD: password })));
  const url = `postgresql://postgres:${password}@127.0.0.1:${copy.dbPort}/postgres`;
  await until(async () => {
    const c = new Client({ connectionString: url });
    c.on('error', () => {});
    try { await c.connect(); await c.query('select 1'); } finally { await c.end().catch(() => {}); }
  });
  docker(['exec', '-i', '-e', 'PGPASSWORD', `${copy.name}-db`, 'psql', '-q', '-v', 'ON_ERROR_STOP=1', '-h', '127.0.0.1', '-U', 'supabase_admin', '-d', 'postgres'],
    { ...env({ PGPASSWORD: password }), input: `alter user authenticator with password '${scramVerifier(password)}';` });
  onPort('restPort', 'rest', () => docker(['run', '-d', ...label, '--name', `${copy.name}-rest`, '--network', copy.name, '--memory', '256m', '-p', `127.0.0.1:${copy.restPort}:3000`,
    '-e', 'PGRST_DB_URI', '-e', 'PGRST_JWT_SECRET', '-e', 'PGRST_DB_SCHEMAS=public', '-e', 'PGRST_DB_EXTRA_SEARCH_PATH=public,extensions',
    '-e', 'PGRST_DB_MAX_ROWS=1000', '-e', 'PGRST_DB_ANON_ROLE=anon', REST_IMAGE],
  env({ PGRST_DB_URI: `postgresql://authenticator:${password}@${copy.name}-db:5432/postgres`, PGRST_JWT_SECRET: secret })));
  const settings = {
    PGRST_JWT_SECRET: secret,
    DATABASE_URL: url,
    DATABASE_API_URL: `http://127.0.0.1:${copy.restPort}`,
    ANON_TOKEN: roleToken('anon', secret),
    DATABASE_API_KEY: roleToken('service_role', secret),
  };
  await until(async () => { await fetch(settings.DATABASE_API_URL); });
  return settings;
}

function remove(copy = COPY) {
  const ours = ['--filter', `label=${LABEL}=${copy.name}`];
  const ids = (args) => docker(args).split(/\s+/).filter(Boolean);
  const containers = ids(['ps', '-aq', ...ours]);
  if (containers.length) docker(['rm', '-f', '-v', ...containers]);
  const networks = ids(['network', 'ls', '-q', ...ours]);
  if (networks.length) docker(['network', 'rm', ...networks]);
  if (copy.envFile) fs.rmSync(copy.envFile, { force: true });
}

async function main(action) {
  if (action === 'remove') return remove();
  if (action !== 'start') throw new Error('Usage: node deploy/local-aws/supabaseCopy.js start | remove');
  remove();
  const s = await start();
  fs.writeFileSync(COPY.envFile, `# Made by supabaseCopy.js on this Mac, for that copy only.\n${Object.entries(s).map(([k, v]) => `${k}=${v}`).join('\n')}\n`, { mode: 0o600 });
  if ((await migrate.run({ argv: [], connectionString: s.DATABASE_URL })) !== 0) throw new Error('the migrations did not finish');
  // PostgREST reads the new tables a moment after the last file tells it to.
  await until(async () => {
    const res = await fetch(`${s.DATABASE_API_URL}/listing_changes?limit=1`, { headers: { authorization: `Bearer ${s.DATABASE_API_KEY}` } });
    if (!res.ok) throw new Error(`PostgREST answered ${res.status}`);
  });
  return console.log(`Supabase copy 127.0.0.1:${COPY.dbPort}/postgres, PostgREST ${s.DATABASE_API_URL}. Settings: ${COPY.envFile}`);
}

module.exports = { start, remove, docker, LABEL, REST_IMAGE };

if (require.main === module) main(process.argv[2]).catch((err) => { console.error(err.message); process.exit(1); });
