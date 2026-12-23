#!/usr/bin/env node
/**
 * Are the therapists marked as shown (psychologists.shown_on_site) exactly those who have a page
 * on koott.in? (story 2.4)
 *
 *   DATABASE_URL=… node scripts/shown-therapists.js            compare, change nothing
 *   DATABASE_URL=… node scripts/shown-therapists.js --mark     mark whoever has a page, then compare
 *   --file <path>        the saved live pages, in place of data/live-therapists-2026-12-09.json
 *   --allow-production   needed for production
 *
 * Matched by the page's address only (psychologists.slug). Therapists copied from the old system
 * have no address: scripts/live-therapists/load.js or its production SQL fills it first, by name.
 *
 * Run it before the switch: it exits 1, so the switch stops, when a live address has no therapist
 * marked, or someone is marked who has no live address. --mark never takes a mark away. It prints
 * public addresses, and ids of therapists without one; no name, email or phone.
 */
const fs = require('fs');
const path = require('path');
const { runCommand, whole, start } = require('./production-upgrade/command');

const LIVE_FILE = path.join(__dirname, '..', 'data', 'live-therapists-2026-12-09.json');
const addressesOf = (file) => JSON.parse(fs.readFileSync(file, 'utf8')).therapists.map((t) => String(t.slug).toLowerCase()).sort();

async function run(options) {
  const { out } = options;
  const argv = [...options.argv];
  const at = argv.indexOf('--file');
  const file = at === -1 ? LIVE_FILE : argv.splice(at, 2)[1];
  if (!file) { out('--file needs a path'); return 1; }
  const live = addressesOf(file);
  if (!live.length) { out('Refusing: the file names no live page.'); return 1; }
  return runCommand({ ...options, argv, name: 'shown-therapists', flags: ['--mark'] }, (client) => whole(client, async () => {
    if (argv.includes('--mark')) {
      const { rows } = await client.query('update public.psychologists set shown_on_site = true where slug = any($1) and not shown_on_site returning slug', [live]);
      out(`Marked ${rows.length}${rows.length ? `: ${rows.map((r) => r.slug).sort().join(', ')}` : ''}`);
    }
    const { rows } = await client.query('select id, slug from public.psychologists where shown_on_site order by slug, id');
    const { rows: [{ hidden }] } = await client.query('select count(*)::int as hidden from public.psychologists where not shown_on_site');
    const marked = new Set(rows.map((r) => r.slug));
    const missing = live.filter((s) => !marked.has(s));
    const extra = rows.filter((r) => !live.includes(r.slug));
    missing.forEach((s) => out(`live, not shown here: ${s}`));
    extra.forEach((r) => out(`shown here, no live page: ${r.slug || `therapist ${r.id}, who has no address`}`));
    out(`${live.length} live pages, ${rows.length} therapists shown, ${hidden} hidden. ${missing.length || extra.length ? 'They differ.' : 'They match.'}`);
    return missing.length || extra.length ? 1 : 0;
  }));
}

module.exports = { run, addressesOf, LIVE_FILE };

if (require.main === module) start(run);
