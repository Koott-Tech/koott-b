-- 0038 — read state for the admin bell inbox (admin redesign S1.5).
--
-- GET /api/admin/inbox merges safety alerts, refund requests, reschedule requests and
-- new leads into one list (controllers/adminShellController.js). Each item has a stable
-- key: safety:<id> | refund:<id> | reschedule:<id> | lead:<id>. When an admin opens the
-- bell or an item, POST /api/admin/inbox/seen writes one row per key here, so the badge
-- (inboxUnread in GET /api/admin/nav-counts) counts only what that person has not seen.
--
-- One row per person and item; seeing an item again just moves seen_at. Rows are never
-- read outside the 30-day inbox window, so old ones are harmless. Backend (service
-- role) only, like every table: RLS on, no policies.
--
-- Additive and safe to re-run. No data here.

create table if not exists public.admin_inbox_seen (
  user_id   uuid not null references public.users(id) on delete cascade,
  item_key  text not null,
  seen_at   timestamptz not null default now(),
  primary key (user_id, item_key)
);

comment on table public.admin_inbox_seen is 'Which admin inbox items (safety:<id>, refund:<id>, reschedule:<id>, lead:<id>) each admin has seen. Written by POST /api/admin/inbox/seen.';

alter table public.admin_inbox_seen enable row level security;

notify pgrst, 'reload schema';
