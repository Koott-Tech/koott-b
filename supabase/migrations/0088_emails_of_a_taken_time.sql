-- The two emails about a payment whose time was taken (parallel AWS story 7.3, criteria 6 and 10): how far
-- each one is, so that a program that stops can neither lose nor repeat it. Needs 0063 (slot_taken).
--
-- Columns, on refund_requests:
--   taken_email_staff    the alert to staff
--   taken_email_client   "Your Koott booking could not be completed"
--     'to send'          not sent yet. The job refund-check sends it (utils/razorpayRefunds.js)
--     'sending <time>'   written before it leaves; older than some minutes: a program stopped there
--     anything else      how it ended (services/takenSlotEmails.js)
--     null               a request from before this file, or of a deleted client: never sent
--
-- Only requests with slot_taken use them. No address, name or text. The rows that are there stay null, so
-- nothing is sent for them. Only adds. Safe to run again. Stock Postgres only (AD-16).
-- Order: this file first, then koott-b. Without it the emails go as before it, without a mark.

alter table public.refund_requests add column if not exists taken_email_staff text;
alter table public.refund_requests add column if not exists taken_email_client text;
alter table public.refund_requests alter column taken_email_staff set default 'to send';
alter table public.refund_requests alter column taken_email_client set default 'to send';

comment on column public.refund_requests.taken_email_staff is
  'slot_taken only: the alert to staff. ''to send'', ''sending <time>'', or how it ended; null: from before 0088.';
comment on column public.refund_requests.taken_email_client is
  'slot_taken only: the email that the booking could not be completed. As taken_email_staff.';

notify pgrst, 'reload schema';

-- Rollback (koott-b before this file does not read them):
--   alter table public.refund_requests drop column if exists taken_email_staff, drop column if exists taken_email_client;
