#!/usr/bin/env node
/**
 * Seed `cms.key = 'site_footer'` with the footer configuration.
 *
 * The footer renders from this row and falls back to koott-f's
 * src/data/footerConfig.js when it is absent, so seeding is optional; it is what
 * makes the footer editable without a deploy.
 *
 * Seeds from data/site-footer-default.json (a snapshot of koott-f's DEFAULT_FOOTER).
 * Refresh it after the koott-f footer changes: node scripts/footer/exportFooterDefault.js
 *
 * Targets whatever Supabase project the env (.env) points at. Production refs are
 * refused wherever they appear (args, SUPABASE_REF, Supabase URL, database URL).
 *
 * Usage:
 *   node scripts/seedFooterConfig.js          seed only if missing
 *   node scripts/seedFooterConfig.js --force  overwrite whatever is stored
 *   node scripts/seedFooterConfig.js --show   print the stored row
 */

require('dotenv').config();
const { loadFooter, countLinks, productionRefusal } = require('./footer/footerData');

const KEY = 'site_footer';

const refusal = productionRefusal(process.argv, process.env);
if (refusal) {
  console.error(`Refusing to run: ${refusal} Nothing done.`);
  process.exit(1);
}

const FOOTER = loadFooter();
const { supabaseAdmin } = require('../config/supabase');

(async () => {
  await require('./footer/footerData').stopByMark(supabaseAdmin);
  const argv = process.argv.slice(2);
  const { data: existing, error: readErr } = await supabaseAdmin
    .from('cms').select('key,data,updated_at').eq('key', KEY).maybeSingle();

  if (readErr) {
    console.error('could not read cms table:', readErr.message);
    process.exit(1);
  }

  if (argv.includes('--show')) {
    console.log(existing ? JSON.stringify(existing.data, null, 1) : '(no row stored)');
    process.exit(0);
  }

  if (existing && !argv.includes('--force')) {
    const links = (existing.data?.columns || []).reduce((a, c) => a + (c.links?.length || 0), 0);
    console.log(`already seeded (${links} column links, updated ${existing.updated_at}). Use --force to overwrite.`);
    process.exit(0);
  }

  const { error } = await supabaseAdmin
    .from('cms')
    .upsert({ key: KEY, data: FOOTER, updated_at: new Date().toISOString() }, { onConflict: 'key' });

  if (error) {
    console.error('seed failed:', error.message);
    process.exit(1);
  }

  const total = countLinks(FOOTER);
  console.log(`seeded '${KEY}': ${FOOTER.columns.length} columns, ${total} links`);
  process.exit(0);
})();
