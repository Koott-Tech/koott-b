#!/usr/bin/env node
/**
 * Writes scripts/live-therapists/production/0041-slug-load.sql from the captured bundle
 * (data/live-therapists-2026-12-09.json), so the production script stays in step with
 * load.js / match.js. It connects to nothing: it only reads the bundle and writes a file.
 * The user runs the SQL by hand at cut-over (see README.md here).
 *
 *   node scripts/live-therapists/production/build-sql.js            write the .sql
 *   node scripts/live-therapists/production/build-sql.js --check    exit 1 if the .sql is stale
 *   node scripts/live-therapists/production/build-sql.js --file data/live-therapists-<date>.json
 *
 * Matching is the loader's (match.js), done in SQL:
 *   1. the row that already carries the slug;
 *   2. among rows with no slug, the one whose name key equals the reference name's key
 *      (keyOf: lower case, leading "Dr" dropped, only a-z 0-9 kept); two or more = ambiguous;
 *   3. with no exact hit, the only no-slug row whose key starts the reference key or is
 *      started by it; two or more = ambiguous.
 * Rows with an @demo.koott.invalid email never match. match.js hands a row to the first
 * profile that claims it; the SQL instead flags a row claimed by two profiles as "conflict"
 * and writes neither, so the order of the bundle never decides anything in production.
 * Neeraja S Mahesh and Renima K Prema (ADD_IF_MISSING) are inserted only when nothing
 * matches them at all (not when ambiguous), exactly as load.js's newRowFor builds them.
 */
const fs = require('fs');
const path = require('path');
const { REFERENCE, ADD_IF_MISSING, keyOf } = require('../match');
const { newRowFor } = require('../load');

const ROOT = path.join(__dirname, '..', '..', '..');
const DEFAULT_FILE = path.join(ROOT, 'data', 'live-therapists-2026-12-09.json');
const OUT = path.join(__dirname, '0041-slug-load.sql');

/** Column -> SQL type for the insert (anything not listed is text). */
const TYPES = {
  area_of_expertise: 'text[]',
  languages: 'text[]',
  session_modes: 'text[]',
  individual_session_price: 'numeric',
  experience_years: 'integer',
  is_active: 'boolean',
};

/** A standard SQL string literal: single quotes doubled. Refuses NUL, which Postgres can't store. */
function lit(v) {
  if (v == null) return 'null';
  const s = String(v);
  if (s.includes('\u0000')) throw new Error('NUL character in a value');
  return `'${s.replace(/'/g, "''")}'`;
}

function typed(col, v) {
  const t = TYPES[col] || 'text';
  if (v == null) return `null::${t}`;
  if (t === 'text[]') {
    if (!Array.isArray(v)) throw new Error(`${col} should be an array`);
    return v.length ? `array[${v.map(lit).join(', ')}]::text[]` : `'{}'::text[]`;
  }
  if (t === 'boolean') {
    if (typeof v !== 'boolean') throw new Error(`${col} should be true/false`);
    return String(v);
  }
  if (t === 'numeric' || t === 'integer') {
    if (!Number.isFinite(Number(v))) throw new Error(`${col} should be a number`);
    return `${Number(v)}::${t}`;
  }
  return `${lit(v)}::text`;
}

const ident = (c) => {
  if (!/^[a-z_][a-z0-9_]*$/.test(c)) throw new Error(`bad column name ${c}`);
  return `"${c}"`;
};

/** (ord, slug, person, want_key, seo_title, seo_description, add_if_missing) rows. */
function liveRows(profiles) {
  return profiles.map((p, i) => {
    const person = REFERENCE[p.slug] || p.name;
    const want = keyOf(person);
    if (!want) throw new Error(`no name key for ${p.slug}`);
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(p.slug)) throw new Error(`slug ${p.slug} breaks psychologists_slug_format`);
    return `    (${i + 1}, ${lit(p.slug)}, ${lit(person)}, ${lit(want)}, ${lit(p.title || null)}, ${lit(p.description || null)}, ${ADD_IF_MISSING.includes(p.slug)})`;
  }).join(',\n');
}

/** Name key of a psychologists row, as match.js's keyOf(rowName(r)). */
const ROW_KEY = `regexp_replace(
        regexp_replace(
          lower(btrim(regexp_replace(coalesce(p.first_name, '') || ' ' || coalesce(p.last_name, ''), '[[:space:]]+', ' ', 'g'))),
          '^dr\\M\\.?[[:space:]-]*', ''),
        '[^a-z0-9]', '', 'g')`;

/**
 * The match, as CTEs after "live_profiles" is available (a CTE in section A, a temp table
 * in section B). Ends with "result": one row per live slug with status and row_id.
 */
const MATCH_CTES = `pool as (
    select p.id, p.slug,
      trim(coalesce(p.first_name, '') || ' ' || coalesce(p.last_name, '')) as row_name,
      ${ROW_KEY} as name_key
    from public.psychologists p
    where coalesce(p.email, '') !~* '@demo\\.koott\\.invalid$'
  ),
  by_slug as (
    select l.slug, o.id, 'slug'::text as how from live_profiles l join pool o on o.slug = l.slug
  ),
  free as (
    select * from pool where coalesce(slug, '') = ''
  ),
  name_hits as (
    select l.slug, f.id, 'name'::text as how
    from live_profiles l join free f on f.name_key = l.want_key
    where l.slug not in (select slug from by_slug)
  ),
  prefix_hits as (
    select l.slug, f.id, 'prefix'::text as how
    from live_profiles l join free f
      on f.name_key <> ''
     and (left(f.name_key, length(l.want_key)) = l.want_key or left(l.want_key, length(f.name_key)) = f.name_key)
    where l.slug not in (select slug from by_slug)
      and l.slug not in (select slug from name_hits)
  ),
  candidates as (
    select * from by_slug union all select * from name_hits union all select * from prefix_hits
  ),
  per_slug as (
    select c.slug, max(c.how) as how, count(*) as n, (array_agg(c.id))[1] as id,
      string_agg(o.row_name || ' [' || o.id::text || ']', ' | ' order by o.row_name) as candidate_rows
    from candidates c join pool o on o.id = c.id
    group by c.slug
  ),
  claimed as (
    select id, count(*) as n from per_slug where n = 1 group by id
  ),
  result as (
    select l.ord, l.slug, l.person, s.how, coalesce(s.n, 0) as candidates, s.candidate_rows,
      case
        when s.n is null then case when l.add_if_missing then 'add (insert, not bookable)' else 'none' end
        when s.n > 1 then 'ambiguous'
        when k.n > 1 then 'conflict'
        else 'match'
      end as status,
      case when s.n = 1 and k.n = 1 then s.id end as row_id
    from live_profiles l
    left join per_slug s on s.slug = l.slug
    left join claimed k on k.id = s.id
  )`;

function insertFor(p) {
  const row = newRowFor(p);
  const cols = Object.keys(row);
  return `insert into public.psychologists (${cols.map(ident).join(', ')})
select ${cols.map((c) => typed(c, row[c])).join(',\n       ')}
where exists (select 1 from match_0041 m where m.slug = ${lit(p.slug)} and m.status like 'add%')
on conflict do nothing;`;
}

const INSERT_COLUMNS = (profiles) => [...new Set(profiles
  .filter((p) => ADD_IF_MISSING.includes(p.slug))
  .flatMap((p) => Object.keys(newRowFor(p))))];

function build(bundle, sourceName) {
  const profiles = bundle.therapists;
  const live = liveRows(profiles);
  const adds = profiles.filter((p) => ADD_IF_MISSING.includes(p.slug));
  const needCols = INSERT_COLUMNS(profiles);
  return `-- GENERATED by scripts/live-therapists/production/build-sql.js from ${sourceName}.
-- Do not edit by hand: change the bundle, match.js or load.js and run the builder again.
--
-- Migration 0041 (slug, seo_title, seo_description) for PRODUCTION, run by hand at cut-over.
-- Read README.md in this folder first. Apply supabase/migrations/0041_psychologist_slug_seo.sql
-- before this file. ${profiles.length} live koott.in profiles.
--
-- SECTION A is read-only: run A0 and A1 on their own, read the result, then run SECTION B.
-- SECTION B writes, in one transaction, and is safe to run twice (the second run changes nothing).

set standard_conforming_strings = on;

-- =====================================================================================
-- SECTION A (read-only preview)
-- =====================================================================================

-- A0. Columns the script needs. Expect ZERO rows; any row is a column production lacks.
select need.column_name as missing_column
from unnest(array[${['slug', 'seo_title', 'seo_description', ...needCols].filter((c, i, a) => a.indexOf(c) === i).map(lit).join(', ')}]) as need(column_name)
where not exists (
  select 1 from information_schema.columns c
  where c.table_schema = 'public' and c.table_name = 'psychologists' and c.column_name = need.column_name
);

-- A1. What each live slug would match, and what section B would write.
--   status: match      one row, unique: B sets the empty fields listed in would_set
--           none       no row: B does nothing for this slug
--           ambiguous  2+ rows fit (see candidate_rows): B does nothing; fix by hand
--           conflict   the row also fits another slug: B writes neither; fix by hand
--           add (...)  Neeraja / Renima, no row: B inserts them, is_active = false
with live_profiles(ord, slug, person, want_key, seo_title, seo_description, add_if_missing) as (
  values
${live}
),
  ${MATCH_CTES}
select r.ord, r.slug, r.person, r.status, r.how, r.candidates, r.candidate_rows, r.row_id,
  trim(coalesce(p.first_name, '') || ' ' || coalesce(p.last_name, '')) as row_name,
  p.is_active,
  case
    when r.status = 'match' then nullif(concat_ws(', ',
      case when coalesce(p.slug, '') = '' then 'slug' end,
      case when coalesce(p.seo_title, '') = '' and l.seo_title is not null then 'seo_title' end,
      case when coalesce(p.seo_description, '') = '' and l.seo_description is not null then 'seo_description' end
    ), '')
    when r.status like 'add%' then 'new row'
  end as would_set
from result r
join live_profiles l on l.slug = r.slug
left join public.psychologists p on p.id = r.row_id
order by r.ord;

-- =====================================================================================
-- SECTION B (writes; one transaction; idempotent)
-- To rehearse without keeping anything, change the final COMMIT to ROLLBACK.
-- =====================================================================================

begin;

create temp table live_profiles (
  ord int, slug text primary key, person text, want_key text,
  seo_title text, seo_description text, add_if_missing boolean
) on commit drop;

insert into live_profiles (ord, slug, person, want_key, seo_title, seo_description, add_if_missing) values
${live};

create temp table match_0041 on commit drop as
with ${MATCH_CTES}
select ord, slug, status, row_id from result;

-- B1. slug / seo_title / seo_description, only into empty values, only on a unique match.
update public.psychologists p set
  slug = coalesce(nullif(p.slug, ''), m.slug),
  seo_title = coalesce(nullif(p.seo_title, ''), l.seo_title),
  seo_description = coalesce(nullif(p.seo_description, ''), l.seo_description)
from match_0041 m
join live_profiles l on l.slug = m.slug
where m.status = 'match'
  and p.id = m.row_id
  and (coalesce(p.slug, '') = ''
    or (coalesce(p.seo_title, '') = '' and l.seo_title is not null)
    or (coalesce(p.seo_description, '') = '' and l.seo_description is not null));

-- B2. On koott.in but not in our table: added as not listed, not bookable (is_active = false),
-- no login (user_id null), placeholder email on koott.invalid, no packages.
${adds.map(insertFor).join('\n\n')}

-- B3. Summary: every live slug, the row that now carries it, and what is filled.
select l.ord, l.slug, m.status as matched_before,
  p.id, trim(coalesce(p.first_name, '') || ' ' || coalesce(p.last_name, '')) as row_name, p.is_active,
  (p.seo_title is not null) as has_seo_title, (p.seo_description is not null) as has_seo_description,
  count(p.id) over () as slugs_on_rows, count(*) over () as live_slugs
from live_profiles l
left join match_0041 m on m.slug = l.slug
left join public.psychologists p on p.slug = l.slug
order by l.ord;

commit;
`;
}

function main() {
  const i = process.argv.indexOf('--file');
  const file = i > -1 ? path.resolve(process.argv[i + 1]) : DEFAULT_FILE;
  const sql = build(require(file), path.relative(ROOT, file));
  if (process.argv.includes('--check')) {
    const now = fs.existsSync(OUT) ? fs.readFileSync(OUT, 'utf8') : '';
    if (now !== sql) { console.error(`${path.relative(ROOT, OUT)} is stale: run build-sql.js`); process.exit(1); }
    console.log(`${path.relative(ROOT, OUT)} is up to date`);
    return;
  }
  fs.writeFileSync(OUT, sql);
  console.log(`wrote ${path.relative(ROOT, OUT)} (${sql.length} bytes)`);
}

if (require.main === module) main();

module.exports = { build, lit, typed };
