#!/usr/bin/env node
/**
 * Do the blog posts a koott-b API serves carry the ids of the live site (story 8.2)? Run it on the
 * final database, after migration 0062 and load.js, and before the switch: the new /blog-feed.xml
 * gives these ids as its guids. It only reads, with GET, and needs no sign-in.
 *
 *   node scripts/wix-backup/check-ids.js --api <address of koott-b> [--feed <file>] [--dir <backup>]
 *     --feed   a saved copy of the live /blog-feed.xml, instead of reading www.koott.in now. After
 *              the switch that address is ours, so only a copy saved before it proves anything.
 *     --dir    the backup folder (default data/wix-backup-2026-12-10)
 *
 * GET /api/blogs is cached for 10 minutes: right after a load, wait that long or restart koott-b.
 * Exit code: 0 every post in the feed and in the backup has its id; 1 one has not (named);
 * 2 it could not check.
 */
const fs = require('fs');
const path = require('path');
const { get } = require('./fetch');

const ROOT = path.join(__dirname, '..', '..');

/** [{ slug, id }] from the feed's XML; throws when an item has no address or no guid. */
function feedIds(xml) {
  const items = String(xml).match(/<item>[\s\S]*?<\/item>/g) || [];
  if (!items.length) throw new Error('the feed holds no posts');
  return items.map((item) => {
    const [, slug] = item.match(/<link>[^<]*\/post\/([^<\/?#]+)\/?<\/link>/) || [];
    const [, id] = item.match(/<guid[^>]*>\s*([^<\s]+)\s*<\/guid>/) || [];
    if (!slug || !id) throw new Error('a post in the feed has no address or no guid');
    return { slug: decodeURIComponent(slug), id };
  });
}

/** Every published post of the API: slug -> wix_post_id. */
async function servedIds(api) {
  const served = new Map();
  for (let page = 1, pages = 1; page <= pages; page += 1) {
    const res = await fetch(new URL(`/api/blogs?limit=200&page=${page}`, api), { signal: AbortSignal.timeout(30000) });
    if (res.status !== 200) throw new Error(`the API answers HTTP ${res.status}`);
    const { data } = await res.json();
    data.blogs.forEach((b) => served.set(b.slug, b.wix_post_id));
    pages = data.pagination.totalPages;
  }
  return served;
}

const wrongIn = (wanted, served) => wanted.filter((w) => served.get(w.slug) !== w.id)
  .map((w) => `/post/${w.slug}: ${served.has(w.slug) ? `served with ${served.get(w.slug) || 'no id'}` : 'not served'}, live has ${w.id}`);

async function main() {
  const options = { '--api': null, '--feed': null, '--dir': 'data/wix-backup-2026-12-10' };
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 2) {
    if (!(argv[i] in options) || !argv[i + 1]) throw new Error(`"${argv[i]}" is not an option, or has no value`);
    options[argv[i]] = argv[i + 1];
  }
  if (!options['--api']) throw new Error('--api <address of koott-b> is needed');
  let xml;
  if (options['--feed']) xml = fs.readFileSync(options['--feed'], 'utf8');
  else {
    const res = await get('https://www.koott.in/blog-feed.xml', { accept: 'application/rss+xml, application/xml' });
    if (res.status !== 200) throw new Error(`the live feed answers HTTP ${res.status}`);
    xml = res.body;
  }
  const feed = feedIds(xml);
  const backup = JSON.parse(fs.readFileSync(path.join(path.resolve(ROOT, options['--dir']), 'posts.json'), 'utf8')).items
    .map((p) => ({ slug: p.slug, id: p.wix_post_id }));
  const served = await servedIds(options['--api']);
  let bad = 0;
  [['feed', feed], ['backup', backup]].forEach(([name, wanted]) => {
    const wrong = wrongIn(wanted, served);
    bad += wrong.length;
    console.log(`${name}: ${wanted.length - wrong.length} of ${wanted.length} posts have the live id`);
    wrong.forEach((w) => console.log(`  ${w}`));
  });
  process.exitCode = bad ? 1 : 0;
}

if (require.main === module) main().catch((e) => { console.error(`Could not check: ${e.message}`); process.exitCode = 2; });

module.exports = { feedIds };
