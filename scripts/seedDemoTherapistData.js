#!/usr/bin/env node
/**
 * The therapist data for the full demo (19 Dec batch, D11.1). Needs migration 0056.
 *
 * For every therapist (the free-assessment account left out), worked out from the row's own
 * text by scripts/demo-therapist-data/derive.js:
 *   listing_priority      the demo order (derive.js DEMO_ORDER) on the listed therapists; any
 *                         other row's priority is cleared — this script owns the field
 *   concerns              Concerns (tag_options kind 'expertise'), most central first, 5 or more
 *   concern_lines         a short line for the first 5 ("condition | line")
 *   therapy_kinds         individual / couple / sexual / child where the profile names them
 *   card_tags             1–3 role tags for the card
 *   registration_number   "A" + 5 digits (RCI CRR style) or "TCMC" + 5 digits (psychiatrists),
 *                         seeded by the id: the same on every run
 *   ug/pg/mphil/phd_college  the degrees the description states, else placeholders by title
 *   profile_media         2 articles, 2 videos, 2 podcasts on their Concerns, with koott-f's own
 *                         placeholder thumbnails, clips and audio (relative URLs)
 * Everything except listing_priority is written only where the row has nothing yet (--force
 * rewrites what this script derives), so staff edits stay and a second run changes nothing.
 * The live-site capture (data/live-therapists-*.json, newest; read-only) adds each page's
 * services and fuller description to the text the Concerns and therapy kinds are read from,
 * matched by slug.
 *
 * Targets whatever Supabase the env (.env) points at: the local stack, or the demo project when
 * run there. Production refs are refused wherever they appear (args, env, URLs).
 *
 *   node scripts/seedDemoTherapistData.js            fill what is empty; set the demo order
 *   node scripts/seedDemoTherapistData.js --dry-run  print what would change, write nothing
 *   node scripts/seedDemoTherapistData.js --force    also rewrite filled fields with derived values
 */
require('dotenv').config({ quiet: true });
const fs = require('fs');
const path = require('path');
const { productionRefusal } = require('./footer/footerData');
const D = require('./demo-therapist-data/derive');

const DATA_DIR = path.join(__dirname, '..', 'data');
const COLUMNS = [
  'id', 'first_name', 'last_name', 'email', 'slug', 'designation', 'description', 'area_of_expertise', 'is_active',
  'display_order', 'qualifications', 'ug_college', 'pg_college', 'mphil_college', 'phd_college', 'registration_number',
  'profile_media', 'concern_lines', 'concerns', 'therapy_kinds', 'card_tags', 'listing_priority',
].join(', ');

const blank = (v) => v === null || v === undefined || (typeof v === 'string' && !v.trim()) || (Array.isArray(v) && !v.length);
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** slug → the live page's services, booking options and full description (newest capture). */
function liveText(dir = DATA_DIR) {
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^live-therapists-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort() : [];
  if (!files.length) return new Map();
  const json = JSON.parse(fs.readFileSync(path.join(dir, files[files.length - 1]), 'utf8'));
  const list = Array.isArray(json?.therapists) ? json.therapists : [];
  const text = (v) => (Array.isArray(v) ? v.join('\n') : String(v || ''));
  return new Map(list.filter((t) => t?.slug).map((t) => [t.slug, [text(t.services), text(t.booking_options), text(t.description_full)].join('\n')]));
}

/**
 * The fields to write on one row: { field: value } for what is empty (or, with force, differs).
 * `plan` is priorityPlan's answer; `vocab` { rows, conditions }.
 */
function patchFor(row, { plan, vocab, live, force = false }) {
  const derived = {};
  const extra = live.get(row.slug) || '';
  const concerns = D.concernsFor(row, vocab.rows, extra);
  derived.concerns = concerns;
  derived.concern_lines = D.concernLinesFor(concerns, vocab.rows, vocab.conditions) || null;
  derived.therapy_kinds = D.therapyKindsFor(row, concerns, extra);
  derived.card_tags = D.cardTagsFor(row, derived.therapy_kinds);
  derived.registration_number = D.registrationFor(row);
  Object.assign(derived, D.educationFor(row));
  derived.profile_media = D.mediaFor(row, concerns, vocab.rows);

  const patch = {};
  for (const [k, v] of Object.entries(derived)) {
    if (blank(v)) continue;
    if (blank(row[k]) || (force && !same(row[k], v))) patch[k] = v;
  }
  const place = plan.find((p) => p.id === row.id)?.place ?? null;
  if ((row.listing_priority ?? null) !== place) patch.listing_priority = place;
  return patch;
}

async function readVocab(supabase) {
  const { data, error } = await supabase.from('tag_options')
    .select('kind, value, label, sort_order, conditions')
    .in('kind', ['condition', 'expertise']).eq('is_active', true).order('sort_order');
  if (error) throw new Error(`tag_options: ${error.message}`);
  const rows = (data || []).filter((r) => r.kind === 'expertise')
    .map((r) => ({ value: r.value, label: r.label, conditions: Array.isArray(r.conditions) ? r.conditions : [] }));
  const conditions = new Set((data || []).filter((r) => r.kind === 'condition').map((r) => r.value));
  return { rows, conditions };
}

async function main() {
  const argv = process.argv.slice(2);
  const refusal = productionRefusal(process.argv, process.env);
  if (refusal) {
    process.stderr.write(`Refusing to run: ${refusal} Nothing done.\n`);
    process.exit(1);
  }
  const dryRun = argv.includes('--dry-run');
  const force = argv.includes('--force');
  const env = require('../config/env');
  const { supabaseAdmin } = require('../config/supabase');
  await require('./footer/footerData').stopByMark(supabaseAdmin);
  const assessment = (env.FREE_ASSESSMENT_PSYCHOLOGIST_EMAIL || 'assessment.koott@gmail.com').toLowerCase();
  process.stdout.write(`Target: ${new URL(env.serviceAddresses().database.url).host}${dryRun ? ' (dry run)' : ''}\n`);

  const vocab = await readVocab(supabaseAdmin);
  if (!vocab.rows.length) throw new Error('No active Concerns rows (tag_options kind expertise): run migrations 0048 and 0055 first.');
  const { data, error } = await supabaseAdmin.from('psychologists').select(COLUMNS);
  if (error) throw new Error(`psychologists: ${error.message}${error.code === '42703' ? ' — run migration 0056 first' : ''}`);
  const rows = (data || []).filter((r) => String(r.email || '').toLowerCase() !== assessment);
  const plan = D.priorityPlan(rows);
  const live = liveText();

  let changed = 0;
  const counts = {};
  for (const row of rows) {
    const patch = patchFor(row, { plan, vocab, live, force });
    const keys = Object.keys(patch);
    if (!keys.length) continue;
    keys.forEach((k) => { counts[k] = (counts[k] || 0) + 1; });
    changed += 1;
    if (dryRun) {
      process.stdout.write(`${row.id} ${keys.join(', ')}\n`);
      continue;
    }
    const { error: upErr } = await supabaseAdmin.from('psychologists').update(patch).eq('id', row.id);
    if (upErr) throw new Error(`update ${row.id}: ${upErr.message}`);
  }

  process.stdout.write('Demo order:\n');
  plan.forEach((p) => process.stdout.write(`  ${p.target.padEnd(18)} ${p.place ? `${p.place}. ${p.name} (${p.id})` : '— no match, skipped'}\n`));
  process.stdout.write(`${dryRun ? 'Would change' : 'Changed'} ${changed} of ${rows.length} therapists${changed ? `: ${Object.entries(counts).map(([k, n]) => `${k} ${n}`).join(', ')}` : ''}\n`);
}

if (require.main === module) {
  main().catch((e) => { process.stderr.write(`${e.message || e}\n`); process.exit(1); });
}

module.exports = { patchFor, liveText };
