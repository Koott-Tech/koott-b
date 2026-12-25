# Live therapist slugs on production (migration 0041)

`load.js` cannot write production (by design). This folder holds the production run, which
**you** run by hand at the Wix cut-over. Nothing here connects to any database.

That is for the old production (Supabase). The new production on AWS gets the addresses, together with the
posts, events and jobs, from `scripts/wix-backup/new-load.js` (story 8.3), by the same rules, except that it
lists a `prefix` match and does not write it.

- `0041-slug-load.sql` — the script. Generated; do not edit by hand.
- `build-sql.js` — makes the script from `data/live-therapists-2026-12-09.json`, using the
  same matching rules and new-row fields as `match.js` / `load.js`.
  `node scripts/live-therapists/production/build-sql.js` rewrites it; `--check` says if it is stale
  (the test `__tests__/liveTherapistsProductionSql.test.js` fails when it is).

## Order

1. Apply `supabase/migrations/0041_psychologist_slug_seo.sql` on production.
2. **Section A** (read-only). Run **A0** on its own: it must return no rows (a row names a
   column production lacks; stop and tell us). Then run **A1** on its own: one row per live
   slug (35 on 22 Dec 2026) with
   - `status`: `match` (one row, unique), `none` (no row), `ambiguous` (2+ rows fit; see
     `candidate_rows`), `conflict` (that row also fits another slug), or
     `add (insert, not bookable)` (Neeraja S Mahesh, Renima K Prema and Madhuri Anil Pawar, when
     they are not in the table);
   - `how` (`slug` already set, exact `name`, or unique `prefix`), `row_id`, `row_name`,
     `is_active`, and `would_set` (the empty fields section B will fill).
   **Read A1 before you run B, every time.** Section B writes to whoever A1 matched, without asking.
   A `prefix` match only means one row's name begins like the live name, or the other way round, so
   it can be another person with a similar name; that person would then get this address and its
   search text. Compare `row_name` with the slug on every `prefix` row.
   Check every `match` names the right person. Anything `none` / `ambiguous` / `conflict` is
   left alone by section B; fix those by hand (or tell us) before or after.
   In the Supabase SQL editor only the last result shows, so paste A0 and A1 separately.
3. **Section B** (writes). From `begin;` to `commit;`, in one go. It sets `slug`, `seo_title`,
   `seo_description` only where empty and only on a unique `match`; inserts the three missing
   therapists as `is_active = false` (not listed, not bookable, no login, placeholder
   `@therapists.koott.invalid` email, no packages), `on conflict do nothing`; and ends with a
   summary (every live slug, the row that now carries it, `slugs_on_rows` of `live_slugs`).
   To rehearse first, change the final `commit;` to `rollback;`.
   Running it twice is safe: the second run changes nothing.
4. Run A1 again: every row should be `match` by `slug` with `would_set` empty.

## Differences from load.js (deliberate)

- Only slug and SEO text on existing rows; the loader's extra fills (experience years,
  languages) are left out of production.
- A row that fits two slugs is flagged `conflict` and neither is written (the loader gives it
  to whichever comes first). One of the people to add who is `ambiguous` is not inserted.

## When a therapist page changes on koott.in

`node scripts/wix-backup/refresh.js` updates the bundle. Then run `build-sql.js` again and commit
both: a therapist new on koott.in is added to the inserts by itself.

## How it was tested (34 slugs, 9 Dec 2026)

On a scratch database holding a copy of the **local** `psychologists` table (never demo or
production): reset to a pre-load state, A1 agreed with `match.js` on all 34 slugs (31 name,
1 prefix, 2 add) and section A wrote nothing; the whole file then gave every row the same
slug / SEO text the local loader had, kept an already-filled `seo_title`, inserted the two
therapists with the loader's exact field values; a second run changed nothing. Duplicate
names (ambiguous), demo-seed rows (ignored), a renamed row (none) and one row fitting two
slugs (conflict) were checked in rolled-back transactions. The scratch database was dropped.
