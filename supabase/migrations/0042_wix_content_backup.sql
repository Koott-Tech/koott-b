-- 0042 — the koott.in blog authors, categories, post↔category links, and the extra event and
-- job fields the Wix content backup needs (story 15.2, SEO parity).
--
-- koott.in (Wix) publishes 165 posts, 86 categories, 25 author profiles
-- (/members-area/<id>/profile), 3 events and 9 jobs. scripts/wix-backup/capture.js reads
-- them from the published pages into data/wix-backup-2026-12-10/; scripts/wix-backup/load.js
-- puts them here (local and the koott-demo project only; production waits on OQ-4).
--
--   blog_authors          one row per Wix member who writes (or wrote) posts; slug is the
--                         members-area id in the live URL, kept so /members-area/<slug>/profile
--                         still opens that author's page
--   blog_categories       slug (the /blog/categories/<slug> URL), label, description as on Wix
--   blog_post_categories  which posts each category lists (blogs.categories keeps the labels,
--                         as the admin editor writes them; this is the slug-keyed link)
--   blogs.author_slug     the post's author (blog_authors.slug); author_name stays as is
--   blogs.source_url      the koott.in URL the post was backed up from (null for posts written here)
--   blogs.modified_at     "last updated" as the live page states it
--   careers.seo_title / seo_description / published_at / source_url
--                         the controller already writes the first three; the local schema lacked them
--   event_pages.starts_at / ends_at / source_url
--                         event dates as columns so lists can sort by them; the rest stays in content
--
-- RLS: on, no policies (service role only), like every table; the API reads through
-- supabaseAdmin and returns public fields only. Additive and safe to re-run. No data here.

create table if not exists public.blog_authors (
  id             uuid primary key default gen_random_uuid(),
  slug           text not null unique,
  wix_member_id  text,
  name           text not null,
  title          text,
  bio            text,
  avatar_url     text,
  source_url     text,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);

create table if not exists public.blog_categories (
  id                uuid primary key default gen_random_uuid(),
  slug              text not null unique,
  label             text not null,
  description       text,
  display_position  integer,
  wix_id            text,
  cover_image_url   text,
  seo_title         text,
  seo_description   text,
  source_url        text,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);

create table if not exists public.blog_post_categories (
  blog_id      uuid not null references public.blogs(id) on delete cascade,
  category_id  uuid not null references public.blog_categories(id) on delete cascade,
  position     integer not null default 0,
  primary key (blog_id, category_id)
);
create index if not exists blog_post_categories_category_idx on public.blog_post_categories (category_id);

alter table public.blogs add column if not exists author_slug text;
alter table public.blogs add column if not exists source_url text;
alter table public.blogs add column if not exists modified_at timestamptz;
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'blogs_author_slug_fkey') then
    alter table public.blogs add constraint blogs_author_slug_fkey
      foreign key (author_slug) references public.blog_authors(slug) on update cascade on delete set null;
  end if;
end $$;
create index if not exists blogs_author_slug_idx on public.blogs (author_slug) where author_slug is not null;

alter table public.careers add column if not exists seo_title text;
alter table public.careers add column if not exists seo_description text;
alter table public.careers add column if not exists published_at timestamptz;
alter table public.careers add column if not exists source_url text;

alter table public.event_pages add column if not exists starts_at timestamptz;
alter table public.event_pages add column if not exists ends_at timestamptz;
alter table public.event_pages add column if not exists source_url text;

do $$
declare t text;
begin
  foreach t in array array['blog_authors', 'blog_categories'] loop
    execute format(
      'drop trigger if exists trg_%1$s_updated_at on public.%1$I;
       create trigger trg_%1$s_updated_at before update on public.%1$I
       for each row execute function set_updated_at();', t);
  end loop;
end $$;

alter table public.blog_authors enable row level security;
alter table public.blog_categories enable row level security;
alter table public.blog_post_categories enable row level security;

comment on table public.blog_authors is 'Blog authors. slug = the Wix members-area id of the live /members-area/<slug>/profile URL (story 15.2). Public fields only: no email or contact data is stored.';
comment on table public.blog_categories is 'Blog categories: slug of /blog/categories/<slug>, label and description as published on koott.in (story 15.2).';
comment on table public.blog_post_categories is 'Which posts each blog category lists (slug-keyed twin of blogs.categories, which holds labels).';
comment on column public.blogs.author_slug is 'blog_authors.slug of the post''s author; null for posts written here without one.';
comment on column public.blogs.source_url is 'The koott.in URL this post was backed up from (scripts/wix-backup); null for posts written in the admin.';
comment on column public.blogs.modified_at is 'Last-updated date as the published page states it.';

notify pgrst, 'reload schema';

-- Rollback:
-- alter table public.blogs drop constraint if exists blogs_author_slug_fkey;
-- alter table public.blogs drop column if exists author_slug, drop column if exists source_url, drop column if exists modified_at;
-- alter table public.careers drop column if exists source_url;   -- seo_title / seo_description / published_at may predate this file on production
-- alter table public.event_pages drop column if exists starts_at, drop column if exists ends_at, drop column if exists source_url;
-- drop table if exists public.blog_post_categories, public.blog_categories, public.blog_authors;
