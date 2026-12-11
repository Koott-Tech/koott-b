# Database setup

## 1. Create the schema: the migration runner

Migrations are `migrations/NNNN_snake_name.sql`, plain Postgres, forward-only and safe to
re-run (AD-16). One runner applies them over `DATABASE_URL` and records each file in the
ledger table `public.schema_migrations` (file name, SHA-256 of the file, time applied):

    DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:54322/postgres node scripts/migrate.js

(`DATABASE_URL` may also sit in `.env`.) Commands:

| Command | What it does |
|---|---|
| `node scripts/migrate.js` | Applies, in file-name order, every file not in the ledger, each in its own transaction with its ledger row. A file with a `concurrently` statement (0024) runs statement by statement outside a transaction. On a failure it names the file, records nothing for it and exits 1; with nothing new it exits 0. It refuses a database that has tables but an empty ledger (baseline it first) and refuses to run while an applied file has changed. |
| `node scripts/migrate.js --status` | Lists applied and pending files; exits 1 when an applied file no longer matches its checksum. |
| `node scripts/migrate.js --baseline <file>` | For a database that already has migrations: records every file up to and including `<file>` as applied, without running any. Only on an empty ledger, so once per database, at the last file that database already has. |
| `--allow-production` | Needed when `DATABASE_URL` names a production Supabase project (`config/env.js` `PRODUCTION_SUPABASE_REFS`). Only the user runs that (AD-22). |

The runner prints the target as `host:port/database`, never the password. The ledger table is
created when missing, with RLS on, no policies, and no access for `anon` or `authenticated`.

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
- After a schema change the API needs `notify pgrst, 'reload schema';` (end the file with it).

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
