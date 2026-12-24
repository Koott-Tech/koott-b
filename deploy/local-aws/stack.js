#!/usr/bin/env node
/**
 * The plain Postgres stack on this Mac (story 1.2; deploy/local-aws/compose.yaml).
 *
 *   node deploy/local-aws/stack.js start    makes .env on the first run, starts Postgres,
 *                                           bootstraps it, applies the migrations, starts
 *                                           PostgREST. Run again: keeps the data, applies what
 *                                           is new
 *   node deploy/local-aws/stack.js remove   removes this stack's containers, network, volume and
 *                                           .env. The data goes with them
 *
 * It names only the compose project koott-local-aws, so no other container is touched.
 *
 * .env (git ignores it; readable by you only) holds the made-up passwords and the settings that
 * point koott-b at this stack. Nothing here prints a value from it.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const HERE = __dirname;
const ROOT = path.join(HERE, '..', '..');
/** This stack. prove.js starts a second one, from empty, beside it. */
const STACK = Object.freeze({ project: 'koott-local-aws', envFile: path.join(HERE, '.env'), dbPort: 55432, restPort: 55430 });

const { scramVerifier } = require(path.join(ROOT, 'scripts', 'bootstrap-database.js'));
const { onFreePorts } = require('./ownRun');

/** A PostgREST token for one role, as Supabase's anon and service_role keys are. */
function roleToken(role, secret, now = Math.floor(Date.now() / 1000)) {
  const part = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const body = `${part({ alg: 'HS256', typ: 'JWT' })}.${part({ iss: STACK.project, role, iat: now, exp: now + 10 * 365 * 86400 })}`;
  return `${body}.${crypto.createHmac('sha256', secret).update(body).digest('base64url')}`;
}

function newSettings({ dbPort, restPort } = STACK) {
  const secret = () => crypto.randomBytes(24).toString('hex');
  const jwt = secret();
  const s = {
    DB_PORT: dbPort,
    REST_PORT: restPort,
    DB_SUPERUSER_PASSWORD: secret(),
    DB_ADMIN_PASSWORD: secret(),
    DB_OWNER_PASSWORD: secret(),
    DB_AUTHENTICATOR_PASSWORD: secret(),
    PGRST_JWT_SECRET: jwt,
  };
  return {
    ...s,
    ADMIN_DATABASE_URL: `postgresql://koott_admin:${s.DB_ADMIN_PASSWORD}@127.0.0.1:${dbPort}/postgres`,
    // For koott-b run on this Mac against the stack. ANON_TOKEN is only for asking as a stranger.
    DATABASE_URL: `postgresql://koott_owner:${s.DB_OWNER_PASSWORD}@127.0.0.1:${dbPort}/koott`,
    DATABASE_API_URL: `http://127.0.0.1:${restPort}`,
    ANON_TOKEN: roleToken('anon', jwt),
    DATABASE_API_KEY: roleToken('service_role', jwt),
    LISTING_WEBHOOK_SECRET: secret(),
  };
}

function readSettings(file = STACK.envFile) {
  return Object.fromEntries(fs.readFileSync(file, 'utf8').split('\n')
    .filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
}

function settings(stack) {
  if (!fs.existsSync(stack.envFile)) {
    const lines = Object.entries(newSettings(stack)).map(([k, v]) => `${k}=${v}`);
    fs.writeFileSync(stack.envFile, `# Made by stack.js on this Mac, for this stack only.\n${lines.join('\n')}\n`, { mode: 0o600, flag: 'wx' });
  }
  return readSettings(stack.envFile);
}

/** With `stdio: 'ignore'` nothing is shown, and what the command said against it is in the error. */
function sh(command, args, opts = {}) {
  const quiet = opts.stdio === 'ignore' && { stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 };
  const r = spawnSync(command, args, { cwd: ROOT, stdio: ['pipe', 'inherit', 'inherit'], timeout: 5 * 60 * 1000, ...opts, ...quiet });
  if (r.status !== 0) throw new Error(`${path.basename(command)} ${args.slice(0, 3).join(' ')} failed${r.error ? `: ${r.error.message}` : ''}${r.stderr ? `: ${r.stderr.trim().slice(-1500)}` : ''}`);
}
const compose = (stack, args, opts) => sh('docker', ['compose', '--project-name', stack.project, '--project-directory', HERE, '-f', path.join(HERE, 'compose.yaml'), ...args], opts);

/**
 * A stand-in for the RDS master user, made by the container's own superuser: may create roles and
 * databases, is not a superuser and does not hold BYPASSRLS, as AWS describes it
 * (bootstrap-database.js).
 */
function adminSql(password) {
  return `select 'create role koott_admin' where not exists (select 1 from pg_roles where rolname = 'koott_admin') \\gexec
alter role koott_admin login createdb createrole password '${scramVerifier(password)}';\n`;
}

/** `stack.production`: a database that starts as production's structure (scripts/production-upgrade). */
function start(stack = STACK, opts = {}) {
  return onFreePorts(stack, ['dbPort', 'restPort'], () => startOnce(stack, opts), () => remove(stack, opts));
}

function startOnce(stack, opts) {
  const s = settings(stack);
  // KOOTT_ENV=local: both scripts below then refuse any database that is not on this machine.
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: 'development', KOOTT_ENV: 'local', ...s };
  compose(stack, ['up', '-d', '--wait', 'db'], { env, ...opts });
  compose(stack, ['exec', '-T', 'db', 'psql', '-q', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', 'postgres'], { env, input: adminSql(s.DB_ADMIN_PASSWORD), stdio: ['pipe', 'ignore', 'inherit'] });
  const script = (name) => sh(process.execPath, [path.join(ROOT, 'scripts', name)], { env, ...opts });
  script('bootstrap-database.js');
  if (stack.production) ['production-upgrade/rebuild.js', 'production-upgrade/upgrade.js'].forEach(script);
  script('migrate.js');
  compose(stack, ['up', '-d', '--wait', 'rest'], { env, ...opts });
  return s;
}

function report(s) {
  console.log(`Postgres 127.0.0.1:${s.DB_PORT}/koott, PostgREST http://127.0.0.1:${s.REST_PORT}. Settings: ${STACK.envFile}`);
}

function remove(stack = STACK, opts = {}) {
  // The file is only needed for compose to read its own names; made-up values do.
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, DB_SUPERUSER_PASSWORD: 'x', DB_AUTHENTICATOR_PASSWORD: 'x', PGRST_JWT_SECRET: 'x' };
  // A proof's data is thrown away: no need to wait for a slow stop.
  compose(stack, ['down', '--volumes', ...(stack.newPorts ? ['--timeout', '2'] : [])], { env, ...opts });
  fs.rmSync(stack.envFile, { force: true });
}

module.exports = { start, remove, compose, newSettings, readSettings, roleToken, adminSql, STACK };

if (require.main === module) {
  const action = { start: () => report(start()), remove: () => remove() }[process.argv[2]];
  if (!action) {
    console.error('Usage: node deploy/local-aws/stack.js start | remove');
    process.exit(1);
  }
  try {
    action();
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
