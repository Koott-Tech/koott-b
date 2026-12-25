#!/usr/bin/env node
/**
 * Load the koott.in content backup (data/wix-backup-2026-12-10/: capture.js, then refresh.js) into the local
 * database, or the koott-demo Supabase project (story 15.2). Run after migrations 0042 and 0062.
 *
 *   images    every file in images/ -> Storage bucket blog-images, under wix-backup/<file>
 *             (served by GET /api/images/blog-images/wix-backup/<file>); a file already there
 *             is not uploaded again. Every image URL in the rows below points at that copy.
 *   authors   blog_authors, one per captured /members-area/<slug>/profile page (name, title,
 *             avatar). A post whose author has no live profile page keeps author_name only.
 *   categories blog_categories (slug, label, description, position)
 *   posts     blogs, matched on slug: title, excerpt, content (clean HTML), structured_content
 *             (blocks), cover, author, tags / categories (labels), dates, read time, SEO title
 *             and description, source_url; status published; created_at = the live publish
 *             date so lists keep the live order; wix_post_id, the live feed's guid (check-ids.js). blog_post_categories: exactly the live links.
 *   events    event_pages, matched on slug: title, dates, published, SEO text; content.wix_event
 *             holds the rest (location, image, long description); other content keys are kept.
 *   jobs      careers, matched on slug: title, description (markdown-ish: "## " sections,
 *             "- " / "1. " lists), location, employment_type, status open, SEO text;
 *             content.wix_job holds the sections as blocks; other content keys are kept.
 *   Idempotent: rows are upserted on slug and only written when a value differs, so a second
 *   run reports everything unchanged.
 *
 * Targets (anything else is refused; PRODUCTION CAN NEVER BE ONE, even named explicitly):
 *   local (default)  database postgresql://postgres:postgres@127.0.0.1:54322/postgres (or
 *                    LOCAL_DATABASE_URL, which must be on this machine) and Storage at the .env
 *                    Supabase URL, which must be 127.0.0.1 / localhost (service role key from .env).
 *   --target demo    the koott-demo project only (ref pbbvlopspprdjmqsksrw): database through
 *                    its pooler as postgres.<ref> with PGPW (read it from the Keychain inside the
 *                    command; never print it), Storage at https://<ref>.supabase.co with
 *                    DEMO_SUPABASE_SERVICE_ROLE_KEY. SUPABASE_REF, if set, must be the demo ref.
 *   Production refs (radviiokxmrzwzwxxssd, and the older iylutfwntoqcnqnjdnnp) are refused
 *   wherever they appear: --target, --ref, SUPABASE_REF, the Supabase URL or a database URL.
 *
 *   node scripts/wix-backup/load.js                 apply (local)
 *   node scripts/wix-backup/load.js --dry-run       show what would change, write nothing
 *   PGPW=… DEMO_SUPABASE_SERVICE_ROLE_KEY=… node scripts/wix-backup/load.js --target demo   (only after CI is green)
 *   node scripts/wix-backup/load.js --dir data/wix-backup-<date>
 *
 * Prints slugs and counts; no personal data (the bundle holds none beyond public author names).
 */
const fs = require('fs');
const path = require('path');
const { blocksToHtml, blocksToMarkdown, imagesIn } = require('./richContent');
const { squash } = require('./html');
const { isLibrary, withoutLibrary } = require('./library');

const DEFAULT_DIR = path.join(__dirname, '..', '..', 'data', 'wix-backup-2026-12-10');
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const LOCAL_DB = 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';
const BUCKET = 'blog-images';
const PREFIX = 'wix-backup';
const SITE = 'https://www.koott.in';

/** Production Supabase projects. Never a target, whatever the arguments say. */
const PRODUCTION_REFS = Object.freeze(['radviiokxmrzwzwxxssd', 'iylutfwntoqcnqnjdnnp']);

/** The one hosted project this loader may write. */
const DEMO = Object.freeze({
  project: 'koott-demo',
  ref: 'pbbvlopspprdjmqsksrw',
  hosts: ['aws-0-ap-south-1.pooler.supabase.com', 'aws-1-ap-south-1.pooler.supabase.com'],
  port: 5432,
});

function arg(name, argv = process.argv) {
  const i = argv.indexOf(name);
  return i > -1 ? argv[i + 1] : null;
}

const hostOf = (u) => { try { return new URL(u).hostname; } catch { return ''; } };

/** A production ref anywhere in what this run was given, or null. */
function productionRefIn(argv, env) {
  const seen = [
    ...argv,
    env.SUPABASE_REF, env.SUPABASE_URL, env.NEXT_PUBLIC_SUPABASE_URL, env.LOCAL_DATABASE_URL, env.DATABASE_URL,
  ].filter(Boolean).map(String);
  return PRODUCTION_REFS.find((ref) => seen.some((s) => s.includes(ref))) || null;
}

/**
 * Where this run writes, or why it may not. Pure.
 * @returns {{ ok: true, kind: 'local'|'demo', ... } | { ok: false, reason: string }}
 */
function resolveTarget(argv = process.argv, env = process.env) {
  const prod = productionRefIn(argv, env);
  if (prod) return { ok: false, reason: `"${prod}" is a production Supabase project. Production is never a target (the import there waits on OQ-4).` };
  const asked = argv.includes('--target') ? String(arg('--target', argv) ?? '') : 'local';
  if (argv.includes('--ref') && arg('--ref', argv) !== DEMO.ref) {
    return { ok: false, reason: `--ref "${arg('--ref', argv)}" is not the ${DEMO.project} project.` };
  }
  if (asked === 'local') {
    const url = env.NEXT_PUBLIC_SUPABASE_URL || env.SUPABASE_URL || '';
    const host = hostOf(url);
    if (!LOCAL_HOSTS.has(host)) return { ok: false, reason: `Supabase URL host is "${host || '(none)'}", not 127.0.0.1/localhost.` };
    const dbUrl = env.LOCAL_DATABASE_URL || LOCAL_DB;
    if (!LOCAL_HOSTS.has(hostOf(dbUrl))) return { ok: false, reason: `LOCAL_DATABASE_URL host is "${hostOf(dbUrl) || '(none)'}", not this machine.` };
    if (!env.SUPABASE_SERVICE_ROLE_KEY) return { ok: false, reason: 'SUPABASE_SERVICE_ROLE_KEY is not set.' };
    return { ok: true, kind: 'local', storageUrl: url, storageKey: env.SUPABASE_SERVICE_ROLE_KEY, db: { connectionString: dbUrl }, label: `local (${host})` };
  }
  if (asked === 'demo') {
    if (env.SUPABASE_REF && env.SUPABASE_REF !== DEMO.ref) {
      return { ok: false, reason: `SUPABASE_REF "${env.SUPABASE_REF}" is not the ${DEMO.project} project. Only ${DEMO.ref} can be a hosted target.` };
    }
    if (!env.PGPW) return { ok: false, reason: 'PGPW (the koott-demo database password) is not set.' };
    if (!env.DEMO_SUPABASE_SERVICE_ROLE_KEY && !argv.includes('--no-images')) {
      return { ok: false, reason: 'DEMO_SUPABASE_SERVICE_ROLE_KEY (koott-demo service role, for Storage) is not set.' };
    }
    return {
      ok: true, kind: 'demo', ref: DEMO.ref, hosts: [...DEMO.hosts], port: DEMO.port, user: `postgres.${DEMO.ref}`,
      storageUrl: `https://${DEMO.ref}.supabase.co`, storageKey: env.DEMO_SUPABASE_SERVICE_ROLE_KEY,
      label: `${DEMO.project} (${DEMO.ref})`,
    };
  }
  return { ok: false, reason: `Unknown --target "${asked}". Use local (default) or demo.` };
}

// ── rows from the bundle (pure) ──────────────────────────────────────────────────

/** The URL the API serves a bundle image at. */
const imageUrl = (file) => (file ? `/api/images/${BUCKET}/${PREFIX}/${file}` : null);
const srcFor = (b) => imageUrl(b.file);
const own = (image) => imageUrl(image?.file);
const tidy = (s) => (s == null ? null : squash(s) || null);

/**
 * Blocks with each image's src pointing at our copy. With the copies of this loader the Wix URL is kept
 * as source_url; with `at` (the list of story 8.3, new-load.js) no Wix address stays.
 */
function localBlocks(blocks, at = null) {
  const fix = (bs) => (bs || []).map((b) => {
    if (b.type === 'image') return at ? { ...b, src: at(b) } : { ...b, src: imageUrl(b.file), source_url: b.src };
    if (b.type === 'list') return { ...b, items: b.items.map((it) => (it.blocks ? { ...it, blocks: fix(it.blocks) } : it)) };
    return b;
  });
  return fix(blocks);
}

function authorRow(m, at = own) {
  return {
    slug: m.slug,
    wix_member_id: m.wix_member_id || null,
    name: m.name,
    title: m.title || null,
    bio: m.about || null,
    avatar_url: at(m.avatar),
    source_url: `${SITE}${m.url}`,
  };
}

function categoryRow(c, at = own) {
  return {
    slug: c.slug,
    label: c.label,
    description: c.description || null,
    display_position: Number.isInteger(c.display_position) ? c.display_position : null,
    wix_id: c.wix_id || null,
    cover_image_url: at(c.cover),
    seo_title: tidy(c.seo?.title),
    seo_description: tidy(c.seo?.description),
    source_url: `${SITE}${c.url}`,
  };
}

function postRow(p, authorSlugs, at = null) {
  const blocks = localBlocks(p.blocks, at);
  return {
    slug: p.slug,
    // Left out when the backup has none, so a load never empties one.
    ...(p.wix_post_id && { wix_post_id: p.wix_post_id }),
    title: p.title,
    excerpt: tidy(p.excerpt),
    content: blocksToHtml(p.blocks, at || srcFor),
    structured_content: blocks,
    content_images: imagesIn(blocks).map((b) => b.src).filter(Boolean),
    featured_image_url: (at || own)(p.cover),
    author_name: p.author?.name || null,
    author_slug: p.author?.slug && authorSlugs.has(p.author.slug) ? p.author.slug : null,
    status: 'published',
    tags: (p.tags || []).map((t) => t.label),
    categories: (p.categories || []).map((c) => c.label),
    read_time_minutes: p.read_time_minutes || 5,
    seo_title: tidy(p.seo_title),
    seo_description: tidy(p.seo_description),
    canonical_url: null,
    published_at: p.published_at,
    created_at: p.published_at,
    modified_at: p.modified_at || null,
    source_url: `${SITE}${p.url}`,
  };
}

function eventRow(e, at = null) {
  return {
    slug: e.slug,
    title: e.title,
    is_published: true,
    seo_title: tidy(e.seo?.title),
    seo_description: tidy(e.seo?.description),
    starts_at: e.start || null,
    ends_at: e.end || null,
    source_url: `${SITE}${e.url}`,
    wix_event: {
      title: e.title,
      description: e.description,
      about: e.about,
      start: e.start,
      end: e.end,
      time_zone: e.time_zone,
      schedule_tbd: e.schedule_tbd,
      when_text: e.when_text,
      location: e.location,
      attendance_mode: e.attendance_mode,
      event_status: e.event_status,
      registration: e.registration,
      image_url: (at || own)(e.image),
      image: e.image ? { width: e.image.width, height: e.image.height, alt: e.image.alt || '' } : null,
      blocks: localBlocks(e.blocks, at),
      html: blocksToHtml(e.blocks, at || srcFor),
      source_url: `${SITE}${e.url}`,
    },
  };
}

function jobRow(j, at = null) {
  const sections = j.sections.map((s) => ({ heading: s.heading, blocks: localBlocks(s.blocks, at) }));
  return {
    slug: j.slug,
    title: j.title,
    description: j.sections.map((s) => `## ${s.heading}\n\n${blocksToMarkdown(s.blocks, at || srcFor)}`).join('\n\n'),
    location: j.location || null,
    employment_type: j.job_type || null,
    status: 'open',
    seo_title: tidy(j.seo?.title),
    seo_description: tidy(j.seo?.description),
    source_url: `${SITE}${j.url}`,
    wix_job: { labels: j.labels, sections, source_url: `${SITE}${j.url}` },
  };
}

function readBundle(dir) {
  const read = (n) => JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8'));
  return {
    posts: read('posts.json').items,
    categories: read('categories.json').items,
    members: read('members.json').items,
    events: read('events.json').items,
    jobs: read('jobs.json').items,
    images: read('images.json').items,
  };
}

/**
 * Every row the bundle gives, per table. Pure. `at(image)` says where our copy of an image is; left out,
 * it is the one this loader uploads. `library(name)` says what becomes of a picture of Wix's own library
 * (library.js): it goes, unless the caller has a replacement.
 */
function plan(given, at, library) {
  const bundle = withoutLibrary(given, library);
  const authors = bundle.members.map((m) => authorRow(m, at));
  const authorSlugs = new Set(authors.map((a) => a.slug));
  return {
    authors,
    categories: bundle.categories.map((c) => categoryRow(c, at)),
    posts: bundle.posts.map((p) => postRow(p, authorSlugs, at)),
    links: bundle.posts.map((p) => ({ post: p.slug, categories: (p.categories || []).map((c) => c.slug) })),
    events: bundle.events.map((e) => eventRow(e, at)),
    jobs: bundle.jobs.map((j) => jobRow(j, at)),
  };
}

// ── writing ──────────────────────────────────────────────────────────────────────

/** jsonb columns per table (blogs.content is text: the post HTML). */
const JSONB = {
  blogs: new Set(['structured_content', 'content_images', 'tags', 'categories']),
  event_pages: new Set(['content']),
  careers: new Set(['content']),
};
const TIMESTAMPS = new Set(['published_at', 'created_at', 'modified_at', 'starts_at', 'ends_at']);

/** Of these only the keys we give are set. The database does it, so that every other value stays to the last digit. */
const OTHERS_KEYS_STAY = { event_pages: 'content', careers: 'content' };

/** Upsert on slug; writes only when a value differs. -> 'inserted' | 'updated' | 'unchanged' */
async function upsert(client, table, row) {
  const cols = Object.keys(row);
  const jsonb = JSONB[table] || new Set();
  const val = (c) => (jsonb.has(c) ? JSON.stringify(row[c]) : row[c]);
  const cast = (c, i) => `$${i + 1}${jsonb.has(c) ? '::jsonb' : TIMESTAMPS.has(c) ? '::timestamptz' : ''}`;
  const sets = cols.filter((c) => c !== 'slug');
  const to = (c) => (c === OTHERS_KEYS_STAY[table] ? `coalesce(nullif(${table}."${c}", 'null'), '{}') || excluded."${c}"` : `excluded."${c}"`);
  const sql = `insert into public.${table} (${cols.map((c) => `"${c}"`).join(', ')})
    values (${cols.map(cast).join(', ')})
    on conflict (slug) do update set ${sets.map((c) => `"${c}" = ${to(c)}`).join(', ')}
    where (${sets.map((c) => `${table}."${c}"`).join(', ')}) is distinct from (${sets.map(to).join(', ')})
    returning id, (xmax = 0) as inserted`;
  const { rows } = await client.query(sql, cols.map(val)).catch((e) => { throw new Error(`${table} "${row.slug}": ${e.message}${e.detail ? ` (${e.detail})` : ''}`, { cause: e }); });
  if (!rows.length) return 'unchanged';
  return rows[0].inserted ? 'inserted' : 'updated';
}

/** Our keys can only be set in an object: a content that is a text, a number or a list stops the load. */
async function contentsAreObjects(client, table, slugs) {
  const { rows } = await client.query(`select slug, jsonb_typeof(content) as is from public.${table} where slug = any($1) and jsonb_typeof(content) not in ('object', 'null') order by slug`, [slugs]);
  if (rows.length) throw new Error(`the column content holds no object, so nothing can be added to it: ${rows.map((r) => `${table} "${r.slug}" (${r.is})`).join(', ')}`);
}

async function connect(target) {
  const { Client } = require('pg');
  if (target.kind === 'local') {
    const c = new Client(target.db);
    await c.connect();
    return c;
  }
  for (const host of target.hosts) {
    const c = new Client({
      host, port: target.port, user: target.user, password: process.env.PGPW, database: 'postgres',
      ssl: { rejectUnauthorized: false }, connectionTimeoutMillis: 10000,
    });
    try { await c.connect(); return c; } catch (e) { console.log(`${host}: ${e.message}`); }
  }
  throw new Error('could not reach the koott-demo pooler');
}

const MIME = { '.webp': 'image/webp', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.avif': 'image/avif' };

async function uploadImages(target, dir, images, dry) {
  const { createClient } = require('@supabase/supabase-js');
  const sb = createClient(target.storageUrl, target.storageKey, { auth: { persistSession: false } });
  const storage = require('../../utils/storage').withClient(sb); // AD-17: storage only through utils/storage
  const there = new Set();
  for (let offset = 0; ; offset += 1000) {
    const { data, error } = await storage.list(BUCKET, PREFIX, { limit: 1000, offset });
    if (error) throw new Error(`storage list: ${error.message}`);
    (data || []).forEach((o) => there.add(o.name));
    if (!data || data.length < 1000) break;
  }
  let uploaded = 0;
  const missingLocal = [];
  for (const img of images) {
    if (there.has(img.file)) continue;
    const file = path.join(dir, 'images', img.file);
    if (!fs.existsSync(file)) { missingLocal.push(img.file); continue; }
    if (!dry) {
      const { error } = await storage.put(BUCKET, `${PREFIX}/${img.file}`, fs.readFileSync(file), {
        contentType: MIME[path.extname(img.file).toLowerCase()] || 'application/octet-stream', upsert: false, cacheControl: '31536000',
      });
      if (error && !/exists/i.test(error.message)) throw new Error(`upload ${img.file}: ${error.message}`);
    }
    uploaded += 1;
  }
  return { already: there.size, uploaded, missingLocal };
}

/**
 * Every row of the plan, in the transaction that is open. `count(table, how)` hears of each row.
 * A row with the same address (slug) is replaced in place and keeps its id; every other row stays.
 */
async function writeRows(client, rows, count, out) {
  for (const a of rows.authors) count('blog_authors', await upsert(client, 'blog_authors', a));
  for (const c of rows.categories) count('blog_categories', await upsert(client, 'blog_categories', c));
  for (const p of rows.posts) count('blogs', await upsert(client, 'blogs', p));

  // post <-> category: exactly the live links for the posts in the bundle
  const { rows: ids } = await client.query('select id, slug from public.blogs where slug = any($1)', [rows.posts.map((p) => p.slug)]);
  const { rows: cats } = await client.query('select id, slug from public.blog_categories where slug = any($1)', [rows.categories.map((c) => c.slug)]);
  const postId = new Map(ids.map((r) => [r.slug, r.id]));
  const catId = new Map(cats.map((r) => [r.slug, r.id]));
  let added = 0; let removed = 0;
  for (const l of rows.links) {
    const bid = postId.get(l.post);
    const want = l.categories.map((s, i) => ({ id: catId.get(s), position: i })).filter((x) => x.id);
    const del = await client.query('delete from public.blog_post_categories where blog_id = $1 and not (category_id = any($2::uuid[]))', [bid, want.map((w) => w.id)]);
    removed += del.rowCount;
    for (const w of want) {
      const ins = await client.query(`insert into public.blog_post_categories (blog_id, category_id, position) values ($1, $2, $3)
        on conflict (blog_id, category_id) do update set position = excluded.position where blog_post_categories.position <> excluded.position`, [bid, w.id, w.position]);
      added += ins.rowCount;
    }
  }
  out(`blog_post_categories: ${added} added/moved, ${removed} removed`);

  await contentsAreObjects(client, 'event_pages', rows.events.map((e) => e.slug));
  for (const { wix_event, ...e } of rows.events) {
    const content = { seo_title: e.seo_title, seo_description: e.seo_description, wix_event };
    count('event_pages', await upsert(client, 'event_pages', { ...e, content }));
  }
  await contentsAreObjects(client, 'careers', rows.jobs.map((j) => j.slug));
  for (const { wix_job, ...j } of rows.jobs) {
    count('careers', await upsert(client, 'careers', { ...j, content: { wix_job } }));
  }
}

async function main() {
  require('dotenv').config({ quiet: true });
  const target = resolveTarget();
  if (!target.ok) {
    console.error(`Refusing to run: ${target.reason} Nothing done.`);
    process.exit(2);
  }
  const dry = process.argv.includes('--dry-run');
  const dir = path.resolve(arg('--dir') || DEFAULT_DIR);
  const bundle = readBundle(dir);
  const rows = plan(bundle);
  console.log(`target: ${target.label}${dry ? ' [dry run]' : ''}; bundle ${path.relative(process.cwd(), dir)}`);

  if (!process.argv.includes('--no-images')) {
    const images = bundle.images.filter((i) => !isLibrary(i.wix_media_id)); // library.js: never stored
    const r = await uploadImages(target, dir, images, dry);
    console.log(`images: ${images.length} in bundle without Wix's library; ${r.uploaded} ${dry ? 'would be ' : ''}uploaded; ${images.length - r.uploaded - r.missingLocal.length} already in ${BUCKET}/${PREFIX}`);
    if (r.missingLocal.length) {
      console.error(`  ${r.missingLocal.length} image file(s) not in ${dir}/images: run scripts/wix-backup/fetch-images.js first (it re-downloads them from images.json). Nothing written.`);
      process.exit(1);
    }
  }

  const client = await connect(target);
  const tally = {};
  const count = (table, how) => { tally[table] = tally[table] || { inserted: 0, updated: 0, unchanged: 0 }; tally[table][how] += 1; };
  try {
    await client.query('begin');
    await writeRows(client, rows, count, (line) => console.log(line));
    if (dry) await client.query('rollback'); else await client.query('commit');
  } catch (e) {
    await client.query('rollback').catch(() => {});
    console.error(`stopped, nothing written: ${e.message}`);
    process.exitCode = 1;
  } finally {
    await client.end();
  }
  Object.entries(tally).forEach(([t, c]) => console.log(`${t.padEnd(16)} ${c.inserted} inserted, ${c.updated} updated, ${c.unchanged} unchanged${dry ? ' (dry run, rolled back)' : ''}`));
  const noProfile = rows.posts.filter((p) => !p.author_slug).map((p) => p.slug);
  if (noProfile.length) console.log(`posts whose author has no live profile page (author_name only): ${noProfile.length}`);
}

if (require.main === module) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}

module.exports = {
  upsert, writeRows, resolveTarget, productionRefIn, plan, readBundle, authorRow, categoryRow, postRow, eventRow, jobRow, localBlocks, imageUrl,
  PRODUCTION_REFS, DEMO,
};
