-- The last step before production's rows are copied in (story 2.4). It does something only in a
-- database that started as production's structure (scripts/production-upgrade/upgrade.js); in a
-- database made by the migrations it changes nothing.
--
-- 1. Rules only the new system has, which a production row may break, come off. Which ones, and
--    the command that says which rows break them and puts them back: scripts/production-upgrade/rules.js.
-- 2. psychologists.area_of_expertise becomes text again, as production stores it, while the old
--    system can still read this data. It turns into a list for good after the way back is closed.
--    koott-b reads the text as a list (utils/expertiseText.js) and writes a list, which reaches a
--    text column as ["Anxiety","Grief"]. The trigger stores that as the old system writes it:
--    Anxiety, Grief. It leaves plain text alone, and does not run for a copied row.
-- 3. assessment_sessions.assessment_id gets its link, which the upgrade could not make before 0001
--    made the table it points at.
-- 4. The expense category 0027 adds is taken out again: production's own categories are copied in,
--    and a row of ours would be one too many, or stop the copy at the same name. rules.js --on
--    puts it back when it is missing.
--
-- It stops, and changes nothing, when a table production has already holds a row: it belongs before
-- the copy.

do $do$
declare
  -- The row 0027 added to this database, and no other of that name.
  ours constant text := $$(name = 'Razorpay fees' and created_at >= (select upgraded_at from production_upgrade.state))$$;
  name text;
  has_rows boolean;
  filled text;
begin
  if to_regclass('production_upgrade.state') is null then
    return;
  end if;

  if (select data_type from information_schema.columns
       where table_schema = 'public' and table_name = 'psychologists' and column_name = 'area_of_expertise') = 'text' then
    return; -- done before
  end if;

  -- Every table production has, not only those changed here: a copy has begun when one holds a row.
  for name in select unnest(tables) from production_upgrade.state order by 1 loop
    execute format('select exists (select 1 from public.%I %s)', name,
      case when name = 'expense_categories' then 'where not ' || ours else '' end) into has_rows;
    if has_rows then
      filled := concat_ws(', ', filled, name);
    end if;
  end loop;
  if filled is not null then
    raise exception 'these tables already hold rows: %. Run the migrations before the copy.', filled;
  end if;

  drop index if exists public.sessions_no_double_booking;
  drop index if exists public.commission_history_session_uniq;
  alter table public.availability drop constraint if exists availability_psychologist_id_date_key;
  alter table public.psychologist_recurring_blocks drop constraint if exists psychologist_recurring_blocks_psych_day_key;
  alter table public.receipts drop constraint if exists receipts_receipt_number_key;

  execute 'delete from public.expense_categories where ' || ours;

  drop index if exists public.psychologists_expertise_idx;
  alter table public.psychologists alter column area_of_expertise drop default;
  alter table public.psychologists alter column area_of_expertise type text using array_to_string(area_of_expertise, ', ');

  create or replace function public.expertise_as_production_stores_it()
  returns trigger
  language plpgsql
  set search_path = pg_catalog, pg_temp
  as $f$
  begin
    if new.area_of_expertise is json array then
      new.area_of_expertise := (
        select string_agg(btrim(item), ', ' order by place)
        from jsonb_array_elements_text(new.area_of_expertise::jsonb) with ordinality as l(item, place)
        where btrim(item) <> '');
    end if;
    return new;
  end;
  $f$;
  revoke all on function public.expertise_as_production_stores_it() from public, anon, authenticated;
  grant execute on function public.expertise_as_production_stores_it() to service_role;

  create trigger psychologists_expertise_text
    before insert or update of area_of_expertise on public.psychologists
    for each row execute function public.expertise_as_production_stores_it();

  alter table public.assessment_sessions add constraint assessment_sessions_assessment_id_fkey
    foreign key (assessment_id) references public.assessments(id) on delete set null;
end $do$;

notify pgrst, 'reload schema';
