-- 0036 — a note from the client to their therapist, before the session.
--
-- The Koott 2.0 Account screen has a "Send a note..." input on the next-session
-- card (Figma 8055:4157). Once saved, the card shows a NOTES block in its place
-- (Figma 8080:31500). Until now the input lived only in the page and nothing
-- was kept.
--
-- This is a new column on purpose. sessions.notes is written by staff through
-- AdminEditSessionModal; sharing it would let the client and an admin overwrite
-- each other. The client writes client_note only through
-- PUT /api/clients/sessions/:sessionId/note, on their own session that has not
-- happened yet. Nullable: null means no note.
--
-- No data here.

alter table public.sessions add column if not exists client_note text;

comment on column public.sessions.client_note is 'Note from the client to their therapist before the session, set from the Account screen. Max 1000 characters (enforced by the API). Null when there is no note. Not the staff-edited sessions.notes.';
