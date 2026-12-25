-- Days that a therapist's Google Calendar closed, and what the therapist was told (story 5.12).
--
-- The calendar sync takes hours out of a day and left no trace of why. These two tables hold it:
--
--   calendar_closed_days      one row per day that the calendar closed (utils/closedDays.js writes it)
--   calendar_closed_notices   one row per message about such days, or per decision not to send one, so
--                             that each goes out once over all programs and restarts
--                             (services/closedDayNotices.js)
--
-- Nothing an event says is in them: no title, text, place or guest. event_code is a one-way code (sha256)
-- of the therapist's id and Google's id of the event. session_ids are ids only.
--
-- Only additions. No table that is copied from the old database changes, and koott-b from before this
-- file works as it did. Rows go with the therapist, and 90 days after their day. Service role only.
-- Safe to run twice. Plain Postgres and Supabase.

create table if not exists public.calendar_closed_days (
  psychologist_id  uuid not null references public.psychologists(id) on delete cascade,
  closed_date      date not null,
  event_code       text not null,
  several          boolean not null default false,
  repeats          boolean not null default false,
  first_day        date not null,
  last_day         date not null,
  ends_on          date not null,
  quiet            boolean not null default false,
  closed_at        timestamptz not null default now(),
  primary key (psychologist_id, closed_date, event_code)
);
create index if not exists calendar_closed_days_date_idx on public.calendar_closed_days (closed_date);

create table if not exists public.calendar_closed_notices (
  id               uuid primary key default gen_random_uuid(),
  psychologist_id  uuid not null references public.psychologists(id) on delete cascade,
  event_code       text not null,
  kind             text not null check (kind in ('soon', 'evening', 'start')),
  about_day        date not null,
  first_day        date,
  last_day         date,
  until_day        date,
  session_ids      uuid[] not null default '{}',
  skipped          boolean not null default false,
  created_at       timestamptz not null default now(),
  notice_at        timestamptz,
  task_at          timestamptz,
  claimed_by       uuid,
  claimed_at       timestamptz,
  sending_at       timestamptz,
  sent_at          timestamptz,
  failed_at        timestamptz,
  unique (psychologist_id, event_code, kind, about_day)
);

alter table public.calendar_closed_days enable row level security;
alter table public.calendar_closed_notices enable row level security;
revoke all on table public.calendar_closed_days, public.calendar_closed_notices from anon, authenticated;
grant all on table public.calendar_closed_days, public.calendar_closed_notices to service_role;

comment on table public.calendar_closed_days is
  'One row per day that a therapist''s Google Calendar closed. Nothing the event says (utils/closedDays.js).';
comment on column public.calendar_closed_days.event_code is
  'sha256 of the therapist''s id and Google''s id of the event (of the series, when it repeats). Several events: sha256 of their codes.';
comment on column public.calendar_closed_days.quiet is
  'No message soon after: the calendar was not yet marked as read with live jobs on (utils/calendarSyncToken.js).';
comment on column public.calendar_closed_days.ends_on is
  'The last day the event takes anything of. last_day leaves it out while the event takes only a part of it.';
comment on table public.calendar_closed_notices is
  'One row per message about closed days: claimed, sent, failed or skipped (services/closedDayNotices.js).';
comment on column public.calendar_closed_notices.until_day is
  'No new message about the event''s days up to here: last_day, or ends_on when that day was not in Koott yet.';

notify pgrst, 'reload schema';

-- Rollback (koott-b before this story reads neither table; koott-b with it logs that it could not record):
--   drop table if exists public.calendar_closed_notices, public.calendar_closed_days;
--   notify pgrst, 'reload schema';
