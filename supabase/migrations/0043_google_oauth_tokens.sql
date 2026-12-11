-- 0043 — Google OAuth tokens live in the database, not on local disk (story 13.4a, AD-18).
--
-- koott-b kept two Google accounts' OAuth tokens in files beside the code: the Meet account
-- (utils/meetLinkService.js, oauth-tokens.json) and the calendar account
-- (utils/googleOAuthClient.js, tokens.json). A container's disk is thrown away on every
-- deploy, so they move here; utils/googleTokenStore.js reads and writes them.
--
--   account        'meet' or 'calendar' (one row each)
--   access_token   the current access token (short-lived)
--   refresh_token  the long-lived refresh token
--   expiry_date    when access_token expires, epoch milliseconds (Google's expiry_date)
--   scope          the scopes granted, space-separated, as Google returns them
--   token_type     normally 'Bearer'
--   updated_at     last write
--
-- Secrets only koott-b reads: RLS on with no policies, and no access for anon or
-- authenticated (service_role only). Plain Postgres (AD-16). Safe to re-run. No data here:
-- each environment connects its Meet account again (or keeps GOOGLE_REFRESH_TOKEN), and
-- the first refresh writes the row.

create table if not exists public.google_oauth_tokens (
  account        text primary key check (account in ('meet', 'calendar')),
  access_token   text,
  refresh_token  text,
  expiry_date    bigint,
  scope          text,
  token_type     text,
  updated_at     timestamptz not null default now()
);

comment on table public.google_oauth_tokens is
  'Google OAuth tokens of the Meet and calendar accounts (story 13.4a). Secrets: service role only.';

alter table public.google_oauth_tokens enable row level security;

revoke all on table public.google_oauth_tokens from anon, authenticated;
grant select, insert, update, delete on table public.google_oauth_tokens to service_role;
