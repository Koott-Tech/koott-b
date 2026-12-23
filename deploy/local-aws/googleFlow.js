#!/usr/bin/env node
/**
 * Proves koott-b's half of parallel AWS story 4.1 on plain Postgres, with the real API
 * (`node server.js`, GOOGLE_SIGN_IN=direct) in two processes, a stand-in for Google
 * (googleStandIn.js), a Supabase sign-in address that leads nowhere, and made-up people. Nothing but
 * this proof's own ports can be reached (flowGuard.cjs).
 *
 *   node deploy/local-aws/googleFlow.js             all of it
 *   node deploy/local-aws/googleFlow.js newPeople   only this part
 *
 * It starts a stack of its own (project koott-gsign, ports 55680 to 55684) and removes it at the end.
 */
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { Client } = require('pg');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const stack = require('./stack');
const { standIn } = require('./googleStandIn');

const ROOT = path.join(__dirname, '..', '..');
const API = [55682, 55683];
const GOOGLE_PORT = 55684;
const NOWHERE = 'http://127.0.0.1:55689';
const SITE = 'https://site.example.invalid';
const PAGE = `${SITE}/auth/callback`;
const PHONE = '+919999900001';
const PASSWORD = 'My-Own-Words-42!';
const DAY = 86400;
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const secret = () => crypto.randomBytes(18).toString('hex');
const id = () => crypto.randomUUID();

let failed = 0;
let passed = 0;
const check = (ok, what, detail) => {
  if (ok) passed += 1; else failed += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok || detail === undefined ? '' : `\n       ${JSON.stringify(detail).slice(0, 700)}`}`);
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'koott-gsign-'));
const STACK = { project: 'koott-gsign', envFile: path.join(dir, 'stack.env'), dbPort: 55680, restPort: 55681 };
const guardLog = path.join(dir, 'outside');
const client = { clientId: 'sign-in.apps.example.invalid', clientSecret: secret(), returnUrls: [PAGE] };
const google = standIn(client);
const running = [];
const secrets = []; // codes, states and emails: none may stand in a log
let sql; let settings;

async function server(i) {
  const child = spawn(process.execPath, ['-r', path.join(__dirname, 'flowGuard.cjs'), '-r', path.join(__dirname, 'googleStandInPreload.cjs'), 'server.js'], {
    cwd: ROOT, env: { ...settings, PORT: String(API[i]) }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const p = { child, text: '' };
  [child.stdout, child.stderr].forEach((s) => s.on('data', (d) => { p.text += d; }));
  child.on('exit', (code) => { p.code = code; });
  running.push(p);
  for (let n = 0; n < 150; n += 1) {
    if (p.code !== undefined) throw new Error(`koott-b stopped: ${p.text.slice(-1500)}`);
    if (await fetch(`http://127.0.0.1:${API[i]}/health`).then((r) => r.ok, () => false)) return;
    await sleep(200);
  }
  throw new Error('koott-b did not answer');
}

let addresses = 0;
/** A browser with cookies and an address of its own; i is the koott-b process it reaches. */
function browser(shared) {
  addresses += 1;
  const ip = shared || `203.0.${Math.floor(addresses / 250)}.${(addresses % 250) + 1}`;
  const jar = new Map();
  const call = async (i, method, url, body) => {
    const res = await fetch(`http://127.0.0.1:${API[i]}${url}`, {
      method,
      headers: { 'content-type': 'application/json', origin: SITE, 'x-forwarded-for': ip, cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') },
      ...(body && { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    res.headers.getSetCookie().forEach((line) => { const [pair] = line.split(';'); const at = pair.indexOf('='); if (pair.slice(at + 1)) jar.set(pair.slice(0, at), pair.slice(at + 1)); else jar.delete(pair.slice(0, at)); });
    let json = null;
    try { json = JSON.parse(text); } catch (_) { /* not JSON */ }
    return { status: res.status, text, json, headers: res.headers, user: json?.data?.user };
  };
  const b = {
    jar,
    call,
    async back(i, person, wrong, more = {}) {
      const r = await call(i, 'POST', '/api/auth/google/start', { redirectUri: PAGE, mode: 'page', attempt: crypto.randomBytes(24).toString('base64url'), ...more });
      if (r.status !== 200) return { refused: r };
      const got = google.signIn(r.json.data.url, person, wrong);
      secrets.push(got.code, got.state, person.email);
      return got;
    },
    exchange: (i, body) => call(i, 'POST', '/api/auth/google-login', body),
    /** Start at one process, come back at the other. */
    async signIn(i, person, wrong, more) {
      const got = await b.back(i, person, wrong, more);
      return got.refused || b.exchange(1 - i, got);
    },
    claims: () => jwt.decode(jar.get('koott_session') || '') || {},
    profile: (i) => call(i, 'GET', '/api/auth/profile'),
  };
  return b;
}
const CHANGING = /^(date|x-request-id|(x-)?ratelimit-reset)$/;
const seen = (r) => JSON.stringify([r.status, r.text, [...r.headers].filter(([k]) => !CHANGING.test(k))]);
const rows = async () => JSON.stringify((await sql.query(`select 'u' as t, id::text, email, google_id, role from users union all select 'p', id::text, email, google_id, '' from psychologists
  union all select 'c', id::text, email, google_id, user_id::text from clients order by 1, 2`)).rows);
const one = async (text, values) => (await sql.query(text, values)).rows[0];

let subs = 0;
const someone = (email, more) => { subs += 1; return { sub: `11${String(subs).padStart(19, '0')}`, email, ...more }; };
async function account(kind, email, { password, phone = '+910000000000', active = true } = {}) {
  const me = id();
  const hash = password ? bcrypt.hashSync(password, 4) : null;
  if (kind === 'therapist') await sql.query("insert into psychologists (id, email, first_name, last_name, password_hash, is_active) values ($1,$2,'Test','Therapist',$3,$4)", [me, email, hash, active]);
  else await sql.query('insert into users (id, email, role, password_hash, is_active) values ($1,$2,$3,$4,$5)', [me, email, kind === 'staff' ? 'operations' : 'client', hash, active]);
  if (kind === 'client') await sql.query("insert into clients (id, user_id, first_name, last_name, phone_number) values ($1,$2,'Test','Person',$3)", [id(), me, phone]);
  return me;
}

async function samePerson() {
  for (const [kind, stored, person, role, seconds] of [
    ['client', 'Meera_Client@Gmail.com', someone('meera_client@gmail.com'), 'client', 30 * DAY],
    ['therapist', 'anu_therapist@gmail.com', someone('anu_therapist@gmail.com'), 'psychologist', DAY / 2],
    ['staff', 'lena@company.example', someone('lena@company.example', { hd: 'company.example' }), 'operations', DAY / 2],
  ]) {
    const me = await account(kind, stored);
    const n = JSON.parse(await rows()).length;
    const got = [];
    for (const i of [0, 1]) {
      const b = browser();
      const r = await b.signIn(i, person);
      const c = b.claims();
      const profile = await b.profile(i);
      const out = await b.call(i, 'POST', '/api/auth/logout');
      got.push([r.status, r.user?.id === me, r.user?.role, c.exp - c.iat, profile.json?.data?.user?.id === me, out.status]);
    }
    const held = await one(`select google_id, email from ${kind === 'therapist' ? 'psychologists' : 'users'} where id = $1`, [me]);
    check(got.every((g) => JSON.stringify(g) === JSON.stringify([200, true, role, seconds, true, 200])) && held.google_id === person.sub && held.email === stored && JSON.parse(await rows()).length === n,
      `${kind}: their own account, twice, with the session length of the role, and no new row`, [got, held]);
  }
}

async function oneTime() {
  const person = someone('meera_client@gmail.com');
  person.sub = (await one("select google_id from users where lower(email) = 'meera_client@gmail.com'")).google_id;
  const together = []; const later = [];
  for (let n = 0; n < 10; n += 1) {
    const b = browser();
    const got = await b.back(n % 2, person, { codeAgain: true });
    together.push((await Promise.all([0, 1, 0, 1].map((i) => b.exchange(i, got)))).map((r) => r.status).sort().join());
    later.push((await b.exchange(0, got)).status, (await b.exchange(1, got)).status);
  }
  check(together.every((s) => s === '200,401,401,401'), '10 rounds: one code and state at two processes, four times at once: one session', together);
  check(later.every((s) => s === 401), 'and used again later: refused at both', later);
  const b = browser();
  const got = await b.back(0, person, { codeAgain: true, anyVerifier: true });
  await b.exchange(0, got);
  const next = await b.back(1, person);
  check((await b.exchange(1, { code: got.code, state: next.state })).status === 401, 'the used code with a new state, at the other process: refused');
}

async function newPeople() {
  const rounds = [];
  for (let n = 0; n < 10; n += 1) {
    const person = someone(`new_person${n}@${n % 2 ? 'firm.example' : 'gmail.com'}`); // half of them with an address Google does not run
    const all = [browser(), browser(), browser(), browser()];
    const backs = await Promise.all(all.map((b, k) => b.back(k % 2, person)));
    const got = await Promise.all(all.map((b, k) => b.exchange(k % 2, backs[k])));
    const { u, c } = await one('select (select count(*)::int from users where google_id = $1 or lower(email) = $2) as u, (select count(*)::int from clients where google_id = $1) as c', [person.sub, person.email]);
    rounds.push([got.map((r) => r.status).join(), new Set(got.map((r) => r.user?.id)).size, u, c]);
  }
  check(rounds.every((r) => JSON.stringify(r) === '["200,200,200,200",1,1,1]'), '10 rounds: a new person on four devices at once over two processes: one login, one client row, all signed in', rounds);
  // A sign-up with a password in the same moment.
  const mixed = [];
  for (let n = 0; n < 10; n += 1) {
    const email = `both_ways${n}@gmail.com`;
    const b = browser();
    const got = await b.back(0, someone(email));
    await Promise.all([b.exchange(1, got), browser().call(0, 'POST', '/api/auth/register/client', { email, password: PASSWORD, first_name: 'Test', phone_number: '+910000000000' })]);
    mixed.push((await one('select count(*)::int as n from users where lower(email) = $1', [email])).n);
  }
  check(mixed.every((n) => n === 1), '10 rounds: Google and a sign-up with a password at once: one login', mixed);
}

async function refusals() {
  const staff = await account('staff', 'sana@firm.example');
  await account('therapist', 'vinod@firm.example');
  await account('client', 'dev@firm.example');
  await sql.query("insert into clients (id, email, first_name, last_name, phone_number) values ($1,'ravi@firm.example','Test','Contact','+910000000000')", [id()]);
  await account('client', 'off_client@gmail.com', { active: false });
  const lena = someone('lena@company.example', { hd: 'company.example' });
  const now = Math.floor(Date.now() / 1000);
  const all = {
    'another key': [lena, { key: 'other' }], 'an unknown key': [lena, { key: 'unknown' }], 'another client id': [lena, { claims: { aud: settings.GOOGLE_CLIENT_ID } }], 'another issuer': [lena, { claims: { iss: 'https://x.invalid' } }],
    expired: [lena, { claims: { iat: now - 7200, exp: now - 3600 } }], 'another nonce': [lena, { claims: { nonce: 'x' } }], 'an unconfirmed email': [lena, { claims: { email_verified: false } }],
    'an account with another Google id': [lena], 'a switched-off login': [someone('off_client@gmail.com')],
    'staff, address not run by Google': [someone('sana@firm.example')], 'therapist, the same': [someone('vinod@firm.example')], 'client, the same': [someone('dev@firm.example')], 'contact, the same': [someone('ravi@firm.example')],
    'staff, another company named': [someone('sana@firm.example', { hd: 'evil.example' })],
  };
  const before = await rows();
  const answers = {};
  for (const [name, [person, wrong]] of Object.entries(all)) answers[name] = await browser().signIn(0, person, wrong);
  const theirs = await browser().back(0, lena);
  answers['a state from another browser'] = await browser().exchange(1, theirs);
  answers['a Google ID token alone'] = await browser().exchange(1, { idToken: google.idToken(lena) });
  answers['a Supabase token'] = await browser().exchange(1, { idToken: jwt.sign({ iss: `${NOWHERE}/auth/v1`, sub: staff, role: 'authenticated', amr: [{ method: 'oauth' }] }, secret()) });
  const looks = new Map();
  Object.entries(answers).forEach(([name, r]) => { const k = seen(r); looks.set(k, [...(looks.get(k) || []), name]); });
  check(looks.size === 1 && answers.expired.status === 401 && !answers.expired.headers.getSetCookie().length, `${Object.keys(answers).length} refusals: one status, body and set of headers, no cookie`, [...looks]);
  check(await rows() === before, 'and no account is new or changed');
  await sleep(500);
  const { rows: audit } = await sql.query("select details->>'reason' as reason, user_email, count(*)::int as n from audit_logs where action = 'LOGIN_FAILED' group by 1, 2 order by 1");
  check(['google-id-token', 'nonce', 'email-unverified', 'email-not-run-by-google', 'switched-off', 'linked-to-another-google-account', 'state-of-another-browser', 'state-used-before', 'token-instead-of-code'].every((x) => audit.some((a) => a.reason === x))
    && audit.every((a) => a.user_email === null), 'the reasons stand in the audit entries, without an email', audit);
}

async function linking() {
  const dev = someone('dev@firm.example');
  const { id: me } = await one("select id from users where email = 'dev@firm.example'");
  const session = (who, role) => jwt.sign({ userId: who, role, iat_ms: Date.now() }, settings.JWT_SECRET, { expiresIn: '1h' });
  const held = (b, who, role) => { b.jar.set('koott_session', session(who, role)); return b; };
  const before = await rows();
  const { id: staff } = await one("select id from users where email = 'sana@firm.example'");
  const { id: therapist } = await one("select id from psychologists where email = 'vinod@firm.example'");
  const got = [(await browser().signIn(0, dev, undefined, { link: true })).status, (await held(browser(), staff, 'operations').signIn(0, dev, undefined, { link: true })).status, (await held(browser(), therapist, 'psychologist').signIn(0, dev, undefined, { link: true })).status];
  const b = held(browser(), me, 'client');
  const swapped = await b.back(0, dev, undefined, { link: true });
  held(b, (await one("select id from users where lower(email) = 'meera_client@gmail.com'")).id, 'client');
  got.push((await b.exchange(1, swapped)).status);
  check(got.join() === '401,401,401,401' && await rows() === before, "a link without a session, by staff, by a therapist, and with another person's session: refused, nothing changed", got);
  const linked = await held(browser(), me, 'client').signIn(0, dev, undefined, { link: true });
  const alone = await browser().signIn(1, dev);
  check(linked.status === 200 && alone.status === 200 && linked.user.id === me && alone.user.id === me, 'the client links from inside the account; then Google alone signs in', [linked.text, alone.text]);
}

/** Staff give an account another email exactly between koott-b's look and its write: its write waits for the row. */
async function emailChangedMeanwhile() {
  const got = {};
  for (const [name, kind, email, link] of [['link', 'client', 'tara@firm.example', true], ['first link of a client', 'client', 'tara_g@gmail.com'], ['first link of a therapist', 'therapist', 'joy_g@gmail.com'], ['first link of staff', 'staff', 'mia_g@gmail.com']]) {
    const me = await account(kind, email);
    const table = kind === 'therapist' ? 'psychologists' : 'users';
    const person = someone(email);
    const b = browser();
    if (link) b.jar.set('koott_session', jwt.sign({ userId: me, role: 'client', iat_ms: Date.now() }, settings.JWT_SECRET, { expiresIn: '1h' }));
    const back = await b.back(0, person, undefined, link && { link: true });
    await sql.query('begin');
    await sql.query(`select 1 from ${table} where id = $1 for update`, [me]);
    const answer = b.exchange(1, back);
    let waits = 0;
    for (let n = 0; n < 100 && !waits; n += 1) { await sleep(50); waits = (await one('select count(*)::int as n from pg_locks where not granted')).n; }
    const changed = (await one('select set_account_email($1, $2, $3, $4, now()) as r', [table, me, `new_owner${addresses}@firm.example`, ['client', 'operations', 'psychologist']])).r;
    await sql.query('commit');
    const r = await answer;
    const later = await browser().signIn(0, person);
    const held = await one(`select google_id from ${table} where id = $1`, [me]);
    got[name] = [waits > 0, changed.ok, r.user?.id === me, link ? r.status === 401 : true, later.user?.id === me, held.google_id];
  }
  check(Object.values(got).every((g) => JSON.stringify(g) === '[true,true,false,true,false,null]'), 'staff change the email in the middle of a link: the old mailbox opens nothing of the account, then or later', got);
  // The change before the person is back from Google.
  const me = await account('client', 'uma@firm.example');
  const b = browser();
  b.jar.set('koott_session', jwt.sign({ userId: me, role: 'client', iat_ms: Date.now() }, settings.JWT_SECRET, { expiresIn: '1h' }));
  const back = await b.back(0, someone('uma@firm.example'), undefined, { link: true });
  await one("select set_account_email('users', $1, 'uma_new@firm.example', '{client}', now())", [me]);
  const r = await b.exchange(1, back);
  check(r.status === 401 && (await one('select google_id from users where id = $1', [me])).google_id === null, 'the same change before the person is back from Google: refused, nothing stored', r.text);
}

async function office() {
  const ip = '198.51.100.7';
  const people = Array.from({ length: 30 }, (_, n) => [browser(ip), someone(`office_${n}@gmail.com`)]);
  const wrong = await Promise.all(people.map(([b]) => b.exchange(0, { code: 'junk', state: 'junk' })));
  const right = await Promise.all(people.map(([b, person]) => b.back(0, person).then((got) => got.refused || b.exchange(0, got))));
  check(wrong.every((r) => r.status === 401) && right.every((r) => r.status === 200), 'thirty people behind one address, all at one process, a mistake each and at the same moment: all signed in', right.map((r) => r.status).join());
  const junk = [];
  for (let n = 0; n < 70; n += 1) junk.push((await browser('198.51.100.8').exchange(0, { code: `junk${n}`, state: 'junk', email: `any${n}@example.invalid` })).status);
  check(junk.filter((s) => s === 401).length === 60 && junk.slice(60).every((s) => s === 429), 'junk from one address, a new email each time: 60 tries, then 429', junk.join());
}

async function otherWays() {
  const me = await account('client', 'with_password@example.invalid', { password: PASSWORD, phone: PHONE });
  const typed = await browser().call(0, 'POST', '/api/auth/login', { email: 'with_password@example.invalid', password: PASSWORD });
  const b = browser();
  const sent = await b.call(0, 'POST', '/api/phone-verification/send', { phone: PHONE });
  await b.call(1, 'POST', '/api/phone-verification/verify', { phone: PHONE, code: '123456' });
  const phone = await b.profile(0);
  check(typed.user?.id === me && phone.json?.data?.user?.id === me, 'with the Supabase sign-in address leading nowhere, a password and a phone code sign in too', [typed.text, sent.text, phone.text]);
  const token = jwt.sign({ iss: `${NOWHERE}/auth/v1`, sub: me, role: 'authenticated' }, secret());
  const res = await fetch(`http://127.0.0.1:${API[0]}/api/auth/profile`, { headers: { authorization: `Bearer ${token}` } });
  check(res.status === 401, 'a token issued by Supabase opens nothing');
}

async function main(only) {
  const started = Date.now();
  let stand;
  try {
    const db = stack.start(STACK, { stdio: 'ignore' });
    settings = {
      PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: os.tmpdir(), TZ: 'UTC',
      NODE_ENV: 'production', KOOTT_ENV: 'local', LOG_LEVEL: 'info', LIVE_JOBS: 'off',
      DATABASE_URL: db.DATABASE_URL, DATABASE_API_URL: db.DATABASE_API_URL, DATABASE_API_KEY: db.DATABASE_API_KEY,
      STORAGE_URL: NOWHERE, STORAGE_KEY: secret(), AUTH_URL: NOWHERE, AUTH_KEY: secret(),
      JWT_SECRET: secret(), FRONTEND_URL: SITE, ALLOWED_ORIGINS: SITE, LISTING_WEBHOOK_SECRET: db.LISTING_WEBHOOK_SECRET,
      GOOGLE_SIGN_IN: 'direct', GOOGLE_SIGN_IN_CLIENT_ID: client.clientId, GOOGLE_SIGN_IN_CLIENT_SECRET: client.clientSecret, GOOGLE_SIGN_IN_RETURN_URLS: PAGE,
      GOOGLE_CLIENT_ID: 'calendars.apps.example.invalid', GOOGLE_CLIENT_SECRET: secret(),
      RAZORPAY_TEST_KEY_ID: 'rzp_test_none', RAZORPAY_TEST_KEY_SECRET: secret(), RAZORPAY_TEST_WEBHOOK_SECRET: secret(),
      EMAILS_OFF: 'on', EMAIL_USER: 'koott@example.invalid', EMAIL_PASSWORD: 'none', PHONE_OTP_TEST_NUMBERS: PHONE,
      FLOW_PORTS: [STACK.dbPort, STACK.restPort, ...API, GOOGLE_PORT].join(','), FLOW_LOG: guardLog, PROOF_GOOGLE: String(GOOGLE_PORT),
    };
    sql = new Client({ connectionString: db.DATABASE_URL });
    sql.on('error', () => {});
    await sql.connect();
    stand = http.createServer(async (req, res) => {
      let body = '';
      for await (const d of req) body += d;
      const [status, json] = google.answer(new URL(req.url, 'http://x').searchParams.get('for'), body) || [404, {}];
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(json));
    });
    await new Promise((r) => { stand.listen(GOOGLE_PORT, '127.0.0.1', r); });
    await Promise.all([server(0), server(1)]);
    console.log(`     ready after ${Math.round((Date.now() - started) / 1000)} s`);
    for (const part of only ? [{ newPeople }[only]] : [samePerson, oneTime, newPeople, refusals, linking, emailChangedMeanwhile, office, otherWays]) await part();
    await sleep(500);
    const logs = running.map((p) => p.text).join('');
    const found = [...new Set([...secrets, ...google.tokens, client.clientSecret])].filter((s) => logs.includes(s));
    check(logs.length > 1000 && !found.length, `no code, state, token, secret or email in the logs (${secrets.length + google.tokens.length} looked for)`, found.map((s) => s.slice(0, 6)));
    const { kept } = await one("select coalesce(string_agg(a::text, ' '), '') as kept from audit_logs a");
    const words = secrets.filter((s) => !s.includes('@')).flatMap((s) => [s, encodeURIComponent(s)]).concat(google.tokens);
    check(kept.length > 100 && !words.some((s) => kept.includes(s) || logs.includes(s)), 'and no code, state or token in the audit entries, however it is written', kept.length);
    const outside = fs.existsSync(guardLog) ? [...new Set(fs.readFileSync(guardLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l).what))] : [];
    check(!outside.length, 'nothing outside was asked for, Supabase included', outside);
  } catch (err) {
    check(false, `stopped: ${err.stack}`);
  } finally {
    running.forEach((p) => p.child.kill('SIGKILL'));
    if (stand) { stand.closeAllConnections(); stand.close(); }
    if (sql) await sql.end().catch(() => {});
    stack.remove(STACK, { stdio: 'ignore' });
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log(`${passed} passed, ${failed} failed in ${Math.round((Date.now() - started) / 1000)} s`);
  return failed ? 1 : 0;
}

if (require.main === module) {
  ['SIGINT', 'SIGTERM'].forEach((s) => process.on(s, () => {
    running.forEach((p) => p.child.kill('SIGKILL'));
    stack.remove(STACK, { stdio: 'ignore' });
    process.exit(1);
  }));
  main(process.argv[2]).then((code) => process.exit(code));
}
