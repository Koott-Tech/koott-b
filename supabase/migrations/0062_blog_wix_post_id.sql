-- The Wix id of each blog post that comes from koott.in (story 8.2, parallel AWS).
--
--   blogs.wix_post_id   24 hex characters: the `guid` of the post in the live /blog-feed.xml. Feed
--                       readers tell posts apart by it, so with another one old posts would show as
--                       new. Filled by scripts/wix-backup/load.js; null for a post written here.
--
-- Additions only: no row changes. Production has no `blogs` table, so no copied row meets this.
-- No policy or grant: RLS on blogs and its table rights cover the new column. Plain Postgres.
-- Safe to re-run.

alter table public.blogs add column if not exists wix_post_id text;
create unique index if not exists blogs_wix_post_id_key on public.blogs (wix_post_id) where wix_post_id is not null;

comment on column public.blogs.wix_post_id is
  'Wix''s id of a post from koott.in, its guid in the blog feed (story 8.2); null = written here.';

-- Rollback:
--   drop index if exists public.blogs_wix_post_id_key;
--   alter table public.blogs drop column if exists wix_post_id;
