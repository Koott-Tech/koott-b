#!/usr/bin/env node
/**
 * Checks a built koott-b image (story 1.2, criteria 4 and 5). About a minute.
 *
 *   npm run check:image -- <image>              exit 0 when every check holds
 *   npm run check:image -- <image> --contents   only the first group below, in half a minute
 *
 *   contents   every layer this Dockerfile adds: only what .dockerignore names, no .env, test, git
 *              or key file, no secret by pattern or by name (contents.js), in files, settings,
 *              labels and build history; not root; every file and package the code needs is there
 *   API        read-only disk; a slow answer, and work begun after an answer, both finish when
 *              SIGTERM (twice) arrives; new connections are refused; exit 0
 *   worker     the same while a job runs under its Postgres lock; its health check; --run waits
 *              for work its job left running, still under the lock
 *   settings   each missing setting stops the API, the worker and the database tasks with exit
 *              1, the setting's name and no secret value; pretending to be Jest, or
 *              LOG_LEVEL=silent, changes nothing
 *   early stop with an init process (ECS: initProcessEnabled), a SIGTERM that comes before node
 *              listens for it still ends the container
 *   tasks      bootstrap-database.js and migrate.js run from the image on an empty Postgres, and
 *              list-missing-prices.js on an empty database API
 *
 * It needs postgres:17 on this machine and pulls nothing. Its containers are named
 * koott-b-image-*, on their own network with no way out and no published port; they, the network
 * and the folder the image is unpacked in are removed at the end, also when it fails, is stopped
 * (Ctrl-C, SIGTERM) or takes more than 5 minutes. Killed with SIGKILL it cannot: the next run
 * removes them. Several may run at once: each removes only its own (run.js).
 * Every value below is made up.
 */
const { execFile, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { ownLayers, badFiles, missingFiles, notYet, secretsIn, patternsIn } = require('./contents');
const { PREFIX, LABEL, newRun, isGone, folderOf, runsWithFolder } = require('./run');

const [, , IMAGE, ONLY] = process.argv;
if (!IMAGE || (ONLY && ONLY !== '--contents')) {
  console.error('Usage: npm run check:image -- <image> [--contents]');
  process.exit(1);
}

const RUN = newRun();
const named = (what) => `${PREFIX}${what}-${RUN}`;
/** On every container and network of this run, so it finds them all again, and no one else's. */
const OURS = `${LABEL}=${RUN}`;
const NET = named('net');
const STANDIN = named('standin');
const DB = named('db');
const started = new Map(); // name: docker id
let leaving = false; // once the end has begun, only cleanUp talks to docker
/** No docker command, stop or whole run may take longer. ECS kills a container 30 s after SIGTERM. */
const LIMIT = { command: 120000, stop: 35000, run: 5 * 60 * 1000 };
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });

const children = new Set();
/** A command, never throwing: { code, out } with stdout and stderr together; code null when stopped at the limit. */
const command = (file, args, { input, ms = LIMIT.command } = {}) => new Promise((resolve) => {
  const p = execFile(file, args, { maxBuffer: 256e6, timeout: ms, killSignal: 'SIGKILL' }, (err, stdout, stderr) => resolve({
    code: err ? err.code : 0, out: `${stdout}${stderr}${err && err.killed ? ` (stopped after ${ms / 1000} s)` : ''}`,
  }));
  children.add(p);
  p.on('close', () => children.delete(p));
  p.stdin.on('error', () => {});
  p.stdin.end(input);
});
const docker = (args, options) => (leaving ? new Promise(() => {}) : command('docker', args, options));
const must = async (args) => {
  const r = await docker(args);
  if (r.code !== 0) throw new Error(`docker ${args.slice(0, 4).join(' ')}: ${r.out.slice(-400)}`);
  return r.out.trim();
};

let failed = 0;
function check(what, ok, detail = '') {
  if (leaving) return; // stopped half-way: what is cut off proves nothing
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

async function start(name, { args = [], settings = {}, image = IMAGE, memory = '512m', run = [] }) {
  if (started.has(name)) await docker(['rm', '-f', started.get(name)]);
  const out = await must(['run', '-d', '--label', OURS, '--pull', 'never', '--name', name, '--network', NET, '--memory', memory, ...args, ...envArgs(settings), image, ...run]);
  started.set(name, /^[0-9a-f]{64}$/m.exec(out)[0]);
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
/** Exit code and how long the container ran on after `from`. Killed at the limit, `code` is null. */
async function exited(name, from) {
  const r = await docker(['wait', name], { ms: LIMIT.stop });
  if (r.code !== 0) {
    await docker(['kill', name]);
    return { code: null, ms: Infinity, text: `it did not stop by itself within ${LIMIT.stop / 1000} s` };
  }
  const code = Number(r.out.trim());
  const ms = Date.parse(await must(['inspect', '-f', '{{.State.FinishedAt}}', name])) - from;
  return { code, ms, text: `exit ${code} after ${ms} ms` };
}
const after = (at, from) => (at ? `${at - from} ms after SIGTERM` : 'never');
const seen = async () => JSON.parse(await must(['exec', STANDIN, 'node', '-e', "fetch('http://127.0.0.1:3000/__seen').then((r)=>r.text()).then(console.log)"]));

// ── contents ─────────────────────────────────────────────────────────────────
async function contents() {
  const [info] = JSON.parse(await must(['image', 'inspect', IMAGE]));
  const { User, Entrypoint, Cmd, Env, Labels } = info.Config;
  check('user is not root', /^[1-9]\d*(:[1-9]\d*)?$/.test(User), User || 'root');
  check('node server.js starts with no shell around it', !(Entrypoint || []).length && JSON.stringify(Cmd) === '["node","server.js"]', JSON.stringify([Entrypoint, Cmd]));
  // Names only in what is printed: a value may be a secret.
  const commit = /^([0-9a-f]{7,40})?$/;
  const known = { PATH: /^[\w/:.-]+$/, NODE_VERSION: /^26\.[\d.]+$/, YARN_VERSION: /^[\d.]+$/, NODE_ENV: /^production$/, GIT_COMMIT: commit };
  const wrong = Env.filter((e) => { const [name] = e.split('='); return !known[name] || !known[name].test(e.slice(name.length + 1)); }).map((e) => e.split('=')[0]);
  check('only known settings in the image', !wrong.length, wrong.join(', '));
  const labels = Object.entries(Labels || {}).filter(([k, v]) => k !== 'org.opencontainers.image.revision' || !commit.test(v)).map(([k]) => k);
  check('only the commit in its labels', !labels.length, labels.join(', '));

  const dir = folderOf(RUN);
  fs.mkdirSync(dir, { mode: 0o700 });
  try {
    const tar = async (...args) => {
      const r = await command('tar', args);
      if (r.code !== 0) throw new Error(`tar: ${r.out.slice(-300)}`);
      return r.out;
    };
    await must(['save', '-o', path.join(dir, 'image.tar'), IMAGE]);
    await tar('-xf', path.join(dir, 'image.tar'), '-C', dir);
    fs.rmSync(path.join(dir, 'image.tar'));
    const [{ Layers, Config }] = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    const { history } = JSON.parse(fs.readFileSync(path.join(dir, Config), 'utf8'));
    check('no secret in the build history', !history.some((h) => patternsIn(h.created_by || '').length));
    const own = ownLayers(history);
    if (!own || own.length !== Layers.length) throw new Error('its history does not say which layers were added to the Node image');
    const bad = [];
    const found = [];
    const names = [];
    let files = 0;
    let scanned = 0;
    for (let i = 0; i < Layers.length; i += 1) {
      const file = path.join(dir, Layers[i]);
      const list = (await tar('-tf', file)).split('\n').filter((f) => f && !f.endsWith('/')).map((f) => f.replace(/^\.?\//, ''));
      files += list.length;
      bad.push(...badFiles(list, own[i]));
      if (!own[i]) continue;
      names.push(...list);
      const to = path.join(dir, `layer-${i}`);
      fs.mkdirSync(to);
      await tar('-xf', file, '-C', to);
      for (const f of list.filter((name) => !/(^|\/)\.wh\./.test(name))) {
        const stat = fs.lstatSync(path.join(to, f), { throwIfNoEntry: false });
        if (!stat) bad.push(`${f} (could not be read)`);
        if (!stat || !stat.isFile()) continue;
        scanned += 1;
        if (scanned % 500 === 0) await wait(0); // a stop must be heard
        found.push(...secretsIn(f, fs.readFileSync(path.join(to, f), 'latin1')).map((kind) => `${f} (${kind})`));
      }
      fs.rmSync(to, { recursive: true });
    }
    check(`${Layers.length} layers, ${files} files: none that should not be there`, !bad.length, bad.slice(0, 10).join(', '));
    const missing = missingFiles(names);
    check('every command of a release and of switch night is there (commands.js)', !missing.length, missing.join(', '));
    notYet(names).forEach((f) => console.log(`NOTE  not in the image yet: ${f}`));
    check(`no secret in the ${scanned} files this Dockerfile adds`, !found.length, found.slice(0, 10).join(', '));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Inside the image: every file and package the code requires resolves, every package of the lock
 * file is installed at its version and no development one is, and a certificate and the receipt
 * template load.
 */
const INSIDE = `
const fs = require('fs'), path = require('path'), { createRequire } = require('module');
const missing = [], packages = [];
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).forEach((e) => {
  const p = path.join(d, e.name);
  if (e.isDirectory()) return e.name === 'node_modules' ? undefined : walk(p);
  if (!p.endsWith('.js')) return undefined;
  for (const m of fs.readFileSync(p, 'utf8').matchAll(/require\\(\\s*['"]([^'"]+)['"]\\s*\\)/g)) {
    try { createRequire(p).resolve(m[1]); } catch (_) { missing.push(p + ' -> ' + m[1]); }
  }
});
walk('/app');
const lock = JSON.parse(fs.readFileSync('/app/package-lock.json', 'utf8')).packages;
Object.entries(lock).forEach(([at, want]) => {
  if (!at) return;
  let version = null;
  try { version = JSON.parse(fs.readFileSync(path.join('/app', at, 'package.json'), 'utf8')).version; } catch (_) {}
  if (want.dev ? version : version !== want.version && !(want.optional && !version)) packages.push(at.replace(/^node_modules./, '') + (want.dev ? ' (for development)' : version ? ' ' + version : ' (not installed)'));
});
let written = 'EROFS';
try { fs.writeFileSync('/app/x', ''); written = 'written'; } catch (e) { written = e.code; }
(async () => {
  let receipt = 0;
  try { receipt = (await require('/app/node_modules/pdf-lib').PDFDocument.load(fs.readFileSync('/app/templates/template.pdf'))).getPageCount(); } catch (_) {}
  const missingAssets = ['Certificate.png', 'GreatVibes-Regular.ttf', 'koott-letterhead.pdf', 'koott-letterhead-bigfive.pdf', 'koott-letterhead-kalyana.pdf', 'kalyana-couple-comparison-template.pdf'].filter((f) => !fs.existsSync('/app/assets/' + f));
  const signers = ['rds-global-bundle.pem', 'supabase-root-2021.crt'].map((f) => {
    try { const ca = fs.readFileSync('/app/certs/' + f, 'utf8'); require('tls').createSecureContext({ ca }); return ca.split('BEGIN CERTIFICATE').length - 1; } catch (e) { return e.code || e.message; }
  });
  console.log(JSON.stringify({ signers, node: process.version, uid: process.getuid(), arch: process.arch, missing, packages, written, receipt, missingAssets }));
})();`;

async function inside() {
  const r = await docker(['run', '--rm', '--label', OURS, '--pull', 'never', '--name', named('inside'), '--network', 'none', '--memory', '256m', ...LIMITS, IMAGE, 'node', '-e', INSIDE]);
  let got;
  try { got = JSON.parse(r.out.trim().split('\n').pop()); } catch (_) { throw new Error(`the image could not be read from inside: ${r.out.slice(-300)}`); }
  check('Node 26, not root', /^v26\./.test(got.node) && got.uid !== 0, `${got.node} ${got.arch}, uid ${got.uid}`);
  check('every file and package the code and the scripts require is in the image', !got.missing.length, got.missing.slice(0, 10).join(', '));
  check('every package of the lock file is installed, and none for development', !got.packages.length, got.packages.slice(0, 10).join(', '));
  check('receipt template, certificate picture, font and assessment letterheads are in the image', got.receipt > 0 && !got.missingAssets.length, got.missingAssets.join(', '));
  check('the signers of both databases\' certificates can be read by the user it runs as', got.signers.every((n) => n > 0), got.signers.join(', '));
  check('the disk is read-only', got.written === 'EROFS', got.written);
}

// ── API ──────────────────────────────────────────────────────────────────────
async function api() {
  const name = named('api');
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
  await Promise.race([finished, wait(LIMIT.stop)]);
  client.kill('SIGKILL');
  let got;
  try { got = JSON.parse(out.trim().split('\n').pop()); } catch (_) { throw new Error(`the requests in flight had no end (API: ${end.text})`); }
  check('the slow answer in flight arrived whole', got.slow.status === 200 && got.slow.complete && got.slow.rows === 3000,
    `status ${got.slow.status || got.slow.error}, ${got.slow.rows} rows, ${got.slow.bytes} bytes, ${after(got.slow.at, from)}, Connection: ${got.slow.connection}`);
  check('new connections refused while it was in flight', got.refusedAt && got.refusedAt < got.slow.at, `${after(got.refusedAt, from)}`);
  check('the idle connection was closed', Boolean(got.idleClosedAt), `${after(got.idleClosedAt, from)}`);
  const lead = (await seen()).find((r) => r.path === '/leads' && r.method === 'POST');
  check('work begun after an answer finished during the stop', got.answered.status === 200 && lead && lead.at > from,
    lead ? `its last write came ${lead.at - from} ms after SIGTERM` : `no write; answer ${JSON.stringify(got.answered)}`);
  check('API exits 0 inside 25 s, a second SIGTERM ignored', end.code === 0 && end.ms < 25000, end.text);

  await start(name, { args: LIMITS, settings: SETTINGS });
  await until('the API again', () => healthy(name, 'api'));
  const again = Date.now();
  await must(['kill', '-s', 'TERM', name]);
  const idle = await exited(name, again);
  check('an idle API stops at once', idle.code === 0 && idle.ms < 3000, idle.text);
}

// ── worker ───────────────────────────────────────────────────────────────────
const sql = (q, database = 'postgres') => must(['exec', DB, 'psql', '-U', 'postgres', '-d', database, '-Atc', q]);

const held = `select count(*) from pg_locks where locktype = 'advisory' and granted and classid = ${require('../../jobs/registry').LOCK_SPACE}`;

async function runOnce() {
  const name = named('run');
  await start(name, { args: LIMITS, settings: { ...SETTINGS, SUPABASE_URL: `http://${STANDIN}:3001`, LIVE_JOBS: 'on' }, run: ['node', 'worker.js', '--run', 'booking-sweeper'] });
  await until('the job to work on its booking', async () => (await seen()).some((r) => r.path === '/sessions'));
  const locks = await sql(held);
  const end = await exited(name, Date.now());
  const write = (await seen()).find((r) => r.path === '/sessions' && r.method === 'PATCH');
  check('--run finishes the booking of its job, under the lock, then exits 0', end.code === 0 && write && locks === '1' && await sql(held) === '0',
    `${locks} lock held; ${write ? 'the last write was made' : 'no write'}; ${end.text}, counted from the booking's first step`);
}

async function worker() {
  const idle = named('worker-idle');
  const name = named('worker');
  await start(name, { args: LIMITS, settings: { ...SETTINGS, LIVE_JOBS: 'on' }, run: ['node', 'worker.js'] });
  await start(idle, { args: LIMITS, settings: SETTINGS, run: ['node', 'worker.js'] });
  await until('the worker', () => healthy(idle, 'worker'));
  check('worker starts on a read-only disk with no /tmp and is healthy', true);
  await must(['kill', '-s', 'STOP', idle]);
  check('a worker that is stuck is not healthy', !(await healthy(idle, 'worker')));
  await must(['kill', '-s', 'CONT', idle]);
  await until('the worker after a pause', () => healthy(idle, 'worker'));
  const at = Date.now();
  await must(['kill', '-s', 'TERM', idle]);
  const quick = await exited(idle, at);
  check('an idle worker stops at once', quick.code === 0 && quick.ms < 3000, quick.text);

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
  check('worker exits 0 inside 25 s, a second SIGTERM ignored', end.code === 0 && end.ms < 25000, end.text);
}

// ── settings and migrations ──────────────────────────────────────────────────
async function settings() {
  const own = { DATABASE_API_URL: 'DATABASE_API_KEY', STORAGE_URL: 'STORAGE_KEY', AUTH_URL: 'AUTH_KEY' };
  const required = ['NODE_ENV', 'KOOTT_ENV', 'SUPABASE_URL', 'SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY', 'JWT_SECRET', 'FRONTEND_URL', 'ALLOWED_ORIGINS'];
  const listed = JSON.parse(await must(['run', '--rm', '--label', OURS, '--pull', 'never', '--name', named('list'), '--network', 'none', '--memory', '256m', IMAGE,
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
      const name = named(`set-${runs.length}`);
      const got = await docker(['run', '--rm', '--label', OURS, '--pull', 'never', '--name', name, '--network', 'none', '--memory', '256m', ...LIMITS, ...envArgs(r.settings), IMAGE, 'node', r.file], { ms: LIMIT.stop });
      if (got.code !== 1 || !got.out.includes(r.missing) || /made-up-value/.test(got.out)) bad.push(`${r.file} without ${r.missing}: exit ${got.code}, ${got.out.slice(-200)}`);
    }
  };
  ['server.js', 'worker.js'].forEach((file) => ['production', 'test'].forEach((mode) => runs.push({ file, missing: 'JWT_SECRET', settings: { ...SETTINGS, NODE_ENV: mode, JWT_SECRET: '', JEST_WORKER_ID: '1' } })));
  [['server.js', 'JWT_SECRET'], ['worker.js', 'DATABASE_URL'], ['scripts/migrate.js', 'DATABASE_URL']].forEach(([file, n]) => runs.push({ file, missing: n, settings: { ...SETTINGS, [n]: '', LOG_LEVEL: 'silent' } }));
  const total = runs.length;
  await Promise.all([next(), next(), next()]);
  check(`${total} runs with one setting missing: exit 1, its name, no secret value`, !bad.length, bad.join(' | '));
}

/** On a quarter of a CPU, SIGTERM as soon as the container runs: node has no handler yet. */
async function earlyStop() {
  const name = named('early');
  const ends = [];
  for (const file of ['server.js', 'worker.js']) {
    await start(name, { args: ['--init', '--cpus', '0.25', ...LIMITS], settings: SETTINGS, run: ['node', file] });
    const at = Date.now();
    await docker(['kill', '-s', 'TERM', name]);
    ends.push(await exited(name, at));
  }
  check('with an init process, a stop right after the start is not lost', ends.every((e) => e.ms < 5000), ends.map((e) => e.text).join('; '));
}

async function databaseTasks() {
  const task = (file, more) => docker(['run', '--rm', '--label', OURS, '--pull', 'never', '--name', named('task'), '--network', NET, '--memory', '256m', ...LIMITS, ...envArgs({ ...SETTINGS, ...more }), IMAGE, 'node', file]);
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

const quick = async (...args) => {
  const r = await command('docker', args, { ms: 20000 });
  if (r.code !== 0) throw new Error(`docker ${args.slice(0, 2).join(' ')}: ${r.out.slice(-300)}`);
  return r.out.split('\n').map((l) => l.trim()).filter(Boolean);
};
/**
 * Removes what carries this run's id, by docker id. Again until nothing is left: a container may
 * have been starting when the stop came, and a network goes only after its containers.
 */
async function cleanUp(run) {
  const label = ['--filter', `label=${LABEL}=${run}`];
  let left = 'something keeps coming back';
  for (let i = 0; i < 5; i += 1) {
    const containers = await quick('ps', '-aq', ...label);
    const networks = await quick('network', 'ls', '-q', ...label);
    if (!containers.length && !networks.length) { left = null; break; }
    try {
      if (containers.length) await quick('rm', '-f', '-v', ...containers);
      if (networks.length) await quick('network', 'rm', ...networks);
    } catch (err) { left = err.message; }
    await wait(200);
  }
  fs.rmSync(folderOf(run), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  if (left) throw new Error(left);
}

/** What killed runs left. Another run may be doing the same just now, so a failure is only told. */
async function cleanUpAfterOthers() {
  const label = ['--filter', `label=${LABEL}`, '--format', `{{.Label "${LABEL}"}}`];
  const runs = new Set([...await quick('ps', '-a', ...label), ...await quick('network', 'ls', ...label), ...runsWithFolder()]);
  for (const run of runs) {
    if (!isGone(run)) {
      console.log(`     left alone: ${PREFIX}*${run}, its run may still be going`);
      continue;
    }
    try { await cleanUp(run); } catch (err) { console.log(`     could not remove all of ${run}: ${err.message}`); }
  }
}

async function leave(why) {
  if (leaving) return;
  leaving = true;
  console.log(`FAIL ${why}; removing its containers`);
  children.forEach((p) => p.kill('SIGKILL'));
  try { await cleanUp(RUN); } catch (err) { console.log(`FAIL not all was removed: ${err.message}`); }
  process.exit(1);
}
['SIGINT', 'SIGTERM', 'SIGHUP'].forEach((s) => process.on(s, () => leave(`the check was stopped (${s})`)));
process.on('uncaughtException', (err) => leave(`the check broke (${err.message})`));
process.on('unhandledRejection', (err) => leave(`the check broke (${err && err.message})`));
setTimeout(() => leave(`the check was not done after ${LIMIT.run / 60000} minutes`), LIMIT.run).unref();

(async () => {
  const from = Date.now();
  try {
    await cleanUpAfterOthers();
    await contents();
    await inside();
    if (!ONLY) {
      await must(['network', 'create', '--label', OURS, '--internal', NET]);
      await start(DB, { image: 'postgres:17', memory: '256m', args: ['--tmpfs', '/var/lib/postgresql/data', '-e', 'POSTGRES_PASSWORD=made-up-value-db'] });
      await start(STANDIN, { memory: '256m', run: ['node', '-e', fs.readFileSync(path.join(__dirname, 'standin.js'), 'utf8')] });
      await until('Postgres', async () => (await docker(['exec', DB, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres'])).code === 0);
      const jobs = worker(); // waits for the minute, so the rest runs meanwhile
      jobs.catch(() => {});
      await databaseTasks();
      await api();
      await settings();
      await earlyStop();
      await jobs;
      await runOnce(); // after the worker, whose locks would be counted too
    }
  } catch (err) {
    if (leaving) return;
    check('the check itself', false, err.message);
    for (const n of started.keys()) if (/-(api|worker)/.test(n)) console.log(`--- ${n}\n${(await logs(n)).slice(-1500)}`);
  }
  if (leaving) return;
  leaving = true;
  try { await cleanUp(RUN); } catch (err) { failed += 1; console.log(`FAIL not all was removed: ${err.message}`); }
  console.log(`${failed ? `${failed} FAILED` : 'All held'}, ${Math.round((Date.now() - from) / 1000)} s`);
  process.exit(failed ? 1 : 0);
})();
