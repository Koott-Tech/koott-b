-- Refresh the cached therapist list the moment a listing changes.
--
-- The home page keeps the therapist list for an hour (koott-f lib/homeTherapists.js)
-- and koott-b keeps public answers in memory (utils/cache.js). When a therapist is
-- added, removed, hidden or edited — through the admin screens, a script, or straight
-- in the Supabase dashboard — this trigger calls koott-b's
-- POST /api/internal/listing-changed, which clears its cache and has koott-f rebuild.
--
-- Where to call and the shared secret live in `internal_webhooks` (one row, name
-- 'listing_changed'), set per environment by scripts/setListingWebhook.js — not in
-- this file. No row = the trigger does nothing.
--
-- pg_net sends the request after the transaction commits and never blocks or fails
-- the write that fired it.

create extension if not exists pg_net with schema extensions;

create table if not exists public.internal_webhooks (
  name text primary key,
  url text not null,
  secret text not null,
  updated_at timestamptz not null default now()
);
-- Service role only: RLS on, no policies, no grants to the API roles.
alter table public.internal_webhooks enable row level security;
revoke all on public.internal_webhooks from anon, authenticated;

create or replace function public.notify_listing_changed()
returns trigger
language plpgsql
security definer
set search_path = public, extensions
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

  perform net.http_post(
    url := hook.url,
    body := jsonb_build_object('table', tg_table_name, 'op', tg_op),
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-webhook-secret', hook.secret),
    timeout_milliseconds := 5000
  );
  return null;
exception when others then
  -- A refresh is a nicety: never let it fail the therapist's own write.
  raise warning 'notify_listing_changed: %', sqlerrm;
  return null;
end;
$$;

revoke all on function public.notify_listing_changed() from public, anon, authenticated;

drop trigger if exists psychologists_listing_changed on public.psychologists;
create trigger psychologists_listing_changed
  after insert or update or delete on public.psychologists
  for each row execute function public.notify_listing_changed();
