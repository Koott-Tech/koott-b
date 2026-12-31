#!/usr/bin/env node
/**
 * What a therapist's card, profile and booking still lack after the import and the content load, for the
 * local stack and the beta (the user, 31 December 2026: fuller demo data). Runs before
 * seedDemoTherapistData.js, which reads the languages and the listed therapists.
 *
 *   languages          the saved page's, else Malayalam and English
 *   experience_years   the saved page's, else 2 to 5, by the id (made up)
 *   qualifications     role and degrees for the listing's filter, as the job title says; a psychiatrist's
 *                      are MBBS and MD, as seedDemoTherapistData.js writes their education
 *   price and plans    the single session, couple and 3/6/9 plans of the saved page (data/), where a
 *                      bookable therapist has none of that kind. No price is made up
 *   bookable           somebody of the demo's first places (derive.js DEMO_ORDER) whose page is shown but
 *                      who cannot be booked and never had a price here is switched on, with the prices of
 *                      the page. Somebody staff switched off again has plans, and stays off
 *
 * Only empty fields are filled, so staff edits stay and a second run changes nothing. Session modes and
 * the address in Calicut come from seedDemoProfileExtras.js, voice intros only from real recordings.
 *
 * DEMO content for real people: never production, which is refused wherever it is named, and by what the
 * database says of itself.
 *
 *   node scripts/seedDemoGaps.js            fill what is empty
 *   node scripts/seedDemoGaps.js --dry-run  print what would change, write nothing
 */
if (require.main === module) require('dotenv').config({ quiet: true });
const { productionRefusal } = require('./footer/footerData');
const D = require('./demo-therapist-data/derive');
const { livePages } = require('./seedDemoProfileExtras');

const COLUMNS = 'id, first_name, last_name, email, slug, designation, is_active, shown_on_site, display_order, languages, experience_years, qualifications, individual_session_price';
const blank = (v) => v === null || v === undefined || v === '' || v === 0 || (Array.isArray(v) && !v.length);
const amount = (text) => (text ? Number(text.replace(/,/g, '')) : null);

/** The prices a psychologist's saved page shows, in the shape of data/koott-therapists.json. */
function pagePrices(page) {
  const lines = page?.booking_options || [];
  const after = (label) => amount(/(\d[\d,]*)\s*$/.exec(lines.find((l) => label.test(l)) || '')?.[1]);
  const plans = lines.find((l) => /^packages:/i.test(l)) || '';
  const plan = (n) => amount(new RegExp(`(?:^|\\D)${n} sessions\\s*[–-]\\s*(?:INR\\s*)?(\\d[\\d,]*)`, 'i').exec(plans)?.[1]);
  return {
    individual_session_price: after(/^individual\s*[–-]\s*1 session/i),
    packages: { couple: after(/^couple session/i), package_3: plan(3), package_6: plan(6), package_9: plan(9), couple_package_3: after(/^couple 3-session/i) },
  };
}

function qualificationsFor(row) {
  const title = String(row.designation || '');
  if (D.isPsychiatrist(row)) return { roles: ['Psychiatrist'], degrees: ['MBBS', 'MD'] };
  const roles = [[/consultant\s+psycholog/i, 'Consultant Psychologist'], [/clinical\s+psycholog/i, 'Clinical Psychologist'], [/couples?\s+(therap|counsel)/i, 'Couples Therapist'], [/\bchild/i, 'Child Psychologist'], [/counsel+or/i, 'Counsellor']]
    .filter(([re]) => re.test(title)).map(([, role]) => role);
  const degrees = [[/m\.?\s?phil\b/i, 'M.Phil'], [/\bph\.?\s?d\b/i, 'PhD']].filter(([re]) => re.test(title)).map(([, degree]) => degree);
  return { roles: roles.length ? roles : ['Psychologist'], degrees };
}

/** The empty fields of one row. Pure. */
function gapsFor(row, page = null) {
  const out = {};
  if (blank(row.languages)) out.languages = page?.languages?.length ? page.languages : ['Malayalam', 'English'];
  if (blank(row.experience_years)) out.experience_years = page?.experience_years || 2 + (D.hash(row.id, 'years') % 4);
  if (blank(row.qualifications)) out.qualifications = qualificationsFor(row);
  const price = pagePrices(page).individual_session_price;
  if (blank(row.individual_session_price) && price) out.individual_session_price = price;
  return out;
}

/** The ids of the demo's first places that are shown, not bookable, and never had a plan here. Pure. */
function toSwitchOn(rows, withPlans, pages, order = D.DEMO_ORDER) {
  const open = D.priorityPlan(rows, order).filter((p) => !p.id).map((p) => p.target);
  const waiting = rows.filter((r) => r.is_active === false && r.shown_on_site && !withPlans.has(r.id) && pagePrices(pages.get(r.slug)).individual_session_price);
  return new Set(D.priorityPlan(waiting.map((r) => ({ ...r, is_active: true })), open).map((p) => p.id).filter(Boolean));
}

async function main() {
  const refusal = productionRefusal(process.argv, process.env);
  if (refusal) {
    process.stderr.write(`Refusing to run: ${refusal} Nothing done.\n`);
    process.exit(1);
  }
  const dryRun = process.argv.includes('--dry-run');
  const env = require('../config/env');
  const { supabaseAdmin } = require('../config/supabase');
  await require('./footer/footerData').stopByMark(supabaseAdmin);
  const { packagesFor, DATA } = require('./importKoottTherapists');
  const assessment = (env.FREE_ASSESSMENT_PSYCHOLOGIST_EMAIL || 'assessment.koott@gmail.com').toLowerCase();
  const must = ({ data, error }, what) => { if (error) throw new Error(`${what}: ${error.message}`); return data; };

  const rows = must(await supabaseAdmin.from('psychologists').select(COLUMNS), 'psychologists')
    .filter((r) => r.slug && r.shown_on_site && String(r.email || '').toLowerCase() !== assessment);
  const pages = livePages();
  const saved = new Map(DATA.map((t) => [t.slug, t]));
  const plans = new Map(rows.map((r) => [r.id, new Set()]));
  for (const { id } of rows) must(await supabaseAdmin.from('packages').select('package_type').eq('psychologist_id', id), 'packages').forEach((p) => plans.get(id).add(p.package_type));
  const switchOn = toSwitchOn(rows, new Set(rows.filter((r) => plans.get(r.id).size).map((r) => r.id)), pages);

  let changed = 0;
  for (const row of rows) {
    const page = pages.get(row.slug) || null;
    const patch = { ...gapsFor(row, page), ...(switchOn.has(row.id) ? { is_active: true } : {}) };
    const bookable = row.is_active !== false || switchOn.has(row.id);
    const add = bookable ? packagesFor(row.id, saved.get(row.slug) || { designation: row.designation, slug: row.slug, ...pagePrices(page) }).filter((p) => !plans.get(row.id).has(p.package_type)) : [];
    if (!Object.keys(patch).length && !add.length) continue;
    changed += 1;
    process.stdout.write(`  ${row.slug}: ${[...Object.keys(patch), ...add.map((p) => `plan ${p.package_type}`)].join(', ')}\n`);
    if (dryRun) continue;
    // Switched on first: the next run gives an active therapist the plans that are missing.
    if (Object.keys(patch).length) must(await supabaseAdmin.from('psychologists').update(patch).eq('id', row.id).select('id'), row.slug);
    if (add.length) must(await supabaseAdmin.from('packages').insert(add).select('id'), `${row.slug} plans`);
  }
  process.stdout.write(`${dryRun ? 'Would change' : 'Changed'} ${changed} of ${rows.length} therapists\n`);
}

if (require.main === module) {
  main().then(() => process.exit(0), (e) => { process.stderr.write(`${e.message || e}\n`); process.exit(1); });
}

module.exports = { gapsFor, pagePrices, qualificationsFor, toSwitchOn };
