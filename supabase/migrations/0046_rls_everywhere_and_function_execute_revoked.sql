-- 0046 — every table has row level security on, and no function runs with the public key
-- (story 11.2, requirements 1 and 2; SB-25, SF-05, SB-19; AD-14, AD-16).
--
-- 1. psychologist_date_blocks (0018) was created without RLS: anyone holding the anon key
--    (it ships in koott-f's JavaScript) could read therapists' leave reasons through Supabase
--    REST, or insert / delete blocks for every therapist. RLS on with no policies, and the
--    table revoked from anon and authenticated, as every new table is (13.4c). koott-b reads
--    and writes it with the service role, which RLS does not apply to: unchanged.
--    Any other table in public still without RLS gets it too, so the check
--    "0 tables in public without RLS" holds on every database.
--
-- 2. Functions: execute is revoked from public, anon and authenticated on every function in
--    public (the mkt_* reports from 0013 — mkt_source_stats, mkt_funnel, mkt_funnel_dropoff,
--    mkt_therapist_stats, mkt_sessions, mkt_vitals — were callable with the anon key) and
--    granted to service_role, so koott-b's .rpc() calls (delete_client_cascade,
--    increment_coupon_redemptions, increment_failed_attempts, analytics_*, mkt_*) work as
--    before. Trigger functions keep firing: Postgres checks execute when a trigger is created,
--    not when it fires.
--    Default privileges do the same for functions this role (the migration runner) adds later:
--    in public, none for anon / authenticated, execute for service_role; and, since PUBLIC's
--    execute on new functions is granted globally, it is revoked globally for this role.
--
-- Stock Postgres and the three roles only (AD-16). Safe to re-run (a second run changes
-- nothing). Applied to the local database only (scripts/migrate.js, host 127.0.0.1); demo and
-- production are rows in _bmad-output/pending-migrations.md.

-- 1. RLS ----------------------------------------------------------------------------------
alter table psychologist_date_blocks enable row level security;
revoke all on table psychologist_date_blocks from anon, authenticated;

do $$
declare
  t record;
begin
  for t in
    select schemaname, tablename
    from pg_tables
    where schemaname = 'public' and not rowsecurity
  loop
    execute format('alter table %I.%I enable row level security', t.schemaname, t.tablename);
  end loop;
end $$;

-- 2. Functions ----------------------------------------------------------------------------
do $$
declare
  f record;
begin
  for f in
    select p.oid::regprocedure as sig
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.prokind in ('f', 'p')
  loop
    execute format('revoke execute on routine %s from public, anon, authenticated', f.sig);
    execute format('grant execute on routine %s to service_role', f.sig);
  end loop;
end $$;

alter default privileges in schema public revoke execute on functions from public, anon, authenticated;
alter default privileges revoke execute on functions from public;
alter default privileges in schema public grant execute on functions to service_role;
