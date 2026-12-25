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
 *     --let-go      accept that a page no longer has something its saved copy has (below)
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
 * WHAT IS REFUSED. A page is taken only when it holds what its kind must hold and its canonical
 * names its own address; a category must show as many posts as it says it has. And a page is not
 * taken, and any saved copy kept, when
 *   - the saved copy has something (a cover, the categories, a description) and the page has none;
 *   - its text, its blocks or a category's posts have shrunk to about half or less (`text`, `blocks`,
 *     `posts`; the limits are at LEFT_AT_MOST);
 *   - it lacks what every such page has: a post its `author`, a therapist `price_low` or `photo_url`,
 *     a job its type (`labels`) or the text of a section (`sections`).
 * Wix may have changed its layout, or sent half a page. When it is right all the same:
 *     --let-go /post/ocd-self-test=cover,text     (once for each page; the reason names the fields)
 * A name the page does not need is an error. A missing canonical, title or text is never accepted.
 *
 * A POST TIED TO ITS AUTHOR BY A PERSON. Some post pages name the author without a link to an author
 * page. Where a person has decided whose page it is, the post in posts.json has the link where every
 * reader looks (author.slug) and says so: "author_linked": { "on": date, "reason": text }. A refresh
 * keeps both while the page names the same author and no page of its own; a page that names another
 * author is refused (--let-go author.slug), and a link the page gives itself takes its place.
 *
 * A POST'S WIX ID (wix_post_id, 24 hex characters; the guid in /blog-feed.xml) is on the blog's list
 * pages, not on the post's own, so those are read too when the list names a post. A post whose id
 * cannot be read is not taken; a saved one that the whole list no longer names keeps its id. An id
 * other than the saved one, or one another post has, is refused, and --let-go does not change that.
 *
 * THE RESULT (--json; the readable one is printed):
 *   { version: 1, ok, backup, therapists_file,
 *     totals: { added, changed, unchanged, failed },                      pages, not pictures
 *     pages: { post, category, member, event, job, therapist:
 *              { added: [address], changed: [address], unchanged: [address], failed: [{ url, reason }] } },
 *     pictures: { added: [file], changed: [file], unchanged: [file], failed: [{ url, used_by: [address], reason }] },
 *     skipped: [{ url, reason }],       service pages that are not a person (the peer-listener plans)
 *     unavailable: [{ url, reason }],   an author or category a post names whose page is gone
 *     let_go: [{ url, fields: [name] }],  what --let-go let a page lose or lack
 *     sizes: [{ url, before, after }] }  each changed page's { text, blocks } or { posts }
 *
 * Exit code: 0 everything on the list was read; 1 a page or picture could not be read (the others
 * were still done, and that page's saved copy is as it was); 2 it stopped before the end: a bad
 * list or option, or another run on this backup (nothing was read or written), or a file that could
 * not be read or written.
 *
 * At most 4 requests at a time, with pauses, time-outs and retries (fetch.js).
 * A saved copy with the same content is left alone, its date too, so a second run changes no file.
 * Each file is replaced in one step: a run stopped half-way leaves whole files, and the next run
 * finishes the work. One run at a time: <out>/refresh.lock and <therapists>.lock hold the process id
 * of the run. After a run that was killed they are still there; the next one says which to delete.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { isDeepStrictEqual } = require('util');
const { get, pool, PAGE_HOSTS } = require('./fetch');
const { squash, textOf, canonicalOf } = require('./html');
const { isLibrary } = require('./library');
const { wixImageUrl, mediaId } = require('./richContent');
const {
  kindOf, norm, fileFor, PARSERS, picturesOf, morePagesOf, feedPostsOf, categoryRecord, newestFirst,
  postIdsFor, withPostId,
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
  category: (r) => (!r.wix_id && 'its category') || (!r.label && 'its name') || (r.post_count === null && 'its number of posts'),
  member: (r) => (!r.wix_member_id && 'its profile') || (!r.name && 'the name'),
  event: (r) => (!r.wix_event_id && 'its event') || (!r.title && 'its title') || (!r.start && !r.schedule_tbd && 'its date') || (!r.description && !r.blocks.length && 'its text'),
  job: (r) => (!r.title && 'its title') || (!r.sections.some((s) => s.blocks.length) && 'its text'),
  therapist: (r) => (!r.name && 'the name') || (!r.description_full && 'the profile text'),
};
/** What every page has today and a real one could lack: { field: words }. Only --let-go takes it without. */
const EXPECTED = {
  post: (r) => ({ ...(!r.author.name && { author: 'its author' }) }),
  job: (r) => ({ ...(!r.labels.length && { labels: 'its job type' }), ...(r.sections.some((s) => !s.blocks.length) && { sections: 'text in every section' }) }),
  therapist: (r) => ({ ...(!r.price_low && { price_low: 'the price' }), ...(!r.photo_url && { photo_url: 'the photo' }) }),
};

/** Not compared below: written by us, taken from other pages, or a second reading of the same text. */
const NOT_COMPARED = ['wix_post_id', 'in_baseline', 'found_by', 'recaptured_on', 'all_posts', 'categories_on_page', 'author_linked', 'status', 'ld', 'approaches_prose', 'shown_posts'];
const isEmpty = (v) => v === null || v === undefined || v === '' || (Array.isArray(v) ? !v.length : typeof v === 'object' && Object.values(v).every(isEmpty));

/** What the saved copy has and the page does not: ['cover', 'author.slug', ...]. A picture's file name is ours. */
function lostFields(saved, rec) {
  if (!saved) return [];
  return Object.keys(saved).filter((k) => !NOT_COMPARED.includes(k) && !isEmpty(saved[k])).flatMap((k) => {
    if (isEmpty(rec[k])) return k === 'posts' && rec.post_count !== undefined ? [] : [k]; // a category's posts: its feed_posts say it
    if (Array.isArray(saved[k]) || typeof saved[k] !== 'object') return [];
    return Object.keys(saved[k]).filter((f) => f !== 'file' && !isEmpty(saved[k][f]) && isEmpty(rec[k][f])).map((f) => `${k}.${f}`);
  });
}

/** The words in a list of blocks, without their second copy as HTML and without addresses. */
const wordsOf = (v) => {
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map(wordsOf).join(' ');
  return v && typeof v === 'object' ? Object.entries(v).filter(([k]) => !['type', 'html', 'uri', 'src', 'file'].includes(k)).map(([, x]) => wordsOf(x)).join(' ') : '';
};
const lengthOf = (v) => squash(wordsOf(v)).length;
/** How big a record is: characters of text and number of blocks, or number of posts. */
const SIZES = {
  post: (r) => ({ text: lengthOf(r.blocks), blocks: r.blocks.length }),
  event: (r) => ({ text: lengthOf([r.description, r.blocks]), blocks: r.blocks.length }),
  job: (r) => ({ text: lengthOf(r.sections), blocks: r.sections.reduce((n, s) => n + s.blocks.length, 0) }),
  therapist: (r) => ({ text: lengthOf(r.description_full), blocks: r.description_full.split('\n').filter((l) => l.trim()).length }),
  category: (r) => ({ posts: r.post_count }),
  member: (r) => ({ posts: r.posts.length }),
};
/**
 * A page has shrunk too much when 55% or less is left and at least this much is gone. The smallest
 * real copy (22 Dec 2026) has 1,206 characters and a post at least 8 blocks, so half of any of them
 * is caught, while a short page, or a few posts in a category, may change freely.
 */
const LEFT_AT_MOST = 0.55;
const GONE_AT_LEAST = { text: 300, blocks: 4, posts: 4 };
const UNIT = { text: 'characters', blocks: 'blocks', posts: 'posts' };

function shrunk(kind, saved, rec) {
  if (!saved) return [];
  const [before, after] = [SIZES[kind](saved), SIZES[kind](rec)];
  return Object.keys(before).filter((k) => after[k] <= before[k] * LEFT_AT_MOST && before[k] - after[k] >= GONE_AT_LEAST[k])
    .map((k) => ({ field: k, before: before[k], after: after[k] }));
}

/** What only --let-go can accept about a page: { fields, reason }. */
function doubtsOf(kind, saved, rec) {
  const lacking = EXPECTED[kind]?.(rec) || {};
  const lost = lostFields(saved, rec);
  const smaller = shrunk(kind, saved, rec);
  const reason = [
    Object.keys(lacking).length && `the page does not hold ${Object.values(lacking).join(', ')}`,
    lost.length && `the page no longer has what the saved copy has: ${lost.join(', ')}`,
    ...smaller.map((s) => `its ${s.field === 'text' ? 'text' : `number of ${s.field}`} falls from ${s.before} to ${s.after}${s.field === 'text' ? ' characters' : ''}`),
  ].filter(Boolean).join('; ');
  return { fields: [...new Set([...Object.keys(lacking), ...lost, ...smaller.map((s) => s.field)])], reason };
}

const reasonOf = (e, url) => String(e.message).replace(`${url}: `, '');

/** The page at an address; `alsoNamed`: another address its canonical may give (a category's page 2). */
async function readPage(p, alsoNamed = p) {
  const url = `${SITE}${p}`;
  let res;
  try { res = await get(url); } catch (e) { throw new Error(reasonOf(e, url)); }
  if (res.status !== 200) throw Object.assign(new Error(`HTTP ${res.status}`), { gone: [404, 410].includes(res.status) });
  const at = new URL(res.url).pathname.replace(/\/+$/, '');
  if (norm(at) !== norm(p)) throw new Error(`redirects to ${at || '/'}`);
  if (!/<\/html>/i.test(res.body)) {
    throw new Error(`the page is not complete${squash(textOf(res.body)) ? '' : ' (it is empty)'}`);
  }
  const canonical = canonicalOf(res.body);
  if (!canonical) throw new Error('the page does not hold its canonical address');
  let named = null;
  try { named = new URL(canonical, SITE); } catch { /* refused below */ }
  if (!named || !PAGE_HOSTS.includes(named.hostname) || ![norm(p), norm(alsoNamed)].includes(norm(named.pathname.replace(/\/+$/, '')))) {
    throw new Error(`the page says it is another one: its canonical address is ${canonical.slice(0, 200)}`);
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

/** A post's record with the author link a person made for its saved copy (see the top). */
function withPersonsLink(saved, rec) {
  if (!saved?.author_linked || rec.author.slug || rec.author.name !== saved.author.name) return rec;
  return { ...rec, author: { ...rec.author, slug: saved.author.slug }, author_linked: saved.author_linked };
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

/** Replace a file in one step. The .tmp name is this process's own, is never read and not in git. */
function writeWhole(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

/** One run on a backup at a time: a file holding this process's id, made only if it is not there. */
function lock(files) {
  const mine = [];
  const release = () => { mine.splice(0).forEach((f) => fs.rmSync(f, { force: true })); };
  process.on('exit', release);
  [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]].forEach(([s, code]) => process.on(s, () => process.exit(code)));
  const held = [];
  files.forEach((f) => {
    // After one is held the others are only looked at, so every file to delete is named at once.
    if (held.length && !fs.existsSync(f)) return;
    if (!held.length) {
      try {
        fs.writeFileSync(f, `${process.pid}\n`, { flag: 'wx' });
        mine.push(f);
        return;
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
      }
    }
    const pid = Number(fs.readFileSync(f, 'utf8')) || null;
    let runs = true;
    try { if (pid) process.kill(pid, 0); } catch (e) { runs = e.code !== 'ESRCH'; }
    held.push({ f, pid, runs });
  });
  if (!held.length) return;
  const who = [...new Map(held.map((h) => [h.pid, h])).values()]
    .map((h) => `process ${h.pid || 'unknown'}${h.runs ? '' : ', which is not running any more'}`).join(' and ');
  const what = `elete ${held.map((h) => h.f).join(' and ')} and run again`;
  throw new Error(`another refresh holds this backup: ${who}. ${held.some((h) => h.runs) ? 'If no refresh is running, d' : 'D'}${what}. Nothing was read or written`);
}

/** What killed runs left of the files this command writes; only while this run holds the lock. */
function clearLeftovers(outDir, therapistsFile) {
  const ours = (f) => /\.(json|webp|png|jpe?g|gif|avif|svg)\.\d+\.tmp$/i.test(f);
  const clear = (dir, which) => fs.existsSync(dir) && fs.readdirSync(dir).filter(which).forEach((f) => fs.rmSync(path.join(dir, f)));
  clear(outDir, ours);
  clear(path.join(outDir, 'images'), ours);
  clear(path.dirname(therapistsFile), (f) => ours(f) && f.startsWith(`${path.basename(therapistsFile)}.`));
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

async function refresh({ targets, outDir, therapistsFile, on, letGo = new Map(), log = console.log }) {
  const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
  const docs = Object.fromEntries(KINDS.map((k) => [k, read(k === 'therapist' ? therapistsFile : path.join(outDir, FILES[k]))]));
  const imagesDoc = read(path.join(outDir, 'images.json'));
  const summary = read(path.join(outDir, 'summary.json'));
  const all = Object.fromEntries(KINDS.map((k) => [k, k === 'therapist'
    ? collection(docs[k].therapists, (t) => `/service-page/${t.slug}`)
    : collection(docs[k].items)]));

  const failed = new Map(); // address -> { url, kind, reason }
  const unavailable = [];
  const gone = []; // what --let-go let a page lose or lack
  const sizes = new Map(); // address -> { url, before, after } of a changed page
  const notPeople = new Set(docs.therapist.skipped.map((s) => `/service-page/${s}`));
  const unread = targets.filter((t) => notPeople.has(norm(t.url)) && letGo.has(norm(t.url)));
  if (unread.length) throw new Error(`--let-go names a page that is not read: ${unread.map((t) => t.url).join(', ')}`);
  const skipped = targets.filter((t) => notPeople.has(norm(t.url))).map((t) => ({ url: t.url, reason: 'a plan, not a person' }));

  const readOne = async (t) => {
    const url = (t.kind !== 'therapist' && all[t.kind].get(t.url)?.url) || t.url; // as the backup spells it
    try {
      const saved = all[t.kind].get(url);
      const rec = withPersonsLink(saved, await readRecord({ ...t, url }));
      const { fields, reason } = doubtsOf(t.kind, saved, rec);
      const accepted = letGo.get(norm(url)) || [];
      if (fields.some((f) => !accepted.includes(f))) throw new Error(`${reason} (if that is right: --let-go ${url}=${fields.join(',')})`);
      const stray = accepted.filter((f) => !fields.includes(f));
      if (stray.length) throw new Error(`--let-go names ${stray.join(', ')}, which this page does not need: misspelt, or the page has it`);
      if (fields.length) gone.push({ url, fields });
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

  // Each post's Wix id, from the blog's list.
  const posts = got.filter((g) => g.kind === 'post');
  if (posts.length) {
    let ids = null;
    let problem = '';
    try { ids = await postIdsFor(posts.map((g) => g.rec.slug), readPage); } catch (e) { problem = e.message; }
    const holders = new Map(all.post.items().filter((p) => p.wix_post_id).map((p) => [p.wix_post_id, p.url]));
    posts.forEach((g) => {
      const saved = all.post.get(g.url)?.wix_post_id;
      const live = ids?.get(g.rec.slug);
      const id = live || saved;
      let reason = '';
      if (!ids) reason = `its Wix id could not be read: ${problem}`;
      else if (!id) reason = 'its Wix id is not in the blog\'s list';
      else if (saved && id !== saved) reason = `the live site gives it another Wix id: ${live}, and the saved copy has ${saved}`;
      else if (holders.has(id) && norm(holders.get(id)) !== norm(g.url)) reason = `its Wix id, ${id}, is that of ${holders.get(id)}`;
      if (reason) {
        failed.set(norm(g.url), { url: g.url, kind: 'post', reason });
        log(`FAILED  post      ${g.url}: ${reason}`);
        return;
      }
      holders.set(id, g.url);
      g.rec = withPostId(g.rec, id);
    });
    got = got.filter((g) => !failed.has(norm(g.url)));
  }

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
      further.set(p.url, feedPostsOf(await readPage(p.url, p.owner)));
    } catch (e) {
      failed.set(norm(p.owner), { url: p.owner, kind: 'category', reason: `page ${p.n}: ${e.message}` });
      log(`FAILED  category  ${p.url}: ${e.message}`);
    }
  });

  got.filter((g) => g.kind === 'category' && !failed.has(norm(g.url))).forEach(({ url, rec }) => {
    const shown = new Set([rec.feed_posts, ...morePagesOf(rec).map((p) => further.get(p.url))].flat().map((p) => p.slug)).size;
    if (shown === rec.post_count) return;
    failed.set(norm(url), { url, kind: 'category', reason: `it says it has ${rec.post_count} posts and shows ${shown}` });
    log(`FAILED  category  ${url}: it says it has ${rec.post_count} posts and shows ${shown}`);
  });

  // Pictures. A page with a picture that cannot be read, and that the backup lacks, is not taken:
  // its saved copy, whose pictures are here, stays.
  const manifest = new Map(imagesDoc.items.map((m) => [m.file, m]));
  const wanted = new Map();
  got.filter((g) => !failed.has(norm(g.url))).sort(sortBy('url')).forEach(({ kind, url, rec }) => picturesFor(kind, rec).forEach((r) => {
    if (isLibrary(r.uri)) return; // library.js: never fetched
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
  const take = (g, rec = g.rec) => {
    const saved = all[g.kind].get(g.url);
    all[g.kind].put(g.url, rec, marks(g));
    if (!saved || all[g.kind].state.get(norm(g.url)) !== 'changed') return;
    sizes.set(norm(g.url), { url: g.url, before: sizes.get(norm(g.url))?.before || SIZES[g.kind](saved), after: SIZES[g.kind](rec) });
  };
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
  // From the records themselves, so a row that a stopped run did not write comes with the next one.
  const rows = new Map((summary.recaptures || []).map((r) => [norm(r.url), r]));
  KINDS.forEach((k) => all[k].items().filter((r) => r.recaptured_on).forEach((r) => {
    const url = k === 'therapist' ? `/service-page/${r.slug}` : r.url;
    if (rows.get(norm(url))?.recaptured_on !== r.recaptured_on) rows.set(norm(url), { url, kind: k, recaptured_on: r.recaptured_on, ok: true });
  }));
  writeJson(path.join(outDir, 'summary.json'), summary, rows.size ? { ...summary, recaptures: [...rows.values()].sort(sortBy('url')) } : summary);

  const filesAs = (how) => [...pictures.state].filter(([, s]) => s === how).map(([f]) => f).sort();
  const total = (how) => KINDS.reduce((n, k) => n + pages[k][how].length, 0);
  const result = {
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
    let_go: gone.filter((g) => !failed.has(norm(g.url))).sort(sortBy('url')),
    sizes: [...sizes.values()].sort(sortBy('url')),
  };
  return { result, isSaved: (kind, url) => Boolean(all[kind].get(url)) };
}

function readable(r, isSaved) {
  const sizeOf = new Map(r.sizes.map((s) => [s.url, ` (${Object.keys(s.before).map((k) => `${s.before[k]} -> ${s.after[k]} ${UNIT[k]}`).join(', ')})`]));
  const out = ['', 'kind        added  changed  unchanged  failed'];
  const line = (name, x) => `${name.padEnd(10)} ${String(x.added.length).padStart(6)} ${String(x.changed.length).padStart(8)} ${String(x.unchanged.length).padStart(10)} ${String(x.failed.length).padStart(7)}`;
  KINDS.forEach((k) => out.push(line(k, r.pages[k])));
  out.push(line('pictures', r.pictures));
  ['added', 'changed'].forEach((how) => KINDS.forEach((k) => r.pages[k][how].forEach((url) => out.push(`${how}: ${url}${how === 'changed' ? sizeOf.get(url) || '' : ''}`))));
  r.skipped.forEach((s) => out.push(`skipped: ${s.url} (${s.reason})`));
  r.unavailable.forEach((s) => out.push(`not on the live site: ${s.url} (${s.reason})`));
  r.let_go.forEach((g) => out.push(`let go: ${g.url} is taken without, or with less of: ${g.fields.join(', ')}`));
  KINDS.forEach((k) => r.pages[k].failed.forEach((f) => out.push(`COULD NOT BE READ, ${isSaved(k, f.url) ? 'saved copy kept' : 'not added'}: ${f.url} (${f.reason})`)));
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
  const letGo = new Map();
  for (let i = 0; i < argv.length; i += 2) {
    if (argv[i] === '--let-go') {
      const [, url, fields] = String(argv[i + 1]).match(/^([^=]+)=([\w.]+(?:,[\w.]+)*)$/) || [];
      if (!url) throw new Error('--let-go needs <address>=<field>,<field>');
      letGo.set(norm(url), fields.split(','));
      continue;
    }
    if (!(argv[i] in options) || !argv[i + 1]) throw new Error(`"${argv[i]}" is not an option, or has no value`);
    options[argv[i]] = argv[i + 1];
  }
  if (!options['--list']) throw new Error('--list <file> is needed: the pages to read, one address a line');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(options['--on'])) throw new Error('--on must be YYYY-MM-DD');
  const { targets, refused } = targetsFrom(fs.readFileSync(options['--list'], 'utf8'));
  if (refused.length) throw new Error(`not a post, category, author, event, job or therapist address of ${SITE}: ${refused.join(', ')}`);
  const stray = [...letGo.keys()].filter((u) => !targets.some((t) => norm(t.url) === u));
  if (stray.length) throw new Error(`--let-go names an address that is not on the list: ${stray.join(', ')}`);

  const outDir = path.resolve(ROOT, options['--out']);
  const therapistsFile = path.resolve(ROOT, options['--therapists']);
  lock([path.join(outDir, 'refresh.lock'), `${therapistsFile}.lock`]);
  clearLeftovers(outDir, therapistsFile);
  const { result, isSaved } = await refresh({ targets, on: options['--on'], outDir, therapistsFile, letGo });
  console.log(readable(result, isSaved));
  if (options['--json']) writeWhole(path.resolve(options['--json']), `${JSON.stringify(result, null, 2)}\n`);
  process.exitCode = result.ok ? 0 : 1;
}

if (require.main === module) main().catch((e) => { console.error(`Stopped: ${e.message}`); process.exitCode = 2; });

module.exports = { targetsFrom, categoriesOfPost, MISSING, SIZES, doubtsOf, withPersonsLink, sameContent };
