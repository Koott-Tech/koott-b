-- 0049 — the booking and account data the 12 Dec screens read (story 3.14, requirement 1;
-- R3; decisions A3, B2, B4).
--
--   packages.validity_days          days a pack can be used after it is bought (A3); null = no
--                                   validity. Staff set it on PUT /api/admin/psychologists/:id
--                                   (1–730). Shown, never enforced.
--   client_packages.validity_days   the package's validity_days, copied when the pack is bought
--   client_packages.valid_until     the purchase time plus validity_days (null when none). Shown
--                                   beside "Left to use"; nothing refuses or expires a pack when
--                                   it passes. 8.2's plan orders fill both from plans.validity_days.
--   payments.tax_amount             the GST in the order's amount (B2), rupees; 0 when none
--   payments.tax_rate               the GST rate the order was charged at, percent; null when none
--   payments.tax_mode               'included' (the price holds the GST) or 'added' (the GST was
--                                   added on top); null when no GST (GST_MODE=off, the default).
--                                   payments.amount stays what the client paid, GST and all.
--   payments.booking_for            who the session is for when the client books for someone
--                                   else (B4): { "name", "relationship", "age" }; null = the
--                                   client themself ("Myself")
--   sessions.booking_for            the same, copied from the payment when the paid booking's
--                                   session is written. Only the client's own reads answer it.
--
-- Every column is nullable or has a default, so the file runs on tables with rows; no existing
-- row's value changes (the new columns read null, or 0 for tax_amount). No table is created, so
-- no RLS change; no trigger, no function. Safe to re-run: every column is added only if missing
-- (its check with it), so a second run changes nothing. Applied to the local database only
-- (scripts/migrate.js, host 127.0.0.1); demo and production are rows in
-- _bmad-output/pending-migrations.md. GST stays off (GST_MODE=off) until the go-live check.

-- --------------------------------------------------------------------------
-- 1. Pack validity (A3)
-- --------------------------------------------------------------------------
alter table public.packages add column if not exists validity_days integer
  check (validity_days is null or (validity_days >= 1 and validity_days <= 730));

alter table public.client_packages add column if not exists validity_days integer
  check (validity_days is null or validity_days >= 1);
alter table public.client_packages add column if not exists valid_until timestamptz;

comment on column public.packages.validity_days is
  'Days a pack can be used after purchase (story 3.14, A3); null = none. Shown, not enforced.';
comment on column public.client_packages.validity_days is
  'The package''s validity_days at purchase (story 3.14); null = none.';
comment on column public.client_packages.valid_until is
  'Purchase time + validity_days (story 3.14); null = none. Shown beside "Left to use"; nothing expires a pack.';

-- --------------------------------------------------------------------------
-- 2. GST on orders (B2), switched off by default (GST_MODE=off)
-- --------------------------------------------------------------------------
alter table public.payments add column if not exists tax_amount numeric(10, 2) not null default 0
  check (tax_amount >= 0);
alter table public.payments add column if not exists tax_rate numeric(5, 2)
  check (tax_rate is null or (tax_rate >= 0 and tax_rate <= 28));
alter table public.payments add column if not exists tax_mode text
  check (tax_mode is null or tax_mode in ('off', 'included', 'added'));

comment on column public.payments.tax_amount is
  'GST inside payments.amount, rupees (story 3.14, B2); 0 when none.';
comment on column public.payments.tax_rate is
  'GST rate the order was charged at, percent (story 3.14); null when none.';
comment on column public.payments.tax_mode is
  'included | added: how the GST was charged (story 3.14); null when none (GST_MODE=off).';

-- --------------------------------------------------------------------------
-- 3. Booking for someone else (B4)
-- --------------------------------------------------------------------------
alter table public.payments add column if not exists booking_for jsonb
  check (booking_for is null or jsonb_typeof(booking_for) = 'object');
alter table public.sessions add column if not exists booking_for jsonb
  check (booking_for is null or jsonb_typeof(booking_for) = 'object');

comment on column public.payments.booking_for is
  'Who the booking is for when not the client: { name, relationship, age } (story 3.14, B4); null = the client.';
comment on column public.sessions.booking_for is
  'Who the session is for when not the client: { name, relationship, age }, copied from the payment (story 3.14, B4); null = the client. Client reads only.';

notify pgrst, 'reload schema';
