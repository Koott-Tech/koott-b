#!/usr/bin/env node
/**
 * Proves story 5.10 on plain Postgres (migration 0065), with the real API (`node server.js`) in two
 * processes, made-up people and made-up rules. No email leaves; nothing but this proof's own ports
 * can be reached (flowGuard.cjs).
 *
 *   node deploy/local-aws/passwordsFlow.js            sign-in, limits, new passwords, reset links
 *   node deploy/local-aws/passwordsFlow.js script     scripts/closeKnownPasswords.js on 2,400 accounts
 *   node deploy/local-aws/passwordsFlow.js roles      staff and higher logins, resets, codes, the race;
 *                                                     roles race,codes  only these parts
 *   node deploy/local-aws/passwordsFlow.js times      200 sign-ins of each kind at the real cost
 *   node deploy/local-aws/passwordsFlow.js codeTimes  200 refused reset codes of each kind
 *
 * It starts a stack of its own (project koott-pass, ports 55670 to 55673) and removes it at the end.
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { Client } = require('pg');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const stack = require('./stack');

const ROOT = path.join(__dirname, '..', '..');
const API = [55672, 55673];
// Invented for this proof.
const RULES = { therapists: ['Example-word', 'example/first/{email}'], clients: ['Example-word-2', 'example:{email}'], staff: ['Example-word-3', 'example/staff/{email}'] };
const KNOWN = { client: (e) => `example:${e}`, old: (e) => `example:${e}`, therapist: () => 'Example-word', staff: (e) => `example/staff/${e}` };
const OWN = 'My-Own-Words-42!';
const NEXT = 'Another-One-73?';
const WRONG = 'Wrong-One-1!';
const CLOSED = '!closed:known-password:2026-12-01';
const COST = 4;
const KINDS = ['client', 'therapist', 'staff', 'old'];
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const secret = () => crypto.randomBytes(18).toString('hex');

let failed = 0;
let passed = 0;
const check = (ok, what, detail) => {
  if (ok) passed += 1; else failed += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok || detail === undefined ? '' : `\n       ${JSON.stringify(detail).slice(0, 700)}`}`);
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'koott-pass-'));
const STACK = { project: 'koott-pass', envFile: path.join(dir, 'stack.env'), dbPort: 55670, restPort: 55671 };
const mailFile = path.join(dir, 'mail');
const guardLog = path.join(dir, 'outside');
const jwtSecret = secret();
const running = new Set();
let sql; let db; let settings;

const mails = () => (fs.existsSync(mailFile) ? fs.readFileSync(mailFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const helpMails = (to) => mails().filter((m) => /choose a new password/i.test(m.subject) && m.to === to);

function koottSettings() {
  const nowhere = 'http://127.0.0.1:55679';
  return {
    PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: os.tmpdir(), TZ: 'UTC',
    NODE_ENV: 'production', KOOTT_ENV: 'local', LOG_LEVEL: 'info', LIVE_JOBS: 'off',
    DATABASE_URL: db.DATABASE_URL, DATABASE_API_URL: db.DATABASE_API_URL, DATABASE_API_KEY: db.DATABASE_API_KEY,
    STORAGE_URL: nowhere, STORAGE_KEY: secret(), AUTH_URL: nowhere, AUTH_KEY: secret(),
    JWT_SECRET: jwtSecret, FRONTEND_URL: 'https://site.example.invalid', ALLOWED_ORIGINS: 'https://site.example.invalid',
    LISTING_WEBHOOK_SECRET: db.LISTING_WEBHOOK_SECRET, KNOWN_PASSWORD_RULES: JSON.stringify(RULES),
    RAZORPAY_TEST_KEY_ID: 'rzp_test_none', RAZORPAY_TEST_KEY_SECRET: secret(), RAZORPAY_TEST_WEBHOOK_SECRET: secret(),
    EMAILS_OFF: 'on', EMAIL_USER: 'koott@example.invalid', EMAIL_PASSWORD: 'none',
    GOOGLE_CLIENT_ID: 'proof.apps.example.invalid', GOOGLE_CLIENT_SECRET: secret(), GOOGLE_REFRESH_TOKEN: secret(), GOOGLE_OAUTH_REDIRECT_URI: 'https://site.example.invalid/oauth',
    FLOW_PORTS: [STACK.dbPort, STACK.restPort, ...API].join(','), FLOW_LOG: guardLog,
  };
}
function node(args, cost, more = {}) {
  const child = spawn(process.execPath, ['-r', path.join(__dirname, 'flowGuard.cjs'), '-r', path.join(__dirname, 'passwordsPreload.cjs'), ...args], {
    cwd: ROOT, env: { ...settings, ...(cost && { PROOF_COST: String(cost) }), ...more }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const p = { child, text: '' };
  [child.stdout, child.stderr].forEach((s) => s.on('data', (d) => { p.text += d; }));
  p.exit = new Promise((r) => { child.on('exit', (code) => { p.code = code; running.delete(p); r(code); }); });
  running.add(p);
  return p;
}
async function server(i, cost = COST) {
  const p = node(['server.js'], cost, { PORT: String(API[i]), PROOF_MAIL: mailFile });
  for (let n = 0; n < 150; n += 1) {
    if (p.code !== undefined) throw new Error(`koott-b stopped: ${p.text.slice(-1500)}`);
    if (await fetch(`http://127.0.0.1:${API[i]}/health`).then((r) => r.ok, () => false)) return p;
    await sleep(200);
  }
  throw new Error(`koott-b did not answer: ${p.text.slice(-1500)}`);
}
const stop = async (p) => { p.child.kill('SIGTERM'); const t = setTimeout(() => p.child.kill('SIGKILL'), 5000); await p.exit; clearTimeout(t); };

let address = 0;
/** A new address from the range for tests (198.18.0.0/15), so koott-b's own memory limits stay out. */
const newAddress = () => { address += 1; return `198.18.${Math.floor(address / 250)}.${(address % 250) + 1}`; };
async function call(i, method, url, body, { ip = newAddress(), token } = {}) {
  const res = await fetch(`http://127.0.0.1:${API[i]}${url}`, {
    method,
    headers: { 'content-type': 'application/json', origin: settings.FRONTEND_URL, 'x-forwarded-for': ip, 'user-agent': `proof ${ip}`, ...(token && { authorization: `Bearer ${token}` }) },
    ...(body && { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) { /* not JSON */ }
  const cookie = res.headers.getSetCookie().find((c) => /^koott_session=[^;]/.test(c));
  return { status: res.status, text, json, headers: res.headers, session: cookie ? decodeURIComponent(cookie.split(';')[0].slice('koott_session='.length)) : null };
}
const login = (i, email, password, opts) => call(i, 'POST', '/api/auth/login', { email, password }, opts);
const profile = (i, token) => call(i, 'GET', '/api/auth/profile', null, { token });
const CHANGING = /^(date|x-request-id|(x-)?ratelimit-reset)$/;
/** An answer as a stranger sees it, without what differs on every request. */
const seen = (r) => JSON.stringify([r.status, r.text.replace(/"(timestamp|requestId)":"[^"]*"/g, ''), [...r.headers].filter(([k]) => !CHANGING.test(k))]);

// ── People: made up ──────────────────────────────────────────────────────────────────────────
let people = 0;
const id = () => crypto.randomUUID();
const hashed = (text, cost = COST) => (text === null || text.startsWith('!') ? text : bcrypt.hashSync(text, cost));
async function person(kind, password, { cost = COST, email, role } = {}) {
  people += 1;
  const mail = email || `Made.Up${people}@example.invalid`;
  const p = {
    kind, id: id(), email: mail,
    table: { client: 'users', staff: 'users', therapist: 'psychologists', old: 'clients' }[kind],
    role: role || { client: 'client', staff: 'admin', therapist: 'psychologist', old: 'client' }[kind],
  };
  const hash = hashed(password === 'known' ? KNOWN[kind](mail) : password, cost);
  if (p.table === 'users') {
    await sql.query('insert into users (id, email, role, password_hash) values ($1,$2,$3,$4)', [p.id, mail, p.role, hash]);
    if (kind === 'client') await sql.query("insert into clients (id, user_id, first_name, last_name, phone_number) values ($1,$2,'Test','Person','+910000000000')", [id(), p.id]);
  } else if (kind === 'therapist') {
    await sql.query("insert into psychologists (id, email, first_name, last_name, password_hash) values ($1,$2,'Test','Therapist',$3)", [p.id, mail, hash]);
  } else {
    await sql.query("insert into clients (id, email, first_name, last_name, phone_number, password_hash) values ($1,$2,'Test','Person','+910000000000',$3)", [p.id, mail, hash]);
  }
  return p;
}
const hashOf = async (p) => (await sql.query(`select password_hash from ${p.table} where id = $1`, [p.id])).rows[0].password_hash;
/** A session the account had from before. */
const earlierSession = (p) => jwt.sign({ userId: p.id, role: p.role, iat: Math.floor(Date.now() / 1000) - 60, iat_ms: Date.now() - 60000 }, jwtSecret, { expiresIn: '1h' });
const freeLimits = () => sql.query('delete from sign_in_limits');
async function until(what, ok, ms = 9000) {
  const from = Date.now();
  while (Date.now() < from + ms) { if (await ok()) return Date.now() - from; await sleep(50); }
  check(false, `in time: ${what}`);
  return null;
}
const statuses = (answers) => answers.map((r) => r.status);
const count = (answers, status) => answers.filter((r) => r.status === status).length;

// ── Sign-in, limits, new passwords ───────────────────────────────────────────────────────────
async function migration() {
  await sql.query(fs.readFileSync(path.join(ROOT, 'supabase/migrations/0065_known_passwords_and_sign_in_limits.sql'), 'utf8'));
  check(true, 'migration 0065 runs a second time');
  const asStranger = (url, body) => fetch(`${db.DATABASE_API_URL}/${url}`, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${db.ANON_TOKEN}`, 'content-type': 'application/json' }, ...(body && { body: JSON.stringify(body) }) }).then((r) => r.status);
  const answers = [
    await asStranger('rpc/sign_in_ok', { p_account: 'x' }),
    await asStranger('rpc/close_known_password', { p_table: 'users', p_id: id(), p_expected: 'x', p_closed: 'x', p_cutoff: new Date() }),
    await asStranger('rpc/end_sign_ins', { p_ids: [], p_reason: 'x', p_cutoff: new Date() }),
  ];
  for (const t of ['sign_in_limits', 'password_links', 'password_help_sent', 'password_reset_sent', 'known_password_progress']) answers.push(await asStranger(t));
  check(answers.every((s) => [401, 403, 404].includes(s)), 'the public database key reaches none of its functions and tables', answers);
}

async function knownPasswords(wrongAnswer) {
  for (const kind of KINDS) {
    const p = await person(kind, 'known');
    const typed = KNOWN[kind](p.email);
    const own = await person(kind, OWN);
    const before = earlierSession(p);
    const others = (await login(1, own.email, OWN)).session;
    check(Boolean(others) && (await profile(1, before)).status === 200, `${kind}: signs in with a password of their own; an earlier sign-in works`);
    const first = await login(0, p.email, typed);
    check(seen(first) === wrongAnswer, `${kind}: a known password gets the answer of a wrong one, headers too`, [seen(first), wrongAnswer]);
    await until('the account is closed', async () => (await hashOf(p)).startsWith('!closed:known-password:'));
    await until('the help email', async () => helpMails(p.email).length === 1);
    const ms = await until(`${kind}: the earlier sign-in ends in the other process`, async () => (await profile(1, before)).status === 401);
    check(ms !== null && (await profile(1, others)).status === 200, `${kind}: the earlier sign-in ends in the other process (after ${(ms / 1000).toFixed(1)} s), somebody else's goes on`);
    const forms = [typed, typed.toUpperCase(), typed.toLowerCase(), WRONG];
    const answers = await Promise.all(Array.from({ length: 12 }, (_, n) => login(n % 2, n % 3 ? p.email : p.email.toUpperCase(), forms[n % 4])));
    check(answers.every((a) => a.status === 429 || seen(a) === wrongAnswer), `${kind}: the closed account answers like any other`, statuses(answers));
    await sleep(300);
    check(helpMails(p.email).length === 1, `${kind}: one help email over all tries and both processes`, helpMails(p.email).length);
    const [mail] = helpMails(p.email);
    const token = /#reset=([\w-]+)/.exec(mail.text)[1];
    check((await call(0, 'POST', '/api/auth/reset-password', { token, newPassword: typed })).status === 400, `${kind}: a known password cannot be chosen again`);
    const both = await Promise.all([0, 1].map((i) => call(i, 'POST', '/api/auth/reset-password', { token, newPassword: OWN })));
    check(statuses(both).sort().join() === '200,400', `${kind}: the link works once, also when used twice at the same moment`, both.map((r) => r.text));
    const back = await login(1, p.email, OWN);
    check(back.status === 200 && (await profile(1, back.session)).status === 200, `${kind}: the new password opens the account at once, in spite of the lock`, back.text);
  }
  const capitals = await person('client', `example:${'CASED@EXAMPLE.INVALID'}`, { email: 'cased@example.invalid' });
  await login(0, capitals.email, 'example:CASED@EXAMPLE.INVALID');
  await until('a password in capitals is closed too', async () => (await hashOf(capitals)).startsWith('!closed'));
  const alike = await person('client', 'EXAMPLE:alike@example.invalid', { email: 'alike@example.invalid' });
  check((await login(0, alike.email, 'EXAMPLE:alike@example.invalid')).status === 200, "a password of one's own that only resembles the rule still works");
}

async function limits(servers) {
  await freeLimits();
  const target = await person('client', OWN);
  const known = await person('client', 'known');
  const cases = [['a wrong password', target.email, WRONG], ['a known password', known.email, KNOWN.client(known.email)], ['an email without an account', 'nobody2@example.invalid', WRONG]];
  for (const [who, email, typed] of cases) {
    const burst = await Promise.all(Array.from({ length: 20 }, (_, n) => login(n % 2, email, typed)));
    check(count(burst, 401) === 5 && count(burst, 429) === 15, `20 tries at once from 20 addresses over two processes, ${who}: 5 are looked at`, statuses(burst));
  }
  await Promise.all(servers.map(stop));
  const again = [await server(0), await server(1)];
  const locked = await login(1, target.email, OWN);
  const nobody = await login(1, 'nobody2@example.invalid', 'x');
  const noMinutes = (r) => r.text.replace(/\d+ minute/, '');
  check(locked.status === 429 && noMinutes(locked) === noMinutes(nobody), 'the lock holds after a restart, and does not say whether the account exists', locked.text);
  const ip = newAddress();
  const spread = await Promise.all(Array.from({ length: 40 }, (_, n) => login(n % 2, `spread${n}@example.invalid`, WRONG, { ip })));
  check(count(spread, 401) === 30 && count(spread, 429) === 10, '40 accounts from one address over two processes: 30 are looked at', statuses(spread));
  await sql.query("update sign_in_limits set until = now() - interval '1 second'");
  check((await login(0, target.email, WRONG)).status === 401 && (await login(0, target.email, OWN)).status === 200, 'when a lock is over, one more wrong try does not lock again');
  return again;
}

const codeIn = (mail) => (mail.html.replace(/<style[\s\S]*?<\/style>|<[^>]*>/g, ' ').match(/\b[A-Z0-9]{6}\b/g) || []);
async function newPasswords() {
  await freeLimits();
  for (const kind of KINDS) {
    const p = await person(kind, OWN);
    const session = (await login(0, p.email, OWN)).session;
    await Promise.all(Array.from({ length: 6 }, () => login(0, p.email, WRONG)));
    const asked = await call(0, 'POST', '/api/auth/forgot-password', { email: p.email.toUpperCase() });
    await until('the code', async () => mails().some((m) => m.to === p.email));
    let done = { status: 0, text: 'no code in the email' };
    for (const otp of new Set(codeIn(mails().find((m) => m.to === p.email)))) {
      done = await call(1, 'POST', '/api/auth/reset-password', { email: p.email, otp, newPassword: NEXT });
      if (done.status === 200) break;
    }
    check(asked.status === 200 && done.status === 200, `${kind}: "Forgot password" works during a lock`, done.text);
    check((await login(0, p.email, OWN)).status === 401 && (await login(0, p.email, NEXT)).status === 200, `${kind}: the old password fails, the new one works`);
    await until(`${kind}: the earlier sign-in ends`, async () => (await profile(0, session)).status === 401);
    const mine = (await login(0, p.email, NEXT)).session;
    const other = (await login(1, p.email, NEXT)).session;
    const changed = await call(0, 'PUT', '/api/auth/change-password', { currentPassword: NEXT, newPassword: OWN }, { token: mine });
    check(changed.status === 200 && (await profile(0, changed.session)).status === 200, `${kind}: whoever changes it stays signed in`, changed.text);
    await until(`${kind}: the other browser is signed out`, async () => (await profile(1, other)).status === 401);
    check((await login(1, p.email, NEXT)).status === 401 && (await login(1, p.email, OWN)).status === 200, `${kind}: after the change only the new one works`);
  }
  const guess = await person('client', OWN);
  await call(0, 'POST', '/api/auth/forgot-password', { email: guess.email });
  await until('a code to guess', async () => mails().some((m) => m.to === guess.email));
  const guesses = await Promise.all(Array.from({ length: 24 }, (_, n) => call(n % 2, 'POST', '/api/auth/reset-password', { email: guess.email, otp: `ZZZZ${10 + n}`, newPassword: NEXT })));
  const { rows } = await sql.query('select attempts from email_verifications where lower(email) = lower($1)', [guess.email]);
  check(rows.length === 1 && rows[0].attempts === 5 && new Set(guesses.map(seen)).size === 1, '24 guesses of a code at once: 5 are counted, and all get one answer', [rows, statuses(guesses)]);
}

async function moreTables() {
  await freeLimits();
  const therapist = await person('therapist', OWN, { email: 'both@example.invalid' });
  const linked = await person('staff', OWN, { email: 'both.login@example.invalid', role: 'psychologist' });
  await sql.query('update psychologists set user_id = $1 where id = $2', [linked.id, therapist.id]);
  const sameMail = await person('client', OWN, { email: 'BOTH@example.invalid' });
  const oldRow = await person('old', OWN, { email: 'both@example.invalid' });
  const token = (await login(0, therapist.email, OWN)).session;
  await sql.query("create function proof_no() returns trigger language plpgsql as $$ begin raise exception 'no'; end $$; create trigger proof_no before update of password_hash on clients for each row execute function proof_no()");
  const change = () => call(0, 'PUT', '/api/auth/change-password', { currentPassword: OWN, newPassword: NEXT }, { token });
  const no = await change();
  check(no.status === 500 && (await login(1, therapist.email, OWN)).status === 200 && (await login(1, linked.email, OWN)).status === 200, 'one write fails: the person is told, and the old password still works everywhere', no.text);
  await sql.query('drop trigger proof_no on clients; drop function proof_no()');
  const yes = await change();
  const [a, b, c, d] = [await hashOf(therapist), await hashOf(linked), await hashOf(sameMail), await hashOf(oldRow)];
  check(yes.status === 200 && a === b && bcrypt.compareSync(NEXT, a) && c === null && d === null, 'rows in more tables: the new password on the linked two, none left on the others', yes.text);
}

async function staff() {
  await freeLimits();
  const boss = (await login(0, (await person('staff', OWN)).email, OWN)).session;
  const top = await person('staff', OWN, { role: 'superadmin' });
  for (const kind of KINDS) {
    const p = await person(kind, CLOSED);
    const r = await call(0, 'POST', `/api/admin/${kind === 'therapist' ? 'psychologists' : 'users'}/${p.id}/new-password`, {}, { token: boss });
    const temp = r.json && r.json.data && r.json.data.tempPassword;
    check(r.status === 200 && (await login(1, p.email, temp)).status === 200, `${kind}: staff give a new password, and it works`, r.text);
    const { rows } = await sql.query("select * from audit_logs where action = 'ACCOUNT_PASSWORD_SET_BY_STAFF' and resource_id::text = $1", [p.id]);
    check(rows.length === 1 && !JSON.stringify(rows).includes(temp), `${kind}: one audit row, without the password`, rows.length);
  }
  const no = await call(0, 'POST', `/api/admin/users/${top.id}/new-password`, {}, { token: boss });
  check(no.status === 403 && no.json.code === 'HIGHER_ROLE' && (await login(1, top.email, OWN)).status === 200, "an admin cannot take over a superadmin's login", no.text);
}

async function signIn() {
  await migration();
  const first = [await server(0), await server(1)];
  await knownPasswords(seen(await login(0, 'nobody@example.invalid', WRONG)));
  const servers = await limits(first);
  await newPasswords();
  await moreTables();
  await staff();
  const logs = [...first, ...servers].map((s) => s.text).join('');
  check(!/example:|Example-word|example\/staff|My-Own-Words|Another-One/i.test(logs), 'no password in the logs of koott-b');
  await Promise.all(servers.map(stop));
}

// ── Staff and higher logins, resets, codes, the race ─────────────────────────────────────────
const reset = (i, body, opts) => call(i, 'POST', '/api/auth/reset-password', { newPassword: NEXT, ...body }, opts);
const forgot = (i, email) => call(i, 'POST', '/api/auth/forgot-password', { email });
const mailsTo = (p) => mails().filter((m) => m.to === p.email);
const linkIn = (mail) => (/#reset=([\w-]+)/.exec(mail.text) || [])[1];
async function giveLink(p) {
  const token = crypto.randomBytes(32).toString('base64url');
  const hash = crypto.createHmac('sha256', `${jwtSecret}:password-link`).update(token).digest('hex');
  await sql.query("insert into password_links (token_hash, account_table, account_id, expires_at) values ($1,$2,$3, now() + interval '1 hour')", [hash, p.table, p.id]);
  return token;
}
async function tiedTherapist(role) {
  const therapist = await person('therapist', OWN);
  const tied = await person('staff', OWN, { role });
  await sql.query('update psychologists set user_id = $1 where id = $2', [tied.id, therapist.id]);
  return { therapist, tied };
}

async function takeover() {
  const tokens = {};
  for (const role of ['hr', 'admin', 'superadmin']) tokens[role] = earlierSession(await person('staff', OWN, { role }));
  for (const [who, role, may] of [['hr', 'admin', false], ['hr', 'superadmin', false], ['admin', 'superadmin', false], ['hr', 'finance', true], ['admin', 'admin', true], ['superadmin', 'superadmin', true]]) {
    const requests = [['POST', (t) => `/api/people/psychologist/${t}/new-password`, {}], ['PUT', (t) => `/api/admin/psychologists/${t}`, { password: NEXT }], ['PUT', (t) => `/api/admin/psychologists/${t}`, { email: `moved.${who}.${role}@example.invalid` }]];
    if (who !== 'hr') requests.push(['POST', (t) => `/api/admin/psychologists/${t}/new-password`, {}]);
    const got = [];
    for (const [n, [method, url, body]] of requests.entries()) {
      const { therapist, tied } = await tiedTherapist(role);
      const before = await hashOf(tied);
      const r = await call(n % 2, method, url(therapist.id), body, { token: tokens[who] });
      const { rows: [{ email }] } = await sql.query('select email from psychologists where id = $1', [therapist.id]);
      got.push(may ? r.status === 200 : r.status === 403 && r.json.code === 'HIGHER_ROLE' && await hashOf(tied) === before && email === therapist.email && bcrypt.compareSync(OWN, await hashOf(therapist)));
    }
    check(got.every(Boolean), `${who}, a therapist tied to a login of ${role}: ${may ? 'allowed' : 'refused, and nothing is saved'}, on ${requests.length} ways`, got);
  }
  for (const [role, own] of [['finance', true], ['superadmin', true], ['client', true], ['psychologist', false]]) {
    const { therapist, tied } = await tiedTherapist(role);
    const r = await reset(0, { token: await giveLink(therapist) });
    check(r.status === 200 && bcrypt.compareSync(NEXT, await hashOf(therapist)) && bcrypt.compareSync(own ? OWN : NEXT, await hashOf(tied)), `a reset by one email, tied login of ${role} with another: ${own ? 'keeps its password' : 'gets it too'}`, r.text);
  }
  // The role changes between the look and the write: the transaction asks again.
  const { therapist, tied } = await tiedTherapist('finance');
  const other = new Client({ connectionString: db.DATABASE_URL });
  await other.connect();
  await other.query('begin');
  await other.query("update users set role = 'admin' where id = $1", [tied.id]);
  const waiting = call(0, 'POST', `/api/people/psychologist/${therapist.id}/new-password`, {}, { token: tokens.hr });
  await sleep(1000);
  await other.query('commit');
  await other.end();
  const late = await waiting;
  check(late.status === 403 && bcrypt.compareSync(OWN, await hashOf(tied)), 'a login that becomes admin at the same moment is not given the password', late.text);
}

/** Two processes make a login for one email at the same moment, ten times: one is made each time. */
async function newLogins() {
  const hr = earlierSession(await person('staff', OWN, { role: 'hr' }));
  const boss = await person('staff', OWN, { role: 'superadmin', email: 'made_u.p.boss@gmail.com' });
  const make = (i, kind, email) => call(i, 'POST', kind === 'therapist' ? '/api/admin/psychologists' : '/api/people/onboard',
    kind === 'therapist' ? { first_name: 'Test', email, phone: '+910000000000' } : { name: 'Test Person', email, role: 'operations' }, { token: hr });
  const count = async (plain) => (await sql.query("select count(*)::int as n from (select email from users union all select email from psychologists) x where replace(lower(email), '.', '') = $1", [plain.replace(/\./g, '')])).rows[0].n;
  const got = [];
  for (const kind of ['therapist', 'colleague']) got.push((await make(0, kind, 'made_upboss@gmail.com')).status);
  check(got.every((s) => s === 409) && await count(boss.email) === 1 && (await login(0, boss.email, OWN)).status === 200, "no new login with a superadmin's email in another spelling", got);
  const rounds = [];
  for (let n = 0; n < 10; n += 1) {
    const all = await Promise.all([make(0, 'therapist', `made_up${n}@gmail.com`), make(1, 'colleague', `m.ade_up${n}@gmail.com`), make(1, 'therapist', `made_u.p${n}@gmail.com`), make(0, 'colleague', `made_up${n}@gmail.com`)]);
    rounds.push([all.map((r) => r.status).sort().join(), await count(`made_up${n}@gmail.com`)]);
  }
  check(rounds.every(([s, n]) => /^201(,4(00|09)){3}$/.test(s) && n === 1), '10 rounds of four new logins with one email at once over two processes: one each time', rounds);
}

/** Strangers sign up, over two processes, with an email that opens a login already, or all with one that opens none. */
async function strangers() {
  const signUp = (i, email) => call(i, 'POST', '/api/auth/register/client', { email, password: NEXT, first_name: 'Test', phone_number: '+910000000000' });
  const opens = async (p, typed) => { const r = await login(1, typed, OWN); return r.status === 200 && r.json.data.user.id === p.id; };
  for (const kind of KINDS) {
    const p = await person(kind, OWN, { email: `S.tranger_${kind}@gmail.com` });
    const spellings = [p.email.toLowerCase(), `stranger_${kind}@gmail.com`, `STRANGER_${kind}@gmail.com`];
    const got = statuses(await Promise.all(spellings.map((e, n) => signUp(n % 2, e))));
    // A therapist may have a client login with exactly their email, as before; it opens nothing of theirs.
    const wanted = kind === 'therapist' ? '201,400,400' : '400,400,400';
    check(got.join() === wanted && await opens(p, p.email) && await opens(p, spellings[0]) && await opens(p, spellings[1]) && (await login(0, spellings[0], NEXT)).status === 401,
      `${kind}: strangers sign up with that email in three spellings, the owner still gets in with each`, got);
  }
  const rounds = [];
  for (let n = 0; n < 10; n += 1) {
    const all = statuses(await Promise.all([`made_up_s${n}`, `m.ade_up_s${n}`, `Made_up_s${n}`, `made_u.p_s${n}`].map((e, k) => signUp(k % 2, `${e}@gmail.com`))));
    rounds.push([all.sort().join(), (await sql.query("select count(*)::int as n from users where replace(lower(email), '.', '') = $1", [`made_up_s${n}@gmailcom`])).rows[0].n]);
  }
  check(rounds.every(([got, n]) => got === '201,400,400,400' && n === 1), '10 rounds of four sign-ups with one email at once over two processes: one login each time', rounds);
}

/** Signs that PostgREST or Postgres read as "anything": they find nobody else, and all spellings of one account share one count. */
async function signs() {
  for (const kind of KINDS) {
    const p = await person(kind, OWN, { email: `sign-a.${kind}@example.invalid` });
    await forgot(0, p.email);
    await until('the code', async () => mailsTo(p).length === 1);
    const code = (/\b(\d{6})\b/.exec(mailsTo(p)[0].text) || [])[1];
    const typed = [`sign_a.${kind}@example.invalid`, `sign%.${kind}@example.invalid`, `sign*.${kind}@example.invalid`, `sign-*${kind}@example.invalid`, `sign\\-a.${kind}@example.invalid`, `*.${kind}@example.invalid`, '*', '%', `%${kind}@example.invalid`];
    const got = [];
    for (const email of typed) {
      got.push((await login(0, email, OWN)).status, (await reset(1, { email, otp: code })).status);
      await forgot(1, email);
    }
    const { rows: [{ tries }] } = await sql.query('select max(attempts)::int as tries from email_verifications where lower(email) = lower($1)', [p.email]);
    await sleep(500);
    check(code && got.every((s) => s === 400 || s === 401) && tries === 0 && mailsTo(p).length === 1 && (await login(0, p.email.toUpperCase(), OWN)).status === 200,
      `${kind}: \\ % _ and * in a typed email find nobody, by sign-in, reset by code or "Forgot password"`, [got, tries, mailsTo(p).length]);
  }
  await freeLimits();
  for (const sign of ['_', '%', '*']) {
    const own = await person('client', OWN, { email: `Odd${sign}Name@example.invalid` });
    await sql.query("insert into users (id, email, role) select gen_random_uuid(), 'odd' || n || 'name@example.invalid', 'client' from generate_series(1, 60) n on conflict do nothing");
    await forgot(0, own.email.toLowerCase());
    const sent = await until(`the email to an address with ${sign}`, async () => mailsTo(own).length === 1);
    check(sent !== null, `an owner whose own email has a ${sign} is found among 60 that it would match`);
  }
  for (const [stored, spellings] of [
    ['Count.A@example.invalid', ['count.a@example.invalid', 'COUNT.A@example.invalid', 'Count.a@Example.invalid', 'counT.a@example.invalid', 'count.A@example.invalid']],
    ['count_b@gmail.com', ['c.ount_b@gmail.com', 'count_.b@gmail.com', 'COUNT_B@gmail.com', 'count_b@Gmail.com', 'cou.nt_b@gmail.com']],
  ]) {
    await person('client', OWN, { email: stored });
    const wrong = [];
    for (const [n, email] of spellings.entries()) wrong.push((await login(n % 2, email, WRONG)).status);
    const after = statuses(await Promise.all([stored, ...spellings].map((email, n) => login(n % 2, email, OWN))));
    check(wrong.every((s) => s === 401) && after.every((s) => s === 429), `${stored}: five spellings are five tries of one count, over two processes`, [wrong, after]);
  }
}

/** 120 right passwords at the same moment, to one process: the line fills, and nobody loses a try. */
async function burst() {
  const crowd = await Promise.all(Array.from({ length: 40 }, () => person('client', OWN, { cost: 10 })));
  const all = await Promise.all(Array.from({ length: 120 }, (_, n) => login(0, crowd[n % 40].email, OWN)));
  const { rows: [{ n }] } = await sql.query('select coalesce(sum(tries), 0)::int as n from sign_in_limits');
  check(count(all, 200) > 0 && count(all, 503) > 0 && count(all, 200) + count(all, 503) === 120 && n === 0, `120 sign-ins at once: ${count(all, 200)} in, ${count(all, 503)} told to come again, ${n} tries counted`, statuses(all));
  const one = await person('client', OWN, { cost: 10 });
  const same = await Promise.all(Array.from({ length: 120 }, () => login(0, one.email, OWN)));
  const after = await login(1, one.email, OWN);
  check(after.status === 200, `120 sign-ins of one person at once (${count(same, 200)} in, ${count(same, 503)} busy, ${count(same, 429)} too many), then one more: it gets in`, after.text);
}

async function emailMoved() {
  const boss = earlierSession(await person('staff', OWN));
  for (const kind of ['therapist', 'client']) {
    const p = await person(kind, OWN);
    const session = (await login(0, p.email, OWN)).session;
    const link = await giveLink(p);
    await forgot(0, p.email);
    await until('the code', async () => mailsTo(p).length === 1);
    const moved = { ...p, email: `moved.${kind}@example.invalid` };
    const r = await call(0, 'PUT', `/api/admin/${p.table}/${p.id}`, { email: moved.email }, { token: boss });
    const { rows: [{ n }] } = await sql.query('select count(*)::int as n from email_verifications where lower(email) = lower($1)', [p.email]);
    check(r.status === 200 && n === 0 && (await reset(1, { token: link })).status === 400, `${kind}, email changed by staff: the codes to the old address and the links end`, [r.text, n]);
    const ms = await until(`${kind}: the earlier sign-in ends`, async () => (await profile(1, session)).status === 401);
    check(ms !== null && (await login(1, moved.email, OWN)).status === 200, `${kind}: earlier sign-ins end, in the other process too; the new email signs in`);
  }
}

async function codes() {
  const answers = [];
  const expect = (what, r) => answers.push([what, seen(r)]);
  for (const kind of KINDS) {
    const p = await person(kind, OWN);
    expect(`${kind}, no code`, await reset(0, { email: p.email, otp: 'xxxxxx' }));
    await forgot(0, p.email);
    await until('the code', async () => mailsTo(p).length === 1);
    for (let n = 1; n <= 6; n += 1) expect(`${kind}, wrong code ${n}`, await reset(n % 2, { email: p.email, otp: 'xxxxxx' }));
    for (const otp of new Set(codeIn(mailsTo(p)[0]))) expect(`${kind}, the right code after 5 wrong ones`, await reset(0, { email: p.email, otp }));
  }
  const late = await person('client', OWN);
  await forgot(0, late.email);
  await until('the code', async () => mailsTo(late).length === 1);
  await sql.query("update email_verifications set expires_at = now() - interval '1 second' where lower(email) = lower($1)", [late.email]);
  for (const otp of new Set(codeIn(mailsTo(late)[0]))) expect('expired', await reset(0, { email: late.email, otp }));
  expect('no account', await reset(0, { email: 'nobody3@example.invalid', otp: 'xxxxxx' }));
  const odd = answers.filter(([, a]) => a !== answers[0][1]);
  check(!odd.length && /INVALID_OTP/.test(answers[0][1]) && !/attempt/i.test(answers[0][1]), `${answers.length} refused codes (none, wrong, used up, expired, no account): one answer, headers too`, odd.slice(0, 2));

  // A stranger uses up the code, then the emails.
  const p = await person('staff', OWN);
  await forgot(0, p.email);
  await until('the code', async () => mailsTo(p).length === 1);
  await Promise.all(Array.from({ length: 12 }, (_, n) => reset(n % 2, { email: p.email, otp: 'xxxxxx' })));
  const { rows: [{ attempts }] } = await sql.query('select attempts from email_verifications where lower(email) = lower($1)', [p.email]);
  check(attempts === 5, '12 guesses at once over two processes: 5 are counted', attempts);
  const asked = seen(await forgot(1, p.email));
  await until('a second email', async () => mailsTo(p).length === 2);
  check(asked === seen(await forgot(1, 'nobody3@example.invalid')) && Boolean(linkIn(mailsTo(p)[1])) && !/has to be changed/.test(mailsTo(p)[1].text), 'tries used up: the next request sends a link, in the same answer');
  check((await reset(1, { token: linkIn(mailsTo(p)[1]) })).status === 200 && (await login(0, p.email, NEXT)).status === 200, 'and the link lets the owner in');

  const q = await person('therapist', OWN);
  await Promise.all(Array.from({ length: 30 }, (_, n) => forgot(n % 2, q.email)));
  await until('five emails', async () => mailsTo(q).length >= 5);
  await sleep(1500);
  const five = mailsTo(q);
  const { rows: pending } = await sql.query('select count(*)::int as n from email_verifications where lower(email) = lower($1)', [q.email]);
  check(five.length === 5 && five.filter(linkIn).length === 1 && pending[0].n === 1, '30 requests at once from 30 addresses over two processes: 5 emails, one of them a link', [five.length, five.filter(linkIn).length, pending]);
  await sql.query("update email_verifications set expires_at = now() - interval '20 minutes'");
  check((await reset(0, { token: linkIn(five.find(linkIn)) })).status === 200, 'a stranger who used up the emails does not keep the owner out: that link works when the codes have ended');

  // Guesses in a day: ask, guess five times, ask again.
  const g = await person('client', OWN);
  let looked = 0;
  for (let n = 0; n < 5; n += 1) {
    await forgot(0, g.email);
    await sleep(120);
    const tries = async () => (await sql.query("select coalesce(max(attempts), 0)::int as n from email_verifications where lower(email) = lower($1)", [g.email])).rows[0].n;
    const from = await tries();
    await Promise.all(Array.from({ length: 5 }, (_, k) => reset(k % 2, { email: g.email, otp: 'xxxxxx' })));
    looked += await tries() - from;
    await sql.query("update email_verifications set expires_at = expires_at - interval '16 minutes' where lower(email) = lower($1)", [g.email]);
    await sql.query('delete from password_reset_sent');
  }
  check(looked === 5, '5 rounds of asking and guessing, 16 minutes apart: 5 guesses in all', looked);
}

/** A new password waits for its turn while somebody signs in with the old one. */
async function race() {
  for (const [what, hold] of [
    ['the lock of all password writes', (c) => c.query("select pg_advisory_xact_lock(hashtextextended('koott: account password', 0))")],
    ['the lock of its row', (c, p) => c.query(`select 1 from ${p.table} where id = $1 for update`, [p.id])],
  ]) {
    for (const kind of ['client', 'therapist']) {
      const p = await person(kind, OWN);
      const token = await giveLink(p);
      const holder = new Client({ connectionString: db.DATABASE_URL });
      await holder.connect();
      await holder.query('begin');
      await hold(holder, p);
      const waiting = reset(0, { token });
      await sleep(800);
      const signingIn = login(1, p.email, OWN);
      await sleep(800);
      await holder.query('commit');
      await holder.end();
      const [done, late] = await Promise.all([waiting, signingIn]);
      await sleep(5300);
      const after = late.session ? [(await profile(0, late.session)).status, (await profile(1, late.session)).status] : [401, 401];
      check(done.status === 200 && after.every((s) => s === 401), `${kind}, ${what} is held: whoever signed in with the old password meanwhile is out`, [done.status, late.status, after]);
    }
  }
  // Signed in after the cutoff was taken, and before the new password can be seen.
  const q = await person('client', OWN);
  await sql.query("create function proof_slow() returns trigger language plpgsql as $$ begin perform pg_sleep(1.5); return new; end $$; create trigger proof_slow after insert on revoked_users for each row execute function proof_slow()");
  const storing = reset(0, { token: await giveLink(q) });
  await sleep(700);
  const between = await login(1, q.email, OWN);
  const stored = await storing;
  await sql.query('drop trigger proof_slow on revoked_users; drop function proof_slow()');
  check(stored.status === 200 && between.status === 401, 'the old password, while the new one is being written: the sign-in waits, and is refused', [stored.status, between.status]);

  const p = await person('staff', OWN);
  const mine = (await login(0, p.email, OWN)).session;
  const holder = new Client({ connectionString: db.DATABASE_URL });
  await holder.connect();
  await holder.query('begin');
  await holder.query("select pg_advisory_xact_lock(hashtextextended('koott: account password', 0))");
  const waiting = call(0, 'PUT', '/api/auth/change-password', { currentPassword: OWN, newPassword: NEXT }, { token: mine });
  await sleep(1200);
  await holder.query('commit');
  await holder.end();
  const changed = await waiting;
  await sleep(5300);
  check(changed.status === 200 && (await profile(0, changed.session)).status === 200 && (await profile(1, changed.session)).status === 200 && (await profile(1, mine)).status === 401, 'whoever changes it after such a wait stays signed in, in both processes; the session before ends', changed.text);
}

async function linkLimits() {
  const ip = newAddress();
  const people = await Promise.all(Array.from({ length: 5 }, () => person('client', OWN)));
  const used = [];
  for (const p of people) used.push(await reset(0, { token: await giveLink(p) }, { ip }));
  check(count(used, 200) === 5, 'five people behind one address each use their own link', statuses(used));
  const from = newAddress();
  const invented = [];
  for (let n = 0; n < 160; n += 1) invented.push(await reset(0, { token: crypto.randomBytes(32).toString('base64url') }, { ip: from }));
  check(count(invented, 400) === 100 && /Too many requests/.test(invented[159].text) && /reset limit/i.test(invented[149].text), '160 invented links from one address: 100 are looked at; after 150 refusals the general limit answers', [count(invented, 400), invented[149].text, invented[159].text]);
}

async function roles() {
  const servers = [await server(0), await server(1)];
  const parts = { takeover, newLogins, strangers, signs, burst, emailMoved, codes, race, linkLimits };
  const wanted = process.argv[3] ? process.argv[3].split(',') : Object.keys(parts);
  for (const part of wanted.map((name) => parts[name])) { await freeLimits(); await part(); }
  if (!wanted.includes('takeover')) { await Promise.all(servers.map(stop)); return; }
  // The query for the switch guide: counts and roles only.
  const { rows } = await sql.query(fs.readFileSync(path.join(ROOT, 'scripts/known-passwords/tied-logins.sql'), 'utf8'));
  check(rows.some((r) => r.role === 'finance' && r.therapists > 0) && !/@|[0-9a-f]{8}-/.test(JSON.stringify(rows)), 'the count of therapists tied to a staff login names nobody', rows);
  check(!/example:|Example-word|example\/staff|My-Own-Words|Another-One/i.test(servers.map((s) => s.text).join('')), 'no password in the logs of koott-b');
  await Promise.all(servers.map(stop));
}

// ── The script ───────────────────────────────────────────────────────────────────────────────
async function closing() {
  const N = 600;
  /** Of every 6: 2 known, 2 of their own, 1 without a password, 1 closed before. */
  const seed = async (kind, table, columns, values) => {
    const rows = Array.from({ length: N }, (_, n) => {
      const email = `Many${n}.${kind}@Example.invalid`;
      const forms = [email, email.toLowerCase(), email.toUpperCase()];
      return [id(), [hashed(KNOWN[kind](forms[n % 3])), hashed(KNOWN[kind](forms[(n + 1) % 3])), hashed(OWN), hashed(OWN), null, CLOSED][n % 6], email];
    });
    await sql.query(`insert into ${table} (id, password_hash, email${columns}) values ${rows.map((_, i) => `($${i * 3 + 1},$${i * 3 + 2},$${i * 3 + 3}${values})`).join(',')}`, rows.flat());
  };
  await seed('therapist', 'psychologists', ', first_name, last_name', ",'Test','Person'");
  await seed('client', 'users', ', role', ",'client'");
  await seed('staff', 'users', ', role', ",'finance'");
  await seed('old', 'clients', ', first_name, last_name, phone_number', ",'Test','Person','+910000000000'");
  const everyRow = "select id::text, email, password_hash from users union all select id::text, email, password_hash from psychologists union all select id::text, email, password_hash from clients";
  const sum = async () => (await sql.query(`select md5(string_agg(id || coalesce(password_hash, '-'), ',' order by id)) as s from (${everyRow}) x`)).rows[0].s;
  const closed = async () => (await sql.query(`select count(*)::int as n from (${everyRow}) x where password_hash like '!closed%'`)).rows[0].n;
  const script = (args, more) => node(['scripts/closeKnownPasswords.js', ...args], COST, more);
  const show = (title, p) => console.log(`     ${title}\n${p.text.trim().split('\n').map((l) => `       ${l}`).join('\n')}`);

  const none = script([], { KNOWN_PASSWORD_RULES: '' });
  await none.exit;
  check(none.code === 1 && /KNOWN_PASSWORD_RULES is not set/.test(none.text), 'without the setting it does nothing', none.text);
  const start = await sum();
  const dry = script([]);
  await dry.exit;
  show('dry run', dry);
  check(dry.code === 0 && await sum() === start, 'the dry run changes nothing', dry.code);
  check(!/@|Many|\$2|example|[0-9a-f]{8}-/i.test(dry.text), 'it names nobody');

  // Stopped by hand, then on, while owners change their password.
  const { rows: owners } = await sql.query("select id from users where role = 'finance' and password_hash like '$2%' order by random() limit 120");
  const mine = hashed(NEXT);
  const first = script(['--apply', '--workers', '2']);
  await until('some are closed', async () => await closed() > 420, 30000);
  first.child.kill('SIGINT');
  await first.exit;
  const half = await closed();
  show('--apply, stopped with Ctrl+C', first);
  check(first.code === 3 && half > 400 && half < 1200, 'it stops after a step', [first.code, half]);
  const second = script(['--apply', '--workers', '2']);
  for (const o of owners) await sql.query('update users set password_hash = $1 where id = $2', [mine, o.id]);
  await second.exit;
  show('--apply again, while 120 staff change their password', second);
  const { rows: [{ n: kept }] } = await sql.query('select count(*)::int as n from users where password_hash = $1', [mine]);
  check(second.code === 0 && kept === 120, 'every password changed meanwhile is untouched', kept);
  const third = script(['--apply']);
  await third.exit;
  show('--apply a last time', third);
  const { rows } = await sql.query(`select password_hash from (${everyRow}) x where password_hash like '$2%'`);
  const open = rows.filter((r) => r.password_hash !== mine && !bcrypt.compareSync(OWN, r.password_hash)).length;
  check(third.code === 0 && open === 0, `no known password is left (${rows.length} passwords looked at; users has 1,200 rows)`, open);
  check((await sql.query('select count(*)::int as n from known_password_progress')).rows[0].n === 0, 'a finished run leaves no place to go on from');

  // The change that lands between the check and the closing, made certain.
  const { run } = require('../../scripts/closeKnownPasswords');
  const { parseRules } = require('../../utils/knownPasswords');
  const { createClient } = require('@supabase/supabase-js');
  const p = await person('staff', 'known');
  const rest = createClient('http://proof.invalid', 'none', {
    auth: { persistSession: false },
    global: { fetch: (url, init) => { const headers = new Headers(init.headers); headers.set('authorization', `Bearer ${db.DATABASE_API_KEY}`); return fetch(String(url).replace('http://proof.invalid/rest/v1', db.DATABASE_API_URL), { ...init, headers }); } },
  });
  const between = {
    from: (t) => rest.from(t),
    rpc: async (fn, args) => { if (args.p_id === p.id) await sql.query('update users set password_hash = $1 where id = $2', [mine, p.id]); return rest.rpc(fn, args); },
  };
  const { counts } = await run({ db: between, rules: parseRules(JSON.stringify(RULES)).rules, args: { apply: true, restart: true, workers: 2 }, print: () => {}, stopped: () => false, fingerprint: 'x' });
  check(counts.staff.changed === 1 && counts.staff.known === 0 && await hashOf(p) === mine, 'a change between the check and the closing wins, and is counted', counts.staff);
}

// ── Times ────────────────────────────────────────────────────────────────────────────────────
async function times() {
  const one = await server(0, null);
  const kinds = {
    'wrong password, client': [await person('client', OWN, { cost: 12 }), WRONG],
    'wrong password, therapist': [await person('therapist', OWN, { cost: 12 }), WRONG],
    'wrong password, staff': [await person('staff', OWN, { cost: 12 }), WRONG],
    'wrong password, old client row': [await person('old', OWN, { cost: 12 }), WRONG],
    'wrong password, hash of cost 10': [await person('client', OWN, { cost: 10 }), WRONG],
    'no account': [{ email: 'nobody@example.invalid' }, WRONG],
    'account without a password': [await person('client', null), WRONG],
    'known password, before the script': [await person('therapist', 'known', { cost: 12 }), KNOWN.therapist()],
    'known password, after the script': [await person('therapist', CLOSED), KNOWN.therapist()],
  };
  const [open] = kinds['known password, before the script'];
  const openHash = await hashOf(open);
  const took = Object.fromEntries(Object.keys(kinds).map((k) => [k, []]));
  const load = os.loadavg()[0];
  await login(0, 'warm@example.invalid', 'x');
  for (let n = 0; n < 200; n += 1) {
    for (const k of Object.keys(kinds).sort(() => Math.random() - 0.5)) {
      const [p, typed] = kinds[k];
      await sql.query('delete from sign_in_limits; delete from password_help_sent');
      await sql.query('update psychologists set password_hash = $1 where id = $2', [openHash, open.id]);
      const from = process.hrtime.bigint();
      const r = await login(0, p.email, typed);
      took[k].push(Number(process.hrtime.bigint() - from) / 1e6);
      if (r.status !== 401) check(false, `${k} answered ${r.status}`);
      await sleep(15);
    }
  }
  const at = (list, q) => [...list].sort((a, b) => a - b)[Math.floor(list.length * q)];
  const base = at(took['wrong password, client'], 0.5);
  console.log(`     load ${load.toFixed(1)} at the start, ${os.loadavg()[0].toFixed(1)} at the end`);
  console.log(`     ${'200 of each, ms'.padEnd(36)} median  p10     p90     against a wrong password`);
  Object.entries(took).forEach(([k, l]) => console.log(`     ${k.padEnd(36)} ${[0.5, 0.1, 0.9].map((q) => at(l, q).toFixed(1).padEnd(7)).join(' ')} ${(at(l, 0.5) - base).toFixed(1)}`));
  const widest = Math.max(...Object.values(took).map((l) => Math.abs(at(l, 0.5) - base)));
  check(widest < base * 0.05, `the medians are within 5 % of each other (widest ${widest.toFixed(1)} ms)`);
  await stop(one);
}

async function codeTimes() {
  const one = await server(0, null);
  const wrong = await person('client', OWN);
  const usedUp = await person('client', OWN);
  const expired = await person('client', OWN);
  const none = await person('client', OWN);
  const kinds = { none, wrong, 'used up': usedUp, expired, 'no account': { email: 'nobody4@example.invalid' } };
  for (const [p, attempts, ends] of [[wrong, 0, "'1 hour'"], [usedUp, 5, "'1 hour'"], [expired, 0, "'-1 minute'"]]) {
    await sql.query(`insert into email_verifications (email, otp_hash, verification_type, user_role, is_verified, attempts, expires_at) values ($1, 'ab', 'password_reset', 'client', false, $2, now() + interval ${ends})`, [p.email, attempts]);
  }
  const took = Object.fromEntries(Object.keys(kinds).map((k) => [k, []]));
  const load = os.loadavg()[0];
  let first;
  for (let n = -5; n < 200; n += 1) {
    for (const k of Object.keys(kinds).sort(() => Math.random() - 0.5)) {
      await sql.query("update email_verifications set attempts = 0 where lower(email) = lower($1)", [wrong.email]);
      const from = process.hrtime.bigint();
      const r = await reset(0, { email: kinds[k].email, otp: 'xxxxxx' });
      if (n >= 0) took[k].push(Number(process.hrtime.bigint() - from) / 1e6);
      first = first || seen(r);
      if (seen(r) !== first) check(false, `${k} answered something else`, r.text);
      await sleep(8);
    }
  }
  const at = (list, q) => [...list].sort((a, b) => a - b)[Math.floor(list.length * q)];
  const base = at(took.wrong, 0.5);
  console.log(`     load ${load.toFixed(1)} at the start, ${os.loadavg()[0].toFixed(1)} at the end`);
  console.log(`     ${'200 of each, ms'.padEnd(20)} median  p10     p90     against a wrong code`);
  Object.entries(took).forEach(([k, l]) => console.log(`     ${k.padEnd(20)} ${[0.5, 0.1, 0.9].map((q) => at(l, q).toFixed(2).padEnd(7)).join(' ')} ${(at(l, 0.5) - base).toFixed(2)}`));
  const widest = Math.max(...Object.values(took).map((l) => Math.abs(at(l, 0.5) - base)));
  check(widest < 1, `the medians are within a millisecond of each other (widest ${widest.toFixed(2)} ms)`);
  await stop(one);
}

async function main(which = 'signin') {
  const part = { signin: signIn, script: closing, times, roles, codeTimes }[which];
  if (!part) { console.error('Usage: node deploy/local-aws/passwordsFlow.js [script | roles | times | codeTimes]'); return 1; }
  const started = Date.now();
  try {
    db = stack.start(STACK, { stdio: 'ignore' });
    settings = koottSettings();
    sql = new Client({ connectionString: db.DATABASE_URL });
    sql.on('error', () => {});
    await sql.connect();
    // As a database copied from the old system: passwords on old client rows.
    await sql.query("alter table clients add column if not exists password_hash text; notify pgrst, 'reload schema'");
    await sleep(1500);
    console.log(`     database ready after ${Math.round((Date.now() - started) / 1000)} s`);
    await part();
    const outside = fs.existsSync(guardLog) ? [...new Set(fs.readFileSync(guardLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l).what))] : [];
    check(!outside.length, 'nothing outside was asked for', outside);
  } catch (err) {
    check(false, `stopped: ${err.stack}`);
  } finally {
    [...running].forEach((p) => p.child.kill('SIGKILL'));
    if (sql) await sql.end().catch(() => {});
    stack.remove(STACK, { stdio: 'ignore' });
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log(`${passed} passed, ${failed} failed in ${Math.round((Date.now() - started) / 1000)} s`);
  return failed ? 1 : 0;
}

if (require.main === module) {
  ['SIGINT', 'SIGTERM'].forEach((s) => process.on(s, () => {
    [...running].forEach((p) => p.child.kill('SIGKILL'));
    stack.remove(STACK, { stdio: 'ignore' });
    process.exit(1);
  }));
  main(process.argv[2]).then((code) => process.exit(code));
}
