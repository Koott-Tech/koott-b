-- A therapist changes their own public profile, HR or Admin approves it (the user's decision of 2 January 2027).
-- What clients see stays the same until then. Videos and articles go live at once; utils/profileChanges.js says
-- which field is which, and the CHECK below keeps every other column of a therapist out of reach.
--
--   profile_changes            one row per field: the stored and the wanted value, who decided, when and why not.
--                              At most one is open for a field; a newer one takes its place ("replaced")
--   profile_value(jsonb)       empty text, an empty list and nothing are the same
--   save_own_profile(therapist, live, wanted) → { saved, waiting }
--                              writes `live` and keeps `wanted` for approval, together or not at all.
--                              A field that is wanted as it is stored takes its open change back
--   decide_profile_changes(ids, approve, by, note) → { done, reason }
--                              all of them or none. An approval is refused when a field was changed since
--
-- Both take the therapist's row first: two at once take turns. Rows go with the therapist.
-- Changes no stored row. Only adds. Service role only. Safe to run again. Plain Postgres and Supabase.

create table if not exists public.profile_changes (
  id               uuid primary key default gen_random_uuid(),
  psychologist_id  uuid not null references public.psychologists(id) on delete cascade,
  field            text not null check (field in (
    'first_name', 'last_name', 'designation', 'experience_years', 'cover_image_url', 'voice_intro_url', 'intro_video_url', 'intro_video_thumb',
    'card_intro', 'description', 'languages', 'concerns', 'card_tags', 'therapy_kinds', 'therapy_methods', 'approaches',
    'registration_number', 'ug_college', 'pg_college', 'mphil_college', 'phd_college',
    'faq_question_1', 'faq_answer_1', 'faq_question_2', 'faq_answer_2', 'faq_question_3', 'faq_answer_3')),
  old_value        jsonb not null,
  new_value        jsonb not null,
  status           text not null default 'open' check (status in ('open', 'approved', 'refused', 'replaced', 'withdrawn')),
  suggested_at     timestamptz not null default now(),
  decided_by       uuid,
  decided_at       timestamptz,
  note             text,
  check ((status = 'open') = (decided_at is null))
);
create unique index if not exists profile_changes_open_idx on public.profile_changes (psychologist_id, field) where status = 'open';
create index if not exists profile_changes_at_idx on public.profile_changes (suggested_at desc);

alter table public.profile_changes enable row level security;
revoke all on table public.profile_changes from public, anon, authenticated;
grant select, insert, update, delete on table public.profile_changes to service_role;

comment on table public.profile_changes is
  'What therapists want changed in their public profile, and what HR or Admin decided (utils/profileChanges.js).';

create or replace function public.profile_value(p jsonb) returns jsonb
language sql immutable
set search_path = public
as $$
  select case when p is null or p in ('""', '[]') then 'null'::jsonb else p end;
$$;

create or replace function public.save_own_profile(p_therapist uuid, p_live jsonb, p_wanted jsonb) returns jsonb
language plpgsql
set search_path = public
set lock_timeout = '5s'
as $$
declare
  v_row   jsonb;
  v_field text;
  v_new   jsonb;
begin
  update public.psychologists set id = id where false; -- changes nothing: refused while the old system leads (0077)
  select to_jsonb(t) into v_row from public.psychologists t where t.id = p_therapist for no key update;
  if not found then return jsonb_build_object('saved', false, 'reason', 'therapist_gone'); end if;
  if exists (select 1 from jsonb_object_keys(p_live) k where k not in ('profile_videos', 'profile_media')) then
    raise exception 'this field needs approval';
  end if;
  if p_live <> '{}' then
    update public.psychologists set
      profile_videos = case when p_live ? 'profile_videos' then p_live ->> 'profile_videos' else profile_videos end,
      profile_media = case when p_live ? 'profile_media' then p_live ->> 'profile_media' else profile_media end,
      updated_at = now()
    where id = p_therapist;
  end if;
  for v_field, v_new in select key, value from jsonb_each(p_wanted) loop
    continue when exists (select 1 from public.profile_changes where psychologist_id = p_therapist and field = v_field and status = 'open'
      and public.profile_value(new_value) = public.profile_value(v_new) and public.profile_value(old_value) = public.profile_value(v_row -> v_field));
    update public.profile_changes set decided_at = now(),
      status = case when public.profile_value(v_row -> v_field) = public.profile_value(v_new) then 'withdrawn' else 'replaced' end
    where psychologist_id = p_therapist and field = v_field and status = 'open';
    if public.profile_value(v_row -> v_field) <> public.profile_value(v_new) then
      insert into public.profile_changes (psychologist_id, field, old_value, new_value)
      values (p_therapist, v_field, coalesce(v_row -> v_field, 'null'), v_new);
    end if;
  end loop;
  return jsonb_build_object('saved', true, 'waiting',
    (select count(*) from public.profile_changes where psychologist_id = p_therapist and status = 'open'));
end;
$$;

create or replace function public.decide_profile_changes(p_ids uuid[], p_approve boolean, p_by uuid, p_note text) returns jsonb
language plpgsql
set search_path = public
set lock_timeout = '5s'
as $$
declare
  v_change public.profile_changes;
  v_ids    uuid[] := array(select distinct unnest(p_ids));
begin
  update public.psychologists set id = id where false; -- changes nothing: refused while the old system leads (0077)
  perform 1 from public.psychologists where id in (select psychologist_id from public.profile_changes where id = any (v_ids))
    order by id for no key update;
  if (select count(*) from public.profile_changes where id = any (v_ids) and status = 'open') <> cardinality(v_ids) then
    return jsonb_build_object('done', false, 'reason', 'decided');
  end if;
  if p_approve then
    if exists (select 1 from public.profile_changes c join public.psychologists t on t.id = c.psychologist_id
                where c.id = any (v_ids) and public.profile_value(to_jsonb(t) -> c.field) <> public.profile_value(c.old_value)) then
      return jsonb_build_object('done', false, 'reason', 'changed');
    end if;
    for v_change in select * from public.profile_changes where id = any (v_ids) loop
      -- The CHECK on `field` names every column this can write.
      execute format('update public.psychologists set %1$I = (jsonb_populate_record(null::public.psychologists, $1)).%1$I, updated_at = now() where id = $2', v_change.field)
        using jsonb_build_object(v_change.field, v_change.new_value), v_change.psychologist_id;
      -- One photo: the public pages read cover_image_url, the dashboards and emails profile_picture_url.
      if v_change.field = 'cover_image_url' then
        update public.psychologists set profile_picture_url = cover_image_url where id = v_change.psychologist_id;
      end if;
    end loop;
  end if;
  update public.profile_changes set status = case when p_approve then 'approved' else 'refused' end,
    decided_by = p_by, decided_at = now(), note = case when p_approve then null else p_note end
  where id = any (v_ids);
  return jsonb_build_object('done', true);
end;
$$;

revoke execute on function public.profile_value(jsonb), public.save_own_profile(uuid, jsonb, jsonb),
  public.decide_profile_changes(uuid[], boolean, uuid, text) from public, anon, authenticated;
grant execute on function public.profile_value(jsonb), public.save_own_profile(uuid, jsonb, jsonb),
  public.decide_profile_changes(uuid[], boolean, uuid, text) to service_role;

notify pgrst, 'reload schema';

-- Rollback (koott-b with this change then saves nothing of a therapist's own profile and says why):
--   drop function if exists public.decide_profile_changes(uuid[], boolean, uuid, text), public.save_own_profile(uuid, jsonb, jsonb), public.profile_value(jsonb);
--   drop table if exists public.profile_changes;
--   notify pgrst, 'reload schema';
