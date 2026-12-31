#!/usr/bin/env node
/**
 * Import the real Koott therapists (from the public koott.in profiles) into this
 * database, for the local stack and the demo server.
 *
 * Data: data/koott-therapists.json — name, role, experience, languages, price, the
 * profile's own words (description), approaches, concerns and package prices, as the
 * public koott.in pages show them on 2026-12-05. Photos are served by the frontend from
 * /therapists/<slug>.webp (koott-f/public/therapists).
 *
 * Rows are keyed by a placeholder email on koott.invalid (a reserved TLD, never
 * mailed), so re-running updates them in place. The DEMO PROFILE rows from
 * seedDemoTherapists.js are switched off (is_active=false), not deleted, so bookings
 * already made against them keep their therapist.
 *
 * Usage:
 *   node scripts/importKoottTherapists.js            import / update, hide demo rows
 *   node scripts/importKoottTherapists.js --remove   delete the imported rows again
 */

if (require.main === module) require('dotenv').config(); // others read the list below
const path = require('path');
if (require.main === module) require('./footer/footerData').stopOnProduction(); // never production; before any client
const { supabaseAdmin } = require('../config/supabase');

const DOMAIN = '@therapists.koott.invalid';
const DEMO_DOMAIN = '@demo.koott.invalid';
const DATA = require(path.join(__dirname, '..', 'data', 'koott-therapists.json'));

const isPsychiatrist = (t) => /psychiatr/i.test(t.designation || '');

/**
 * What each saved page of koott.in sells (data/live-therapists-*.json). Only that: a price that no page
 * shows is not made up here, because the copy review reads every price as production's.
 */
const PAGES = new Map(require(path.join(__dirname, '..', 'data', 'live-therapists-2026-12-09.json')).therapists.map((p) => [p.slug, p]));
/** The price after "Follow-Up – 1 Session: INR 999". */
function pagePrice(slug, label) {
  const line = (PAGES.get(slug)?.booking_options || []).find((l) => label.test(l));
  const price = line && /(\d[\d,]*)\s*$/.exec(line);
  return price ? Number(price[1].replace(/,/g, '')) : null;
}
/** A psychiatrist's first session is 30 minutes, the follow-up a shorter one. koott-b sells that as 15 minutes. */
const psychiatryPrices = (t) => ({
  p30: pagePrice(t.slug, /^individual\s*[–-]\s*1 session/i) ?? t.individual_session_price,
  p15: pagePrice(t.slug, /^follow-up\s*[–-]\s*1 session/i),
  three: pagePrice(t.slug, /^follow-up\s*[–-]\s*3 session/i),
});

/** The booking flow's packages, at the prices the profile lists, and none that it does not list. */
function packagesFor(id, t) {
  const p = t.packages || {};
  const row = (package_type, session_count, price, name, description) => ({ psychologist_id: id, name, description, package_type, session_count, price, is_active: true });
  const rows = isPsychiatrist(t) ? [
    row('psychiatry_15', 1, psychiatryPrices(t).p15, '15-min consultation', 'One 15-minute psychiatry consultation'),
    row('psychiatry_30', 1, psychiatryPrices(t).p30, '30-min consultation', 'One 30-minute psychiatry consultation'),
    row('psychiatry_15_package_3', 3, psychiatryPrices(t).three, '3 × 15-min consultations', '3 psychiatry consultations of 15 minutes'),
  ] : [
    row('individual', 1, t.individual_session_price, 'Individual session', 'A 50-minute one-to-one session.'),
    row('couple', 1, p.couple, 'Couple session', 'An 80-minute session for you and your partner.'),
    ...[3, 6, 9].map((n) => row(`package_${n}`, n, p[`package_${n}`], `${n}-session package`, `${n} individual sessions.`)),
    row('couple_package_3', 3, p.couple_package_3, 'Couple 3-session package', '3 couple sessions.'),
  ];
  return rows.filter((r) => r.price > 0);
}

/** A package keeps its row from run to run, because a booking points at it. One that is not sold any more is switched off. */
async function savePackages(id, t) {
  const { data: there, error } = await supabaseAdmin.from('packages').select('*').eq('psychologist_id', id);
  if (error) return error;
  const want = packagesFor(id, t);
  for (const row of want) {
    const old = there.find((r) => r.package_type === row.package_type);
    if (old && !Object.keys(newIn(old, row)).length) continue;
    const saved = old ? await supabaseAdmin.from('packages').update(row).eq('id', old.id) : await supabaseAdmin.from('packages').insert(row);
    if (saved.error) return saved.error;
  }
  const gone = there.filter((r) => r.is_active !== false && !want.some((w) => w.package_type === r.package_type)).map((r) => r.id);
  return gone.length ? (await supabaseAdmin.from('packages').update({ is_active: false }).in('id', gone)).error : null;
}

/**
 * What of `want` is not in the row yet. A column that the saved list has nothing for stays as it is: the
 * content load (new-load.js) may have filled it since. So do the ways to meet, which the list does not
 * know: `online` is only for a row without any (seedDemoProfileExtras.js, or staff, say the rest).
 */
const isNothing = (v) => v === null || v === undefined || v === '' || (Array.isArray(v) && !v.length);
const newIn = (row, want) => Object.fromEntries(Object.entries(want).filter(([k, v]) => !isNothing(v) && !(k === 'session_modes' && !isNothing(row[k])) && JSON.stringify(row[k]) !== JSON.stringify(v) && !(typeof v === 'number' && row[k] !== null && Number(row[k]) === v)));

const rowOf = (t) => ({
  first_name: t.first_name,
  last_name: t.last_name,
  // The address on koott.in, so that new-load.js finds the row by it and not by the name.
  slug: t.slug,
  email: `${t.slug}${DOMAIN}`,
  designation: t.designation,
  description: t.description,
  experience_years: t.experience_years,
  area_of_expertise: t.area_of_expertise,
  languages: t.languages,
  session_modes: ['online'],
  individual_session_price: t.individual_session_price,
  psychiatrist_15min_price: isPsychiatrist(t) ? psychiatryPrices(t).p15 : null,
  psychiatrist_30min_price: isPsychiatrist(t) ? psychiatryPrices(t).p30 : null,
  profile_picture_url: t.photo,
  // The public list and profile read the photo from cover_image_url.
  cover_image_url: t.photo,
  approaches: (t.approaches || []).join('\n') || null,
  display_order: t.display_order,
  is_active: true,
  shown_on_site: true,
});

async function main() {
  await require('./footer/footerData').stopByMark(supabaseAdmin);
  if (process.argv.includes('--remove')) {
    const { data } = await supabaseAdmin.from('psychologists').select('id').like('email', `%${DOMAIN}`);
    const ids = (data || []).map((r) => r.id);
    if (ids.length) await supabaseAdmin.from('packages').delete().in('psychologist_id', ids);
    const { error } = await supabaseAdmin.from('psychologists').delete().like('email', `%${DOMAIN}`);
    if (error) { console.error('remove failed:', error.message); process.exit(1); }
    console.log(`removed ${ids.length} imported therapist(s)`);
    process.exit(0);
  }

  let added = 0; let updated = 0; let failed = 0;
  for (const t of DATA) {
    const row = rowOf(t);
    const { data: existing, error: unread } = await supabaseAdmin.from('psychologists').select('*').eq('email', row.email).maybeSingle();
    if (unread) { console.error(`${t.slug}: ${unread.message}`); failed += 1; continue; }
    let id = existing?.id;
    if (id) {
      const set = newIn(existing, row);
      if (Object.keys(set).length) {
        const { error } = await supabaseAdmin.from('psychologists').update(set).eq('id', id);
        if (error) { console.error(`${t.slug}: ${error.message}`); failed += 1; continue; }
        updated += 1;
      }
    } else {
      const { data, error } = await supabaseAdmin.from('psychologists').insert(row).select('id').single();
      if (error) { console.error(`${t.slug}: ${error.message}`); failed += 1; continue; }
      id = data.id; added += 1;
    }
    const wrong = await savePackages(id, t);
    if (wrong) { console.error(`${t.slug} packages: ${wrong.message}`); failed += 1; }
  }

  const hide = await supabaseAdmin.from('psychologists').update({ is_active: false, shown_on_site: false }).like('email', `%${DEMO_DOMAIN}`).or('is_active.eq.true,shown_on_site.eq.true').select('id');
  console.log(`imported ${added} new, updated ${updated}; demo profiles hidden: ${hide.data?.length || 0}${failed ? `; NOT saved: ${failed}` : ''}`);
  process.exit(failed ? 1 : 0);
}

if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });

module.exports = { packagesFor, rowOf, isPsychiatrist, DATA, DOMAIN };
