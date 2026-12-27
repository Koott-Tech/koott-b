# Database setup

## 1. Create the schema: the migration runner

Migrations are `migrations/NNNN_snake_name.sql`, plain Postgres, forward-only and safe to
re-run (AD-16). One runner applies them over `DATABASE_URL` and records each file in the
ledger table `public.schema_migrations` (file name, SHA-256 of the file, time applied):

    DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:54322/postgres node scripts/migrate.js

(`DATABASE_URL` may also sit in `.env`.) Commands:

| Command | What it does |
|---|---|
| `node scripts/migrate.js` | Applies, in file-name order, every file not in the ledger, each in its own transaction with its ledger row. A file with a `concurrently` statement (0024) runs statement by statement outside a transaction. On a failure it names the file, records nothing for it and exits 1; with nothing new it exits 0. It refuses a database that has tables but an empty ledger (baseline it first) and refuses to run while an applied file has changed, or an index is half-built or still being built. Two runs at once are safe: the second waits for the first. A file waits at most 3 seconds for a table that other work holds, then tries again. If the connection drops it says what is known; `--status` settles the rest. |
| `node scripts/migrate.js --status` | Lists applied, replaced and pending files; exits 1 when an applied file no longer matches its checksum, a replaced file's later file is gone, an index is half-built (it names the repair), or `service_role` cannot see a table. |
| `node scripts/migrate.js --baseline <file>` | For a database that already has migrations: records every file up to and including `<file>` as applied, without running any. Only on an empty ledger, so once per database, at the last file that database already has. |
| `--allow-production` | Needed when `DATABASE_URL` names a production Supabase project (`config/env.js` `PRODUCTION_SUPABASE_REFS`). Only the user runs that (AD-22). |

The runner prints the target as `host:port/database`, never the password. The ledger table is
created by the first run or baseline (`--status` only reads), with RLS on, no policies, and no access for `anon` or `authenticated`.

**A file that cannot run on every database** is named in `REPLACED` in `scripts/migrate.js`, with
the later file that does its work there and a condition asked of the database. Where the condition
holds, the ledger records the file as replaced (`replaced_by`) and it never runs; everywhere else
it runs as usual. Today: 0037 needs `pg_net`, which only
Supabase has; 0059 does its work elsewhere. And 0017 makes a table production already has in
another shape; 0060 does its work there.

**Plain Postgres 17 (RDS, or a stack on this Mac)** first needs what Supabase gives for free, the
API roles and their grants: `scripts/bootstrap-database.js`, run once by the server's admin login.
It refuses production as the runner does (`KOOTT_ENV`, `--allow-production`). Then
`scripts/migrate.js` as the role it made, `koott_owner`, which is not a superuser. The sort order is
fixed when the database is made; the script's header has the two questions to ask a real RDS first,
with the commands.
`node deploy/local-aws/stack.js start` does both on a Postgres and PostgREST of its own on this
Mac (`remove` takes them away), and `node deploy/local-aws/prove.js` proves, from empty, that the
result matches Supabase. koott-b reaches that PostgREST through `DATABASE_API_URL`.
`deploy/local-aws/compare/compare.js` then runs every query koott-b has on both and compares the
answers.

**The database production is copied into** starts as production's own structure (story 2.4). On an
empty database made by `scripts/bootstrap-database.js`, in this order. On AWS `deploy/release/once.js`
starts them, from a Mac (infra/README.md, "The database production is copied into"):

| Command | What it does |
|---|---|
| `node scripts/production-upgrade/rebuild.js` | Production's 41 empty tables, from `production.json` (names, types, rules and defaults; no rows). |
| `node scripts/production-upgrade/upgrade.js` | The changes the migrations need. All or nothing, and only on exactly that structure without rows. |
| `node scripts/migrate.js` | Every migration, as anywhere else. |
| `node scripts/production-upgrade/check.js` | Every difference from production has an answer in `answers.js`, and the answer is true. `FRESH_DATABASE_URL` names a second database made by the migrations alone, for the full check, with rights, policies, triggers and function bodies. |
| `node scripts/production-upgrade/times.js` | On the copy's source, reading only (`--old-side`: the one at `OLD_DATABASE_URL`, as in a one-off task at Amazon): every time kept as text is HH:MM or HH:MM:SS. Before the copy, and again at the switch. |
| `node scripts/production-upgrade/rules.js` | The five rules left off while rows are copied, and the rows that break them. `--on` before koott-b takes bookings there; `--off` before going back. |
| `node scripts/shown-therapists.js` | Everyone with a page on koott.in is marked as shown, and nobody else. `--mark` marks them. |

`node deploy/local-aws/proveUpgrade.js` proves all of it with made-up rows and Postgres's own copy, and
`node deploy/local-aws/upgradedFlow.js` that koott-b works there (about two minutes and one).
A migration that changes a table production has may need a line in `answers.js`; `check.js` names it.
`node deploy/local-aws/ratesProof.js` (`upgraded`, `supabase`) proves that a therapist's rate sheet is saved whole or not at all.
`node deploy/local-aws/sessionWorkProof.js` and `node deploy/local-aws/sessionWorkPaths.js` prove that what follows a booking or a client's move is done once, wherever a program stops (0076, 0085).
`node deploy/local-aws/pausePaymentsProof.js` proves that a payment made while the switch is paused ends as one booking, goes back, or is on the list of `scripts/switch/payments.js`.
`node deploy/local-aws/foreignPaymentsProof.js` proves what Razorpay's notices about payments of other sites, or without a row here, do and do not do (0090), also while the copy fills the tables.
`node deploy/local-aws/guardsProof.js plain 'stopped at every write'` proves that the two emails about a payment whose time was taken go once each, wherever the program stops (0088).
`node deploy/local-aws/guardsProof.js plain 'HR suggests'` proves that a price which HR enters counts only when Admin approves it, also when two decide at once or a price changes in the same moment (0096).
`node deploy/local-aws/guardsProof.js plain plans` proves that too, and that a plan which a client bought or ordered is switched off instead of deleted, also while the order is being written (0097).
Whoever runs 0094 or 0096 again by hand must run 0097 after it: 0097 replaces a function of each.
`node deploy/local-aws/marketingProof.js` (`upgraded`, `supabase`) proves the numbers of five marketing reports (0083, 0086) and that all of them answer, and prints how long they take with 200,000 events.

**The copy from the old database** (parallel AWS story 2.1) begins after the commands above, with the
five rules off. Postgres copies the rows of 37 tables, and every later change:

| `node scripts/database-copy/copy.js …` | What it does |
|---|---|
| `status` | How the copy is, how much the old side holds for it, and which answer of [ANSWERS.md](../scripts/database-copy/ANSWERS.md) to follow. |
| `start` | Checks all that comes before, closes the copied tables here to every other write, and begins. |
| `fill-in` | Gives copied rows the values only the new system has. After the first load, again whenever rows came, and with `--last` once the old system has stopped. |
| `compare` | Every value of every row, both sides, also while people book: `match` (exit 0), `differ` (1) or `could not compare` (2), with table, id and column, the counts and the totals of every amount. What it said, and when, is kept here for `open` and `history`. |
| `accept`, `history` | Takes one difference as it is, by name, until a value changes. Every comparison so far, how many clean days in a row, and whether all since the copy started are clean. |
| `stop`, then `fill-in --last`, `compare`, `rules.js --on`, `open`, `remove` | The order at the switch. `open` refuses, and names why, while a table is not fully loaded, a skipped row is not repaired, the last `compare` did not say `match` or was before the `stop`, or a rule is off. |

While the copied tables are closed, a delete in a new-only table that a copied one links to (such as
`assessments`) is refused too, also when no row points at the deleted one.
The settings are at the top of `sides.js`; the other commands are for when it stops. The new server's
admin first runs `node scripts/database-copy/rights.js`, once, after `upgrade.js`.
`node deploy/local-aws/proveCopy.js main` (and `clashes`, `lost`, `full`, `pause`, `supabase`) proves it;
`node deploy/local-aws/proveCompare.js kinds` (and `live`, `full`, `health`) proves the comparison and the health check;
`node deploy/local-aws/practiceCopy.js` keeps a pair running, with a failure to practise on.
`node deploy/local-aws/oldMoneyProof.js` compares every finance figure of the live site's own code, taken
from the folder beside this repository, with koott-b's on the copied rows. On the real copy,
`node scripts/count-old-money.js` lists the amounts the two show differently, for finance.

Sessions that came at ₹0 although they were paid for: `node scripts/count-zero-prices.js` lists them for finance, by id.
koott-b corrects none of them (story 5.8, criterion 15).
A migration that adds a trigger to a copied table needs its name in `deploy/local-aws/quietTriggers.js`
and a proof in `proveCopy.js`: `__tests__/databaseCopy.test.js` fails until then.

**Before a new migration is applied to any database that is kept**, run
`node deploy/local-aws/prove.js` (about two minutes, needs Docker and the Supabase CLI's image) and
see `All passed`. The Jest tests use a stand-in for the database: they read the SQL but cannot run it.

**Rules for migration files** (`npm run check:migrations` fails CI on the first three):

- Name: `NNNN_snake_name.sql`, the next free number; numbers are unique. The two `0003_*` files
  predate the ledger and keep their names (renaming one would look like a new file to every
  database that has it); they are the only shared number.
- Nothing else sits in `migrations/`: queries and notes go in `snippets/` (for example
  `snippets/_recover_0011_0012_query.sql`).
- A file that creates a table enables row level security on it in the same file (AD-14):
  RLS on, no policies, revoked from `anon` and `authenticated`, as 0043 does. Checked for files
  after 0043; turning RLS on for every older table is story 11.2's.
- An applied file never changes (the ledger keeps its checksum); a fix is a new file.
- Plain Postgres and the roles `anon`, `authenticated`, `service_role` only; no `storage.*`,
  `auth.*` or Supabase-only extensions (AD-16).
- After a schema change PostgREST has to read the tables again: the runner tells it at the end of a
  run. A file still ends with `notify pgrst, 'reload schema';`, for when it is run by hand.

Each database is baselined once, before the runner is first used on it:
`--baseline <the last file it has>`, then `node scripts/migrate.js` applies the rest.
`_bmad-output/pending-migrations.md` stays the human record of what production still needs.

## 2. Create the storage buckets

Storage → New bucket, one for each. All are read by the image proxy, so make them
**public** unless you plan to sign URLs:

- `profile-pictures`
- `blog-images`
- `counselling-images`
- `events-poster`
- `manual-bookings`
- `certificate-templates`

## 3. Seed a login

With `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` set in `.env`:

    node scripts/seed-initial-data.js

Creates a superadmin, a therapist (with commission rates and a package) and a client,
and prints their passwords once. Set `SEED_ADMIN_PASSWORD` etc. in `.env` to pin them.
Re-running updates rather than duplicating.

## Where this schema came from

It is derived from every Supabase query in the backend and frontend — the columns are
the ones the code actually reads and writes. It is **not** a dump of the old Wix-era
database, so:

- Columns the old database had that the code never touches are absent.
- Types are inferred from usage. Money is `numeric(10,2)`, timestamps are `timestamptz`,
  loosely-shaped fields are `jsonb`. Review anything that matters before you rely on it.
- Status columns are plain `text` with no `CHECK` constraint, because the code writes a
  wide and not-fully-enumerable set of status values.

## Row Level Security

RLS is enabled on every table with **no policies**, which denies all access to the `anon`
key. This is deliberate: the backend uses the `service_role` key, which bypasses RLS, so
the API is unaffected — but the `anon` key ships to the browser, and without RLS anyone
could read these tables directly from the client.

If you later want the browser to read a table directly, add a policy for that table only.
`newsletter_subscribers` is currently written from a Next.js route handler using the
service role key, so it needs no policy.

## Known gap

`sessions.locally_modified` is vestigial — it existed only for the removed Wix sync. It
is kept because some code still writes it, and can be dropped once those writes go.

## Local (Docker)

From the koott-b root:

    supabase start
    DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:54322/postgres node scripts/migrate.js

On a new local database the runner applies every file. A local database that already had
migrations from before the runner is baselined first (`--baseline <its last file>`). Then
create the six buckets above (public), set `.env` to the URL and keys that `supabase status`
prints, and run the seed scripts (`seed-initial-data.js`, `seedDemoTherapists.js`,
`seedDemoAvailability.js`, `seedDemoUsers.js`).

`supabase db reset` wipes everything (schema, buckets, seeded rows and the ledger) and
re-applies nothing (`[db.migrations]` is off in `config.toml`), so after a reset redo all
three steps. `supabase db push` is not used: the runner is the one path (AD-16).
