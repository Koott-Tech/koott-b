#!/usr/bin/env node
/**
 * Proves that koott-b takes a booking on plain Postgres as it does on Supabase (story 1.2): the
 * real API (`node server.js`) and worker (`node worker.js`), over HTTP as the site calls them,
 * with made-up people and stand-ins for Razorpay, Google, file storage and koott-f. Under two
 * minutes on a quiet Mac:
 *
 *   node deploy/local-aws/bookingFlow.js            both databases, then their rows compared
 *   node deploy/local-aws/bookingFlow.js plain      plain Postgres only (or: supabase)
 *   node deploy/local-aws/bookingFlow.js plain --upgraded   the database starts as production's
 *                                                   structure (story 2.4), its rules switched on
 *   node deploy/local-aws/bookingFlow.js --fixed=5.8   a `bug` line of story 5.8 fails the run (or: 7.3)
 *   FLOW_LOGS=<folder> node ...                     also keeps koott-b's own output and the rows there
 *
 * Exit 0: every check passed. Exit 1: a check failed, the run was stopped, or the command is wrong.
 *
 * It starts a stack of its own (project koott-local-aws-flow) and then a Supabase copy, one after
 * the other, and removes each at the end, pass or fail. No other container is touched, no .env is
 * read, and no process it starts can reach anything but this proof's own ports (flowGuard.cjs and
 * macOS's sandbox); one attempt to do so fails the run.
 *
 *   flowSteps.js     the steps          flowGuard.cjs   preloaded into koott-b's processes
 *   flowStandIns.js  the stand-ins      flowRows.js     reading and comparing the rows
 *
 * `bug ` lines are known faults of koott-b, each with the story that fixes it. They do not fail the
 * run unless --fixed names their story, and turn into `ok   fixed` once koott-b is right.
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { Client } = require('pg');
const stack = require('./stack');
const supabaseCopy = require('./supabaseCopy');
const standIns = require('./flowStandIns');
const { rowsOf, differences, unlike } = require('./flowRows');
const steps = require('./flowSteps');
const migrate = require('../../scripts/migrate');

const ROOT = path.join(__dirname, '..', '..');
const NAME = 'koott-local-aws-flow';
const PLAIN = { project: NAME, envFile: path.join(__dirname, '.env.flow'), dbPort: 55482, restPort: 55480 };
const SUPA = { name: `${NAME}-supabase`, dbPort: 55483, restPort: 55481 };
const PORTS = { api: 55484, secondApi: 55485, outside: 55486, nearby: 55487, tap: 55488 };
const SITE = 'http://localhost:55489'; // koott-f's origin; nothing listens there
const { docker } = supabaseCopy;

const STORIES = ['5.8', '7.3']; // those the `bug` lines wait for
let mustBeFixed = null; // --fixed
let failed = 0;
let bugs = 0;
const running = new Set(); // every koott-b process that is up
const folders = new Set(); // this run's own, with its certificate and logs
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
async function until(what, fn, ms = 20000) {
  const end = Date.now() + ms;
  let last;
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch (e) { last = e; }
    if (Date.now() > end) throw new Error(`waited ${ms / 1000} s for ${what}${last ? `: ${last.message}` : ''}`);
    await sleep(60);
  }
}

// ── koott-b's processes ──────────────────────────────────────────────────────────────────────
const SANDBOX = process.platform === 'darwin' && fs.existsSync('/usr/bin/sandbox-exec');
/** Only these ports of this Mac, and no DNS: the operating system's own refusal. */
const sandboxRules = (ports) => `(version 1)(allow default)(deny network*)(allow network-bind (local ip "localhost:*"))(allow network-inbound (local ip "localhost:*"))${ports.map((p) => `(allow network-outbound (remote ip "localhost:${p}"))`).join('')}`;

function processes({ settings, ports, dir, guardLog, name }) {
  const all = new Set();
  function start(args, more = {}, { guard = true } = {}) {
    const node = [...(guard ? ['-r', path.join(ROOT, '__tests__', 'support', 'noDotenv.cjs'), '-r', path.join(__dirname, 'flowGuard.cjs')] : []), ...args];
    const [command, argv] = SANDBOX ? ['/usr/bin/sandbox-exec', ['-p', sandboxRules(ports), process.execPath, ...node]] : [process.execPath, node];
    const child = spawn(command, argv, { cwd: ROOT, env: { ...settings, FLOW_LOG: guardLog, ...more }, stdio: ['ignore', 'pipe', 'pipe'] });
    const p = { child, text: '', code: undefined };
    if (process.env.FLOW_LOGS) p.file = path.join(process.env.FLOW_LOGS, `${name}-${all.size}-${args.join('_').replace(/[^\w.-]/g, '').slice(0, 40)}.log`);
    const take = (d) => { p.text += d; if (p.file) fs.appendFileSync(p.file, d); };
    running.add(child);
    child.on('close', () => running.delete(child));
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    p.exit = new Promise((r) => { child.on('close', (code, signal) => { p.code = code; p.signal = signal; r(p); }); });
    all.add(p);
    return p;
  }
  async function api(port, more) {
    const p = start(['server.js'], { PORT: String(port), ...more });
    p.port = port;
    p.ready = until('koott-b to answer', async () => {
      if (p.code !== undefined) throw new Error(`koott-b stopped: ${p.text.slice(-600)}`);
      return (await fetch(`http://127.0.0.1:${port}/health`)).status < 500;
    }, 30000);
    p.ready.catch(() => {});
    return p;
  }
  const once = async (args, more, opts) => { const p = start(args, more, opts); const timer = setTimeout(() => p.child.kill('SIGKILL'), 40000); await p.exit; clearTimeout(timer); return p; };
  const stop = async () => { await Promise.all([...all].filter((p) => p.code === undefined).map((p) => { p.child.kill('SIGKILL'); return p.exit; })); };
  return { api, start, once, stop, dir };
}

/** koott-b's settings for a run: everything made up here or pointing at this Mac. */
function koottSettings({ db, razorpay, certFile, ports, guardPorts, made }) {
  const nearby = `http://127.0.0.1:${ports.nearby}`;
  return {
    PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: os.tmpdir(), TZ: 'UTC',
    NODE_ENV: 'production', KOOTT_ENV: 'local', LOG_LEVEL: 'info', LIVE_JOBS: 'off',
    DATABASE_URL: db.DATABASE_URL, DATABASE_API_URL: db.DATABASE_API_URL, DATABASE_API_KEY: db.DATABASE_API_KEY,
    STORAGE_URL: nearby, STORAGE_KEY: made.storage, AUTH_URL: nearby, AUTH_KEY: made.auth,
    JWT_SECRET: made.jwt, FRONTEND_URL: SITE, ALLOWED_ORIGINS: SITE,
    LISTING_WEBHOOK_SECRET: made.listing, FRONTEND_REVALIDATE_URL: `${nearby}/api/revalidate`, FRONTEND_REVALIDATE_SECRET: made.revalidate,
    RAZORPAY_TEST_KEY_ID: razorpay.keys.id, RAZORPAY_TEST_KEY_SECRET: razorpay.keys.secret, RAZORPAY_TEST_WEBHOOK_SECRET: razorpay.keys.webhook,
    EMAILS_OFF: 'on', EMAIL_USER: 'koott@example.invalid', EMAIL_PASSWORD: 'none', PAYMENT_ALERT_EMAIL: 'alerts@example.invalid', COMPANY_ADMIN_EMAIL: 'team@example.invalid',
    PHONE_OTP_TEST_NUMBERS: steps.TEST_PHONES.join(','), PHONE_OTP_TEST_CODE: made.code,
    GOOGLE_CLIENT_ID: 'flow.apps.example.invalid', GOOGLE_CLIENT_SECRET: made.google, GOOGLE_REFRESH_TOKEN: made.google, GOOGLE_OAUTH_REDIRECT_URI: `${SITE}/oauth`,
    NODE_EXTRA_CA_CERTS: certFile, FLOW_PORTS: guardPorts.join(','), FLOW_STAND_INS: JSON.stringify(Object.fromEntries(standIns.OUTSIDE_HOSTS.map((h) => [h, ports.outside]))),
  };
}

// ── One database, from empty to its rows ─────────────────────────────────────────────────────
const OURS = { plain: PLAIN, supabase: SUPA };
async function startDatabase(which, at = OURS) {
  if (which === 'plain') {
    const settings = stack.start(at.plain, { stdio: 'ignore' });
    if (at.plain.production) {
      const said = [];
      const env = { ...process.env, KOOTT_ENV: 'local', DATABASE_URL: settings.DATABASE_URL };
      if ((await require('../../scripts/production-upgrade/rules').run({ argv: ['--on'], env, out: (l) => said.push(l) })) !== 0) throw new Error(`the rules did not go on: ${said.join(' ')}`);
    }
    return settings;
  }
  const s = await supabaseCopy.start(at.supabase);
  const lines = [];
  if ((await migrate.run({ argv: [], connectionString: s.DATABASE_URL, out: (l) => lines.push(l) })) !== 0) throw new Error(`the migrations did not finish: ${lines.slice(-3).join(' ')}`);
  // PostgREST reads the new tables a moment after the last file tells it to.
  await until('PostgREST to know the tables', async () => (await fetch(`${s.DATABASE_API_URL}/listing_changes?limit=1`, { headers: { authorization: `Bearer ${s.DATABASE_API_KEY}` } })).ok);
  return s;
}
const removeDatabase = (which, at = OURS) => (which === 'plain' ? stack.remove(at.plain, { stdio: 'ignore' }) : supabaseCopy.remove(at.supabase));

async function runOn(which, days) {
  const started = Date.now();
  let passed = 0;
  let step = '';
  const found = {};
  const check = (ok, what, detail = '') => {
    if (ok) passed += 1; else failed += 1;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${which} ${step}: ${what}${!ok && detail ? `\n       ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
    return ok;
  };
  /** A known fault of koott-b, and the story that fixes it. `right` only when the answer is the right one. */
  const bug = (right, story, what, where, detail) => {
    if (!STORIES.includes(story)) throw new Error(`no such story: ${story}`);
    const fails = !right && story === mustBeFixed;
    found[what] = !right;
    if (!right) bugs += 1;
    if (fails) failed += 1;
    console.log(`${right ? 'ok   fixed:' : fails ? 'FAIL bug' : 'bug '} ${which} ${step}: story ${story}: ${what} (${where})${fails ? `\n       ${JSON.stringify(detail)}` : ''}`);
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'koott-flow-'));
  folders.add(dir);
  const guardLog = path.join(dir, 'outside.log');
  const secret = () => crypto.randomBytes(18).toString('hex');
  const made = { storage: secret(), auth: secret(), jwt: secret(), listing: secret(), revalidate: secret(), google: secret(), code: String(crypto.randomInt(100000, 1000000)) };
  let koott; let world; let client;
  try {
    removeDatabase(which); // what a stopped run left
    const db = await startDatabase(which);
    const rest = which === 'plain' ? PLAIN : SUPA;
    client = new Client({ connectionString: db.DATABASE_URL });
    client.on('error', () => {});
    await client.connect();
    world = await standIns.start({ dir, ports: PORTS, databaseApi: db.DATABASE_API_URL });
    const guardPorts = [rest.dbPort, rest.restPort, PORTS.api, PORTS.secondApi, PORTS.outside, PORTS.nearby, PORTS.tap];
    koott = processes({ settings: koottSettings({ db, razorpay: world.razorpay, certFile: world.certFile, ports: PORTS, guardPorts, made }), ports: guardPorts, dir, guardLog, name: which });

    step = 'guard';
    await guardChecks(koott, check, dir);
    const ready = Math.round((Date.now() - started) / 1000);
    const { answers, raced } = await steps.run({
      which, days, client, koott, world, made, check, bug, until, sleep, site: SITE, ports: PORTS,
      say: (s) => { step = s; },
      hookHost: which === 'plain' ? '127.0.0.1' : 'host.docker.internal', // pg_net calls from inside the container
      tap: { DATABASE_API_URL: `http://127.0.0.1:${PORTS.tap}` },
    });
    step = 'end';
    let rows = await rowsOf(client, raced);
    await until('the last writes', async () => { await sleep(700); const next = await rowsOf(client, raced); const same = JSON.stringify(next) === JSON.stringify(rows); rows = next; return same; });
    if (process.env.FLOW_LOGS) fs.writeFileSync(path.join(process.env.FLOW_LOGS, `${which}-rows.json`), JSON.stringify(rows, null, 1));
    await koott.stop();
    const attempts = fs.existsSync(guardLog) ? fs.readFileSync(guardLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
    check(!attempts.length, 'no process tried to reach an outside host', [...new Set(attempts.map((a) => `${a.what} ${a.from}`))].join('\n       '));
    const asked = world.calls.reduce((n, c) => { const host = c.split(' ')[0]; return { ...n, [host]: (n[host] || 0) + 1 }; }, {});
    console.log(`     ${which}: ${passed} checks passed in ${Math.round((Date.now() - started) / 1000)} s (${ready} s to start the database); calls to the stand-ins: ${Object.entries(asked).map(([h, n]) => `${h} ${n}`).join(', ')}`);
    return { rows, answers, found };
  } catch (err) {
    check(false, `stopped: ${err.stack}`);
    return null;
  } finally {
    if (koott) await koott.stop();
    if (world) await world.stop();
    if (client) await client.end().catch(() => {});
    removeDatabase(which);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Shows that the two guards really refuse, with names and addresses that belong to nobody. */
async function guardChecks(koott, check, dir) {
  const ASK = "const net = require('net'); const go = (host) => new Promise((r) => { const s = net.connect(443, host); s.on('connect', () => { s.destroy(); r('open'); }); s.on('error', (e) => r(e.code)); }); (async () => { const f = await fetch('https://outside.invalid/').then(() => 'open', (e) => e.cause && e.cause.code); console.log('ANSWER', f, await go('192.0.2.1'), await go('other.invalid')); process.exit(0); })();";
  const log = path.join(dir, 'canary.log');
  const inside = await koott.once(['-e', ASK], { FLOW_LOG: log });
  const written = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];
  check(/ANSWER EOUTSIDE EOUTSIDE EOUTSIDE/.test(inside.text) && written.length === 3, 'an outside host is refused and written down', inside.text);
  if (!SANDBOX) { console.log('     no macOS sandbox here: only the preload holds the processes in'); return; }
  const outside = await koott.once(['-e', ASK], {}, { guard: false });
  check(/ANSWER (\S+) EPERM (\S+)/.test(outside.text) && !/open/.test(outside.text), 'without the preload the sandbox still refuses it', outside.text);
}

const left = () => (docker(['ps', '-a', '--format', '{{.Names}}']) + docker(['network', 'ls', '--format', '{{.Name}}']) + docker(['volume', 'ls', '--format', '{{.Name}}'])).split('\n').filter((n) => n.startsWith(NAME));

async function main(args) {
  const upgraded = args.includes('--upgraded');
  const [flags, [only, ...others]] = [args.filter((a) => a.startsWith('--') && a !== '--upgraded'), args.filter((a) => !a.startsWith('--'))];
  mustBeFixed = STORIES.find((s) => flags[0] === `--fixed=${s}`) || null;
  if (others.length || flags.length > (mustBeFixed ? 1 : 0) || (only && !['plain', 'supabase'].includes(only)) || (upgraded && only !== 'plain')) { console.error(`Usage: node deploy/local-aws/bookingFlow.js [plain [--upgraded] | supabase] [--fixed=${STORIES.join(' | --fixed=')}]`); process.exit(1); }
  PLAIN.production = upgraded;
  const started = Date.now();
  const days = steps.makeDays(); // the same dates and times on both
  const done = {};
  for (const which of only ? [only] : ['plain', 'supabase']) done[which] = await runOn(which, days);
  if (!only && done.plain && done.supabase) {
    const say = (ok, what, list) => { if (!ok) failed += 1; console.log(`${ok ? 'ok  ' : 'FAIL'} both: ${what}${ok ? '' : `\n       ${list.join('\n       ')}`}`); };
    const rows = differences(done.plain.rows, done.supabase.rows);
    const total = Object.values(done.plain.rows).reduce((n, r) => n + r.length, 0);
    say(!rows.length, `the same rows, ids and times aside: ${total} rows in ${Object.keys(done.plain.rows).length} tables`, rows);
    const { onlyA, onlyB } = unlike(done.plain.answers, done.supabase.answers);
    say(!onlyA.length && !onlyB.length, `the same status and body for ${done.plain.answers.length} answers`, [...onlyA.map((a) => `plain: ${a.slice(0, 500)}`), ...onlyB.map((a) => `supabase: ${a.slice(0, 500)}`)]);
    say(JSON.stringify(done.plain.found) === JSON.stringify(done.supabase.found), `the same ${Object.values(done.plain.found).filter(Boolean).length} koott-b bugs`, [JSON.stringify(done.plain.found), JSON.stringify(done.supabase.found)]);
  }
  const rest = left();
  if (rest.length) failed += 1;
  console.log(rest.length ? `FAIL left in Docker: ${rest.join(', ')}` : 'ok   nothing of this proof is left in Docker');
  console.log(`${failed ? `${failed} FAILED` : 'All passed'}${bugs ? `, ${bugs} koott-b bug(s) shown` : ''} in ${Math.round((Date.now() - started) / 1000)} s`);
  process.exit(failed ? 1 : 0);
}

// assessmentFlow.js runs its databases and koott-b's processes the same way.
module.exports = { startDatabase, removeDatabase, processes, running, koottSettings, guardChecks, until, sleep };

if (require.main === module) {
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
      console.log(`stopped by ${signal}`);
      for (const child of running) child.kill('SIGKILL');
      for (const dir of folders) fs.rmSync(dir, { recursive: true, force: true });
      removeDatabase('plain');
      removeDatabase('supabase');
      process.exit(1);
    });
  }
  main(process.argv.slice(2));
}
