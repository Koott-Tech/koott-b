-- 0047 — the plans Koott sells are data, not koott-f code (story 8.1, requirement 1; R8;
-- OQ-1 Decision 2026-12-09; AD-15, AD-16; INV-6).
--
-- Until now the six Pricing plans were a list in koott-f (src/data/pricingPlans.js,
-- PRICING_PLANS), so nothing in koott-b knew a plan and nothing could sell one. This table
-- holds them; koott-b answers them on GET /api/plans (on-sale plans only) and staff edit them
-- on /api/admin/plans (admins only, audited as money, AD-20).
--
--   slug             the plan's key in links and orders; lower-case letters, digits, hyphens
--   kind             'per_session' (paid one session at a time, through the booking flow) or
--                    'package' (bought once, then booked from)
--   price            rupees; null = not priced yet (the page says "Contact us")
--   unit, note       the card's small lines ("per session", "Valid for 45 days")
--   features         the card's bullet lines, in order
--   highlight        the one card drawn as recommended
--   session_count    sessions a package holds; null = not known yet
--   validity_days    days a package can be used; null = not known yet
--   therapist_types  type tags from 0020 (tag_options kind 'type'); empty = any therapist
--   status           'draft' (not shown), 'on_sale' (shown), 'retired' (no longer shown;
--                    never deleted, so a purchase that points at it keeps its plan)
--   sort_order       the order on the page, low first
--   updated_by       users.id of the staff member who last saved it (the audit log has every
--                    change; no foreign key, so a removed staff login blocks nothing)
--
-- A plan is buyable only as a package with a price above 0, a session count and a validity
-- (services/planService.js decides it, for the public read and for 8.2's orders).
--
-- The seed is what koott.in/plans-pricing shows today, as koott-f's PRICING_PLANS has it.
-- That list was ported from the live koott.in pricing widget, with two departures that are
-- kept here, not re-imported:
--   1. The live "Single Session" card carries placeholder bullets left over from editing
--      ("dsasdasdadasd", "asdasdas" and similar). They are dropped.
--   2. The live "3 Session Pack" is priced at ₹280, which cannot be right next to ₹749 for
--      one session. Rather than publish a price that would under-charge on a real booking,
--      it is seeded with no price, so the page shows "Contact us" until the real figure is
--      confirmed.
-- Koott has not said how many sessions the wellbeing plans hold, so session_count is left
-- empty (not guessed) and those plans are not buyable until staff fill it on /admin/plans.
-- The 3-session pack holds 3 sessions (its name says so) and has no price, so it is not
-- buyable either. Validity is 45 or 90 days as each plan's note says.
--
-- koott-b reads and writes this with the service role only: RLS on with no policies, nothing
-- for anon or authenticated (like 0043). Stock Postgres only, no trigger (AD-16). Safe to
-- re-run: the table, index and checks are created only if missing, and a seed row is
-- inserted only where its slug is missing, so a second run changes nothing and a plan staff
-- have edited is never put back. Applied to the local database only (scripts/migrate.js,
-- host 127.0.0.1); demo and production are rows in _bmad-output/pending-migrations.md.

create table if not exists public.plans (
  id               uuid primary key default gen_random_uuid(),
  slug             text not null unique check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  name             text not null check (length(btrim(name)) > 0),
  kind             text not null check (kind in ('per_session', 'package')),
  price            numeric(10, 2) check (price is null or price >= 0),
  unit             text not null default '',
  note             text not null default '',
  features         text[] not null default '{}',
  highlight        boolean not null default false,
  session_count    integer check (session_count is null or session_count >= 1),
  validity_days    integer check (validity_days is null or validity_days >= 1),
  therapist_types  text[] not null default '{}',
  status           text not null default 'draft' check (status in ('draft', 'on_sale', 'retired')),
  sort_order       integer not null default 0,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  updated_by       uuid
);

create index if not exists plans_status_sort_idx on public.plans (status, sort_order);

comment on table public.plans is
  'The plans Koott sells (story 8.1). Public read through koott-b only (GET /api/plans); staff edit on /api/admin/plans. Service role only.';

alter table public.plans enable row level security;

revoke all on table public.plans from anon, authenticated;
grant select, insert, update, delete on table public.plans to service_role;

-- Today's six plans, on sale, in today's order.
insert into public.plans
  (slug, name, kind, price, unit, note, features, highlight, session_count, validity_days, therapist_types, status, sort_order)
values
  ('single-session', 'Single Session', 'per_session', 749, 'per session', '50 minute session', array['Counselling or Psychotherapy', 'One 50-minute session', 'Choose your own therapist'], false, null, null, '{}', 'on_sale', 10),
  ('three-session-pack', '3 Session Pack', 'package', null, '', 'Three sessions', array['Three counselling sessions', 'Use them at your own pace'], false, 3, null, '{}', 'on_sale', 20),
  ('well-being', 'Well being', 'package', 4999, '', 'Valid for 45 days', array['With a junior psychologist', 'Valid for 45 days', 'Koottukaari'], false, null, 45, '{}', 'on_sale', 30),
  ('well-being-plus', 'Well Being +', 'package', 7499, '', 'Valid for 90 days', array['Valid for 90 days', 'Koottukaari'], false, null, 90, '{}', 'on_sale', 40),
  ('wellbeing', 'Wellbeing', 'package', 6999, '', 'Valid for 45 days', array['With a junior psychologist', 'Valid for 45 days', 'Koottukaari +'], true, null, 45, '{}', 'on_sale', 50),
  ('wellbeing-plus', 'Wellbeing +', 'package', 9999, '', 'Valid for 90 days', array['With a senior psychologist', 'Valid for 90 days', 'Koottukaari +'], false, null, 90, '{}', 'on_sale', 60)
on conflict (slug) do nothing;
