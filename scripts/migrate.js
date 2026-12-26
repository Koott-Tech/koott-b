#!/usr/bin/env node
/**
 * koott-b's migration runner (story 13.4c; AD-16). Applies supabase/migrations/NNNN_name.sql
 * over DATABASE_URL and records each file in a ledger, public.schema_migrations, so every
 * database knows which files it has. Plain Postgres through `pg` (AD-15 allows this one direct
 * connection besides the worker's job locks).
 *
 *   node scripts/migrate.js                     apply every file not in the ledger, in file-name
 *                                               order, then stop
 *   node scripts/migrate.js --status            list applied, replaced and pending files; exit 1
 *                                               when an applied file's checksum no longer matches
 *                                               it, a replaced file's later file is gone, an index
 *                                               is half-built or service_role cannot see a table
 *   node scripts/migrate.js --baseline <file>   record every file up to and including <file> as
 *                                               applied, without running any; only on an empty
 *                                               ledger (a database that already has them)
 *   --after-upgrade                             only on a database that started as production's structure
 *                                               (scripts/production-upgrade). On an empty one the files alone
 *                                               would make another structure, and rebuild.js then refuses it
 *   --only <database>                           only on the database of this name
 *   --fresh-may-wait                            koott_fresh may stay behind (below)
 *   --allow-production                          needed to touch production: KOOTT_ENV=production,
 *                                               or a production Supabase project
 *                                               (config/env.js productionSupabaseRefs()); the
 *                                               user's own act (AD-22)
 *
 * With FRESH_DATABASE_URL set, a run without --only brings that database along: koott_fresh, which holds no row
 * and which scripts/production-upgrade/check.js measures against. A release's one-off task has that address for
 * as long as it is stored (infra/README.md), so no release can leave koott_fresh behind unseen.
 *   - Until the site was opened on the new system: koott_fresh first. What fails there ends the run with exit
 *     code 1 before DATABASE_URL is touched, because the database copy could not start without it.
 *   - After that (a row in public.old_system_handover), or with --fresh-may-wait: DATABASE_URL first, then
 *     koott_fresh with FRESH_MS at most. What fails there is said in one fixed line, and the exit code stays 0.
 *   - No row, no such table, or not readable: not opened. Only --fresh-may-wait, a person's word, changes that.
 * In production an empty database that scripts/production-upgrade did not make is refused, but for koott_fresh.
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
 *     Production's structure, upgraded by scripts/production-upgrade, is the one exception.
 *   - It prints the target as host:port/database, never the user or password.
 *   - Before it connects it refuses (refusals(), story 1.4), for every mode:
 *       production without --allow-production; a production Supabase project while KOOTT_ENV says
 *       local, demo or staging, even with the flag; KOOTT_ENV=production with a phone code bypass
 *       on; NODE_ENV=production without KOOTT_ENV; KOOTT_ENV=local with a database that is not on
 *       this machine or in LOCAL_SERVICE_HOSTS; and, without KOOTT_ENV, a remote database that is
 *       not Supabase, because nothing says what it is. Also a DATABASE_URL without a host or a
 *       user: pg would take them from PGHOST and PGUSER. It cannot see that 127.0.0.1 is a tunnel
 *       to production.
 *   - Two runners at once: the second asks for the lock again and again (LIMITS.lockMs), then sees
 *     the first's rows. It never waits inside one query: `create index concurrently` waits for every
 *     running query, so the two would block each other.
 *   - A file in a transaction waits at most 3 seconds for a table that other work holds, because
 *     every later read of that table queues behind it. It then rolls back, pauses and tries again
 *     (LIMITS); after the last try it names the file and records nothing. The same when Postgres
 *     stops it because it and other work waited for each other. A `concurrently` file (0024) blocks
 *     no one and has no such limit.
 *   - The connection drops: it says what is known. Before the commit nothing was recorded; during it
 *     no one can say from here, and `--status` tells.
 *   - An index that a stopped `create index concurrently` left half-built is never used, and
 *     `if not exists` skips it. A run and `--status` exit 1 while there is one, naming it and the
 *     command that repairs it, or saying to wait while another session is still building it.
 *
 *   - A file in REPLACED cannot run everywhere. When its condition holds in this database it is
 *     not run: the ledger records it as replaced by the later file named there, with its
 *     checksum, and that file does its work. When the condition does not hold it runs as any
 *     other. Without the later file in the folder nothing is recorded and the run stops.
 *
 *   - Where service_role may not hold BYPASSRLS (a server whose admin could not grant it, see
 *     bootstrap-database.js; expected on RDS), a run ends by giving it one policy,
 *     service_role_all, on every table that has none for it that covers every command and row, and
 *     `--status` exits 1 while a table is without: a read there would answer no rows and no error.
 *     On Supabase service_role holds BYPASSRLS and nothing is added.
 *
 *   - A run that applied anything ends by telling PostgREST to read the tables again. Supabase does
 *     that by itself; elsewhere a new table would answer 404 until PostgREST restarts.
 *
 * `--status` only reads. A run changes the ledger table only when it is missing or an older one.
 *
 * The ledger (RLS on with no policies, service role only):
 *   file_name text primary key, checksum text, applied_at timestamptz, baseline boolean,
 *   replaced_by text (the later file, when this one was replaced and never ran)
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
/** How long to wait for another runner, and for a table other work holds (Postgres 55P03). */
const LIMITS = Object.freeze({ lockMs: 5 * 60 * 1000, lockPollMs: 1000, tableMs: 3000, tries: 5, pauseMs: 4000 });
/** The database that holds the migrations alone. No other is ever taken for it. */
const FRESH = 'koott_fresh';
/** How long koott_fresh may take after the opening, and both together: less than a release waits (deploy/release/steps.js). */
const FRESH_MS = 2 * 60 * 1000;
const ALL_MS = 17 * 60 * 1000;
/** Whole lines, always the same, by which a release knows how koott_fresh fared: it repeats nothing else of a log. */
const FRESH_SAYS = Object.freeze({
  stopped: 'KOOTT_FRESH STOPPED THIS RUN. The database itself was not touched.',
  behind: 'KOOTT_FRESH IS BEHIND. The database itself has every migration.',
});
const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * Files that cannot run on every database, each with the later file that does its work there.
 * Short, and reviewed in code: `when` says the condition in words, `condition` is a query that
 * answers one boolean, `holds`, from the database being migrated.
 *
 */
const REPLACED = Object.freeze([
  Object.freeze({
    file: '0017_screenings.sql',
    by: '0060_assessment_submissions_one_shape.sql',
    when: "assessment_submissions has production's columns",
    condition: `select exists (select 1 from information_schema.columns
        where table_schema = 'public' and table_name = 'assessment_submissions' and column_name = 'assessment')
      and not exists (select 1 from information_schema.columns
        where table_schema = 'public' and table_name = 'assessment_submissions' and column_name = 'test_slug') as holds`,
  }),
  Object.freeze({
    file: '0037_listing_changed_webhook.sql',
    by: '0059_listing_changes_outbox.sql',
    when: 'pg_net is not available',
    condition: "select not exists (select 1 from pg_available_extensions where name = 'pg_net') as holds",
  }),
]);

const LEDGER_SQL = `
create table if not exists public.schema_migrations (
  file_name  text primary key,
  checksum   text not null,
  applied_at timestamptz not null default now(),
  baseline   boolean not null default false
);
alter table public.schema_migrations add column if not exists replaced_by text;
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
    else if (a === '--after-upgrade') args.afterUpgrade = true;
    else if (a === '--fresh-may-wait') args.freshMayWait = true;
    else if (a === '--only') {
      args.only = argv[i + 1] || '';
      i += 1;
      if (!args.only) args.problems.push('--only needs the name of a database');
    } else if (a === '--baseline') {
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
  '  --after-upgrade    only on a database that scripts/production-upgrade made ready',
  '  --only <database>  only on the database of this name',
  '  --fresh-may-wait   koott_fresh (FRESH_DATABASE_URL) may stay behind',
  '  --allow-production needed for production (KOOTT_ENV=production, or a production Supabase project)',
].join('\n');

/** Is the ledger there, and as LEDGER_SQL makes it? Asks the catalogue only, so no lock can hold it up. */
const LEDGER_STATE_SQL = `
select c.oid is not null as there, coalesce(c.relrowsecurity, false) and exists (
  select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'replaced_by' and not a.attisdropped) as whole
from (select to_regclass('public.schema_migrations') as oid) t left join pg_class c on c.oid = t.oid`;
const ledgerState = async (client) => (await client.query(LEDGER_STATE_SQL)).rows[0];

async function ledgerRows(client) {
  const ledger = await ledgerState(client);
  if (!ledger.there) return []; // --status on a database that never saw a run
  const { rows } = await client.query(`select file_name, checksum, applied_at, baseline, ${ledger.whole ? 'replaced_by' : 'null::text as replaced_by'} from public.schema_migrations order by file_name`);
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

/** True where scripts/production-upgrade/upgrade.js made production's structure ready for 0001. */
async function startedAsProduction(client) {
  const { rows } = await client.query("select to_regclass('production_upgrade.state') is not null as yes");
  return Boolean(rows[0] && rows[0].yes);
}

/** Replaced files whose later file is no longer in the folder: their work would be missing. */
function orphans(files, rows) {
  const names = new Set(files.map((f) => f.name));
  return rows.filter((r) => r.replaced_by && !names.has(r.replaced_by)).map((r) => `${r.file_name} (replaced by ${r.replaced_by})`);
}

/** The REPLACED entry that applies to this file in this database, or null: run the file. */
async function replacementFor(client, file, files, replaced) {
  const entry = replaced.find((e) => e.file === file.name);
  if (!entry) return null;
  const { rows } = await client.query(entry.condition);
  if (!rows[0] || typeof rows[0].holds !== 'boolean') throw new Error('its replaced-by condition did not answer true or false');
  if (!rows[0].holds) return null;
  if (!(entry.by > file.name) || !files.some((f) => f.name === entry.by)) {
    throw new Error(`it cannot run here (${entry.when}) and the later file that replaces it, ${entry.by}, is not in the folder`);
  }
  return entry;
}

/** What is worth another try, by Postgres's code: a lock timeout and a deadlock. */
const RETRY = Object.freeze({ '55P03': 'other work holds a table it needs', '40P01': 'it and other work waited for each other' });

/**
 * Runs `work` in a transaction that waits only a short time for a table other work holds, and
 * tries again after a pause: while it waits, every new read of that table waits behind it.
 */
async function inTransaction(client, work, what, { out, sleep, limits }) {
  for (let attempt = 1; ; attempt += 1) {
    let committing = false;
    try {
      await client.query('begin');
      await client.query(`set local lock_timeout = '${limits.tableMs}ms'`);
      await work();
      committing = true;
      await client.query('commit');
      return;
    } catch (err) {
      // A server that still answers has undone it. One that does not has too, unless it was
      // committing: then the answer was lost, not necessarily the work.
      const answers = await client.query('rollback').then(() => true, () => false);
      if (!answers) throw Object.assign(new Error(`the connection dropped (${err.message})`), { dropped: true, unknown: committing });
      if (!RETRY[err.code]) throw err;
      if (attempt >= limits.tries) {
        throw new Error(`other work held a table it needs, ${limits.tries} tries of ${limits.tableMs / 1000} s (${err.message}). Run it again at a quieter moment`);
      }
      out(`waiting ${what}: ${RETRY[err.code]}; try ${attempt + 1} of ${limits.tries} in ${limits.pauseMs / 1000} s`);
      await sleep(limits.pauseMs);
    }
  }
}

async function applyOne(client, file, how) {
  const record = ['insert into public.schema_migrations (file_name, checksum) values ($1, $2)', [file.name, file.checksum]];
  if (needsNoTransaction(file.sql)) {
    try {
      for (const statement of splitStatements(file.sql)) await client.query(statement);
      const broken = await brokenIndexes(client);
      if (broken.length) throw new Error(broken.map((b) => b.text).join(' '));
    } catch (err) {
      throw Object.assign(err, { partly: true });
    }
    await inTransaction(client, () => client.query(...record), file.name, how);
    return;
  }
  await inTransaction(client, async () => {
    await client.query(file.sql);
    await client.query(...record);
  }, file.name, how);
}

const BROKEN_SQL = `
select quote_ident(c.relname) as index, i.indrelid::regclass::text as table, exists (
  -- relid is hidden (null) from a role that may not see the other session's work: then it may be this.
  select 1 from pg_stat_progress_create_index p
  where p.datid = (select oid from pg_database where datname = current_database())
    and (p.relid = i.indrelid or p.relid is null)) as building
from pg_index i join pg_class c on c.oid = i.indexrelid
where not i.indisvalid and c.relnamespace = 'public'::regnamespace
order by 1`;

/** { text, building } for each index that is not valid, with what to do about it, or []. */
async function brokenIndexes(client) {
  const { rows } = await client.query(BROKEN_SQL);
  return rows.map((r) => {
    if (r.building) return { building: true, text: `Index ${r.index} on ${r.table} is not ready: another session is building an index there. Wait until it is done, then run this again.` };
    // What a stopped `reindex concurrently` leaves beside the real index: nothing to rebuild.
    const spare = /_cc(new|old)\d*"?$/.test(r.index);
    return { building: false, text: `Index ${r.index} on ${r.table} is half-built and never used. Repair it: ${spare ? 'drop' : 'reindex'} index concurrently public.${r.index};` };
  });
}

/**
 * Tables service_role cannot see into: no BYPASSRLS, and no policy for it that lets every command
 * reach every row, whatever its name. Always none on Supabase.
 */
const CLOSED_SQL = `
select c.relname as name from pg_class c join pg_roles r on r.rolname = 'service_role'
where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p') and c.relrowsecurity
  and not r.rolbypassrls and not r.rolsuper
  and not exists (select 1 from pg_policy p where p.polrelid = c.oid and p.polpermissive
    and r.oid = any(p.polroles) and p.polcmd = '*'
    and pg_get_expr(p.polqual, p.polrelid) = 'true' and coalesce(pg_get_expr(p.polwithcheck, p.polrelid), 'true') = 'true')
order by 1`;

const closedTables = async (client) => (await client.query(CLOSED_SQL)).rows.map((r) => r.name);

async function openToServiceRole(client, how) {
  const names = await closedTables(client);
  for (const name of names) {
    const table = `public."${name.replace(/"/g, '""')}"`;
    await inTransaction(client, async () => {
      // One of this name that covers less is replaced.
      await client.query(`drop policy if exists service_role_all on ${table}`);
      await client.query(`create policy service_role_all on ${table} for all to service_role using (true) with check (true)`);
    }, `a policy on ${table}`, how);
  }
  if (names.length) how.out(`Gave service_role a policy on ${names.length} table(s): it does not hold BYPASSRLS here.`);
}

/** The runner's lock, asked for in short queries. False when another run held it all the time. */
async function takeLock(client, { out, sleep, limits }) {
  for (let waited = 0; ; waited += limits.lockPollMs) {
    const { rows } = await client.query('select pg_try_advisory_lock($1::int, $2::int) as locked', RUNNER_LOCK);
    if (rows[0] && rows[0].locked === true) return true;
    if (waited >= limits.lockMs) return false;
    if (!waited) out(`Another migration run is at work on this database; waiting up to ${limits.lockMs / 60000} minutes.`);
    await sleep(limits.lockPollMs);
  }
}

/** Asks PostgREST to read the tables again, and says so only when it could not be asked. */
const tellPostgrest = (client, out) => client.query("notify pgrst, 'reload schema'")
  .catch((err) => out(`Note: PostgREST could not be told about the change (${err.message}); restart it.`));

/** What is known about a file after it failed; never more than that. */
function outcome(err, name) {
  if (err.unknown) {
    return `It is not known whether ${name} was applied: the connection dropped during its commit. Its work and its ledger row are kept or lost together, so node scripts/migrate.js --status shows which.`;
  }
  const partly = err.partly ? ' It runs without a transaction, so some of its statements may have been done; it is written to run again.' : '';
  return `Nothing was recorded for ${name}.${partly} ${err.dropped ? 'Run' : 'Fix it, then run'} again.`;
}

async function cmdApply(client, files, replaced, how) {
  const { out } = how;
  const rows = await ledgerRows(client);
  const { changed, missing } = drift(files, rows);
  if (changed.length) {
    out(`Refusing to apply: applied file(s) changed since they ran: ${changed.join(', ')}. Restore them; new SQL goes in a new file.`);
    return 1;
  }
  const orphaned = orphans(files, rows);
  if (orphaned.length) {
    out(`Refusing to apply: the later file is no longer in the folder for ${orphaned.join(', ')}. Restore it.`);
    return 1;
  }
  if (missing.length) out(`Note: recorded but no longer in the folder: ${missing.join(', ')}`);
  if (!rows.length && files.length && (await otherTableCount(client)) > 0 && !(await startedAsProduction(client))) {
    out('Refusing to apply: this database has tables but its ledger is empty. Baseline it first:');
    out('  node scripts/migrate.js --baseline <the last file it already has>');
    return 1;
  }
  const broken = await brokenIndexes(client);
  if (broken.length) {
    broken.forEach((b) => out(b.text));
    out(broken.every((b) => b.building) ? 'Refusing to apply until the index(es) above are built. Nothing needs a repair.' : 'Refusing to apply: see to the index(es) above, then run again.');
    return 1;
  }
  const done = new Set(rows.map((r) => r.file_name));
  const pending = files.filter((f) => !done.has(f.name));
  if (!pending.length) {
    await openToServiceRole(client, how);
    out('Nothing to apply: every migration is recorded.');
    return 0;
  }
  let skipped = 0;
  const recorded = done.size;
  for (const file of pending) {
    let entry;
    try {
      entry = await replacementFor(client, file, files, replaced);
      if (entry) {
        await inTransaction(client, () => client.query(
          'insert into public.schema_migrations (file_name, checksum, replaced_by) values ($1, $2, $3)',
          [file.name, file.checksum, entry.by],
        ), file.name, how);
      } else {
        await applyOne(client, file, how);
      }
    } catch (err) {
      out(`FAILED ${file.name}: ${err.message}`);
      out(outcome(err, file.name));
      if (done.size > recorded) await tellPostgrest(client, out); // files before it were applied
      return 1;
    }
    done.add(file.name);
    if (entry) {
      skipped += 1;
      out(`replaced ${file.name} by ${entry.by}: ${entry.when}`);
    } else {
      out(`applied ${file.name}`);
    }
  }
  await openToServiceRole(client, how);
  await tellPostgrest(client, out);
  out(`Applied ${pending.length - skipped} migration(s)${skipped ? `, recorded ${skipped} as replaced` : ''}.`);
  return 0;
}

async function cmdBaseline(client, files, wanted, how) {
  const { out } = how;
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
  try {
    await inTransaction(client, async () => {
      for (const f of upTo) {
        await client.query(
          'insert into public.schema_migrations (file_name, checksum, baseline) values ($1, $2, true)',
          [f.name, f.checksum],
        );
      }
    }, 'the baseline', how);
  } catch (err) {
    out(err.unknown ? `Baseline: ${err.message} during the commit; it is not known whether it was recorded. --status shows it.` : `Baseline failed, nothing recorded: ${err.message}`);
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
      const how = row.replaced_by ? `replaced by ${row.replaced_by}` : row.baseline ? 'baseline' : 'applied';
      const state = changedSet.has(f.name) ? 'CHANGED ' : row.replaced_by ? 'replaced' : 'applied ';
      out(`${state} ${f.name}  (${how} ${when})`);
    }
  });
  missing.forEach((n) => out(`MISSING  ${n}  (recorded, no file)`));
  const replacedCount = rows.filter((r) => r.replaced_by).length;
  out(`${rows.length} recorded, ${pending} pending${replacedCount ? `, ${replacedCount} replaced` : ''}${changed.length ? `, ${changed.length} changed since applied` : ''}.`);
  if (changed.length) {
    out(`Changed applied file(s): ${changed.join(', ')}. Applied files must not change.`);
    return 1;
  }
  const orphaned = orphans(files, rows);
  if (orphaned.length) {
    out(`The later file is no longer in the folder for ${orphaned.join(', ')}.`);
    return 1;
  }
  const broken = await brokenIndexes(client);
  if (broken.length) {
    broken.forEach((b) => out(b.text));
    return 1;
  }
  const closed = await closedTables(client);
  if (closed.length) {
    out(`service_role sees no rows in: ${closed.join(', ')}. Run node scripts/migrate.js.`);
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
  replaced = REPLACED,
  source = process.env,
  out = (line) => console.log(line),
  sleep = pause,
  limits = LIMITS,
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

  if (args.only && !describeTarget(connectionString).endsWith(`/${args.only}`)) {
    out(`Refusing: DATABASE_URL does not name the database ${args.only}.`);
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
  // Without a listener a dropped connection ends the process with a stack trace. With one, the query
  // that meets it fails, and the run says what is known.
  client.on('error', () => {});
  const how = { out, sleep, limits };
  let locked = false;
  try {
    locked = await takeLock(client, how);
    if (!locked) {
      out(`Stopped: another migration run has held the lock for ${limits.lockMs / 60000} minutes. This one did nothing.`);
      out("If none should be running, find it: select pid, application_name, state from pg_stat_activity where application_name = 'koott-migrate';");
      return 1;
    }
    if (args.mode === 'status') return await cmdStatus(client, files, out);
    // The files alone make another structure than production's, and nothing could undo that (once.js, rebuild).
    const empty = async () => !(await ledgerRows(client)).length && (await otherTableCount(client)) === 0;
    const must = args.afterUpgrade || (args.mode === 'apply' && args.only !== FRESH && env.koottEnv(source) === 'production' && await empty());
    if (must && !(await startedAsProduction(client))) {
      out("Refusing: this database is not production's structure, upgraded. First: scripts/production-upgrade/rebuild.js, then upgrade.js. Nothing was changed.");
      return 1;
    }
    if (!(await ledgerState(client)).whole) await inTransaction(client, () => client.query(LEDGER_SQL), 'the ledger, public.schema_migrations', how);
    if (args.mode === 'baseline') return await cmdBaseline(client, files, args.baseline, how);
    return await cmdApply(client, files, replaced, how);
  } catch (err) {
    out(`Failed: ${err.message}`);
    return 1;
  } finally {
    if (locked) await client.query('select pg_advisory_unlock($1::int, $2::int)', RUNNER_LOCK).catch(() => {});
    await client.end().catch(() => {});
  }
}

/**
 * Whether the site was opened on the new system: 'opened' when public.old_system_handover (0081) holds its
 * row, which copy.js open writes and a return to the old system deletes; else why that is not known.
 */
async function openedOn({ connectionString, Client = require('pg').Client }) {
  const client = new Client({ connectionString, application_name: 'koott-migrate', connectionTimeoutMillis: 10000, statement_timeout: 5000, query_timeout: 8000 });
  client.on('error', () => {});
  try {
    await client.connect();
    const { rows: [table] } = await client.query("select to_regclass('public.old_system_handover') is not null as there");
    if (!table.there) return 'there is no table public.old_system_handover';
    const { rows } = await client.query('select 1 from public.old_system_handover limit 1');
    return rows.length ? 'opened' : 'public.old_system_handover holds no row';
  } catch (err) {
    return `public.old_system_handover could not be read (${err.message})`;
  } finally { await client.end().catch(() => {}); }
}

/** Within `ms`, whatever it waits for: a lock, a slow file, a server that does not answer. → the exit code, 1 when time ran out. */
async function inTime(options, ms) {
  const Client = options.Client || require('pg').Client;
  let over = false; let client; let timer;
  class Limited extends Client { constructor(o) { super({ ...o, connectionTimeoutMillis: ms, statement_timeout: ms }); client = this; } }
  const out = (line) => { if (!over) options.out(line); };
  const late = new Promise((resolve) => {
    timer = setTimeout(() => {
      out(`${FRESH} was not done within ${Math.round(ms / 1000)} s and is left as it is.`);
      over = true;
      client?.connection?.stream?.destroy(); // the server takes back what was not committed
      resolve(1);
    }, ms);
  });
  try { return await Promise.race([run({ ...options, Client: Limited, out }), late]); } finally { clearTimeout(timer); }
}

/** What the command does: koott_fresh with it, when its address is there. In which order: the top of this file. */
async function runWithFresh(options) {
  const { argv = process.argv.slice(2), source = process.env, out = (line) => console.log(line), connectionString, productionRefs = [], freshMs = FRESH_MS, now = Date.now } = options;
  const args = parseArgs(argv);
  const address = String(source.FRESH_DATABASE_URL || '').trim();
  if (!address || args.mode !== 'apply' || args.only || args.problems.length) return run(options);
  // What may not be touched is not asked either: run() says why.
  if (!connectionString || refusals({ connectionString, productionRefs, allowProduction: args.allowProduction, source }).length) return run(options);
  const began = now();
  const fresh = { ...options, out, argv: ['--only', FRESH, ...(args.allowProduction ? ['--allow-production'] : [])], connectionString: address };

  const state = await openedOn(options);
  if (state !== 'opened' && !args.freshMayWait) {
    out(`First ${FRESH}, which the check before the database copy measures against (not opened: ${state}):`);
    if (await run(fresh) !== 0) {
      out(`${FRESH} did not get every migration. The address meant above is FRESH_DATABASE_URL. infra/README.md, "When koott_fresh is broken".`);
      out(FRESH_SAYS.stopped);
      return 1;
    }
    out('Now the database itself:');
    return run(options);
  }

  out(`The database itself first, and ${FRESH} may stay behind: ${state === 'opened' ? 'the site was opened on the new system' : `a person said so (${state})`}.`);
  const code = await run(options);
  if (code !== 0) return code;
  out(`Now ${FRESH}:`);
  const ms = Math.min(freshMs, ALL_MS - (now() - began));
  const behind = ms <= 0 || await inTime(fresh, ms).catch((err) => { out(`Failed: ${err.message}`); return 1; }) !== 0;
  if (behind) out(FRESH_SAYS.behind);
  return 0;
}

module.exports = {
  run,
  runWithFresh,
  FRESH_SAYS,
  readMigrations,
  splitStatements,
  describeTarget,
  productionRefIn,
  refusals,
  parseArgs,
  FILE_PATTERN,
  LEDGER_SQL,
  LEDGER_STATE_SQL,
  REPLACED,
  LIMITS,
  CLOSED_SQL,
  BROKEN_SQL,
  MIGRATIONS_DIR,
};

if (require.main === module) {
  // A scripts/ CLI: the same .env as the API; config/env.js (13.4a) reads each setting when asked.
  require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });
  runWithFresh({ connectionString: env.DATABASE_URL, productionRefs: env.productionSupabaseRefs() })
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(`Failed: ${err.message}`);
      process.exit(1);
    });
}
