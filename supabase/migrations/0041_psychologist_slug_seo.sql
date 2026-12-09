-- 0041 — each therapist's public URL slug and SEO title / description (story 15.1, SEO parity).
--
-- koott.in published every therapist at /service-page/<slug>, with a title and meta
-- description written by hand in Wix. The slugs do not always follow the name
-- (fathima-liana is Liana Sameer, dr-sangeetha-o-s-1 has Wix's "-1"), so they are stored,
-- not derived. koott-f opens a profile by slug (GET /api/public/psychologists/by-slug/:slug)
-- and uses seo_title / seo_description when set, its own "{Name} | Koott" otherwise.
--
-- Filled by scripts/live-therapists/load.js from the captured live pages
-- (data/live-therapists-2026-12-09.json); run it after this migration on each database.
--
-- A profile that is reachable by slug but not listed and not bookable uses the existing
-- is_active = false (hidden from the public list, the Home cards and the listing order),
-- with no packages. No new column for that.
--
-- RLS: psychologists already has RLS on with no policies (service role only); the API
-- reads through supabaseAdmin. Nothing changes there.
--
-- Additive and safe to re-run.

alter table public.psychologists add column if not exists slug text;
alter table public.psychologists add column if not exists seo_title text;
alter table public.psychologists add column if not exists seo_description text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'psychologists_slug_format') then
    alter table public.psychologists
      add constraint psychologists_slug_format check (slug is null or slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$');
  end if;
end $$;

create unique index if not exists psychologists_slug_key on public.psychologists (slug) where slug is not null;

comment on column public.psychologists.slug is 'Public profile URL slug (/service-page/<slug>), lower-case a-z 0-9 and single hyphens; unique when set. Kept from the live koott.in URL so old links and search results still open the profile.';
comment on column public.psychologists.seo_title is 'Page <title> for the public profile, when written by hand (copied from koott.in). Null = the frontend builds one.';
comment on column public.psychologists.seo_description is 'Meta description for the public profile, when written by hand (copied from koott.in). Null = the frontend builds one.';

notify pgrst, 'reload schema';
