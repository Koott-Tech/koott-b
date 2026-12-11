-- 0044 — slot_locks has every column koott-b's slot locks and recovery job use (story 13.4c;
-- production fixes 5637cd9, d68e663; AD-15, AD-16).
--
-- Production's slot_locks predates 0001 and lacks client_id, scheduled_date, scheduled_time and
-- recovery_attempts, so koott-b's recovery job idles there (13.4b) and a slot lock cannot be
-- written. This adds each column koott-b's services/slotLockService.js and jobs/recoveryJob.js
-- read or write, only where it is missing, with 0001's and 0008's types and references.
--
-- Columns are nullable even where 0001 says `not null` (scheduled_date, scheduled_time, status,
-- created_at, updated_at): production's table may have rows, and a `not null` column with no
-- default fails there. koott-b always writes them. Defaults are 0001's.
--
-- No database function: the recovery job's lock is Postgres's own pg_try_advisory_lock on the
-- worker's connection (13.4b), so production's missing RPC is not needed.
--
-- Plain Postgres; safe to re-run (a second run changes nothing). Table names are unqualified,
-- as in 0001 and 0008.

create table if not exists slot_locks (
  id uuid primary key default gen_random_uuid()
);

alter table slot_locks add column if not exists client_id         uuid references clients(id) on delete cascade;
alter table slot_locks add column if not exists psychologist_id   uuid references psychologists(id) on delete cascade;
alter table slot_locks add column if not exists scheduled_date    date;
alter table slot_locks add column if not exists scheduled_time    time;
alter table slot_locks add column if not exists order_id          text;
alter table slot_locks add column if not exists status            text default 'held';
alter table slot_locks add column if not exists slot_expires_at   timestamptz;
alter table slot_locks add column if not exists recovery_attempts integer default 0;
alter table slot_locks add column if not exists payment_id        text;
alter table slot_locks add column if not exists signature         text;
alter table slot_locks add column if not exists created_at        timestamptz default now();
alter table slot_locks add column if not exists updated_at        timestamptz default now();

create index if not exists slot_locks_order_idx on slot_locks (order_id);
create index if not exists slot_locks_slot_idx  on slot_locks (psychologist_id, scheduled_date, scheduled_time);

alter table slot_locks enable row level security;

notify pgrst, 'reload schema';
