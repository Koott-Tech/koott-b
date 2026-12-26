-- 0087: two doors for the night of the switch, bookings and jobs (parallel AWS story 2.3, criterion 8).
--
-- One row says whether koott-b may take changes (`bookings`) and whether the worker may run jobs
-- (`jobs`). WITHOUT THE ROW NOTHING CHANGES: a laptop, the demo and the beta have none. The row is made
-- and turned by scripts/switch/doors.js only, never by this file and never by koott-b.
--
-- Tables (service role only):
--   switch_doors            at most one row. `*_since`: the last change of that door. `turn` goes up by one
--                           with each change of the bookings door, so that a program can say which change
--                           it has seen. `first_job_at` / `first_job`: the first job that ran since
--                           bookings last opened; set once, emptied only when bookings open again
--   switch_door_programs    one line for each running program, only while the row is there. The API, every 2
--                           seconds: which `turn` it has seen and how many changes it is still working on.
--                           A worker (`turn` empty), from before a live job begins until it has ended: `jobs`.
--                           A program takes its line away when it stops. A line that is old and still names
--                           a job or a change stays, until a person says that the program is stopped
--   switch_door_stopped     that: which program, what its line named, who said so (initials) and when. Only
--                           ever added to
--
-- Functions (service role only):
--   switch_doors_seen(program, turn, busy)   the API's one question: writes that line, answers the row,
--                                            or null without a row (then nothing is written);
--                                            with `unwritten` when the line could not be written
--   switch_doors_job(job, program, jobs)     the worker's question before each run, under the job's lock:
--                                            'none' (no row), 'open', 'shut' or 'open-unwritten'. When open it notes the
--                                            first job (of two at once one is noted) and, in the same step,
--                                            the worker's jobs, this one included. If those cannot be written
--                                            and bookings are open too, the job runs all the same
--                                            ('open-unwritten'): a normal day loses no job by this table
--   switch_doors_worker(program, jobs)       a worker says again what it runs, every few seconds, and none
--                                            at the end. Answers whether there is a row. The API too, when
--                                            it has stopped
-- Each waits 2 seconds at most for a lock on these tables.
--
-- It does not take the place of copy_refuses_writes (0077), with which the database itself refuses. No
-- copied table is touched. Nothing here says who anybody is.
-- Additions only. Safe to run again. Plain Postgres and Supabase.
-- Order: this file first, then koott-b. Without it koott-b goes on as with no row.

create table if not exists public.switch_doors (
  only_row       boolean primary key default true check (only_row),
  bookings       text not null default 'open' check (bookings in ('open', 'shut')),
  bookings_since timestamptz not null default now(),
  jobs           text not null default 'open' check (jobs in ('open', 'shut')),
  jobs_since     timestamptz not null default now(),
  turn           integer not null default 1,
  first_job_at   timestamptz,
  first_job      text
);
alter table public.switch_doors enable row level security;
revoke all on table public.switch_doors from public, anon, authenticated;
grant select, insert, update, delete on table public.switch_doors to service_role;

create table if not exists public.switch_door_programs (
  program uuid primary key,
  turn    integer,
  busy    integer not null default 0,
  jobs    text[] not null default '{}',
  seen_at timestamptz not null default now()
);
alter table public.switch_door_programs enable row level security;
revoke all on table public.switch_door_programs from public, anon, authenticated;
grant select, insert, update, delete on table public.switch_door_programs to service_role;

create table if not exists public.switch_door_stopped (
  program  uuid not null,
  jobs     text[] not null,
  busy     integer not null,
  heard_at timestamptz not null,
  said_at  timestamptz not null default clock_timestamp(),
  said_by  text not null check (said_by ~ '^[A-Za-z]{2,5}$'),
  primary key (program, said_at)
);
alter table public.switch_door_stopped enable row level security;
revoke all on table public.switch_door_stopped from public, anon, authenticated, service_role;
grant select, insert on table public.switch_door_stopped to service_role;

create or replace function public.switch_doors_seen(p_program uuid, p_turn integer, p_busy integer) returns jsonb
language plpgsql
set search_path = public
set lock_timeout = '2s'
as $$
declare
  v_doors jsonb;
begin
  select jsonb_build_object('bookings', bookings, 'jobs', jobs, 'turn', turn) into v_doors from public.switch_doors;
  if v_doors is null then
    return null;
  end if;
  -- The answer holds also when the line cannot be written. The program is then not heard of, and status says so.
  begin
    insert into public.switch_door_programs as p (program, turn, busy, seen_at)
    values (p_program, p_turn, p_busy, clock_timestamp())
    on conflict (program) do update set turn = excluded.turn, busy = excluded.busy, seen_at = excluded.seen_at;
  exception when others then
    return v_doors || '{"unwritten": true}';
  end;
  return v_doors;
end;
$$;

create or replace function public.switch_doors_worker(p_program uuid, p_jobs text[]) returns boolean
language plpgsql
set search_path = public
set lock_timeout = '2s'
as $$
begin
  if not exists (select 1 from public.switch_doors) then
    return false;
  end if;
  if cardinality(p_jobs) = 0 then
    delete from public.switch_door_programs where program = p_program;
  else
    insert into public.switch_door_programs as p (program, jobs, seen_at) values (p_program, p_jobs, clock_timestamp())
    on conflict (program) do update set jobs = excluded.jobs, seen_at = excluded.seen_at;
  end if;
  return true;
end;
$$;

create or replace function public.switch_doors_job(p_job text, p_program uuid, p_jobs text[]) returns text
language plpgsql
set search_path = public
set lock_timeout = '2s'
as $$
declare
  v_jobs text;
  v_bookings text;
begin
  -- Waits for a change of the row that is going on, and then goes by the new answer.
  update public.switch_doors set first_job_at = clock_timestamp(), first_job = p_job
   where jobs = 'open' and first_job_at is null;
  select jobs, bookings into v_jobs, v_bookings from public.switch_doors;
  if v_jobs = 'open' then
    begin
      perform public.switch_doors_worker(p_program, p_jobs);
    exception when others then
      if v_bookings = 'open' then
        return 'open-unwritten';
      end if;
      raise;
    end;
  end if;
  return coalesce(v_jobs, 'none');
end;
$$;

revoke execute on function public.switch_doors_seen(uuid, integer, integer) from public, anon, authenticated;
grant execute on function public.switch_doors_seen(uuid, integer, integer) to service_role;
revoke execute on function public.switch_doors_job(text, uuid, text[]) from public, anon, authenticated;
grant execute on function public.switch_doors_job(text, uuid, text[]) to service_role;
revoke execute on function public.switch_doors_worker(uuid, text[]) from public, anon, authenticated;
grant execute on function public.switch_doors_worker(uuid, text[]) to service_role;

comment on table public.switch_doors is
  'May koott-b take changes and run jobs (story 2.3)? No row: yes to both. Turned by scripts/switch/doors.js.';
comment on table public.switch_door_programs is
  'Which API programs know of the last change of the bookings door, what they still work on, and which jobs a worker runs.';
comment on table public.switch_door_stopped is
  'A person said that a program which was not heard of any more is stopped: which, who and when (scripts/switch/doors.js).';

notify pgrst, 'reload schema';

-- Taking it back opens both doors, so not while one is shut. Two steps, because a running koott-b that has
-- seen a row takes missing tables for a fault, and refuses every change until it is started again:
--   1. delete from public.switch_doors;   then wait 10 seconds (or start koott-b again after step 2)
--   2. the lines below. koott-b goes on as with no row
-- Rollback:
--   drop function if exists public.switch_doors_seen(uuid, integer, integer);
--   drop function if exists public.switch_doors_job(text, uuid, text[]);
--   drop function if exists public.switch_doors_worker(uuid, text[]);
--   drop table if exists public.switch_door_stopped;
--   drop table if exists public.switch_door_programs;
--   drop table if exists public.switch_doors;
