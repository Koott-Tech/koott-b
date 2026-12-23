-- Who is shown on koott.in, apart from who may sign in (story 2.4).
--
-- psychologists.is_active goes on deciding who may sign in and be booked. shown_on_site alone
-- decides who is in the public answers: the list, a therapist's page, prices, order and booking
-- choice (utils/shownOnSite.js). It is false until someone says otherwise, so a therapist copied
-- from the old system, or added by staff, is hidden until marked.
--
-- True for the people who have a page on koott.in, matched by that page's address: the public
-- addresses saved in data/live-therapists-2026-12-09.json. Three of them are switched off
-- (is_active false) and still have a page. Rows copied later have no address yet and are marked
-- by scripts/shown-therapists.js, which also compares the marks with the live addresses.
--
-- Apply before the code that reads it. Safe to run again: only adds, and marks nobody a second time.

do $$
begin
  if exists (select 1 from information_schema.columns
              where table_schema = 'public' and table_name = 'psychologists' and column_name = 'shown_on_site') then
    return;
  end if;
  alter table public.psychologists add column shown_on_site boolean not null default false;
  update public.psychologists set shown_on_site = true where slug in (
    'adheeba-beevi-bk', 'akash-mohan', 'aswathy-sampath', 'athulya-o', 'ayisha-nejili',
    'dr-aswathi-usha-raman', 'dr-aswathy-balan', 'dr-athullya-nair', 'dr-gayathri-vijayalakshmi',
    'dr-sangeetha-o-s-1', 'dr-thaniya-k-leela', 'fathima-hiba', 'fathima-liana', 'irene-mariam',
    'jalita-james', 'jerin-abraham-k', 'madhuri-anil-pawar', 'midhun-ramesh', 'neeraja-s-mahesh',
    'nikita-elizabeth-roy', 'nisha-p-joy', 'pameela-ajithkumar', 'prijitha', 'r-arun', 'ranina-najeeb',
    'renima-k-prema-1', 'shuhaima-katti', 'sonu-joseph', 'soumyata-pc', 'sreelakshmi-n', 'sreerag-babu',
    'swathi-t-o', 'thejaswini-m-r', 'thresiamma-g', 'zuhana-r-iqbal'
  );
end $$;

comment on column public.psychologists.shown_on_site is
  'Shown on koott.in: in every public answer when true, in none when false. Not about sign-in (is_active).';

notify pgrst, 'reload schema';
