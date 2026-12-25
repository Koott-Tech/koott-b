-- 0076: what still has to be done for a session is saved with the session (parallel AWS story 7.3).
--
-- koott-b answers the client first, and makes the Meet link, the calendar event and the messages
-- after that. This table holds that work, so a stop loses none of it and two programs never do it
-- at once.
--
-- Table (service role only):
--   session_work            one line for each piece of work. `name` is unique: the same work is
--                           never saved twice. `steps` says how far it is ({"client": "sent"}: the
--                           booking email to the client went out). `work_by` holds the program doing
--                           it until `work_until`; a program that stopped lets go by itself then.
--                           `ended`: done, cancelled, past (the session's time came) or gone (the
--                           session was deleted). No name, address, number, text or link is stored
--
-- Functions (service role only):
--   claim_therapist_time    the one of 0063 with a ninth value, p_work { kind, turn, details }: writes
--                           the session as that one does, and its work in the same step
--   take_session_work       gives all open work of one session to one program, or says who has it.
--                           One program at a time works on a session, whatever the kinds of work
--   keep_session_work       that program is still at it
--   session_work_step       moves one step on, only from the state it was read in and only for the
--                           program that has the work: of two that would send, one does. Keeps the
--                           work for p_seconds more
--
-- Additions only: no existing row, column, function or trigger changes. Sessions from before, and
-- sessions copied from production, have no line, so nothing is made or sent for them. sessions has
-- no foreign key here, so that a copy can empty and fill it. Safe to run again. Plain Postgres.
-- Order: this file first, then koott-b. Without it koott-b books and sends as before, without the
-- work being saved.

create table if not exists public.session_work (
  id          uuid primary key default gen_random_uuid(),
  session_id  uuid not null,
  kind        text not null,
  name        text not null,
  details     jsonb not null default '{}'::jsonb,
  steps       jsonb not null default '{}'::jsonb,
  tries       integer not null default 0,
  work_by     uuid,
  work_until  timestamptz,
  tried_at    timestamptz,
  created_at  timestamptz not null default now(),
  finished_at timestamptz,
  ended       text check (ended in ('done', 'cancelled', 'past', 'gone'))
);
create unique index if not exists session_work_name_key on public.session_work (name);
create index if not exists session_work_session_idx on public.session_work (session_id);
create index if not exists session_work_open_idx on public.session_work (created_at) where finished_at is null;

alter table public.session_work enable row level security;
revoke all on table public.session_work from public, anon, authenticated;
grant select, insert, update, delete on table public.session_work to service_role;

create or replace function public.claim_therapist_time(
  p_therapist        uuid,
  p_from             date,
  p_to               date,
  p_session_statuses text[],
  p_lock_statuses    text[],
  p_now              timestamptz,
  p_seen             text[],
  p_write            jsonb,
  p_work             jsonb
) returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_out     jsonb := public.claim_therapist_time(p_therapist, p_from, p_to, p_session_statuses, p_lock_statuses, p_now, p_seen, p_write);
  v_session uuid := (v_out -> 'row' ->> 'id')::uuid;
begin
  if p_write ->> 'table' is distinct from 'sessions' or p_work ->> 'kind' is null then
    raise exception 'work is saved for sessions, with its kind';
  end if;
  if (v_out ->> 'ok')::boolean then
    insert into public.session_work (session_id, kind, name, details)
    values (v_session, p_work ->> 'kind', concat_ws(':', p_work ->> 'kind', v_session::text, p_work ->> 'turn'), coalesce(nullif(p_work -> 'details', 'null'::jsonb), '{}'::jsonb))
    on conflict (name) do nothing;
  end if;
  return v_out;
end;
$$;

-- Answers { ok: true, work: [lines] }
--      or { ok: false, reason: 'busy' }       another program has it
--      or { ok: false, reason: 'finished' }   nothing is open
--      or { ok: false, reason: 'none' }       nothing was ever saved for this session
create or replace function public.take_session_work(p_session uuid, p_worker uuid, p_seconds integer) returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_work jsonb;
begin
  perform pg_advisory_xact_lock(hashtextextended('session-work:' || p_session::text, 0));
  if exists (select 1 from public.session_work where session_id = p_session and finished_at is null
              and work_by is not null and work_by <> p_worker and work_until > clock_timestamp()) then
    return jsonb_build_object('ok', false, 'reason', 'busy');
  end if;
  with taken as (
    update public.session_work
       set work_by = p_worker, work_until = clock_timestamp() + make_interval(secs => p_seconds), tried_at = clock_timestamp(), tries = tries + 1
     where session_id = p_session and finished_at is null
    returning *
  )
  select jsonb_agg(to_jsonb(taken) order by created_at, id) into v_work from taken;
  if v_work is not null then
    return jsonb_build_object('ok', true, 'work', v_work);
  end if;
  return jsonb_build_object('ok', false, 'reason',
    case when exists (select 1 from public.session_work where session_id = p_session) then 'finished' else 'none' end);
end;
$$;

-- False: another program has the work now, or it is finished.
create or replace function public.keep_session_work(p_session uuid, p_worker uuid, p_seconds integer) returns boolean
language plpgsql
set search_path = public
as $$
begin
  update public.session_work set work_until = clock_timestamp() + make_interval(secs => p_seconds)
   where session_id = p_session and finished_at is null and work_by = p_worker;
  return found;
end;
$$;

-- p_from: the state the step was read in, null when it was not begun.
create or replace function public.session_work_step(p_id uuid, p_worker uuid, p_step text, p_from text, p_to text, p_seconds integer) returns boolean
language plpgsql
set search_path = public
as $$
begin
  update public.session_work set steps = steps || jsonb_build_object(p_step, p_to), work_until = clock_timestamp() + make_interval(secs => p_seconds)
   where id = p_id and finished_at is null and work_by = p_worker and steps ->> p_step is not distinct from p_from;
  return found;
end;
$$;

revoke execute on function public.claim_therapist_time(uuid, date, date, text[], text[], timestamptz, text[], jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.claim_therapist_time(uuid, date, date, text[], text[], timestamptz, text[], jsonb, jsonb) to service_role;
revoke execute on function public.take_session_work(uuid, uuid, integer) from public, anon, authenticated;
grant execute on function public.take_session_work(uuid, uuid, integer) to service_role;
revoke execute on function public.keep_session_work(uuid, uuid, integer) from public, anon, authenticated;
grant execute on function public.keep_session_work(uuid, uuid, integer) to service_role;
revoke execute on function public.session_work_step(uuid, uuid, text, text, text, integer) from public, anon, authenticated;
grant execute on function public.session_work_step(uuid, uuid, text, text, text, integer) to service_role;

comment on table public.session_work is
  'Work left to do for a session after its booking or move (services/sessionWork.js). No personal data.';

notify pgrst, 'reload schema';

-- Rollback (koott-b before this story does not call or read any of it):
--   drop function if exists public.claim_therapist_time(uuid, date, date, text[], text[], timestamptz, text[], jsonb, jsonb);
--   drop function if exists public.take_session_work(uuid, uuid, integer);
--   drop function if exists public.keep_session_work(uuid, uuid, integer);
--   drop function if exists public.session_work_step(uuid, uuid, text, text, text, integer);
--   drop table if exists public.session_work;
