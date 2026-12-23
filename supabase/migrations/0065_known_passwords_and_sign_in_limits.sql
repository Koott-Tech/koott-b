-- 0065: limits for wrong passwords, reset links, and passwords koott-b does not accept (story 5.10).
--
-- Tables (service role only):
--   sign_in_limits           wrong passwords counted per account and per address, for every koott-b
--                            process and after a restart. The keys are hashes made by koott-b: no
--                            email and no address is stored
--   password_links           the reset links of the help email: a hash of the link's secret, never
--                            the secret; one use; they expire
--   password_help_sent       when an account last got the help email: one a day
--   password_reset_sent      the "forgot password" emails of the last hour, per account
--   known_password_progress  how far scripts/closeKnownPasswords.js came, so it can go on
--
-- Functions (service role only), each one transaction:
--   sign_in_try              counts a try before the password is looked at; says if it may go on
--   sign_in_ok               the password was right: the account's count ends, the address gets the
--                            try back
--   sign_in_rows             the logins that belong together: the row itself, a therapist's login or
--                            a login's therapist, and others under the same email
--   password_unchanged       does the row still hold the password that was checked? Waits for a new
--                            one that is being stored
--   set_account_password     a new password, in every table that holds one for this person; earlier
--                            sign-ins, reset codes and reset links end with it, or nothing changes
--   make_login               a new login, unless its email already opens one
--   set_account_email        a new email given by staff; sign-ins, codes and links from before it end
--   close_known_password     makes one row's password unusable, only while it is still the one that
--                            was checked, and ends that account's sign-ins, codes and links
--   claim_password_help      true for one caller a day per account; stores the link
--   claim_reset_email        what a "forgot password" sends: a code, a link or nothing; stores it
--   use_reset_code           counts a try of a code, then says whether it is the right one
--
-- clients.password_hash is in no migration: only a database copied from the old system may have it.
-- The functions look for the column and leave it alone where it is missing.
--
-- Additions only: no existing row or column changes. Safe to run again. Plain Postgres.
-- Order: this file first, then koott-b. The koott-b before it does not use any of this; the one
-- after it cannot sign anybody in with a password without it.

create table if not exists public.sign_in_limits (
  key        text primary key,
  tries      integer not null default 0,
  until      timestamptz not null
);
create index if not exists sign_in_limits_until_idx on public.sign_in_limits (until);

create table if not exists public.password_links (
  token_hash    text primary key,
  account_table text not null check (account_table in ('users', 'psychologists', 'clients')),
  account_id    uuid not null,
  expires_at    timestamptz not null,
  created_at    timestamptz not null default now()
);
create index if not exists password_links_account_idx on public.password_links (account_id);

create table if not exists public.password_help_sent (
  account text primary key,
  sent_at timestamptz not null default now()
);

create table if not exists public.password_reset_sent (
  id      uuid primary key default gen_random_uuid(), -- every table has a key: the copy to the new database needs one
  account text not null,
  sent_at timestamptz not null
);
create index if not exists password_reset_sent_idx on public.password_reset_sent (account, sent_at);
create index if not exists password_reset_sent_at_idx on public.password_reset_sent (sent_at);

create table if not exists public.known_password_progress (
  id         boolean primary key default true check (id),
  rules      text not null,
  kind       text not null,
  last_id    uuid,
  updated_at timestamptz not null default now()
);

alter table public.sign_in_limits enable row level security;
alter table public.password_links enable row level security;
alter table public.password_help_sent enable row level security;
alter table public.password_reset_sent enable row level security;
alter table public.known_password_progress enable row level security;
revoke all on table public.sign_in_limits, public.password_links, public.password_help_sent,
  public.password_reset_sent, public.known_password_progress from public, anon, authenticated;
grant select, insert, update, delete on table public.sign_in_limits, public.password_links,
  public.password_help_sent, public.password_reset_sent, public.known_password_progress to service_role;

-- One try under one key: null when it may go on, else when the key is free again. The row's lock
-- makes tries at the same moment take turns. p_slide: each try moves the end (a lock after p_max);
-- without it the window runs from its first try.
create or replace function public.sign_in_take(p_key text, p_max integer, p_ms bigint, p_slide boolean)
returns timestamptz
language plpgsql
set search_path = public
as $$
declare
  v_now timestamptz := clock_timestamp();
  v_end timestamptz := v_now + p_ms * interval '1 millisecond';
  v_row public.sign_in_limits;
begin
  insert into public.sign_in_limits as l (key, tries, until) values (p_key, 1, v_end)
  on conflict (key) do update set
    tries = case when l.until <= v_now then 1 else least(l.tries + 1, p_max + 1) end,
    until = case when l.until <= v_now or (p_slide and l.tries < p_max) then v_end else l.until end
  returning l.* into v_row;
  return case when v_row.tries > p_max then v_row.until end;
end;
$$;

create or replace function public.sign_in_try(
  p_account text, p_account_max integer, p_account_ms bigint,
  p_address text default null, p_address_max integer default null, p_address_ms bigint default null
) returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_until timestamptz;
begin
  delete from public.sign_in_limits where key in (
    select key from public.sign_in_limits where until < now() - interval '1 day'
     order by until limit 20 for update skip locked);
  if p_address is not null then
    v_until := public.sign_in_take(p_address, p_address_max, p_address_ms, false);
    if v_until is not null then return jsonb_build_object('blocked', 'address', 'until', v_until); end if;
  end if;
  v_until := public.sign_in_take(p_account, p_account_max, p_account_ms, true);
  if v_until is not null then return jsonb_build_object('blocked', 'account', 'until', v_until); end if;
  return jsonb_build_object('blocked', null);
end;
$$;

create or replace function public.sign_in_ok(p_account text, p_address text default null)
returns void
language sql
set search_path = public
as $$
  delete from public.sign_in_limits where key = p_account;
  update public.sign_in_limits set tries = greatest(tries - 1, 0) where key = p_address;
$$;

-- Does this database keep passwords on old client rows?
create or replace function public.old_client_passwords() returns boolean
language sql stable
set search_path = public
as $$
  select exists (select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'clients' and column_name = 'password_hash');
$$;

-- Every sign-in of these accounts made at or before the cutoff ends (utils/tokenRevocation.js).
create or replace function public.end_sign_ins(p_ids uuid[], p_reason text, p_cutoff timestamptz)
returns void
language sql
set search_path = public
as $$
  delete from public.revoked_users where user_id = any (p_ids) and created_at <= p_cutoff;
  insert into public.revoked_users (user_id, reason, created_at, expires_at)
    select id, p_reason, p_cutoff, p_cutoff + interval '30 days' from unnest(p_ids) as id;
$$;

-- The logins that belong together with the row (p_table, p_id). gets: a new password for that row is
-- this one's too. With p_all (staff) that is every linked login. Without it (the person themself, who
-- proved one email or one password) a linked login counts as somebody's own, and is left out, when
-- it is not a therapist's and has another email.
create or replace function public.sign_in_rows(p_table text, p_id uuid, p_all boolean default true)
returns table (kind text, row_id uuid, email text, role text, gets boolean)
language sql stable
set search_path = public
as $$
  with logins as (
    select 'users' as k, u.id, lower(btrim(coalesce(u.email, ''))) as e, coalesce(u.role, '') as r, null::uuid as user_id from public.users u
    union all
    select 'psychologists', p.id, lower(btrim(coalesce(p.email, ''))), 'psychologist', p.user_id from public.psychologists p
  ), own as (
    select * from logins where k = p_table and id = p_id
    union all
    select 'clients', c.id, lower(btrim(coalesce(c.email, ''))), 'client', null from public.clients c where p_table = 'clients' and c.id = p_id
  ), found as (
    select k, id, e, r, true as gets from own
    union all
    select l.k, l.id, l.e, l.r, true from own o join logins l
      on (o.k = 'psychologists' and l.k = 'users' and l.id = o.user_id)
      or (o.k = 'users' and l.k = 'psychologists' and l.user_id = o.id)
     where p_all or l.e = o.e or (case when l.k = 'users' then l.r else o.r end) = 'psychologist'
    union all
    select l.k, l.id, l.e, l.r, false from own o join logins l on o.e <> '' and l.e = o.e
  )
  select k, id, e, r, bool_or(gets) from found group by k, id, e, r;
$$;

-- The lock on the row waits for a new password that is being stored at this moment, and then sees it.
-- One that comes later has a later cutoff than any sign-in that got a yes here.
create or replace function public.password_unchanged(p_table text, p_id uuid, p_hash text)
returns boolean
language plpgsql
set search_path = public
as $$
declare
  v_hash text;
begin
  if p_table not in ('users', 'psychologists', 'clients') or p_hash is null then return false; end if;
  execute format('select password_hash from public.%I where id = $1 for share', p_table) into v_hash using p_id;
  return coalesce(v_hash = p_hash, false);
end;
$$;

-- A new password for the account (p_table, p_id), the row the sign-in reads, or for the account of
-- a reset link (p_link). In one transaction:
--   the row itself and what belongs to it (sign_in_rows, gets): the new password
--   any other row with a password under the same email, and the person's client row: none. The
--   sign-in does not read them today, and an old password there would come back to life if the
--   first row went away. They are not given the new one: an equal email alone does not prove
--   that a more powerful login is the same person's.
-- p_check: only while the row still holds p_expected. p_code: only with this code, which is used up.
-- p_roles: given by staff who may change logins of these roles; refused when one of another role
-- would change. Null: the person themself.
-- The cutoff is taken last, when every row is locked: a sign-in with the old password that got in
-- while this one waited for its turn ends too.
-- Answers { ok: true, ids, cutoff (ms) } or { ok: false, reason: link | code | not_found | changed | role }.
create or replace function public.set_account_password(
  p_table text, p_id uuid, p_hash text, p_reason text, p_cutoff timestamptz,
  p_check boolean default false, p_expected text default null,
  p_link text default null, p_code text default null, p_roles text[] default null
) returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_table   text := p_table;
  v_id      uuid := p_id;
  v_email   text;
  v_hash    text;
  v_old     boolean := public.old_client_passwords();
  v_users   uuid[];
  v_psychs  uuid[];
  v_get     uuid[];
  v_clients uuid[] := '{}';
  v_ids     uuid[];
  v_emails  text[];
  v_cutoff  timestamptz;
begin
  -- One password write at a time: they touch several rows, and are rare and short.
  perform pg_advisory_xact_lock(hashtextextended('koott: account password', 0));

  if p_link is not null then
    select account_table, account_id into v_table, v_id from public.password_links where token_hash = p_link and expires_at > now();
    if not found then return jsonb_build_object('ok', false, 'reason', 'link'); end if;
  end if;
  if v_table not in ('users', 'psychologists', 'clients') or (v_table = 'clients' and not v_old) then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;

  execute format('select lower(btrim(coalesce(email, ''''))), password_hash from public.%I where id = $1 for update', v_table)
    into v_email, v_hash using v_id;
  if v_email is null then return jsonb_build_object('ok', false, 'reason', 'not_found'); end if;
  if p_check and v_hash is distinct from p_expected then
    return jsonb_build_object('ok', false, 'reason', 'changed');
  end if;
  if p_code is not null and not exists (select 1 from public.email_verifications
      where verification_type = 'password_reset' and is_verified = false and expires_at > now()
        and otp_hash = p_code and lower(btrim(email)) = v_email) then
    return jsonb_build_object('ok', false, 'reason', 'code');
  end if;

  select coalesce(array_agg(row_id) filter (where kind = 'users'), '{}'),
         coalesce(array_agg(row_id) filter (where kind = 'psychologists'), '{}'),
         coalesce(array_agg(row_id) filter (where gets), '{}'),
         array_agg(distinct email) filter (where email <> '')
    into v_users, v_psychs, v_get, v_emails
    from public.sign_in_rows(v_table, v_id, p_roles is not null);
  perform 1 from public.users where id = any (v_users) order by id for update;
  if p_roles is not null and (
      exists (select 1 from public.users where id = any (v_users) and coalesce(role, '') <> all (p_roles))
      or (v_psychs <> '{}' and 'psychologist' <> all (p_roles))) then
    return jsonb_build_object('ok', false, 'reason', 'role');
  end if;

  update public.users set updated_at = now(), password_hash = case when id = any (v_get) then p_hash end
    where id = any (v_users);
  update public.psychologists set updated_at = now(), password_hash = case when id = any (v_get) then p_hash end
    where id = any (v_psychs);
  if v_old then
    execute 'with done as (
        update public.clients set password_hash = case when $1 and id = $2 then $3 end
         where ($1 and id = $2)
            or (password_hash is not null and (user_id = any ($4)
                or ($5 <> '''' and user_id is null and lower(btrim(email)) = $5)))
        returning id)
      select coalesce(array_agg(id), ''{}'') from done'
      into v_clients using v_table = 'clients', v_id, p_hash, v_users, v_email;
  end if;

  v_ids := v_users || v_psychs || v_clients;
  delete from public.email_verifications
    where verification_type = 'password_reset' and is_verified = false and lower(btrim(email)) = any (v_emails);
  delete from public.password_links where account_id = any (v_ids);
  v_cutoff := date_trunc('milliseconds', greatest(p_cutoff, clock_timestamp()));
  perform public.end_sign_ins(v_ids, p_reason, v_cutoff);
  return jsonb_build_object('ok', true, 'ids', to_jsonb(v_ids), 'cutoff', round(extract(epoch from v_cutoff) * 1000)::bigint);
end;
$$;

-- An email as the sign-in compares it: no letter case, and for Gmail no dots before the @.
create or replace function public.sign_in_email(p_email text) returns text
language sql immutable
set search_path = public
as $$
  select case when e like '%@gmail.com' then replace(left(e, -10), '.', '') || '@gmail.com' else e end
    from (select lower(btrim(coalesce(p_email, ''))) as e) x;
$$;

-- The table of a login with this email in any spelling, or null. An old client row counts while it
-- has a password and no login of its own. p_but: these rows do not count. p_same_therapist: false
-- leaves out a therapist with exactly this email.
create or replace function public.email_holder(p_email text, p_but uuid[] default '{}', p_same_therapist boolean default true) returns text
language plpgsql stable
set search_path = public
as $$
declare
  v_key   text := public.sign_in_email(p_email);
  v_found boolean := false;
begin
  if exists (select 1 from public.psychologists where public.sign_in_email(email) = v_key and id <> all (p_but)
      and (p_same_therapist or lower(btrim(email)) <> lower(btrim(p_email)))) then return 'psychologists'; end if;
  if exists (select 1 from public.users where public.sign_in_email(email) = v_key and id <> all (p_but)) then return 'users'; end if;
  if public.old_client_passwords() then
    execute 'select exists (select 1 from public.clients where user_id is null and password_hash is not null
      and public.sign_in_email(email) = $1 and id <> all ($2))' into v_found using v_key, p_but;
  end if;
  return case when v_found then 'clients' end;
end;
$$;

-- A new login: the row p_row (its keys are columns) in users or psychologists. The lock is the one
-- of every password and email change, so of two at the same moment, over every koott-b process, the
-- second one sees the first. A second login with an email in another spelling would keep the owner of
-- the first one out, whoever makes it. p_own_way: a client's own login (sign-up, booking, lead); a
-- therapist may have one with exactly the therapist's email, which the sign-in never reads.
-- Answers { ok: true, row } or { ok: false, taken: the table that has the email }.
create or replace function public.make_login(p_table text, p_row jsonb, p_own_way boolean default false) returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_taken text;
  v_cols  text;
  v_row   jsonb;
begin
  if p_table not in ('users', 'psychologists') or public.sign_in_email(p_row ->> 'email') = '' then
    raise exception 'make_login: a table of logins and an email are needed';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('koott: account password', 0));
  v_taken := public.email_holder(p_row ->> 'email', '{}', not p_own_way);
  if v_taken is not null then return jsonb_build_object('ok', false, 'taken', v_taken); end if;
  select string_agg(quote_ident(k), ', ') into v_cols from jsonb_object_keys(p_row) k;
  execute format('insert into public.%1$I as t (%2$s) select %2$s from jsonb_populate_record(null::public.%1$I, $1) returning to_jsonb(t)', p_table, v_cols)
    into v_row using p_row;
  return jsonb_build_object('ok', true, 'row', v_row);
end;
$$;

-- A new email, given by staff. The row itself, and the same therapist's other row when it has the
-- old email too, or the old mailbox would still open it. In the same transaction their earlier
-- sign-ins, reset links and the codes sent to the old address end.
-- Answers { ok: true, ids, cutoff (ms) } or { ok: false, reason: not_found | taken | role }.
create or replace function public.set_account_email(
  p_table text, p_id uuid, p_email text, p_roles text[], p_cutoff timestamptz
) returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_new    text := lower(btrim(p_email));
  v_old    text;
  v_all    uuid[];
  v_ids    uuid[];
  v_cutoff timestamptz;
begin
  perform pg_advisory_xact_lock(hashtextextended('koott: account password', 0));
  select coalesce(array_agg(row_id), '{}'), max(email) filter (where kind = p_table and row_id = p_id)
    into v_all, v_old from public.sign_in_rows(p_table, p_id, true);
  if p_table not in ('users', 'psychologists') or v_old is null or v_new = '' then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;
  perform 1 from public.users where id = any (v_all) order by id for update;
  if exists (select 1 from public.sign_in_rows(p_table, p_id, true) where role <> all (p_roles)) then
    return jsonb_build_object('ok', false, 'reason', 'role');
  end if;
  if public.email_holder(v_new, v_all) is not null then
    return jsonb_build_object('ok', false, 'reason', 'taken');
  end if;

  select array_agg(row_id) into v_ids from public.sign_in_rows(p_table, p_id, false) where gets;
  update public.users set email = v_new, updated_at = now()
    where id = any (v_ids) and (id = p_id or (role = 'psychologist' and lower(btrim(email)) = v_old));
  update public.psychologists p set email = v_new, updated_at = now()
    where id = any (v_ids) and (id = p_id or (lower(btrim(email)) = v_old
      and exists (select 1 from public.users u where u.id = p.user_id and u.role = 'psychologist')));

  delete from public.email_verifications
    where verification_type = 'password_reset' and is_verified = false and v_old <> '' and lower(btrim(email)) = v_old;
  delete from public.password_links where account_id = any (v_ids);
  v_cutoff := date_trunc('milliseconds', greatest(p_cutoff, clock_timestamp()));
  perform public.end_sign_ins(v_ids, 'email_changed_by_staff', v_cutoff);
  return jsonb_build_object('ok', true, 'ids', to_jsonb(v_ids), 'cutoff', round(extract(epoch from v_cutoff) * 1000)::bigint);
end;
$$;

create or replace function public.close_known_password(
  p_table text, p_id uuid, p_expected text, p_closed text, p_cutoff timestamptz
) returns boolean
language plpgsql
set search_path = public
as $$
declare
  v_email text;
begin
  if p_table not in ('users', 'psychologists', 'clients') or p_expected is null then return false; end if;
  execute format('update public.%I set password_hash = $1 where id = $2 and password_hash = $3
    returning lower(btrim(coalesce(email, '''')))', p_table)
    into v_email using p_closed, p_id, p_expected;
  if v_email is null then return false; end if;
  perform public.end_sign_ins(array[p_id], 'known_password', greatest(p_cutoff, clock_timestamp()));
  delete from public.email_verifications
    where verification_type = 'password_reset' and is_verified = false and v_email <> '' and lower(btrim(email)) = v_email;
  delete from public.password_links where account_id = p_id;
  return true;
end;
$$;

create or replace function public.claim_password_help(
  p_table text, p_id uuid, p_link text, p_expires timestamptz
) returns boolean
language plpgsql
set search_path = public
as $$
begin
  insert into public.password_help_sent as h (account, sent_at) values (p_table || ':' || p_id, clock_timestamp())
    on conflict (account) do update set sent_at = excluded.sent_at
    where h.sent_at <= excluded.sent_at - interval '24 hours';
  if not found then return false; end if;
  delete from public.password_links where expires_at < now();
  insert into public.password_links (token_hash, account_table, account_id, expires_at)
    values (p_link, p_table, p_id, p_expires);
  return true;
end;
$$;

-- "Forgot password" for one account, over every address and koott-b process: at most p_max_emails in
-- any hour. Beyond that nothing is sent, and what was sent before stays usable.
--   code  the usual one. It takes over the tries of the codes before it, also of one that ended less
--         than an hour ago, so asking again buys no more guesses
--   link  when those tries are used up, and as the last email of the hour: it cannot be guessed and
--         lives a day, so a stranger who uses up the tries or the emails does not keep the owner out
create or replace function public.claim_reset_email(
  p_table text, p_id uuid, p_email text, p_role text, p_code text, p_code_ms bigint, p_max_tries integer,
  p_link text, p_link_expires timestamptz, p_max_emails integer
) returns text
language plpgsql
set search_path = public
as $$
declare
  v_account text := p_table || ':' || p_id;
  v_now     timestamptz;
  v_sent    integer;
  v_tries   integer;
begin
  perform pg_advisory_xact_lock(hashtextextended('koott: reset email ' || v_account, 0));
  v_now := clock_timestamp();
  delete from public.password_reset_sent where ctid in (
    select ctid from public.password_reset_sent where sent_at <= v_now - interval '1 hour' limit 100 for update skip locked);
  select count(*) into v_sent from public.password_reset_sent where account = v_account and sent_at > v_now - interval '1 hour';
  if v_sent >= p_max_emails then return null; end if;
  insert into public.password_reset_sent (account, sent_at) values (v_account, v_now);

  -- Locked first: a guess at the same moment is counted before, or finds its code gone.
  perform 1 from public.email_verifications
    where verification_type = 'password_reset' and is_verified = false and lower(btrim(email)) = lower(btrim(p_email)) for update;
  select coalesce(max(attempts), 0) into v_tries from public.email_verifications
    where verification_type = 'password_reset' and is_verified = false and lower(btrim(email)) = lower(btrim(p_email))
      and expires_at > v_now - interval '1 hour';

  if v_tries >= p_max_tries or v_sent = p_max_emails - 1 then
    delete from public.password_links where expires_at < v_now;
    insert into public.password_links (token_hash, account_table, account_id, expires_at)
      values (p_link, p_table, p_id, p_link_expires);
    return 'link';
  end if;
  delete from public.email_verifications
    where verification_type = 'password_reset' and is_verified = false and lower(btrim(email)) = lower(btrim(p_email));
  insert into public.email_verifications (email, otp_hash, verification_type, user_role, is_verified, attempts, expires_at)
    values (p_email, p_code, 'password_reset', p_role, false, v_tries, v_now + p_code_ms * interval '1 millisecond');
  return 'code';
end;
$$;

-- One try of a code. Counted before it is looked at, one after the other. Without a code to try one
-- row is written as well: the work, and with it the time, is the same. The code stays until
-- set_account_password uses it up, so a refused new password does not cost it.
create or replace function public.use_reset_code(p_email text, p_code text, p_max_tries integer)
returns boolean
language plpgsql
set search_path = public
as $$
declare
  v_row public.email_verifications;
begin
  select * into v_row from public.email_verifications
    where verification_type = 'password_reset' and is_verified = false and expires_at > now()
      and lower(btrim(email)) = lower(btrim(p_email))
    order by created_at desc limit 1 for update;
  if v_row.id is not null and v_row.attempts < p_max_tries then
    update public.email_verifications set attempts = attempts + 1 where id = v_row.id;
    return coalesce(v_row.otp_hash = p_code, false);
  end if;
  insert into public.sign_in_limits as l (key, tries, until) values ('no-code:' || left(p_code, 3), 0, now())
    on conflict (key) do update set until = excluded.until;
  return false;
end;
$$;

do $$
declare
  f text;
begin
  foreach f in array array[
    'sign_in_take(text, integer, bigint, boolean)',
    'sign_in_try(text, integer, bigint, text, integer, bigint)',
    'sign_in_ok(text, text)',
    'old_client_passwords()',
    'end_sign_ins(uuid[], text, timestamptz)',
    'sign_in_rows(text, uuid, boolean)',
    'password_unchanged(text, uuid, text)',
    'set_account_password(text, uuid, text, text, timestamptz, boolean, text, text, text, text[])',
    'sign_in_email(text)',
    'email_holder(text, uuid[], boolean)',
    'make_login(text, jsonb, boolean)',
    'set_account_email(text, uuid, text, text[], timestamptz)',
    'close_known_password(text, uuid, text, text, timestamptz)',
    'claim_password_help(text, uuid, text, timestamptz)',
    'claim_reset_email(text, uuid, text, text, text, bigint, integer, text, timestamptz, integer)',
    'use_reset_code(text, text, integer)'
  ] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end $$;

notify pgrst, 'reload schema';

-- Rollback (koott-b's earlier version first, then):
--   drop function if exists public.use_reset_code(text, text, integer),
--     public.claim_reset_email(text, uuid, text, text, text, bigint, integer, text, timestamptz, integer),
--     public.set_account_email(text, uuid, text, text[], timestamptz), public.make_login(text, jsonb, boolean),
--     public.email_holder(text, uuid[], boolean), public.sign_in_email(text),
--     public.password_unchanged(text, uuid, text), public.claim_password_help(text, uuid, text, timestamptz),
--     public.close_known_password(text, uuid, text, text, timestamptz),
--     public.set_account_password(text, uuid, text, text, timestamptz, boolean, text, text, text, text[]),
--     public.sign_in_rows(text, uuid, boolean),
--     public.end_sign_ins(uuid[], text, timestamptz), public.old_client_passwords(),
--     public.sign_in_ok(text, text), public.sign_in_try(text, integer, bigint, text, integer, bigint),
--     public.sign_in_take(text, integer, bigint, boolean);
--   drop table if exists public.known_password_progress, public.password_reset_sent,
--     public.password_help_sent, public.password_links, public.sign_in_limits;
