-- While the old system leads, only the copy may write in the tables it fills (story 2.1).
--
-- It does something only in a database that started as production's structure
-- (scripts/production-upgrade/upgrade.js); in a database made by the migrations it changes nothing.
--
-- 1. A trigger, copy_refuses_writes, on each table the copy fills. It is OFF here. The copy's start
--    turns it on, and `copy.js open` turns it off at the switch (scripts/database-copy/writes.js).
--    On, every insert, update, delete and truncate is refused with a reason: also one made through a
--    function that runs with the owner's rights, and one a delete elsewhere would cause.
--    Rows that arrive by the copy do not fire it, as no ordinary trigger. Off, it costs nothing.
--    Turned on and off as a trigger, not by a row it reads, so that a transaction that began
--    earlier cannot still see the old answer.
--    The owner's own login passes when it says so (set koott.allow_write = on): for the load of
--    content at the switch. koott-b's API does not use that login.
--    Tables only the new system has, and the four that are not copied, stay writable. Only a delete
--    there is refused when a copied table links to the row's table (as assessments): Postgres then
--    sends a change to the copied table, also when no row points at the deleted one.
-- 2. production_upgrade.skipped_rows: every row of a transaction a person let the copy pass over,
--    and whether it was repaired since. Ids only.
-- 3. production_upgrade.taken_out: a row that was in the copy's way, whole, before it was removed.
-- 4. production_upgrade.copy_notes: since when the copy stands still, and what the last comparison
--    said (scripts/database-copy/notes.js). `copy.js open` goes by it.
--
-- The tables are the owner's alone: the schema is not offered by the API and no role may use it.
-- Stock Postgres only (AD-16). Only adds. Safe to run again.

do $do$
declare
  name text;
begin
  if to_regclass('production_upgrade.state') is null then
    return;
  end if;

  create table if not exists production_upgrade.skipped_rows (
    id           bigint generated always as identity primary key,
    lsn          pg_lsn not null,
    table_name   text not null,
    row_id       text not null,
    does         text not null,
    approved_by  text not null,
    skipped_at   timestamptz not null default now(),
    repaired_at  timestamptz,
    unique (lsn, table_name, row_id, does)
  );
  alter table production_upgrade.skipped_rows enable row level security;

  create table if not exists production_upgrade.taken_out (
    id           bigint generated always as identity primary key,
    table_name   text not null,
    row_id       text not null,
    row_was      jsonb not null,
    approved_by  text not null,
    taken_out_at timestamptz not null default now()
  );
  alter table production_upgrade.taken_out enable row level security;

  create table if not exists production_upgrade.copy_notes (
    what         text primary key,
    at           timestamptz not null,
    details      jsonb not null default '{}'
  );
  alter table production_upgrade.copy_notes enable row level security;

  create or replace function public.copy_refuses_writes()
  returns trigger
  language plpgsql
  set search_path = pg_catalog, pg_temp
  as $f$
  begin
    if current_setting('koott.allow_write', true) = 'on'
       and session_user = (select pg_get_userbyid(relowner) from pg_class where oid = tg_relid) then
      return null;
    end if;
    raise exception 'The old system still leads: % is filled by the database copy and cannot be changed here.', tg_table_name
      using errcode = '25006', hint = 'Change it in the old system. At the switch: node scripts/database-copy/copy.js open';
  end;
  $f$;
  revoke all on function public.copy_refuses_writes() from public, anon, authenticated;
  grant execute on function public.copy_refuses_writes() to service_role;

  for name in
    select t from production_upgrade.state, unnest(tables) t
     where t not in ('slot_locks', 'job_locks', 'user_sessions', 'account_lockouts') order by 1
  loop
    if not exists (select 1 from pg_trigger where tgrelid = format('public.%I', name)::regclass and tgname = 'copy_refuses_writes') then
      execute format('create trigger copy_refuses_writes before insert or update or delete or truncate on public.%I
        for each statement execute function public.copy_refuses_writes()', name);
      execute format('alter table public.%I disable trigger copy_refuses_writes', name);
    end if;
  end loop;
end $do$;
