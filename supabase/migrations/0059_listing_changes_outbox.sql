-- The therapist list refreshes on databases without pg_net too (story 1.2). Replaces 0037 where
-- pg_net is not available (scripts/migrate.js REPLACED); where it is, 0037 ran and this adds to it.
--
-- The trigger on `psychologists` keeps its rules: columns that do not show on the listing are
-- ignored, no `internal_webhooks` row means do nothing, and nothing here fails the write.
--   pg_net there (Supabase)     the call goes out at once, as before; no row is written
--   pg_net not there (RDS)      one row is added to `listing_changes`; koott-b's worker job
--                               `listing-refresh` makes one call for all waiting rows, every
--                               20 seconds (jobs/listingRefreshJob.js)
-- One new row per change, never one shared row, so two edits at once do not wait on each other.
--
-- Rows arriving by logical replication do not fire it: an ordinary trigger is off in the apply
-- worker. Leave `listing_changes` and `internal_webhooks` out of any copy between databases: both
-- belong to the database they are in.
--
-- Stock Postgres and the three roles only (AD-16). Safe to re-run.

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
set lock_timeout = '500ms' -- a locked outbox gives up here, before the write's own limit
as $$
declare
  hook record;
  -- Columns that change without the listing changing: calendar token refreshes,
  -- password and sign-in fields, and the timestamp every write bumps.
  quiet text[] := array['google_calendar_credentials', 'google_id', 'password_hash',
                        'private_note_password_hash', 'updated_at', 'user_id'];
begin
  if tg_op = 'UPDATE' and (to_jsonb(new) - quiet) is not distinct from (to_jsonb(old) - quiet) then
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
  -- A refresh is a nicety: never let it fail the therapist's own write.
  raise warning 'notify_listing_changed: %', sqlerrm;
  return null;
end;
$$;

revoke all on function public.notify_listing_changed() from public, anon, authenticated;
grant execute on function public.notify_listing_changed() to service_role;

drop trigger if exists psychologists_listing_changed on public.psychologists;
create trigger psychologists_listing_changed
  after insert or update or delete on public.psychologists
  for each row execute function public.notify_listing_changed();

notify pgrst, 'reload schema';
