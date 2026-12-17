-- 0051 — a repeated manual booking creates nothing twice (story 12.1, requirement 4; R12;
-- production 9df1da3).
--
--   manual_booking_requests         one row per submitted staff "New booking" form
--     request_key                   the form's key (koott-f sends one per opened form, a new one
--                                   after a success); unique, so a second submit of the same form
--                                   cannot claim it again. 8–128 letters, digits, . _ : -
--     session_id                    the session the first submit created (null while it is being
--                                   created; set null if that session is later deleted)
--     created_by                    the staff user who submitted it
--     created_at / completed_at     when it was claimed / when its booking was made
--
-- POST /api/admin/bookings/manual claims the key (insert) before any payment or calendar work.
-- A repeat of the same key, in sequence or at the same time, gets the first one's booking back
-- and creates nothing; a first attempt that fails deletes its row, so the form can try again. A
-- request with no key behaves as before. Production's 9df1da3 kept the key in
-- sessions.wix_payload instead; a table of its own lets the claim come before the session exists.
--
-- RLS on with no policies, revoked from anon and authenticated: only the service role (koott-b)
-- reads or writes it. No existing table or row changes. Safe to re-run (if not exists). Applied
-- to the local database only (scripts/migrate.js, host 127.0.0.1); demo and production are rows
-- in _bmad-output/pending-migrations.md.

create table if not exists public.manual_booking_requests (
  request_key   text primary key check (request_key ~ '^[A-Za-z0-9._:-]{8,128}$'),
  session_id    uuid references public.sessions(id) on delete set null,
  created_by    uuid,
  created_at    timestamptz not null default now(),
  completed_at  timestamptz
);

alter table public.manual_booking_requests enable row level security;
revoke all on table public.manual_booking_requests from anon, authenticated;

comment on table public.manual_booking_requests is
  'One row per submitted staff manual-booking form (story 12.1): its request_key, unique, claimed before any payment or calendar work, and the session it created.';
comment on column public.manual_booking_requests.request_key is
  'The form''s key, one per opened form (koott-f ManualBookingForm); a repeat of it gets the first booking back.';
comment on column public.manual_booking_requests.session_id is
  'The session the first submit created; null while it is being created.';
