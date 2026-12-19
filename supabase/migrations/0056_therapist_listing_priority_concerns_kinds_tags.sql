-- 0056 — four therapist fields for the full demo (19 Dec batch, D11.1).
--
--   psychologists.listing_priority  integer >= 1, or null. Therapists with a priority come first on
--                                   Home and the listing (GET /api/public/psychologists/order, both
--                                   lists, and GET /api/public/psychologists), lowest first, before
--                                   the soonest-free-slot order and the booking-page group pattern;
--                                   everyone else follows in the order they have today.
--   psychologists.concerns          the Concerns (tag_options kind 'expertise' values, the list the
--                                   filters use) the therapist helps with, most central first.
--                                   Served as `concerns` (only active Concerns rows, stored order).
--   psychologists.therapy_kinds     the kinds of therapy offered: any of individual, couple, sexual,
--                                   child. Served as `therapy_kinds`.
--   psychologists.card_tags         1–3 short role tags under the name on the card ("Clinical
--                                   Psychologist", "Couples Therapist"). Served as `card_tags`.
--
-- Filled for the demo by scripts/seedDemoTherapistData.js (not here: it derives them from each
-- row's own text, so it can run on any database). Columns only: no backfill, no new table (RLS
-- unchanged). Safe to re-run (`if not exists`; constraints added only when missing). Applied to the
-- local database only (scripts/migrate.js, host 127.0.0.1); demo and production are rows in
-- _bmad-output/pending-migrations.md.

alter table public.psychologists add column if not exists listing_priority integer;
alter table public.psychologists add column if not exists concerns      text[] not null default '{}';
alter table public.psychologists add column if not exists therapy_kinds text[] not null default '{}';
alter table public.psychologists add column if not exists card_tags     text[] not null default '{}';

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'psychologists_listing_priority_positive'
                   and conrelid = 'public.psychologists'::regclass) then
    alter table public.psychologists
      add constraint psychologists_listing_priority_positive check (listing_priority is null or listing_priority >= 1);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'psychologists_therapy_kinds_known'
                   and conrelid = 'public.psychologists'::regclass) then
    alter table public.psychologists
      add constraint psychologists_therapy_kinds_known check (therapy_kinds <@ array['individual', 'couple', 'sexual', 'child']::text[]);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'psychologists_card_tags_short'
                   and conrelid = 'public.psychologists'::regclass) then
    alter table public.psychologists
      add constraint psychologists_card_tags_short check (coalesce(array_length(card_tags, 1), 0) <= 3);
  end if;
end $$;

comment on column public.psychologists.listing_priority is
  'Pinned place on Home and the listing (D11.1): lowest first, before the availability order; null = not pinned.';
comment on column public.psychologists.concerns is
  'Concerns (tag_options kind expertise values) the therapist helps with, most central first (D11.1).';
comment on column public.psychologists.therapy_kinds is
  'Kinds of therapy offered: individual, couple, sexual, child (D11.1).';
comment on column public.psychologists.card_tags is
  'Up to 3 role tags shown under the name on the therapist card (D11.1).';

notify pgrst, 'reload schema';
