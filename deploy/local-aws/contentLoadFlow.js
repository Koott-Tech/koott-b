#!/usr/bin/env node
/**
 * Proves the load of the live site's content (parallel AWS story 8.3, criteria 2 to 4) on a real Postgres:
 *
 *   node deploy/local-aws/contentLoadFlow.js          about two minutes
 *
 *   1  a database made by the migrations, empty: report, write, write again; numbers against the backup.
 *      The real API runs beside it and has the empty lists in its memory: right after the load it gives the
 *      full ones, before the site is told; and what is said when the API or the site cannot be told
 *   2  a database that began as production's structure, with made-up rows in every shape: what the load
 *      respects, every other table compared row by row, the leftovers, undo to the last value
 *   3  the copy from the old database, as a subscription of Postgres: running, then stopped
 *
 * The list of our own files is the real one (data/wix-files.json), and the store is a stand-in that has them
 * all; the files themselves are proved by wixFilesFlow.js and wixFilesReal.js. It starts two Postgres stacks of its own and
 * removes them at the end, pass or fail.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');
const stack = require('./stack');
const { ownRun } = require('./ownRun');
const { processes, running } = require('./bookingFlow');
const { productionRows, insertRows, id } = require('./productionRows');
const { loadProduction } = require('../../scripts/production-upgrade/structure');

const run1 = ownRun('koott-content-load', { plain: [55694, 55695], ports: { api: 55705, nowhere: 55706 } });
const run2 = ownRun('koott-content-load-old', { plain: [55696, 55697] });
const EMPTY = run1.plain;
const UPGRADED = Object.assign(run2.plain, { production: true });
const ROOT = path.join(__dirname, '..', '..');
run1.atEnd(() => { for (const child of running) child.kill('SIGKILL'); });

/** What the API keeps in its memory for ten minutes, and how many rows each answer has. */
const LISTS = { posts: '/api/blogs?limit=100', categories: '/api/blogs/categories', authors: '/api/blogs/authors', therapists: '/api/public/psychologists' };
const HOOK_SECRET = crypto.randomBytes(24).toString('hex');
const HOOK = `http://127.0.0.1:${run1.ports.api}/api/internal/listing-changed`;

/** koott-b itself (`node server.js`) on a database of this run; it can reach nothing else. */
async function startApi(db) {
  const secret = () => crypto.randomBytes(24).toString('hex');
  const nowhere = `http://127.0.0.1:${run1.ports.nowhere}`;
  const ports = [EMPTY.dbPort, EMPTY.restPort, run1.ports.api];
  const settings = {
    PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: run1.folder, TZ: 'UTC', NODE_ENV: 'production', KOOTT_ENV: 'local', LOG_LEVEL: 'info', LIVE_JOBS: 'off',
    DATABASE_URL: db.DATABASE_URL, DATABASE_API_URL: db.DATABASE_API_URL, DATABASE_API_KEY: db.DATABASE_API_KEY, STORAGE_URL: nowhere, STORAGE_KEY: secret(), AUTH_URL: nowhere, AUTH_KEY: secret(),
    JWT_SECRET: secret(), FRONTEND_URL: 'https://site.example.invalid', ALLOWED_ORIGINS: 'https://site.example.invalid', LISTING_WEBHOOK_SECRET: HOOK_SECRET,
    RAZORPAY_TEST_KEY_ID: 'rzp_test_none', RAZORPAY_TEST_KEY_SECRET: secret(), RAZORPAY_TEST_WEBHOOK_SECRET: secret(), EMAILS_OFF: 'on', EMAIL_USER: 'koott@example.invalid', EMAIL_PASSWORD: 'none',
    GOOGLE_CLIENT_ID: 'proof.apps.example.invalid', GOOGLE_CLIENT_SECRET: secret(), GOOGLE_REFRESH_TOKEN: secret(), GOOGLE_OAUTH_REDIRECT_URI: 'https://site.example.invalid/oauth', FLOW_PORTS: ports.join(','),
  };
  const api = await processes({ settings, ports, dir: run1.folder, guardLog: path.join(run1.folder, 'outside.log'), name: 'content-load' }).api(run1.ports.api);
  await api.ready;
  return api;
}
/** The first list in an answer, whatever its key. */
const listIn = (v) => (Array.isArray(v) ? v : v && typeof v === 'object' ? Object.values(v).map(listIn).find(Boolean) : undefined);
async function lists() {
  const all = {};
  for (const [what, at] of Object.entries(LISTS)) {
    const res = await fetch(`http://127.0.0.1:${run1.ports.api}${at}`, { signal: AbortSignal.timeout(20000) });
    all[what] = [res.status, listIn(await res.json())?.length, res.headers.get('x-cache')];
  }
  return all;
}

let failed = 0;
const say = (ok, what, detail = '') => { if (!ok) failed += 1; console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok ? '' : `\n     ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`); };
const sha = (v) => crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex');

/** Every row of every table, as text. */
async function everything(client) {
  const { rows } = await client.query("select c.relname::text as t from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind = 'r' order by 1");
  const all = {};
  for (const { t } of rows) all[t] = (await client.query(`select to_jsonb(x)::text as r from public."${t}" x order by 1`)).rows.map((r) => r.r);
  return all;
}
const unlike = (a, b) => Object.keys({ ...a, ...b }).filter((t) => sha(a[t]) !== sha(b[t]));

async function main() {
  Object.keys(process.env).filter((k) => /^AWS_|URL$|^S3_|SUPABASE/.test(k)).forEach((k) => { delete process.env[k]; });
  const work = path.join(run1.folder, 'files');
  fs.mkdirSync(work);
  const clients = [];
  const open = async (url) => { const c = new Client({ connectionString: url }); c.on('error', () => {}); await c.connect(); clients.push(c); return c; };
  try {
    const { collect, readList } = require('../../scripts/wix-backup/import-files');
    const { run, load, sharedColumns } = require('../../scripts/wix-backup/new-load');
    const { PICTURES, isLibrary } = require('../../scripts/wix-backup/library');
    const { readBundle } = require('../../scripts/wix-backup/load');
    const bundleDir = path.join(ROOT, 'data', fs.readdirSync(path.join(ROOT, 'data')).filter((n) => n.startsWith('wix-backup-')).sort().at(-1));
    const pagesFile = path.join(ROOT, 'data', fs.readdirSync(path.join(ROOT, 'data')).filter((n) => n.startsWith('live-therapists-')).sort().at(-1));
    const bundle = readBundle(bundleDir);
    const pages = JSON.parse(fs.readFileSync(pagesFile, 'utf8')).therapists;
    const { files } = await collect([bundleDir, pagesFile, path.join(ROOT, 'data', 'wix-more-files.txt')]);
    const ours = readList(path.join(ROOT, 'data', 'wix-files.json'));
    // Part 1 begins with the 11 pictures of Wix's own library open, as they were before their replacements were named.
    const OPEN = Object.fromEntries(Object.keys(PICTURES).map((name) => [name, { by: null }]));
    const list = { ...ours, ...Object.fromEntries(Object.keys(PICTURES).map((name) => [name, { replace: true }])) };
    say([...files.keys()].every((name) => list[name]), '0: the list of our own files has every one that the backups name', [...files.keys()].filter((name) => !list[name]));
    const listFile = path.join(work, 'list.json');
    fs.writeFileSync(listFile, JSON.stringify(list));
    const gone = new Set();
    let looked = 0;
    let meanwhile = null; // done once, while a load holds its tables
    const storage = { look: async (bucket, key) => { looked += 1; if (meanwhile) { const now = meanwhile; meanwhile = null; await now(); } return gone.has(key) ? { data: null, error: { message: 'Object not found' } } : { data: { size: 1 }, error: null }; } };
    let told = 0;
    let onTold = async () => ({ status: 200 }); // the site: it is told, and reads
    let library = OPEN;
    const loader = (url) => async (...argv) => {
      const said = [];
      const from = Date.now();
      const code = await run({ argv: [argv[0], '--target', 'local', '--list', listFile, ...argv.slice(1)], env: { KOOTT_ENV: 'local', NODE_ENV: 'development', DATABASE_URL: url }, out: (l) => said.push(l), storage, library, refresh: async () => { told += 1; return onTold(); } });
      const text = said.join('\n');
      return { code, text, ms: Date.now() - from, word: /write --code (\w+)/.exec(text)?.[1], problems: said.filter((l) => l.startsWith('PROBLEM')) };
    };
    const show = (r) => console.log(r.text.split('\n').map((l) => `       ${l.slice(0, 230)}`).join('\n'));
    const count = async (c, sql, p) => Number((await c.query(`select count(*) as n from ${sql}`, p)).rows[0].n);

    // ── 1: empty ──
    const one = stack.start(EMPTY, { stdio: 'ignore' });
    const a = await open(one.DATABASE_URL);
    const loadA = loader(one.DATABASE_URL);
    const people = pages.filter((p) => !['neeraja-s-mahesh', 'renima-k-prema-1'].includes(p.slug) && p.found_by !== 'refresh');
    const { REFERENCE, splitName } = require('../../scripts/live-therapists/match');
    for (const p of people) { const n = splitName(REFERENCE[p.slug] || p.name); await a.query('insert into public.psychologists (first_name, last_name, email) values ($1, $2, $3)', [n.first_name, n.last_name, `${p.slug}@example.invalid`]); }
    const empty = await everything(a);
    const first = await loadA('report');
    show(first);
    say(first.code === 0 && first.word, '1: the report ends well and gives a code');
    say(!unlike(empty, await everything(a)).length, '1: and wrote nothing', unlike(empty, await everything(a)));
    say((await loadA('write', '--code', '000000000000')).code === 1 && !unlike(empty, await everything(a)).length, '1: another code writes nothing');
    const [lost] = Object.values(list).filter((e) => e.path).map((e) => e.path.split('/').slice(4).join('/'));
    gone.add(lost);
    const without = await loadA('write', '--code', first.word);
    say(without.code === 1 && without.problems.length === 1 && without.problems[0].includes(lost) && !unlike(empty, await everything(a)).length, '1: a picture that is not in the store stops it', without.problems);
    gone.clear();
    // A trigger that nobody here knows, writing in a table that is none of ours.
    await a.query(`create table public.zz_elsewhere (id uuid); create function public.zz_elsewhere() returns trigger language plpgsql as $$ begin insert into public.zz_elsewhere values (new.id); return new; end $$;
      create trigger zz_elsewhere after insert on public.blogs for each row execute function public.zz_elsewhere()`);
    const elsewhere = await loadA('write', '--code', first.word);
    say(elsewhere.code === 1 && elsewhere.problems.length === 1 && /would write in zz_elsewhere$/.test(elsewhere.problems[0]), '1: a write in a table that is not one of the load\'s stops it', elsewhere.problems);
    await a.query('drop function public.zz_elsewhere() cascade; drop table public.zz_elsewhere');
    say(!unlike(empty, await everything(a)).length, '1: and nothing was written', unlike(empty, await everything(a)));
    const api = await startApi(one);
    const noAddress = await loadA('tell');
    say(noAddress.code === 2 && /no address for it/.test(noAddress.text) && /setListingWebhook\.js/.test(noAddress.text) && told === 0, '1: without the API\'s address in the database it says so, and the site is not told', noAddress.text);
    await a.query("insert into public.internal_webhooks (name, url, secret) values ('listing_changed', $1, $2)", [HOOK, HOOK_SECRET]);
    await lists();
    const kept = await lists();
    say(Object.values(kept).every(([status, n, from]) => status === 200 && n === 0 && from === 'HIT'), `1: the running API holds the lists from before: ${JSON.stringify(kept)}`, kept);
    let atTold = null;
    onTold = async () => { atTold = await lists(); return { status: 200 }; };
    const wrote = await loadA('write', '--code', first.word);
    const atOnce = await lists();
    say(atTold?.posts[1] === Math.min(bundle.posts.length, 100) && atTold.categories[1] === bundle.categories.length && atTold.authors[1] === bundle.members.length && atTold.therapists[1] === pages.length
      && Object.entries(atOnce).every(([what, x]) => x[1] === atTold[what][1]), `1: when the site is told, the same API already gives the full lists: ${JSON.stringify(atTold)}`, { atTold, atOnce });
    say(wrote.code === 0 && /Written\./.test(wrote.text) && told === 1, `1: written in ${(wrote.ms / 1000).toFixed(1)} s (${looked} looks at the store so far), and the site was told once`, wrote.text);
    const full = await everything(a);
    // The API or the site cannot be told: the rows stay, the command says what to do, and ends with 2.
    onTold = async () => ({ status: 200 });
    const hookTo = (url, secret) => a.query("update public.internal_webhooks set url = $1, secret = $2 where name = 'listing_changed'", [url, secret]);
    await hookTo(HOOK, 'another-secret');
    const refused = await loadA('tell');
    await hookTo(`http://127.0.0.1:${run1.ports.nowhere}/made-up`, HOOK_SECRET);
    const silentApi = await loadA('tell');
    say([refused, silentApi].every((r) => r.code === 2 && /NOT FINISHED: the API/.test(r.text) && /setListingWebhook\.js/.test(r.text) && !/another-secret|made-up|internal\/|site was told/.test(r.text) && !r.text.includes(HOOK_SECRET)) && /status 401/.test(refused.text) && /start the API again/.test(silentApi.text) && told === 1, '1: an API that refuses or does not answer: said, what to do, exit code 2, no address or secret, and the site is not told', [refused.text, silentApi.text]);
    await hookTo(HOOK, HOOK_SECRET);
    onTold = async () => ({ error: 'unreachable' });
    const siteDown = await loadA('tell');
    onTold = async () => ({ status: 200 });
    const finished = await loadA('tell');
    say(siteDown.code === 2 && /NOT FINISHED: the site was not told \(unreachable\)/.test(siteDown.text) && finished.code === 0 && /The site was told/.test(finished.text), '1: the same for the site; then "tell" finishes it', [siteDown.text, finished.text]);
    say(!api.text.includes(HOOK_SECRET), '1: the secret is not in the API\'s log');
    told = 1;
    const links = bundle.posts.reduce((n, p) => n + new Set((p.categories || []).map((c) => c.slug).filter((s) => bundle.categories.some((c) => c.slug === s))).size, 0);
    const have = {
      posts: await count(a, 'public.blogs'), categories: await count(a, 'public.blog_categories'), authors: await count(a, 'public.blog_authors'), events: await count(a, 'public.event_pages'),
      jobs: await count(a, 'public.careers'), links: await count(a, 'public.blog_post_categories'),
      pages: await count(a, 'public.psychologists where slug is not null and shown_on_site and seo_title is not null and seo_description is not null'),
      intros: await count(a, 'public.psychologists where voice_intro_url is not null'),
    };
    const want = { posts: bundle.posts.length, categories: bundle.categories.length, authors: bundle.members.length, events: bundle.events.length, jobs: bundle.jobs.length, links, pages: pages.length, intros: 14 };
    say(sha(have) === sha(want), `1: the numbers are the backup's: ${JSON.stringify(have)}`, { have, want });
    say(!Object.values(full).flat().some((r) => /wixstatic\.com|wix:(image|audio|video):|supabase\.co/.test(r)), '1: no row names Wix or Supabase');
    const again = await loadA('report');
    const twice = await loadA('write', '--code', again.word);
    say(again.code === 0 && /No change\./.test(again.text) && twice.code === 0 && /Nothing to write/.test(twice.text) && !unlike(full, await everything(a)).length && told === 1, '1: a second run reports no change and changes nothing', again.text);
    const texts = (await a.query('select slug, seo_title, seo_description from public.psychologists order by slug')).rows;
    say(texts.every((t) => { const p = pages.find((x) => x.slug === t.slug); return p.title === t.seo_title && p.description === t.seo_description; }), '1: every therapist has the live page\'s address, title and description');

    // ── 1b: the pictures of Wix's own library ──
    const theirs = Object.keys(PICTURES);
    const [cover] = theirs.filter((t) => bundle.posts.some((p) => p.cover?.uri === t));
    const at = bundle.posts.find((p) => p.cover?.uri === cover);
    const postAt = async () => (await a.query('select id, title, slug, published_at::text, featured_image_url as cover, content, structured_content as blocks from public.blogs where slug = $1', [at.slug])).rows[0];
    const bare = await postAt();
    say(theirs.length === 11 && theirs.every((t) => first.text.includes(`${t}, from Wix's own library, to be replaced: `)), '1: the report names the 11 pictures of Wix\'s own library, with their posts');
    say(!Object.values(full).flat().some((r) => r.includes('11062b_')) && bare.cover === null && bare.title === at.title && bare.blocks.length === at.blocks.filter((x) => !isLibrary(x.uri)).length, '1: no row holds one: the post stays, its picture blocks are gone and its cover is empty');
    const inProduction = (pictures, files = list) => load(a, { target: ['production', 'x'], bundle, profiles: pages, list: files, answers: [], storage, code: null, out: () => {}, library: pictures });
    const openThere = (await inProduction(OPEN)).problems;
    say(openThere.length === 11 && openThere.every((p) => /to be replaced/.test(p)), '1: a load into production stops while they are open', openThere);
    say(!(await inProduction(Object.fromEntries(theirs.map((t) => [t, { by: null, leaveOut: 'made up' }])))).problems.length, '1: and not when each is to be left out');
    library = { ...OPEN, [cover]: { by: 'tea.jpg', alt: 'Tea' } };
    fs.writeFileSync(listFile, JSON.stringify({ ...list, [cover]: { path: '/api/images/static-files/site/tea.jpg', width: 70, height: 50, bytes: 1, type: 'image/jpeg', sha256: 'x' } }));
    const named = await loadA('report');
    const later = await loadA('write', '--code', named.word);
    const shown = await postAt();
    const place = at.blocks.filter((x) => !isLibrary(x.uri) || x.uri === cover).findIndex((x) => x.uri === cover);
    say(later.code === 0 && shown.id === bare.id && shown.cover === '/api/images/static-files/site/tea.jpg' && shown.blocks[place].src === shown.cover && shown.blocks[place].alt === 'Tea' && shown.content.includes(shown.cover), '1: a replacement named later stands in the same place after the next load', [later.text, shown.blocks[place]]);
    const [x1, x2] = [full, await everything(a)];
    say(JSON.stringify(unlike(x1, x2)) === '["blogs"]' && x2.blogs.filter((r) => !x1.blogs.includes(r)).length === 1, '1: and only that post changed', unlike(x1, x2));
    // The real replacements, with the list in git.
    library = PICTURES;
    fs.writeFileSync(listFile, JSON.stringify(ours));
    say(!(await inProduction(PICTURES, ours)).problems.length, '1: with the 11 real replacements nothing stops a load into production');
    const real = await loadA('report');
    const realIn = await loadA('write', '--code', real.word);
    const rows = (await a.query('select slug, featured_image_url as cover, structured_content as blocks from public.blogs')).rows;
    const wrong = bundle.posts.flatMap((p) => {
      const row = rows.find((r) => r.slug === p.slug);
      const as = (uri) => ours[uri].path;
      return [
        ...(isLibrary(p.cover?.uri) && row.cover !== as(p.cover.uri) ? [`${p.slug}: cover`] : []),
        ...p.blocks.flatMap((x, i) => (isLibrary(x.uri) && !(row.blocks[i]?.src === as(x.uri) && row.blocks[i].alt === PICTURES[x.uri].alt) ? [`${p.slug}: block ${i}`] : [])),
      ];
    });
    say(realIn.code === 0 && !wrong.length && !JSON.stringify(rows).includes('11062b_'), '1: each of the 11 shows our own picture in its place, with its description', wrong.length ? wrong : realIn.text);

    // ── 2: production's rows ──
    const two = stack.start(UPGRADED, { stdio: 'ignore' });
    const root = await open(two.DATABASE_URL.replace(/koott_owner:[^@]+/, `postgres:${two.DB_SUPERUSER_PASSWORD}`));
    const b = await open(two.DATABASE_URL);
    const loadB = loader(two.DATABASE_URL);
    await insertRows(root, productionRows(loadProduction()));
    const post = bundle.posts[0]; const job = bundle.jobs[0]; const event = bundle.events[0];
    const SUPA = 'https://abcdefghijklmnopqrst.supabase.co/storage/v1/object';
    await root.query('begin; set local session_replication_role = replica');
    await root.query("insert into public.blogs (id, slug, title, content) values ('00000000-0000-4000-8000-0000000000a1', $1, 'Other text', 'Other'), ('00000000-0000-4000-8000-0000000000a2', 'only-in-the-portal', 'Ours', 'Ours')", [post.slug]);
    await root.query(`insert into public.careers (id, slug, title, description, content) values ('00000000-0000-4000-8000-0000000000b1', $1, 'Other job', 'Other', '{"pay": 2.50}')`, [job.slug]);
    await root.query(`insert into public.event_pages (id, slug, title, is_published, content, updated_at) values ('00000000-0000-4000-8000-0000000000c1', $1, 'Other event', false, '{"cms_data": {"sessionJoinUrl": "https://example.invalid/join", "price": 1.50, "number": 12345678901234567890}}', '2025-01-02 03:04:05+00')`, [event.slug]);
    let n = 0;
    const person = async (slug, more = {}) => {
      n += 1;
      const name = splitName(REFERENCE[slug] || pages.find((p) => p.slug === slug).name);
      const row = { id: `00000000-0000-4000-8000-0000000d00${String(n).padStart(2, '0')}`, email: `person${n}@example.invalid`, first_name: name.first_name, last_name: name.last_name, area_of_expertise: 'Anxiety and stress, grief (loss)', updated_at: '2025-01-02 03:04:05+00', ...more };
      await root.query(`insert into public.psychologists (${Object.keys(row).join(', ')}) values (${Object.keys(row).map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(row));
      return row.id;
    };
    await root.query("insert into public.internal_webhooks (name, url, secret) values ('listing_changed', $1, $2)", [HOOK, HOOK_SECRET]);
    const [filled, doubled, onlyBegins, ...others] = people.map((p) => p.slug);
    const staffText = await person(filled, { seo_title: 'Written by staff', cover_image_url: `${SUPA}/public/profile-pictures/a%20b.webp`, voice_intro_url: `${SUPA}/public/therapist-voice/staff/x.mp3` });
    const twins = [await person(doubled), await person(doubled)];
    const begins = await person(onlyBegins, { last_name: `${splitName(REFERENCE[onlyBegins] || '').last_name}zzz` });
    for (const slug of others) await person(slug);
    await root.query('commit');
    const was = await everything(b);
    const plainPages = (r) => r.problems.filter((p) => !/Wix|Supabase|public |sign /.test(p));

    const asked = await loadB('report');
    show(asked);
    say(asked.code === 1 && !unlike(was, await everything(b)).length, '2: a report with open questions ends with an error and wrote nothing');
    say(asked.problems.some((p) => p.includes(doubled) && twins.every((t) => p.includes(t))), '2: two therapists of one name are listed with their ids, not guessed', asked.problems);
    say(asked.problems.some((p) => p.includes(onlyBegins) && p.includes(begins)), '2: so is one whose name only begins the same', asked.problems);
    say(/psychologists\.cover_image_url: 1 row\(s\) name a Supabase file; koott-b answers/.test(asked.text), '2: a Supabase picture that koott-b turns is counted, and is no error', asked.text);
    await b.query(`update public.users set profile_picture_url = 'https://static.wixstatic.com/media/a_b~mv2.png' where id = $1`, [id('users', 1)]);
    await b.query(`update public.receipts set pdf_url = '${SUPA}/sign/receipts/private-name.pdf?token=x' where id = $1`, [id('receipts', 1)]);
    const dirty = await loadB('report');
    say(['users.profile_picture_url: 1 row(s) name Wix', 'receipts.pdf_url: 1 row(s) name sign receipts'].every((t) => dirty.problems.some((p) => p.includes(t))) && !/private-name/.test(dirty.text), '2: one that nothing turns is an error with table, column and id, without the file\'s name', dirty.problems);
    await b.query('update public.users set profile_picture_url = null where id = $1', [id('users', 1)]);
    await b.query('update public.receipts set pdf_url = null where id = $1', [id('receipts', 1)]);

    // A content that is no object: nothing can be added to it, so the load stops and names the page.
    const silent = async (sql, p) => { await root.query('begin; set local session_replication_role = replica'); await root.query(sql, p); await root.query('commit'); };
    const contentWas = (await b.query('select content::text as c from public.event_pages where slug = $1', [event.slug])).rows[0].c;
    for (const [odd, is] of [['"a text"', 'string'], ['[{"a": 1}]', 'array']]) {
      await silent('update public.event_pages set content = $2::jsonb where slug = $1', [event.slug, odd]);
      const r = await loadB('report');
      say(r.code === 1 && r.text.includes(`event_pages "${event.slug}" (${is})`) && !r.word, `2: an event page whose content is ${odd} stops it and is named`, r.text);
    }
    await silent('update public.event_pages set content = $2::jsonb where slug = $1', [event.slug, contentWas]);

    const answers = ['--therapist', `${doubled}=${twins[1]}`, '--therapist', `${onlyBegins}=${begins}`];
    const before = await everything(b);
    const sure = await loadB('report', ...answers);
    show(sure);
    say(sure.code === 0 && sure.word, '2: with the two answers the report ends well', plainPages(sure));
    await b.query("update public.psychologists set seo_description = 'Changed in between' where id = $1", [staffText]);
    const late = await loadB('write', '--code', sure.word, ...answers);
    say(late.code === 1 && /Run the report again/.test(late.text), '2: something changed since the report: nothing is written', late.text);
    await root.query('begin; set local session_replication_role = replica');
    await root.query("update public.psychologists set seo_description = null, updated_at = '2025-01-02 03:04:05+00' where id = $1", [staffText]);
    await root.query('commit');
    await b.query('delete from public.listing_changes'); // the notices of those saves
    say(!unlike(before, await everything(b)).length, '2: (as before)', unlike(before, await everything(b)));
    // Staff at work: a save that is not finished stops the load; one that comes while it runs waits and stays.
    const staff = await open(two.DATABASE_URL.replace(/koott_owner:[^@]+/, `postgres:${two.DB_SUPERUSER_PASSWORD}`));
    await staff.query('begin');
    await staff.query("update public.event_pages set title = 'Half saved' where slug = $1", [event.slug]);
    const busy = await loadB('write', '--code', sure.word, ...answers);
    await staff.query('rollback');
    say(busy.code === 1 && /somebody is writing/.test(busy.text) && busy.ms < 9000 && !unlike(before, await everything(b)).length, `2: a save that is not finished stops it after ${(busy.ms / 1000).toFixed(1)} s, nothing written`, busy.text);
    let saved = null; let waited = null;
    meanwhile = async () => {
      let through = false;
      saved = staff.query("update public.psychologists set seo_title = 'Saved meanwhile' where id = $1", [staffText]).then(() => { through = true; });
      await new Promise((r) => { setTimeout(r, 700); });
      waited = !through;
    };
    const beside2 = await loadB('report', ...answers);
    await saved;
    say(beside2.code === 0 && beside2.word === sure.word && waited && (await b.query('select seo_title as s from public.psychologists where id = $1', [staffText])).rows[0].s === 'Saved meanwhile', '2: a save that comes while the load runs waits for its end, and then stays', [waited, beside2.text]);
    await silent("update public.psychologists set seo_title = 'Written by staff', updated_at = '2025-01-02 03:04:05+00' where id = $1", [staffText]);
    await b.query('delete from public.listing_changes'); // the notices of those saves
    say(!unlike(before, await everything(b)).length, '2: (as before)', unlike(before, await everything(b)));
    const done = await loadB('write', '--code', sure.word, ...answers);
    say(done.code === 0 && /Written\./.test(done.text), `2: written in ${(done.ms / 1000).toFixed(1)} s`, done.text);
    const after = await everything(b);
    const touched = unlike(before, after);
    say(touched.every((t) => ['blog_authors', 'blog_categories', 'blog_post_categories', 'blogs', 'careers', 'event_pages', 'psychologists', 'listing_changes'].includes(t)), `2: only these tables differ: ${touched.join(', ')}; ${Object.keys(before).length - touched.length} others are the same to the last value`);
    const get = async (t, i) => (await b.query(`select to_jsonb(x) as r from public.${t} x where id = $1`, [i])).rows[0]?.r;
    const [post1, post2, job1, event1, staff1, twin0, twin1] = [await get('blogs', '00000000-0000-4000-8000-0000000000a1'), await get('blogs', '00000000-0000-4000-8000-0000000000a2'), await get('careers', '00000000-0000-4000-8000-0000000000b1'), await get('event_pages', '00000000-0000-4000-8000-0000000000c1'), await get('psychologists', staffText), await get('psychologists', twins[0]), await get('psychologists', twins[1])];
    say(post1.title === post.title && job1.title === job.title && event1.title === event.title, '2: the live post, job and event replaced the matching ones, which keep their ids');
    say(post2.title === 'Ours' && event1.content.cms_data.sessionJoinUrl === 'https://example.invalid/join', '2: the portal\'s own post and an event\'s own content stay');
    const digits = (await b.query("select (select content::text from public.event_pages where slug = $1) || (select content::text from public.careers where slug = $2) as c", [event.slug, job.slug])).rows[0].c;
    say(['"price": 1.50', '"number": 12345678901234567890', '"pay": 2.50', '"wix_event"', '"wix_job"'].every((t) => digits.includes(t)), '2: and the numbers in it are the same to the last digit');
    say(staff1.seo_title === 'Written by staff' && staff1.seo_description && staff1.slug === filled && /supabase\.co/.test(staff1.voice_intro_url), '2: search text and a voice intro that staff filled in stay; what was empty is filled');
    say(twin0.slug === null && twin1.slug === doubled, '2: of the two of one name, the one that was named got the address');
    const olds = { ...sharedColumns() };
    const changedOld = []; const byId = (rows) => new Map(rows.map((r) => JSON.parse(r)).map((r) => [r.id, r]));
    for (const t of ['psychologists', 'event_pages']) {
      const x = byId(before[t]); const y = byId(after[t]);
      const old = loadProduction().tables.find((p) => p.name === t).columns.map((c) => c.split(' ')[0]);
      y.forEach((row, i) => { if (x.has(i)) old.filter((c) => JSON.stringify(x.get(i)[c]) !== JSON.stringify(row[c])).forEach((c) => changedOld.push(`${t}.${c}`)); });
    }
    const written = [...new Set(changedOld)].sort();
    say(written.every((c) => { const [t, x] = c.split('.'); return olds[t].includes(x); }) && !written.some((c) => /^psychologists\.(?!updated_at)/.test(c)), `2: columns of the old system changed on rows that were there: ${written.join(', ')}`);
    const added = byId(after.psychologists).size - byId(before.psychologists).size;
    const newOnes = [...byId(after.psychologists).values()].filter((r) => !byId(before.psychologists).has(r.id));
    say(added === pages.length - people.length && newOnes.every((r) => !r.is_active && !/^[{[]/.test(r.area_of_expertise || '') && /^\/api\/images\/static-files\/site\//.test(r.cover_image_url)), `2: ${added} therapists added who cannot be booked, with our own picture and the old system's text`, newOnes.map((r) => [r.slug, r.area_of_expertise]));
    const more = await loadB('report', ...answers);
    say(more.code === 0 && /No change\./.test(more.text), '2: a second report finds nothing to do', more.text);
    const rights = (await root.query("select r.rolname as r from pg_roles r where r.rolname in ('anon', 'authenticated', 'service_role') and has_schema_privilege(r.rolname, 'content_load', 'usage')")).rows;
    say(!rights.length, '2: the API\'s roles cannot reach the earlier values', rights);

    // 2.1 closes the old system's tables to every write but the copy's (migration 0077). The load gets through.
    const gate = (await root.query("select tgrelid::regclass::text as t from pg_trigger where tgname = 'copy_refuses_writes' and tgrelid in ('public.event_pages'::regclass, 'public.psychologists'::regclass)")).rows.map((r) => r.t);
    for (const t of gate) await root.query(`alter table ${t} enable trigger copy_refuses_writes`);
    const closed = async () => b.query('update public.psychologists set slug = slug').then(() => false, (e) => /old system still leads/.test(e.message));
    if (gate.length) say(gate.length === 2 && await closed(), '3: the two tables are closed as while the copy leads');
    else console.log('--   3: migration 0077 is not here yet, so nothing was closed');

    // Back, and again.
    await root.query('begin; set local session_replication_role = replica');
    await root.query("update public.event_pages set title = 'Touched' where id = $1", [event1.id]);
    await root.query('commit');
    const stopped = await loadB('undo');
    say(stopped.code === 1 && stopped.text.includes(event1.id), '4: undo stops at a row that somebody changed since, and names it', stopped.text);
    await root.query('begin; set local session_replication_role = replica');
    await root.query('update public.event_pages set title = $2, updated_at = $3 where id = $1', [event1.id, event1.title, event1.updated_at]);
    await root.query('commit');
    // An added therapist that something points at by now would take that along.
    const pointed = newOnes[0].id;
    await b.query('create table public.zz_points (id uuid primary key, therapist uuid references public.psychologists (id) on delete cascade)');
    await b.query("insert into public.zz_points values ('00000000-0000-4000-8000-0000000000e1', $1)", [pointed]);
    const keeps = await loadB('undo');
    const full2 = await everything(b);
    say(keeps.code === 1 && keeps.problems.length === 1 && keeps.problems[0].includes(`${pointed}: other rows point at it`) && await count(b, 'public.zz_points') === 1
      && ['event_pages', 'psychologists'].every((t) => sha(after[t]) === sha(full2[t])), '4: undo stops at an added row that others point at, and takes nothing out', keeps.problems);
    await b.query('drop table public.zz_points');
    const back = await loadB('undo');
    const returned = await everything(b);
    say(back.code === 0 && ['event_pages', 'psychologists'].every((t) => !unlike({ [t]: before[t] }, { [t]: returned[t] }).length), '4: one command puts the two shared tables back to the last value, "last changed" too', back.text);
    say(!(await b.query("select 1 from pg_trigger where not tgisinternal and tgenabled = 'D' and tgrelid in ('public.event_pages'::regclass, 'public.psychologists'::regclass) and tgname <> 'copy_refuses_writes'")).rowCount, '4: and their triggers are on again');
    say((await loadB('undo')).text.includes('Nothing to put back'), '4: a second undo has nothing to do');
    const redo = await loadB('report', ...answers);
    await b.query("update public.internal_webhooks set url = $1 where name = 'listing_changed'", [`http://127.0.0.1:${run1.ports.nowhere}/made-up`]);
    const alone = await loadB('write', '--code', redo.word, ...answers);
    say(alone.code === 2 && /^Written\./m.test(alone.text) && /NOT FINISHED: the API/.test(alone.text), '4: and the load can be done again; with the API down it is written all the same, and ends with 2', alone.text);
    if (gate.length) say(await closed(), '3: load, undo and load again went through the closed tables, and left them closed');

    // ── 3: the copy ──
    await root.query("create subscription koott_copy connection 'host=127.0.0.1 port=9 dbname=none' publication koott_copy with (connect = false, slot_name = none, enabled = false)");
    const rest = await loadB('report', ...answers);
    say(rest.code === 0 && /is stopped/.test(rest.text), '3: a copy that is stopped is told, and does not stop the load', rest.text);
    await root.query("alter subscription koott_copy set (slot_name = 'koott_copy')");
    await root.query('alter subscription koott_copy enable');
    const beside = await loadB('report', ...answers);
    say(beside.code === 0 && /is running/.test(beside.text), '3: a report may be made while the copy runs', beside.text);
    const held = await loadB('write', '--code', beside.word, ...answers);
    const heldUndo = await loadB('undo');
    say([held, heldUndo].every((r) => r.code === 1 && /refused while the copy/.test(r.text)), '3: writing and undo are refused while it runs', [held.text, heldUndo.text]);
    await root.query('alter subscription koott_copy disable');
    await root.query('alter subscription koott_copy set (slot_name = none)');
    await root.query('drop subscription koott_copy');
  } finally {
    await Promise.all(clients.map((c) => c.end().catch(() => {})));
  }
  return failed;
}

main().then((f) => { console.log(f ? `${f} failed` : 'All passed'); process.exit(f ? 1 : 0); }, (e) => { console.error(e.stack); process.exit(1); });
