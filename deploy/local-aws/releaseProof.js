#!/usr/bin/env node
/**
 * Proves the release command (story 9.2) with containers on this Mac: the real koott-b image on plain
 * Postgres and PostgREST, `release.js` as a program of its own, bookings coming in all the time, and
 * Docker's own record of when each container began and ended.
 *
 *   node deploy/local-aws/releaseProof.js good    the first release, then one with a database change
 *                                                 (REAL_SITE=<image> of koott-f: with the real site)
 *   node deploy/local-aws/releaseProof.js bad     the four bad releases of criterion 5, in turn; then a corrected
 *                                                 release that fails too while bookings are paused
 *   node deploy/local-aws/releaseProof.js back    going back by choice, and where that is not safe
 *   node deploy/local-aws/releaseProof.js killed  the program is killed at two moments; finish, finish --undo
 *
 *   KOOTT_F=<folder>   koott-f's checkout, only read: its commits stand for the site's (../koott-f)
 *
 * Exit 0: every check held. It works in a copy of this repository's commits, never in the checkout.
 * The bad versions are images made from the good one; release.js is never changed for a proof.
 * Killed with SIGKILL, this proof leaves its -api, -jobs, -site and -outside containers behind.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFileSync, spawn, spawnSync } = require('child_process');
const { Client } = require('pg');
const stack = require('./stack');
const standIns = require('./flowStandIns');
const { ownRun } = require('./ownRun');
const { records, fileStore } = require('../release/record');

const ROOT = path.join(__dirname, '..', '..');
const KOOTT_F = path.resolve(process.env.KOOTT_F || path.join(ROOT, '../koott-f'));
const part = process.argv[2];
if (!['good', 'bad', 'back', 'killed'].includes(part)) { console.error('Usage: node deploy/local-aws/releaseProof.js good | bad | back | killed'); process.exit(1); }

const own = ownRun('koott-release-proof', { plain: [55882, 55880], ports: { api: 55884, site: 55885, outside: 55886, nearby: 55887, tap: 55888 } });
const { name, folder, ports } = own;
const images = new Set();
const children = new Set();
own.atEnd(() => {
  for (const c of children) { try { process.kill(-c.pid, 'SIGKILL'); } catch { /* it has ended */ } }
  spawnSync('docker', ['rm', '--force', ...['api', 'jobs', 'site', 'task', 'outside'].map((x) => `${name}-${x}`)], { stdio: 'ignore' });
  if (images.size) spawnSync('docker', ['image', 'rm', '--force', ...images], { stdio: 'ignore' });
});

let failed = 0;
const check = (ok, what, detail) => { if (!ok) failed += 1; console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${!ok && detail !== undefined ? `\n       ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`); };
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1e8 }).trim();
const secret = () => crypto.randomBytes(24).toString('hex');

// ── The commits ──────────────────────────────────────────────────────────────────
const apiRepo = path.join(folder, 'koott-b');
const git = (...args) => execFileSync('git', ['-C', apiRepo, '-c', 'user.name=proof', '-c', 'user.email=proof@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const siteCommits = execFileSync('git', ['-C', KOOTT_F, 'log', '--format=%H', '-12', 'hari-dev'], { encoding: 'utf8' }).trim().split('\n');
const NOTES = 'deploy/release/notes';
function commit(files, subject) {
  for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(apiRepo, f), typeof text === 'string' ? text : JSON.stringify(text));
  git('add', '-A'); git('commit', '-q', '--allow-empty', '-m', subject);
  return git('rev-parse', 'HEAD');
}
const note = (more) => ({ story: 'A made-up change', why: 'It is only for this proof.', swap: 'may run side by side', backIsSafe: true, ...more });

/** An image for a commit, made from another one. release.js finds it by its name and does not build. */
async function derived(app, sha, from, { lines = [], files = {} } = {}) {
  const at = fs.mkdtempSync(path.join(folder, 'image-'));
  for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(at, f), text);
  fs.writeFileSync(path.join(at, 'Dockerfile'), [`FROM ${from}`, `ENV GIT_COMMIT=${sha}`, `LABEL org.opencontainers.image.revision=${sha}`, ...lines, ''].join('\n'));
  const ref = `${name}/${app}:${sha.slice(0, 12)}`;
  images.add(ref);
  docker('build', '--quiet', '--tag', ref, at);
  await ours(ref, sha);
  return ref;
}
/** Writes down an image that this proof made, as `build` does: else release.js refuses one it finds. */
async function ours(ref, sha) {
  await records(fileStore(path.join(folder, 'records'))).madeImage({ ref, id: docker('image', 'inspect', '--format', '{{.Id}}', ref), commit: sha });
}
const standInSite = (sha, is = '') => derived('site', sha, apiImage, { files: { 'site.cjs': fs.readFileSync(path.join(__dirname, 'releaseSite.cjs'), 'utf8') }, lines: ['COPY site.cjs /app/site.cjs', `ENV SITE_IS=${is}`, 'CMD ["node", "site.cjs"]'] });
let apiImage;

// ── release.js, as a program ─────────────────────────────────────────────────────
const stackFile = path.join(folder, 'release-stack.json');
function command(args, { quiet } = {}) {
  const child = spawn(process.execPath, [path.join(ROOT, 'deploy/release/release.js'), args[0], '--target', 'local', '--stack', stackFile, '--api-repo', apiRepo, '--site-repo', KOOTT_F, ...args.slice(1)], { cwd: folder, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  children.add(child);
  const p = { child, text: '' };
  const take = (d) => { p.text += d; if (!quiet) process.stdout.write(String(d).replace(/^(?=.)/gm, '     | ')); };
  child.stdout.on('data', take);
  child.stderr.on('data', take);
  p.done = new Promise((r) => { child.on('close', (code) => { children.delete(child); p.code = code; r(p); }); });
  return p;
}
const call = (...args) => command(args).done;
const planFile = path.join(folder, 'out', 'plan.json');
async function planAndBuild(api, site) {
  images.add(`${name}/api:${api.slice(0, 12)}`);
  const planned = await command(['plan', '--api', api, '--site', site, '--out', path.join(folder, 'out')], { quiet: true }).done;
  if (planned.code !== 0) throw new Error(`the plan was refused: ${planned.text}`);
  const built = await command(['build', '--plan', planFile], { quiet: true }).done;
  if (built.code !== 0) throw new Error(`the build failed: ${built.text.slice(-1500)}`);
  return planned.text;
}
async function release(api, site) {
  const page = await planAndBuild(api, site);
  const at = Date.now();
  const r = await call('run', '--plan', planFile, '--approved-by', 'a-made-up-name');
  return { ...r, page, seconds: Math.round((Date.now() - at) / 1000) };
}
const record = () => { const at = path.join(folder, 'records', 'releases'); return JSON.parse(fs.readFileSync(path.join(at, fs.readdirSync(at).sort().at(-1)), 'utf8')); };
/** The commits that answer now, and that there is one container of each. */
async function now() {
  const commitOf = async (port) => { try { return (await (await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(5000) })).json()).commit; } catch { return null; } };
  const jobs = spawnSync('docker', ['container', 'inspect', '--format', '{{.State.Running}} {{range .Config.Env}}{{println .}}{{end}}', `${name}-jobs`], { encoding: 'utf8' }).stdout;
  return [await commitOf(ports.api), await commitOf(ports.site), /^true/.test(jobs) ? /GIT_COMMIT=(\w{7})/.exec(jobs)[1] : null];
}
const seven = (...c) => c.map((x) => x && x.slice(0, 7));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ── When each container ran, by Docker's own events ──────────────────────────────
const lives = [];
function listen() {
  const child = spawn('docker', ['events', '--format', '{{json .}}', '--filter', 'type=container', '--filter', 'event=start', '--filter', 'event=die', ...['api', 'jobs', 'site'].flatMap((a) => ['--filter', `container=${name}-${a}`])], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  children.add(child);
  let rest = '';
  child.stdout.on('data', (d) => {
    const lines = (rest + d).split('\n');
    rest = lines.pop();
    lines.filter(Boolean).map((l) => JSON.parse(l)).forEach((e) => {
      const app = e.Actor.Attributes.name.slice(name.length + 1);
      if (e.Action === 'start') lives.push({ app, id: e.Actor.ID, from: e.timeNano / 1e6, to: Infinity });
      else { const l = lives.find((x) => x.id === e.Actor.ID && x.to === Infinity); if (l) Object.assign(l, { to: e.timeNano / 1e6, code: e.Actor.Attributes.exitCode }); }
    });
  });
}
function neverTwo() {
  for (const app of ['api', 'jobs']) {
    const of = lives.filter((l) => l.app === app).sort((a, b) => a.from - b.from);
    const overlaps = of.filter((l, i) => i && of[i - 1].to > l.from);
    const between = of.slice(1).map((l, i) => `${((l.from - of[i].to) / 1000).toFixed(1)} s`);
    check(of.length > 1 && !overlaps.length, `Docker's events: ${of.length} ${app} containers, never two at once (${between.join(', ')} between them)`, overlaps);
  }
}

// ── Somebody who books, and somebody who reads ───────────────────────────────────
const PHONES = ['+12025550101', '+12025550102'];
const wanted = { begun: 0, paid: new Map(), refused: 0, busy: 0, going: false };
async function bookings({ world, client, settings }) {
  const origin = settings.FRONTEND_URL;
  let n = 0;
  const therapists = (await client.query('select id from psychologists order by display_order')).rows.map((r) => r.id);
  const ask = async (who, method, target, body) => {
    n += 1;
    const res = await fetch(`http://127.0.0.1:${ports.api}${target}`, { method, signal: AbortSignal.timeout(40000), body: body && (typeof body === 'string' ? body : JSON.stringify(body)),
      headers: { 'content-type': 'application/json', origin, 'x-forwarded-for': `198.51.100.${n % 250}`, 'user-agent': 'Mozilla/5.0 (release proof)', ...(who.cookie && { cookie: who.cookie }), ...who.headers } });
    const set = res.headers.getSetCookie().find((c) => c.startsWith('koott_session='));
    if (set) [who.cookie] = set.split(';');
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
  /** As a browser or Razorpay does it: once more until koott-b answers. */
  const insist = async (what, fn) => {
    for (const end = Date.now() + 180000; Date.now() < end; await sleep(400)) {
      try { const r = await fn(); if (r.status < 500) return r; wanted.busy += 1; } catch { wanted.refused += 1; }
    }
    throw new Error(`${what}: no answer in three minutes`);
  };
  const people = [];
  for (const [i, phone] of PHONES.entries()) {
    const who = { phone, name: `Person ${i}`, email: `person${i}@example.invalid` };
    const code = await insist('the code', () => ask(who, 'POST', '/api/phone-verification/verify', { phone, code: settings.PHONE_OTP_TEST_CODE, psychologistId: therapists[i] }));
    const made = await insist('the account', () => ask(who, 'POST', '/api/phone-verification/create-account', { phoneToken: code.body.data?.token, name: who.name, email: who.email, yearOfBirth: 1990, gender: 'Female', psychologistId: therapists[i] }));
    if (made.status !== 200) throw new Error(`no account: ${JSON.stringify(made.body)}`);
    people.push(who);
  }
  const loop = async (who, therapist) => {
    for (let slot = 0; wanted.going; slot += 1) {
      const date = new Date(Date.now() + 330 * 60000 + (3 + Math.floor(slot / 24)) * 864e5).toISOString().slice(0, 10);
      const order = await insist('an order', () => ask(who, 'POST', '/api/payment/create-order', { psychologistId: therapist, scheduledDate: date, scheduledTime: `${String(slot % 24).padStart(2, '0')}:00:00`, amount: 1500,
        sessionType: 'Individual Session', sessionMode: 'video', sessionPlace: 'online', clientName: who.name, clientEmail: who.email, clientPhone: who.phone, clientTimeZone: 'Asia/Kolkata' }));
      const id = order.body.data?.orderId;
      if (!id) { wanted.noOrder = (wanted.noOrder || []).concat(`${order.status} ${order.body.message || order.body.code}`); await sleep(500); continue; }
      wanted.begun += 1;
      const payment = world.razorpay.pay(id);
      wanted.paid.set(id, null);
      const hook = world.razorpay.webhook('payment.captured', { payment });
      const answers = await Promise.all([
        insist('the browser', () => ask(who, 'POST', '/api/payment/success', world.razorpay.handed(payment))),
        insist('the notice', () => ask({ headers: hook.headers }, 'POST', '/api/payment/webhook', hook.raw)),
      ]);
      wanted.paid.set(id, answers.map((a) => a.status));
      await sleep(700);
    }
  };
  wanted.going = true;
  wanted.loops = Promise.all(people.map((who, i) => loop(who, therapists[i])));
  wanted.loops.catch(() => {}); // told by nobodyLost
}
async function nobodyLost(client) {
  wanted.going = false;
  try { await wanted.loops; } catch (err) { check(false, `the bookings went on to the end: ${err.message}`); }
  await sleep(3000);
  const { rows } = await client.query("select p.razorpay_order_id as id, count(s.id)::int as n from payments p left join sessions s on s.payment_id = p.id and s.status not in ('cancelled', 'canceled') where p.razorpay_order_id = any($1) group by 1", [[...wanted.paid.keys()]]);
  const wrong = [...wanted.paid.keys()].filter((id) => rows.find((r) => r.id === id)?.n !== 1);
  check(wanted.paid.size > 5 && !wrong.length, `${wanted.paid.size} bookings were paid for during it: each has one session, none lost and none twice (${wanted.refused} calls found the API closed and were made again)`, { wrong, answers: wrong.map((id) => wanted.paid.get(id)), without: wanted.noOrder });
  const doubled = await client.query("select psychologist_id, scheduled_date, scheduled_time from sessions where status not in ('cancelled', 'canceled') group by 1, 2, 3 having count(*) > 1");
  check(!doubled.rows.length, 'no time was sold twice', doubled.rows);
}
const reads = [];
async function reader() {
  for (;;) {
    const at = Date.now();
    let ok = false;
    try { ok = (await fetch(`http://127.0.0.1:${ports.site}/`, { signal: AbortSignal.timeout(3000) })).status === 200; } catch { /* closed */ }
    reads.push({ at, ok });
    await sleep(200);
  }
}
/** The longest time without an answer between two moments. */
function longestGap(from, to) {
  let longest = 0; let last = from;
  for (const r of reads.filter((x) => x.at >= from && x.at <= to)) if (r.ok) { longest = Math.max(longest, r.at - last); last = r.at; }
  return Math.max(longest, to - last) / 1000;
}

// ── The place ────────────────────────────────────────────────────────────────────
async function prepare() {
  const db = stack.start(own.plain, { stdio: 'ignore' });
  const client = new Client({ connectionString: db.DATABASE_URL });
  client.on('error', () => {});
  await client.connect();
  const world = await standIns.start({ dir: folder, ports, databaseApi: db.DATABASE_API_URL });
  fs.chmodSync(world.certFile, 0o644);
  for (const [i, first] of ['Thara', 'Vivek'].entries()) {
    const { rows: [{ id }] } = await client.query(`insert into psychologists (first_name, last_name, email, password_hash, designation, description, individual_session_price, is_active, shown_on_site, slug, display_order)
      values ($1, 'Sample', $2, 'x', 'Counselling Psychologist', 'Made up for a proof', 1500, true, true, $3, $4) returning id`, [first, `${first.toLowerCase()}@example.invalid`, `${first.toLowerCase()}-sample`, i + 1]);
    const all = Array.from({ length: 24 }, (_, h) => `${h % 12 === 0 ? 12 : h % 12}:00 ${h < 12 ? 'AM' : 'PM'}`);
    await client.query("insert into availability (psychologist_id, date, time_slots) select $1, ((now() at time zone 'Asia/Kolkata')::date + d), $2 from generate_series(2, 40) d", [id, JSON.stringify(all)]);
  }
  await client.query("insert into blogs (slug, title, excerpt, content, status) values ('a-made-up-post', 'A made-up post', 'Short', 'Long', 'published')");

  const network = `${own.plain.project}_default`;
  const [relay, revalidate] = [secret(), secret()];
  const site = `http://localhost:${ports.site}`;
  const inside = (url, host, port) => { const u = new URL(url); u.hostname = host; u.port = port; return u.href; };
  const settings = {
    NODE_ENV: 'production', KOOTT_ENV: 'local', LOCAL_SERVICE_HOSTS: 'db,rest,outside,site', LOG_LEVEL: 'info', LIVE_JOBS: 'off',
    DATABASE_URL: inside(db.DATABASE_URL, 'db', 5432), DATABASE_API_URL: 'http://rest:3000', DATABASE_API_KEY: db.DATABASE_API_KEY,
    STORAGE_URL: 'http://outside:8080', STORAGE_KEY: secret(), AUTH_URL: 'http://outside:8080', AUTH_KEY: secret(),
    JWT_SECRET: secret(), FRONTEND_URL: site, ALLOWED_ORIGINS: site, LISTING_WEBHOOK_SECRET: secret(), CONTACT_RELAY_SECRET: relay,
    FRONTEND_REVALIDATE_URL: 'http://site:3000/api/revalidate', FRONTEND_REVALIDATE_SECRET: revalidate,
    RAZORPAY_TEST_KEY_ID: world.razorpay.keys.id, RAZORPAY_TEST_KEY_SECRET: world.razorpay.keys.secret, RAZORPAY_TEST_WEBHOOK_SECRET: world.razorpay.keys.webhook,
    EMAILS_OFF: 'on', EMAIL_USER: 'koott@example.invalid', EMAIL_PASSWORD: 'none', PAYMENT_ALERT_EMAIL: 'alerts@example.invalid', COMPANY_ADMIN_EMAIL: 'team@example.invalid',
    PHONE_OTP_TEST_NUMBERS: PHONES.join(','), PHONE_OTP_TEST_CODE: '482915',
    GOOGLE_CLIENT_ID: 'proof.apps.example.invalid', GOOGLE_CLIENT_SECRET: secret(), GOOGLE_REFRESH_TOKEN: secret(), GOOGLE_OAUTH_REDIRECT_URI: `${site}/oauth`, NODE_EXTRA_CA_CERTS: '/stand-ins/cert.pem',
  };
  fs.writeFileSync(stackFile, JSON.stringify({ name, network, branch: 'hari-dev', folder: path.join(folder, 'records'), ports: { api: ports.api, site: ports.site }, volumes: [`${world.certFile}:/stand-ins/cert.pem:ro`],
    env: { api: settings, jobs: {}, site: { API_INTERNAL_URL: 'http://api:5001/api', SESSION_COOKIE_NAME: 'koott_session', CONTACT_RELAY_SECRET: relay, REVALIDATE_SECRET: revalidate } } }), { mode: 0o600 });

  // The commits: this one, with a made-up answer in each note that waits for a commit of koott-f or for
  // one that is younger than the oldest this proof uses.
  execFileSync('git', ['clone', '--quiet', ROOT, apiRepo], { stdio: 'ignore' });
  git('checkout', '-q', '-B', 'hari-dev');
  const oldest = siteCommits.at(-1);
  const tooYoung = (sha) => spawnSync('git', ['-C', KOOTT_F, 'merge-base', '--is-ancestor', sha, oldest]).status !== 0;
  const answered = {};
  for (const f of fs.readdirSync(path.join(apiRepo, NOTES))) {
    const text = JSON.parse(fs.readFileSync(path.join(apiRepo, NOTES, f), 'utf8'));
    if (!text.site || (text.site.needs && !tooYoung(text.site.needs))) continue;
    const { needsWhy, ...site } = text.site;
    answered[`${NOTES}/${f}`] = { ...text, site: { ...site, needs: oldest } };
  }
  // One that waits for a commit of koott-f that is not known yet.
  const waiting = `${NOTES}/2026-12-25-waits-for-the-site.json`;
  commit({ [waiting]: note({ site: { needs: null, needsWhy: 'The page is not there yet.', order: 'together' } }) }, 'waits for the site');
  answered[waiting] = note({ site: { needs: oldest, order: 'together' } });
  const unfilled = await command(['plan', '--api', git('rev-parse', 'HEAD'), '--site', siteCommits[10], '--out', path.join(folder, 'out')], { quiet: true }).done;
  check(unfilled.code === 1 && /not known yet/.test(unfilled.text), 'a version is refused while a note does not know the commit of koott-f it needs', unfilled.text);
  const first = commit(answered, 'the first version of this proof');
  apiImage = `${name}/api:${first.slice(0, 12)}`;
  images.add(apiImage);
  console.log('     building koott-b ...');
  docker('build', '--quiet', '--tag', apiImage, '--build-arg', `GIT_COMMIT=${first}`, apiRepo);
  await ours(apiImage, first);

  // api.razorpay.com and Google are this Mac's stand-ins, by their real names.
  const pass = `const net=require('net');for(const [from,to] of [[443,${ports.outside}],[8080,${ports.nearby}]])net.createServer((a)=>{const b=net.connect(to,'host.docker.internal');const end=()=>{a.destroy();b.destroy();};a.on('error',end).on('close',end).pipe(b);b.on('error',end).on('close',end).pipe(a);}).listen(from,'0.0.0.0');`;
  docker('run', '--detach', '--name', `${name}-outside`, '--network', network, '--network-alias', 'outside', ...standIns.OUTSIDE_HOSTS.flatMap((h) => ['--network-alias', h]), '--init', '--read-only', '--memory', '128m', apiImage, 'node', '-e', pass);
  listen();
  await standInSite(siteCommits[10]);
  const r = await release(first, siteCommits[10]);
  check(r.code === 0 && same(await now(), seven(first, siteCommits[10], first)), `the first release of all: exit ${r.code} after ${r.seconds} s`, r.text.slice(-1500));
  if (r.code !== 0) throw new Error('nothing more can be proven');
  return { client, world, settings, first };
}

// ── The parts ────────────────────────────────────────────────────────────────────
const MIGRATION = '9001_only_for_the_proof';
/** A version with a database change of its own. */
const withChange = (more) => commit({ [`supabase/migrations/${MIGRATION}.sql`]: 'alter table public.blogs add column if not exists only_for_the_proof text;\nnotify pgrst, \'reload schema\';\n', [`${NOTES}/2026-12-25-proof.json`]: note({ migrations: [MIGRATION], ...more }) }, 'a change of the database');

const parts = {
  async good({ client, world, settings }) {
    await bookings({ world, client, settings });
    reader();
    await sleep(5000);
    const api = withChange({ swap: 'stop old first' });
    const real = process.env.REAL_SITE;
    const site = real ? JSON.parse(docker('image', 'inspect', '--format', '{{json .Config.Labels}}', real))['org.opencontainers.image.revision'] : siteCommits[9];
    if (real) { const ref = `${name}/site:${site.slice(0, 12)}`; images.add(ref); docker('tag', real, ref); await ours(ref, site); } else await standInSite(site);
    const r = await release(api, site);
    console.log(r.page.replace(/^/gm, '     > '));
    const done = record();
    check(r.code === 0 && done.state === 'good', `a good release with ${real ? 'the real site' : 'a stand-in for the site'}: exit ${r.code} after ${r.seconds} s`, r.text.slice(-2000));
    check(same(await now(), seven(api, site, api)), 'the three answer with the commits of the plan', await now());
    check(['api', 'site', 'jobs'].every((a) => docker('container', 'inspect', '--format', '{{.Image}}', `${name}-${a}`) === done.images[a === 'site' ? 'site' : 'api'].id), 'and run the images that were built, by fingerprint');
    const { rows } = await client.query('select count(*)::int as n from schema_migrations where file_name like $1', [`${MIGRATION}%`]);
    check(rows[0].n === 1, 'the database change went in once');
    check(done.pauseSeconds < 60, `bookings were paused for ${done.pauseSeconds} s, under 60`);
    const [oldApi, newApi] = lives.filter((l) => l.app === 'api').slice(-2);
    check(longestGap(oldApi.to, newApi.from) < 2, `the home page could be read while no API ran (longest wait ${longestGap(oldApi.to, newApi.from).toFixed(1)} s)`);
    const [oldSite, newSite] = lives.filter((l) => l.app === 'site').slice(-2);
    console.log(`     the site itself was away for ${longestGap(oldSite.to - 1000, newSite.from + 30000).toFixed(1)} s while it changed`);
    check(oldApi.code === '0' && oldSite.to > 0, `the old API ended by itself with exit ${oldApi.code}, it was not killed`);
    const text = fs.readFileSync(path.join(folder, 'records', 'releases', `${done.id}.json`), 'utf8') + r.text + r.page;
    check(!Object.entries(settings).some(([k, v]) => /KEY|SECRET|TOKEN|PASSWORD|DATABASE_URL/.test(k) && v.length > 12 && text.includes(v)), 'no secret stands in the output or the record');
    await nobodyLost(client);
  },

  async bad({ client, world, settings, first }) {
    await bookings({ world, client, settings });
    const old = seven(first, siteCommits[10], first);
        const cases = [
      ['a site that does not start', { site: true }, /the site stopped by itself/],
      ['an API that answers "unhealthy"', { lines: ['CMD ["node", "-e", "require(\'http\').createServer((q, s) => { s.statusCode = 500; s.end(); }).listen(5001)"]'] }, /the API did not become healthy/],
      ['an API that falls over after a minute', { files: { 'fall.cjs': "if (process.argv[1].endsWith('server.js')) setTimeout(() => process.exit(1), 60000);\n" }, lines: ['COPY fall.cjs /app/fall.cjs', 'CMD ["node", "-r", "/app/fall.cjs", "server.js"]'] }, /the API stopped by itself/],
      ['jobs that do not start', { files: { 'worker.js': 'process.exit(1);\n' }, lines: ['COPY worker.js /app/worker.js'] }, /the jobs process stopped by itself/],
    ];
    for (const [i, [what, how, why]] of cases.entries()) {
      const api = commit({}, what);
      await derived('api', api, apiImage, how.site ? {} : how);
      const site = siteCommits[9 - i];
      await standInSite(site, how.site ? 'broken' : '');
      const r = await release(api, site);
      const done = record();
      check(r.code === 2 && /^Went back: /m.test(r.text) && why.test(done.reason), `${what}: exit ${r.code}, "${done.reason}"`, r.text.slice(-1500));
      check(done.backSeconds < 300 && same(await now(), old), `the previous three run again after ${done.backSeconds} s, the whole run took ${r.seconds} s`, await now());
    }

    // A release that is not safe to go back over stops, and the corrected one fails at its database change.
    const unsafe = commit({ [`${NOTES}/2026-12-26-proof.json`]: note({ swap: 'stop old first', backIsSafe: false, backWhy: 'It could send a refund twice.', decides: 'the founder' }) }, 'not safe to go back over');
    await derived('api', unsafe, apiImage, { files: { 'fall.cjs': "if (process.argv[1].endsWith('server.js')) process.exit(1);\n" }, lines: ['COPY fall.cjs /app/fall.cjs', 'CMD ["node", "-r", "/app/fall.cjs", "server.js"]'] });
    await standInSite(siteCommits[5]);
    const sql = "do $$ begin raise exception 'employee number 4711 is there twice'; end $$;\n";
    const corrected = commit({ [`supabase/migrations/${MIGRATION}.sql`]: sql, [`${NOTES}/2026-12-27-proof.json`]: note({ migrations: [MIGRATION] }) }, 'corrected, and its database change fails');
    await derived('api', corrected, apiImage, { files: { m: sql }, lines: [`COPY m /app/supabase/migrations/${MIGRATION}.sql`] });
    const paused = async () => { const [api, site, jobs] = await now(); return api === null && jobs === null && site !== null; };
    const stopped = await release(unsafe, siteCommits[5]);
    check(stopped.code === 3 && await paused(), `a release that is not safe to go back over: exit ${stopped.code}, bookings are paused`, stopped.text.slice(-1500));
    const count = lives.filter((l) => l.app !== 'site').length;
    const again = await release(corrected, siteCommits[5]);
    await sleep(1000);
    check(again.code === 3 && record().state === 'waiting for a decision' && await paused() && lives.filter((l) => l.app !== 'site').length === count, `the corrected one fails at the database: exit ${again.code}, "${record().reason}"; no API and no jobs process was started`, [await now(), again.text.slice(-1500)]);
    check(/BOOKINGS ARE PAUSED/.test(again.text) && /the founder decides/.test(again.text) && !/old version ran|previous three run/.test(again.text), 'its last lines say that bookings are paused and who decides, and nothing about an old version that runs');
    const kept = fs.readdirSync(path.join(folder, 'records', 'failed-tasks')).map((f) => fs.readFileSync(path.join(folder, 'records', 'failed-tasks', f), 'utf8')).join('');
    check(again.text.includes(`${MIGRATION} failed`) && !/4711/.test(again.text + JSON.stringify(record())) && /4711/.test(kept), 'the failed change is named; what it said about a row stands in the file only');
    const decided = await call('back', '--approved-by', 'a-made-up-name', '--decided-by', 'founder');
    check(decided.code === 0 && same(await now(), old), `once the founder has decided, the old three run again: exit ${decided.code}`, [await now(), decided.text.slice(-1500)]);
    await nobodyLost(client);
  },

  async back({ client, world, settings, first }) {
    await bookings({ world, client, settings });
    const second = withChange();
    await derived('api', second, apiImage, { files: { m: fs.readFileSync(path.join(apiRepo, `supabase/migrations/${MIGRATION}.sql`), 'utf8') }, lines: [`COPY m /app/supabase/migrations/${MIGRATION}.sql`] });
    await standInSite(siteCommits[9]);
    const r = await release(second, siteCommits[9]);
    check(r.code === 0, `a second release: exit ${r.code} after ${r.seconds} s`, r.text.slice(-1500));
    const looked = await call('back');
    check(looked.code === 0 && /Nothing was changed/.test(looked.text) && same(await now(), seven(second, siteCommits[9], second)), 'back without an approval only says what it would do');
    const back = await call('back', '--approved-by', 'a-made-up-name');
    check(back.code === 0 && same(await now(), seven(first, siteCommits[10], first)), `back by choice: exit ${back.code}, the pair before runs, bookings were paused for ${record().pauseSeconds} s`, back.text.slice(-1500));
    const { rows } = await client.query("select count(*)::int as n from information_schema.columns where table_name = 'blogs' and column_name = 'only_for_the_proof'");
    check(rows[0].n === 1, 'the database change stays');

    const unsafe = commit({ [`${NOTES}/2026-12-26-proof.json`]: note({ swap: 'stop old first', backIsSafe: false, backWhy: 'It could send a refund twice.', decides: 'the founder' }) }, 'not safe to go back over');
    await derived('api', unsafe, apiImage, { files: { 'fall.cjs': "if (process.argv[1].endsWith('server.js')) process.exit(1);\n" }, lines: ['COPY fall.cjs /app/fall.cjs', 'CMD ["node", "-r", "/app/fall.cjs", "server.js"]'] });
    await standInSite(siteCommits[8]);
    const stopped = await release(unsafe, siteCommits[8]);
    const after = await now();
    check(stopped.code === 3 && /BOOKINGS ARE PAUSED/.test(stopped.text) && /the founder decides/.test(stopped.text) && after[0] === null && after[2] === null && after[1] !== null, `where going back is not safe: exit ${stopped.code}, no API, no jobs, the site can be read`, [after, stopped.text.slice(-1500)]);
    const no = await call('back', '--approved-by', 'a-made-up-name');
    check(no.code === 1 && /not safe/.test(no.text) && (await now())[0] === null, 'going back all the same is refused without the name of who decided', no.text);
    const decided = await call('back', '--approved-by', 'a-made-up-name', '--decided-by', 'founder');
    check(decided.code === 0 && same(await now(), seven(first, siteCommits[10], first)), `and done with it: exit ${decided.code}`, [await now(), decided.text.slice(-1500)]);
    await nobodyLost(client);
  },

  async killed({ client, world, settings }) {
    await bookings({ world, client, settings });
    /** Runs a good release and kills the whole program, its docker commands too, once `when` holds. */
    const killWhen = async (i, when) => {
      const api = commit({}, `version ${i}`);
      await derived('api', api, apiImage);
      await standInSite(siteCommits[i]);
      await planAndBuild(api, siteCommits[i]);
      const p = command(['run', '--plan', planFile, '--approved-by', 'a-made-up-name']);
      while (!when() && p.code === undefined) await sleep(20);
      process.kill(-p.child.pid, 'SIGKILL');
      await p.done;
      return api;
    };
    const finish = async (...more) => {
      const early = await call('finish', '--approved-by', 'somebody-else', ...more);
      check(early.code === 1 && /may still be running/.test(early.text), 'at once, finish is refused: the killed one could still be alive', early.text);
      await sleep(92000);
      return call('finish', '--approved-by', 'somebody-else', ...more);
    };
    const count = () => lives.filter((l) => l.app === 'api').length;
    let had = count();
    // The new API container has just begun: nobody has seen it healthy, the old one is gone.
    const third = await killWhen(9, () => count() > had);
    check(record().state === 'running', `killed right after the new API had started (the record stands at "${record().step}")`);
    const r = await finish();
    check(r.code === 0 && record().state === 'good' && same(await now(), seven(third, siteCommits[9], third)), `finish ends it: exit ${r.code}, the new three run`, [await now(), r.text.slice(-1500)]);
    // The old API was told to stop and no new one has started: bookings are paused, and nobody is there.
    had = lives.filter((l) => l.app === 'api' && l.to < Infinity).length;
    await killWhen(8, () => lives.filter((l) => l.app === 'api' && l.to < Infinity).length > had);
    const u = await finish('--undo');
    check(u.code === 2 && record().state === 'went back' && same(await now(), seven(third, siteCommits[9], third)), `killed in the pause, then finish --undo: exit ${u.code}, the three before it run`, [await now(), u.text.slice(-1500)]);
    const nothing = await call('finish', '--approved-by', 'somebody-else');
    check(nothing.code === 0 && /nothing to finish/.test(nothing.text), 'after that there is nothing to finish');
    await nobodyLost(client);
  },
};

async function main() {
  const from = Date.now();
  const place = await prepare();
  await parts[part](place);
  neverTwo();
  await place.client.end();
  console.log(`${failed ? `${failed} FAILED` : 'All held'}, ${part}, in ${Math.round((Date.now() - from) / 1000)} s`);
}
main().catch((err) => { failed += 1; console.log(`FAIL it stopped: ${err.stack}`); }).finally(() => process.exit(failed ? 1 : 0));
