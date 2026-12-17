-- 0053 — a plan bought on Pricing becomes one client package, once (story 8.2, requirement 5;
-- R8; AD-15, AD-16; INV-6). After 0047 (plans).
--
--   payments.plan_id                    the plan a plan order is for (POST /api/payment/create-order
--                                       with a plan); null for every other order, as before
--   client_packages.plan_id             the plan a purchase was bought from; null for therapist
--                                       packages, as before
--   client_packages.payment_id          the payment that bought the purchase. Unique (when set), so
--                                       a confirmed payment grants its plan once: the browser's
--                                       confirm and the Razorpay webhook, in any order, once or
--                                       several times, both insert, and the second insert answers
--                                       23505 and adds nothing
--   client_packages.expires_at          the purchase's end: payment time + the plan's validity_days.
--                                       A plan session cannot be booked after it (PLAN_EXPIRED).
--                                       0049's validity_days / valid_until are filled with the same
--                                       values (shown beside "Left to use", as for packs)
--   client_packages.plan_therapist_types  the plan's therapist_types when it was bought (empty = any
--                                       therapist), so a later change to the plan does not change a
--                                       purchase already made
--
-- A plan purchase has no therapist until its first booking (client_packages.psychologist_id is set
-- then) and no catalogue package (package_id null). Plans are never deleted (8.1 retires them), so
-- plan_id is `on delete restrict`; payment_id is `on delete set null`, as the other payment links.
--
-- Every column is nullable with no default, so the file runs on tables with rows and no existing
-- row's value changes. No table is created, so RLS is unchanged (on, as 0046 left it). Safe to
-- re-run: every column and the index are added only if missing. Applied to the local database only
-- (scripts/migrate.js, host 127.0.0.1); demo and production are rows in
-- _bmad-output/pending-migrations.md.

alter table public.payments add column if not exists plan_id uuid references public.plans(id) on delete restrict;

alter table public.client_packages add column if not exists plan_id uuid references public.plans(id) on delete restrict;
alter table public.client_packages add column if not exists payment_id uuid references public.payments(id) on delete set null;
alter table public.client_packages add column if not exists expires_at timestamptz;
alter table public.client_packages add column if not exists plan_therapist_types text[];

-- One purchase per payment: the grant claims it by inserting (services/planPurchaseService.js).
create unique index if not exists client_packages_payment_id_key on public.client_packages (payment_id) where payment_id is not null;

comment on column public.payments.plan_id is
  'The plan a plan order is for (story 8.2); null for every other order.';
comment on column public.client_packages.plan_id is
  'The plan this purchase was bought from (story 8.2); null for therapist packages.';
comment on column public.client_packages.payment_id is
  'The payment that bought this plan purchase (story 8.2); unique, so a payment grants its plan once.';
comment on column public.client_packages.expires_at is
  'End of a plan purchase: payment time + the plan''s validity_days (story 8.2). No plan session after it.';
comment on column public.client_packages.plan_therapist_types is
  'The plan''s therapist_types when bought (story 8.2); empty = any therapist.';

notify pgrst, 'reload schema';
