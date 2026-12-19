-- 0058 — demo reviews on the therapist profile (19 Dec batch, D11.9).
--
--   psychologists.demo_reviews  jsonb array of 2–3 made-up reviews for "What clients say" on the
--                               public profile: [{ id, rating, words, tags[], by, concern,
--                               sessions, at }]. GET /api/public/psychologists/:id/details sends
--                               them after the real reviews (completed, rated sessions), marked
--                               demo: true; the rating figures still come from real sessions only.
--
-- DEMO content, filled by scripts/seedDemoProfileExtras.js (only where empty). Never fill it on
-- production; null there means the profile shows real reviews only. Column only: no backfill, no
-- new table (RLS unchanged). Safe to re-run (`if not exists`). Applied to the local database only
-- (scripts/migrate.js, host 127.0.0.1); demo and production are rows in
-- _bmad-output/pending-migrations.md.

alter table public.psychologists add column if not exists demo_reviews jsonb;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'psychologists_demo_reviews_array'
                   and conrelid = 'public.psychologists'::regclass) then
    alter table public.psychologists
      add constraint psychologists_demo_reviews_array check (demo_reviews is null or jsonb_typeof(demo_reviews) = 'array');
  end if;
end $$;

comment on column public.psychologists.demo_reviews is
  'DEMO ONLY (D11.9): made-up reviews for the profile, never for production. [{id, rating, words, tags, by, concern, sessions, at}]';

notify pgrst, 'reload schema';
