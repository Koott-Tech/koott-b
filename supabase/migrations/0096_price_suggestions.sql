-- HR suggests a price, Admin approves it (story 5.3, the user's decision of 26 December). What HR enters is
-- kept here, and what clients pay stays the same until Admin or the superadmin approves.
--
--   price_suggestions          one row per suggestion: who, when, the old and the new price, who decided and when.
--                              At most one is open for the same price; a newer one takes its place ("replaced")
--   price_now(...)             the price as it stands, in the form that old_value has; null when the plan is gone
--   suggest_prices(therapist, by, items, plans) → { saved, reason, ids }
--                              keeps the items, and saves with them what HR may change of the plans at once
--                              (names, validity; by save_therapist_plans, 0094). All of it, or nothing
--   plans_it_switches_off(therapist, kind, plan) → [{ id, name, sessions, price }]
--                              psychiatry prices switch off every other plan that is on, as Admin's own save does
--   plans_that_follow(therapist, price) → [{ id, name, old, new }]
--                              a therapist's new price moves the plan for a single session too (0094 has the rule)
--   decide_price_suggestion(id, approve, by, switches_off) → { done, reason, plans, switched_off }
--                              approves or refuses. An approval writes through save_therapist_plans, in the same
--                              step as the decision. Refused when the price is not the one it was suggested on,
--                              or when switches_off, the plans that Admin saw, are not the ones it switches off now.
--                              A plan that followed the therapist's price in this very step: a suggestion that is
--                              open for it stands on the plan's new price from then on, and stays open. If it asks
--                              for just what the plan came to (price and sessions), it is approved in the same step
--   price_suggestions_now(ids) → [{ id, outdated, switches_off, also_changes }] for the open ones: as it stands when read
--
-- Every one of these takes the therapist's row first, as save_therapist_plans does: two at once take turns.
-- No name of a person is in it, only the ids of staff. Rows go with the therapist. package_id has no
-- foreign key: a plan can be deleted at any time, and the suggestion about it stays readable.
--
-- Needs 0094. Changes no stored row. Only adds. Service role only. Safe to run again. Plain Postgres and Supabase.

create table if not exists public.price_suggestions (
  id               uuid primary key default gen_random_uuid(),
  psychologist_id  uuid not null references public.psychologists(id) on delete cascade,
  kind             text not null check (kind in ('therapist_price', 'plan_price', 'new_plan', 'delete_plan', 'psychiatry_prices')),
  subject          text not null,
  package_id       uuid,
  plan             jsonb not null default '{}',
  old_value        jsonb not null,
  new_value        jsonb not null,
  status           text not null default 'open' check (status in ('open', 'approved', 'refused', 'replaced')),
  suggested_by     uuid not null,
  suggested_at     timestamptz not null default now(),
  decided_by       uuid,
  decided_at       timestamptz,
  replaces         uuid,
  check ((status = 'open') = (decided_at is null))
);
create unique index if not exists price_suggestions_open_idx on public.price_suggestions (psychologist_id, subject) where status = 'open';
create index if not exists price_suggestions_at_idx on public.price_suggestions (suggested_at desc);

alter table public.price_suggestions enable row level security;
revoke all on table public.price_suggestions from public, anon, authenticated;
grant select, insert, update, delete on table public.price_suggestions to service_role;

comment on table public.price_suggestions is
  'Prices that HR suggested, and what Admin decided (utils/priceSuggestions.js). Clients pay the old price until then.';
comment on column public.price_suggestions.subject is
  'Which price: therapist, plan:<id>, new:<type>:<name> or psychiatry. One open suggestion for each.';
comment on column public.price_suggestions.plan is
  'The plan''s name, type, sessions and validity; for psychiatry the plans to be written (utils/psychiatryPackages.js).';

create or replace function public.price_now(p_therapist uuid, p_kind text, p_package uuid, p_plan jsonb) returns jsonb
language plpgsql stable
set search_path = public
as $$
declare
  v_out jsonb;
begin
  if p_kind = 'therapist_price' then
    select jsonb_build_object('price', nullif(individual_session_price, 0)) into v_out from public.psychologists where id = p_therapist;
  elsif p_kind in ('plan_price', 'delete_plan') then
    select jsonb_build_object('price', nullif(price, 0), 'sessions', coalesce(nullif(session_count, 0), 1), 'active', is_active is not false)
      into v_out from public.packages where id = p_package and psychologist_id = p_therapist;
  elsif p_kind = 'new_plan' then
    select jsonb_build_object('same', coalesce(jsonb_agg(price order by id), '[]')) into v_out from public.packages
     where psychologist_id = p_therapist and package_type = p_plan ->> 'package_type'
       and lower(name) = lower(p_plan ->> 'name') and is_active is not false;
  else
    select jsonb_build_object(
             'price15', coalesce((select nullif(price, 0) from public.packages where psychologist_id = t.id and package_type = 'psychiatry_15' and is_active is not false order by created_at, id limit 1), nullif(t.psychiatrist_15min_price, 0)),
             'price30', coalesce((select nullif(price, 0) from public.packages where psychologist_id = t.id and package_type = 'psychiatry_30' and is_active is not false order by created_at, id limit 1), nullif(t.psychiatrist_30min_price, 0)),
             'bundles', coalesce((select jsonb_agg(jsonb_build_object('sessions', session_count, 'price', price) order by session_count, id)
                                    from public.packages where psychologist_id = t.id and package_type ~ '^psychiatry_15_package_[0-9]+$' and is_active is not false), '[]'),
             'configured', exists (select 1 from public.packages where psychologist_id = t.id and package_type ~ '^psychiatry_(15|30)' and is_active is not false),
             'psychiatrist', coalesce(t.designation, '') ~* 'psychiatr')
      into v_out from public.psychologists t where t.id = p_therapist;
  end if;
  return v_out;
end;
$$;

create or replace function public.plans_it_switches_off(p_therapist uuid, p_kind text, p_plan jsonb) returns jsonb
language sql stable
set search_path = public
as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', id, 'name', coalesce(nullif(trim(name), ''), 'a plan without a name'),
           'sessions', coalesce(nullif(session_count, 0), 1), 'price', nullif(price, 0)) order by created_at, id), '[]')
    from public.packages
   where p_kind = 'psychiatry_prices' and psychologist_id = p_therapist and is_active is not false
     and not (coalesce(package_type, '') = any (select value ->> 'package_type' from jsonb_array_elements(p_plan -> 'rows')));
$$;

-- The same plans that save_therapist_plans (0094) moves when the therapist's price becomes p_to.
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
     and coalesce(p.name, '') !~* 'couple|cpl' and coalesce(nullif(upper(to_jsonb(p) ->> 'currency'), ''), 'INR') = 'INR';
$$;

create or replace function public.suggest_prices(p_therapist uuid, p_by uuid, p_items jsonb, p_plans jsonb) returns jsonb
language plpgsql
set search_path = public
set lock_timeout = '5s'
as $$
declare
  v_item  jsonb;
  v_now   jsonb;
  v_saved jsonb;
  v_open  public.price_suggestions;
  v_id    uuid;
  v_ids   uuid[] := '{}';
begin
  update public.psychologists set id = id where false; -- changes nothing: refused while the old system leads (0077)
  perform 1 from public.psychologists where id = p_therapist for no key update;
  if not found then return jsonb_build_object('saved', false, 'reason', 'therapist_gone'); end if;
  for v_item in select value from jsonb_array_elements(p_items) loop
    if public.price_now(p_therapist, v_item ->> 'kind', (v_item ->> 'package_id')::uuid, v_item -> 'plan') is null then
      return jsonb_build_object('saved', false, 'reason', 'plan_gone');
    end if;
  end loop;
  if jsonb_typeof(p_plans) = 'array' and jsonb_array_length(p_plans) > 0 then
    v_saved := public.save_therapist_plans(p_therapist, null, p_plans, null);
    if not (v_saved ->> 'saved')::boolean then return v_saved; end if;
  end if;

  for v_item in select value from jsonb_array_elements(p_items) loop
    v_now := public.price_now(p_therapist, v_item ->> 'kind', (v_item ->> 'package_id')::uuid, v_item -> 'plan');
    continue when v_now - 'active' - 'psychiatrist' = v_item -> 'new_value' -- it is that already
      and public.plans_it_switches_off(p_therapist, v_item ->> 'kind', v_item -> 'plan') = '[]';
    select * into v_open from public.price_suggestions
     where psychologist_id = p_therapist and subject = v_item ->> 'subject' and status = 'open' for update;
    if found and v_open.kind = v_item ->> 'kind' and v_open.new_value = v_item -> 'new_value' and v_open.old_value = v_now and v_open.plan = v_item -> 'plan' then
      v_ids := v_ids || v_open.id; -- the same once more
      continue;
    end if;
    update public.price_suggestions set status = 'replaced', decided_at = now() where id = v_open.id;
    insert into public.price_suggestions (psychologist_id, kind, subject, package_id, plan, old_value, new_value, suggested_by, replaces)
    values (p_therapist, v_item ->> 'kind', v_item ->> 'subject', (v_item ->> 'package_id')::uuid, v_item -> 'plan', v_now, v_item -> 'new_value', p_by, v_open.id)
    returning id into v_id;
    v_ids := v_ids || v_id;
  end loop;
  return jsonb_build_object('saved', true, 'ids', to_jsonb(v_ids));
end;
$$;

create or replace function public.decide_price_suggestion(p_id uuid, p_approve boolean, p_by uuid, p_switches_off uuid[] default null) returns jsonb
language plpgsql
set search_path = public
set lock_timeout = '5s'
as $$
declare
  s        public.price_suggestions;
  v_now    jsonb;
  v_own    numeric;
  v_row    jsonb;
  v_plan   uuid;
  v_off    uuid[];
  v_true   uuid[];
  v_moved  uuid[];
  v_result jsonb := '{"saved": true, "plans": []}';
begin
  update public.psychologists set id = id where false; -- changes nothing: refused while the old system leads (0077)
  select t.individual_session_price into v_own from public.psychologists t
   where t.id = (select psychologist_id from public.price_suggestions where id = p_id) for no key update;
  select * into s from public.price_suggestions where id = p_id for update;
  if not found then return jsonb_build_object('done', false, 'reason', 'gone'); end if;
  if s.status <> 'open' then return jsonb_build_object('done', false, 'reason', 'decided'); end if;
  if not p_approve then
    update public.price_suggestions set status = 'refused', decided_by = p_by, decided_at = now() where id = p_id;
    return jsonb_build_object('done', true, 'plans', '[]'::jsonb, 'switched_off', 0);
  end if;

  -- The plans too: nobody changes one between here and the end, also not a save that takes only the plan.
  perform 1 from public.packages where psychologist_id = s.psychologist_id order by id for no key update;
  v_now := public.price_now(s.psychologist_id, s.kind, s.package_id, s.plan);
  if v_now is null then return jsonb_build_object('done', false, 'reason', 'plan_gone'); end if;
  if v_now <> s.old_value then return jsonb_build_object('done', false, 'reason', 'price_changed'); end if;
  select coalesce(array_agg((value ->> 'id')::uuid), '{}') into v_off
    from jsonb_array_elements(public.plans_it_switches_off(s.psychologist_id, s.kind, s.plan));
  if not (v_off <@ coalesce(p_switches_off, '{}') and coalesce(p_switches_off, '{}') <@ v_off) then
    return jsonb_build_object('done', false, 'reason', 'plans_changed');
  end if;

  if s.kind = 'therapist_price' then
    -- The other open ones that stand on the prices as they are now. One whose price changed before stays outdated.
    select coalesce(array_agg(o.id), '{}') into v_true from public.price_suggestions o
     where o.psychologist_id = s.psychologist_id and o.status = 'open' and o.id <> p_id
       and public.price_now(o.psychologist_id, o.kind, o.package_id, o.plan) = o.old_value;
    v_result := public.save_therapist_plans(s.psychologist_id, jsonb_build_object('from', v_own, 'to', s.new_value -> 'price'), null, null);
    select coalesce(array_agg((value ->> 'id')::uuid), '{}') into v_moved
      from jsonb_array_elements(coalesce(v_result -> 'plans', '[]')) where (value ->> 'changed')::boolean;
    -- Has a plan come to exactly what its own suggestion asks for? Then that one is approved too: left open, it
    -- would set the plan back after a later change of the therapist's price.
    update public.price_suggestions o set status = 'approved', decided_by = p_by, decided_at = now()
     where o.psychologist_id = s.psychologist_id and o.status = 'open' and o.kind = 'plan_price' and o.package_id = any (v_moved)
       and public.price_now(o.psychologist_id, o.kind, o.package_id, o.plan) - 'active' = o.new_value;
    update public.price_suggestions o set old_value = public.price_now(o.psychologist_id, o.kind, o.package_id, o.plan)
     where o.id = any (v_true) and o.status = 'open' and cardinality(v_moved) > 0 and (o.package_id = any (v_moved) or o.kind = 'new_plan');
  elsif s.kind = 'plan_price' then
    v_result := public.save_therapist_plans(s.psychologist_id, null, jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
      'id', s.package_id, 'price', s.new_value -> 'price', 'session_count', s.new_value -> 'sessions', 'package_type', s.plan -> 'package_type'))), null);
  elsif s.kind = 'new_plan' then
    v_result := public.save_therapist_plans(s.psychologist_id, null, jsonb_build_array(
      s.plan || jsonb_build_object('price', s.new_value -> 'price', 'session_count', s.new_value -> 'sessions')), null);
  elsif s.kind = 'delete_plan' then
    v_result := public.save_therapist_plans(s.psychologist_id, null, null, array[s.package_id]);
  else
    -- As savePsychiatryPricing does for Admin (utils/psychiatryPackages.js), but in one step.
    update public.psychologists set psychiatrist_15min_price = (s.new_value ->> 'price15')::numeric,
      psychiatrist_30min_price = (s.new_value ->> 'price30')::numeric, updated_at = now() where id = s.psychologist_id;
    for v_row in select value from jsonb_array_elements(s.plan -> 'rows') loop
      select id into v_plan from public.packages where psychologist_id = s.psychologist_id and package_type = v_row ->> 'package_type'
       order by (is_active is not false) desc, created_at, id limit 1;
      if found then
        update public.packages set name = v_row ->> 'name', description = v_row ->> 'description', price = (v_row ->> 'price')::numeric,
          session_count = (v_row ->> 'session_count')::integer, is_active = true, updated_at = now() where id = v_plan;
      else
        insert into public.packages (psychologist_id, package_type, session_count, price, name, description, is_active)
        values (s.psychologist_id, v_row ->> 'package_type', (v_row ->> 'session_count')::integer, (v_row ->> 'price')::numeric, v_row ->> 'name', v_row ->> 'description', true);
      end if;
    end loop;
    -- Only those that Admin saw: a plan that was added in this moment stays on.
    update public.packages set is_active = false, updated_at = now() where id = any (v_off);
  end if;
  if not (v_result ->> 'saved')::boolean then
    return jsonb_build_object('done', false, 'reason', v_result ->> 'reason');
  end if;
  update public.price_suggestions set status = 'approved', decided_by = p_by, decided_at = now() where id = p_id;
  return jsonb_build_object('done', true, 'plans', v_result -> 'plans', 'switched_off', cardinality(v_off));
end;
$$;

create or replace function public.price_suggestions_now(p_ids uuid[]) returns jsonb
language sql stable
set search_path = public
as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', id,
           'outdated', public.price_now(psychologist_id, kind, package_id, plan) is distinct from old_value,
           'also_changes', case when kind = 'therapist_price' then public.plans_that_follow(psychologist_id, (new_value ->> 'price')::numeric) else '[]' end,
           'switches_off', public.plans_it_switches_off(psychologist_id, kind, plan))), '[]')
    from public.price_suggestions where id = any (p_ids) and status = 'open';
$$;

revoke execute on function public.price_now(uuid, text, uuid, jsonb), public.plans_it_switches_off(uuid, text, jsonb), public.plans_that_follow(uuid, numeric),
  public.suggest_prices(uuid, uuid, jsonb, jsonb), public.decide_price_suggestion(uuid, boolean, uuid, uuid[]), public.price_suggestions_now(uuid[]) from public, anon, authenticated;
grant execute on function public.price_now(uuid, text, uuid, jsonb), public.plans_it_switches_off(uuid, text, jsonb), public.plans_that_follow(uuid, numeric),
  public.suggest_prices(uuid, uuid, jsonb, jsonb), public.decide_price_suggestion(uuid, boolean, uuid, uuid[]), public.price_suggestions_now(uuid[]) to service_role;

notify pgrst, 'reload schema';

-- Rollback (koott-b with this story then refuses every price of HR and says that this file is missing; one from
-- before it lets HR's prices count at once again). Open suggestions are lost:
--   drop function if exists public.price_suggestions_now(uuid[]), public.decide_price_suggestion(uuid, boolean, uuid, uuid[]),
--     public.suggest_prices(uuid, uuid, jsonb, jsonb), public.plans_it_switches_off(uuid, text, jsonb), public.plans_that_follow(uuid, numeric),
--     public.price_now(uuid, text, uuid, jsonb);
--   drop table if exists public.price_suggestions;
--   notify pgrst, 'reload schema';
