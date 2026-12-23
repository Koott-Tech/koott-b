-- 0071 — operations keeps its daily tools (story 5.3, parallel AWS).
--
--   sessions.emergency_contact      what staff typed for this booking (production's own column and
--                                   type). It goes into the therapist's calendar event, and is
--                                   never shown to finance.
--   sessions.booked_by              who made the booking: 'website', 'staff' or 'record' (an added
--                                   record). Empty on rows from before: utils/bookedBy.js reads what
--                                   their payment says, and never guesses.
--   manual_booking_requests         one row per staff form (0051). New: which form (`kind`), its
--                                   first answer for a package (`answer`: ids, numbers, dates), and
--                                   how far its calendar events and messages are: `work_by` holds
--                                   the program doing them until `work_until`, `steps` lists what
--                                   was started, `finished_at` says all is done.
--   daily_report_sends              one row per date of the daily booking report, so that it is
--                                   sent once over all programs and restarts.
--   book_by_staff(...)              writes a whole staff booking in one step: the form's key, the
--                                   payment, every session and the purchase. Refused or cut off,
--                                   nothing of it is left, and the key is free again. Every live
--                                   session goes through claim_therapist_time (0063).
--   forget_old_rate(session)        a booking that became a couple package is paid at the couple
--                                   package rate: the amount the system wrote down before goes. Not
--                                   one that was paid out or set by hand in Finance. A trigger does
--                                   it in the same step as the change. It is an ordinary trigger, so
--                                   rows that come by the database copy (story 2.1) do not set it off;
--                                   nor does a load, which only inserts.
--
-- Only additions: no existing row changes, and koott-b before this story works as it did. Safe to
-- run again, and before or after production's rows are brought in. Service role only.

alter table public.sessions add column if not exists emergency_contact text;
alter table public.sessions add column if not exists booked_by text;
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'sessions_booked_by_check' and conrelid = 'public.sessions'::regclass) then
    alter table public.sessions add constraint sessions_booked_by_check check (booked_by in ('website', 'staff', 'record'));
  end if;
end;
$$;

alter table public.manual_booking_requests
  add column if not exists kind        text,
  add column if not exists answer      jsonb,
  add column if not exists work_by     uuid,
  add column if not exists work_until  timestamptz,
  add column if not exists steps       text[] not null default '{}',
  add column if not exists finished_at timestamptz;
create index if not exists manual_booking_requests_open_work_idx
  on public.manual_booking_requests (work_until) where finished_at is null and work_until is not null;

create table if not exists public.daily_report_sends (
  report_date  date primary key,
  claimed_by   uuid not null,
  claimed_at   timestamptz not null default now(),
  sending_at   timestamptz,
  sent_at      timestamptz,
  failed_at    timestamptz
);
alter table public.daily_report_sends enable row level security;
revoke all on table public.daily_report_sends from anon, authenticated;
grant all on table public.daily_report_sends to service_role;

-- One row into a table, without the columns this database does not have (payments differs between
-- databases). Only for the three tables book_by_staff writes besides sessions.
create or replace function public.staff_booking_row(p_table text, p_row jsonb) returns void
language plpgsql
set search_path = public
as $$
declare
  v_cols text;
begin
  if p_table is null or p_table not in ('packages', 'payments', 'client_packages') then
    raise exception 'staff_booking_row writes packages, payments and client_packages only';
  end if;
  select string_agg(quote_ident(k), ', ' order by k) into v_cols
    from jsonb_object_keys(p_row) as k
   where exists (select 1 from pg_attribute a
                  where a.attrelid = format('public.%I', p_table)::regclass and a.attname = k and a.attnum > 0 and not a.attisdropped);
  execute format('insert into public.%I (%s) select %s from jsonb_populate_record(null::public.%I, $1)', p_table, v_cols, v_cols, p_table)
    using p_row;
end;
$$;

-- p_work: { kind, answer, work,           the form, its answer, and whether events and messages follow
--           package, payment, purchase,   whole rows with the ids koott-b gave them; package and purchase may be null
--           join: { id, total, used, remaining },   the open purchase it takes one session of, as read
--           sessions: [{ row, from, to, live }] }   live: takes the therapist's time (not for a record of the past)
-- Answers { ok: true, sessions: [rows] }
--      or { ok: false, reason: 'repeat', request: row }     this form was already booked
--      or { ok: false, reason }    nothing written: 'changed' (read again and retry) or a reason of claim_therapist_time
create or replace function public.book_by_staff(
  p_key              text,
  p_created_by       uuid,
  p_worker           uuid,
  p_session_statuses text[],
  p_lock_statuses    text[],
  p_now              timestamptz,
  p_seen             text[],
  p_work             jsonb
) returns jsonb
language plpgsql
set search_path = public
set lock_timeout = '10s'
as $$
declare
  v_item     jsonb;
  v_row      jsonb;
  v_claim    jsonb;
  v_write    jsonb;
  v_cols     text;
  v_rows     jsonb := '[]'::jsonb;
  v_seen     text[] := coalesce(p_seen, '{}'::text[]);
  v_join     jsonb := nullif(p_work -> 'join', 'null'::jsonb);
  v_group    uuid;
  v_first    uuid;
  v_request  public.manual_booking_requests;
  v_reason   text;
begin
  -- A purchase of one session is no package: its session stands in no group.
  if (v_join ->> 'total')::integer > 1 then
    v_group := (v_join ->> 'id')::uuid;
  end if;
  begin
    if p_key is not null then
      -- A second submit waits here until the first one is written, or gone.
      insert into public.manual_booking_requests (request_key, created_by) values (p_key, p_created_by)
        on conflict (request_key) do nothing;
      if not found then
        select * into v_request from public.manual_booking_requests where request_key = p_key;
        return jsonb_build_object('ok', false, 'reason', 'repeat', 'request', to_jsonb(v_request));
      end if;
    end if;

    if jsonb_typeof(p_work -> 'package') = 'object' then
      perform public.staff_booking_row('packages', p_work -> 'package');
    end if;
    perform public.staff_booking_row('payments', p_work -> 'payment');

    for v_item in select value from jsonb_array_elements(p_work -> 'sessions') loop
      v_row := v_item -> 'row';
      v_write := jsonb_build_object('table', 'sessions', 'row', v_row);
      if v_group is not null then
        v_write := v_write || jsonb_build_object('group', v_group, 'total', v_join ->> 'total');
      end if;
      if (v_item ->> 'live')::boolean then
        v_claim := public.claim_therapist_time((v_row ->> 'psychologist_id')::uuid, (v_item ->> 'from')::date, (v_item ->> 'to')::date,
                                               p_session_statuses, p_lock_statuses, p_now, v_seen, v_write);
        if not (v_claim ->> 'ok')::boolean then
          raise exception using errcode = 'KB071', message = v_claim ->> 'reason';
        end if;
        v_row := v_claim -> 'row';
      else
        if v_group is not null then
          perform pg_advisory_xact_lock(hashtextextended('package:' || v_group::text, 0));
        end if;
        select string_agg(quote_ident(k), ', ' order by k) into v_cols from jsonb_object_keys(v_row) as k;
        execute format('insert into public.sessions as t (%s) select %s from jsonb_populate_record(null::public.sessions, $1) returning to_jsonb(t)', v_cols, v_cols)
          into v_row using v_row;
      end if;
      -- The purchase is as koott-b read it, so the session's number is still the right one.
      if v_group is not null and public.package_places_used(v_group, (v_row ->> 'id')::uuid) <> (v_join ->> 'used')::integer then
        raise exception using errcode = 'KB071', message = 'changed';
      end if;
      v_first := coalesce(v_first, (v_row ->> 'id')::uuid);
      v_rows := v_rows || jsonb_build_array(v_row);
      -- Its own sessions do not stand in each other's way: koott-b compared them with each other.
      v_seen := v_seen || ('s|' || (v_row ->> 'id') || '|' || (v_row ->> 'scheduled_date') || '|' || left(v_row ->> 'scheduled_time', 5)
                           || '|' || coalesce(v_row ->> 'package_id', '') || '|' || coalesce(v_row ->> 'session_type', '') || '|' || coalesce(v_row ->> 'duration_minutes', ''));
    end loop;

    update public.payments set session_id = v_first where id = (p_work -> 'payment' ->> 'id')::uuid;
    if jsonb_typeof(p_work -> 'purchase') = 'object' then
      perform public.staff_booking_row('client_packages', p_work -> 'purchase' || jsonb_build_object('first_session_id', v_first));
    elsif v_join is not null then
      update public.client_packages set remaining_sessions = (v_join ->> 'remaining')::integer, updated_at = now() where id = (v_join ->> 'id')::uuid;
    end if;

    if p_key is not null then
      update public.manual_booking_requests
         set session_id = v_first, kind = p_work ->> 'kind', answer = nullif(p_work -> 'answer', 'null'::jsonb), completed_at = now(),
             work_by = case when (p_work ->> 'work')::boolean then p_worker end,
             work_until = case when (p_work ->> 'work')::boolean then now() + interval '3 minutes' end,
             finished_at = case when (p_work ->> 'work')::boolean then null else now() end
       where request_key = p_key;
    end if;
    return jsonb_build_object('ok', true, 'sessions', v_rows);
  exception when sqlstate 'KB071' then
    -- Everything above is undone, the form's key too.
    v_reason := sqlerrm;
  end;
  return jsonb_build_object('ok', false, 'reason', v_reason);
end;
$$;

-- One DELETE with every condition: an amount Finance is just typing is waited for, and then stays.
-- koott-b writes no such row itself; they came with production's data. The two marks in `notes` are
-- the ones of utils/sessionCommission.js and Finance's First / Follow-up choice.
create or replace function public.forget_old_rate(p_session_id uuid) returns integer
language plpgsql
set search_path = public
as $$
declare
  v_gone integer;
begin
  delete from public.commission_history
   where session_id = p_session_id
     and lower(coalesce(payment_status, '')) <> 'paid'
     and position('MANUAL_COMMISSION_EDIT' in coalesce(notes, '')) = 0
     and position('|SEQ:' in coalesce(notes, '')) = 0;
  get diagnostics v_gone = row_count;
  return v_gone;
end;
$$;

create or replace function public.sessions_became_couple_package() returns trigger
language plpgsql
set search_path = public
as $$
begin
  perform public.forget_old_rate(new.id);
  return null;
end;
$$;

-- Runs only for an update that names one of the two columns AND makes the session a couple package, or
-- one of another size. Any other update, of one row or of all, never reaches the ledger.
create or replace trigger sessions_became_couple_package
  after update of session_type, session_count on public.sessions
  for each row
  when (new.session_type ~* 'couple|cpl' and new.session_count > 1
        and (coalesce(old.session_type, '') !~* 'couple|cpl' or old.session_count is distinct from new.session_count))
  execute function public.sessions_became_couple_package();

revoke execute on function public.forget_old_rate(uuid) from public, anon, authenticated;
grant execute on function public.forget_old_rate(uuid) to service_role;
revoke execute on function public.sessions_became_couple_package() from public, anon, authenticated;
grant execute on function public.sessions_became_couple_package() to service_role;

revoke execute on function public.staff_booking_row(text, jsonb) from public, anon, authenticated;
grant execute on function public.staff_booking_row(text, jsonb) to service_role;
revoke execute on function public.book_by_staff(text, uuid, uuid, text[], text[], timestamptz, text[], jsonb) from public, anon, authenticated;
grant execute on function public.book_by_staff(text, uuid, uuid, text[], text[], timestamptz, text[], jsonb) to service_role;

comment on column public.sessions.emergency_contact is
  'Emergency contact staff typed for this booking. For the calendar event; never shown to finance.';
comment on column public.sessions.booked_by is
  'website, staff or record (an added record). Empty: from before 0071, see utils/bookedBy.js.';
comment on table public.daily_report_sends is
  'One row per date of the daily booking report (services/dailyBookingReport.js): claimed, sent or failed.';

notify pgrst, 'reload schema';

-- Rollback (koott-b before this story does not call or read any of it):
--   drop function if exists public.book_by_staff(text, uuid, uuid, text[], text[], timestamptz, text[], jsonb);
--   drop function if exists public.staff_booking_row(text, jsonb);
--   drop trigger if exists sessions_became_couple_package on public.sessions;
--   drop function if exists public.sessions_became_couple_package();
--   drop function if exists public.forget_old_rate(uuid);
--   drop table if exists public.daily_report_sends;
--   drop index if exists public.manual_booking_requests_open_work_idx;
--   alter table public.manual_booking_requests drop column if exists kind, drop column if exists answer, drop column if exists work_by,
--     drop column if exists work_until, drop column if exists steps, drop column if exists finished_at;
--   alter table public.sessions drop constraint if exists sessions_booked_by_check, drop column if exists booked_by, drop column if exists emergency_contact;
