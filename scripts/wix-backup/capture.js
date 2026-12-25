#!/usr/bin/env node
/**
 * Back up koott.in's blog posts, categories, authors (members-area profiles), events and jobs
 * from the PUBLISHED pages (story 15.2, epic-seo-parity C2: not a Wix export, not our database).
 *
 * Reads every post / category / member / event / job URL in koott-f's fixed baseline
 * (e2e/seo/live-urls.json, 2026-12-08), plus anything of those kinds the live sitemap lists
 * that the baseline does not (kept, marked in_baseline: false), plus the profile of any post
 * author not in the list. GET only, at most 4 at a time with a pause, retries (fetch.js).
 * Then downloads every image those items use, at the size the page serves (post body 980 px
 * wide, cover 1280, event 1080, avatar 300; never the full original), into images/.
 *
 * Output (sorted, no run timestamp: re-capturing unchanged pages gives the same files):
 *   data/wix-backup-2026-12-10/
 *     posts.json categories.json members.json events.json jobs.json listings.json
 *     images.json   one entry per image file: file, source_url, sha256, bytes, used_by
 *     images/       the files (git-ignored when the folder is over 60 MB; images.json is enough to re-download)
 *     summary.json  counts per kind vs the baseline, missing URLs, extras, image total
 *
 *   node scripts/wix-backup/capture.js
 *     [--urls ../koott-f/e2e/seo/live-urls.json] [--out data/wix-backup-2026-12-10]
 *     [--cache <dir>]      keep / reuse the raw pages there (handy when re-running the parsers)
 *     [--no-sitemap] [--no-images]
 *
 * This makes a backup from nothing. A folder that already holds one is refused: refresh.js adds to
 * it and brings pages up to date without taking anything out.
 *
 * Prints URLs and counts only.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { get, pool } = require('./fetch');
const P = require('./parse');
const { imagesIn } = require('./richContent');
const { isLibrary } = require('./library');

const SITE = 'https://www.koott.in';
const CAPTURED_ON = '2026-12-10';
const KINDS = ['post', 'category', 'member', 'event', 'job'];
const ROOT = path.join(__dirname, '..', '..');

const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf(n); return i > -1 ? argv[i + 1] : d; };
const has = (n) => argv.includes(n);

/** The kind of a koott.in content path, or null. */
function kindOf(p) {
  if (/^\/post\/[^/]+$/.test(p)) return 'post';
  if (/^\/blog\/categories\/[^/]+$/.test(p)) return 'category';
  if (/^\/members-area\/[^/]+\/profile$/.test(p)) return 'member';
  if (/^\/event-details\/[^/]+$/.test(p)) return 'event';
  if (/^\/jobs\/[^/]+$/.test(p)) return 'job';
  return null;
}

/** Same path whatever the percent-encoding ("/jobs/a-%E2%80%94-b" == "/jobs/a-—-b"). */
const norm = (p) => { try { return encodeURI(decodeURI(p)); } catch { return p; } };

async function sitemapPaths() {
  const locs = (xml) => [...String(xml).matchAll(/<loc>([\s\S]*?)<\/loc>/g)].map((m) => m[1].trim().replace(/&amp;/g, '&'));
  const index = await get(`${SITE}/sitemap.xml`, { accept: 'application/xml' });
  const out = new Set();
  for (const child of locs(index.body)) {
    const res = await get(child, { accept: 'application/xml' });
    for (const u of locs(res.body)) out.add(norm(new URL(u).pathname));
  }
  return [...out];
}

function makePageReader(cacheDir) {
  if (cacheDir) fs.mkdirSync(cacheDir, { recursive: true });
  return async (p) => {
    const file = cacheDir && path.join(cacheDir, `${crypto.createHash('sha1').update(p).digest('hex')}.html`);
    if (file && fs.existsSync(file)) return { status: 200, body: fs.readFileSync(file, 'utf8'), cached: true };
    const res = await get(`${SITE}${p}`);
    if (file && res.status === 200) fs.writeFileSync(file, res.body);
    return res;
  };
}

const PARSERS = { post: P.parsePost, category: P.parseCategory, member: P.parseMember, event: P.parseEvent, job: P.parseJob };

/** File name for an image: the Wix media id, "~" -> "-", plus the width served. */
function fileFor(src, uri) {
  const w = (String(src).match(/\/w_(\d+),/) || [])[1];
  const m = String(uri).match(/^(.*?)(\.[a-z0-9]+)?$/i);
  const base = m[1].replace(/[^a-zA-Z0-9_-]/g, '-');
  const ext = (m[2] || '.jpg').toLowerCase();
  return `${base}${w ? `-w${w}` : ''}${ext}`;
}

/** The pictures a captured page uses: [{ src, uri, … }], the record's own objects. */
function picturesOf(kind, rec) {
  const refs = {
    post: () => [rec.cover, ...imagesIn(rec.blocks)],
    member: () => [rec.avatar],
    event: () => [rec.image, ...imagesIn(rec.blocks)],
    category: () => [rec.cover],
    job: () => rec.sections.flatMap((s) => imagesIn(s.blocks)),
  }[kind]();
  return refs.filter((r) => r && r.src);
}

/** A category page shows 3 posts; the rest are on its /page/2, /page/3, ... pages. */
const morePagesOf = (c) => Array.from({ length: Math.max(Math.ceil((c.post_count || 0) / 3) - 1, 0) },
  (_, i) => ({ url: `${c.url}/page/${i + 2}`, category: c.slug, n: i + 2 }));

/** The posts a category page (or one of its further pages) shows. */
const feedPostsOf = (html) => (P.blogFeed(html)?.feedResponse?.postFeedPage?.posts?.posts || []).map(P.feedPost);

/** A captured category as the backup keeps it: every post, in the live order, `extra` ones after. */
function categoryRecord({ all_categories, feed_posts, ...c }, feed, extra) {
  const live = [...new Set(feed.map((fp) => fp.slug))];
  return {
    ...c,
    posts: [...live, ...extra.filter((s) => !live.includes(s))],
    feed_posts: feed.map((fp) => ({ slug: fp.slug, excerpt: fp.excerpt, owner_slug: fp.owner_slug })),
  };
}

const WIX_POST_ID = /^[0-9a-f]{24}$/;
/** A post's record with its Wix id, always in the same place. */
const withPostId = ({ url, slug, wix_post_id: _, ...rest }, id) => ({ url, slug, wix_post_id: id, ...rest });

/**
 * The Wix ids of the posts named, as a Map by slug: what /blog-feed.xml gives as each post's guid.
 * A post's own page does not hold it. The blog's list does (/blog, /blog/page/2, ..., 20 posts
 * each, newest first), so it is read until every post is found or the list ends.
 */
async function postIdsFor(slugs, readPage) {
  const ids = new Map();
  for (let n = 1; slugs.some((s) => !ids.has(s)); n += 1) {
    const list = P.blogFeed(await readPage(n === 1 ? '/blog' : `/blog/page/${n}`))?.feedResponse?.postFeedPage?.posts;
    if (!list?.posts?.length) throw new Error(`page ${n} of the blog's list holds no posts`);
    list.posts.filter((p) => WIX_POST_ID.test(p.internalId)).forEach((p) => {
      if (ids.has(p.slug) && ids.get(p.slug) !== p.internalId) throw new Error(`the blog's list gives two ids for /post/${p.slug}`);
      ids.set(p.slug, p.internalId);
    });
    if (!list.metaData?.cursor) break; // the last page
  }
  return ids;
}

const newestFirst = (posts) => [...posts].sort((a, b) => String(b.published_at).localeCompare(String(a.published_at))).map((p) => p.slug);

const sortBy = (k) => (a, b) => String(a[k]).localeCompare(String(b[k]));
const write = (dir, name, data) => fs.writeFileSync(path.join(dir, name), `${JSON.stringify(data, null, 2)}\n`);

async function main() {
  const urlsFile = path.resolve(ROOT, arg('--urls', '../koott-f/e2e/seo/live-urls.json'));
  const outDir = path.resolve(ROOT, arg('--out', `data/wix-backup-${CAPTURED_ON}`));
  if (fs.existsSync(path.join(outDir, 'posts.json'))) throw new Error(`${path.relative(process.cwd(), outDir)} already holds a backup: use refresh.js, or another --out`);
  const cacheArg = arg('--cache', null);
  const readPage = makePageReader(cacheArg ? path.resolve(cacheArg) : null);
  fs.mkdirSync(path.join(outDir, 'images'), { recursive: true });

  const list = JSON.parse(fs.readFileSync(urlsFile, 'utf8'));
  const baseline = list.urls.filter((u) => KINDS.includes(u.kind)).map((u) => ({ url: u.url, kind: u.kind }));
  const inBaseline = new Set(baseline.map((u) => norm(u.url)));
  const targets = baseline.map((u) => ({ ...u, in_baseline: true }));

  // Live sitemap: content URLs the fixed baseline does not have (kept, marked).
  let sitemapExtras = [];
  let notInSitemap = [];
  if (!has('--no-sitemap')) {
    const live = await sitemapPaths();
    const liveSet = new Set(live);
    sitemapExtras = live.filter((p) => kindOf(p) && !inBaseline.has(p)).sort();
    notInSitemap = baseline.filter((u) => !liveSet.has(norm(u.url))).map((u) => u.url).sort();
    sitemapExtras.forEach((p) => targets.push({ url: p, kind: kindOf(p), in_baseline: false, found_by: 'sitemap' }));
    console.log(`sitemap: ${live.length} URLs; ${sitemapExtras.length} content URL(s) not in the baseline; ${notInSitemap.length} baseline URL(s) not in it`);
  }

  const failed = [];
  const extrasUnavailable = []; // pages outside the baseline that the live site does not serve (e.g. a deleted author)
  const captureOne = async (t) => {
    try {
      const res = await readPage(t.url);
      if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
      const rec = PARSERS[t.kind](res.body, `${SITE}${t.url}`);
      rec.url = t.url;
      rec.in_baseline = t.in_baseline;
      if (t.found_by) rec.found_by = t.found_by;
      console.log(`${res.cached ? 'cache' : '200  '} ${t.kind.padEnd(8)} ${t.url}`);
      return { kind: t.kind, rec };
    } catch (e) {
      (t.in_baseline ? failed : extrasUnavailable).push({ url: t.url, kind: t.kind, error: e.message, ...(t.found_by ? { found_by: t.found_by } : {}) });
      console.error(`FAILED ${t.kind} ${t.url}: ${e.message}`);
      return null;
    }
  };

  let results = (await pool(targets, captureOne)).filter(Boolean);
  const byKind = (k) => results.filter((r) => r.kind === k).map((r) => r.rec);

  // Second pass: authors of posts and categories the live blog lists that are in neither list.
  const have = new Set(targets.map((t) => norm(t.url)));
  const more = [];
  byKind('post').forEach((p) => {
    const u = p.author?.slug && `/members-area/${encodeURIComponent(p.author.slug)}/profile`;
    if (u && !have.has(norm(u))) { have.add(norm(u)); more.push({ url: u, kind: 'member', in_baseline: false, found_by: `author of ${p.url}` }); }
  });
  byKind('category').forEach((c) => (c.all_categories || []).forEach((x) => {
    const u = `/blog/categories/${encodeURIComponent(x.slug)}`;
    if (!have.has(norm(u))) { have.add(norm(u)); more.push({ url: u, kind: 'category', in_baseline: false, found_by: 'blog category list' }); }
  }));
  if (more.length) {
    console.log(`\nsecond pass: ${more.length} page(s) not in the baseline`);
    results = results.concat((await pool(more, captureOne)).filter(Boolean));
  }

  // Listing pages: the order the live site shows jobs / events in, and the blog's first page.
  const listings = {};
  for (const [key, p] of [['blog', '/blog'], ['jobs', '/jobs'], ['events', '/event-list']]) {
    try {
      const res = await readPage(p);
      const hrefs = [...res.body.matchAll(/href="https:\/\/www\.koott\.in(\/(?:post|jobs|event-details)\/[^"#?]+)"/g)].map((m) => P.slugAfter(m[1], m[1].replace(/[^/]+$/, '')));
      const seen = [...new Set(hrefs.filter(Boolean))];
      const feed = key === 'blog' ? P.blogFeed(res.body) : null;
      listings[key] = { url: p, slugs_in_page_order: seen, ...(feed ? { feed_posts: (feed.feedResponse?.postFeedPage?.posts?.posts || []).map((x) => x.slug) } : {}) };
    } catch (e) { listings[key] = { url: p, error: e.message }; }
  }

  let posts = byKind('post').sort(sortBy('slug'));
  try {
    const ids = await postIdsFor(posts.map((p) => p.slug), async (p) => {
      const res = await readPage(p);
      if (res.status !== 200) throw new Error(`${p}: HTTP ${res.status}`);
      return res.body;
    });
    posts.filter((p) => !ids.has(p.slug)).forEach((p) => failed.push({ url: p.url, kind: 'post-id', error: 'its Wix id is not in the blog\'s list' }));
    posts = posts.map((p) => withPostId(p, ids.get(p.slug) || null));
  } catch (e) {
    failed.push({ url: '/blog', kind: 'post-id', error: e.message });
    console.error(`FAILED the posts' Wix ids: ${e.message}`);
  }
  const members = byKind('member').sort(sortBy('slug'));
  const events = byKind('event').sort(sortBy('slug'));
  const jobs = byKind('job').sort(sortBy('slug'));
  const categoriesRaw = byKind('category');

  // A category page server-renders 3 posts; the rest are on its published /page/<n> pages
  // (3 each). Read those too, so each category's post list is complete and in live order.
  const pageTargets = categoriesRaw.flatMap(morePagesOf);
  const pageFeeds = new Map();
  if (pageTargets.length) {
    console.log(`\ncategory pages 2+: ${pageTargets.length}`);
    await pool(pageTargets, async (t) => {
      try {
        const res = await readPage(t.url);
        if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
        pageFeeds.set(t.url, feedPostsOf(res.body));
        console.log(`${res.cached ? 'cache' : '200  '} page     ${t.url}`);
      } catch (e) {
        failed.push({ url: t.url, kind: 'category-page', error: e.message });
        console.error(`FAILED category page ${t.url}: ${e.message}`);
      }
    });
  }

  // Category -> posts in the order the live category shows them (page 1, 2, ...).
  const byWixId = new Map(categoriesRaw.map((c) => [c.wix_id, c.slug]));
  const feedOf = (c) => [c.feed_posts, ...pageTargets.filter((t) => t.category === c.slug).sort((a, b) => a.n - b.n).map((t) => pageFeeds.get(t.url) || [])].flat();
  const postCats = new Map(posts.map((p) => [p.slug, p.categories.map((x) => x.slug)]));
  const link = (post, cat) => {
    if (!postCats.has(post)) return;
    if (!postCats.get(post).includes(cat)) postCats.get(post).push(cat);
  };
  categoriesRaw.forEach((c) => {
    const feed = feedOf(c);
    feed.forEach((fp) => { link(fp.slug, c.slug); fp.category_ids.forEach((id) => byWixId.has(id) && link(fp.slug, byWixId.get(id))); });
  });
  // A post page lists at most 3 of its categories: keep those as shown, then the rest.
  const labelOf = new Map(categoriesRaw.map((c) => [c.slug, c.label]));
  posts.forEach((p) => {
    p.categories_on_page = p.categories;
    p.categories = postCats.get(p.slug).map((slug) => ({ slug, label: labelOf.get(slug) || p.categories.find((x) => x.slug === slug)?.label || slug }));
  });

  const postsOf = (pred) => newestFirst(posts.filter(pred));
  const categories = categoriesRaw
    .map((c) => categoryRecord(c, feedOf(c), postsOf((p) => p.categories.some((x) => x.slug === c.slug))))
    .sort(sortBy('slug'));
  members.forEach((m) => { m.all_posts = postsOf((p) => p.author?.slug === m.slug); });

  // Images: one file per served URL, referenced from each item by file name.
  const images = new Map();
  const use = (ref, owner) => {
    const e = images.get(ref.src) || { src: ref.src, uri: ref.uri, used_by: new Set() };
    e.used_by.add(owner);
    images.set(ref.src, e);
    ref.file = fileFor(ref.src, ref.uri);
  };
  Object.entries({ post: posts, member: members, event: events, category: categories, job: jobs })
    .forEach(([kind, recs]) => recs.forEach((r) => picturesOf(kind, r).forEach((ref) => use(ref, r.url))));

  const imageDir = path.join(outDir, 'images');
  const manifest = [];
  const imageFailed = [];
  if (!has('--no-images')) {
    const list2 = [...images.values()].filter((e) => !isLibrary(e.uri)).sort(sortBy('src'));
    await pool(list2, async (e) => {
      const file = fileFor(e.src, e.uri);
      const dest = path.join(imageDir, file);
      try {
        let buf; let type = null;
        if (fs.existsSync(dest)) buf = fs.readFileSync(dest);
        else {
          const res = await get(e.src, { as: 'buffer', accept: 'image/webp,image/png,image/jpeg,image/gif,image/*;q=0.8' });
          if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
          buf = res.body; type = res.headers.get('content-type');
          fs.writeFileSync(dest, buf);
        }
        manifest.push({
          file, source_url: e.src, wix_media_id: e.uri, bytes: buf.length,
          sha256: crypto.createHash('sha256').update(buf).digest('hex'),
          ...(type ? { content_type: type } : {}), used_by: [...e.used_by].sort(),
        });
      } catch (err) {
        imageFailed.push({ source_url: e.src, error: err.message });
        console.error(`IMAGE FAILED ${e.src}: ${err.message}`);
      }
    }, { pauseMs: 100 });
    manifest.sort(sortBy('file'));
    // content_type is only known for fresh downloads: drop it so re-runs give the same file.
    manifest.forEach((m) => { delete m.content_type; });
  }
  const imageBytes = manifest.reduce((s, m) => s + m.bytes, 0);

  // Counts vs the fixed baseline.
  const captured = { post: posts, category: categories, member: members, event: events, job: jobs };
  const counts = {};
  KINDS.forEach((k) => {
    const base = baseline.filter((u) => u.kind === k);
    const got = new Set(captured[k].filter((r) => r.in_baseline).map((r) => norm(r.url)));
    counts[k] = {
      baseline: base.length,
      captured_from_baseline: got.size,
      missing: base.filter((u) => !got.has(norm(u.url))).map((u) => u.url),
      extra_not_in_baseline: captured[k].filter((r) => !r.in_baseline).map((r) => ({ url: r.url, found_by: r.found_by })),
    };
  });

  write(outDir, 'posts.json', { kind: 'post', source: `${SITE}/post/<slug>`, captured_on: CAPTURED_ON, count: posts.length, items: posts });
  write(outDir, 'categories.json', { kind: 'category', source: `${SITE}/blog/categories/<slug>`, captured_on: CAPTURED_ON, count: categories.length, items: categories });
  write(outDir, 'members.json', { kind: 'member', source: `${SITE}/members-area/<id>/profile`, captured_on: CAPTURED_ON, count: members.length, items: members });
  write(outDir, 'events.json', { kind: 'event', source: `${SITE}/event-details/<slug>`, captured_on: CAPTURED_ON, count: events.length, items: events });
  write(outDir, 'jobs.json', { kind: 'job', source: `${SITE}/jobs/<slug>`, captured_on: CAPTURED_ON, count: jobs.length, items: jobs });
  write(outDir, 'listings.json', { captured_on: CAPTURED_ON, ...listings });
  if (!has('--no-images')) write(outDir, 'images.json', { captured_on: CAPTURED_ON, count: manifest.length, bytes: imageBytes, items: manifest });
  write(outDir, 'summary.json', {
    source: `${SITE} (published pages; GET only). Not a Wix export, not the local database (epic-seo-parity C2).`,
    captured_on: CAPTURED_ON,
    baseline: path.relative(ROOT, urlsFile),
    counts,
    sitemap: has('--no-sitemap') ? 'not read' : { content_urls_not_in_baseline: sitemapExtras, baseline_urls_not_in_sitemap: notInSitemap },
    failed,
    extras_unavailable: extrasUnavailable,
    images: has('--no-images') ? 'not downloaded' : { files: manifest.length, bytes: imageBytes, mb: Math.round(imageBytes / 1048576 * 10) / 10, failed: imageFailed },
  });

  console.log('\nkind      baseline  captured  missing  extra');
  KINDS.forEach((k) => console.log(`${k.padEnd(9)} ${String(counts[k].baseline).padStart(8)}  ${String(counts[k].captured_from_baseline).padStart(8)}  ${String(counts[k].missing.length).padStart(7)}  ${String(counts[k].extra_not_in_baseline.length).padStart(5)}`));
  if (!has('--no-images')) console.log(`images: ${manifest.length} file(s), ${(imageBytes / 1048576).toFixed(1)} MB${imageFailed.length ? `, ${imageFailed.length} failed` : ''}`);
  console.log(`wrote ${path.relative(process.cwd(), outDir)}`);
  if (failed.length || imageFailed.length) process.exitCode = 1;
}

if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });

module.exports = {
  kindOf, norm, fileFor, PARSERS, picturesOf, morePagesOf, feedPostsOf, categoryRecord, newestFirst, postIdsFor, withPostId,
};
