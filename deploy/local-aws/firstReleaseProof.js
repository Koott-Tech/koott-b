#!/usr/bin/env node
/**
 * Proves the first release in production (story 9.2): production's structure without one row, the real koott-b image
 * and the real steps (deploy/release/steps.js) with containers on this Mac. The site is the stand-in of releaseProof.js.
 *
 *   node deploy/local-aws/firstReleaseProof.js       about 4 minutes; needs Docker
 *
 *   1. as on staging the empty database is refused; 2. as in production it passes, and says so; 3. `shown` stays strict,
 *   also with both doors shut; 4. after an opening, and after a return from it, the same database is refused again;
 *   5. after the return it passes for whoever says --old-system-leads, and before the return that word is refused.
 *
 * The web addresses have not moved: the site's name leads to a foreign server, which must receive nothing, and the
 * site is told at a stand-in for CloudFront (firstReleaseFronts.cjs).
 *
 * The API and the jobs run as local, because production's settings are not on this Mac. The one-off tasks have
 * KOOTT_ENV=production. The watching at the end of a release is made shorter. Not shown: AWS, and the real site.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { Client } = require('pg');
const stack = require('./stack');
const { ownRun } = require('./ownRun');
const { records, fileStore } = require('../release/record');
const { createSteps, wordRefused } = require('../release/steps');
const local = require('../release/targets/local');
const { noteOpening, note } = require('../../scripts/database-copy/notes');
const { close } = require('../../scripts/database-copy/writes');

const ROOT = path.join(__dirname, '..', '..');
const own = ownRun('koott-first-release', { plain: [55752, 55753], ports: { api: 55754, site: 55755 } });
const { name, folder, ports } = own;
const [SITE, FRONT] = ['www.koott.test', 'd0madeup0000.cloudfront.net'];
const COMMIT = 'c'.repeat(40);
const images = {};
own.atEnd(() => {
  spawnSync('docker', ['rm', '--force', ...['api', 'jobs', 'site', 'task', 'front', 'foreign'].map((x) => `${name}-${x}`)], { stdio: 'ignore' });
  if (images.api) spawnSync('docker', ['image', 'rm', '--force', images.site?.ref, images.api.ref].filter(Boolean), { stdio: 'ignore' });
});
let failed = 0; let passed = 0;
const check = (ok, what, detail) => { if (ok) passed += 1; else failed += 1; console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok ? '' : `\n     ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`); };
const secret = () => crypto.randomBytes(24).toString('hex');

function build(app, context, dockerfile) {
  const ref = `${name}/${app}:first`;
  images[app] = { ref, commit: COMMIT };
  execFileSync('docker', ['build', '--quiet', '--tag', ref, '--build-arg', `GIT_COMMIT=${COMMIT}`, ...(dockerfile ? ['-f', dockerfile] : []), context], { stdio: ['ignore', 'ignore', 'inherit'] });
  images[app].id = execFileSync('docker', ['image', 'inspect', '--format', '{{.Id}}', ref], { encoding: 'utf8' }).trim();
}

async function main() {
  const began = Date.now();
  build('api', ROOT);
  fs.copyFileSync(path.join(__dirname, 'releaseSite.cjs'), path.join(folder, 'site.cjs'));
  fs.copyFileSync(path.join(__dirname, 'firstReleaseFronts.cjs'), path.join(folder, 'fronts.cjs'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-keyout', path.join(folder, 'key.pem'), '-out', path.join(folder, 'cert.pem'), '-subj', `/CN=${SITE}`, '-addext', `subjectAltName=DNS:${SITE}`], { stdio: 'ignore' });
  fs.chmodSync(path.join(folder, 'key.pem'), 0o644); // made up a moment ago, and read by another user in the container
  fs.writeFileSync(path.join(folder, 'Dockerfile'), `FROM ${images.api.ref}\nCOPY site.cjs fronts.cjs key.pem cert.pem /app/\nCMD ["node", "site.cjs"]\n`);
  build('site', folder);

  own.plain.production = true;
  const db = stack.start(own.plain, { stdio: 'ignore' });
  const client = new Client({ connectionString: db.DATABASE_URL });
  client.on('error', () => {});
  await client.connect();
  const revalidate = secret();
  const settings = {
    NODE_ENV: 'production', KOOTT_ENV: 'local', LOCAL_SERVICE_HOSTS: 'db,rest,site,api', LIVE_JOBS: 'off', EMAILS_OFF: 'on',
    DATABASE_URL: Object.assign(new URL(db.DATABASE_URL), { hostname: 'db', port: '5432' }).href, DATABASE_API_URL: 'http://rest:3000', DATABASE_API_KEY: db.DATABASE_API_KEY,
    STORAGE_URL: 'http://rest:3000', STORAGE_KEY: secret(), AUTH_URL: 'http://rest:3000', AUTH_KEY: secret(), JWT_SECRET: secret(),
    FRONTEND_URL: `http://localhost:${ports.site}`, ALLOWED_ORIGINS: `http://localhost:${ports.site}`,
    FRONTEND_REVALIDATE_URL: 'http://site:3000/api/revalidate', FRONTEND_REVALIDATE_SECRET: revalidate,
  };
  const beside = (which, alias) => execFileSync('docker', ['run', '--detach', '--pull', 'never', '--name', `${name}-${which}`, '--network', `${own.plain.project}_default`, '--network-alias', alias,
    '-e', `SERVE=${which}`, '-e', `SITE_NAME=${SITE}`, images.site.id, 'node', 'fronts.cjs'], { stdio: 'ignore' });
  beside('front', FRONT); beside('foreign', SITE);
  const arrivedAt = (which) => execFileSync('docker', ['logs', `${name}-${which}`], { encoding: 'utf8' }).trim().split('\n').filter((l) => l !== 'listens');
  const targetWith = (file, more) => {
    const at = path.join(folder, file);
    fs.writeFileSync(at, JSON.stringify({ name, network: `${own.plain.project}_default`, folder: path.join(folder, 'records'), ports, volumes: [`${path.join(folder, 'cert.pem')}:/made-up-ca.pem:ro`],
      env: { api: { ...settings, ...more }, jobs: {}, site: { API_INTERNAL_URL: 'http://api:5001/api', REVALIDATE_SECRET: revalidate } } }), { mode: 0o600 });
    return local('local', { stack: at });
  };
  const apps = targetWith('apps.json');
  const outside = { KOOTT_ENV: 'production', FRONTEND_REVALIDATE_URL: `https://${SITE}/api/revalidate`, NODE_EXTRA_CA_CERTS: '/made-up-ca.pem' };
  const tasks = targetWith('tasks.json', { ...outside, SITE_FRONT: FRONT });
  const untold = targetWith('untold.json', outside);
  const store = records(fileStore(path.join(folder, 'records')));
  const task = async (...words) => { const r = await tasks.task(images.api, ['node', ...words]); return { code: r.code, out: r.out.trim() }; };

  /** As a process of this Mac: a container cannot reach names under .localhost, and SITE_ADDRESSES takes no others without https. */
  const shown = () => {
    const env = { PATH: process.env.PATH, KOOTT_ENV: 'local', SITE_ADDRESSES: `main http://www.koott.localhost:${ports.site} http://api.koott.localhost:${ports.api} koott.localhost, portal http://portal.localhost http://api.portal.localhost portal.localhost` };
    const r = spawnSync(process.execPath, ['--require', path.join(ROOT, '__tests__/support/noDotenv.cjs'), 'scripts/release-task.js', 'shown'], { cwd: ROOT, env, encoding: 'utf8', timeout: 180000 });
    return { code: r.status, out: `${r.stdout}${r.stderr}`.trim() };
  };
  let n = 0; let good = null;
  const production = { task: (image, args, o) => tasks.task(image, args, o) };
  /** Both lists have nothing in the database. */
  const NONE = /^THE DATABASE HOLDS NO THERAPIST .*\nTHE DATABASE HOLDS NO POST /m;
  /** One release as deploy/release/release.js begins it, from its first step on. */
  const release = async (environment, said = {}) => {
    n += 1;
    const target = { ...apps, environment, task: (image, args, o) => tasks.task(image, environment === 'production' || !args.includes('scripts/migrate.js') ? args : [...args, '--allow-production'], o), limits: { pages: 8000, watch: 10000 } };
    const id = `20261226-00000${n}-ccccccc`;
    const r = { id, kind: 'release', environment, state: 'running', images: { ...images }, previous: good, migrations: [], ask: null, order: 'api first', pause: false, back: { safe: true }, said, steps: [], newStarted: false };
    await store.save(r);
    const turn = await store.take(id, (await store.lastTurn()).n);
    const done = await createSteps({ target, records: store, turn, say: (l) => console.log(`     | ${l}`) }).run(r);
    if (done.state === 'good') good = { release: id, images: { ...images } };
    return done;
  };

  const staging = await release('staging');
  check(staging.state === 'nothing runs' && /^the home page lists no therapist/.test(staging.reason), `as on staging: "${staging.state}", ${staging.reason}`, staging);
  const list = async (where) => { const r = await apps.ask('api', where); return `${r.status} ${r.text}`; };
  const first = await release('production');
  check(first.state === 'good' && first.warnings?.length === 2, `as in production: "${first.state}", with ${first.warnings?.length} warnings`, first);
  if (first.state !== 'good') return;
  check(/^200 .*"psychologists":\[\]/.test(await list('/api/public/psychologists')) && /^200 .*"blogs":\[\]/.test(await list('/api/blogs?limit=50')), 'the real API answers 200 and an empty list, twice');

  await client.query("insert into public.switch_doors (bookings, jobs) values ('shut', 'shut')");
  let r = shown();
  check(r.code === 1 && r.out === 'MISSING: the API lists no therapist.\nMISSING: the API lists no post.', 'shown: 1, and names both', r);
  await client.query("insert into psychologists (first_name, last_name, email, password_hash, designation, description, individual_session_price, is_active, shown_on_site, slug, display_order) values ('Thara', 'Sample', 'thara@example.invalid', 'x', 'Counselling Psychologist', 'Made up', 1500, true, true, 'thara-sample', 1)");
  await client.query("insert into blogs (slug, title, excerpt, content, status) values ('a-made-up-post', 'A made-up post', 'Short', 'Long', 'published')");
  // The API keeps its public answers for minutes. The trigger's notice clears them, and has no address here.
  spawnSync('docker', ['restart', '--timeout', '2', `${name}-api`], { stdio: 'ignore' });
  for (let i = 0; i < 60 && !(await apps.healthy('api')); i += 1) await new Promise((done) => { setTimeout(done, 500); });
  r = await task('scripts/release-task.js', 'refresh');
  check(r.code === 0 && /NEVER OPENED/.test(r.out) && !/HOLDS NO/.test(r.out), 'refresh says that the site was never opened, and that the database holds both', r);
  r = shown();
  check(r.code === 0, 'shown: 0 with both there, while the doors are shut and the sitemap is empty on purpose', r);
  spawnSync('docker', ['stop', '--timeout', '2', `${name}-api`], { stdio: 'ignore' });
  r = shown();
  check(r.code === 2 && /COULD NOT LOOK: the API/.test(r.out), 'shown: 2 without the API', r);
  spawnSync('docker', ['start', `${name}-api`], { stdio: 'ignore' });

  // Without its rows again. What copy.js open and close and back.js end do, by their own functions.
  await client.query('delete from psychologists; delete from blogs');
  const says = async (what, line, code = 0) => { r = await task('scripts/release-task.js', 'opened'); check(r.code === code && r.out.startsWith(line) && NONE.test(r.out), `opened: ${what}: ${line}`, r); };
  await noteOpening(client);
  await says('after the opening', 'OPENED.');
  await note(client, 'returned', {});
  await says('Koott stays on the new system, and only the feed ended', 'OPENED.');
  const asked = { said: { oldSystemLeads: true }, images };
  check(/does not count here: the database says that the site was opened/.test(await wordRefused(production, asked)), 'the word does not count while the new system is open');
  await close(client);
  await says('after a return, with its tables closed', 'RETURNED.');
  check(await wordRefused(production, asked) === null, 'now the word counts');
  const later = await release('production');
  check(later.state === 'went back' && /lists no therapist .*--old-system-leads/.test(later.reason), `without the word: "${later.state}", ${later.reason}`, later);
  const led = await release('production', { oldSystemLeads: true });
  check(led.state === 'good' && led.warnings?.length === 2 && led.warnings.every((l) => l.includes('the old system leads')), `with it: "${led.state}", with ${led.warnings?.length} warnings`, led);

  const told = arrivedAt('front');
  check(told.length >= 3 && told.every((l) => l === `POST ${SITE}/api/revalidate with the secret`), `the site was told ${told.length} times at CloudFront's own name, under its own`, told);
  r = await untold.task(images.api, ['node', 'scripts/release-task.js', 'refresh']);
  check(r.code === 1 && /^The site was not told .*SITE_FRONT/m.test(r.out), 'without CloudFront\'s name: not sent, 1, and says what to do', r);
  check(arrivedAt('foreign').length === 0, 'the foreign server under the site\'s name received nothing', arrivedAt('foreign'));
  await tasks.task(images.api, ['node', '-e', `fetch('https://${SITE}/look')`]);
  check(arrivedAt('foreign').includes(`GET ${SITE}/look without a secret`), 'it would have said so: a call made on purpose arrives there', arrivedAt('foreign'));
  await client.end();
  console.log(`     ${Math.round((Date.now() - began) / 1000)} s`);
}

main().catch((err) => check(false, `stopped: ${err.stack}`)).then(() => {
  console.log(`${failed ? `${failed} FAILED, ` : 'All passed: '}${passed} checks`);
  process.exit(failed ? 1 : 0);
});
