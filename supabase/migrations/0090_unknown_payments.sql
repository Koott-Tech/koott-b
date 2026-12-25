-- Payments Razorpay told koott-b about that have no row in payments (story 7.3). Koott's one Razorpay
-- account is used by other sites too. What is certainly not ours is only logged; what may be ours is kept
-- here, and the job booking-recovery looks again until its row is there (services/unknownPayments.js).
--
-- Razorpay's own numbers, the amount and the times. No name, address, phone number or note.
-- Service role only. No existing row changes. Stock Postgres only (AD-16). Only adds. Safe to run again.

create table if not exists public.unknown_payments (
  razorpay_payment_id text        primary key,
  razorpay_order_id   text        not null,
  amount_paise        bigint,
  paid_at             timestamptz,
  is_ours             boolean,    -- null: Razorpay has not said yet
  first_seen_at       timestamptz not null default now(),
  last_seen_at        timestamptz not null default now(),
  ended_at            timestamptz,
  ended               text check (ended in ('handled', 'foreign', 'sent back', 'told')),
  check ((ended is null) = (ended_at is null))
);

create index if not exists unknown_payments_open_idx on public.unknown_payments (last_seen_at) where ended_at is null;

alter table public.unknown_payments enable row level security;
revoke all on table public.unknown_payments from public, anon, authenticated;
grant select, insert, update, delete on table public.unknown_payments to service_role;

comment on table public.unknown_payments is
  'Payments Razorpay reported that had no row in payments: kept until the row came (handled), Razorpay said it is not ours (foreign), or Finance got a task (told).';

notify pgrst, 'reload schema';

-- Rollback (koott-b then answers such a notice with 500 again, and Razorpay repeats it):
--   drop table if exists public.unknown_payments;
