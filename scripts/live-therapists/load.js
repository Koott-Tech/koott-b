#!/usr/bin/env node
/**
 * Put the captured koott.in profiles (data/live-therapists-2026-12-09.json, kept up to date by
 * scripts/wix-backup/refresh.js)
 * into the local database, or the koott-demo Supabase project. Run after migration 0068.
 *
 *  - Every profile that matches an existing psychologists row (match.js; each match is
 *    printed) gets slug, seo_title and seo_description from the live page, and is shown (shown_on_site).
 *  - Neeraja S Mahesh, Renima K Prema and any therapist whose page is new on koott.in since
 *    (match.js addIfMissing), when they are not in our table, are added as
 *    shown but not bookable: is_active = false and no packages. No login: user_id stays null and the
 *    email is a placeholder on koott.invalid (a reserved TLD, never mailed). The photo is
 *    the live Wix image URL, stored in cover_image_url / profile_picture_url as for others.
 *  - Profile details the live page states (fillsFor): only into an EMPTY value (null, '',
 *    0 or []), never over real data. On the rows this loader added (by
 *    their slug, <slug>@therapists.koott.invalid, no login): experience_years, languages,
 *    approaches, pg_college. On every other matched
 *    row: experience_years and languages only.
 *  - Idempotent: a field is written only when it differs / is empty, so a second run
 *    changes nothing.
 *
 * Targets (anything else is refused; production can never be one):
 *   local (default)  the Supabase URL in .env must be on 127.0.0.1 / localhost.
 *   --target demo    the Supabase project koott-demo only (ref pbbvlopspprdjmqsksrw), through
 *                    its pooler aws-0|1-ap-south-1.pooler.supabase.com:5432 as
 *                    postgres.<ref>, ssl, like deploy/server/db-apply.js. The database
 *                    password comes from PGPW (read it from the Keychain inside the command;
 *                    never print it). SUPABASE_REF, if set, must be the demo ref.
 *
 *   node scripts/live-therapists/load.js             apply (local)
 *   node scripts/live-therapists/load.js --dry-run   show what would change
 *   PGPW=… node scripts/live-therapists/load.js --target demo [--dry-run]
 *   node scripts/live-therapists/load.js --file data/live-therapists-<date>.json
 *
 * Prints slugs, the matched row's name and id, and counts; no emails or phone numbers.
 */
const path = require('path');
const { matchProfiles, addIfMissing, splitName, rowName } = require('./match');
const { yearsFromExperience } = require('./parse');

const DEFAULT_FILE = path.join(__dirname, '..', '..', 'data', 'live-therapists-2026-12-09.json');
const PLACEHOLDER_DOMAIN = '@therapists.koott.invalid';
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/** The one hosted database this loader may write: the koott-demo project. */
const DEMO = Object.freeze({
  project: 'koott-demo',
  ref: 'pbbvlopspprdjmqsksrw',
  hosts: ['aws-0-ap-south-1.pooler.supabase.com', 'aws-1-ap-south-1.pooler.supabase.com'],
  port: 5432,
});

/** Columns the loader reads, and the only ones it may write. */
const READ_COLUMNS = ['id', 'first_name', 'last_name', 'email', 'user_id', 'slug', 'seo_title', 'seo_description',
  'is_active', 'shown_on_site', 'experience_years', 'languages', 'approaches', 'pg_college'];
const WRITE_COLUMNS = new Set(['first_name', 'last_name', 'email', 'designation', 'description', 'area_of_expertise',
  'approaches', 'languages', 'session_modes', 'individual_session_price', 'profile_picture_url', 'cover_image_url',
  'is_active', 'shown_on_site', 'slug', 'seo_title', 'seo_description', 'experience_years', 'pg_college']);

/** Filled into an empty value only. Rows this loader added get more than real rows. */
const OWN_FILL = ['experience_years', 'languages', 'approaches', 'pg_college'];
const REAL_FILL = ['experience_years', 'languages'];

function arg(name, argv = process.argv) {
  const i = argv.indexOf(name);
  return i > -1 ? argv[i + 1] : null;
}

/** The URL config/supabase.js would use, and whether it is this machine. */
function targetOf(env = process.env) {
  const url = env.NEXT_PUBLIC_SUPABASE_URL || env.SUPABASE_URL || '';
  let host = '';
  try { host = new URL(url).hostname; } catch { /* not a URL */ }
  return { url, host, local: LOCAL_HOSTS.has(host) };
}

/**
 * Where this run writes, or why it may not. Pure.
 * @returns {{ ok: true, kind: 'local'|'demo', ... } | { ok: false, reason: string }}
 */
function resolveTarget(argv = process.argv, env = process.env) {
  const asked = argv.includes('--target') ? String(arg('--target', argv) ?? '') : 'local';
  if (asked === 'local') {
    const t = targetOf(env);
    if (!t.local) return { ok: false, reason: `Supabase URL host is "${t.host || '(none)'}", not 127.0.0.1/localhost.` };
    if (!env.SUPABASE_SERVICE_ROLE_KEY) return { ok: false, reason: 'SUPABASE_SERVICE_ROLE_KEY is not set.' };
    return { ok: true, kind: 'local', url: t.url, label: `local (${t.host})` };
  }
  if (asked === 'demo') {
    if (env.SUPABASE_REF && env.SUPABASE_REF !== DEMO.ref) {
      return { ok: false, reason: `SUPABASE_REF "${env.SUPABASE_REF}" is not the ${DEMO.project} project. Only ${DEMO.ref} can be a hosted target.` };
    }
    if (!env.PGPW) return { ok: false, reason: 'PGPW (the koott-demo database password) is not set.' };
    return {
      ok: true, kind: 'demo', ref: DEMO.ref, hosts: [...DEMO.hosts], port: DEMO.port, user: `postgres.${DEMO.ref}`,
      label: `${DEMO.project} (${DEMO.ref})`,
    };
  }
  return { ok: false, reason: `Unknown --target "${asked}". Use local (default) or demo.` };
}

/** The price a profile shows for one individual session ("Individual – 1 Session: INR 749"). */
function individualPrice(p) {
  const line = (p.booking_options || []).find((l) => /individual\s*[–-]\s*1 session/i.test(l));
  const m = line && line.match(/(\d[\d,]*)\s*$/);
  return m ? Number(m[1].replace(/,/g, '')) : p.price_low;
}

const yearsOf = (p) => (Number.isInteger(p.experience_years) ? p.experience_years : yearsFromExperience(p.experience));

/** What the live page states about the person, beyond the SEO text (empty values left out). */
function detailsOf(p) {
  const approaches = (p.approaches && p.approaches.length ? p.approaches : p.approaches_prose) || [];
  const out = {
    experience_years: yearsOf(p),
    languages: p.languages || [],
    approaches: approaches.join('\n') || null,
    pg_college: p.postgraduate || null,
  };
  return Object.fromEntries(Object.entries(out).filter(([, v]) => !isEmpty(v)));
}

/** The row for a profile that is on koott.in but not in our table. */
function newRowFor(p) {
  const { first_name, last_name } = splitName(p.name);
  return {
    first_name,
    last_name,
    email: `${p.slug}${PLACEHOLDER_DOMAIN}`,
    designation: p.designation,
    description: p.about || p.description_full,
    area_of_expertise: p.specialisations || [],
    approaches: null,
    languages: [],
    session_modes: ['online'],
    individual_session_price: individualPrice(p),
    profile_picture_url: p.photo_url,
    cover_image_url: p.photo_url,
    is_active: false,
    slug: p.slug,
    seo_title: p.title,
    seo_description: p.description,
    ...detailsOf(p),
  };
}

const isEmpty = (v) => v == null || v === '' || v === 0 || (Array.isArray(v) && !v.length);
/**
 * A row this loader added: one of addIfMissing's people, carrying exactly the email newRowFor gave
 * it (<slug>@therapists.koott.invalid) and no login. The placeholder domain alone is not
 * enough: the local seed gives every therapist such an email.
 */
const isOwnRow = (r, p) => Boolean(r) && addIfMissing({ slug: r.slug, found_by: p?.found_by })
  && String(r.email || '').toLowerCase() === `${r.slug}${PLACEHOLDER_DOMAIN}` && !r.user_id;

/** Details to fill on an existing row: only into empty values, and the wider set only on our own rows. */
function fillsFor(row, p) {
  const live = detailsOf(p);
  const keys = isOwnRow(row, p) ? OWN_FILL : REAL_FILL;
  return Object.fromEntries(keys.filter((k) => k in live && isEmpty(row[k])).map((k) => [k, live[k]]));
}

const seoOf = (p) => ({ slug: p.slug, seo_title: p.title || null, seo_description: p.description || null });
/** Whoever has a page on koott.in is shown (0068, story 2.4). */
const SHOWN = { shown_on_site: true };
const changed = (row, want) => Object.fromEntries(Object.entries(want).filter(([k, v]) => row[k] !== v));

/** Only known columns reach SQL (they are interpolated as identifiers). */
function checkColumns(obj) {
  const bad = Object.keys(obj).filter((k) => !WRITE_COLUMNS.has(k));
  if (bad.length) throw new Error(`refusing to write unknown column(s): ${bad.join(', ')}`);
}

/** The local database, through supabase-js (service role). */
function localDb(target) {
  const { createClient } = require('@supabase/supabase-js');
  const db = createClient(target.url, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
  return {
    async read() {
      const { data, error } = await db.from('psychologists').select(READ_COLUMNS.join(', '));
      if (error) throw new Error(`read failed: ${error.message}`);
      return data;
    },
    async update(id, diff) {
      checkColumns(diff);
      const { error } = await db.from('psychologists').update(diff).eq('id', id);
      if (error) throw new Error(error.message);
    },
    async insert(row) {
      checkColumns(row);
      const { data, error } = await db.from('psychologists').insert(row).select('id').single();
      if (error) throw new Error(error.message);
      return data.id;
    },
    async begin() {}, async commit() {}, async rollback() {}, async end() {},
  };
}

/** The koott-demo database, through its Supabase pooler (as deploy/server/db-apply.js). */
async function demoDb(target) {
  const { Client } = require('pg');
  let client = null;
  for (const host of target.hosts) {
    const c = new Client({
      host, port: target.port, user: target.user, password: process.env.PGPW, database: 'postgres',
      ssl: { rejectUnauthorized: false }, connectionTimeoutMillis: 10000,
    });
    try { await c.connect(); client = c; break; } catch (e) { console.log(`${host}: ${e.message}`); }
  }
  if (!client) throw new Error('could not reach the koott-demo pooler');
  const set = (obj, from = 1) => Object.keys(obj).map((k, i) => `"${k}" = $${i + from}`).join(', ');
  return {
    async read() {
      const { rows } = await client.query(`select ${READ_COLUMNS.map((c) => `"${c}"`).join(', ')} from public.psychologists`);
      return rows;
    },
    async update(id, diff) {
      checkColumns(diff);
      const vals = Object.values(diff);
      await client.query(`update public.psychologists set ${set(diff)} where id = $${vals.length + 1}`, [...vals, id]);
    },
    async insert(row) {
      checkColumns(row);
      const cols = Object.keys(row);
      const { rows } = await client.query(
        `insert into public.psychologists (${cols.map((c) => `"${c}"`).join(', ')}) values (${cols.map((_, i) => `$${i + 1}`).join(', ')}) returning id`,
        Object.values(row),
      );
      return rows[0].id;
    },
    begin: () => client.query('begin'),
    commit: () => client.query('commit'),
    rollback: () => client.query('rollback'),
    end: () => client.end(),
  };
}

async function main() {
  require('dotenv').config();
  const target = resolveTarget();
  if (!target.ok) {
    console.error(`Refusing to run: ${target.reason} Nothing done.`);
    process.exit(2);
  }
  const dry = process.argv.includes('--dry-run');
  const bundle = require(path.resolve(arg('--file') || DEFAULT_FILE));
  const profiles = bundle.therapists;
  console.log(`target: ${target.label}${dry ? ' [dry run]' : ''}`);

  const db = target.kind === 'demo' ? await demoDb(target) : localDb(target);
  const rows = await db.read();

  const matches = matchProfiles(profiles, rows);
  let updated = 0; let unchanged = 0; let added = 0; const notLoaded = []; let failed = false;

  if (!dry) await db.begin();
  try {
    for (const m of matches) {
      const p = profiles.find((x) => x.slug === m.slug);
      if (m.row) {
        const diff = { ...changed(m.row, { ...seoOf(p), ...SHOWN }), ...fillsFor(m.row, p) };
        const label = `${m.slug.padEnd(26)} -> ${rowName(m.row)} [${m.row.id}] (${m.how}${isOwnRow(m.row, p) ? ', added by loader' : ''})`;
        if (!Object.keys(diff).length) { unchanged += 1; console.log(`  same     ${label}`); continue; }
        console.log(`  ${dry ? 'would set' : 'set'}  ${label}: ${Object.keys(diff).join(', ')}`);
        if (!dry) await db.update(m.row.id, diff);
        updated += 1;
      } else if (addIfMissing(p)) {
        const row = { ...newRowFor(p), ...SHOWN };
        console.log(`  ${dry ? 'would add' : 'add'}  ${m.slug.padEnd(26)} (not bookable): ${Object.keys(detailsOf(p)).join(', ') || 'no extra details'}`);
        if (!dry) console.log(`           -> ${await db.insert(row)}`);
        added += 1;
      } else {
        notLoaded.push(m.slug);
        console.log(`  none     ${m.slug}: no matching row, not loaded`);
      }
    }
    if (!dry) await db.commit();
  } catch (e) {
    failed = true;
    console.error(`stopped: ${e.message}${dry ? '' : ' (rolled back on demo; local writes before this point stay)'}`);
    if (!dry) await db.rollback().catch(() => {});
  } finally {
    await db.end();
  }

  const unslugged = rows.filter((r) => r.is_active && !r.slug && !matches.some((m) => m.row?.id === r.id)).length;
  console.log(`\n${dry ? '[dry run] ' : ''}${profiles.length} profile(s): ${updated} updated, ${unchanged} unchanged, ${added} added, ${notLoaded.length} not loaded${notLoaded.length ? ` (${notLoaded.join(', ')})` : ''}`);
  console.log(`listed rows with no live koott.in page (slug stays empty): ${unslugged}`);
  if (failed) process.exitCode = 1;
}

if (require.main === module) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}

module.exports = {
  targetOf, resolveTarget, newRowFor, individualPrice, seoOf, changed, detailsOf, fillsFor, isOwnRow, isEmpty, DEMO,
};
