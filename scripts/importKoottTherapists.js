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

require('dotenv').config();
const path = require('path');
require('./footer/footerData').stopOnProduction(); // never production; before any client
const { supabaseAdmin } = require('../config/supabase');

const DOMAIN = '@therapists.koott.invalid';
const DEMO_DOMAIN = '@demo.koott.invalid';
const DATA = require(path.join(__dirname, '..', 'data', 'koott-therapists.json'));

const isPsychiatrist = (t) => /psychiatr/i.test(t.designation || '');

/** The booking flow's packages, at the prices the profile lists where it lists them. */
function packagesFor(id, t) {
  const base = t.individual_session_price;
  const p = t.packages || {};
  if (isPsychiatrist(t)) {
    const p15 = base;
    const p30 = Math.round(base * 1.75 / 50) * 50 - 1;
    return [
      { psychologist_id: id, name: '15-min consultation', description: 'One 15-minute psychiatry consultation', package_type: 'psychiatry_15', session_count: 1, price: p15, is_active: true },
      { psychologist_id: id, name: '30-min consultation', description: 'One 30-minute psychiatry consultation', package_type: 'psychiatry_30', session_count: 1, price: p30, is_active: true },
    ];
  }
  const couple = p.couple || Math.round(base * 1.7 / 50) * 50 - 1;
  const rows = [
    { psychologist_id: id, name: 'Individual session', description: 'A 50-minute one-to-one session.', package_type: 'individual', session_count: 1, price: base, is_active: true },
    { psychologist_id: id, name: 'Couple session', description: 'An 80-minute session for you and your partner.', package_type: 'couple', session_count: 1, price: couple, is_active: true },
  ];
  [3, 6, 9].forEach((n, i) => {
    const off = [0.10, 0.15, 0.20][i];
    rows.push({ psychologist_id: id, name: `${n}-session package`, description: `${n} individual sessions.`, package_type: `package_${n}`, session_count: n, price: p[`package_${n}`] || Math.round(base * n * (1 - off) / 50) * 50 - 1, is_active: true });
  });
  rows.push({ psychologist_id: id, name: 'Couple 3-session package', description: '3 couple sessions.', package_type: 'couple_package_3', session_count: 3, price: p.couple_package_3 || Math.round(couple * 3 * 0.9 / 50) * 50 - 1, is_active: true });
  return rows;
}

const rowOf = (t) => ({
  first_name: t.first_name,
  last_name: t.last_name,
  email: `${t.slug}${DOMAIN}`,
  designation: t.designation,
  description: t.description,
  experience_years: t.experience_years,
  area_of_expertise: t.area_of_expertise,
  languages: t.languages,
  session_modes: ['online'],
  individual_session_price: t.individual_session_price,
  psychiatrist_15min_price: isPsychiatrist(t) ? t.individual_session_price : null,
  profile_picture_url: t.photo,
  // The public list and profile read the photo from cover_image_url.
  cover_image_url: t.photo,
  approaches: (t.approaches || []).join('\n') || null,
  display_order: t.display_order,
  is_active: true,
  shown_on_site: true,
});

(async () => {
  if (process.argv.includes('--remove')) {
    const { data } = await supabaseAdmin.from('psychologists').select('id').like('email', `%${DOMAIN}`);
    const ids = (data || []).map((r) => r.id);
    if (ids.length) await supabaseAdmin.from('packages').delete().in('psychologist_id', ids);
    const { error } = await supabaseAdmin.from('psychologists').delete().like('email', `%${DOMAIN}`);
    if (error) { console.error('remove failed:', error.message); process.exit(1); }
    console.log(`removed ${ids.length} imported therapist(s)`);
    process.exit(0);
  }

  let added = 0; let updated = 0;
  for (const t of DATA) {
    const row = rowOf(t);
    const { data: existing } = await supabaseAdmin.from('psychologists').select('id').eq('email', row.email).maybeSingle();
    let id = existing?.id;
    if (id) {
      const { error } = await supabaseAdmin.from('psychologists').update(row).eq('id', id);
      if (error) { console.error(`${t.slug}: ${error.message}`); continue; }
      updated += 1;
    } else {
      const { data, error } = await supabaseAdmin.from('psychologists').insert(row).select('id').single();
      if (error) { console.error(`${t.slug}: ${error.message}`); continue; }
      id = data.id; added += 1;
    }
    await supabaseAdmin.from('packages').delete().eq('psychologist_id', id);
    const pk = await supabaseAdmin.from('packages').insert(packagesFor(id, t));
    if (pk.error) console.warn(`${t.slug} packages: ${pk.error.message}`);
  }

  const hide = await supabaseAdmin.from('psychologists').update({ is_active: false, shown_on_site: false }).like('email', `%${DEMO_DOMAIN}`).select('id');
  console.log(`imported ${added} new, updated ${updated}; demo profiles hidden: ${hide.data?.length || 0}`);
  process.exit(0);
})();
