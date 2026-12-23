-- 0070: the answers given when a session is completed, and each therapist's Google Sheet (story 5.2).
--
-- Columns, named and typed as in production, which has them already:
--   sessions   the answers, first or follow-up, and when the session was written to the sheet
--   clients    the facts about the person and the partner
--
-- Tables (service role only):
--   therapist_sheets     the Google spreadsheet of each therapist (as in production)
--   session_sheet_rows   sessions whose row in a sheet has to be written or changed, and the
--                        spreadsheet that holds, or may hold, the row
--   sheet_writer         who writes to Google now: one writer at a time, for every koott-b process
--
-- A session whose status, completion date or therapist changes is marked as not yet written, by a
-- trigger, whichever route changed it. Rows copied from another database do not fire it.
--
-- Additions only: no existing row changes. Safe to run again. It also runs on production's structure,
-- but scripts/production-upgrade/upgrade.js then stops, as it takes exactly production's structure:
-- upgrade first, then the migrations. Plain Postgres. Order: this file first, then koott-b.

alter table public.sessions add column if not exists client_status              text;
alter table public.sessions add column if not exists condition                  text;
alter table public.sessions add column if not exists concern_duration           text;
alter table public.sessions add column if not exists therapy_trigger            text;
alter table public.sessions add column if not exists therapy_awareness          text;
alter table public.sessions add column if not exists tried_therapy_before       text;
alter table public.sessions add column if not exists therapy_hesitation         text;
alter table public.sessions add column if not exists client_opening_statement   text;
alter table public.sessions add column if not exists to_operation               text;
alter table public.sessions add column if not exists therapist_session_sequence text;
alter table public.sessions add column if not exists sheet_synced_at            timestamptz;

alter table public.clients add column if not exists sex               text;
alter table public.clients add column if not exists pronouns          text;
alter table public.clients add column if not exists age               integer;
alter table public.clients add column if not exists age_group         text;
alter table public.clients add column if not exists location          text;
alter table public.clients add column if not exists partner_age_group text;
alter table public.clients add column if not exists partner_sex       text;
alter table public.clients add column if not exists partner_location  text;

create index if not exists idx_sessions_sheet_sync on public.sessions (completion_date) where sheet_synced_at is null;

create table if not exists public.therapist_sheets (
  psychologist_id uuid primary key references public.psychologists(id) on delete cascade,
  spreadsheet_id  text not null,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);

create table if not exists public.session_sheet_rows (
  session_id     uuid primary key references public.sessions(id) on delete cascade,
  spreadsheet_id text, -- noted before the row is written, so a lost answer cannot lose the row
  waiting        boolean not null default true,
  changed_at     timestamptz not null default now()
);
create index if not exists session_sheet_rows_waiting_idx on public.session_sheet_rows (changed_at) where waiting;

create table if not exists public.sheet_writer (
  id     boolean primary key default true check (id),
  holder uuid not null,
  until  timestamptz not null
);

alter table public.therapist_sheets enable row level security;
alter table public.session_sheet_rows enable row level security;
alter table public.sheet_writer enable row level security;
revoke all on table public.therapist_sheets, public.session_sheet_rows, public.sheet_writer from public, anon, authenticated;
grant select, insert, update, delete on table public.therapist_sheets, public.session_sheet_rows, public.sheet_writer to service_role;

-- The session has to be written (again). A row that was written stands in the sheet of the therapist
-- it had then.
create or replace function public.session_sheet_changed() returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_sheet text;
begin
  if old.sheet_synced_at is not null then
    select spreadsheet_id into v_sheet from public.therapist_sheets where psychologist_id = old.psychologist_id;
  end if;
  insert into public.session_sheet_rows as r (session_id, spreadsheet_id, waiting, changed_at)
  values (new.id, v_sheet, true, clock_timestamp())
  on conflict (session_id) do update set
    spreadsheet_id = coalesce(r.spreadsheet_id, excluded.spreadsheet_id), waiting = true, changed_at = excluded.changed_at;
  new.sheet_synced_at := null;
  return new;
end;
$$;

drop trigger if exists session_sheet_changed on public.sessions;
create trigger session_sheet_changed before update on public.sessions
for each row when (
  (old.status is distinct from new.status or old.completion_date is distinct from new.completion_date
    or old.psychologist_id is distinct from new.psychologist_id)
  and (old.status = 'completed' or new.status = 'completed' or old.sheet_synced_at is not null)
) execute function public.session_sheet_changed();

-- One writer at a time, by the database's clock. A writer that stopped is over when its time is.
create or replace function public.take_sheet_writer(p_holder uuid, p_ms integer) returns boolean
language plpgsql
set search_path = public
as $$
declare
  v_now timestamptz := clock_timestamp();
begin
  insert into public.sheet_writer as w (id, holder, until) values (true, p_holder, v_now + p_ms * interval '1 millisecond')
  on conflict (id) do update set holder = excluded.holder, until = excluded.until where w.until <= clock_timestamp();
  return found;
end;
$$;

create or replace function public.free_sheet_writer(p_holder uuid) returns void
language sql
set search_path = public
as $$
  delete from public.sheet_writer where holder = p_holder;
$$;

revoke all on function public.session_sheet_changed(), public.take_sheet_writer(uuid, integer), public.free_sheet_writer(uuid) from public, anon, authenticated;
grant execute on function public.take_sheet_writer(uuid, integer), public.free_sheet_writer(uuid) to service_role;

notify pgrst, 'reload schema';
