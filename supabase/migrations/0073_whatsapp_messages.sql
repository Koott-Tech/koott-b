-- 0073: a record of every WhatsApp message (parallel AWS story 7.1).
--
-- Table (service role only):
--   whatsapp_messages   one line for one event: its type, what it is about, the sender, the
--                       provider's message id, how it ended, the number of tries and the times.
--                       `event` is unique: that is what keeps one event to one message when koott-b
--                       runs twice, stops in between or changes its sender
--
-- No phone number, name, text, link or code is stored. Lines older than 90 days are deleted by the
-- job whatsapp-record.
--
-- `accepted` means the sender took the message, not that it was delivered. delivery and delivery_at
-- are for the delivery reports, which come later (story 10.6); nothing fills them yet.
--
-- Additions only: no existing row or column changes. Safe to run again. Plain Postgres.
-- Order: this file first, then koott-b. Without it koott-b still sends, but keeps no record and
-- cannot see that a message went out before.

create table if not exists public.whatsapp_messages (
  id            uuid primary key default gen_random_uuid(),
  event         text not null,
  message_type  text not null,
  subject       text,        -- session:<id>, assessment:<id>, code:<id> or alert:<id>
  recipient     text not null, -- client, therapist, staff or person: never who
  starts_at     text,        -- the session's start in India's time, as the message told it
  therapist_id  text,
  sender        text not null check (sender in ('interakt', 'aws', 'off')),
  state         text not null check (state in ('sending', 'accepted', 'refused', 'off', 'not_known')),
  reason        text,        -- a short code, never the provider's own words
  message_id    text,
  asker         uuid,        -- which call holds the line: it knows its own again when an answer was lost
  tries         integer not null default 0,
  delivery      text,
  delivery_at   timestamptz,
  created_at    timestamptz not null default now(),
  last_try_at   timestamptz,
  finished_at   timestamptz
);
create unique index if not exists whatsapp_messages_event_key on public.whatsapp_messages (event);
create index if not exists whatsapp_messages_subject_idx on public.whatsapp_messages (subject, recipient, created_at desc);
create index if not exists whatsapp_messages_created_idx on public.whatsapp_messages (created_at);
create index if not exists whatsapp_messages_open_idx on public.whatsapp_messages (state, last_try_at) where state in ('sending', 'not_known');
create index if not exists whatsapp_messages_message_id_idx on public.whatsapp_messages (message_id) where message_id is not null;

alter table public.whatsapp_messages enable row level security;
revoke all on table public.whatsapp_messages from public, anon, authenticated;
grant select, insert, update, delete on table public.whatsapp_messages to service_role;
