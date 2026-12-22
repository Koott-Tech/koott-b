#!/usr/bin/env node
/**
 * koott-b's migration runner (story 13.4c; AD-16). Applies supabase/migrations/NNNN_name.sql
 * over DATABASE_URL and records each file in a ledger, public.schema_migrations, so every
 * database knows which files it has. Plain Postgres through `pg` (AD-15 allows this one direct
 * connection besides the worker's job locks).
 *
 *   node scripts/migrate.js                     apply every file not in the ledger, in file-name
 *                                               order, then stop
 *   node scripts/migrate.js --status            list applied and pending files; exit 1 when an
 *                                               applied file's checksum no longer matches it
 *   node scripts/migrate.js --baseline <file>   record every file up to and including <file> as
 *                                               applied, without running any; only on an empty
 *                                               ledger (a database that already has them)
 *   --allow-production                          needed to touch production: KOOTT_ENV=production,
 *                                               or a production Supabase project
 *                                               (config/env.js productionSupabaseRefs()); the
 *                                               user's own act (AD-22)
 *
 * Rules:
 *   - Each file runs in its own transaction with its ledger row: it is recorded only when it
 *     committed. A file with a `concurrently` statement (0024) cannot run in a transaction, so
 *     its statements run one by one, as deploy/server/db-apply.js did, and the row is written
 *     after the last one; those files are written to re-run safely (`if not exists`).
 *   - On a failure it names the file, records nothing for it, and exits 1. Nothing new: exit 0.
 *   - Checksum: SHA-256 (hex) of the file's bytes as they are on disk. A changed applied file
 *     stops `--status` (exit 1) and a run (nothing is applied): applied files never change.
 *   - It refuses to apply onto a database that has tables but an empty ledger: baseline first.
 *   - It prints the target as host:port/database, never the user or password.
 *   - Before it connects it refuses (refusals(), story 1.4), for every mode:
 *       production without --allow-production; a production Supabase project while KOOTT_ENV says
 *       local, demo or staging, even with the flag; KOOTT_ENV=production with a phone code bypass
 *       on; NODE_ENV=production without KOOTT_ENV; KOOTT_ENV=local with a database that is not on
 *       this machine or in LOCAL_SERVICE_HOSTS; and, without KOOTT_ENV, a remote database that is
 *       not Supabase, because nothing says what it is. Also a DATABASE_URL without a host or a
 *       user: pg would take them from PGHOST and PGUSER. It cannot see that 127.0.0.1 is a tunnel
 *       to production.
 *   - Two runners at once: the second waits on an advisory lock, then sees the first's rows.
 *
 * The ledger (created when missing, RLS on with no policies, service role only):
 *   file_name text primary key, checksum text, applied_at timestamptz, baseline boolean
 */
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const ConnectionParameters = require('pg/lib/connection-parameters');
const env = require('../config/env');

const MIGRATIONS_DIR = path.join(__dirname, '..', 'supabase', 'migrations');
/** A migration file name (AD-16; checked by scripts/check-migrations.js). */
const FILE_PATTERN = /^\d{4}_[a-z0-9]+(?:_[a-z0-9]+)*\.sql$/;
/** Advisory lock key for the runner itself ('kmig'), apart from the worker's job locks. */
const RUNNER_LOCK = [0x6b6d6967, 1];

const LEDGER_SQL = `
create table if not exists public.schema_migrations (
  file_name  text primary key,
  checksum   text not null,
  applied_at timestamptz not null default now(),
  baseline   boolean not null default false
);
comment on table public.schema_migrations is
  'Migration files applied to this database (scripts/migrate.js, story 13.4c). Service role only.';
alter table public.schema_migrations enable row level security;
revoke all on table public.schema_migrations from anon, authenticated;
`;

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

/** Every migration file in dir, in file-name order, with its SQL and checksum. */
function readMigrations(dir = MIGRATIONS_DIR) {
  return fs.readdirSync(dir)
    .filter((f) => FILE_PATTERN.test(f))
    .sort()
    .map((name) => {
      const buf = fs.readFileSync(path.join(dir, name));
      return { name, sql: buf.toString('utf8'), checksum: sha256(buf) };
    });
}

/** A file's statements, for running one by one (comment lines dropped; split on `;` at a line end). */
function splitStatements(sql) {
  const body = sql.split('\n').filter((l) => !/^\s*--/.test(l)).join('\n');
  return body.split(/;\s*(?:\n|$)/).map((s) => s.trim()).filter(Boolean);
}

const needsNoTransaction = (sql) => /\bconcurrently\b/i.test(sql);

/** host:port/database that pg will connect to, without user or password. */
function describeTarget(connectionString) {
  // A URL with a mistake in it can hold part of the password where the host or database goes.
  if (env.postgresProblem(connectionString)) return '(unreadable DATABASE_URL)';
  try {
    const { host, port, database, user } = new ConnectionParameters({ connectionString });
    return `${host}:${port}/${database === user && new URL(connectionString).pathname.length < 2 ? '(the default database)' : database}`;
  } catch (_) {
    return '(unreadable DATABASE_URL)';
  }
}

/** The production project ref DATABASE_URL names, if any (host or pooler user). */
const productionRefIn = (connectionString, refs) => env.productionRefIn(connectionString, refs);

/**
 * Why this run may not touch the database, or [] (story 1.4). `source` is the settings
 * (process.env). Names settings, never a value.
 */
function refusals({ connectionString, productionRefs = [], allowProduction = false, source = process.env }) {
  const unreadable = env.postgresProblem(connectionString);
  if (unreadable) return [`DATABASE_URL: ${unreadable}.`];
  const environment = env.koottEnv(source);
  if (!environment && String(source.KOOTT_ENV || '').trim()) return ['KOOTT_ENV is not local, demo, staging or production. Fix it.'];
  if (env.needsKoottEnv(source)) {
    return ['KOOTT_ENV is not set, and NODE_ENV is not development or test. Set KOOTT_ENV to local, demo, staging or production.'];
  }
  // The built-in refs always count, whatever the caller passes.
  const named = env.atProduction({ ...source, DATABASE_URL: connectionString });
  const ref = named.includes('DATABASE_URL') || Boolean(productionRefIn(connectionString, productionRefs));
  if (environment && environment !== 'production') {
    const names = [...new Set([...(ref ? ['DATABASE_URL'] : []), ...named])];
    if (names.length) return [`${names.join(', ')} names a production Supabase project, but KOOTT_ENV does not say production. Fix one of them; --allow-production does not change this.`];
  }
  const out = [];
  if (ref && !allowProduction) {
    out.push('DATABASE_URL names a production Supabase project. Only the user runs this, with --allow-production (AD-22).');
  } else if (environment === 'production' && !allowProduction) {
    out.push('KOOTT_ENV is production. Only the user runs this, with --allow-production (AD-22).');
  }
  // Only when KOOTT_ENV says so: a laptop's own .env has a bypass on, and may still be used
  // with --allow-production on a listed project.
  const bypasses = environment === 'production' ? env.bypassesOn(source) : [];
  if (bypasses.length) out.push(`${bypasses.join(', ')}: a phone code bypass must not be on in production. Turn it off.`);
  if (environment === 'local' && !env.isLocalStack(connectionString, source)) {
    out.push('KOOTT_ENV is local, but DATABASE_URL is not on this machine or a container named in LOCAL_SERVICE_HOSTS.');
  }
  if (!environment && !ref && !env.isThisMachine(connectionString) && !env.isSupabase(connectionString)) {
    out.push('DATABASE_URL is a remote database and nothing says which one. Set KOOTT_ENV to demo, staging or production.');
  }
  return out;
}

function parseArgs(argv) {
  const args = { mode: 'apply', allowProduction: false, baseline: null, problems: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--status') args.mode = 'status';
    else if (a === '--allow-production') args.allowProduction = true;
    else if (a === '--baseline') {
      args.mode = 'baseline';
      args.baseline = argv[i + 1] || null;
      i += 1;
      if (!args.baseline) args.problems.push('--baseline needs a file name, e.g. --baseline 0043_google_oauth_tokens.sql');
    } else if (a === '--help' || a === '-h') args.mode = 'help';
    else args.problems.push(`unknown argument ${a}`);
  }
  return args;
}

const USAGE = [
  'Usage: node scripts/migrate.js [--status | --baseline <file>] [--allow-production]',
  '  (no flag)          apply every migration not yet in public.schema_migrations',
  '  --status           list applied and pending files; exit 1 on a changed applied file',
  '  --baseline <file>  record every file up to <file> as applied without running it (empty ledger only)',
  '  --allow-production needed for production (KOOTT_ENV=production, or a production Supabase project)',
].join('\n');

async function ledgerRows(client) {
  const { rows } = await client.query('select file_name, checksum, applied_at, baseline from public.schema_migrations order by file_name');
  return rows;
}

/** Applied files whose bytes changed, and ledger rows with no file. */
function drift(files, rows) {
  const byName = new Map(files.map((f) => [f.name, f]));
  const changed = rows.filter((r) => byName.has(r.file_name) && byName.get(r.file_name).checksum !== r.checksum).map((r) => r.file_name);
  const missing = rows.filter((r) => !byName.has(r.file_name)).map((r) => r.file_name);
  return { changed, missing };
}

async function otherTableCount(client) {
  const { rows } = await client.query(
    "select count(*)::int as n from information_schema.tables where table_schema = 'public' and table_name <> 'schema_migrations'",
  );
  return rows[0] ? Number(rows[0].n) : 0;
}

async function applyOne(client, file) {
  const record = ['insert into public.schema_migrations (file_name, checksum) values ($1, $2)', [file.name, file.checksum]];
  if (needsNoTransaction(file.sql)) {
    for (const statement of splitStatements(file.sql)) await client.query(statement);
    await client.query(...record);
    return;
  }
  await client.query('begin');
  try {
    await client.query(file.sql);
    await client.query(...record);
    await client.query('commit');
  } catch (err) {
    await client.query('rollback').catch(() => {});
    throw err;
  }
}

async function cmdApply(client, files, out) {
  const rows = await ledgerRows(client);
  const { changed, missing } = drift(files, rows);
  if (changed.length) {
    out(`Refusing to apply: applied file(s) changed since they ran: ${changed.join(', ')}. Restore them; new SQL goes in a new file.`);
    return 1;
  }
  if (missing.length) out(`Note: recorded but no longer in the folder: ${missing.join(', ')}`);
  if (!rows.length && files.length && (await otherTableCount(client)) > 0) {
    out('Refusing to apply: this database has tables but its ledger is empty. Baseline it first:');
    out('  node scripts/migrate.js --baseline <the last file it already has>');
    return 1;
  }
  const done = new Set(rows.map((r) => r.file_name));
  const pending = files.filter((f) => !done.has(f.name));
  if (!pending.length) {
    out('Nothing to apply: every migration is recorded.');
    return 0;
  }
  for (const file of pending) {
    try {
      await applyOne(client, file);
    } catch (err) {
      out(`FAILED ${file.name}: ${err.message}`);
      out(`Nothing was recorded for ${file.name}. Fix it, then run again.`);
      return 1;
    }
    out(`applied ${file.name}`);
  }
  out(`Applied ${pending.length} migration(s).`);
  return 0;
}

async function cmdBaseline(client, files, wanted, out) {
  const name = /\.sql$/.test(wanted) ? wanted : `${wanted}.sql`;
  const at = files.findIndex((f) => f.name === name);
  if (at < 0) {
    out(`Refusing to baseline: no migration file named ${name}.`);
    return 1;
  }
  const rows = await ledgerRows(client);
  if (rows.length) {
    out(`Refusing to baseline: the ledger already has ${rows.length} row(s). A database is baselined once.`);
    return 1;
  }
  const upTo = files.slice(0, at + 1);
  await client.query('begin');
  try {
    for (const f of upTo) {
      await client.query(
        'insert into public.schema_migrations (file_name, checksum, baseline) values ($1, $2, true)',
        [f.name, f.checksum],
      );
    }
    await client.query('commit');
  } catch (err) {
    await client.query('rollback').catch(() => {});
    out(`Baseline failed, nothing recorded: ${err.message}`);
    return 1;
  }
  out(`Baselined ${upTo.length} file(s), up to ${name}, as applied (none was run).`);
  return 0;
}

async function cmdStatus(client, files, out) {
  const rows = await ledgerRows(client);
  const byName = new Map(rows.map((r) => [r.file_name, r]));
  const { changed, missing } = drift(files, rows);
  const changedSet = new Set(changed);
  let pending = 0;
  files.forEach((f) => {
    const row = byName.get(f.name);
    if (!row) {
      pending += 1;
      out(`pending  ${f.name}`);
    } else {
      const when = row.applied_at instanceof Date ? row.applied_at.toISOString() : String(row.applied_at);
      const how = row.baseline ? 'baseline' : 'applied';
      out(`${changedSet.has(f.name) ? 'CHANGED ' : 'applied '} ${f.name}  (${how} ${when})`);
    }
  });
  missing.forEach((n) => out(`MISSING  ${n}  (recorded, no file)`));
  out(`${rows.length} recorded, ${pending} pending${changed.length ? `, ${changed.length} changed since applied` : ''}.`);
  if (changed.length) {
    out(`Changed applied file(s): ${changed.join(', ')}. Applied files must not change.`);
    return 1;
  }
  return 0;
}

/**
 * One run of the CLI. Returns the exit code. Everything it touches is passed in, so the tests
 * drive it with a fake `pg` client.
 */
async function run({
  argv = process.argv.slice(2),
  connectionString,
  dir = MIGRATIONS_DIR,
  Client = require('pg').Client,
  productionRefs = [],
  source = process.env,
  out = (line) => console.log(line),
} = {}) {
  const args = parseArgs(argv);
  if (args.mode === 'help') {
    out(USAGE);
    return 0;
  }
  if (args.problems.length) {
    args.problems.forEach((p) => out(p));
    out(USAGE);
    return 1;
  }
  if (!connectionString && String(source.DATABASE_URL || '').trim()) {
    out(`Refusing: DATABASE_URL: ${env.postgresProblem(source.DATABASE_URL) || 'not used'}.`);
    return 1;
  }
  if (!connectionString) {
    out('DATABASE_URL is not set. Laptop: postgresql://postgres:postgres@127.0.0.1:54322/postgres');
    return 1;
  }
  out(`Target: ${describeTarget(connectionString)}`);
  const refused = refusals({ connectionString, productionRefs, allowProduction: args.allowProduction, source });
  if (refused.length) {
    refused.forEach((reason) => out(`Refusing: ${reason}`));
    return 1;
  }

  const files = readMigrations(dir);
  const client = new Client({ connectionString, application_name: 'koott-migrate' });
  try {
    await client.connect();
  } catch (err) {
    out(`Could not connect: ${err.message}`);
    return 1;
  }
  try {
    await client.query('select pg_advisory_lock($1::int, $2::int)', RUNNER_LOCK);
    await client.query(LEDGER_SQL);
    if (args.mode === 'status') return await cmdStatus(client, files, out);
    if (args.mode === 'baseline') return await cmdBaseline(client, files, args.baseline, out);
    return await cmdApply(client, files, out);
  } catch (err) {
    out(`Failed: ${err.message}`);
    return 1;
  } finally {
    await client.query('select pg_advisory_unlock($1::int, $2::int)', RUNNER_LOCK).catch(() => {});
    await client.end().catch(() => {});
  }
}

module.exports = {
  run,
  readMigrations,
  splitStatements,
  describeTarget,
  productionRefIn,
  refusals,
  parseArgs,
  FILE_PATTERN,
  LEDGER_SQL,
  MIGRATIONS_DIR,
};

if (require.main === module) {
  // A scripts/ CLI: the same .env as the API; config/env.js (13.4a) reads each setting when asked.
  require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });
  run({ connectionString: env.DATABASE_URL, productionRefs: env.productionSupabaseRefs() })
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(`Failed: ${err.message}`);
      process.exit(1);
    });
}
