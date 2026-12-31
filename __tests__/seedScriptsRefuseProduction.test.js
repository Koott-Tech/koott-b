/**
 * Story 1.4 (parallel AWS; AD-18): every script that writes demo or seed data stops itself on
 * production before it makes a request. Each script is started for real against a stand-in server
 * on this machine that records every request; .env is never read.
 *
 * The control case (KOOTT_ENV=demo) shows a script does reach that server when it is allowed
 * to, so an empty list in the other cases means the refusal worked.
 */
jest.setTimeout(60000);

const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const { ROOT, REQUIRED_OK } = require('./support/envTestKit.cjs');

const SCRIPTS = [
  'seed-initial-data', 'seedDemoUsers', 'seedDemoTherapists', 'seedDemoAvailability', 'seedDemoTherapistData',
  'seedDemoProfileExtras', 'seedDemoGaps', 'seedLiveVoiceIntros', 'seedFooterConfig', 'insert_events',
  'importKoottTherapists', ['importJobsEvents', '--all'], ['importWixContent', '--all'],
].map((s) => [].concat(s));
/**
 * Scripts that write and do not refuse production: maintenance, run there by a person.
 * releaseMetaQueue, clearAnalyticsData and backfill-package-groups write only with a flag.
 */
const MAINTENANCE = [
  'backfill-package-commissions', 'backfill-package-groups', 'clearAnalyticsData',
  'createMarketingUser', 'fix-multi-session-package-types', 'releaseMetaQueue', 'setListingWebhook',
];
/** Guarded in their own way (this machine only, or --allow-production), or they write nothing. */
const OTHERS = ['release-task', 'storage-private-buckets', 'storage-voice-bucket', 'migrate', 'closeKnownPasswords', 'bootstrap-database', 'check-package-types', 'check-migrations', 'check-production-commits', 'check-upload-limits', 'env-example', 'money-coverage', 'test-as-github', 'list-missing-prices', 'healthcheck', 'check-staff-list-gone', 'check-staff-list-saved', 'shown-therapists', 'count-odd-report-headings', 'count-packages-without-plan', 'count-old-calendar-entries', 'count-old-money', 'ask-database', 'count-zero-prices', 'list-couple-rates', 'list-lost-rates', 'list-wrong-plans', 'repair-bookings', 'make-emails', 'backfill-session-commissions-from-july'];

let server;
let address;
const requests = [];
beforeAll(async () => {
  server = http.createServer((req, res) => {
    requests.push(`${req.headers.apikey} ${req.method} ${req.url}`);
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end('{"message":"stand-in"}');
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  address = `http://127.0.0.1:${server.address().port}`;
});
const children = new Set();
afterAll(async () => {
  children.forEach((c) => c.kill('SIGKILL'));
  server.closeAllConnections();
  await new Promise((r) => { server.close(r); });
});

/** Runs a script; the key tells its requests from another script's. */
let runs = 0;
function start([script, ...args], vars, stopAtRequest = false) {
  runs += 1;
  const key = `service-fake-run-${runs}`;
  const mine = () => requests.filter((r) => r.startsWith(`${key} `));
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['-r', path.join(__dirname, 'support', 'noDotenv.cjs'), `scripts/${script}.js`, ...args], {
      cwd: ROOT,
      env: {
        PATH: process.env.PATH, HOME: process.env.HOME, ...REQUIRED_OK, SUPABASE_URL: address, SUPABASE_ANON_KEY: key, SUPABASE_SERVICE_ROLE_KEY: key,
        DEMO_USERS_PASSWORD: 'Made-up-Pass-2026!', SEED_ADMIN_PASSWORD: 'made-up', SEED_PSYCHOLOGIST_PASSWORD: 'made-up', SEED_CLIENT_PASSWORD: 'made-up', ...vars,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.add(child);
    let out = '';
    [child.stdout, child.stderr].forEach((s) => s.on('data', (c) => { out += c; }));
    const watch = setInterval(() => { if (stopAtRequest && mine().length) child.kill('SIGKILL'); }, 50);
    const limit = setTimeout(() => child.kill('SIGKILL'), 20000);
    child.on('close', (code) => { clearInterval(watch); clearTimeout(limit); children.delete(child); resolve({ code, out, requests: mine() }); });
  });
}

const CASES = [
  ['KOOTT_ENV=production', { NODE_ENV: 'production', KOOTT_ENV: 'production' }, /KOOTT_ENV is production/],
  ['NODE_ENV=production without KOOTT_ENV', { NODE_ENV: 'production' }, /KOOTT_ENV is not set/],
  ['a KOOTT_ENV that is no known word', { NODE_ENV: 'development', KOOTT_ENV: 'prodution' }, /KOOTT_ENV is not local/],
  ['KOOTT_ENV=local with an address elsewhere', { NODE_ENV: 'production', KOOTT_ENV: 'local', DATABASE_URL: 'postgresql://app:pw@db.example.invalid/koott' }, /KOOTT_ENV is local, but DATABASE_URL/],
  ['a remote database nobody named', { NODE_ENV: 'development', DATABASE_URL: 'postgresql://app:pw@db.example.invalid/koott' }, /DATABASE_URL is remote/],
];
it.each(SCRIPTS.map((s) => [s[0], s]))('%s refuses production settings before any request', async (_, script) => {
  const got = await Promise.all(CASES.map(([, vars]) => start(script, vars)));
  got.forEach((r, i) => {
    expect([CASES[i][0], r.code, r.requests]).toEqual([CASES[i][0], 1, []]);
    expect(r.out).toMatch(CASES[i][2]);
    expect(r.out).not.toContain('example.invalid');
  });
});

// The two importers' data files are not in the repo, so without the refusal they stop there.
it.each(SCRIPTS.filter(([s]) => !/^import(Jobs|Wix)/.test(s)).map((s) => [s[0], s]))('control: %s reaches the database when it is the demo', async (_, script) => {
  const r = await start(script, { NODE_ENV: 'production', KOOTT_ENV: 'demo' }, true);
  expect([r.requests.length > 0, r.requests.length ? '' : r.out]).toEqual([true, '']);
});

it('every script in scripts/ is in one of the lists', () => {
  const files = fs.readdirSync(path.join(ROOT, 'scripts')).filter((f) => f.endsWith('.js')).map((f) => f.slice(0, -3));
  expect(files.sort()).toEqual([...SCRIPTS.map(([s]) => s), ...MAINTENANCE, ...OTHERS].sort());
});

it('check-upload-limits only reads, on production too, and prints no address', async () => {
  const r = await start(['check-upload-limits'], { NODE_ENV: 'production', KOOTT_ENV: 'production' });
  expect(r.requests.length).toBe(9);
  r.requests.forEach((q) => expect(q).toMatch(/ GET \/storage\/v1\/bucket\/[a-z-]+$/));
  expect(r.code).toBe(1); // the stand-in answers none
  expect(r.out.trim().split('\n').filter((l) => !/^[a-z-]+: COULD NOT BE READ$/.test(l))).toEqual([]);
});

it.each(['setListingWebhook', 'storage-voice-bucket', 'storage-private-buckets', 'check-upload-limits'])('%s says which setting is missing', async (script) => {
  const r = await start([script, '--check'], { NODE_ENV: 'development', SUPABASE_ANON_KEY: '' });
  expect([r.code, r.requests]).toEqual([1, []]);
  expect(r.out).toMatch(/Missing Supabase environment variables: SUPABASE_ANON_KEY\n/);
  expect(r.out).not.toMatch(/unreadable|\n\s+at /);
});
