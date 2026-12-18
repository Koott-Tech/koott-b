-- 0054 — a clean qualifications field on psychologists (18 Dec design update, D0.1; decision F2).
--
--   psychologists.qualifications   jsonb { "roles": [text], "degrees": [text] }, or null (not set)
--
-- The listing's "Expertise" filter groups therapists by Role (Consultant Psychologist, Clinical
-- Psychologist, Psychiatrist, Couples Therapist, Child Psychologist, Counsellor; Psychologist when
-- the designation names no other psychologist role) and Degree (M.Phil, PhD, MBBS, MD, DPM, DNB).
-- Until now this lived only in the free-text designation ("Clinical Psychologist - M.Phil",
-- "Consultant Psychiatrist MBBS, MD (Psychiatry)", "Consultant Psychologist | PhD" …), the
-- *_college columns and the description. Staff edit the field through
-- PUT /api/admin/psychologists/:id (utils/qualifications.js checks it); the public listing,
-- by-slug and /details answer it as { roles: [], degrees: [] }.
--
-- Backfill: every row whose qualifications is null is filled once, from
--   roles    the designation
--   degrees  the designation; mphil_college / phd_college when filled (M.Phil / PhD); and the
--            description where it states the degree as held: "holds an MBBS", "with an M.Phil.",
--            "and a Ph.D.", or a Qualifications bullet line starting with the degree
--            ("▫️ MD Psychiatry – …"). "Ph.D. Scholar / candidate / student" is not a PhD.
-- There are no MBBS or MD columns. A row that has a value (a staff edit, or this backfill) is
-- never touched again, so the file is safe to re-run. Rows with nothing to parse get empty lists.
--
-- One nullable column with a shape check, no default, no new table (RLS unchanged). Applied to
-- the local database only (scripts/migrate.js, host 127.0.0.1); demo and production are rows in
-- _bmad-output/pending-migrations.md.

alter table public.psychologists add column if not exists qualifications jsonb;

do $$
begin
  if not exists (select 1 from pg_constraint
                 where conname = 'psychologists_qualifications_shape'
                   and conrelid = 'public.psychologists'::regclass) then
    alter table public.psychologists
      add constraint psychologists_qualifications_shape check (
        qualifications is null or (
          jsonb_typeof(qualifications) = 'object'
          and jsonb_typeof(qualifications -> 'roles') = 'array'
          and jsonb_typeof(qualifications -> 'degrees') = 'array'
        )
      );
  end if;
end $$;

with src as (
  select
    id,
    coalesce(designation, '') as d,
    coalesce(description, '') as ds,
    btrim(coalesce(mphil_college, '')) <> '' as has_mphil,
    btrim(coalesce(phd_college, '')) <> '' as has_phd
  from public.psychologists
  where qualifications is null
),
-- The description says the degree is held: a lead-in ("holds", "holding", "completed",
-- "earned", "with a(n)", "and a(n)", "has a(n)") right before it, or a bullet line starting with it.
pat as (
  select
    '(hold(s|ing)?|completed|earned|(with|and|has|have) an?)\s+(an?\s+)?' as lead,
    '(^|\n)[^[:alnum:]\n]{0,6}' as bullet
),
parsed as (
  select
    s.id,
    array_remove(array[
      case when s.d ~* 'consultant\s+psycholog' then 'Consultant Psychologist' end,
      case when s.d ~* 'clinical\s+psycholog' then 'Clinical Psychologist' end,
      case when s.d ~* 'psychiatr' then 'Psychiatrist' end,
      case when s.d ~* 'couples?\s+(therap|counsel)' then 'Couples Therapist' end,
      case when s.d ~* '\mchild' then 'Child Psychologist' end,
      case when s.d ~* 'counsel+or' then 'Counsellor' end,
      -- "Senior Psychologist" and the like: a psychologist the roles above do not name.
      case when s.d ~* 'psycholog'
            and s.d !~* '(consultant|clinical)\s+psycholog'
            and s.d !~* '\mchild' then 'Psychologist' end
    ]::text[], null) as roles,
    array_remove(array[
      case when s.d ~* 'm\.?\s?phil\M' or s.has_mphil
             or s.ds ~* (p.lead || 'm\.?\s?phil\M') or s.ds ~* (p.bullet || 'm\.?\s?phil\M')
           then 'M.Phil' end,
      case when s.d ~* '\mph\.?\s?d\M' or s.has_phd
             or s.ds ~* (p.lead || 'ph\.?\s?d\M(?!\.?\s*(scholar|candidate|student))')
             or s.ds ~* (p.bullet || 'ph\.?\s?d\M(?!\.?\s*(scholar|candidate|student))')
           then 'PhD' end,
      case when s.d ~* '\mmbbs\M'
             or s.ds ~* (p.lead || 'mbbs\M') or s.ds ~* (p.bullet || 'mbbs\M')
           then 'MBBS' end,
      -- MD, DPM and DNB are matched in capitals only (so "md" in a word never counts).
      case when s.d ~ '\mM\.?\s?D\M'
             or s.ds ~ (p.lead || 'M\.?\s?D\M') or s.ds ~ (p.bullet || 'M\.?\s?D\M')
           then 'MD' end,
      case when s.d ~ '\mDPM\M' or s.ds ~ (p.lead || 'DPM\M') or s.ds ~ (p.bullet || 'DPM\M') then 'DPM' end,
      case when s.d ~ '\mDNB\M' or s.ds ~ (p.lead || 'DNB\M') or s.ds ~ (p.bullet || 'DNB\M') then 'DNB' end
    ]::text[], null) as degrees
  from src s cross join pat p
)
update public.psychologists t
   set qualifications = jsonb_build_object('roles', to_jsonb(parsed.roles), 'degrees', to_jsonb(parsed.degrees))
  from parsed
 where t.id = parsed.id
   and t.qualifications is null;

comment on column public.psychologists.qualifications is
  'Role and degree for the listing''s Expertise filter (decision F2): { "roles": [text], "degrees": [text] }. Filled once from designation, *_college and description by 0054; edited by staff (PUT /api/admin/psychologists/:id). Null = not set.';

notify pgrst, 'reload schema';
