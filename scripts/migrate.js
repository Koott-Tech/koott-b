#!/usr/bin/env node
/**
 * koott-b's migration runner (story 13.4c; AD-16). Applies supabase/migrations/NNNN_name.sql
 * over DATABASE_URL and records each file in a ledger, public.schema_migrations, so every
 * database knows which files it has. Plain Postgres through `pg` (AD-15 allows this one direct
 * connection besides the worker's job locks).
 *
 *   node scripts/migrate.js                     apply every file not in the ledger, in file-name
 *                                               order, then stop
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
 *   - Two runners at once: the second waits on an advisory lock, then sees the first's rows.
 *
 * The ledger (created when missing, RLS on with no policies, service role only):
 *   file_name text primary key, checksum text, applied_at timestamptz, baseline boolean
 */
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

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

/** host:port/database of a Postgres URL, without user or password. */
function describeTarget(connectionString) {
  try {
    const u = new URL(connectionString);
    const db = decodeURIComponent(u.pathname.replace(/^\//, '')) || 'postgres';
    return `${u.hostname}:${u.port || 5432}/${db}`;
  } catch (_) {
    return '(unreadable DATABASE_URL)';
  }
}

function parseArgs(argv) {
  const args = { mode: 'apply', allowProduction: false, baseline: null, problems: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') args.mode = 'help';
    else args.problems.push(`unknown argument ${a}`);
  }
  return args;
}

const USAGE = [
  'Usage: node scripts/migrate.js',
  '  (no flag)          apply every migration not yet in public.schema_migrations',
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
    out('  (record what it already has as applied, without running it)');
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
  if (!connectionString) {
    out('DATABASE_URL is not set. Laptop: postgresql://postgres:postgres@127.0.0.1:54322/postgres');
    return 1;
  }
  out(`Target: ${describeTarget(connectionString)}`);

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
  parseArgs,
  FILE_PATTERN,
  LEDGER_SQL,
  MIGRATIONS_DIR,
};

if (require.main === module) {
  // A scripts/ CLI: the same .env as the API, then the one settings module (13.4a).
  require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });
  const env = require('../config/env');
  run({ connectionString: env.DATABASE_URL, productionRefs: env.PRODUCTION_SUPABASE_REFS })
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(`Failed: ${err.message}`);
      process.exit(1);
    });
}
