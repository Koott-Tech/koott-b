-- 0035 — where an in-person session is held.
--
-- 0033 lets a client book a session in person (sessions.session_place =
-- 'in_person'), but nothing said where. The Koott 2.0 upcoming-session card
-- for an in-person session (Figma 8064:25753) shows the office address and a
-- Directions button instead of the meeting link and Join.
--
-- The address is per therapist, because each one can see clients at a
-- different office. Both columns are nullable: a therapist with no address
-- still has in-person sessions, and the card then says "In-person session"
-- with no Directions. office_maps_url is optional too; without it the app
-- links to a Google Maps search for the address.
--
-- No data here. Values are set by SQL for now; there is no admin UI.

alter table public.psychologists add column if not exists office_address text;
alter table public.psychologists add column if not exists office_maps_url text;

comment on column public.psychologists.office_address is 'Office address shown on in-person session cards, one line. Null when the therapist has no office set.';
comment on column public.psychologists.office_maps_url is 'Optional Google Maps link for office_address. Null means the app falls back to a Maps search for the address.';
