-- One shape for `assessment_submissions`, whichever shape it has now (story 5.1). It has two:
--   0017's (koott-b)      test_slug, test_name, condition_slug, emailed_at
--   production's          assessment, partner, couple_code, address
-- Both end here with every column of the two, and the five the three public assessments need.
-- No row is removed, and no value a row holds is changed.
--
-- WHAT STORY 2.4 MUST DO FOR 0017. On a database with production's table 0017 fails (its index
-- names test_slug), and this file does its work. Add to REPLACED in scripts/migrate.js:
--   file:      '0017_screenings.sql'
--   by:        '0060_assessment_submissions_one_shape.sql'
--   when:      'assessment_submissions has production''s columns'
--   condition: select exists (select 1 from information_schema.columns where table_schema = 'public'
--                and table_name = 'assessment_submissions' and column_name = 'assessment')
--              and not exists (select 1 from information_schema.columns where table_schema = 'public'
--                and table_name = 'assessment_submissions' and column_name = 'test_slug') as holds
-- 0017 is asked about before this file runs, so the answer is right on both roads.
--
-- ROWS COPIED FROM PRODUCTION, now or later, fit as they are. Every column production lacks may be
-- empty or has a default, there is no check and no trigger, and the one new unique rule ignores
-- empty values. A copied row has no email_due_at, so its report is never sent a second time.
-- This file runs on the new database only: production's own table needs no change for the copy.
-- The way back (2.3) sends production's fifteen columns only: name them in the publication.
--
-- Stock Postgres and the three roles only (AD-16). Safe to re-run.

alter table public.assessment_submissions
  -- production's, as production has them: plain text, no limits
  add column if not exists assessment     text,
  add column if not exists partner        text,
  add column if not exists couple_code    text,
  add column if not exists address        text,
  -- 0017's. Nothing writes the first three any more; they are kept for the rows that hold them
  add column if not exists test_slug      text,
  add column if not exists test_name      text,
  add column if not exists condition_slug text,
  add column if not exists emailed_at     timestamptz,
  -- one submission per attempt, and its report's way to staff (services/assessmentReportService.js)
  add column if not exists request_key    text,
  add column if not exists email_due_at   timestamptz,
  add column if not exists email_attempts integer not null default 0,
  add column if not exists email_error    text,
  add column if not exists email_sent_to  text[] not null default '{}';

-- 0017's rows, under production's names for the same questionnaires.
update public.assessment_submissions
   set assessment = case test_slug when 'dass-21' then 'dass21' when 'big-five' then 'big_five' else test_slug end
 where assessment is null;

alter table public.assessment_submissions
  alter column assessment set not null,
  alter column test_slug  drop not null,
  alter column id         set default gen_random_uuid(),
  alter column created_at set default now();

drop index if exists public.assessment_submissions_test_idx;
create index if not exists assessment_submissions_assessment_created_idx
  on public.assessment_submissions (assessment, created_at desc);
create index if not exists assessment_submissions_couple_idx
  on public.assessment_submissions (couple_code) where couple_code is not null;
create unique index if not exists assessment_submissions_request_key_key
  on public.assessment_submissions (request_key);
create index if not exists assessment_submissions_email_due_idx
  on public.assessment_submissions (email_due_at) where email_due_at is not null;

comment on table public.assessment_submissions is
  'Health data: answers to the public assessments. Read by koott-b''s service role only.';
comment on column public.assessment_submissions.request_key is
  'Made by the page, one per attempt: a second tap or a retry finds the first row. Empty on copied rows.';
comment on column public.assessment_submissions.email_due_at is
  'When the worker job assessment-reports sends this report to staff, or tries again. Empty: nothing to send.';
comment on column public.assessment_submissions.email_error is
  'Why the last try failed: pdf-failed, email-failed or recipient-refused. Never the text of an error.';
comment on column public.assessment_submissions.email_sent_to is
  'Who has this report: a hash of each staff address the mail server took it for, so only the others get it again.';

alter table public.assessment_submissions enable row level security;
revoke all on table public.assessment_submissions from public, anon, authenticated;
grant select, insert, update, delete on table public.assessment_submissions to service_role;

notify pgrst, 'reload schema';
