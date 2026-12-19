-- 0057 — the therapist's three questions on the profile (19 Dec batch, D11.1c).
--
--   psychologists.faq_question_1..3  "You might be wondering" on the public profile: the question
--   psychologists.faq_answer_1..3    and the therapist's answer, in first person.
--
-- koott-b already reads and writes these names (GET /api/public/psychologists/:id/details sends
-- them; the therapist's own profile update allows them), but no migration ever added the columns,
-- so the details answer always sent null and the block never showed. Text, nullable, no default.
--
-- Filled for the demo by scripts/seedDemoProfileExtras.js. Columns only: no backfill, no new table
-- (RLS unchanged). Safe to re-run (`if not exists`). Applied to the local database only
-- (scripts/migrate.js, host 127.0.0.1); demo and production are rows in
-- _bmad-output/pending-migrations.md.

alter table public.psychologists add column if not exists faq_question_1 text;
alter table public.psychologists add column if not exists faq_answer_1   text;
alter table public.psychologists add column if not exists faq_question_2 text;
alter table public.psychologists add column if not exists faq_answer_2   text;
alter table public.psychologists add column if not exists faq_question_3 text;
alter table public.psychologists add column if not exists faq_answer_3   text;
