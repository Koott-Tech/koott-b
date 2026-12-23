-- 0072 — files that are not yet the same in both stores (parallel AWS story 3.1).
--
-- With STORAGE_MODE=both a file is saved in S3 and in Supabase. One row here is one file that koott-b
-- is changing now, or that one store still misses. The row is written before the first store is
-- touched and goes away when both have the change, so a stop at any point leaves a row to repair and
-- never a file nobody knows of. In every other mode the table stays empty.
--
--   action      save | delete | copy (one file copied by hand from one store to the other)
--   s3, supabase  done: the store has this change. waiting: it does not, or nobody knows
--   undo        the person was told the change failed: bring back what was there before
--   existed     was there a file of this name before (null: not known)
--   replace     the repair may write over a different file it finds
--   before      the row this change took the place of, whole (null: there was none)
--   change_id   made new by every begin and every claim. Only its holder can finish the row
--   held_until  the holder's time. Until then nobody else changes this file, so an older version is
--               never written after a newer one
--   s3_late_until, supabase_late_until  a store gave no answer to a write: that write may still land
--               until then, so nothing the store holds counts before it
--
-- Three functions, for koott-b only (utils/fileRepairs.js):
--   file_change_begin   takes the file for one change: { ok, change_id, before, s3_late, supabase_late },
--                       or { reason: busy | unsettled | waiting }
--   file_change_finish  how it went: clear (both have it), keep (the repair goes on), restore
--                       (nothing was touched), fail (a repair that did not work). False when the
--                       file was no longer held by this change: then nothing is written
--   file_repair_claim   takes the next file to repair, or the named one. Two workers never get the same
--
-- Holds file names, so: row security on, no policy, service_role only. Leave this table out of any
-- copy between databases. Only additions; safe to run twice. Plain Postgres 17 and Supabase.

create table if not exists public.file_repairs (
  bucket               text        not null,
  key                  text        not null,
  change_id            uuid        not null default gen_random_uuid(),
  action               text        not null check (action in ('save', 'delete', 'copy')),
  s3                   text        not null default 'waiting' check (s3 in ('done', 'waiting')),
  supabase             text        not null default 'waiting' check (supabase in ('done', 'waiting')),
  undo                 boolean     not null default false,
  existed              boolean,
  replace              boolean     not null default false,
  sha256               text,
  size                 bigint,
  content_type         text,
  cache_control        text,
  before               jsonb,
  held_until           timestamptz,
  s3_late_until        timestamptz,
  supabase_late_until  timestamptz,
  failures             integer     not null default 0,
  needs_person         boolean     not null default false,
  reason               text,
  next_try_at          timestamptz not null default now(),
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  primary key (bucket, key)
);

create index if not exists file_repairs_next_try_idx on public.file_repairs (next_try_at) where not needs_person;

alter table public.file_repairs enable row level security;
revoke all on table public.file_repairs from public, anon, authenticated;
grant select, insert, update, delete on table public.file_repairs to service_role;

comment on table public.file_repairs is
  'Files being changed, or missed by one of the two stores (STORAGE_MODE=both). Empty when both are the same.';

-- p_change: { action, sha256, size, content_type, cache_control, replace }. p_force: take a file whose
-- last change was cut off and could not be settled first.
create or replace function public.file_change_begin(
  p_bucket text, p_key text, p_change jsonb, p_hold_seconds integer, p_force boolean default false
) returns jsonb
language plpgsql
set search_path = public
set lock_timeout = '3s'
as $$
declare
  v_id  uuid := gen_random_uuid();
  v_row public.file_repairs%rowtype;
begin
  loop
    insert into public.file_repairs (bucket, key, change_id, action, replace, sha256, size, content_type, cache_control, held_until)
    values (p_bucket, p_key, v_id, p_change ->> 'action', coalesce((p_change ->> 'replace')::boolean, false),
            p_change ->> 'sha256', (p_change ->> 'size')::bigint, p_change ->> 'content_type', p_change ->> 'cache_control',
            clock_timestamp() + make_interval(secs => p_hold_seconds))
    on conflict (bucket, key) do nothing;
    if found then
      return jsonb_build_object('ok', true, 'change_id', v_id, 'before', null, 's3_late', false, 'supabase_late', false);
    end if;
    select * into v_row from public.file_repairs r where r.bucket = p_bucket and r.key = p_key for update;
    exit when found; -- it was cleared between the two: once more
  end loop;

  if v_row.held_until > clock_timestamp() then
    return jsonb_build_object('ok', false, 'reason', 'busy');
  end if;
  if p_change ->> 'action' = 'copy' then
    return jsonb_build_object('ok', false, 'reason', 'waiting');
  end if;
  if not p_force and v_row.s3 = 'waiting' and v_row.supabase = 'waiting'
     and (v_row.action = 'save' or (v_row.action = 'delete' and v_row.undo)) then
    return jsonb_build_object('ok', false, 'reason', 'unsettled');
  end if;

  update public.file_repairs r
     set change_id = v_id, action = p_change ->> 'action', s3 = 'waiting', supabase = 'waiting', undo = false, existed = null,
         replace = coalesce((p_change ->> 'replace')::boolean, false), sha256 = p_change ->> 'sha256',
         size = (p_change ->> 'size')::bigint, content_type = p_change ->> 'content_type', cache_control = p_change ->> 'cache_control',
         before = to_jsonb(v_row), held_until = clock_timestamp() + make_interval(secs => p_hold_seconds),
         failures = 0, needs_person = false, reason = null, next_try_at = clock_timestamp(), updated_at = clock_timestamp()
   where r.bucket = p_bucket and r.key = p_key;
  return jsonb_build_object('ok', true, 'change_id', v_id, 'before', to_jsonb(v_row),
    's3_late', coalesce(v_row.s3_late_until > clock_timestamp(), false),
    'supabase_late', coalesce(v_row.supabase_late_until > clock_timestamp(), false));
end;
$$;

-- p_result: { s3, supabase, undo, existed, replace, s3_late, supabase_late (seconds), pause (seconds),
--             max_failures, needs_person, reason }
create or replace function public.file_change_finish(
  p_bucket text, p_key text, p_change_id uuid, p_outcome text, p_result jsonb default '{}'::jsonb
) returns boolean
language plpgsql
set search_path = public
set lock_timeout = '3s'
as $$
declare
  v_row   public.file_repairs%rowtype;
  v_old   public.file_repairs%rowtype;
  v_now   timestamptz;
  v_s3    timestamptz;
  v_supa  timestamptz;
  v_fails integer;
begin
  if p_outcome not in ('clear', 'keep', 'restore', 'fail') then
    raise exception 'file_change_finish: unknown outcome';
  end if;
  select * into v_row from public.file_repairs r
   where r.bucket = p_bucket and r.key = p_key and r.change_id = p_change_id for update;
  if not found then return false; end if;
  v_now := clock_timestamp();

  if p_outcome = 'clear' or (p_outcome = 'restore' and v_row.before is null) then
    delete from public.file_repairs r where r.bucket = p_bucket and r.key = p_key;
    return true;
  end if;
  if p_outcome = 'restore' then
    v_old := jsonb_populate_record(null::public.file_repairs, v_row.before);
    v_old.change_id := gen_random_uuid();
    v_old.held_until := null;
    delete from public.file_repairs r where r.bucket = p_bucket and r.key = p_key;
    insert into public.file_repairs select v_old.*;
    return true;
  end if;

  v_s3   := greatest(v_row.s3_late_until, v_now + make_interval(secs => (p_result ->> 's3_late')::integer));
  v_supa := greatest(v_row.supabase_late_until, v_now + make_interval(secs => (p_result ->> 'supabase_late')::integer));
  v_fails := case when p_outcome = 'fail' then v_row.failures + 1 else 0 end;
  update public.file_repairs r
     set s3 = coalesce(p_result ->> 's3', r.s3), supabase = coalesce(p_result ->> 'supabase', r.supabase),
         undo = coalesce((p_result ->> 'undo')::boolean, r.undo), existed = coalesce((p_result ->> 'existed')::boolean, r.existed),
         replace = coalesce((p_result ->> 'replace')::boolean, r.replace),
         before = case when 'done' in (coalesce(p_result ->> 's3', r.s3), coalesce(p_result ->> 'supabase', r.supabase)) then null else r.before end,
         change_id = gen_random_uuid(), held_until = null, s3_late_until = v_s3, supabase_late_until = v_supa,
         failures = v_fails, reason = left(p_result ->> 'reason', 100),
         needs_person = coalesce((p_result ->> 'needs_person')::boolean, false) or coalesce(v_fails >= (p_result ->> 'max_failures')::integer, false),
         next_try_at = greatest(v_now + make_interval(secs => coalesce((p_result ->> 'pause')::integer, 0)), v_s3, v_supa),
         updated_at = v_now
   where r.bucket = p_bucket and r.key = p_key;
  return true;
end;
$$;

-- Without a name: the file that has waited longest and is due. With one: that file, also when it
-- needs a person or is not due yet, but never while it is held or a late write may still land.
create or replace function public.file_repair_claim(
  p_hold_seconds integer, p_bucket text default null, p_key text default null
) returns setof public.file_repairs
language plpgsql
set search_path = public
set lock_timeout = '3s'
as $$
begin
  return query
  with due as materialized ( -- once, so one call never takes two files
    select f.bucket, f.key from public.file_repairs f
     where (f.held_until is null or f.held_until <= clock_timestamp())
       and (f.s3_late_until is null or f.s3_late_until <= clock_timestamp())
       and (f.supabase_late_until is null or f.supabase_late_until <= clock_timestamp())
       and case when p_key is null then not f.needs_person and f.next_try_at <= clock_timestamp()
                else f.bucket = p_bucket and f.key = p_key end
     order by f.next_try_at, f.bucket, f.key
     limit 1
     for update skip locked)
  update public.file_repairs r
     set change_id = gen_random_uuid(), held_until = clock_timestamp() + make_interval(secs => p_hold_seconds), updated_at = clock_timestamp()
    from due
   where r.bucket = due.bucket and r.key = due.key
  returning r.*;
end;
$$;

do $$
declare f text;
begin
  foreach f in array array[
    'file_change_begin(text, text, jsonb, integer, boolean)',
    'file_change_finish(text, text, uuid, text, jsonb)',
    'file_repair_claim(integer, text, text)'
  ] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end $$;

notify pgrst, 'reload schema';
