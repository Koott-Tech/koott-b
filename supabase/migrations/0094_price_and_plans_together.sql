-- A therapist's own price and their plans are saved together (story 5.8), or nothing of them is. Until now
-- koott-b wrote one after the other, and what failed halfway stayed as it was, with or without a word.
--
--   save_therapist_plans(therapist, price, plans, plans to delete) → { saved, reason, plans }
--       price   null: not sent. { "from": the price the caller read, "to": the new one, null for none }
--       plans   null: not sent. A list of { id, name, price, session_count, package_type, validity_days }: with
--               an id the plan is changed, and what was not sent keeps its value; without one it is added
--       plans   (answer) the ones for a single session of one person that can be booked, with `changed`:
--               the price followed the therapist's, and `chosen`: it was changed in this very save
--
-- The plan for a single session follows from the old price, or from ₹0, which is no price. One at another
-- price, in another currency or called a couple's stays: utils/therapistPlans.js tells staff. A plan sent
-- back at the price it has is no decision for that price. Nothing is saved when somebody else changed the
-- price since it was read ("price_changed"), or when a plan is gone ("plan_gone"). Two at once take turns.
--
-- No stored row changes by this file. Only adds. Safe to run again. Plain Postgres and Supabase.

create or replace function public.save_therapist_plans(
  p_therapist uuid,
  p_price     jsonb,
  p_plans     jsonb,
  p_delete    uuid[]
) returns jsonb
language plpgsql
set search_path = public
set lock_timeout = '5s'
as $$
declare
  v_now    numeric;
  v_from   numeric := (p_price ->> 'from')::numeric;
  v_to     numeric := (p_price ->> 'to')::numeric;
  v_plan   jsonb;
  v_before numeric;
  v_chosen uuid[] := '{}';
  v_moved  uuid[] := '{}';
  v_out    jsonb;
begin
  select individual_session_price into v_now from public.psychologists where id = p_therapist for no key update;
  if not found then return jsonb_build_object('saved', false, 'reason', 'therapist_gone'); end if;
  if jsonb_typeof(p_price) = 'object' and v_now is distinct from v_from and v_now is distinct from v_to then
    return jsonb_build_object('saved', false, 'reason', 'price_changed');
  end if;
  perform 1 from public.packages where psychologist_id = p_therapist order by id for no key update;
  if jsonb_typeof(p_plans) = 'array' and exists (
    select 1 from jsonb_array_elements(p_plans) s where s ->> 'id' is not null
       and not exists (select 1 from public.packages p where p.id = (s ->> 'id')::uuid and p.psychologist_id = p_therapist)) then
    return jsonb_build_object('saved', false, 'reason', 'plan_gone');
  end if;

  delete from public.packages where psychologist_id = p_therapist and id = any (coalesce(p_delete, '{}'));

  for v_plan in select value from jsonb_array_elements(case when jsonb_typeof(p_plans) = 'array' then p_plans else '[]' end) loop
    if v_plan ->> 'id' is null then
      insert into public.packages (psychologist_id, package_type, session_count, price, name, validity_days)
      values (p_therapist, v_plan ->> 'package_type', (v_plan ->> 'session_count')::integer, (v_plan ->> 'price')::numeric, v_plan ->> 'name', (v_plan ->> 'validity_days')::integer);
      continue;
    end if;
    select price into v_before from public.packages where id = (v_plan ->> 'id')::uuid;
    if (v_plan ->> 'price')::numeric is distinct from v_before and v_plan ->> 'price' is not null then
      v_chosen := v_chosen || (v_plan ->> 'id')::uuid;
    end if;
    update public.packages p set
      name          = coalesce(v_plan ->> 'name', p.name),
      price         = coalesce((v_plan ->> 'price')::numeric, p.price),
      session_count = coalesce((v_plan ->> 'session_count')::integer, p.session_count),
      package_type  = coalesce(v_plan ->> 'package_type', p.package_type),
      validity_days = case when v_plan ? 'validity_days' then (v_plan ->> 'validity_days')::integer else p.validity_days end,
      updated_at    = now()
     where p.id = (v_plan ->> 'id')::uuid;
  end loop;

  if jsonb_typeof(p_price) = 'object' and v_from is distinct from v_to then
    update public.psychologists set individual_session_price = v_to, updated_at = now() where id = p_therapist;
    with moved as (
      update public.packages p set price = v_to, updated_at = now()
       where p.psychologist_id = p_therapist and p.package_type = 'individual' and p.is_active is not false
         and coalesce(nullif(p.session_count, 0), 1) = 1 and not (p.id = any (v_chosen))
         and v_to > 0 and p.price is distinct from v_to and (coalesce(p.price, 0) <= 0 or p.price = v_from)
         and coalesce(p.name, '') !~* 'couple|cpl' and coalesce(nullif(upper(to_jsonb(p) ->> 'currency'), ''), 'INR') = 'INR'
      returning p.id)
    select coalesce(array_agg(id), '{}') into v_moved from moved;
  end if;

  select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('id', p.id, 'name', p.name, 'price', p.price, 'currency', to_jsonb(p) ->> 'currency'))
           || jsonb_build_object('changed', p.id = any (v_moved), 'chosen', p.id = any (v_chosen)) order by p.created_at, p.id), '[]') into v_out
    from public.packages p
   where p.psychologist_id = p_therapist and p.package_type = 'individual' and p.is_active is not false and coalesce(nullif(p.session_count, 0), 1) = 1;
  return jsonb_build_object('saved', true, 'plans', v_out);
end;
$$;

revoke execute on function public.save_therapist_plans(uuid, jsonb, jsonb, uuid[]) from public, anon, authenticated;
grant execute on function public.save_therapist_plans(uuid, jsonb, jsonb, uuid[]) to service_role;

notify pgrst, 'reload schema';

-- Rollback (koott-b before this file does not call it):
--   drop function if exists public.save_therapist_plans(uuid, jsonb, jsonb, uuid[]);
