-- A rate that Finance empties is taken away (follow-up of story 5.3).
--
-- 0082 kept what was sent as null like what was not sent. So a rate emptied on the day its sheet began
-- stayed, although Finance read that it was saved. Now, for the four rates a therapist gets for a first
-- and a later session, alone and in a package:
--   not sent       keeps its value, as before
--   sent as null   is taken away
-- On a new sheet both are empty, as before. Everything else of the function is 0082's, word for word.
--
-- Only a function. koott-b of before this file never sends null, so it works on with it. Safe to run
-- twice. Plain Postgres and Supabase.

create or replace function public.save_therapist_rates(
  p_therapist uuid,
  p_from      date,
  p_today     date,
  p_rates     jsonb,
  p_by        uuid
) returns jsonb
language plpgsql
set search_path = public
set timezone = 'UTC'
set lock_timeout = '5s'
as $$
declare
  v_id  uuid;
  v_out jsonb;
begin
  perform pg_advisory_xact_lock(hashtextextended('therapist-rates:' || p_therapist::text, 0));

  select id into v_id from public.doctor_commissions
   where psychologist_id = p_therapist and effective_from::date = p_from
   order by is_active desc, created_at desc, id limit 1;
  if v_id is null then
    insert into public.doctor_commissions (psychologist_id, effective_from, commission_percentage, commission_amounts, doctor_commission_packages, created_by)
    values (p_therapist, p_from, 0, '{}'::jsonb, '{}'::jsonb, p_by)
    returning id into v_id;
  end if;

  update public.doctor_commissions d set
    commission_amounts                      = coalesce(p_rates -> 'commission_amounts', d.commission_amounts),
    commission_amount_individual            = coalesce((p_rates ->> 'commission_amount_individual')::numeric, d.commission_amount_individual),
    commission_amount_package               = coalesce((p_rates ->> 'commission_amount_package')::numeric, d.commission_amount_package),
    doctor_commission_first_session         = case when p_rates ? 'doctor_commission_first_session' then (p_rates ->> 'doctor_commission_first_session')::numeric else d.doctor_commission_first_session end,
    doctor_commission_followup              = case when p_rates ? 'doctor_commission_followup' then (p_rates ->> 'doctor_commission_followup')::numeric else d.doctor_commission_followup end,
    doctor_commission_individual            = coalesce((p_rates ->> 'doctor_commission_individual')::numeric, d.doctor_commission_individual),
    doctor_commission_first_session_package = case when p_rates ? 'doctor_commission_first_session_package' then (p_rates ->> 'doctor_commission_first_session_package')::numeric else d.doctor_commission_first_session_package end,
    doctor_commission_followup_package      = case when p_rates ? 'doctor_commission_followup_package' then (p_rates ->> 'doctor_commission_followup_package')::numeric else d.doctor_commission_followup_package end,
    doctor_commission_packages              = coalesce(p_rates -> 'doctor_commission_packages', d.doctor_commission_packages),
    notes                                   = case when p_rates ? 'notes' then p_rates ->> 'notes' else d.notes end,
    is_active = true, effective_to = null, updated_at = now()
   where d.id = v_id
  returning to_jsonb(d) into v_out;

  update public.doctor_commissions set is_active = false, effective_to = p_today
   where psychologist_id = p_therapist and is_active and id <> v_id;
  return v_out;
end;
$$;

revoke execute on function public.save_therapist_rates(uuid, date, date, jsonb, uuid) from public, anon, authenticated;
grant execute on function public.save_therapist_rates(uuid, date, date, jsonb, uuid) to service_role;

notify pgrst, 'reload schema';

-- Rollback: run the function save_therapist_rates of 0082 again.
