-- Koott: what will a first sign-in with Google do for the accounts there are? (parallel AWS story 4.2)
-- Supabase > production project > SQL Editor > paste all of it > Run > Export.
--
-- It reads only and changes nothing. The answer is counts with a sentence each: no name, email, phone or id.
-- It runs on production as it is today, on the new database, and as often as you like. Run it again
-- just before the switch.
--
-- The rule it speaks of: an email that Google confirms opens no account that is there already.
--   "refused"        the page says that Google sign-in did not work; nothing is changed
--   "connect first"  refused, until the client has signed in the usual way once and connected Google
--                    from inside the account. From then on Google alone opens it
-- An address is compared as koott-b does: no capitals, no blanks at the ends, and for Gmail no dots.
with every as (
  select 'login' as kind, u.id, u.id as login, case u.role when 'client' then 'client' when 'psychologist' then 'therapist' else 'staff' end as who,
    u.email as stored, u.google_id from public.users u
  union all select 'therapist', p.id, null, 'therapist', p.email, null from public.psychologists p
  union all select 'client row', c.id, c.user_id, 'client', c.email, c.google_id from public.clients c
), plain as (
  select e.*, lower(btrim(coalesce(stored, ''), E' \t\n\r\f\v' || chr(160) || chr(8203) || chr(65279))) as email from every e
), rows as (
  select p.*, case when email ~ '^[^@]+@(gmail|googlemail)[.]com$' then replace(split_part(email, '@', 1), '.', '') || '@gmail.com' else email end as mailbox from plain p
), boxes as ( -- one line for each address, with who has it
  select mailbox,
    count(*) filter (where kind = 'login') as logins,
    count(distinct email) filter (where kind = 'login') as login_spellings,
    count(*) filter (where kind = 'login' and who = 'client') as client_logins,
    count(*) filter (where kind = 'therapist') as therapists,
    count(*) filter (where kind = 'client row') as client_rows,
    count(*) filter (where kind = 'client row' and login is null) as contacts,
    count(distinct coalesce(login, id)) as accounts
  from rows where mailbox <> '' group by mailbox
), counts (place, what, how_many, first_google_sign_in) as (
  select 10, 'All: client logins', (select count(*) from rows where kind = 'login' and who = 'client'), 'For comparison.'
  union all select 11, 'All: staff logins', (select count(*) from rows where kind = 'login' and who = 'staff'), 'Refused. Staff keep their password.'
  union all select 12, 'All: therapists', (select count(*) from rows where kind = 'therapist'), 'Refused. Therapists keep their password.'
  union all select 13, 'All: client rows without a login (past contacts)', (select count(*) from rows where kind = 'client row' and login is null), 'Refused if the row has an email. The team joins the two.'

  union all select 20, 'Google ids stored: logins', (select count(*) from rows where kind = 'login' and google_id <> ''), 'A client with one gets in at once. Expected in production: 0.'
  union all select 21, 'Google ids stored: client rows', (select count(*) from rows where kind = 'client row' and google_id <> ''), 'The same, through the client row. Expected in production: 0.'
  union all select 22, 'Google ids that stand on more than one login, or on more than one client row',
    (select count(*) from (select 1 from rows where google_id <> '' group by kind, google_id having count(*) > 1) d), 'Must be 0 before the copy starts: the new database keeps a Google id on one row only.'

  union all select 30, 'Emails with capitals or blanks at the ends: client logins', (select count(*) from rows where kind = 'login' and who = 'client' and stored <> email), 'Connect first. The account is found in any spelling, so there is no second one.'
  union all select 31, 'Emails with capitals or blanks at the ends: staff logins', (select count(*) from rows where kind = 'login' and who = 'staff' and stored <> email), 'Refused. Staff keep their password.'
  union all select 32, 'Emails with capitals or blanks at the ends: therapists', (select count(*) from rows where kind = 'therapist' and stored <> email), 'Refused. Therapists keep their password.'
  union all select 33, 'Emails with capitals or blanks at the ends: client rows', (select count(*) from rows where kind = 'client row' and stored <> email), 'Found in any spelling: as the client row''s own line below says.'

  union all select 40, 'One email on two or more logins', (select count(*) from boxes where logins > 1), 'Refused, and connecting from inside too. The team decides which login stays.'
  union all select 41, 'Of these: written differently (capitals and blanks do not count, only dots in a Gmail address)', (select count(*) from boxes where logins > 1 and login_spellings > 1), 'The same.'
  union all select 42, 'One email on a therapist and a client login', (select count(*) from boxes where therapists > 0 and client_logins > 0), 'Refused, and connecting from inside too. The password opens the therapist account, as today.'
  union all select 43, 'One email on a therapist and a login of staff or a therapist', (select count(*) from boxes where therapists > 0 and logins > client_logins), 'Refused. They keep their password.'

  union all select 50, 'One email on several client rows', (select count(*) from boxes where client_rows > 1), 'Refused. If one of the rows has a login with that email, its client can connect first.'
  union all select 51, 'One email on client rows without a login, and nowhere else: one row', (select count(*) from boxes where contacts = 1 and accounts = 1), 'Refused: nothing proves that the address was typed correctly. The team joins the two.'
  union all select 52, 'One email on client rows without a login, and nowhere else: two rows or more', (select count(*) from boxes where contacts > 1 and accounts = contacts), 'Refused. The team joins them.'
  union all select 53, 'One email on a client row without a login, and on a login or a therapist too', (select count(*) from boxes where contacts > 0 and accounts > contacts), 'Refused. A client login with that email can connect first; the row stays apart until the team joins it.'
  union all select 54, 'Client rows whose login has another email, or none', (select count(*) from rows c join rows l on l.kind = 'login' and l.id = c.login where c.kind = 'client row' and c.mailbox <> '' and c.mailbox <> l.mailbox),
    'Whoever owns the address on the client row is refused. The login''s own email can connect first.'

  union all select 60, 'Logins without an email: clients', (select count(*) from rows where kind = 'login' and who = 'client' and mailbox = ''), 'A new account, because no account has the address. If they sign in by phone first, they can connect an address that nobody else has.'
  union all select 61, 'Logins without an email: staff', (select count(*) from rows where kind = 'login' and who <> 'client' and mailbox = ''), 'They have no way in with an email. Expected: 0.'

  union all select 70, 'Emails that are not gmail.com: client logins', (select count(*) from rows where kind = 'login' and who = 'client' and mailbox <> '' and mailbox not like '%@gmail.com'), 'Connect first, as with Gmail. (Google runs some of these for a company; only its answer shows which.)'
  union all select 71, 'Emails that are not gmail.com: staff logins', (select count(*) from rows where kind = 'login' and who = 'staff' and mailbox <> '' and mailbox not like '%@gmail.com'), 'Refused. Staff keep their password.'
  union all select 72, 'Emails that are not gmail.com: therapists', (select count(*) from rows where kind = 'therapist' and mailbox <> '' and mailbox not like '%@gmail.com'), 'Refused. Therapists keep their password.'

  union all select 80, 'Client logins that can connect Google from inside with their own email',
    (select count(*) from rows r join boxes b using (mailbox) where r.kind = 'login' and r.who = 'client' and b.logins = 1 and b.therapists = 0), 'Connect first; then Google alone opens their own account.'
)
select what, how_many, first_google_sign_in from counts order by place;
