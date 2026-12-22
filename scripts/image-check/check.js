#!/usr/bin/env node
/**
 * Checks a built koott-b image (story 1.2, criteria 4 and 5). About a minute.
 *
 *   npm run check:image -- <image>        exit 0 when every check holds
 *
 *   contents   every layer: only what .dockerignore names, no .env, test, git or key file, no
 *              secret by pattern; not root; every file the code requires is there
 *   API        read-only disk; a slow answer, and work begun after an answer, both finish when
 *              SIGTERM (twice) arrives; new connections are refused; exit 0
 *   worker     the same while a job runs under its Postgres lock; its health check; --run waits
 *              for work its job left running, still under the lock
 *   settings   each missing setting stops the API, the worker and the database tasks with exit
 *              1, the setting's name and no secret value
 *   tasks      bootstrap-database.js and migrate.js run from the image on an empty Postgres, and
 *              list-missing-prices.js on an empty database API
 *
 * It needs postgres:17 on this machine and pulls nothing. Its containers are named
 * koott-b-image-*, on their own network with no way out and no published port; they and the
 * network are removed at the end, whatever happens. Every value below is made up.
 */
const { execFile, execFileSync, spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const IMAGE = process.argv[2];
if (!IMAGE) {
  console.error('Usage: npm run check:image -- <image>');
  process.exit(1);
}

const NET = 'koott-b-image-net';
const STANDIN = 'koott-b-image-standin';
const DB = 'koott-b-image-db';
const started = new Set();
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });

/** docker, never throwing: { code, out } with stdout and stderr together. */
const docker = (args, input) => new Promise((resolve) => {
  const p = execFile('docker', args, { maxBuffer: 256e6 }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, out: `${stdout}${stderr}` }));
  p.stdin.on('error', () => {});
  p.stdin.end(input);
});
const must = async (args, input) => {
  const r = await docker(args, input);
  if (r.code !== 0) throw new Error(`docker ${args.slice(0, 4).join(' ')}: ${r.out.slice(-400)}`);
  return r.out.trim();
};

let failed = 0;
function check(what, ok, detail = '') {
  if (!ok) failed += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${detail === '' ? '' : `: ${detail}`}`);
}

const SETTINGS = {
  NODE_ENV: 'production',
  KOOTT_ENV: 'local',
  LOCAL_SERVICE_HOSTS: `${STANDIN},${DB}`,
  SUPABASE_URL: `http://${STANDIN}:3000`,
  SUPABASE_ANON_KEY: 'made-up-value-anon',
  SUPABASE_SERVICE_ROLE_KEY: 'made-up-value-service',
  JWT_SECRET: 'made-up-value-jwt',
  FRONTEND_URL: 'http://localhost:3000',
  ALLOWED_ORIGINS: 'http://localhost:3000',
  DATABASE_URL: `postgresql://postgres:made-up-value-db@${DB}:5432/postgres`,
};
const envArgs = (settings) => Object.entries(settings).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
const LIMITS = ['--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', '200'];

async function start(name, { args = [], settings = {}, image = IMAGE, memory = '512m', command = [] }) {
  await docker(['rm', '-f', name]);
  started.add(name);
  await must(['run', '-d', '--pull', 'never', '--name', name, '--network', NET, '--memory', memory, ...args, ...envArgs(settings), image, ...command]);
}
const logs = async (name) => (await docker(['logs', name])).out;
const events = async (name) => (await logs(name)).split('\n').flatMap((l) => { try { return [JSON.parse(l)]; } catch (_) { return []; } });
async function until(what, fn, ms = 30000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await wait(250);
  }
  throw new Error(`timed out waiting for ${what}`);
}
const healthy = async (name, part) => (await docker(['exec', name, 'node', 'scripts/healthcheck.js', part])).code === 0;
/** Exit code and how long the container ran on after `from`. */
async function exited(name, from) {
  const code = Number(await must(['wait', name]));
  const at = Date.parse(await must(['inspect', '-f', '{{.State.FinishedAt}}', name]));
  return { code, ms: at - from };
}
const seen = async () => JSON.parse(await must(['exec', STANDIN, 'node', '-e', "fetch('http://127.0.0.1:3000/__seen').then((r)=>r.text()).then(console.log)"]));

// ── contents ─────────────────────────────────────────────────────────────────
const APP_FILE = /^(package(-lock)?\.json|(server|worker)\.js|(analytics|config|controllers|jobs|middleware|routes|services|utils)\/([\w.-]+\/)*[\w.-]+\.js|assets\/(Certificate\.png|GreatVibes-Regular\.ttf)|templates\/[\w-]+\.pdf|scripts\/(bootstrap-database|migrate|list-missing-prices|healthcheck)\.js|supabase\/migrations\/\d{4}_\w+\.sql)$/;
const NEVER = /(^|\/)(\.env[^/]*|\.git|\.npmrc|\.aws|\.ssh|oauth-tokens\.json|tokens\.json|google-service-account\.json|id_(rsa|ed25519))(\/|$)|\.(p12|pfx|key)$/i;
/** npm's own empty file, in the base image. */
const BASE_FILE = 'usr/local/lib/node_modules/npm/.npmrc';
const TESTS = /(^|\/)(__tests__|coverage)(\/|$)|\.(test|spec)\.js$/;
const SECRETS = {
  'private key': /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----\s*[A-Za-z0-9+/]{40}/,
  'AWS key': /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  'Razorpay key': /\brzp_(?:live|test)_[A-Za-z0-9]{10,}/,
  'signed token': /\beyJ[A-Za-z0-9_-]{15,}\.eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{15,}/,
  'Google key': /\bAIza[0-9A-Za-z_-]{35}\b|\bGOCSPX-[A-Za-z0-9_-]{20,}/,
  'other token': /\b(?:ghp_|github_pat_|xox[bap]-|sk_live_|sb_secret_|sbp_)[A-Za-z0-9_-]{16,}/,
  'database password': /\bpostgres(?:ql)?:\/\/[^\s:/'"`$<{]+:(?!postgres@)[^\s@'"`$<{]+@(?!host\b)/,
};

async function contents() {
  const [info] = JSON.parse(await must(['image', 'inspect', IMAGE]));
  const { User, Entrypoint, Cmd, Env } = info.Config;
  check('user is not root', /^[1-9]\d*(:|$)/.test(User), User);
  check('node starts with no shell around it', !(Entrypoint || []).length && Cmd[0] === 'node', JSON.stringify(Cmd));
  const names = Env.map((e) => e.split('=')[0]);
  check('image settings', names.every((n) => ['PATH', 'NODE_VERSION', 'YARN_VERSION', 'NODE_ENV', 'GIT_COMMIT'].includes(n)), names.join(', '));
  const history = await must(['history', '--no-trunc', '--format', '{{.CreatedBy}}', IMAGE]);
  check('no secret in the build history', !Object.values(SECRETS).some((re) => re.test(history)));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'koott-b-image-'));
  try {
    const tar = (...args) => execFileSync('tar', args, { maxBuffer: 256e6 }).toString();
    await must(['save', '-o', path.join(dir, 'image.tar'), IMAGE]);
    tar('-xf', path.join(dir, 'image.tar'), '-C', dir);
    fs.rmSync(path.join(dir, 'image.tar'));
    const { Layers } = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'))[0];
    const bad = [];
    const found = [];
    let files = 0;
    let scanned = 0;
    Layers.forEach((layer, i) => {
      const file = path.join(dir, layer);
      const list = tar('-tf', file).split('\n').filter((f) => f && !f.endsWith('/')).map((f) => f.replace(/^\.?\//, ''));
      files += list.length;
      list.forEach((f) => {
        const own = f.startsWith('app/') && !f.startsWith('app/node_modules/') ? f.slice(4) : null;
        if ((NEVER.test(f) && f !== BASE_FILE) || (own && (TESTS.test(own) || !APP_FILE.test(own)))) bad.push(f);
      });
      if (!list.some((f) => f.startsWith('app/'))) return;
      const to = path.join(dir, `layer-${i}`);
      fs.mkdirSync(to);
      tar('-xf', file, '-C', to);
      list.filter((f) => f.startsWith('app/')).forEach((f) => {
        const full = path.join(to, f);
        if (!fs.lstatSync(full).isFile()) return;
        scanned += 1;
        const text = fs.readFileSync(full, 'latin1');
        Object.entries(SECRETS).forEach(([kind, re]) => {
          if (kind === 'database password' && /node_modules\/.*\.md$/.test(f)) return; // examples in pg's READMEs
          if (re.test(text)) found.push(`${f} (${kind})`);
        });
      });
      fs.rmSync(to, { recursive: true });
    });
    check(`${Layers.length} layers, ${files} files: none that should not be there`, !bad.length, bad.slice(0, 10).join(', '));
    check(`no secret in the ${scanned} files of /app`, !found.length, found.slice(0, 10).join(', '));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Inside the image: every relative require resolves; a certificate and the receipt template load. */
const INSIDE = `
const fs = require('fs'), path = require('path');
const missing = [];
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).forEach((e) => {
  const p = path.join(d, e.name);
  if (e.isDirectory()) return e.name === 'node_modules' ? undefined : walk(p);
  if (!p.endsWith('.js')) return undefined;
  for (const m of fs.readFileSync(p, 'utf8').matchAll(/require\\(\\s*['"](\\.[^'"]+)['"]\\s*\\)/g)) {
    try { require.resolve(path.resolve(path.dirname(p), m[1])); } catch (_) { missing.push(p + ' -> ' + m[1]); }
  }
});
walk('/app');
let written = 'EROFS';
try { fs.writeFileSync('/app/x', ''); written = 'written'; } catch (e) { written = e.code; }
(async () => {
  const { PDFDocument } = require('/app/node_modules/pdf-lib');
  const receipt = (await PDFDocument.load(fs.readFileSync('/app/templates/template.pdf'))).getPageCount();
  const missingAssets = ['Certificate.png', 'GreatVibes-Regular.ttf'].filter((f) => !fs.existsSync('/app/assets/' + f));
  console.log(JSON.stringify({ node: process.version, uid: process.getuid(), arch: process.arch, missing, written, receipt, missingAssets }));
})();`;

async function inside() {
  const r = await docker(['run', '--rm', '--pull', 'never', '--name', 'koott-b-image-inside', '--network', 'none', '--memory', '256m', ...LIMITS, IMAGE, 'node', '-e', INSIDE]);
  const got = JSON.parse(r.out.trim().split('\n').pop());
  check('Node 26, not root', /^v26\./.test(got.node) && got.uid !== 0, `${got.node} ${got.arch}, uid ${got.uid}`);
  check('every file the code and the scripts require is in the image', !got.missing.length, got.missing.join(', '));
  check('receipt template, certificate picture and font are in the image', got.receipt > 0 && !got.missingAssets.length);
  check('the disk is read-only', got.written === 'EROFS', got.written);
}

// ── API ──────────────────────────────────────────────────────────────────────
async function api() {
  const name = 'koott-b-image-api';
  await start(name, { args: [...LIMITS, '--tmpfs', '/tmp'], settings: SETTINGS });
  await until('the API', () => healthy(name, 'api'));
  check('API starts on a read-only disk and is healthy', true);

  const client = spawn('docker', ['exec', '-i', STANDIN, 'node', '-', name]);
  let out = '';
  client.stdout.on('data', (c) => { out += c; });
  client.stderr.on('data', (c) => { out += c; });
  const finished = new Promise((r) => { client.on('close', r); });
  client.stdin.end(fs.readFileSync(path.join(__dirname, 'client.js')));
  await until('the requests in flight', () => /^ready$/m.test(out));
  await wait(1000);
  const tmp = await must(['exec', name, 'ls', '-A', '/tmp']);
  check('nothing was written to /tmp', tmp === '', tmp);

  const from = Date.now();
  await must(['kill', '-s', 'TERM', name]);
  await wait(500);
  await docker(['kill', '-s', 'TERM', name]);
  const end = await exited(name, from);
  await finished;
  const got = JSON.parse(out.trim().split('\n').pop());
  check('the slow answer in flight arrived whole', got.slow.status === 200 && got.slow.complete && got.slow.rows === 3000,
    `status ${got.slow.status || got.slow.error}, ${got.slow.rows} rows, ${got.slow.bytes} bytes, ${got.slow.at - from} ms after SIGTERM, Connection: ${got.slow.connection}`);
  check('new connections refused while it was in flight', got.refusedAt && got.refusedAt < got.slow.at, `${got.refusedAt - from} ms after SIGTERM`);
  check('the idle connection was closed', Boolean(got.idleClosedAt), `${got.idleClosedAt - from} ms after SIGTERM`);
  const lead = (await seen()).find((r) => r.path === '/leads' && r.method === 'POST');
  check('work begun after an answer finished during the stop', got.answered.status === 200 && lead && lead.at > from,
    lead ? `its last write came ${lead.at - from} ms after SIGTERM` : `no write; answer ${JSON.stringify(got.answered)}`);
  check('API exits 0 inside 25 s, a second SIGTERM ignored', end.code === 0 && end.ms < 25000, `exit ${end.code} after ${end.ms} ms`);

  await start(name, { args: LIMITS, settings: SETTINGS });
  await until('the API again', () => healthy(name, 'api'));
  const again = Date.now();
  await must(['kill', '-s', 'TERM', name]);
  const idle = await exited(name, again);
  check('an idle API stops at once', idle.code === 0 && idle.ms < 3000, `exit ${idle.code} after ${idle.ms} ms`);
}

// ── worker ───────────────────────────────────────────────────────────────────
const sql = (q, database = 'postgres') => must(['exec', DB, 'psql', '-U', 'postgres', '-d', database, '-Atc', q]);

const held = `select count(*) from pg_locks where locktype = 'advisory' and granted and classid = ${require('../../jobs/registry').LOCK_SPACE}`;

async function runOnce() {
  const name = 'koott-b-image-run';
  await start(name, { args: LIMITS, settings: { ...SETTINGS, SUPABASE_URL: `http://${STANDIN}:3001`, LIVE_JOBS: 'on' }, command: ['node', 'worker.js', '--run', 'booking-sweeper'] });
  const done = async () => (await events(name)).find((e) => e.job === 'booking-sweeper' && e.event === 'job.done');
  await until('the job to return', done);
  const locks = await sql(held);
  const end = await exited(name, Date.parse((await done()).time));
  const write = (await seen()).find((r) => r.path === '/sessions' && r.method === 'PATCH');
  check('--run waits for the booking its job queued, under the lock, then exits 0', end.code === 0 && write && locks === '1' && await sql(held) === '0',
    `${locks} lock held; ${write ? 'the last write was made' : 'no write'}; exit ${end.code} ${end.ms} ms after the job returned`);
}

async function worker() {
  const idle = 'koott-b-image-worker-idle';
  const name = 'koott-b-image-worker';
  await start(name, { args: LIMITS, settings: { ...SETTINGS, LIVE_JOBS: 'on' }, command: ['node', 'worker.js'] });
  await start(idle, { args: LIMITS, settings: SETTINGS, command: ['node', 'worker.js'] });
  await until('the worker', () => healthy(idle, 'worker'));
  check('worker starts on a read-only disk with no /tmp and is healthy', true);
  await must(['kill', '-s', 'STOP', idle]);
  check('a worker that is stuck is not healthy', !(await healthy(idle, 'worker')));
  await must(['kill', '-s', 'CONT', idle]);
  await until('the worker after a pause', () => healthy(idle, 'worker'));
  const at = Date.now();
  await must(['kill', '-s', 'TERM', idle]);
  const quick = await exited(idle, at);
  check('an idle worker stops at once', quick.code === 0 && quick.ms < 3000, `exit ${quick.code} after ${quick.ms} ms`);

  // The analytics outbox runs every minute; the stand-in makes its first call take 8 s.
  await until('a job to start', async () => (await seen()).some((r) => r.path === '/rpc/analytics_claim_outbox'), 75000);
  const locks = await sql(held);
  const from = Date.now();
  await must(['kill', '-s', 'TERM', name]);
  await wait(500);
  await docker(['kill', '-s', 'TERM', name]);
  const end = await exited(name, from);
  const job = (await events(name)).find((e) => e.job === 'analytics-outbox' && /^job\.(done|failed)$/.test(e.event));
  check('the running job finished after SIGTERM', job && job.event === 'job.done' && Date.parse(job.time) > from,
    job ? `${job.event} ${Date.parse(job.time) - from} ms after SIGTERM, ${job.ms} ms long` : 'no job line');
  check('it held a Postgres lock, released at the end', Number(locks) > 0 && await sql(held) === '0', `${locks} held`);
  check('worker exits 0 inside 25 s, a second SIGTERM ignored', end.code === 0 && end.ms < 25000, `exit ${end.code} after ${end.ms} ms`);
}

// ── settings and migrations ──────────────────────────────────────────────────
async function settings() {
  const own = { DATABASE_API_URL: 'DATABASE_API_KEY', STORAGE_URL: 'STORAGE_KEY', AUTH_URL: 'AUTH_KEY' };
  const required = ['NODE_ENV', 'KOOTT_ENV', 'SUPABASE_URL', 'SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY', 'JWT_SECRET', 'FRONTEND_URL', 'ALLOWED_ORIGINS'];
  const listed = JSON.parse(await must(['run', '--rm', '--pull', 'never', '--name', 'koott-b-image-list', '--network', 'none', '--memory', '256m', IMAGE,
    'node', '-p', "JSON.stringify(require('./config/env').SETTINGS.filter((s) => s.required).map((s) => s.name))"]));
  check('every setting config/env.js requires is tried', listed.every((n) => required.includes(n)), listed.filter((n) => !required.includes(n)).join(', '));

  const runs = [];
  [['server.js', required], ['worker.js', [...required, 'DATABASE_URL']], ['scripts/migrate.js', ['DATABASE_URL', 'KOOTT_ENV']], ['scripts/bootstrap-database.js', ['ADMIN_DATABASE_URL']]].forEach(([file, names]) => {
    names.forEach((n) => runs.push({ file, missing: n, settings: { ...SETTINGS, [n]: '' } }));
    if (!file.startsWith('scripts/')) {
      Object.entries(own).forEach(([url, key]) => runs.push({ file, missing: key, settings: { ...SETTINGS, [url]: `http://${STANDIN}:3000` } }));
    }
  });
  const bad = [];
  const next = async () => {
    for (let r = runs.pop(); r; r = runs.pop()) {
      const name = `koott-b-image-set-${runs.length}`;
      started.add(name);
      const got = await docker(['run', '--rm', '--pull', 'never', '--name', name, '--network', 'none', '--memory', '256m', ...LIMITS, ...envArgs(r.settings), IMAGE, 'node', r.file]);
      if (got.code !== 1 || !got.out.includes(r.missing) || /made-up-value/.test(got.out)) bad.push(`${r.file} without ${r.missing}: exit ${got.code}, ${got.out.slice(-200)}`);
    }
  };
  const total = runs.length;
  await Promise.all([next(), next(), next()]);
  check(`${total} runs with one setting missing: exit 1, its name, no secret value`, !bad.length, bad.join(' | '));
}

async function databaseTasks() {
  const task = (file, more) => docker(['run', '--rm', '--pull', 'never', '--name', 'koott-b-image-task', '--network', NET, '--memory', '256m', ...LIMITS, ...envArgs({ ...SETTINGS, ...more }), IMAGE, 'node', file]);
  const password = 'made-up-value-owner';
  const boot = await task('scripts/bootstrap-database.js', { ADMIN_DATABASE_URL: SETTINGS.DATABASE_URL, DB_OWNER_PASSWORD: password, DB_AUTHENTICATOR_PASSWORD: `${password}-2` });
  check('bootstrap-database.js runs from the image', boot.code === 0, boot.code === 0 ? '' : boot.out.slice(-300));
  const r = await task('scripts/migrate.js', { DATABASE_URL: `postgresql://koott_owner:${password}@${DB}:5432/koott` });
  const files = fs.readdirSync(path.join(__dirname, '../../supabase/migrations')).filter((f) => f.endsWith('.sql')).length;
  check('migrate.js runs from the image, with every migration file', r.code === 0 && await sql('select count(*) from schema_migrations', 'koott') === String(files), r.code === 0 ? `${files} recorded` : r.out.slice(-300));
  const prices = await task('scripts/list-missing-prices.js', { SUPABASE_URL: `http://${STANDIN}:3002` });
  check('list-missing-prices.js runs from the image', prices.code === 0 && /has a price/.test(prices.out), prices.code === 0 ? '' : prices.out.slice(-300));
  check('none of them prints a password', !/made-up-value/.test(boot.out + r.out + prices.out));
}

async function cleanUp() {
  await Promise.all([...started, 'koott-b-image-inside', 'koott-b-image-list', 'koott-b-image-task'].map((n) => docker(['rm', '-f', '-v', n])));
  await docker(['network', 'rm', NET]);
}

(async () => {
  const from = Date.now();
  try {
    await must(['network', 'create', '--internal', NET]);
    await start(DB, { image: 'postgres:17', memory: '256m', args: ['--tmpfs', '/var/lib/postgresql/data', '-e', 'POSTGRES_PASSWORD=made-up-value-db'] });
    await start(STANDIN, { memory: '256m', command: ['node', '-e', fs.readFileSync(path.join(__dirname, 'standin.js'), 'utf8')] });
    await until('Postgres', async () => (await docker(['exec', DB, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres'])).code === 0);
    await contents(); // it blocks this process, so before anything that is timed
    await inside();
    const jobs = worker(); // waits for the minute, so the rest runs meanwhile
    jobs.catch(() => {});
    await databaseTasks();
    await api();
    await settings();
    await jobs;
    await runOnce(); // after the worker, whose locks would be counted too
  } catch (err) {
    check('the check itself', false, err.message);
    for (const n of started) if (/api|worker/.test(n)) console.log(`--- ${n}\n${(await logs(n)).slice(-1500)}`);
  } finally {
    await cleanUp();
  }
  console.log(`${failed ? `${failed} FAILED` : 'All held'}, ${Math.round((Date.now() - from) / 1000)} s`);
  process.exit(failed ? 1 : 0);
})();
