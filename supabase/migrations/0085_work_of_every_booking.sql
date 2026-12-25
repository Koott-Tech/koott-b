-- 0085: what follows the next session of a package, and what a deleted client's sessions still had to
-- do (parallel AWS story 7.3, criterion 1). Needs 0076, 0079 and 0080.
--
-- Functions (service role only):
--   claim_next_session          the one of 0079 with a ninth value, p_work { kind, turn, details }, as
--                               claim_therapist_time has it since 0076: the work is saved with the session
--   client_work_goes_with_it()  for the trigger below
--
-- Trigger:
--   client_erasures_work        on client_erasures, a table of koott-b's own that is never copied. Deleting
--                               a client (0080, erase_client) writes its line there last. The open work of
--                               that client's sessions goes in the same step, so nothing is made or sent
--                               any more; a program that is at it notices before its next message. An old
--                               calendar entry that a move had still to remove carries the person's name:
--                               it goes to the job client-erasure (client_erasure_work).
--
-- session_work.details now also holds, for a move: the time before and after, the therapist's id and the
-- ids of the calendar entries at the old time; for a package: how many sessions it has, and how many are
-- done and left; for a payment: Razorpay's id of it. Still no name, address, number, text or link.
--
-- Additions only: no row, column or function changes. Safe to run again. Plain Postgres.
-- Order: this file first, then koott-b. Without it koott-b books as before; the next session of a package
-- without a plan then has its work done, but not saved.

create or replace function public.claim_next_session(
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
  v_out     jsonb := public.claim_next_session(p_therapist, p_from, p_to, p_session_statuses, p_lock_statuses, p_now, p_seen, p_write);
  v_session uuid := (v_out -> 'row' ->> 'id')::uuid;
begin
  if p_work ->> 'kind' is null then
    raise exception 'work is saved with its kind';
  end if;
  if (v_out ->> 'ok')::boolean then
    insert into public.session_work (session_id, kind, name, details)
    values (v_session, p_work ->> 'kind', concat_ws(':', p_work ->> 'kind', v_session::text, p_work ->> 'turn'), coalesce(nullif(p_work -> 'details', 'null'::jsonb), '{}'::jsonb))
    on conflict (name) do nothing;
  end if;
  return v_out;
end;
$$;

create or replace function public.client_work_goes_with_it() returns trigger
language plpgsql
set search_path = public
as $$
begin
  insert into public.client_erasure_work (client_id, kind, what)
  select distinct new.client_id, 'calendar', jsonb_build_object('event', e.value, 'psychologist_id', w.details -> 'from' -> 'therapist')
    from public.session_work w
    join public.sessions s on s.id = w.session_id
   cross join lateral jsonb_array_elements_text(case when jsonb_typeof(w.details -> 'entries') = 'array' then w.details -> 'entries' else '[]'::jsonb end) e
   where s.client_id = new.client_id and w.finished_at is null
  on conflict do nothing;
  if found then new.finished_at := null; end if;
  delete from public.session_work w using public.sessions s where s.id = w.session_id and s.client_id = new.client_id;
  return new;
end;
$$;

drop trigger if exists client_erasures_work on public.client_erasures;
create trigger client_erasures_work before insert on public.client_erasures
  for each row execute function public.client_work_goes_with_it();

revoke execute on function public.claim_next_session(uuid, date, date, text[], text[], timestamptz, text[], jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.claim_next_session(uuid, date, date, text[], text[], timestamptz, text[], jsonb, jsonb) to service_role;
revoke execute on function public.client_work_goes_with_it() from public, anon, authenticated;
grant execute on function public.client_work_goes_with_it() to service_role;

notify pgrst, 'reload schema';

-- Rollback (koott-b before this file does not call it):
--   drop trigger if exists client_erasures_work on public.client_erasures;
--   drop function if exists public.client_work_goes_with_it();
--   drop function if exists public.claim_next_session(uuid, date, date, text[], text[], timestamptz, text[], jsonb, jsonb);
