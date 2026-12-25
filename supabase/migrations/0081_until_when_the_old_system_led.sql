-- When the new system took over from the old one, and what Razorpay still held for Koott at that
-- moment (story 2.1). The old system never noted which money Razorpay had paid out, nor which TDS
-- was deposited, so finance's pages count from here (utils/oldSystem.js).
--
-- At most one row. `copy.js open` writes the moment; the amount is looked up at Razorpay by a person
-- and given to `copy.js open --razorpay-holds` or `copy.js razorpay-holds`, which also corrects it.
-- Empty where nothing was copied: every sum is then as if this table were not there.
--
-- It stands outside production_upgrade on purpose: that schema is dropped after the switch, this
-- table is needed as long as finance looks at old payments.
-- koott-b only reads it; the owner's commands write. Stock Postgres only (AD-16). Only adds. Safe
-- to run again.

create table if not exists public.old_system_handover (
  only_row         boolean       primary key default true check (only_row),
  opened_at        timestamptz   not null,
  razorpay_held    numeric(12,2) check (razorpay_held >= 0),
  razorpay_held_by text,
  razorpay_held_at timestamptz,
  check ((razorpay_held is null) = (razorpay_held_by is null) and (razorpay_held is null) = (razorpay_held_at is null))
);

alter table public.old_system_handover enable row level security;
revoke all on table public.old_system_handover from public, anon, authenticated, service_role;
grant select on table public.old_system_handover to service_role;

comment on table public.old_system_handover is
  'One row since the switch from the old system: when, and what Razorpay still held then. Empty where nothing was copied. Do not drop it with the schema production_upgrade.';
comment on column public.old_system_handover.razorpay_held is
  'Rupees Razorpay had collected and not yet paid out at opened_at. Empty until a person has looked it up.';

notify pgrst, 'reload schema';

-- Rollback (koott-b then shows every row as its own, as before):
--   drop table if exists public.old_system_handover;
