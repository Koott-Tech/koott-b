-- ============================================================================
-- 0055: more Concerns (18 Dec design update, Concerns filter, F1 follow-up)
-- ============================================================================
-- The free text the Wix import left in psychologists.area_of_expertise names concerns the
-- Concerns list (tag_options kind 'expertise', 0048) had no row for: emotional regulation,
-- suicide and self-harm, memory and thinking, somatic symptoms, menopause, dissociation.
-- utils/concernMatcher reads those phrases into the condition values below; this file adds
-- the conditions and the Concerns rows that stand for them, so the filter, the search
-- overlay's words (each row's `conditions`) and the labels agree.
--
--   new conditions        emotional-regulation, suicide-self-harm, crisis, memory-cognition,
--                         somatic, dissociation (womens-health exists since 0020; added here
--                         only where missing)
--   new Concerns rows     Managing emotions & behaviour, Suicide & self-harm prevention,
--                         Memory & thinking difficulties, Physical symptoms & health worries,
--                         Women's health & menopause
--   changed               Trauma related disorders also stands for dissociation (appended
--                         only when missing; nothing else in the row changes)
--
-- Children's and teens' concerns are not a row here: the listing's "Child & teen" option
-- (koott-f lib/filters/childTeen) covers them, as 0048 decided. Therapy approaches (CBT,
-- behaviour therapy, psychodynamic) and psychometric assessments are not concerns.
-- No public page or URL is added. No therapist's area_of_expertise is rewritten.
--
-- Safe to re-run: every insert only where (kind, value) is missing, so a staff edit is never
-- put back; the append only where the value is absent. No table is created (RLS unchanged).
-- ============================================================================

insert into public.tag_options (kind, value, label, sort_order) values
  ('condition', 'emotional-regulation', 'Emotional regulation',  440),
  ('condition', 'suicide-self-harm',    'Suicide & self-harm',   450),
  ('condition', 'crisis',               'Crisis support',        460),
  ('condition', 'memory-cognition',     'Memory & thinking',     470),
  ('condition', 'somatic',              'Physical symptoms',     480),
  ('condition', 'dissociation',         'Dissociation',          490),
  ('condition', 'womens-health',        'Women''s Health',       260)
on conflict (kind, value) do nothing;

insert into public.tag_options (kind, value, label, sort_order, conditions) values
  ('expertise', 'emotions-and-behaviour',   'Managing emotions & behaviour',      330, array['emotional-regulation']),
  ('expertise', 'suicide-self-harm',        'Suicide & self-harm prevention',     340, array['suicide-self-harm', 'crisis']),
  ('expertise', 'memory-and-thinking',      'Memory & thinking difficulties',     350, array['memory-cognition']),
  ('expertise', 'physical-symptoms',        'Physical symptoms & health worries', 360, array['somatic']),
  ('expertise', 'womens-health',            'Women''s health & menopause',        370, array['womens-health'])
on conflict (kind, value) do nothing;

update public.tag_options
   set conditions = array_append(conditions, 'dissociation')
 where kind = 'expertise'
   and value = 'trauma-related-disorders'
   and not ('dissociation' = any (conditions));

notify pgrst, 'reload schema';
