#!/usr/bin/env node
/**
 * Put the captured koott.in profiles (capture.js -> data/live-therapists-2026-12-09.json)
 * into the LOCAL database. Run after migration 0041.
 *
 *  - Every profile that matches an existing psychologists row (match.js; each match is
 *    printed) gets slug, seo_title and seo_description from the live page. Nothing else on
 *    that row is touched.
 *  - Neeraja S Mahesh and Renima K Prema, on koott.in but not in our table, are added as
 *    not listed and not bookable: is_active = false (kept out of the public list, the Home
 *    cards and the listing order) and no packages. Their profile opens by slug only
 *    (GET /api/public/psychologists/by-slug/:slug). No login: user_id stays null and the
 *    email is a placeholder on koott.invalid (a reserved TLD, never mailed). The photo is
 *    the live Wix image URL, stored in cover_image_url / profile_picture_url as for others.
 *  - Idempotent: a field is written only when it differs, so a second run changes nothing.
 *
 * Refuses to run unless the Supabase URL is on 127.0.0.1 / localhost. --target demo is
 * reserved for a later, explicitly approved demo run and is not built.
 *
 *   node scripts/live-therapists/load.js             apply
 *   node scripts/live-therapists/load.js --dry-run   show what would change
 *   node scripts/live-therapists/load.js --file data/live-therapists-<date>.json
 *
 * Prints slugs, the matched row's name and id, and counts; no emails or phone numbers.
 */
const path = require('path');
const { createClient } = require('@supabase/supabase-js');
const { matchProfiles, ADD_IF_MISSING, splitName, rowName } = require('./match');

const DEFAULT_FILE = path.join(__dirname, '..', '..', 'data', 'live-therapists-2026-12-09.json');
const PLACEHOLDER_DOMAIN = '@therapists.koott.invalid';
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function arg(name) {
  const i = process.argv.indexOf(name);
  return i > -1 ? process.argv[i + 1] : null;
}

/** The URL config/supabase.js would use, and whether it is this machine. */
function targetOf(env = process.env) {
  const url = env.NEXT_PUBLIC_SUPABASE_URL || env.SUPABASE_URL || '';
  let host = '';
  try { host = new URL(url).hostname; } catch { /* not a URL */ }
  return { url, host, local: LOCAL_HOSTS.has(host) };
}

/** The price a profile shows for one individual session ("Individual – 1 Session: INR 749"). */
function individualPrice(p) {
  const line = (p.booking_options || []).find((l) => /individual\s*[–-]\s*1 session/i.test(l));
  const m = line && line.match(/(\d[\d,]*)\s*$/);
  return m ? Number(m[1].replace(/,/g, '')) : p.price_low;
}

const yearsOf = (p) => {
  const m = String(p.experience || '').match(/(\d+)/);
  return m ? Number(m[1]) : null;
};

/** The row for a profile that is on koott.in but not in our table. */
function newRowFor(p) {
  const { first_name, last_name } = splitName(p.name);
  const row = {
    first_name,
    last_name,
    email: `${p.slug}${PLACEHOLDER_DOMAIN}`,
    designation: p.designation,
    description: p.about || p.description_full,
    area_of_expertise: p.specialisations || [],
    approaches: (p.approaches || []).join('\n') || null,
    languages: p.languages || [],
    session_modes: ['online'],
    individual_session_price: individualPrice(p),
    profile_picture_url: p.photo_url,
    cover_image_url: p.photo_url,
    is_active: false,
    slug: p.slug,
    seo_title: p.title,
    seo_description: p.description,
  };
  const years = yearsOf(p);
  if (years != null) row.experience_years = years;
  return row;
}

const seoOf = (p) => ({ slug: p.slug, seo_title: p.title || null, seo_description: p.description || null });
const changed = (row, want) => Object.fromEntries(Object.entries(want).filter(([k, v]) => row[k] !== v));

async function main() {
  require('dotenv').config();
  const target = targetOf();
  if (arg('--target') === 'demo') {
    console.error('The demo run is not built yet: it needs the user\'s yes first. Nothing done.');
    process.exit(2);
  }
  if (!target.local) {
    console.error(`Refusing to run: Supabase URL host is "${target.host || '(none)'}", not 127.0.0.1/localhost. This loader is for the local database only.`);
    process.exit(2);
  }
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) { console.error('SUPABASE_SERVICE_ROLE_KEY is not set.'); process.exit(2); }
  const db = createClient(target.url, key, { auth: { persistSession: false } });
  const dry = process.argv.includes('--dry-run');
  const bundle = require(path.resolve(arg('--file') || DEFAULT_FILE));
  const profiles = bundle.therapists;

  const { data: rows, error } = await db.from('psychologists').select('id, first_name, last_name, email, slug, seo_title, seo_description, is_active');
  if (error) { console.error(`read failed: ${error.message}`); process.exit(1); }

  const matches = matchProfiles(profiles, rows);
  let updated = 0; let unchanged = 0; let added = 0; const notLoaded = [];

  for (const m of matches) {
    const p = profiles.find((x) => x.slug === m.slug);
    if (m.row) {
      const diff = changed(m.row, seoOf(p));
      const label = `${m.slug.padEnd(26)} -> ${rowName(m.row)} [${m.row.id}] (${m.how})`;
      if (!Object.keys(diff).length) { unchanged += 1; console.log(`  same     ${label}`); continue; }
      console.log(`  ${dry ? 'would set' : 'set'}  ${label}: ${Object.keys(diff).join(', ')}`);
      if (!dry) {
        const { error: e } = await db.from('psychologists').update(diff).eq('id', m.row.id);
        if (e) { console.error(`  ${m.slug}: ${e.message}`); process.exitCode = 1; continue; }
      }
      updated += 1;
    } else if (ADD_IF_MISSING.includes(m.slug)) {
      console.log(`  ${dry ? 'would add' : 'add'}  ${m.slug.padEnd(26)} (not listed, not bookable)`);
      if (!dry) {
        const { data, error: e } = await db.from('psychologists').insert(newRowFor(p)).select('id').single();
        if (e) { console.error(`  ${m.slug}: ${e.message}`); process.exitCode = 1; continue; }
        console.log(`           -> ${data.id}`);
      }
      added += 1;
    } else {
      notLoaded.push(m.slug);
      console.log(`  none     ${m.slug}: no matching row, not loaded`);
    }
  }

  const unslugged = rows.filter((r) => r.is_active && !r.slug && !matches.some((m) => m.row?.id === r.id)).length;
  console.log(`\n${dry ? '[dry run] ' : ''}${profiles.length} profile(s): ${updated} updated, ${unchanged} unchanged, ${added} added, ${notLoaded.length} not loaded${notLoaded.length ? ` (${notLoaded.join(', ')})` : ''}`);
  console.log(`listed rows with no live koott.in page (slug stays empty): ${unslugged}`);
}

if (require.main === module) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}

module.exports = { targetOf, newRowFor, individualPrice, seoOf, changed };
