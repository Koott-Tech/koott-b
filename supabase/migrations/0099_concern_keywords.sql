-- Sub-concerns: the words under a concern that the site's search finds it by (the user's decision of 2 January 2027).
-- "Social anxiety" and "Family anxiety" under Anxiety disorders: whoever searches one of them is shown the concern.
--
--   tag_options.keywords   for kind 'expertise' (Concerns) only: the sub-concerns as people read them. Only for
--                          search: therapists stay tagged with the concern. HR and Admin change them on Concerns
--
-- The five concerns that stand for more than one condition start with the others as sub-concerns, where none is
-- there yet. No therapist's row changes. Only adds. Safe to run again. Plain Postgres and Supabase.

alter table public.tag_options add column if not exists keywords text[] not null default '{}';

update public.tag_options t set keywords = s.keywords
from (values
  ('anxiety-disorders',            array['Social anxiety', 'Panic attacks']),
  ('relationship-skills',          array['Couples & marriage']),
  ('trauma-related-disorders',     array['Dissociation']),
  ('fertility-pregnancy-concerns', array['Postpartum']),
  ('suicide-self-harm',            array['Crisis support'])
) as s(value, keywords)
where t.kind = 'expertise' and t.value = s.value and t.keywords = '{}';
