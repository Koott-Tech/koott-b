-- 0089: what this database is (parallel AWS story 10.2, criterion 6).
--
-- Function (service role only):
--   database_environment()   'local', 'demo', 'staging' or 'production', or null when nobody has said it
--
-- The word itself stands in the comment of the database ("koott environment: staging"), where
-- scripts/bootstrap-database.js writes it when it makes the database. It is not a row: a copy of
-- production's tables into another database would bring production's rows, but never its word.
-- The scripts that fill or empty a database ask this function through the database API, which is the
-- way they write, so the answer is about the very database they would change (utils/databaseMark.js).
--
-- Additions only: no row, column or function changes. Safe to run again. Plain Postgres and Supabase.
-- Order: any. Without it those scripts take the database as one that says nothing.

create or replace function public.database_environment()
returns text
language sql
stable
set search_path = pg_catalog
as $$
  select (regexp_match(shobj_description(d.oid, 'pg_database'), '^koott environment: (local|demo|staging|production)$'))[1]
    from pg_database d
   where d.datname = current_database();
$$;

revoke all on function public.database_environment() from public, anon, authenticated;
grant execute on function public.database_environment() to service_role;

comment on function public.database_environment() is
  'What this database is: local, demo, staging or production; null when nobody said it (story 10.2). Service role only.';

notify pgrst, 'reload schema';

-- Rollback (nothing else uses it):
--   drop function if exists public.database_environment();
--   notify pgrst, 'reload schema';
