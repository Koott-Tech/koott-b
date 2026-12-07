-- 0040 — when each staff member was last active (admin redesign Phase 4, Roles and access).
--
-- GET /api/superadmin/staff shows "last active" per staff member. Until now that was the
-- newest user_sessions row, which only password sign-in writes (Google sign-in and Supabase
-- tokens write none) and which is never refreshed after sign-in. The auth middleware now
-- stamps users.last_active_at on an authenticated request by a staff login, at most once per
-- person per 5 minutes (utils/lastActive.js). Nullable: null means no request seen since this
-- column was added; the API then falls back to the newest sign-in.
--
-- Additive and safe to re-run. No data here, no index (read by id only).

alter table public.users add column if not exists last_active_at timestamptz;

comment on column public.users.last_active_at is 'Time of this staff member''s most recent authenticated API request, written by the auth middleware at most once per 5 minutes (utils/lastActive.js). Null until the first request after migration 0040. Not set for clients.';

notify pgrst, 'reload schema';
