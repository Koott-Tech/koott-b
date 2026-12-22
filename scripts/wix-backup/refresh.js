#!/usr/bin/env node
/**
 * Bring the koott.in backup up to date for a list of pages (story 8.2, criterion 4; parallel AWS).
 * It reads each page as a visitor, with its pictures, and adds it to the backup or replaces its
 * saved copy. Nothing is ever taken out.
 *
 *   node scripts/wix-backup/refresh.js --list <file> [--json <file>]
 *     --list        the pages to read (below)
 *     --json        also write the result there as JSON (below)
 *     --out         the backup folder            (default data/wix-backup-2026-12-10)
 *     --therapists  the therapist profiles file  (default data/live-therapists-2026-12-09.json)
 *     --on          the date written on pages that changed, YYYY-MM-DD (default today)
 *
 * THE LIST: a text file, one address a line. A path (/post/ocd-self-test) or the whole
 * https://www.koott.in/... address. Empty lines and lines starting with # are skipped, and so is
 * an address given twice. Kinds, told from the address:
 *   /post/<slug>   /blog/categories/<slug>   /members-area/<id>/profile (an author)
 *   /event-details/<slug>   /jobs/<slug>   /service-page/<slug> (a therapist)
 * Any other address stops the run before anything is read. refresh-urls.txt is an example.
 *
 * WHAT IT WRITES, and only where something differs:
 *   <out>/posts.json members.json categories.json events.json jobs.json   the page's entry
 *   <therapists>                    the therapist's profile, as live-therapists/load.js reads it
 *   <out>/images.json, <out>/images/   the pictures those pages use (images/ is not in git)
 *   <out>/summary.json              `recaptures`: a row for each page added or changed
 * An author or a category that a listed post names and the backup lacks is read too. An author's
 * list of posts, and a category's, follow from the posts.
 *
 * THE RESULT (--json; the readable one is printed):
 *   { version: 1, ok, backup, therapists_file,
 *     totals: { added, changed, unchanged, failed },                      pages, not pictures
 *     pages: { post, category, member, event, job, therapist:
 *              { added: [address], changed: [address], unchanged: [address], failed: [{ url, reason }] } },
 *     pictures: { added: [file], changed: [file], unchanged: [file], failed: [{ url, used_by: [address], reason }] },
 *     skipped: [{ url, reason }],       service pages that are not a person (the peer-listener plans)
 *     unavailable: [{ url, reason }] }  an author or category a post names whose page is gone
 *
 * Exit code: 0 everything on the list was read; 1 a page or picture could not be read (the others
 * were still done, and that page's saved copy is as it was); 2 it stopped before the end: a bad
 * list or option (nothing was read or written), or a file that could not be read or written.
 *
 * At most 4 requests at a time, with pauses, time-outs and retries (fetch.js). A page is only taken
 * when it holds what its kind must hold, so a block page or a half page never replaces a good copy.
 * A saved copy with the same content is left alone, its date too, so a second run changes no file.
 * Each file is replaced in one step: a run stopped half-way leaves whole files, and the next run
 * finishes the work. Do not start two runs on one backup at once.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { isDeepStrictEqual } = require('util');
const { get, pool, PAGE_HOSTS } = require('./fetch');
const { squash, textOf } = require('./html');
const { wixImageUrl, mediaId } = require('./richContent');
const {
  kindOf, norm, fileFor, PARSERS, picturesOf, morePagesOf, feedPostsOf, categoryRecord, newestFirst,
} = require('./capture');
const { parseServicePage } = require('../live-therapists/parse');

const SITE = 'https://www.koott.in';
const ROOT = path.join(__dirname, '..', '..');
const FILES = Object.freeze({ post: 'posts.json', category: 'categories.json', member: 'members.json', event: 'events.json', job: 'jobs.json' });
const KINDS = Object.freeze([...Object.keys(FILES), 'therapist']);
const SERVICE_PAGE = /^\/service-page\/([^/]+)$/;
const PHOTO_WIDTH = 1080; // a therapist's photo, as served; never the full original
const MAX_CATEGORIES_SHOWN = 3; // a post page names at most this many of its categories

const clone = (v) => JSON.parse(JSON.stringify(v));
const sortBy = (k) => (a, b) => String(a[k]).localeCompare(String(b[k]));

// ── the list ─────────────────────────────────────────────────────────────────────

const kindOfPage = (p) => (SERVICE_PAGE.test(p) ? 'therapist' : kindOf(p));

/** { targets: [{ url, kind }], refused: [line] } from the list file's text. */
function targetsFrom(text) {
  const targets = new Map();
  const refused = [];
  String(text).replace(/^\uFEFF/, '').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).forEach((line) => {
    let url = null;
    try { url = new URL(line, SITE); } catch { /* refused below */ }
    const p = url && url.pathname.replace(/\/+$/, '');
    const ours = url && url.protocol === 'https:' && !url.port && PAGE_HOSTS.includes(url.hostname) && !url.search && !url.hash;
    const kind = ours && kindOfPage(p);
    if (!kind) refused.push(line);
    else if (!targets.has(norm(p))) targets.set(norm(p), { url: p, kind });
  });
  return { targets: [...targets.values()], refused };
}

// ── reading pages ────────────────────────────────────────────────────────────────

/** What a page of each kind must hold; otherwise it is a block page, a half page or another page. */
const MISSING = {
  post: (r) => (!r.title && 'its title') || (!r.published_at && 'its date') || (!r.blocks.length && 'its text'),
  category: (r) => (!r.wix_id && 'its category') || (!r.label && 'its name'),
  member: (r) => (!r.wix_member_id && 'its profile') || (!r.name && 'the name'),
  event: (r) => (!r.wix_event_id && 'its event') || (!r.title && 'its title') || (!r.start && !r.schedule_tbd && 'its date'),
  job: (r) => (!r.title && 'its title') || (!r.sections.length && 'its text'),
  therapist: (r) => (!r.name && 'the name') || (!r.description_full && 'the profile text') || (!r.photo_url && 'the photo'),
};

const reasonOf = (e, url) => String(e.message).replace(`${url}: `, '');

async function readPage(p) {
  const url = `${SITE}${p}`;
  let res;
  try { res = await get(url); } catch (e) { throw new Error(reasonOf(e, url)); }
  if (res.status !== 200) throw Object.assign(new Error(`HTTP ${res.status}`), { gone: [404, 410].includes(res.status) });
  const at = new URL(res.url).pathname.replace(/\/+$/, '');
  if (norm(at) !== norm(p)) throw new Error(`redirects to ${at || '/'}`);
  if (!/<\/html>/i.test(res.body)) {
    throw new Error(`the page is not complete${squash(textOf(res.body)) ? '' : ' (it is empty)'}`);
  }
  return res.body;
}

/** One listed page as a record of its kind; throws with the reason when it cannot be read. */
async function readRecord({ url, kind }) {
  const html = await readPage(url);
  const rec = kind === 'therapist'
    ? { ...parseServicePage(html, decodeURIComponent(url.match(SERVICE_PAGE)[1])), status: 200 }
    : PARSERS[kind](html, `${SITE}${url}`);
  const missing = MISSING[kind](rec);
  if (missing) throw new Error(`the page does not hold ${missing}`);
  return clone(kind === 'therapist' ? rec : { ...rec, url });
}

// ── merging ──────────────────────────────────────────────────────────────────────

/** Written by us, not read from the page: never a reason to call a page changed. */
const OURS = ['in_baseline', 'found_by', 'recaptured_on', 'all_posts'];
const contentOf = (rec) => Object.fromEntries(Object.entries(rec).filter(([k]) => !OURS.includes(k)));
const sameContent = (a, b) => isDeepStrictEqual(contentOf(a), contentOf(b));

/** A backed-up collection: records by address, and what happened to each this run. */
function collection(items, addressOf = (r) => r.url) {
  const byUrl = new Map(items.map((it) => [norm(addressOf(it)), it]));
  const state = new Map();
  return {
    get: (url) => byUrl.get(norm(url)),
    items: () => [...byUrl.values()].sort(sortBy('slug')),
    state,
    /** Add or replace a record, or leave the saved one alone when it says the same. */
    put(url, rec, marks) {
      const saved = byUrl.get(norm(url));
      const how = !saved ? 'added' : (sameContent(saved, rec) ? 'unchanged' : 'changed');
      if (how !== 'unchanged') byUrl.set(norm(url), { ...rec, ...marks(saved) });
      if (how !== 'unchanged' || !state.has(norm(url))) state.set(norm(url), how);
    },
    /** Replace a saved record's derived fields. */
    patch(url, fields) { byUrl.set(norm(url), { ...byUrl.get(norm(url)), ...fields }); },
  };
}

/**
 * A post's categories. Its page names at most three: with fewer, that is all of them; with three,
 * the others are those already saved and those whose own page (read in this run) shows the post.
 */
function categoriesOfPost(post, saved, feeds) {
  const shown = post.categories_on_page;
  if (shown.length < MAX_CATEGORIES_SHOWN) return shown;
  const out = [...shown];
  const more = [...(saved?.categories || []), ...feeds.filter((f) => f.slugs.has(post.slug)).map(({ slug, label }) => ({ slug, label }))];
  more.forEach((c) => { if (!out.some((x) => x.slug === c.slug)) out.push(c); });
  return out;
}

// ── files ────────────────────────────────────────────────────────────────────────

/** Replace a file in one step. A left-over .tmp is never read, is not in git, and is overwritten. */
function writeWhole(file, data) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

function writeJson(file, before, after) {
  if (isDeepStrictEqual(before, after)) return;
  writeWhole(file, `${JSON.stringify(after, null, 2)}\n`);
}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// ── pictures ─────────────────────────────────────────────────────────────────────

/** The pictures a record uses, each with its file name (a therapist's record is left as it is). */
function picturesFor(kind, rec) {
  const refs = kind === 'therapist'
    ? (rec.photos.length ? rec.photos : [{ url: rec.photo_url }]).map((p) => ({ uri: mediaId(p.url), src: wixImageUrl(mediaId(p.url), p.width, p.height, PHOTO_WIDTH) })).filter((r) => r.src)
    : picturesOf(kind, rec);
  refs.forEach((r) => { r.file = fileFor(r.src, r.uri); });
  return refs;
}

/** Have each wanted picture on disk and in the manifest. -> { state, failed } */
async function fetchPictures(wanted, manifest, dir) {
  const state = new Map();
  const failed = [];
  fs.mkdirSync(dir, { recursive: true });
  await pool([...wanted.values()].sort(sortBy('file')), async (w) => {
    const row = manifest.get(w.file);
    const dest = path.join(dir, w.file);
    const onDisk = fs.existsSync(dest) ? fs.readFileSync(dest) : null;
    let buf = onDisk && (!row || sha256(onDisk) === row.sha256) ? onDisk : null;
    const src = row ? row.source_url : w.src;
    if (!buf) {
      try {
        const res = await get(src, { as: 'buffer', accept: 'image/webp,image/png,image/jpeg,image/gif,image/*;q=0.8' });
        if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
        if (!/^image\//i.test(res.headers.get('content-type') || '') || !res.body.length) throw new Error('the answer is not a picture');
        buf = res.body;
        writeWhole(dest, buf);
      } catch (e) {
        failed.push({ url: src, file: w.file, used_by: [...w.used_by].sort(), reason: reasonOf(e, src) });
        return;
      }
    }
    const sha = sha256(buf);
    state.set(w.file, !row ? 'added' : (row.sha256 === sha ? 'unchanged' : 'changed'));
    manifest.set(w.file, {
      file: w.file, source_url: src, wix_media_id: row ? row.wix_media_id : w.uri, bytes: buf.length, sha256: sha,
      used_by: [...new Set([...(row?.used_by || []), ...w.used_by])].sort(),
    });
  }, { pauseMs: 100 });
  return { state, failed };
}

// ── the run ──────────────────────────────────────────────────────────────────────

async function refresh({ targets, outDir, therapistsFile, on, log = console.log }) {
  const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
  const docs = Object.fromEntries(KINDS.map((k) => [k, read(k === 'therapist' ? therapistsFile : path.join(outDir, FILES[k]))]));
  const imagesDoc = read(path.join(outDir, 'images.json'));
  const summary = read(path.join(outDir, 'summary.json'));
  const all = Object.fromEntries(KINDS.map((k) => [k, k === 'therapist'
    ? collection(docs[k].therapists, (t) => `/service-page/${t.slug}`)
    : collection(docs[k].items)]));

  const failed = new Map(); // address -> { url, kind, reason }
  const unavailable = [];
  const notPeople = new Set(docs.therapist.skipped.map((s) => `/service-page/${s}`));
  const skipped = targets.filter((t) => notPeople.has(norm(t.url))).map((t) => ({ url: t.url, reason: 'a plan, not a person' }));

  const readOne = async (t) => {
    const url = (t.kind !== 'therapist' && all[t.kind].get(t.url)?.url) || t.url; // as the backup spells it
    try {
      const rec = await readRecord({ ...t, url });
      log(`read    ${t.kind.padEnd(9)} ${url}`);
      return { ...t, url, rec };
    } catch (e) {
      if (e.gone && t.found_by) unavailable.push({ url, reason: `${e.message} (${t.found_by})` });
      else failed.set(norm(url), { url, kind: t.kind, reason: e.message });
      log(`FAILED  ${t.kind.padEnd(9)} ${url}: ${e.message}`);
      return null;
    }
  };

  let got = (await pool(targets.filter((t) => !notPeople.has(norm(t.url))), readOne)).filter(Boolean);

  // Authors and categories the posts name, that neither the backup nor the list has.
  const asked = new Set(targets.map((t) => norm(t.url)));
  const also = [];
  const want = (kind, url, by) => {
    if (all[kind].get(url) || asked.has(norm(url))) return;
    asked.add(norm(url));
    also.push({ url, kind, found_by: by });
  };
  got.filter((g) => g.kind === 'post').forEach(({ rec }) => {
    if (rec.author?.slug) want('member', `/members-area/${encodeURIComponent(rec.author.slug)}/profile`, `author of ${rec.url}`);
    rec.categories.forEach((c) => want('category', `/blog/categories/${encodeURIComponent(c.slug)}`, `category of ${rec.url}`));
  });
  got = got.concat((await pool(also, readOne)).filter(Boolean));

  // The further pages of each category: all of them, or the category is not taken.
  const further = new Map();
  await pool(got.filter((g) => g.kind === 'category').flatMap((g) => morePagesOf(g.rec).map((p) => ({ ...p, owner: g.url }))), async (p) => {
    try {
      further.set(p.url, feedPostsOf(await readPage(p.url)));
    } catch (e) {
      failed.set(norm(p.owner), { url: p.owner, kind: 'category', reason: `page ${p.n}: ${e.message}` });
      log(`FAILED  category  ${p.url}: ${e.message}`);
    }
  });

  // Pictures. A page with a picture that cannot be read, and that the backup lacks, is not taken:
  // its saved copy, whose pictures are here, stays.
  const manifest = new Map(imagesDoc.items.map((m) => [m.file, m]));
  const wanted = new Map();
  got.filter((g) => !failed.has(norm(g.url))).sort(sortBy('url')).forEach(({ kind, url, rec }) => picturesFor(kind, rec).forEach((r) => {
    if (!wanted.has(r.file)) wanted.set(r.file, { file: r.file, src: r.src, uri: r.uri, used_by: new Set() });
    wanted.get(r.file).used_by.add(url);
  }));
  const pictures = await fetchPictures(wanted, manifest, path.join(outDir, 'images'));
  pictures.failed.forEach((f) => {
    log(`FAILED  picture   ${f.url}: ${f.reason}`);
    if (manifest.has(f.file)) return;
    f.used_by.forEach((url) => failed.set(norm(url), { url, kind: kindOfPage(url), reason: `picture ${f.file}: ${f.reason}` }));
  });
  got = got.filter((g) => !failed.has(norm(g.url)));

  // The new copies.
  const marks = (g) => (saved) => ({
    ...(g.kind === 'therapist' ? {} : { in_baseline: saved ? saved.in_baseline : false }),
    ...(saved ? (saved.found_by && { found_by: saved.found_by }) : { found_by: g.found_by || 'refresh' }),
    recaptured_on: on,
  });
  const take = (g, rec = g.rec) => all[g.kind].put(g.url, rec, marks(g));
  const ofKind = (k) => got.filter((g) => g.kind === k);

  const feeds = ofKind('category').map((g) => {
    const posts = [g.rec.feed_posts, ...morePagesOf(g.rec).map((p) => further.get(p.url))].flat();
    return { g, slug: g.rec.slug, label: g.rec.label, posts, slugs: new Set(posts.map((p) => p.slug)) };
  });
  ofKind('post').forEach((g) => {
    const rec = { ...g.rec, categories_on_page: g.rec.categories };
    take(g, { ...rec, categories: categoriesOfPost(rec, all.post.get(g.url), feeds) });
  });
  if (feeds.length) {
    all.post.items().forEach((p) => {
      const categories = categoriesOfPost(p, p, feeds);
      if (categories.length > p.categories.length) take({ kind: 'post', url: p.url }, { ...p, categories });
    });
  }
  feeds.forEach(({ g, slug, posts }) => {
    const known = newestFirst(all.post.items().filter((p) => p.categories.some((c) => c.slug === slug)));
    take(g, clone(categoryRecord(g.rec, posts, [...new Set([...known, ...(all.category.get(g.url)?.posts || [])])])));
  });
  ['member', 'event', 'job', 'therapist'].forEach((k) => ofKind(k).forEach((g) => take(g)));

  // What follows from the posts: each category's posts, each author's posts.
  ofKind('post').map((g) => all.post.get(g.url)).forEach((p) => p.categories.forEach((c) => {
    const cat = all.category.items().find((x) => x.slug === c.slug);
    if (cat && !cat.posts.includes(p.slug)) all.category.patch(cat.url, { posts: [...cat.posts, p.slug] });
  }));
  all.member.items().forEach((m) => all.member.patch(m.url, { all_posts: newestFirst(all.post.items().filter((p) => p.author?.slug === m.slug)) }));

  // Files: pictures are there already, then what names them.
  const images = [...manifest.values()].sort(sortBy('file'));
  writeJson(path.join(outDir, 'images.json'), imagesDoc, { ...imagesDoc, count: images.length, bytes: images.reduce((s, m) => s + m.bytes, 0), items: images });
  Object.entries(FILES).forEach(([k, name]) => {
    const items = all[k].items();
    writeJson(path.join(outDir, name), docs[k], { ...docs[k], count: items.length, items });
  });
  const therapists = all.therapist.items();
  writeJson(therapistsFile, docs.therapist, { ...docs.therapist, count: therapists.length, therapists });

  const pages = Object.fromEntries(KINDS.map((k) => {
    const as = (how) => [...all[k].state].filter(([, s]) => s === how).map(([url]) => all[k].get(url)).map((r) => (k === 'therapist' ? `/service-page/${r.slug}` : r.url)).sort();
    return [k, {
      added: as('added'), changed: as('changed'), unchanged: as('unchanged'),
      failed: [...failed.values()].filter((f) => f.kind === k).map(({ url, reason }) => ({ url, reason })).sort(sortBy('url')),
    }];
  }));
  const rows = new Map((summary.recaptures || []).map((r) => [norm(r.url), r]));
  KINDS.forEach((k) => [...pages[k].added, ...pages[k].changed].forEach((url) => rows.set(norm(url), { url, kind: k, recaptured_on: on, ok: true })));
  writeJson(path.join(outDir, 'summary.json'), summary, { ...summary, recaptures: [...rows.values()].sort(sortBy('url')) });

  const filesAs = (how) => [...pictures.state].filter(([, s]) => s === how).map(([f]) => f).sort();
  const total = (how) => KINDS.reduce((n, k) => n + pages[k][how].length, 0);
  return {
    version: 1,
    ok: !failed.size && !pictures.failed.length,
    backup: path.relative(ROOT, outDir),
    therapists_file: path.relative(ROOT, therapistsFile),
    totals: { added: total('added'), changed: total('changed'), unchanged: total('unchanged'), failed: total('failed') },
    pages,
    pictures: {
      added: filesAs('added'), changed: filesAs('changed'), unchanged: filesAs('unchanged'),
      failed: pictures.failed.map(({ url, used_by, reason }) => ({ url, used_by, reason })).sort(sortBy('url')),
    },
    skipped,
    unavailable: unavailable.sort(sortBy('url')),
  };
}

function readable(r) {
  const out = ['', 'kind        added  changed  unchanged  failed'];
  const line = (name, x) => `${name.padEnd(10)} ${String(x.added.length).padStart(6)} ${String(x.changed.length).padStart(8)} ${String(x.unchanged.length).padStart(10)} ${String(x.failed.length).padStart(7)}`;
  KINDS.forEach((k) => out.push(line(k, r.pages[k])));
  out.push(line('pictures', r.pictures));
  ['added', 'changed'].forEach((how) => KINDS.forEach((k) => r.pages[k][how].forEach((url) => out.push(`${how}: ${url}`))));
  r.skipped.forEach((s) => out.push(`skipped: ${s.url} (${s.reason})`));
  r.unavailable.forEach((s) => out.push(`not on the live site: ${s.url} (${s.reason})`));
  KINDS.forEach((k) => r.pages[k].failed.forEach((f) => out.push(`COULD NOT BE READ, saved copy kept: ${f.url} (${f.reason})`)));
  r.pictures.failed.forEach((f) => out.push(`PICTURE COULD NOT BE READ: ${f.url} (${f.reason})`));
  if (r.pages.therapist.added.length || r.pages.therapist.changed.length) {
    out.push('Therapist profiles changed: run node scripts/live-therapists/production/build-sql.js and commit its file too.');
  }
  out.push(`backup: ${r.backup} and ${r.therapists_file}`);
  return out.join('\n');
}

async function main() {
  const argv = process.argv.slice(2);
  const options = { '--out': 'data/wix-backup-2026-12-10', '--therapists': 'data/live-therapists-2026-12-09.json', '--on': new Date().toISOString().slice(0, 10), '--list': null, '--json': null };
  for (let i = 0; i < argv.length; i += 2) {
    if (!(argv[i] in options) || !argv[i + 1]) throw new Error(`"${argv[i]}" is not an option, or has no value`);
    options[argv[i]] = argv[i + 1];
  }
  if (!options['--list']) throw new Error('--list <file> is needed: the pages to read, one address a line');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(options['--on'])) throw new Error('--on must be YYYY-MM-DD');
  const { targets, refused } = targetsFrom(fs.readFileSync(options['--list'], 'utf8'));
  if (refused.length) throw new Error(`not a post, category, author, event, job or therapist address of ${SITE}: ${refused.join(', ')}`);

  const result = await refresh({
    targets, on: options['--on'], outDir: path.resolve(ROOT, options['--out']), therapistsFile: path.resolve(ROOT, options['--therapists']),
  });
  console.log(readable(result));
  if (options['--json']) writeWhole(path.resolve(options['--json']), `${JSON.stringify(result, null, 2)}\n`);
  process.exitCode = result.ok ? 0 : 1;
}

if (require.main === module) main().catch((e) => { console.error(`Stopped: ${e.message}`); process.exitCode = 2; });

module.exports = { targetsFrom, categoriesOfPost };
