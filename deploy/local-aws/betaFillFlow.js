#!/usr/bin/env node
/**
 * Proves the fill of the beta (parallel AWS story 10.2, criterion 6) on a real Postgres and a real S3 server:
 *
 *   node deploy/local-aws/betaFillFlow.js <folder with the files of the old site>     only read; about 3 minutes
 *
 *   1  a database that says nothing, says production, or holds a real address: refused, not one row changed
 *   2  the empty database, without the files: stops at the content, says so; with them the next run goes on
 *   3  the same command again: every row of every table is what it was
 *   4  what is in it: numbers against the saved files, prices against the saved pages, nobody real, no password
 *
 * KOOTT_ENV is `local` here, because `staging` refuses every address on this machine; the refusals are tried
 * with both. The API and the site are a stand-in that only takes the notice. Everything is removed at the end.
 */
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { Client } = require('pg');
const stack = require('./stack');
const { LABEL } = require('./supabaseCopy');
const { ownRun, onFreePorts } = require('./ownRun');

const S3_IMAGE = 'localstack/localstack:4.14.0@sha256:3ebc37595918b8accb852f8048fef2aff047d465167edd655528065b07bc364a';
// The S3 server carries the label of a Supabase copy that is never started: the run's end takes it away too.
const run = ownRun('koott-beta-fill', { plain: [55720, 55721], supabase: [55722, 55723], ports: { s3: 55724 } });
const { ports } = run;
const ROOT = path.join(__dirname, '..', '..');
const DATA = path.join(ROOT, 'data');
const docker = (args) => { const r = spawnSync('docker', args, { encoding: 'utf8', timeout: 120000 }); if (r.status !== 0) throw new Error(`docker ${args[0]}: ${r.stderr}`); };
const json = (f) => JSON.parse(fs.readFileSync(path.join(DATA, f), 'utf8'));
const sha = (v) => crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex');

let failed = 0;
const say = (ok, what, detail = '') => { if (!ok) failed += 1; console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok ? '' : `\n     ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`); };

async function main() {
  const folder = path.resolve(process.argv[2] || '');
  if (!process.argv[2] || !fs.existsSync(folder)) throw new Error('Name the folder with the files.');
  Object.keys(process.env).filter((k) => /^AWS_|URL$|^S3_|SUPABASE/.test(k)).forEach((k) => { delete process.env[k]; });
  let server; let c;
  try {
    const db = stack.start(run.plain, { stdio: 'ignore' });
    const S3 = `${run.supabase.name}-s3`;
    onFreePorts(ports, ['s3'], () => docker(['run', '-d', '--pull', 'never', '--label', `${LABEL}=${run.supabase.name}`, '--name', S3, '--memory', '1g', '-p', `127.0.0.1:${ports.s3}:4566`,
      '-e', 'SERVICES=s3', '-e', 'DISABLE_EVENTS=1', '-e', 'SKIP_SSL_CERT_DOWNLOAD=1', S3_IMAGE]), () => spawnSync('docker', ['rm', '-f', '-v', S3], { stdio: 'ignore' }));
    for (const end = Date.now() + 90000; !(await fetch(`http://127.0.0.1:${ports.s3}/_localstack/health`, { signal: AbortSignal.timeout(2000) }).then((r) => r.ok, () => false));) {
      if (Date.now() > end) throw new Error('LocalStack did not start');
      await new Promise((r) => { setTimeout(r, 500); });
    }

    let there = false; const told = [];
    const HOOK_SECRET = crypto.randomBytes(24).toString('hex');
    server = http.createServer((req, res) => { req.resume(); if (there) told.push(req.url); res.writeHead(there ? 200 : 503, { 'content-type': 'application/json' }); res.end('{"success":true}'); });
    await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
    const own = `http://127.0.0.1:${server.address().port}`;
    const PASSWORD = `Fill-${crypto.randomBytes(9).toString('hex')}-Qz7!`;
    const settings = {
      NODE_ENV: 'development', KOOTT_ENV: 'local', DATABASE_URL: db.DATABASE_URL, DATABASE_API_URL: db.DATABASE_API_URL, DATABASE_API_KEY: db.DATABASE_API_KEY,
      STORAGE_URL: 'http://127.0.0.1:9', STORAGE_KEY: 'none', AUTH_URL: 'http://127.0.0.1:9', AUTH_KEY: 'none', LOG_LEVEL: 'silent', STORAGE_MODE: 's3',
      S3_REGION: 'ap-south-1', S3_PRIVATE_BUCKET: 'koott-private', S3_PUBLIC_BUCKET: 'koott-public', MEDIA_URL: 'https://media.example.test',
      S3_ENDPOINT: `http://127.0.0.1:${ports.s3}`, S3_ACCESS_KEY_ID: 'test', S3_SECRET_ACCESS_KEY: 'test',
      AWS_CONFIG_FILE: '/dev/null', AWS_SHARED_CREDENTIALS_FILE: '/dev/null', AWS_EC2_METADATA_DISABLED: 'true',
      DEMO_USERS_PASSWORD: PASSWORD, LISTING_WEBHOOK_URL: `${own}/api/internal/listing-changed`, LISTING_WEBHOOK_SECRET: HOOK_SECRET,
      FRONTEND_URL: own, ALLOWED_ORIGINS: own, FRONTEND_REVALIDATE_URL: `${own}/api/revalidate`, FRONTEND_REVALIDATE_SECRET: crypto.randomBytes(24).toString('hex'),
    };
    Object.assign(process.env, settings);
    const outputs = [];
    // As the task on AWS starts it, but without any .env of the person who runs this.
    const node = (args, more = {}) => new Promise((resolve) => {
      const child = spawn(process.execPath, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], timeout: 5 * 60000, killSignal: 'SIGKILL', env: { PATH: process.env.PATH, HOME: process.env.HOME, NODE_OPTIONS: `--require "${path.join(ROOT, '__tests__/support/noDotenv.cjs')}"`, ...settings, ...more } });
      let text = '';
      for (const s of [child.stdout, child.stderr]) s.setEncoding('utf8').on('data', (d) => { text += d; });
      child.on('close', (code) => { outputs.push(text); resolve({ code, text }); });
    });
    const fill = (more) => node(['scripts/beta/fill.js'], more);

    c = new Client({ connectionString: db.DATABASE_URL }); c.on('error', () => {});
    await c.connect();
    const count = async (sql) => Number((await c.query(`select count(*) as n from ${sql}`)).rows[0].n);
    const everything = async () => {
      const { rows } = await c.query("select n.nspname::text as s, c.relname::text as t from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname in ('public', 'content_load') and c.relkind = 'r' order by 1, 2");
      const all = {};
      for (const { s, t } of rows) all[`${s}.${t}`] = sha((await c.query(`select to_jsonb(x)::text as r from "${s}"."${t}" x order by 1`)).rows);
      return all;
    };
    const unlike = (a, b) => Object.keys({ ...a, ...b }).filter((t) => a[t] !== b[t]);
    const mark = (word) => c.query(`comment on database koott is ${word ? `'koott environment: ${word}'` : 'null'}`);

    // ── 1: refusals ──
    const { rows: [{ is }] } = await c.query('select public.database_environment() as is');
    say(is === 'local', '1: the database that bootstrap-database.js made says what it is', is);
    const empty = await everything();
    const refused = async (what, why, more) => {
      const r = await fill(more);
      const other = unlike(empty, await everything());
      say(r.code === 1 && why.test(r.text) && !/1 of \d+:/.test(r.text) && !other.length, `1: refused, nothing written: ${what}`, [r.code, r.text, other]);
    };
    await mark(null);
    await refused('a database that says nothing', /does not say what it is/);
    await mark('production');
    for (const KOOTT_ENV of ['local', 'staging']) await refused(`one that says production, with KOOTT_ENV=${KOOTT_ENV}`, /says that it is production/, { KOOTT_ENV });
    for (const s of ['seedDemoUsers', 'importKoottTherapists', 'seedDemoAvailability', 'beta/therapistLogins', 'seedLiveVoiceIntros', 'seedDemoGaps', 'seedDemoTherapistData', 'seedDemoProfileExtras']) {
      const r = await node([`scripts/${s}.js`], { KOOTT_ENV: 'local' });
      say(r.code === 1 && /says that it is production/.test(r.text) && !unlike(empty, await everything()).length, `1: ${s}.js by itself refuses it too`, r);
    }
    await mark('staging');
    await refused('one that says staging, with KOOTT_ENV=local', /is staging, and KOOTT_ENV is local/);
    await c.query("insert into public.users (email, role, password_hash) values ('somebody@example.org', 'client', 'x')");
    const withOne = await everything();
    const real = await fill({ KOOTT_ENV: 'staging' });
    say(real.code === 1 && /does not end in \.invalid/.test(real.text) && !real.text.includes('somebody@') && !unlike(withOne, await everything()).length, '1: refused, nothing written: staging with somebody who has a real address', real);
    await c.query("delete from public.users where email = 'somebody@example.org'");
    await mark('local');

    // ── 2: without the files, then with them ──
    const { createS3Client } = require('../../utils/s3Client');
    const s3 = createS3Client({ region: 'ap-south-1', endpoint: settings.S3_ENDPOINT, credentials: { accessKeyId: 'test', secretAccessKey: 'test' } });
    for (const Bucket of ['koott-private', 'koott-public']) await s3.send('CreateBucket', { Bucket, CreateBucketConfiguration: { LocationConstraint: 'ap-south-1' } });
    const without = await fill();
    say(without.code === 1 && /STOPPED at step 5/.test(without.text) && /no such file in the store/.test(without.text) && await count('public.blogs') === 0, '2: without the files it stops at the content, and none of the content is in', without.text.slice(-1500));
    const { uploadAll, listed, intros, readList } = require('../../scripts/wix-backup/import-files');
    const up = await uploadAll({ files: [...listed(readList(path.join(DATA, 'wix-files.json')), folder), ...intros(folder)], storage: require('../../utils/storage') });
    say(up.uploaded > 400 && !up.problems.length, `2: ${up.uploaded} files uploaded from the folder`, up);
    let at = Date.now();
    const first = await fill();
    console.log(first.text.split('\n').map((l) => `       ${l.slice(0, 180)}`).join('\n'));
    say(first.code === 2 && /Filled\. The API or the site was not told/.test(first.text), `2: filled in ${((Date.now() - at) / 1000).toFixed(0)} s; exit 2, because no API runs yet`, first.code);

    // ── 3: again ──
    const full = await everything();
    there = true; at = Date.now();
    const second = await fill();
    say(second.code === 0 && !unlike(full, await everything()).length, `3: the second run changed no row of ${Object.keys(full).length} tables (${((Date.now() - at) / 1000).toFixed(0)} s), exit 0`, [second.code, unlike(full, await everything()), second.code ? second.text.slice(-1500) : '']);
    say(told.filter((u) => u.startsWith('/api/internal/listing-changed')).length === 1, '3: nothing changed, so the API was told once, by the step that always tells', told);
    told.length = 0;
    const tell = await node(['scripts/wix-backup/new-load.js', 'tell', '--target', 'local']);
    say(tell.code === 0 && told.some((u) => u.startsWith('/api/internal/listing-changed')) && told.some((u) => u.startsWith('/api/revalidate')), '3: the command that the first run named tells the API and the site', [tell, told]);

    // ── 4: what is in it ──
    const backup = (n) => json(`wix-backup-2026-12-10/${n}.json`);
    const size = (v) => (Array.isArray(v) ? v : Object.values(v).find(Array.isArray)).length;
    const pages = json('live-therapists-2026-12-09.json').therapists;
    const have = {
      posts: await count('public.blogs'), categories: await count('public.blog_categories'), authors: await count('public.blog_authors'), events: await count('public.event_pages'), jobs: await count('public.careers'),
      pages: await count('public.psychologists where slug is not null and shown_on_site'), bookable: await count('public.psychologists where is_active'), people: await count('public.psychologists'),
    };
    const want = { posts: size(backup('posts')), categories: size(backup('categories')), authors: size(backup('members')), events: size(backup('events')), jobs: size(backup('jobs')), pages: pages.length, bookable: json('koott-therapists.json').length + 1, // and Madhuri, with the prices of her page (seedDemoGaps.js)
      people: pages.length };
    say(sha(have) === sha(want), `4: the numbers are the saved files': ${JSON.stringify(have)}`, { have, want });
    const { rows: prices } = await c.query('select p.slug, k.package_type as kind, k.price::float8 as price from public.packages k join public.psychologists p on p.id = k.psychologist_id where k.is_active');
    const shown = new Map(pages.map((p) => [p.slug, JSON.stringify(p).replace(/(\d),(?=\d)/g, '$1')]));
    const invented = prices.filter((r) => !new RegExp(`(?<!\\d)${r.price}(?!\\d)`).test(shown.get(r.slug) || ''));
    say(prices.length > 100 && !invented.length, `4: all ${prices.length} prices stand on the therapist's saved page`, invented);
    const { comparePassword } = require('../../utils/helpers');
    const { rows: logins } = await c.query('select email, password_hash from public.users union all select email, password_hash from public.psychologists where password_hash is not null');
    const good = await Promise.all(logins.map((l) => comparePassword(PASSWORD, l.password_hash)));
    say(logins.length === 11 && good.every(Boolean) && logins.every((l) => l.email.endsWith('.invalid')), `4: ${logins.length} logins, each with the given password and an address on .invalid`, logins.map((l) => l.email));
    say(await count('public.payments') === 0 && await count('public.sessions') === 0, '4: no payment and no session');
    await c.query("update public.clients set phone_number = '+919812345678' where id = (select id from public.clients order by id limit 1)");
    const seen = await node(['scripts/beta/checkMadeUp.js']);
    say(seen.code === 1 && /clients\.phone_number: 0 address\(es\), 1 number/.test(seen.text) && !seen.text.includes('98123'), '4: a number that could be somebody\'s is found by the count, and not shown', seen.text);
    say(!outputs.some((t) => [PASSWORD, HOOK_SECRET, db.DATABASE_API_KEY, db.DB_OWNER_PASSWORD, settings.FRONTEND_REVALIDATE_SECRET].some((x) => t.includes(x))), `4: no password or secret in ${outputs.length} outputs`);
    const FIELDS = ['registration_number', 'faq_question_1', 'intro_video_url', 'profile_videos', 'profile_media', 'voice_intro_url', 'card_intro', 'card_tags', 'concerns', 'therapy_kinds', 'listing_priority', 'office_address', 'experience_years', 'languages', 'qualifications', 'approaches', 'area_of_expertise'];
    const { rows: people } = await c.query('select to_jsonb(p) as p from public.psychologists p');
    const gaps = FIELDS.map((name) => `${name} ${people.filter(({ p }) => ['', '[]', '{}'].includes(typeof p[name] === 'string' ? p[name] : JSON.stringify(p[name] ?? '').replace('""', ''))).length}`);
    const TABLES = ['counselling_services', 'assessments', 'better_parenting', 'cms', 'coupons', 'therapist_groups', 'curated_reviews', 'plans'];
    const sizes = []; for (const t of TABLES) sizes.push(`${t} ${await count(`public.${t}`)}`);
    // The demo content (31 December 2026).
    const by = new Map(people.map(({ p }) => [p.slug, p]));
    const places = people.map(({ p }) => p).filter((p) => p.listing_priority).sort((a, b) => a.listing_priority - b.listing_priority).map((p) => p.slug);
    say(String(places) === 'dr-aswathi-usha-raman,irene-mariam,aswathy-sampath,prijitha,dr-aswathy-balan,madhuri-anil-pawar,shuhaima-katti,jalita-james,dr-sangeetha-o-s-1', `4: ${places.length} first places in the user's order`, places);
    say(/Irene\s+— no match, skipped/.test(first.text), '4: the second Irene is said to have no match');
    const WANT = ['languages', 'experience_years', 'qualifications', 'registration_number', 'concerns', 'therapy_kinds', 'card_tags', 'card_intro', 'approaches', 'faq_question_1', 'profile_videos', 'profile_media', 'session_modes', 'demo_reviews', 'individual_session_price', 'pg_college'];
    const thin = places.flatMap((slug) => WANT.filter((k) => [null, '', '[]', '{}', 'null'].includes(typeof by.get(slug)[k] === 'string' ? by.get(slug)[k] : JSON.stringify(by.get(slug)[k] ?? null))).map((k) => `${slug} ${k}`));
    say(!thin.length, `4: nothing of ${WANT.length} fields is missing for them`, thin);
    const recorded = new Set(require('../../scripts/seedLiveVoiceIntros').INTROS.map((i) => i.slug));
    say(people.every(({ p }) => !p.voice_intro_url || recorded.has(p.slug)), '4: a voice intro only where there is a recording');
    say(people.every(({ p }) => (p.demo_reviews || []).every((r) => r.by && r.words)) && require('../../utils/demoReviews').demoReviewsOf(by.get(places[0]).demo_reviews).every((r) => r.demo === true), '4: the reviews stand in demo_reviews and are answered as demo');
    say(people.filter(({ p }) => p.is_active && (p.session_modes || []).includes('offline') && /Kozhikode/.test(p.office_address || '')).length >= 3, '4: at least three meet in person in Calicut');
    const { getBookableSlots } = require('../../utils/sessionSlots');
    const [today, until] = [0, 28].map((d) => new Date(Date.now() + 330 * 60000 + d * 864e5).toISOString().slice(0, 10));
    const { FULLY_BOOKED } = require('../../scripts/beta/fill');
    say(!(await getBookableSlots(by.get(FULLY_BOOKED).id, today, until)).length && by.get(FULLY_BOOKED).is_active && by.get(FULLY_BOOKED).shown_on_site, `4: ${FULLY_BOOKED} is listed and fully booked`);
    const part = (t) => (Number(t.slice(0, 2)) < 12 ? 'm' : Number(t.slice(0, 2)) < 17 ? 'a' : 'e');
    for (const slug of places) {
      const whole = (await getBookableSlots(by.get(slug).id, today, until)).filter((d) => new Set(d.slots.map((s) => part(s.time))).size === 3).length;
      if (whole < 4) say(false, `4: ${slug} has days with a morning, an afternoon and an evening`, whole);
    }
    console.log(`     still empty, of ${have.people} therapists: ${gaps.join(', ')}\n     rows: ${sizes.join(', ')}`);
  } finally {
    await c?.end().catch(() => {});
    server?.close();
  }
  console.log(failed ? `\n${failed} FAILED` : '\nAll as expected.');
  return failed ? 1 : 0;
}

main().then((code) => process.exit(code), (err) => { console.error(err); process.exit(1); });
