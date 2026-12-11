-- 0045 — email codes are stored as an HMAC, in email_verifications.otp_hash (story 10.3,
-- requirement 8; SB-24).
--
-- utils/emailVerificationService.js now writes and reads only otp_hash (HMAC-SHA256 of the
-- address and the code) and attempts (5 tries). 0001 already names otp_hash, but production's
-- table predates it and has a plain-text `otp` column instead; local has no `attempts`. This
-- adds each column only where it is missing.
--
-- The old `otp` column stays (dropping it is a later clean-up, once production runs this
-- code). koott-b no longer writes it, so where it exists it is made nullable: a `not null`
-- there would refuse every new code.
--
-- No new table (email_verifications is 0001's; RLS stays on). Plain Postgres; safe to re-run (a
-- second run changes nothing). Table names are unqualified, as in 0001.

alter table email_verifications add column if not exists otp_hash text;
alter table email_verifications add column if not exists attempts integer not null default 0;

do $$
begin
  if exists (
    select 1 from information_schema.columns
    where table_schema = current_schema() and table_name = 'email_verifications' and column_name = 'otp'
  ) then
    alter table email_verifications alter column otp drop not null;
  end if;
end $$;

alter table email_verifications enable row level security;
