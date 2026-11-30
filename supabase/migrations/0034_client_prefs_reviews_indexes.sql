-- 0034 — the backend the Koott 2.0 client screens still needed.
--
-- Three things, and two indexes:
--
-- 1. Client preferences (tracker K-192, K-193, K-194). The account screen offers a time
--    zone, a language and a choice about WhatsApp reminders. `time_zone` already exists
--    and is written at booking; the other two are new, and nothing could be saved from
--    the account page at all because updateProfile only ever allowed four fields.
--
-- 2. Review tags (K-171). A rating and free text are already kept on the session; the
--    design also shows the short tags a client taps ("Felt heard", "Non-judgmental"),
--    which are what the profile's reviews are built from. Kept as text, one tag a line
--    or comma separated, the same shape as the therapist's own list fields in 0031.
--
-- 3. Two indexes for the queries that carry every public page (K-128): the slot
--    calculation reads a therapist's sessions for a date range, and the client's own
--    list reads their sessions newest first. Both are sequential scans today.

alter table public.clients add column if not exists preferred_language text;
alter table public.clients add column if not exists reminder_whatsapp boolean not null default true;
alter table public.clients add column if not exists reminder_email boolean not null default true;

comment on column public.clients.preferred_language is 'What the client would rather be written to in: Malayalam | English | Hindi | Tamil. Null means no preference.';
comment on column public.clients.reminder_whatsapp is 'Send this client session reminders on WhatsApp.';
comment on column public.clients.reminder_email is 'Send this client session reminders by email.';

alter table public.sessions add column if not exists feedback_tags text;

comment on column public.sessions.feedback_tags is 'The tags the client tapped when rating the session, comma separated (Felt heard, Non-judgmental, …).';

-- The slot calculation: every booking page and every profile asks for one therapist's
-- sessions between two dates.
create index if not exists sessions_psychologist_date_idx
  on public.sessions (psychologist_id, scheduled_date);

-- The client's own list, newest first.
create index if not exists sessions_client_date_idx
  on public.sessions (client_id, scheduled_date desc);
