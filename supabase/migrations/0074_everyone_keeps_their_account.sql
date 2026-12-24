-- 0074: everyone keeps their own account with Google sign-in (parallel AWS story 4.2).
--
-- The rule: an email that Google confirms never opens an account that is there already. Only a stored
-- Google id does, and a client stores it from inside the account, signed in the usual way.
--
-- Functions (service role only), each one transaction:
--   google_mailbox         an address as one mailbox: no letter case, no blanks at the ends, and for
--                          Gmail no dots. It is compared as a whole, so _ % and * are only characters
--   google_address_held    who holds an address: therapists, logins, and client rows with or without one
--   google_new_client      a login and its client row for a new person, or why not
--   google_connect         stores the Google id on the signed-in client's own account, or why not
--   change_account_email   set_account_email of 0065, and in the same step the Google id ends and the
--                          address on the client row follows, if it was the login's own. A function of its own, so that running
--                          0065 again does not take this away
--
-- Indexes: one for each table on google_mailbox(email); and a Google id stands on one row of a table.
--
-- Additions only: no row and no column changes. Safe to run again. Plain Postgres and Supabase.
-- Order: after 0065; this file first, then koott-b. The koott-b before it uses none of this; the one
-- after it needs it to sign in with Google and to save a new email that staff give.

create or replace function public.google_mailbox(p_email text) returns text
language sql immutable parallel safe
set search_path = public
as $$
  select case when e ~ '^[^@]+@(gmail|googlemail)[.]com$' then replace(split_part(e, '@', 1), '.', '') || '@gmail.com' else e end
    -- spaces, tabs, line ends, and the blanks that nobody sees in a copied address
    from (select lower(btrim(coalesce(p_email, ''), E' \t\n\r\f\v' || chr(160) || chr(8203) || chr(65279))) as e) x;
$$;

create index if not exists users_google_mailbox_idx on public.users (public.google_mailbox(email));
create index if not exists clients_google_mailbox_idx on public.clients (public.google_mailbox(email));
create index if not exists psychologists_google_mailbox_idx on public.psychologists (public.google_mailbox(email));

-- One Google id, one account. Said here in counts, because Postgres's own error would print the id.
do $$
declare
  t text;
  n integer;
begin
  foreach t in array array['users', 'clients', 'psychologists'] loop
    execute format('select count(*) from (select 1 from public.%I where google_id <> '''' group by google_id having count(*) > 1) d', t) into n;
    if n > 0 then
      raise exception '0074: % Google id(s) stand on more than one row of %. Clear them there first; nothing was changed.', n, t;
    end if;
  end loop;
end $$;
create unique index if not exists users_google_id_key on public.users (google_id) where google_id <> '';
create unique index if not exists clients_google_id_key on public.clients (google_id) where google_id <> '';
create unique index if not exists psychologists_google_id_key on public.psychologists (google_id) where google_id <> '';

-- Who holds this address. account_id is the login where there is one, else the row itself.
--   therapist, login    it is the address of a login
--   client              a client row has it, and that client's login has another address or none
--   contact             a client row without a login has it
-- p_but: this login and its client row do not count.
create or replace function public.google_address_held(p_email text, p_but uuid default null)
returns table (kind text, account_id uuid)
language plpgsql stable
set search_path = public
as $$
declare
  v_key text := public.google_mailbox(p_email);
begin
  if v_key = '' then return; end if;
  return query
    with held as (
      select 1 as place, 'therapist' as k, p.id as i from public.psychologists p where public.google_mailbox(p.email) = v_key
      union all
      select 2, 'login', u.id from public.users u where public.google_mailbox(u.email) = v_key
      union all
      select 3, case when c.user_id is null then 'contact' else 'client' end, coalesce(c.user_id, c.id)
        from public.clients c where public.google_mailbox(c.email) = v_key
    )
    select h.k, h.i from (select distinct on (i) place, k, i from held order by i, place) h
     where h.i is distinct from p_but order by h.place, h.i limit 20;
end;
$$;

-- Does any account have this Google id?
create or replace function public.google_id_stored(p_subject text) returns boolean
language sql stable
set search_path = public
as $$
  select exists (select 1 from public.users where google_id = p_subject and google_id <> '')
      or exists (select 1 from public.clients where google_id = p_subject and google_id <> '')
      or exists (select 1 from public.psychologists where google_id = p_subject and google_id <> '');
$$;

-- A new person: a login and its client row, both with the Google id, or nothing at all.
-- Answers { ok: true, user, client }
--      or { ok: false, stored: true }              somebody stored this Google id meanwhile: look again
--      or { ok: false, reason, accounts: [ids] }   somebody has the address: nothing was changed
-- Looked at first without the lock, so a refusal waits for nobody, and then once more with it. The lock
-- is the one of make_login and of every change of an email or a password (0065): of two at the same
-- moment the second one sees the first. The address is looked at before the Google id: whoever finds the
-- login that another device made a moment ago then finds its Google id too.
create or replace function public.google_new_client(
  p_subject text, p_email text, p_first_name text, p_last_name text, p_picture text default null
) returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_kinds    text[];
  v_accounts uuid[];
  v_user     public.users;
  v_client   public.clients;
begin
  if coalesce(p_subject, '') = '' or public.google_mailbox(p_email) = '' then
    raise exception 'google_new_client: a Google id and an email are needed';
  end if;
  for v_look in 1..2 loop
    if v_look = 2 then perform pg_advisory_xact_lock(hashtextextended('koott: account password', 0)); end if;
    select array_agg(h.kind), array_agg(h.account_id) into v_kinds, v_accounts from public.google_address_held(p_email) h;
    if public.google_id_stored(p_subject) then return jsonb_build_object('ok', false, 'stored', true); end if;
    if v_accounts is not null then
      return jsonb_build_object('ok', false, 'accounts', to_jsonb(v_accounts), 'reason', case
        when cardinality(v_accounts) > 1 then 'email-on-several-accounts'
        when v_kinds[1] = 'contact' then 'email-of-a-past-contact'
        when v_kinds[1] = 'client' then 'email-on-a-client-row'
        else 'email-has-a-login' end);
    end if;
  end loop;

  insert into public.users (email, role, google_id, profile_picture_url, created_at)
    values (lower(btrim(p_email)), 'client', p_subject, p_picture, now()) returning * into v_user;
  insert into public.clients (user_id, first_name, last_name, phone_number, child_name, child_age, google_id, created_at)
    values (v_user.id, coalesce(p_first_name, ''), coalesce(p_last_name, ''), '+91', 'Pending', 1, p_subject, now()) returning * into v_client;
  return jsonb_build_object('ok', true, 'user', to_jsonb(v_user), 'client', to_jsonb(v_client));
end;
$$;

-- A signed-in client stores a Google id on their own account.
--   The login has an address: only that one, whatever others wrote on their client rows. Another login
--     or a therapist with the same mailbox makes it unclear, and it is refused.
--   The login has none (somebody who signs in by phone): only an address Google itself runs (p_runs), and
--     that nobody else has, in any table.
-- p_signed_in_at: when the session began. Whatever ended sign-ins since then ends this too.
-- Answers { ok: true, user, client } or { ok: false, reason }.
create or replace function public.google_connect(
  p_user uuid, p_subject text, p_email text, p_runs boolean, p_signed_in_at timestamptz
) returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_user   public.users;
  v_client public.clients;
  v_reason text;
begin
  if coalesce(p_subject, '') = '' or public.google_mailbox(p_email) = '' then
    raise exception 'google_connect: a Google id and an email are needed';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('koott: account password', 0));
  select * into v_user from public.users where id = p_user for update;
  select * into v_client from public.clients where user_id = p_user order by created_at, id limit 1 for update;
  v_reason := case
    when v_user.id is null or v_user.role is distinct from 'client' then 'link-not-a-client'
    when v_user.is_active is false then 'switched-off'
    when exists (select 1 from public.revoked_users r where r.user_id = p_user and r.created_at >= p_signed_in_at) then 'link-session-ended'
    when v_user.google_id <> '' or exists (select 1 from public.clients c where c.user_id = p_user and c.google_id <> '') then 'link-account-has-a-google-id'
    when public.google_id_stored(p_subject) then 'link-google-id-on-another-account'
    when public.google_mailbox(v_user.email) <> '' then case
      when public.google_mailbox(v_user.email) <> public.google_mailbox(p_email) then 'link-another-email'
      when exists (select 1 from public.google_address_held(p_email, p_user) h where h.kind in ('therapist', 'login')) then 'link-email-on-another-account' end
    when p_runs is not true then 'link-email-not-run-by-google'
    when exists (select 1 from public.google_address_held(p_email, p_user)) then 'link-email-on-another-account'
  end;
  if v_reason is not null then return jsonb_build_object('ok', false, 'reason', v_reason); end if;

  update public.users set google_id = p_subject where id = p_user returning * into v_user;
  update public.clients set google_id = p_subject where id = v_client.id returning * into v_client;
  return jsonb_build_object('ok', true, 'user', to_jsonb(v_user), 'client', case when v_client.id is not null then to_jsonb(v_client) end);
end;
$$;

-- A new email, given by staff: everything set_account_email does, with its answers. In the same
-- transaction the Google id ends on every login whose sign-ins end, because it came with the old
-- address. A client row that has the login's old address, in any spelling, gets the new one: left there,
-- the old one would go on refusing its owner. Any other address on it is the client's own, and stays.
create or replace function public.change_account_email(
  p_table text, p_id uuid, p_email text, p_roles text[], p_cutoff timestamptz
) returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_done jsonb;
  v_ids  uuid[];
  v_old  text;
begin
  perform pg_advisory_xact_lock(hashtextextended('koott: account password', 0)); -- so nobody changes it after this look
  select public.google_mailbox(a.email) into v_old from (
    select id, email from public.users where p_table = 'users'
    union all select id, email from public.psychologists where p_table = 'psychologists') a where a.id = p_id;
  v_done := public.set_account_email(p_table, p_id, p_email, p_roles, p_cutoff);
  if not (v_done ->> 'ok')::boolean then return v_done; end if;
  v_ids := array(select x::uuid from jsonb_array_elements_text(v_done -> 'ids') x);
  update public.users set google_id = null where id = any (v_ids) and google_id is not null;
  update public.psychologists set google_id = null where id = any (v_ids) and google_id is not null;
  update public.clients c set google_id = null,
      email = case when public.google_mailbox(c.email) <> '' and public.google_mailbox(c.email) = v_old and u.email = lower(btrim(p_email)) then u.email else c.email end
    from public.users u where u.id = c.user_id and u.id = any (v_ids);
  return v_done;
end;
$$;

do $$
declare
  f text;
begin
  foreach f in array array[
    'google_mailbox(text)',
    'google_address_held(text, uuid)',
    'google_id_stored(text)',
    'google_new_client(text, text, text, text, text)',
    'google_connect(uuid, text, text, boolean, timestamptz)',
    'change_account_email(text, uuid, text, text[], timestamptz)'
  ] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end $$;

notify pgrst, 'reload schema';

-- Rollback (koott-b's earlier version first, then):
--   drop function if exists public.change_account_email(text, uuid, text, text[], timestamptz),
--     public.google_connect(uuid, text, text, boolean, timestamptz), public.google_new_client(text, text, text, text, text),
--     public.google_id_stored(text), public.google_address_held(text, uuid);
--   drop index if exists public.users_google_id_key, public.clients_google_id_key, public.psychologists_google_id_key,
--     public.users_google_mailbox_idx, public.clients_google_mailbox_idx, public.psychologists_google_mailbox_idx;
--   drop function if exists public.google_mailbox(text);
