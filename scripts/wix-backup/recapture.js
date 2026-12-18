#!/usr/bin/env node
/**
 * Re-capture chosen koott.in posts and author profiles into an existing Wix backup bundle
 * (18 Dec design update, D0.3; decision U3). capture.js reads the whole site from a fixed
 * 8 Dec baseline; pages published after it (posts, and their authors) are missing from the
 * bundle and 404 on the new site. This reads only the pages named, parses them with the same
 * parsers, and merges them in, so the loader (load.js) picks them up. Run it now and once more
 * just before go-live: re-running replaces each page's entry with a fresh copy.
 *
 *   node scripts/wix-backup/recapture.js
 *     [--list scripts/wix-backup/recapture-urls.json]   the pages to read (default: that file)
 *     [--url /post/<slug>] [--url /members-area/<id>/profile] …   more pages (repeatable)
 *     [--out data/wix-backup-2026-12-10]                 the bundle to merge into
 *     [--on YYYY-MM-DD]                                  the capture date written (default today)
 *     [--no-images] [--dry-run]
 *
 * What it writes in the bundle (only what changes; same input gives the same files):
 *   posts.json / members.json  each page's entry, replaced (matched on url) or added; sorted by
 *                              slug; count updated. A post keeps its page's categories as
 *                              `categories` and `categories_on_page`. Each entry carries
 *                              in_baseline: false, found_by: 'recapture' (or 'author of <post>')
 *                              and recaptured_on.
 *   members.json               every member's all_posts recomputed from the posts (newest first)
 *   categories.json            a re-captured post's slug added to each of its categories' posts
 *   images.json + images/      the images those pages use (same file names and sizes as
 *                              capture.js); a file already there is not downloaded again
 *   summary.json               `recaptures`: one row per page (url, kind, recaptured_on, ok/error)
 * The author of a re-captured post who has no entry in members.json is read too.
 *
 * GET only, public koott.in pages only, through fetch.js (4 at a time, pauses, retries). Prints
 * URLs and counts only. Exit 1 when a page or image failed (nothing is written for a failed page).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { get, pool } = require('./fetch');
const P = require('./parse');
const { imagesIn } = require('./richContent');
const { kindOf, norm, fileFor } = require('./capture');

const SITE = 'https://www.koott.in';
const ROOT = path.join(__dirname, '..', '..');
const DEFAULT_OUT = 'data/wix-backup-2026-12-10';
const DEFAULT_LIST = path.join(__dirname, 'recapture-urls.json');
const KINDS = new Set(['post', 'member']);

const sortBy = (k) => (a, b) => String(a[k]).localeCompare(String(b[k]));
const readJson = (dir, name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
const write = (dir, name, data) => fs.writeFileSync(path.join(dir, name), `${JSON.stringify(data, null, 2)}\n`);

/** The pages to read: { url, kind } for each post / member path; anything else is refused. */
function targetsFrom(paths) {
  const seen = new Set();
  const out = [];
  const bad = [];
  paths.forEach((raw) => {
    const p = String(raw || '').trim().replace(/^https?:\/\/(www\.)?koott\.in/i, '');
    const kind = kindOf(p);
    if (!KINDS.has(kind)) { bad.push(raw); return; }
    if (seen.has(norm(p))) return;
    seen.add(norm(p));
    out.push({ url: p, kind });
  });
  return { targets: out, refused: bad };
}

/** Replace (by url) or add each record; sorted by slug. */
function mergeItems(items, records) {
  const byUrl = new Map(items.map((it) => [norm(it.url), it]));
  records.forEach((r) => byUrl.set(norm(r.url), r));
  return [...byUrl.values()].sort(sortBy('slug'));
}

/** Each member's all_posts from the posts (newest first), as capture.js builds it. */
function withAllPosts(members, posts) {
  return members.map((m) => ({
    ...m,
    all_posts: posts.filter((p) => p.author?.slug === m.slug)
      .sort((a, b) => String(b.published_at).localeCompare(String(a.published_at)))
      .map((p) => p.slug),
  }));
}

/** Add each post to the posts list of the categories it names (once; order kept). */
function withCategoryPosts(categories, posts) {
  const add = new Map();
  posts.forEach((p) => (p.categories || []).forEach((c) => {
    if (!add.has(c.slug)) add.set(c.slug, []);
    add.get(c.slug).push(p.slug);
  }));
  return categories.map((c) => {
    const more = (add.get(c.slug) || []).filter((s) => !(c.posts || []).includes(s));
    return more.length ? { ...c, posts: [...(c.posts || []), ...more] } : c;
  });
}

/** The image references of a post or member record, with `file` set (as capture.js). */
function imageRefs(kind, rec) {
  const refs = kind === 'post' ? [rec.cover, ...imagesIn(rec.blocks)] : [rec.avatar];
  return refs.filter((r) => r && r.src).map((r) => { r.file = fileFor(r.src, r.uri); return r; });
}

/** Merge image manifest rows (by file): used_by joined, other fields from the new row. */
function mergeManifest(items, rows) {
  const byFile = new Map(items.map((m) => [m.file, m]));
  rows.forEach((r) => {
    const old = byFile.get(r.file);
    byFile.set(r.file, { ...r, used_by: [...new Set([...(old?.used_by || []), ...r.used_by])].sort() });
  });
  return [...byFile.values()].sort(sortBy('file'));
}

async function main() {
  const argv = process.argv.slice(2);
  const arg = (n, d) => { const i = argv.indexOf(n); return i > -1 ? argv[i + 1] : d; };
  const all = (n) => argv.flatMap((a, i) => (a === n && argv[i + 1] ? [argv[i + 1]] : []));
  const has = (n) => argv.includes(n);

  const outDir = path.resolve(ROOT, arg('--out', DEFAULT_OUT));
  const listFile = path.resolve(ROOT, arg('--list', DEFAULT_LIST));
  const on = arg('--on', new Date().toISOString().slice(0, 10));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(on)) throw new Error('--on must be YYYY-MM-DD');
  const dry = has('--dry-run');

  const listed = fs.existsSync(listFile) ? JSON.parse(fs.readFileSync(listFile, 'utf8')).urls || [] : [];
  const { targets, refused } = targetsFrom([...listed, ...all('--url')]);
  if (refused.length) throw new Error(`not a koott.in post or member path: ${refused.join(', ')}`);
  if (!targets.length) throw new Error('nothing to re-capture');

  const postsDoc = readJson(outDir, 'posts.json');
  const membersDoc = readJson(outDir, 'members.json');
  const categoriesDoc = readJson(outDir, 'categories.json');
  const summary = readJson(outDir, 'summary.json');

  const report = [];
  const readOne = async (t) => {
    try {
      const res = await get(`${SITE}${t.url}`);
      if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
      const rec = (t.kind === 'post' ? P.parsePost : P.parseMember)(res.body, `${SITE}${t.url}`);
      Object.assign(rec, { url: t.url, in_baseline: false, found_by: t.found_by || 'recapture', recaptured_on: on });
      if (t.kind === 'post') rec.categories_on_page = rec.categories;
      console.log(`200   ${t.kind.padEnd(7)} ${t.url}`);
      report.push({ url: t.url, kind: t.kind, recaptured_on: on, ok: true });
      return { kind: t.kind, rec };
    } catch (e) {
      console.error(`FAILED ${t.kind} ${t.url}: ${e.message}`);
      report.push({ url: t.url, kind: t.kind, recaptured_on: on, ok: false, error: e.message });
      return null;
    }
  };

  let got = (await pool(targets, readOne)).filter(Boolean);
  // Authors of the re-captured posts that the bundle has no profile for.
  const knownMembers = new Set([...membersDoc.items.map((m) => norm(m.url)), ...targets.map((t) => norm(t.url))]);
  const authors = [];
  got.filter((g) => g.kind === 'post').forEach(({ rec }) => {
    const u = rec.author?.slug && `/members-area/${encodeURIComponent(rec.author.slug)}/profile`;
    if (u && !knownMembers.has(norm(u))) { knownMembers.add(norm(u)); authors.push({ url: u, kind: 'member', found_by: `author of ${rec.url}` }); }
  });
  if (authors.length) got = got.concat((await pool(authors, readOne)).filter(Boolean));

  const newPosts = got.filter((g) => g.kind === 'post').map((g) => g.rec);
  const newMembers = got.filter((g) => g.kind === 'member').map((g) => g.rec);

  // Images.
  const wanted = new Map();
  got.forEach(({ kind, rec }) => imageRefs(kind, rec).forEach((r) => {
    const e = wanted.get(r.src) || { src: r.src, uri: r.uri, file: r.file, used_by: new Set() };
    e.used_by.add(rec.url);
    wanted.set(r.src, e);
  }));
  const manifestRows = [];
  const imageFailed = [];
  if (!has('--no-images') && !dry) {
    fs.mkdirSync(path.join(outDir, 'images'), { recursive: true });
    await pool([...wanted.values()], async (e) => {
      const dest = path.join(outDir, 'images', e.file);
      try {
        let buf;
        if (fs.existsSync(dest)) buf = fs.readFileSync(dest);
        else {
          const res = await get(e.src, { as: 'buffer', accept: 'image/webp,image/png,image/jpeg,image/gif,image/*;q=0.8' });
          if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
          buf = res.body;
          fs.writeFileSync(dest, buf);
        }
        manifestRows.push({
          file: e.file, source_url: e.src, wix_media_id: e.uri, bytes: buf.length,
          sha256: crypto.createHash('sha256').update(buf).digest('hex'), used_by: [...e.used_by].sort(),
        });
      } catch (err) {
        imageFailed.push({ source_url: e.src, error: err.message });
        console.error(`IMAGE FAILED ${e.src}: ${err.message}`);
      }
    }, { pauseMs: 100 });
  }

  const posts = mergeItems(postsDoc.items, newPosts);
  const members = withAllPosts(mergeItems(membersDoc.items, newMembers), posts);
  const categories = withCategoryPosts(categoriesDoc.items, newPosts);

  console.log(`\nposts: ${newPosts.length} re-captured (${posts.length} in the bundle); members: ${newMembers.length} (${members.length}); images: ${wanted.size}${imageFailed.length ? `, ${imageFailed.length} failed` : ''}`);
  if (dry) { console.log('dry run: nothing written'); return; }

  write(outDir, 'posts.json', { ...postsDoc, count: posts.length, items: posts });
  write(outDir, 'members.json', { ...membersDoc, count: members.length, items: members });
  write(outDir, 'categories.json', { ...categoriesDoc, items: categories });
  if (!has('--no-images') && fs.existsSync(path.join(outDir, 'images.json'))) {
    const imagesDoc = readJson(outDir, 'images.json');
    const items = mergeManifest(imagesDoc.items, manifestRows);
    write(outDir, 'images.json', { ...imagesDoc, count: items.length, bytes: items.reduce((s, m) => s + m.bytes, 0), items });
  }
  const byUrl = new Map((summary.recaptures || []).map((r) => [norm(r.url), r]));
  report.forEach((r) => byUrl.set(norm(r.url), r));
  write(outDir, 'summary.json', { ...summary, recaptures: [...byUrl.values()].sort(sortBy('url')) });
  console.log(`wrote ${path.relative(process.cwd(), outDir)}`);
  if (report.some((r) => !r.ok) || imageFailed.length) process.exitCode = 1;
}

if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });

module.exports = { targetsFrom, mergeItems, withAllPosts, withCategoryPosts, imageRefs, mergeManifest };
