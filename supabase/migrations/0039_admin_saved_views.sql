-- 0039 — saved views for the admin lists (admin redesign S2.3).
--
-- A saved view is a named set of list filters on one admin page (bookings, users, leads…),
-- kept per person: the filter panel lists the shared presets first (a static list in
-- controllers/adminViewsController.js), then the person's own views ("My views"), which
-- they can rename, delete and reorder. filters is the list's own query (for bookings e.g.
-- { "status": ["no_show"], "dateFrom": "2026-12-01" }), so the frontend can send it back to
-- the list endpoint as is.
--
-- GET/POST/PATCH/DELETE /api/admin/views read and write it, always for req.user only. Names
-- are unique per person and page (case-insensitive). Backend (service role) only, like
-- every table: RLS on, no policies.
--
-- Additive and safe to re-run. No data here.

create table if not exists public.admin_saved_views (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references public.users(id) on delete cascade,
  page        text not null check (char_length(page) between 1 and 60),
  name        text not null check (char_length(name) between 1 and 60),
  filters     jsonb not null default '{}'::jsonb check (jsonb_typeof(filters) = 'object'),
  position    integer not null default 0,
  created_at  timestamptz not null default now()
);

create index if not exists admin_saved_views_user_page_idx
  on public.admin_saved_views (user_id, page, position);

create unique index if not exists admin_saved_views_user_page_name_key
  on public.admin_saved_views (user_id, page, lower(name));

comment on table public.admin_saved_views is 'Per-person saved filter views on admin list pages (S2.3). Written by /api/admin/views.';

alter table public.admin_saved_views enable row level security;

-- The record History in the admin drawers (S2.7) and the session Undo (S2.6) read
-- audit_logs by record, newest first: GET /api/leads/access-log?record=<id> and
-- POST /api/admin/sessions/:id/revert. Until now the table had only a timestamp index.
create index if not exists audit_logs_resource_record_ts_idx
  on public.audit_logs (resource, resource_id, timestamp desc);

notify pgrst, 'reload schema';
