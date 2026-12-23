-- What two saves of koott-b need, and the database did not have (story 5.6).
--
--   careers.*   ten columns of the job form: without them no job could be created or changed, nor
--               searched. All may be empty, so the jobs there are stay as they are.
--   finance_salary_employees   one person per employee_id, under the name production gives that
--               rule. Skipped where it is there already.
--
-- Additions only: no row changes. careers is not a table that is copied from production, and no
-- copied table gets a column. Two people with one employee_id stop the file, which then changes
-- nothing: they are named by that id, and a person decides which one stays.
-- No policy or grant: RLS on both tables and their rights cover this. Plain Postgres. Safe to re-run.

do $$
declare
  twice text;
begin
  if exists (
    select 1 from pg_index i
      join pg_attribute a on a.attrelid = i.indrelid and a.attnum = i.indkey[0]
     where i.indrelid = 'public.finance_salary_employees'::regclass
       and i.indisunique and i.indisvalid and i.indpred is null and i.indexprs is null
       and i.indnkeyatts = 1 and a.attname = 'employee_id'
  ) then
    return;
  end if;
  lock table public.finance_salary_employees in share row exclusive mode;
  select string_agg(employee_id, ', ' order by employee_id) into twice
    from (select employee_id from public.finance_salary_employees
           where employee_id is not null group by employee_id having count(*) > 1) d;
  if twice is not null then
    raise exception '0075: more than one salary person has the employee id %. Nothing was changed or deleted. Correct those people, then run this again.', twice;
  end if;
  alter table public.finance_salary_employees
    add constraint finance_salary_employees_employee_id_key unique (employee_id);
end $$;

alter table public.careers
  add column if not exists short_description text,
  add column if not exists department        text,
  add column if not exists experience_level  text,
  add column if not exists application_email text,
  add column if not exists application_url   text,
  add column if not exists is_remote         boolean,
  add column if not exists is_featured       boolean,
  add column if not exists responsibilities  text,
  add column if not exists requirements      text,
  add column if not exists benefits          text;

comment on column public.careers.responsibilities is 'One point per line, as the job form writes it; requirements and benefits too.';

notify pgrst, 'reload schema';

-- Rollback:
--   alter table public.finance_salary_employees drop constraint if exists finance_salary_employees_employee_id_key;  -- not where production made it
--   alter table public.careers drop column if exists short_description, drop column if exists department,
--     drop column if exists experience_level, drop column if exists application_email, drop column if exists application_url,
--     drop column if exists is_remote, drop column if exists is_featured, drop column if exists responsibilities,
--     drop column if exists requirements, drop column if exists benefits;
