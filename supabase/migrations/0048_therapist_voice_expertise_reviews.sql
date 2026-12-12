-- 0048 — the therapist data the 12 Dec profile, listing and Home read (story 3.13,
-- requirements 1, 3 and 6; R3; decisions P5, P7, F1, H3; Q5 2026-12-13).
--
--   psychologists.voice_intro_url  the therapist's short voice intro (P5): a public URL, from
--                                  POST /api/admin/upload/audio (bucket `therapist-voice`).
--                                  Served on the public list and /details.
--   psychologists.concern_lines    the profile's short line per condition (P7): plain text, one
--                                  item a line, "condition value | short line"; parsed by
--                                  utils/profileLists.js for /details.
--   tag_options.conditions         for kind 'expertise' only: the condition values (kind
--                                  'condition') an Expertise label stands for. Therapists stay
--                                  tagged with conditions only (F1, "no second list"); koott-b
--                                  works out each therapist's Expertise from this mapping.
--   tag_options kind 'expertise'   Figma's Expertise labels (02-listing §5), in Figma's order,
--                                  each mapped onto one or more conditions (the seed table in the
--                                  story's Notes; a content call held for the copy review).
--   12 new conditions              the Expertise labels with no matching condition join the
--                                  condition vocabulary with Figma's label (31 → 43). No existing
--                                  condition's value or label changes and no therapist's
--                                  area_of_expertise is rewritten.
--   curated_reviews                the reviews Home shows (H3): a quote, initials only, a rating
--                                  and optional concern / sessions / date. No name, photo, client
--                                  id or session id. Seeded with Home's two quotes today, names
--                                  cut to initials.
--
-- "Child Specialist" is not seeded as Expertise: it is a specialist_category, and the
-- listing's "Child & teen" preset covers it.
--
-- koott-b reads and writes curated_reviews with the service role only: RLS on with no policies,
-- nothing for anon or authenticated (0046's rule). Stock Postgres only, no trigger, no function.
-- Safe to re-run: columns and the table are added only if missing, and every seed row is
-- inserted only where its key is missing (tag_options (kind, value); curated_reviews id), so a
-- second run changes nothing and a staff edit is never put back. Applied to the local database
-- only (scripts/migrate.js, host 127.0.0.1); demo and production are rows in
-- _bmad-output/pending-migrations.md.

-- --------------------------------------------------------------------------
-- 1. Therapist columns
-- --------------------------------------------------------------------------
alter table public.psychologists add column if not exists voice_intro_url text;
alter table public.psychologists add column if not exists concern_lines   text;

-- --------------------------------------------------------------------------
-- 2. Expertise → conditions
-- --------------------------------------------------------------------------
alter table public.tag_options add column if not exists conditions text[] not null default '{}';

-- The Expertise labels with no matching condition, as conditions with Figma's label.
insert into public.tag_options (kind, value, label, sort_order) values
  ('condition', 'motivation',            'Lack of Motivation',             320),
  ('condition', 'negative-thinking',     'Negative thinking',              330),
  ('condition', 'overthinking',          'Overthinking',                   340),
  ('condition', 'schizophrenia',         'Schizophrenia',                  350),
  ('condition', 'sexual-dysfunction',    'Sexual Dysfunctions',            360),
  ('condition', 'wellbeing',             'General well being',             370),
  ('condition', 'lgbtqia',               'LGBTQIA+ Concerns',              380),
  ('condition', 'personality-disorders', 'Personality disorders',          390),
  ('condition', 'autism',                'Adult Autism',                   400),
  ('condition', 'geriatric',             'Geriatric mental health',        410),
  ('condition', 'fertility-pregnancy',   'Fertility & Pregnancy concerns', 420),
  ('condition', 'communication',         'Communication skills',           430)
on conflict (kind, value) do nothing;

-- Figma's Expertise labels, in Figma's order, each mapped onto its conditions.
insert into public.tag_options (kind, value, label, sort_order, conditions) values
  ('expertise', 'anxiety-disorders',            'Anxiety disorders',              10, array['anxiety', 'social-anxiety', 'panic-attacks']),
  ('expertise', 'depressive-disorders',         'Depressive disorders',           20, array['depression']),
  ('expertise', 'relationship-skills',          'Relationship skills',            30, array['relationships', 'couples']),
  ('expertise', 'stress-management',            'Stress management',              40, array['stress']),
  ('expertise', 'addiction',                    'Addiction',                      50, array['addiction']),
  ('expertise', 'anger-management',             'Anger management',               60, array['anger']),
  ('expertise', 'grief-and-loss',               'Grief & loss',                   70, array['grief']),
  ('expertise', 'loneliness',                   'Loneliness',                     80, array['loneliness']),
  ('expertise', 'lack-of-motivation',           'Lack of Motivation',             90, array['motivation']),
  ('expertise', 'negative-thinking',            'Negative thinking',             100, array['negative-thinking']),
  ('expertise', 'overthinking',                 'Overthinking',                  110, array['overthinking']),
  ('expertise', 'self-improvement',             'Self improvement',              120, array['self-esteem']),
  ('expertise', 'sleep-disorders',              'Sleep disorders',               130, array['sleep']),
  ('expertise', 'bipolar-disorder',             'Bipolar disorder',              140, array['bipolar']),
  ('expertise', 'ocd',                          'OCD',                           150, array['ocd']),
  ('expertise', 'schizophrenia',                'Schizophrenia',                 160, array['schizophrenia']),
  ('expertise', 'sexual-dysfunctions',          'Sexual Dysfunctions',           170, array['sexual-dysfunction']),
  ('expertise', 'general-well-being',           'General well being',            180, array['wellbeing']),
  ('expertise', 'lgbtqia-concerns',             'LGBTQIA+ Concerns',             190, array['lgbtqia']),
  ('expertise', 'adult-adhd',                   'Adult ADHD',                    200, array['adhd']),
  ('expertise', 'personality-disorders',        'Personality disorders',         210, array['personality-disorders']),
  ('expertise', 'trauma',                       'Trauma',                        220, array['trauma']),
  ('expertise', 'eating-disorders',             'Eating disorders',              230, array['eating']),
  ('expertise', 'trauma-related-disorders',     'Trauma related disorders',      240, array['trauma']),
  ('expertise', 'adult-autism',                 'Adult Autism',                  250, array['autism']),
  ('expertise', 'geriatric-mental-health',      'Geriatric mental health',       260, array['geriatric']),
  ('expertise', 'fertility-pregnancy-concerns', 'Fertility & Pregnancy concerns', 270, array['fertility-pregnancy', 'postpartum']),
  ('expertise', 'work-related-concerns',        'Work related concerns',         280, array['burnout']),
  ('expertise', 'parenting-concerns',           'Parenting concerns',            290, array['parenting']),
  ('expertise', 'life-transitions',             'Life transitions',              300, array['life-transitions']),
  ('expertise', 'academic-concerns',            'Academic concerns',             310, array['exam-stress']),
  ('expertise', 'communication-skills',         'Communication skills',          320, array['communication'])
on conflict (kind, value) do nothing;

-- --------------------------------------------------------------------------
-- 3. Curated reviews
-- --------------------------------------------------------------------------
--   quote        the review text, shown as written
--   initials     one or two capital letters, each with an optional full stop ("A.", "A. K.")
--   rating       1–5 stars
--   concern      optional: what the client came for (free text, short)
--   sessions     optional: how many sessions they had
--   reviewed_on  optional: the date of the review
--   sort_order   the order on the page, low first; is_active false hides a review
--   updated_by   users.id of the staff member who last saved it (the audit log has every change;
--                no foreign key, so a removed staff login blocks nothing)
create table if not exists public.curated_reviews (
  id          uuid primary key default gen_random_uuid(),
  quote       text not null check (length(btrim(quote)) between 1 and 1000),
  initials    text not null check (initials ~ '^[A-Z]\.?( ?[A-Z]\.?)?$'),
  rating      integer not null check (rating between 1 and 5),
  concern     text check (concern is null or length(concern) <= 120),
  sessions    integer check (sessions is null or sessions >= 1),
  reviewed_on date,
  sort_order  integer not null default 0,
  is_active   boolean not null default true,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  updated_by  uuid
);

create index if not exists curated_reviews_active_sort_idx on public.curated_reviews (is_active, sort_order);

comment on table public.curated_reviews is
  'Reviews shown on the public site, initials only (story 3.13). Public read through koott-b only (GET /api/public/reviews); staff edit on /api/admin/reviews. Service role only.';

alter table public.curated_reviews enable row level security;

revoke all on table public.curated_reviews from anon, authenticated;
grant select, insert, update, delete on table public.curated_reviews to service_role;

-- Home's two review quotes today (koott-f features/home/Home.jsx REVIEWS), names cut to initials.
insert into public.curated_reviews (id, quote, initials, rating, sort_order) values
  ('0c3a1e00-0000-4000-8000-000000000001', 'Saying it in Malayalam made all the difference. I felt understood from the first session.', 'A.', 5, 10),
  ('0c3a1e00-0000-4000-8000-000000000002', 'Booked at night and talked the same evening. Simple and private.', 'R.', 5, 20)
on conflict (id) do nothing;

notify pgrst, 'reload schema';
