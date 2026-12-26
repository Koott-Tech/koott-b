-- A plan that a client bought, booked with or is paying for is never deleted any more (story 5.3): it is switched
-- off. Until now deleting it emptied package_id in payments, sessions and client_packages (0001), so what was
-- bought lost its plan, and a payment under way found none.
--
--   take_plans_away(therapist, ids) → [{ id, name, result, why, was_on }]
--       result  'deleted', or 'switched_off' (is_active = false) when anything of a client's points to the plan
--       why     'bought': a session, a purchase or a payment that went through; 'ordered': only orders that were
--               never paid; null when it was deleted
--       An id that is no longer there, or of another therapist, is left out.
--   save_therapist_plans(...)       as in 0094, but its "plans to delete" go through take_plans_away, and the
--                                   answer has `removed`. So an approved delete_plan (0096) does too, and an
--                                   older koott-b beside this one
--                                   A plan that this save adds, or whose price it changes, never follows the
--                                   therapist's price: until now a plan added at the old price, beside a new
--                                   price for the therapist, was moved to the new one
--   plans_with_own_price(...)       the same for prices that HR suggested and Admin approves one after the other:
--                                   a plan's price that was approved, and suggested no earlier than the
--                                   therapist's new price, stays. plans_that_follow (0096) leaves it out too
--   save_and_remove_plans(...)      the same for koott-b from this story on: ids of another therapist are refused
--                                   ("plan_of_another"). That it is there says that nothing bought gets deleted
--
-- What points to a plan: every column with a foreign key to packages, whatever table it is in, and the order's
-- notes in payments.razorpay_params, which have none. The plan is locked before the look: a row that is being
-- written is waited for and then seen, and one that comes later is refused by its foreign key.
--
-- Needs 0094 and 0096; whoever runs one of those again must run this file after it. No table, no column, and no stored row changes by this file. Service role only. Safe to run again.
-- Plain Postgres and Supabase.

create or replace function public.take_plans_away(p_therapist uuid, p_ids uuid[]) returns jsonb
language plpgsql
set search_path = public
set lock_timeout = '5s'
as $$
declare
  v_plan public.packages;
  v_at   record;
  v_paid boolean;
  v_used boolean;
  v_hit  boolean;
  v_out  jsonb := '[]';
begin
  perform 1 from public.psychologists where id = p_therapist for no key update;
  for v_plan in select * from public.packages where psychologist_id = p_therapist and id = any (coalesce(p_ids, '{}')) order by id for update loop
    -- An order that nobody paid is no purchase, but it can still be paid. Any other word means that money came.
    select count(*) > 0, coalesce(bool_or(lower(coalesce(status, 'pending')) not in ('pending', 'created', 'failed', 'cancelled', 'canceled', 'expired')), false) into v_used, v_paid
      from public.payments where package_id = v_plan.id or (package_id is null and razorpay_params -> 'notes' ->> 'packageId' = v_plan.id::text);
    for v_at in select c.conrelid::regclass as tab, a.attname as col from pg_constraint c join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
                 where c.contype = 'f' and c.confrelid = 'public.packages'::regclass and c.conrelid <> 'public.payments'::regclass loop
      execute format('select exists (select 1 from %s where %I = $1)', v_at.tab, v_at.col) into v_hit using v_plan.id;
      v_used := v_used or v_hit;
      v_paid := v_paid or v_hit;
    end loop;
    if v_used then
      update public.packages set is_active = false, updated_at = now() where id = v_plan.id and is_active is distinct from false;
    else
      delete from public.packages where id = v_plan.id;
    end if;
    v_out := v_out || jsonb_build_object('id', v_plan.id, 'name', v_plan.name, 'result', case when v_used then 'switched_off' else 'deleted' end,
      'why', case when v_paid then 'bought' when v_used then 'ordered' end, 'was_on', v_plan.is_active is not false);
  end loop;
  return v_out;
end;
$$;

create or replace function public.plans_with_own_price(p_therapist uuid, p_to numeric) returns uuid[]
language sql stable
set search_path = public
as $$
  select coalesce(array_agg(p.id), '{}') from public.packages p
   where p.psychologist_id = p_therapist and exists (
     select 1 from public.price_suggestions own join public.price_suggestions t
         on t.psychologist_id = p_therapist and t.kind = 'therapist_price' and t.status = 'open'
        and (t.new_value ->> 'price')::numeric = p_to and own.suggested_at >= t.suggested_at
      where own.psychologist_id = p_therapist and own.status = 'approved' and (own.new_value ->> 'price')::numeric = p.price
        and ((own.kind = 'plan_price' and own.package_id = p.id)
          or (own.kind = 'new_plan' and own.plan ->> 'package_type' = p.package_type and lower(own.plan ->> 'name') = lower(p.name))));
$$;

create or replace function public.plans_that_follow(p_therapist uuid, p_to numeric) returns jsonb
language sql stable
set search_path = public
as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', p.id, 'name', coalesce(nullif(trim(p.name), ''), 'a plan without a name'),
           'old', case when p.price > 0 then p.price end, 'new', p_to) order by p.created_at, p.id), '[]')
    from public.packages p join public.psychologists t on t.id = p.psychologist_id
   where t.id = p_therapist and p_to > 0 and t.individual_session_price is distinct from p_to
     and p.package_type = 'individual' and p.is_active is not false and coalesce(nullif(p.session_count, 0), 1) = 1
     and p.price is distinct from p_to and (coalesce(p.price, 0) <= 0 or p.price = t.individual_session_price)
     and not (p.id = any (public.plans_with_own_price(p_therapist, p_to)))
     and coalesce(p.name, '') !~* 'couple|cpl' and coalesce(nullif(upper(to_jsonb(p) ->> 'currency'), ''), 'INR') = 'INR';
$$;

-- 0094's, with these changes: what is to be deleted, `removed` in the answer, and which plans never follow.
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
  v_gone   jsonb;
  v_new    uuid;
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

  v_gone := public.take_plans_away(p_therapist, p_delete);

  for v_plan in select value from jsonb_array_elements(case when jsonb_typeof(p_plans) = 'array' then p_plans else '[]' end) loop
    if v_plan ->> 'id' is null then
      insert into public.packages (psychologist_id, package_type, session_count, price, name, validity_days)
      values (p_therapist, v_plan ->> 'package_type', (v_plan ->> 'session_count')::integer, (v_plan ->> 'price')::numeric, v_plan ->> 'name', (v_plan ->> 'validity_days')::integer)
      returning id into v_new;
      v_chosen := v_chosen || v_new;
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
    v_chosen := v_chosen || public.plans_with_own_price(p_therapist, v_to);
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
  return jsonb_build_object('saved', true, 'plans', v_out, 'removed', v_gone);
end;
$$;

create or replace function public.save_and_remove_plans(p_therapist uuid, p_price jsonb, p_plans jsonb, p_remove uuid[]) returns jsonb
language plpgsql
set search_path = public
set lock_timeout = '5s'
as $$
begin
  if exists (select 1 from public.packages where id = any (coalesce(p_remove, '{}')) and psychologist_id is distinct from p_therapist) then
    return jsonb_build_object('saved', false, 'reason', 'plan_of_another');
  end if;
  return public.save_therapist_plans(p_therapist, p_price, p_plans, p_remove);
end;
$$;

revoke execute on function public.take_plans_away(uuid, uuid[]), public.save_therapist_plans(uuid, jsonb, jsonb, uuid[]),
  public.plans_with_own_price(uuid, numeric), public.plans_that_follow(uuid, numeric),
  public.save_and_remove_plans(uuid, jsonb, jsonb, uuid[]) from public, anon, authenticated;
grant execute on function public.take_plans_away(uuid, uuid[]), public.save_therapist_plans(uuid, jsonb, jsonb, uuid[]),
  public.plans_with_own_price(uuid, numeric), public.plans_that_follow(uuid, numeric),
  public.save_and_remove_plans(uuid, jsonb, jsonb, uuid[]) to service_role;

notify pgrst, 'reload schema';

-- Rollback (koott-b with this story then refuses to delete a plan and says that this file is missing; one from
-- before it deletes bought plans again). Run 0094_price_and_plans_together.sql and 0096's file once more, then:
--   drop function if exists public.save_and_remove_plans(uuid, jsonb, jsonb, uuid[]), public.take_plans_away(uuid, uuid[]),
--     public.plans_with_own_price(uuid, numeric);
--   notify pgrst, 'reload schema';
