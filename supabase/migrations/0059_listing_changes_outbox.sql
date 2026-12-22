-- The therapist list refreshes on databases without pg_net too (story 1.2). Replaces 0037 where
-- pg_net is not available (scripts/migrate.js REPLACED); where it is, 0037 ran and this adds to it.
--
-- The triggers on `psychologists` keep 0037's rules: columns that do not show on the listing are
-- ignored, and no `internal_webhooks` row means do nothing.
--   pg_net there (Supabase)     the call goes out at once, as before; no row is written
--   pg_net not there (RDS)      one row is added to `listing_changes`; koott-b's worker job
--                               `listing-refresh` makes one call for all waiting rows, every
--                               20 seconds (jobs/listingRefreshJob.js)
-- Always a new row, never one shared row, so two edits at once do not wait on each other.
--
-- They run once per statement, not once per therapist: an import of 100 makes one call or one row
-- (an upsert that both adds and changes makes two).
--
-- What this may cost the write: an error in here is a warning, never the write's. A lock someone
-- holds on `listing_changes` or `internal_webhooks` is waited for at most half a second, once per
-- statement, and that time counts towards the statement's own limit (8 seconds through PostgREST).
--
-- Rows arriving by logical replication do not fire them: an ordinary trigger is off in the apply
-- worker. Leave `listing_changes` and `internal_webhooks` out of any copy between databases: both
-- belong to the database they are in.
--
-- Stock Postgres and the three roles only (AD-16). Safe to re-run. Run it whole, in one transaction,
-- as the runner does.

-- First of all, because an edit takes `psychologists` first and then, in its trigger, the two tables
-- below. In the other order the two wait for each other, and one of them is stopped: this file, or
-- the edit's refresh. Edits now wait until this commits; reads do not. Outside a transaction this
-- line is an error, on purpose.
lock table public.psychologists in share row exclusive mode;

create table if not exists public.internal_webhooks (
  name text primary key,
  url text not null,
  secret text not null,
  updated_at timestamptz not null default now()
);
alter table public.internal_webhooks enable row level security;
revoke all on table public.internal_webhooks from anon, authenticated;

create table if not exists public.listing_changes (
  id bigint generated always as identity primary key,
  table_name text not null,
  op text not null,
  changed_at timestamptz not null default now()
);
comment on table public.listing_changes is
  'Therapist changes waiting for the worker job listing-refresh; empty where pg_net calls at once. Service role only.';
alter table public.listing_changes enable row level security;
revoke all on table public.listing_changes from anon, authenticated;
revoke all on sequence public.listing_changes_id_seq from anon, authenticated;

create or replace function public.notify_listing_changed()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
set lock_timeout = '500ms'
as $$
declare
  hook record;
  changed boolean;
  -- Columns that change without the listing changing: calendar token refreshes,
  -- password and sign-in fields, and the timestamp every write bumps.
  quiet text[] := array['google_calendar_credentials', 'google_id', 'password_hash',
                        'private_note_password_hash', 'updated_at', 'user_id'];
begin
  -- A statement that reached no row fires these triggers too.
  if tg_op = 'UPDATE' then
    changed := exists (select to_jsonb(n) - quiet from new_rows n except all select to_jsonb(o) - quiet from old_rows o);
  elsif tg_op = 'INSERT' then
    changed := exists (select 1 from new_rows);
  else
    changed := exists (select 1 from old_rows);
  end if;
  if not changed then
    return null;
  end if;

  select url, secret into hook from public.internal_webhooks where name = 'listing_changed';
  if not found then
    return null;
  end if;

  -- Named only inside execute, so the function also works where the schema `net` does not exist.
  if to_regprocedure('net.http_post(text, jsonb, jsonb, jsonb, integer)') is not null then
    execute 'select net.http_post(url := $1, body := $2, headers := $3, timeout_milliseconds := 5000)'
      using hook.url,
            jsonb_build_object('table', tg_table_name, 'op', tg_op),
            jsonb_build_object('Content-Type', 'application/json', 'x-webhook-secret', hook.secret);
  else
    insert into public.listing_changes (table_name, op) values (tg_table_name, tg_op);
  end if;
  return null;
exception when others then
  -- A refresh is a nicety: an error here must not fail the therapist's own write.
  raise warning 'notify_listing_changed: %', sqlerrm;
  return null;
end;
$$;

revoke all on function public.notify_listing_changed() from public, anon, authenticated;
grant execute on function public.notify_listing_changed() to service_role;

-- `create or replace`, not a drop: a drop makes every read of the table wait. The first one takes
-- the place of 0037's trigger of that name.
create or replace trigger psychologists_listing_changed
  after update on public.psychologists
  referencing old table as old_rows new table as new_rows
  for each statement execute function public.notify_listing_changed();
create or replace trigger psychologists_listing_added
  after insert on public.psychologists
  referencing new table as new_rows
  for each statement execute function public.notify_listing_changed();
create or replace trigger psychologists_listing_removed
  after delete on public.psychologists
  referencing old table as old_rows
  for each statement execute function public.notify_listing_changed();

notify pgrst, 'reload schema';
