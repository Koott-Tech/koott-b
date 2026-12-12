-- 0050 — the blog, careers and event data the 12 Dec pages read (story 6.4, requirement 1;
-- R6; decisions W4, Q22 and Q25 2026-12-13).
--
--   blogs.verified_by_slug        the post's reviewer ("Verified by"): a blog_authors.slug;
--                                 null = none. Served on GET /api/blogs/slug/:slug in the
--                                 author's shape.
--   blogs.is_editors_pick         marketing's "Editor's pick" flag; false for every post today
--   blogs.key_points              the article's "Key points", one string each; '{}' = none
--   blog_topics                   the five topics the blog hub shows (Q22), in Figma's order.
--                                 A layer over the Wix categories, not a field on each post.
--   blog_categories.topic_slug    the topic a category belongs to (blog_topics.slug); null = none
--   careers.team                  the job's team chip: clinical | care | builders; null = none
--   event_pages.cancelled_at      when staff cancelled the event; null = not cancelled
--   event_registrations.user_id   the signed-in user who registered (W4); null for the
--                                 phone-keyed rows POST /api/events/workshop-register writes
--   event_registrations.cancelled_at  when that user cancelled; null = open
--                                 One open registration per user and event (partial unique
--                                 index below).
--
-- The topic seed (requirement 3): each category whose label or slug names a topic's subject
-- gets that topic, the first match in Figma's order; every other category keeps null. The
-- keywords are the regular expressions in section 3; the local result (86 Wix categories) is
-- listed in the story's Status for the copy review. Marketing changes a category's topic on
-- PUT /api/blogs/admin/categories/:slug. Only rows still null are set, so a second run (or a
-- run after staff edits) changes nothing.
--
-- No other existing row's value changes: every new column is nullable or has a default.
-- blog_topics has RLS on with no policies, revoked from anon and authenticated (service role
-- only, 0046's rule). Stock Postgres only, no trigger, no function. Safe to re-run: columns,
-- the table, constraints and indexes are added only if missing, the seed rows only where
-- their slug is missing. Applied to the local database only (scripts/migrate.js, host
-- 127.0.0.1); demo and production are rows in _bmad-output/pending-migrations.md.

-- --------------------------------------------------------------------------
-- 1. Articles: Verified by, Editor's pick, Key points
-- --------------------------------------------------------------------------
alter table public.blogs add column if not exists verified_by_slug text;
alter table public.blogs add column if not exists is_editors_pick boolean not null default false;
alter table public.blogs add column if not exists key_points text[] not null default '{}';

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'blogs_verified_by_slug_fkey') then
    alter table public.blogs add constraint blogs_verified_by_slug_fkey
      foreign key (verified_by_slug) references public.blog_authors(slug) on update cascade on delete set null;
  end if;
end $$;
create index if not exists blogs_editors_pick_idx on public.blogs (published_at desc) where is_editors_pick;

comment on column public.blogs.verified_by_slug is
  'blog_authors.slug of the post''s reviewer, "Verified by" (story 6.4); null = none.';
comment on column public.blogs.is_editors_pick is
  'Editor''s pick, set by marketing (story 6.4); GET /api/blogs?editors_pick=true lists these.';
comment on column public.blogs.key_points is
  'The article''s Key points, one string each, at most 8 (story 6.4); empty = none.';

-- --------------------------------------------------------------------------
-- 2. Blog topics over the categories (Q22)
-- --------------------------------------------------------------------------
create table if not exists public.blog_topics (
  id          uuid primary key default gen_random_uuid(),
  slug        text not null unique check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  label       text not null,
  sort_order  integer not null default 0,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

alter table public.blog_topics enable row level security;
revoke all on table public.blog_topics from anon, authenticated;

comment on table public.blog_topics is
  'The blog hub''s five topics (story 6.4, Q22), a layer over blog_categories.topic_slug. Service role only.';

insert into public.blog_topics (slug, label, sort_order) values
  ('anxiety-and-stress',  'Anxiety and stress',  10),
  ('depression-and-mood', 'Depression and mood', 20),
  ('ocd',                 'OCD',                 30),
  ('relationships',       'Relationships',       40),
  ('self-checks',         'Self-checks',         50)
on conflict (slug) do nothing;

alter table public.blog_categories add column if not exists topic_slug text;
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'blog_categories_topic_slug_fkey') then
    alter table public.blog_categories add constraint blog_categories_topic_slug_fkey
      foreign key (topic_slug) references public.blog_topics(slug) on update cascade on delete set null;
  end if;
end $$;
create index if not exists blog_categories_topic_slug_idx on public.blog_categories (topic_slug) where topic_slug is not null;

comment on column public.blog_categories.topic_slug is
  'blog_topics.slug this category belongs to (story 6.4); null = none. Seeded by keyword, changed by marketing.';

-- --------------------------------------------------------------------------
-- 3. The topic seed: keywords on each category's label or slug, first match in Figma's order
-- --------------------------------------------------------------------------
with keywords(topic_slug, pattern, rank) as (values
  ('anxiety-and-stress',  'anxiety|nxiety|stress|burnout|overthinking|panic', 1),
  ('depression-and-mood', 'depress|mood|bipolar',                             2),
  ('ocd',                 '(^|[^a-z])ocd([^a-z]|$)|obsess|compuls',           3),
  ('relationships',       'relationship|couple|marital|breakup|boundary',     4),
  ('self-checks',         'self-assessment|self-check|assessment|quiz|screening', 5)
),
firsts as (
  select distinct on (c.id) c.id, k.topic_slug
  from public.blog_categories c
  join keywords k on (lower(c.label) ~ k.pattern or lower(c.slug) ~ k.pattern)
  where c.topic_slug is null
  order by c.id, k.rank
)
update public.blog_categories c
   set topic_slug = f.topic_slug
  from firsts f
 where c.id = f.id
   and c.topic_slug is null;

-- --------------------------------------------------------------------------
-- 4. Jobs: team
-- --------------------------------------------------------------------------
alter table public.careers add column if not exists team text
  check (team is null or team in ('clinical', 'care', 'builders'));

comment on column public.careers.team is
  'The job''s team chip (story 6.4, W4): clinical | care | builders; null = none.';

-- --------------------------------------------------------------------------
-- 5. Events: cancelled; registrations tied to the signed-in user (W4)
-- --------------------------------------------------------------------------
alter table public.event_pages add column if not exists cancelled_at timestamptz;

comment on column public.event_pages.cancelled_at is
  'When staff cancelled the event (story 6.4); null = not cancelled. Registration refuses a cancelled event.';

alter table public.event_registrations add column if not exists user_id uuid;
alter table public.event_registrations add column if not exists cancelled_at timestamptz;
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'event_registrations_user_id_fkey') then
    alter table public.event_registrations add constraint event_registrations_user_id_fkey
      foreign key (user_id) references public.users(id) on delete set null;
  end if;
end $$;
create unique index if not exists event_registrations_open_user_idx
  on public.event_registrations (event_slug, user_id)
  where user_id is not null and cancelled_at is null;
create index if not exists event_registrations_user_idx
  on public.event_registrations (user_id) where user_id is not null;

comment on column public.event_registrations.user_id is
  'The signed-in user who registered on /api/events/:slug/registration (story 6.4); null for the phone-keyed workshop rows.';
comment on column public.event_registrations.cancelled_at is
  'When the user cancelled their registration (story 6.4); null = open.';

notify pgrst, 'reload schema';

-- Rollback:
-- drop index if exists public.event_registrations_user_idx, public.event_registrations_open_user_idx;
-- alter table public.event_registrations drop constraint if exists event_registrations_user_id_fkey;
-- alter table public.event_registrations drop column if exists user_id, drop column if exists cancelled_at;
-- alter table public.event_pages drop column if exists cancelled_at;
-- alter table public.careers drop column if exists team;
-- alter table public.blog_categories drop constraint if exists blog_categories_topic_slug_fkey;
-- drop index if exists public.blog_categories_topic_slug_idx;
-- alter table public.blog_categories drop column if exists topic_slug;
-- drop table if exists public.blog_topics;
-- alter table public.blogs drop constraint if exists blogs_verified_by_slug_fkey;
-- drop index if exists public.blogs_editors_pick_idx;
-- alter table public.blogs drop column if exists verified_by_slug, drop column if exists is_editors_pick, drop column if exists key_points;
