-- Book next for a package that staff sold without a plan (story 5.3, follow-up).
--
-- Such a package has no packages row and mostly no client_packages row: its sessions are known by
-- their group alone, and the first one, booked by itself, stands in no group yet. This puts it into
-- its group, gives older rows of the group their numbers and books the next session, all or nothing.
-- Two at the same moment wait for each other here and end in one group.
--
-- Everything else is claim_therapist_time (0063): the same locks, clash check, places and refunds.
-- p_write as there, and with it:
--   first    the session that still has no group: it gets p_write.group. Empty: none.
--   numbers  { session id: number } for rows of the group without one
-- → as claim_therapist_time, or { ok: false, reason: 'package_changed' }: the package is not as
--   koott-b read it (moved to another group, or the number was taken since). Nothing is written then.
--
-- Safe to run twice. Only adds a function.

create or replace function public.claim_next_session(
  p_therapist        uuid,
  p_from             date,
  p_to               date,
  p_session_statuses text[],
  p_lock_statuses    text[],
  p_now              timestamptz,
  p_seen             text[],
  p_write            jsonb
) returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_group uuid := (p_write ->> 'group')::uuid;
  v_first uuid := nullif(p_write ->> 'first', '')::uuid;
  v_out   jsonb := jsonb_build_object('ok', false, 'reason', 'package_changed');
  v_claim jsonb;
begin
  -- In the order of claim_therapist_time, so that two never wait for each other in a circle.
  perform pg_advisory_xact_lock(hashtextextended('therapist:' || p_therapist::text, 0));
  perform pg_advisory_xact_lock(hashtextextended('package:' || v_group::text, 0));
  begin
    if v_first is not null then
      update public.sessions set package_group_id = v_group where id = v_first and package_group_id is null;
      if not exists (select 1 from public.sessions where id = v_first and package_group_id = v_group) then
        raise exception using errcode = 'KB079';
      end if;
    end if;
    update public.sessions s set package_session_number = n.value::integer
      from jsonb_each_text(coalesce(p_write -> 'numbers', '{}'::jsonb)) n
     where s.id = n.key::uuid and s.package_group_id = v_group and s.package_session_number is null;

    -- The new session's number is held by one that uses its place (package_places_used, one at a time).
    if exists (select 1 from public.sessions s
                where s.package_group_id = v_group
                  and s.package_session_number = (p_write -> 'row' ->> 'package_session_number')::integer
                  and public.package_places_used(v_group, null) > public.package_places_used(v_group, s.id)) then
      -- All places used says more than "changed".
      if public.package_places_used(v_group, null) >= (p_write ->> 'total')::integer then
        v_out := jsonb_build_object('ok', false, 'reason', 'no_place');
      end if;
      raise exception using errcode = 'KB079';
    end if;

    -- purchase_refunded finds the payment by the sessions' payment_id; older rows name it the other way round.
    if exists (select 1 from public.payments p join public.sessions s on s.id = p.session_id
                where s.package_group_id = v_group and p.status = 'refunded' and coalesce(p.notes, '') not like 'No-show reschedule fee%') then
      v_out := jsonb_build_object('ok', false, 'reason', 'purchase_refunded');
      raise exception using errcode = 'KB079';
    end if;

    v_claim := public.claim_therapist_time(p_therapist, p_from, p_to, p_session_statuses, p_lock_statuses, p_now, p_seen,
                                           p_write - 'first' - 'numbers');
    v_out := v_claim;
    if not (v_claim ->> 'ok')::boolean then
      raise exception using errcode = 'KB079';
    end if;
  exception when sqlstate 'KB079' then
    -- The group and the numbers written above are undone; v_out says why.
    null;
  end;
  return v_out;
end;
$$;

revoke execute on function public.claim_next_session(uuid, date, date, text[], text[], timestamptz, text[], jsonb) from public, anon, authenticated;
grant execute on function public.claim_next_session(uuid, date, date, text[], text[], timestamptz, text[], jsonb) to service_role;

notify pgrst, 'reload schema';

-- Rollback (koott-b before this file does not call it):
--   drop function if exists public.claim_next_session(uuid, date, date, text[], text[], timestamptz, text[], jsonb);
