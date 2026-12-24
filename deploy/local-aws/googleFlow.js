#!/usr/bin/env node
/**
 * Proves koott-b's half of parallel AWS stories 4.1 and 4.2 with the real API (`node server.js`,
 * GOOGLE_SIGN_IN=direct) in two processes, a stand-in for Google (googleStandIn.js), a Supabase sign-in
 * address that leads nowhere, and made-up people. Nothing but this proof's own ports can be reached
 * (flowGuard.cjs).
 *
 *   node deploy/local-aws/googleFlow.js                   plain Postgres with production's structure, upgraded
 *   node deploy/local-aws/googleFlow.js supabase          Supabase's own image, every migration from empty
 *   node deploy/local-aws/googleFlow.js plain newPeople   only this part (or several: shapes,newPeople)
 *
 * It starts a database of its own (koott-gsign, ports 55680 to 55684) and removes it at the end.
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
const supabaseCopy = require('./supabaseCopy');
const { run: migrate } = require('../../scripts/migrate');
const bootstrap = require('../../scripts/bootstrap-database');
const rebuild = require('../../scripts/production-upgrade/rebuild');
const { loadProduction, readColumn } = require('../../scripts/production-upgrade/structure');
const { standIn } = require('./googleStandIn');
const { PASSWORD_COST } = require('../../utils/passwordCost'); // another cost would be renewed at the sign-in, and change the row

const ROOT = path.join(__dirname, '..', '..');
const API = [55682, 55683];
const GOOGLE_PORT = 55684;
const NOWHERE = 'http://127.0.0.1:55689';
const SITE = 'https://site.example.invalid';
const PAGE = `${SITE}/auth/callback`;
const phoneNo = (n) => `+9199999${String(n).padStart(5, '0')}`;
const PHONE = phoneNo(1);
const ROUNDS = 50;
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
const STACK = { project: 'koott-gsign', envFile: path.join(dir, 'stack.env'), dbPort: 55680, restPort: 55681, production: true };
const SUPA = { name: 'koott-gsign-supabase', dbPort: 55680, restPort: 55681 };
const guardLog = path.join(dir, 'outside');
const client = { clientId: 'sign-in.apps.example.invalid', clientSecret: secret(), returnUrls: [PAGE] };
const google = standIn(client);
const running = [];
const secrets = []; // codes, states and emails: none may stand in a log
let sql; let settings; let db; let supabase = false;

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
      secrets.push(got.code, got.state, ...(person.email.length > 3 ? [person.email] : []));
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

const HOLDS = "select (select count(*)::int from users where google_mailbox(email) = google_mailbox($1)) as logins, (select count(*)::int from clients where google_mailbox(email) = google_mailbox($1)) as rows";

let subs = 0;
const someone = (email, more) => { subs += 1; return { sub: `11${String(subs).padStart(19, '0')}`, email, ...more }; };
async function account(kind, email, { password, phone = '+910000000000', active = true, typed = null, me = id() } = {}) {
  const hash = password ? bcrypt.hashSync(password, PASSWORD_COST) : null;
  if (kind === 'therapist') await sql.query("insert into psychologists (id, email, first_name, last_name, password_hash, is_active, google_calendar_credentials) values ($1,$2,'Test','Therapist',$3,$4,'{\"made\":\"up\"}')", [me, email, hash, active]);
  else await sql.query('insert into users (id, email, role, password_hash, is_active) values ($1,$2,$3,$4,$5)', [me, email, kind === 'staff' ? 'admin' : 'client', hash, active]);
  if (kind === 'client') await sql.query("insert into clients (id, user_id, email, first_name, last_name, phone_number) values ($1,$2,$3,'Test','Person',$4)", [id(), me, typed, phone]);
  return me;
}
const contact = (email) => { const me = id(); return sql.query("insert into clients (id, email, first_name, last_name, phone_number) values ($1,$2,'Test','Contact','+910000000000')", [me, email]).then(() => me); };
/** Everything in the tables of people, and their sessions, but the Google id and the picture that a connection writes. */
const people = async (connected = []) => JSON.stringify((await sql.query(`select t, x from (
    select 1 as t, id, to_jsonb(u) as x, id as who from users u union all select 2, id, to_jsonb(p), id from psychologists p
    union all select 3, id, to_jsonb(c), user_id from clients c union all select 4, id, to_jsonb(s), null from sessions s) a
  where who is null or not who = any($1) order by t, id`, [connected])).rows);
const session = (who, role = 'client') => jwt.sign({ userId: who, role, iat_ms: Date.now() }, settings.JWT_SECRET, { expiresIn: '1h' });
const held = (b, who, role) => { b.jar.set('koott_session', session(who, role)); return b; };
const byPassword = async (email) => { const b = browser(); const r = await b.call(0, 'POST', '/api/auth/login', { email, password: PASSWORD }); return { b, r, id: r.user?.id }; };
async function byPhone(phone) {
  const b = browser();
  await b.call(0, 'POST', '/api/phone-verification/send', { phone });
  const r = await b.call(1, 'POST', '/api/phone-verification/verify', { phone, code: '123456' });
  return { b, r, token: r.json?.data?.token, id: (await b.profile(0)).json?.data?.user?.id };
}
/** The three ways to an account that have nothing to do with Google; the email is only typed. Each is ready to send its last step. */
const ready = {
  'a password': async (email) => () => browser().call(0, 'POST', '/api/auth/register/client', { email, password: PASSWORD, first_name: 'Test', phone_number: '+910000000000' }),
  'a phone code': async (email, phone) => { const s = await byPhone(phone); return () => s.b.call(0, 'POST', '/api/phone-verification/create-account', { phoneToken: s.token, name: 'Test Person', email, yearOfBirth: 1990 }); },
  'the booking flow': async (email, phone, therapist) => { const s = await byPhone(phone); return () => s.b.call(1, 'POST', '/api/phone-verification/create-account', { phoneToken: s.token, name: 'Test Person', email, age: 34, emergency: 'Sample 1', psychologistId: therapist }); },
};
const strangers = Object.fromEntries(Object.entries(ready).map(([way, prepare]) => [way, async (...a) => (await prepare(...a))()]));
/** Staff give an account another email, as their page does. */
let desk;
async function byStaff(who, email) {
  desk = desk || await account('staff', 'desk@company.example');
  return held(browser(), desk, 'admin').call(0, 'PUT', `/api/admin/users/${who}`, { email });
}
const idOf = async (who) => (await one('select u.google_id as login, (select c.google_id from clients c where c.user_id = u.id) as client from users u where u.id = $1', [who]));

/** The story's table. Every row: before, after the first and after the second sign-in; then the usual way, connected, and Google alone twice. */
async function shapes() {
  const pw = { password: PASSWORD };
  const g = (email, more) => someone(email, more);
  const meera = await account('client', 'meera_client@gmail.com', pw);
  await sql.query("insert into sessions (id, client_id, status, scheduled_date, price, session_type) select $1, id, 'completed', '2026-02-10', 1500, 'individual' from clients where user_id = $2", [id(), meera]);
  const arun = await account('client', 'Arun.K@Gmail.com', { ...pw, typed: ' ARUN.K@gmail.com ' });
  const dev = await account('client', 'Dev@Example.com', pw);
  const anu = await account('therapist', 'anu_therapist@gmail.com', pw);
  const biju = await account('therapist', 'biju@gmail.com', pw);
  await account('client', 'biju@gmail.com', pw);
  const lena = await account('staff', 'lena@company.example', pw);
  await contact('Ravi_Contact@gmail.com ');
  await contact('two_rows@gmail.com'); await contact('Two_Rows@gmail.com');
  await account('client', 'capitals@gmail.com', pw); await account('client', 'Capitals@gmail.com', pw);
  const tara = await account('client', 'tara@firm.example', pw);
  const vinod = await account('therapist', 'vinod@firm.example', pw);
  const sana = await account('staff', 'sana@firm.example', pw);
  const nila = await account('client', 'nila@own.example', { phone: phoneNo(1), typed: 'nila_typed@gmail.com' });
  await account('client', 'off_client@gmail.com', { ...pw, active: false });
  const phoneOnly = await account('client', '', { phone: phoneNo(2) });
  const spaces = await account('client', '  Spaces.In@gmail.com\t', { typed: 'spaces.in@gmail.com' });

  const list = [
    ['Meera, client', g('meera_client@gmail.com'), 'refused', meera, () => byPassword('meera_client@gmail.com')],
    ['Arun, stored with capitals', g('arun.k@gmail.com'), 'refused', arun, () => byPassword('arun.k@gmail.com')],
    ['Dev, address not run by Google', g('dev@example.com'), 'refused', dev, () => byPassword('dev@example.com')],
    ['Anu, therapist', g('anu_therapist@gmail.com'), 'refused', anu, () => byPassword('anu_therapist@gmail.com'), 'psychologist'],
    ['Biju, therapist and client', g('biju@gmail.com'), 'refused', biju, () => byPassword('biju@gmail.com'), 'psychologist'],
    ['Lena, operations', g('lena@company.example', { hd: 'company.example' }), 'refused', lena, () => byPassword('lena@company.example'), 'admin'],
    ['Ravi, past contact', g('ravi_contact@gmail.com'), 'refused'],
    ['Two client rows, no login', g('two_rows@gmail.com'), 'refused'],
    ['Two logins, capitals differ', g('capitals@gmail.com'), 'refused'],
    ['Tara, client, not Google\'s', g('tara@firm.example'), 'refused', tara, () => byPassword('tara@firm.example')],
    ['Vinod, therapist, the same', g('vinod@firm.example'), 'refused', vinod, () => byPassword('vinod@firm.example'), 'psychologist'],
    ['Sana, staff, the same', g('sana@firm.example'), 'refused', sana, () => byPassword('sana@firm.example'), 'admin'],
    ['Nila, Gmail on the client row only', g('nila_typed@gmail.com'), 'refused', nila, () => byPhone(phoneNo(1)), 'other address'],
    ['Switched-off login', g('off_client@gmail.com'), 'refused'],
    ['Stored with blanks', g('spaces.in@gmail.com'), 'refused', spaces, async () => ({ b: held(browser(), spaces), id: spaces })],
    ['Phone-only client, no email', g('phone_only@gmail.com'), 'new'],
    ['New person', g('new_here@gmail.com', { name: 'New Made Person' }), 'new'],
    ['New person, not Google\'s', g('new_here@firm.example'), 'new'],
  ];
  const count = async (person) => { const h = await one(`${HOLDS}, (select count(*)::int from (select 1 from users where google_id = $2 union all select 1 from clients where google_id = $2 union all select 1 from psychologists where google_id = $2) x) as ids, (select count(*)::int from users) as u, (select count(*)::int from clients) as c`, [person.email, person.sub]); return h; };
  const show = (h) => `${h.logins} login, ${h.rows} client, ${h.ids} id`;
  const wrong = [];
  console.log(`     ${'who'.padEnd(36)} ${'before'.padEnd(26)} ${'after the first'.padEnd(35)} ${'after the second'.padEnd(35)} then`);
  for (const [who, person, expected, me, usual, mark] of list) {
    const before = [await count(person), await people()];
    const steps = []; const got = [];
    for (const i of [0, 1]) {
      const b = browser();
      const r = await b.signIn(i, person);
      const c = b.claims();
      if (r.status === 200) got.push([r.user.id, r.user.role, c.exp - c.iat, (await b.profile(i)).json?.data?.user?.id === r.user.id, (await b.call(i, 'POST', '/api/auth/logout')).status]);
      steps.push([r.status, await count(person), await people()]);
    }
    const [first, second] = steps;
    let ok;
    let then = '';
    if (expected === 'refused') ok = steps.every((s) => s[0] === 401 && s[2] === before[1]);
    else {
      ok = first[0] === 200 && second[0] === 200 && first[1].u === before[0].u + 1 && first[1].c === before[0].c + 1 && second[2] === first[2]
        && JSON.stringify(got[0]) === JSON.stringify(got[1]) && got[0].slice(1).join() === `client,${30 * DAY},true,200` && first[1].ids === 2
        && (await people([got[0][0]])) === before[1];
    }
    if (usual) {
      const apart = mark ? [] : [me]; // staff and therapists: their own row is as it was too, calendar and role
      const { b, id: inside } = await usual();
      const rest = await people(apart);
      const connect = await b.signIn(0, person, undefined, { link: true });
      const alone = [await browser().signIn(0, person), await browser().signIn(1, { ...person, email: 'moved_on@elsewhere.example' })];
      // Staff and therapists, by an address nobody has: a new person, taken away again.
      if (mark && alone[1].status === 200) await sql.query('with u as (delete from clients where google_id = $1 returning user_id) delete from users where id in (select user_id from u)', [person.sub]);
      const ids = await count(person);
      if (mark) {
        ok = ok && inside === me && [connect, ...alone.slice(0, 1)].every((r) => r.status === 401) && ids.ids === 0;
        then = `usual way: in; connect: ${connect.status}; Google: ${alone[0].status}`;
      } else {
        ok = ok && inside === me && connect.status === 200 && alone.every((r) => r.status === 200 && r.user.id === me) && ids.ids === 2 && ids.u === before[0].u && ids.c === before[0].c;
        then = `usual way, connected: ${connect.status}; Google alone: ${alone.map((r) => r.status).join(', ')}`;
      }
      ok = ok && (await people(apart)) === rest;
    }
    if (!ok) wrong.push([who, steps.map((s) => s.slice(0, 2)), got, then]);
    console.log(`     ${who.padEnd(36)} ${show(before[0]).padEnd(26)} ${`${first[0]}: ${show(first[1])}`.padEnd(35)} ${`${second[0]}: ${show(second[1])}`.padEnd(35)} ${then}`);
  }
  check(!wrong.length, `the table: all ${list.length} shapes end as the story says, twice, and nothing else in users, therapists, clients or sessions changed`, wrong);
  const kept = (await sql.query('select email from users where id = any($1) order by email', [[meera, arun, dev, spaces]])).rows.map((r) => r.email).sort();
  check(JSON.stringify(kept) === JSON.stringify(['  Spaces.In@gmail.com\t', 'Arun.K@Gmail.com', 'Dev@Example.com', 'meera_client@gmail.com']), 'the stored email is as it was, capitals and blanks too', kept);

  // Nila's login has another address; the phone-only client's has none.
  const typed = list.find(([w]) => w.startsWith('Nila'))[1];
  const fixed = await byStaff(nila, 'nila_typed@gmail.com');
  const n = await byPhone(phoneNo(1));
  const now = await n.b.signIn(1, typed, undefined, { link: true });
  check(fixed.status === 200 && now.status === 200 && (await browser().signIn(0, typed)).user?.id === nila, 'Nila: staff put the address on her login; then she connects, and Google alone opens her account', [fixed.text, now.text]);
  const tries = {};
  for (const [name, person] of Object.entries({ "a therapist's": g('anu_ther.apist@gmail.com'), 'a login\'s': g('meera_client@gmail.com'), "staff's": g('lena@company.example', { hd: 'company.example' }), "a contact's": g('ravi_contact@gmail.com'), 'not run by Google': g('free@firm.example') })) {
    tries[name] = (await (await byPhone(phoneNo(2))).b.signIn(0, person, undefined, { link: true })).status;
  }
  check(Object.values(tries).every((s) => s === 401) && (await idOf(phoneOnly)).login === null, 'the phone-only client connects no address that anybody has, nor one Google does not run', tries);
  const free = g('phone_only_own@gmail.com');
  const own = await (await byPhone(phoneNo(2))).b.signIn(0, free, undefined, { link: true });
  check(own.status === 200 && own.user.id === phoneOnly && (await browser().signIn(1, free)).user?.id === phoneOnly, 'and does connect one that nobody has', own.text);
}

/** _, % and * in an address, through PostgREST as koott-b asks. */
async function wildcards() {
  await account('client', 'axrun@gmail.com', { password: PASSWORD });
  await contact('abc@gmail.com');
  await account('therapist', 'therapist.x@firm.example');
  const before = await people();
  const got = [];
  for (const [n, email] of ['a_run@gmail.com', 'a%@gmail.com', 'a*@gmail.com', '%', '*', '%@firm.example', 'therapist_x@firm.example', '_________________@gmail.com', 'a\\_run@gmail.com', "x'or'1@gmail.com", 'a,run@gmail.com', '(axrun)@gmail.com'].entries()) {
    const r = await browser().signIn(n % 2, someone(email));
    got.push([r.status, r.user?.email === email]);
    const own = await one('select id from users where email = $1', [email]);
    if (own) { await sql.query('delete from clients where user_id = $1', [own.id]); await sql.query('delete from users where id = $1', [own.id]); }
  }
  check(got.every((g) => g.join() === '200,true') && await people() === before, `${got.length} addresses with _ % * and other signs: a new person each, never somebody else's account`, got);
  for (const [n, email] of ['x_y@gmail.com', 'x%y@gmail.com', 'x*y@gmail.com'].entries()) {
    const me = await account('client', email.toUpperCase(), { password: PASSWORD });
    const person = someone(email);
    const r = [(await browser().signIn(0, person)).status, (await held(browser(), me).signIn(0, person, undefined, { link: true })).status, (await browser().signIn(1, person)).user?.id === me];
    got[n] = r.join();
  }
  check(got.slice(0, 3).every((g) => g === '401,200,true'), 'stored with exactly these signs, it is found and opened by its owner', got.slice(0, 3));
  // Two of staff's searches by email.
  const ids = {};
  for (const email of ['look_up@gmail.com', 'lookxup@gmail.com']) {
    const me = await account('client', email);
    ids[email] = id();
    await sql.query("insert into sessions (id, client_id, status, scheduled_date, price, session_type) select $1, id, 'completed', '2026-02-10', 1500, 'individual' from clients where user_id = $2", [ids[email], me]);
    await sql.query("insert into audit_logs (user_email, user_role, action, resource, resource_id) values ($1, 'admin', 'RECORD_VIEWED', 'client', 'x')", [email]);
  }
  desk = desk || await account('staff', 'desk@company.example');
  const list = async (url) => (await held(browser(), desk, 'admin').call(0, 'GET', url)).text;
  const [some, all, log] = [await list('/api/admin/sessions/all?limit=50&search=look_up@gmail.com'), await list('/api/admin/sessions/all?limit=50&search=up@gmail.com'), await list('/api/leads/access-log?who=look_up')];
  check(some.includes(ids['look_up@gmail.com']) && !some.includes(ids['lookxup@gmail.com']) && all.includes(ids['lookxup@gmail.com']) && log.includes('look_up@') && !log.includes('lookxup@'), "staff's search of sessions and of the access record takes _ as a character too", [some.slice(0, 300), log.slice(0, 300)]);
}

/** Criterion 8: somebody made an account with my address before me. */
async function strangerFirst() {
  const therapist = await account('therapist', 'shown@company.example');
  let n = 10;
  for (const [way, signUp] of Object.entries(strangers)) {
    n += 1;
    const mine = someone(`victim_${n}@gmail.com`);
    const made = await signUp(mine.email, phoneNo(n), therapist);
    const theirs = await one('select id from users where email = $1', [mine.email]);
    if (!theirs) throw new Error(`no account by ${way}: ${made.text}`);
    const before = await people();
    const first = [await browser().signIn(0, mine), await browser().signIn(1, mine)].map((r) => r.status);
    const same = await people() === before;
    // Staff correct the address on the wrong account; the stranger keeps it, and gets nothing of mine.
    const moved = await byStaff(theirs.id, `stranger_${n}@firm.example`);
    const me = [await browser().signIn(0, mine), await browser().signIn(1, mine)];
    const { rows: left } = await sql.query('select u.id, u.email, c.email as typed, u.google_id from users u join clients c on c.user_id = u.id where u.id = $1', [theirs.id]);
    const again = way === 'a password' ? (await byPassword(`stranger_${n}@firm.example`)).id : (await byPhone(phoneNo(n))).id;
    check([200, 201].includes(made.status) && first.join() === '401,401' && same, `a stranger first, by ${way}: I am refused, and nothing in the account changes`, [made.text, first, same]);
    check(moved.status === 200 && me.every((r) => r.status === 200 && r.user.id === me[0].user.id && r.user.id !== theirs.id) && left[0].google_id === null && !JSON.stringify(left).includes(mine.email) && again === theirs.id,
      '  staff correct the address: my next sign-in is a new person\'s, twice; the stranger has their own account and nothing of mine', [moved.text, me.map((r) => r.text), left, again]);
    // The stranger, in their own account, tries to connect their Google, my address or both.
    const inside = held(browser(), theirs.id);
    const tries = [(await inside.signIn(0, mine, undefined, { link: true })).status, (await inside.signIn(0, someone(mine.email), undefined, { link: true })).status];
    check(tries.join() === '401,401', '  and cannot connect my address', tries);
  }
  // Staff changed an email just before: to my address, or away from it.
  const other = await account('client', 'other_person@gmail.com', { typed: 'other_person@gmail.com' });
  const mine = someone('just_before@gmail.com');
  await byStaff(other, mine.email);
  const refused = (await browser().signIn(0, mine)).status;
  await byStaff(other, 'other_person@gmail.com');
  const after = await browser().signIn(1, mine);
  check(refused === 401 && after.status === 200 && after.user.id !== other, 'staff gave the address to an account a moment ago: refused; took it away again: a new person', [refused, after.text]);
}

/** The stranger signs up, or connects, in the same moment as I press the button. */
async function sameMoment() {
  const therapist = await account('therapist', 'shown_too@company.example');
  let n = 0;
  for (const [way, prepare] of Object.entries(ready)) {
    const rounds = []; let mineFirst = 0;
    for (let k = 0; k < ROUNDS; k += 1) {
      n += 1;
      const mine = someone(`moment_${n}@gmail.com`);
      const b = browser();
      const got = await b.back(k % 2, mine);
      const signUp = await prepare(mine.email, phoneNo(20 + (n % 170)), therapist);
      // A sign-up first makes a password hash, a quarter of a second: Google is tried before, during and after it.
      const [me, them] = await Promise.all([sleep(100 + k * 8).then(() => b.exchange(1 - (k % 2), got)), signUp()]);
      const { rows: logins } = await sql.query('select u.id, u.google_id, u.password_hash is not null as typed, (select count(*)::int from clients c where c.user_id = u.id) as c from users u where google_mailbox(u.email) = google_mailbox($1)', [mine.email]);
      const [l] = logins;
      const won = me.status === 200;
      if (won) mineFirst += 1;
      const fine = logins.length === 1 && l.c === 1 && (won ? l.id === me.user.id && l.google_id === mine.sub && !l.typed && ![200, 201].includes(them.status) : me.status === 401 && l.google_id === null && l.typed);
      if (!fine) rounds.push([k, me.status, them.status, logins, them.text.slice(0, 200)]);
      await sql.query("delete from clients where phone_number = $1", [phoneNo(20 + (n % 170))]); // the number is free for a later round
    }
    check(!rounds.length, `${ROUNDS} rounds at the same moment as ${way}: one login each, mine or the stranger's, never both in one (mine ${mineFirst} times)`, rounds.slice(0, 5));
  }
  // Made certain, and in another spelling, where no unique rule helps: the login is made, but not yet saved.
  const late = someone('certain_one@gmail.com');
  const b = browser();
  const got = await b.back(0, late);
  await sql.query('begin');
  const theirs = (await one("select make_login('users', $1, true) as r", [{ email: 'Cert.ain_One@gmail.com', role: 'client' }])).r;
  const answer = b.exchange(1, got);
  let waits = 0;
  for (let i = 0; i < 100 && !waits; i += 1) { await sleep(50); waits = (await one("select count(*)::int as n from pg_locks where not granted and locktype = 'advisory'")).n; }
  await sql.query('commit');
  const mine = await answer;
  check(theirs.ok && waits > 0 && mine.status === 401 && (await one(HOLDS, [late.email])).logins === 1, 'the same mailbox in another spelling, signed up a moment before: Google waits, then is refused; one login', [theirs, waits, mine.text]);

  const bad = []; let connected = 0;
  for (let k = 0; k < ROUNDS; k += 1) {
    // Two clients whose logins have no address want to connect one and the same Google account; and its owner arrives as a new person.
    const both = [];
    await sql.query("delete from clients where first_name = 'Blank'; delete from users where email in ('', ' ')");
    for (const email of ['', ' ']) { const me = await account('client', email); await sql.query("update clients set first_name = 'Blank' where user_id = $1", [me]); both.push(me); }
    const person = someone(`one_id_${k}@gmail.com`);
    const all = [held(browser(), both[0]), held(browser(), both[1]), browser()];
    const backs = await Promise.all(all.map((b, i) => b.back(i % 2, person, undefined, i < 2 ? { link: true } : {})));
    const got = await Promise.all(all.map((b, i) => sleep((i < 2) === (k % 2 === 0) ? k % 10 : 0).then(() => b.exchange(i % 2, backs[i]))));
    const { rows: holders } = await sql.query('select id from users where google_id = $1', [person.sub]);
    const opened = got.filter((r) => r.status === 200).map((r) => r.user.id);
    if (got[0].status === 200 || got[1].status === 200) connected += 1;
    if (holders.length !== 1 || !opened.length || !opened.every((x) => x === holders[0].id) || got.some((r) => ![200, 401].includes(r.status))) bad.push([k, got.map((r) => r.status), holders.length]);
  }
  await sql.query("delete from clients where first_name = 'Blank'; delete from users where email in ('', ' ')");
  check(!bad.length, `${ROUNDS} rounds: two accounts and a new person want one Google id at once: it stands on one, and opens only that (connected ${connected} times)`, bad.slice(0, 5));
}

/** Criterion 9: a client row without a login, with an address that may be mistyped. Google opens none. */
async function pastContacts() {
  const mistyped = await contact('priya_s@gmail.com'); // typed for somebody else, who is priya_ss
  await sql.query("insert into sessions (id, client_id, status, scheduled_date, price, session_type) values ($1, $2, 'completed', '2026-01-05', 1500, 'individual')", [id(), mistyped]);
  await contact('family@gmail.com'); await contact('Fam.ily@googlemail.com');
  const before = await people();
  const got = [];
  for (const person of [someone('priya_s@gmail.com', { name: 'Test Contact' }), someone('PRIYA_S@gmail.com'), someone('family@gmail.com'), someone('f.amily@gmail.com'), someone('family@googlemail.com')]) for (const i of [0, 1]) got.push((await browser().signIn(i, person)).status);
  check(got.every((s) => s === 401) && await people() === before, 'a past contact, right or mistyped, alone or shared: Google opens none, twice; the rows are untouched', got);
  // Whoever owns the address goes on by the usual way, connects, and sees nothing of the contact.
  const owner = someone('priya_s@gmail.com');
  // The sign-up with a password refuses such an address, as before; a phone code does not.
  const typed = await strangers['a password'](owner.email);
  await strangers['a phone code'](owner.email, phoneNo(197));
  const usual = await byPhone(phoneNo(197));
  const linked = await usual.b.signIn(0, owner, undefined, { link: true });
  const seenThere = await usual.b.call(0, 'GET', '/api/clients/sessions?limit=50');
  const row = await one('select user_id, google_id from clients where id = $1', [mistyped]);
  check(typed.status === 400 && linked.status === 200 && (await browser().signIn(1, owner)).user?.id === usual.id && seenThere.status === 200 && (seenThere.json.data.sessions || []).length === 0 && row.user_id === null && row.google_id === null,
    'its owner signs up by phone and connects: their own account, without the contact\'s sessions', [linked.text, seenThere.text.slice(0, 200), row]);
}

async function oneTime() {
  const person = someone('one_time@gmail.com');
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
  for (let n = 0; n < ROUNDS; n += 1) {
    const person = someone(`new_person${n}@${n % 2 ? 'firm.example' : 'gmail.com'}`); // half of them with an address Google does not run
    const all = [browser(), browser(), browser(), browser()];
    const backs = await Promise.all(all.map((b, k) => b.back(k % 2, person)));
    const got = await Promise.all(all.map((b, k) => b.exchange(k % 2, backs[k])));
    const { u, c } = await one('select (select count(*)::int from users where google_id = $1 or lower(email) = $2) as u, (select count(*)::int from clients where google_id = $1) as c', [person.sub, person.email]);
    rounds.push([got.map((r) => r.status).join(), new Set(got.map((r) => r.user?.id)).size, u, c]);
  }
  check(rounds.every((r) => JSON.stringify(r) === '["200,200,200,200",1,1,1]'), `${ROUNDS} rounds: a new person on four devices at once over two processes: one login, one client row, all signed in`, rounds.filter((x) => JSON.stringify(x) !== '["200,200,200,200",1,1,1]').slice(0, 5));
}

async function refusals() {
  const staff = await account('staff', 'staff_r@firm.example');
  await account('therapist', 'therapist_r@firm.example');
  const client1 = await account('client', 'client_r@firm.example');
  const contactRow = await contact('contact_r@gmail.com');
  await account('client', 'login_r@firm.example', { typed: 'typed_r@gmail.com' });
  await account('client', 'twice_r@gmail.com'); await account('client', 'Twice_R@gmail.com');
  const offOne = await account('client', 'off_r@gmail.com', { active: false });
  const [off, onStaff, onTherapist, good] = ['off_r@gmail.com', 'any_r@gmail.com', 'any2_r@gmail.com', 'lena_r@company.example'].map((e) => someone(e));
  await sql.query('update users set google_id = $1 where id = $2', [off.sub, offOne]);
  await sql.query('update users set google_id = $1 where id = $2', [onStaff.sub, staff]);
  await sql.query("update psychologists set google_id = $1 where email = 'therapist_r@firm.example'", [onTherapist.sub]);
  const now = Math.floor(Date.now() / 1000);
  const all = {
    'another key': [good, { key: 'other' }], 'an unknown key': [good, { key: 'unknown' }], 'another client id': [good, { claims: { aud: settings.GOOGLE_CLIENT_ID } }], 'another issuer': [good, { claims: { iss: 'https://x.invalid' } }],
    expired: [good, { claims: { iat: now - 7200, exp: now - 3600 } }], 'another nonce': [good, { claims: { nonce: 'x' } }], 'an unconfirmed email': [good, { claims: { email_verified: false } }],
    'an account id that is a number': [good, { claims: { sub: Number(good.sub) } }], 'an account id in a list': [good, { claims: { sub: [good.sub] } }],
    'a client\'s address': [someone('client_r@firm.example')], 'a client\'s address, its company named': [someone('client_r@firm.example', { hd: 'firm.example' })], 'staff\'s address': [someone('staff_r@firm.example')], 'a therapist\'s address': [someone('therapist_r@firm.example')],
    'a past contact\'s': [someone('contact_r@gmail.com')], 'one on a client row': [someone('typed_r@gmail.com')], 'one on two logins': [someone('twice_r@gmail.com')],
    'a switched-off login, connected': [off], 'a stored id of staff': [onStaff], 'a stored id of a therapist': [onTherapist],
  };
  const before = await people();
  const answers = {};
  for (const [name, [person, wrong]] of Object.entries(all)) answers[name] = await browser().signIn(0, person, wrong);
  const theirs = await browser().back(0, good);
  answers['a state from another browser'] = await browser().exchange(1, theirs);
  answers['a Google ID token alone'] = await browser().exchange(1, { idToken: google.idToken(good) });
  answers['a Supabase token'] = await browser().exchange(1, { idToken: jwt.sign({ iss: `${NOWHERE}/auth/v1`, sub: staff, role: 'authenticated', amr: [{ method: 'oauth' }] }, secret()) });
  const left = held(browser(), client1);
  const gone = await left.back(0, good, undefined, { link: true });
  left.jar.delete('koott_session');
  answers['connecting, signed out meanwhile'] = await left.exchange(1, gone);
  answers['connecting another address'] = await held(browser(), client1).signIn(0, good, undefined, { link: true });
  const looks = new Map();
  Object.entries(answers).forEach(([name, r]) => { const k = seen(r); looks.set(k, [...(looks.get(k) || []), name]); });
  check(looks.size === 1 && answers.expired.status === 401 && !answers.expired.headers.getSetCookie().length, `${Object.keys(answers).length} refusals: one status, body and set of headers, no cookie`, [[...looks.values()], [...looks.keys()].map((k) => k.slice(-900))]);
  check(await people() === before, 'and no account is new or changed');
  await sleep(800);
  const { rows: audit } = await sql.query("select details->>'reason' as reason, user_email, array_agg(distinct resource_id::text) as ids, bool_or(details ? 'accounts') as several from audit_logs where action = 'LOGIN_FAILED' group by 1, 2 order by 1");
  const at = (reason) => audit.find((x) => x.reason === reason);
  const missing = ['google-id-token', 'nonce', 'no-subject', 'email-unverified', 'switched-off', 'state-of-another-browser', 'token-instead-of-code', 'email-has-a-login', 'email-of-a-past-contact', 'email-on-a-client-row',
    'email-on-several-accounts', 'staff-use-their-password', 'link-another-email', 'link-not-this-session'].filter((x) => !at(x));
  check(!missing.length && audit.every((x) => x.user_email === null) && at('email-of-a-past-contact').ids.includes(contactRow) && at('email-has-a-login').ids.includes(client1) && at('email-on-several-accounts').several,
    'the reasons stand in the audit entries with the account ids, without an email', [missing, audit.filter((x) => x.user_email !== null || /contact|several/.test(x.reason))]);
}

async function linking() {
  const dev = someone('link@firm.example');
  const me = await account('client', 'Link@Firm.example');
  const staff = await account('staff', 'link_staff@firm.example');
  const therapist = await account('therapist', 'link_therapist@firm.example');
  const other = await account('client', 'link_other@firm.example');
  const before = await people();
  const connect = (who, role, person = dev) => held(browser(), who, role).signIn(0, person, undefined, { link: true }).then((r) => r.status);
  const got = [(await browser().signIn(0, dev, undefined, { link: true })).status, await connect(staff, 'admin'), await connect(therapist, 'psychologist'), await connect(staff, 'admin', someone('link_staff@firm.example')), await connect(therapist, 'psychologist', someone('link_therapist@firm.example')), await connect(other)];
  const b = held(browser(), me);
  const swapped = await b.back(0, dev, undefined, { link: true });
  held(b, other);
  got.push((await b.exchange(1, swapped)).status);
  check(got.every((s) => s === 401) && await people() === before, "a link without a session, by staff, by a therapist, also for their own address, by another client, and with another person's session: refused, nothing changed", got);
  const nobodys = await connect(me, 'client', someone('link_nobodys@gmail.com'));
  check(nobodys === 401 && await people() === before, 'an address nobody has, but not her own: refused', nobodys);
  const linked = await held(browser(), me).signIn(0, dev, undefined, { link: true });
  const alone = await browser().signIn(1, dev);
  check(linked.status === 200 && alone.status === 200 && linked.user.id === me && alone.user.id === me, 'the client links from inside the account; then Google alone signs in', [linked.text, alone.text]);
  const second = [await connect(me, 'client', someone('link@firm.example')), await connect(other, 'client', dev)];
  check(second.join() === '401,401' && (await idOf(me)).login === dev.sub, 'a second Google account on it, or this one on another account: refused', second);
  // A therapist has the address too; the login is switched off meanwhile; the stored address has blanks nobody sees.
  const both = await account('client', 'link_both@gmail.com');
  await account('therapist', 'Link_B.oth@gmail.com');
  const off = await account('client', 'link_off@gmail.com', { active: false });
  const why = async (who, email) => (await one('select google_connect($1, $2, $3, true, now()) as r', [who, someone(email).sub, email])).r.reason;
  const no = [await why(both, 'link_both@gmail.com'), await why(off, 'link_off@gmail.com'), await connect(both, 'client', someone('link_both@gmail.com')), await connect(off, 'client', someone('link_off@gmail.com')), (await idOf(both)).login, (await idOf(off)).login];
  check(no.join() === 'link-email-on-another-account,switched-off,401,401,,', "a client whose address a therapist has too, and one whose login is switched off: refused, and no Google id is stored", no);
  for (const [n, blank] of ['\u00a0', '\u200b', '\ufeff'].entries()) {
    const who = await account('client', `${blank}link_blank${n}@gmail.com${blank}`);
    const p = someone(`link_blank${n}@gmail.com`);
    const r = [(await browser().signIn(0, p)).status, await connect(who, 'client', p), (await browser().signIn(1, p)).user?.id === who];
    check(r.join() === '401,200,true', `stored with a blank nobody sees (${blank.codePointAt(0).toString(16)}): no second account; the client connects and gets in`, r);
  }
  // Sessions ended after the start, in the database only: this koott-b process has not heard of it.
  const ended = held(browser(), other);
  const back = await ended.back(0, someone('link_other@firm.example'), undefined, { link: true });
  // koott-b's own clock, as utils/tokenRevocation writes it: a container's clock may be behind this Mac's.
  await sql.query('insert into revoked_users (user_id, created_at) values ($1, $2)', [other, new Date()]);
  check((await ended.exchange(1, back)).status === 401 && (await idOf(other)).login === null, 'her sign-ins ended while she was at Google: refused', await idOf(other));
}

/** Staff give an account another email, in the middle of a connection and after one. */
async function emailChangedMeanwhile() {
  const change = (who, email, table = 'users') => one('select change_account_email($1, $2, $3, $4, $5) as r', [table, who, email, ['client', 'admin', 'operations', 'psychologist'], new Date()]).then((x) => x.r);
  // Made certain: the connection waits while the change is not yet saved.
  const me = await account('client', 'tara_m@gmail.com', { typed: 'tara_m@gmail.com' });
  const person = someone('tara_m@gmail.com');
  const b = held(browser(), me);
  const back = await b.back(0, person, undefined, { link: true });
  await sql.query('begin');
  const changed = await change(me, 'tara_new@firm.example');
  const answer = b.exchange(1, back);
  let waits = 0;
  for (let n = 0; n < 100 && !waits; n += 1) { await sleep(50); waits = (await one("select count(*)::int as n from pg_locks where not granted and locktype = 'advisory'")).n; }
  await sql.query('commit');
  const r = await answer;
  const later = await browser().signIn(0, person);
  check(waits > 0 && changed.ok && r.status === 401 && (await idOf(me)).login === null && later.status === 200 && later.user.id !== me, 'staff change the email in the middle of a connection: it waits, then is refused; the old mailbox is a new person', [waits, r.text, later.text]);

  const bad = []; let won = 0;
  for (let k = 0; k < ROUNDS; k += 1) {
    const who = await account('client', `turn_${k}@gmail.com`, { typed: `turn_${k}@gmail.com` });
    const p = someone(`turn_${k}@gmail.com`);
    const c = held(browser(), who);
    const at = await c.back(k % 2, p, undefined, { link: true });
    const [x] = await Promise.all([sleep(k % 10 * 3).then(() => c.exchange(1 - (k % 2), at)), sleep(k % 5 * 3).then(() => byStaff(who, `turned_${k}@firm.example`))]);
    if (x.status === 200) won += 1;
    const end = await one('select u.google_id, u.email, c.google_id as cg, c.email as typed from users u join clients c on c.user_id = u.id where u.id = $1', [who]);
    const after = await browser().signIn(0, p);
    const open = x.status === 200 ? (await c.profile(0)).status : 401;
    if (end.google_id || end.cg || end.email !== `turned_${k}@firm.example` || end.typed !== end.email || after.status !== 200 || after.user.id === who || open !== 401) bad.push([k, x.status, end, after.status, open]);
  }
  check(!bad.length, `${ROUNDS} rounds: a connection and staff's change at once: no Google id is left, the session is over, and the old mailbox opens nothing of the account (connected first ${won} times)`, bad.slice(0, 4));

  // An id the old system could have left on a client row, relinked while staff change the email.
  const raced = [];
  for (let k = 0; k < 10; k += 1) {
    const who = await account('client', `after_${k}@gmail.com`);
    const p = someone(`after_${k}@gmail.com`);
    const first = await held(browser(), who).signIn(0, p, undefined, { link: true });
    const alone = await browser().signIn(1, p);
    await byStaff(who, `after_new_${k}@gmail.com`);
    const old = await browser().signIn(0, p);
    const owner = await browser().signIn(1, someone(`after_new_${k}@gmail.com`));
    raced.push([first.status, alone.user?.id === who, old.user?.id !== who, owner.status].join());
  }
  check(raced.every((x) => x === '200,true,true,401'), 'a connected client whose email staff change: the old Google account opens it no more, and the new address opens nothing by itself', raced);
}

/** What a new email from staff does to the address on client rows: it follows only the login's own old one. */
async function emailOnClientRows() {
  const typed = async (who) => (await sql.query('select email from clients where user_id = $1 order by email nulls first', [who])).rows.map((r) => r.email);
  const got = {};
  for (const [name, old, onRow, expected] of [
    ['the same mistake on both', 'mis_take@gmail.com', 'mis_take@gmail.com', 'right_0@gmail.com'],
    ['the same in another spelling', 'mis_take1@gmail.com', ' Mis_Ta.ke1@Gmail.com', 'right_1@gmail.com'],
    ["another address of the client's own", 'rows_login@gmail.com', ' Her.Own@Firm.example ', ' Her.Own@Firm.example '],
    ['none', 'rows_none@gmail.com', null, null],
    ['an empty one', 'rows_empty@gmail.com', '', ''],
    ['a blank one, and the login has none', '', ' ', ' '],
  ]) {
    const n = Object.keys(got).length;
    const who = await account('client', old, { typed: onRow });
    const near = await contact(old || 'nobody_near@gmail.com'); // a past contact with the old address is somebody the team looks at
    const r = await byStaff(who, `right_${n}@gmail.com`);
    const end = [r.status, (await one('select email from users where id = $1', [who])).email, await typed(who), (await one('select email from clients where id = $1', [near])).email];
    got[name] = JSON.stringify(end) === JSON.stringify([200, `right_${n}@gmail.com`, [expected], old || 'nobody_near@gmail.com']) || end;
  }
  check(Object.values(got).every((g) => g === true), `staff give a new email; on the client row it follows only the login's own old address (${Object.keys(got).join('; ')})`, got);

  // Two client rows on one login: production's structure has a rule against it, an empty one may not.
  const two = await account('client', 'rows_two@gmail.com', { typed: 'rows_two@gmail.com' });
  const second = await sql.query("insert into clients (id, user_id, email, first_name, last_name, phone_number) values ($1,$2,'second_own@firm.example','Test','Second','+910000000000')", [id(), two]).then(() => true, (e) => e.code);
  await byStaff(two, 'rows_two_new@gmail.com');
  const left = await typed(two);
  check(second === true ? left.join() === 'rows_two_new@gmail.com,second_own@firm.example' : second === '23505' && left.join() === 'rows_two_new@gmail.com', `two client rows on one login: ${second === true ? 'each is looked at by itself' : 'the structure refuses a second one'}`, [second, left]);

  // A therapist, and a client login with the same address: the therapist's change is not the client's.
  const t = await account('therapist', 'rows_ther@company.example');
  const c = await account('client', 'rows_ther@company.example', { typed: 'rows_ther@company.example' });
  const moved = (await one("select change_account_email('psychologists', $1, 'rows_ther_new@company.example', '{client,psychologist}', $2) as r", [t, new Date()])).r;
  const end = [moved.ok, (await one('select email from psychologists where id = $1', [t])).email, (await one('select email from users where id = $1', [c])).email, ...(await typed(c))];
  check(end.join() === 'true,rows_ther_new@company.example,rows_ther@company.example,rows_ther@company.example', "a therapist's new email changes no client's login and no client row", end);
}

/** 15,000 client rows: the search by address uses its index, for each table. */
async function manyClients() {
  await sql.query("insert into clients (id, email, first_name, last_name, phone_number) select gen_random_uuid(), 'Contact.' || n || '@gmail.com', 'Test', 'Many', '+910000000000' from generate_series(1, 15000) n");
  await sql.query("insert into users (id, email, role) select gen_random_uuid(), 'many.' || n || '@firm.example', 'client' from generate_series(1, 5000) n");
  await sql.query('analyze clients; analyze users; analyze psychologists');
  const plans = {};
  for (const t of ['clients', 'users']) {
    const { rows: plan } = await sql.query(`explain (analyze, buffers) select id from ${t} where google_mailbox(email) = google_mailbox('contact7777@gmail.com')`);
    plans[t] = plan.map((x) => x['QUERY PLAN']).join('\n');
  }
  check(plans.clients.includes('clients_google_mailbox_idx') && plans.users.includes('users_google_mailbox_idx') && !/Seq Scan/.test(plans.clients + plans.users), 'with 15,000 client rows and 5,000 logins the search uses its indexes', plans);
  console.log(`     ${plans.clients.split('\n').filter((l) => /Scan|Execution/.test(l)).map((l) => l.trim()).join('; ')}`);
  const from = process.hrtime.bigint();
  for (let n = 0; n < 200; n += 1) await sql.query('select * from google_address_held($1)', [`contact.${n}@gmail.com`]);
  const ms = Number(process.hrtime.bigint() - from) / 1e6 / 200;
  const found = await browser().signIn(0, someone('contact.7777@gmail.com'));
  check(ms < 20 && found.status === 401, `who holds an address: ${ms.toFixed(2)} ms each; a contact among them is refused`, [ms, found.status]);
}

/** The refusals that depend on who has the address take about the same time. */
async function times() {
  const off = await account('client', 'time_off@gmail.com', { active: false });
  await account('client', 'time_login@gmail.com');
  await account('therapist', 'time_therapist@gmail.com');
  await account('staff', 'time_staff@gmail.com');
  await contact('time_contact@gmail.com');
  await account('client', 'time_other@firm.example', { typed: 'time_typed@gmail.com' });
  await account('client', 'time_two@gmail.com'); await account('client', 'Time_Two@gmail.com');
  const kinds = { 'a client\'s': 'time_login@gmail.com', 'a therapist\'s': 'time_therapist@gmail.com', 'staff\'s': 'time_staff@gmail.com', 'a past contact\'s': 'time_contact@gmail.com', 'on a client row': 'time_typed@gmail.com', 'on two logins': 'time_two@gmail.com' };
  const linkOff = someone('time_off@gmail.com');
  await sql.query('update users set google_id = $1 where id = $2', [linkOff.sub, off]);
  const took = Object.fromEntries(Object.keys(kinds).map((k) => [k, []]));
  took['connected, switched off'] = [];
  for (let n = -5; n < 80; n += 1) {
    for (const k of Object.keys(took).sort(() => Math.random() - 0.5)) {
      const b = browser();
      const got = await b.back(0, k in kinds ? someone(kinds[k]) : linkOff);
      const from = process.hrtime.bigint();
      const r = await b.exchange(0, got);
      if (n >= 0) took[k].push(Number(process.hrtime.bigint() - from) / 1e6);
      if (r.status !== 401) check(false, `${k} answered ${r.status}`);
    }
  }
  const at = (list, q) => [...list].sort((a, b) => a - b)[Math.floor(list.length * q)];
  Object.entries(took).forEach(([k, l]) => console.log(`     ${k.padEnd(26)} median ${at(l, 0.5).toFixed(1)} ms, p10 ${at(l, 0.1).toFixed(1)}, p90 ${at(l, 0.9).toFixed(1)}`));
  const medians = Object.keys(kinds).map((k) => at(took[k], 0.5));
  const widest = Math.max(...medians) - Math.min(...medians);
  check(widest < 5, `an address somebody has: the medians are within ${widest.toFixed(1)} ms of each other, whoever it is`);
}

/** Criterion 6: what was linked or made here goes back into production's structure. */
async function backToOld() {
  if (supabase) return;
  const made = someone('goes_back@gmail.com');
  const fresh = await browser().signIn(0, made);
  const linkedId = await account('client', 'goes_back_too@gmail.com', { password: PASSWORD, phone: phoneNo(195) });
  const linked = someone('goes_back_too@gmail.com');
  await held(browser(), linkedId).signIn(0, linked, undefined, { link: true });
  await strangers['a phone code']('goes_back_phone@gmail.com', phoneNo(196));
  const lines = [];
  const url = (name, user, password) => `postgresql://${user}:${password}@127.0.0.1:${STACK.dbPort}/${name}`;
  const created = await bootstrap.run({ env: { KOOTT_ENV: 'local', ADMIN_DATABASE_URL: db.ADMIN_DATABASE_URL, DB_NAME: 'old', DB_OWNER_PASSWORD: db.DB_OWNER_PASSWORD, DB_AUTHENTICATOR_PASSWORD: db.DB_AUTHENTICATOR_PASSWORD }, out: (l) => lines.push(l) });
  const built = await rebuild.run({ argv: [], env: { KOOTT_ENV: 'local', DATABASE_URL: url('old', 'koott_owner', db.DB_OWNER_PASSWORD) }, out: (l) => lines.push(l) });
  const old = new Client({ connectionString: url('old', 'koott_owner', db.DB_OWNER_PASSWORD) });
  old.on('error', () => {});
  await old.connect();
  try {
    const counts = {};
    for (const t of ['users', 'psychologists', 'clients']) { // every rule of the old structure stays on
      const names = loadProduction().tables.find((x) => x.name === t).columns.map((c) => readColumn(c).name);
      const { rows: all } = await sql.query(`select ${names.map((n) => `"${n}"::text`).join()} from ${t}`);
      for (const row of all) await old.query(`insert into ${t} (${names.map((n) => `"${n}"`).join()}) values (${names.map((_, i) => `$${i + 1}`).join()})`, names.map((n) => row[n]));
      const back = await old.query(`select ${names.map((n) => `"${n}"::text`).join()} from ${t} order by id`);
      const here = await sql.query(`select ${names.map((n) => `"${n}"::text`).join()} from ${t} order by id`);
      counts[t] = [all.length, JSON.stringify(back.rows) === JSON.stringify(here.rows)];
    }
    check(created === 0 && built === 0 && Object.values(counts).every(([n, same]) => n > 0 && same), `production's structure takes every login, therapist and client back, value for value (${Object.entries(counts).map(([t, [n]]) => `${n} ${t}`).join(', ')})`, [counts, lines]);
    const login = async (email) => (await old.query('select u.*, c.phone_number as phone, c.google_id as cg from users u join clients c on c.user_id = u.id where u.email = $1', [email])).rows[0];
    const [a, b, c] = [await login('goes_back@gmail.com'), await login('goes_back_too@gmail.com'), await login('goes_back_phone@gmail.com')];
    check(fresh.status === 200 && a.id === fresh.user.id && a.google_id === made.sub && a.cg === made.sub && a.password_hash === null
      && b.id === linkedId && b.google_id === linked.sub && bcrypt.compareSync(PASSWORD, b.password_hash) && b.phone === phoneNo(195) && c.phone === phoneNo(196) && c.google_id === null,
    'there each is found by the email, the password fits, the phone number is on the same client, and the Google id is the one the old system reads', [a?.id, b?.id, c?.phone]);
  } finally { await old.end(); }
}

/** Criterion 7: the count, on production's own structure with rows whose numbers are known. */
async function countFile() {
  const text = fs.readFileSync(path.join(ROOT, 'scripts', 'google-accounts-count.sql'), 'utf8');
  const before = await people();
  await sql.query('begin transaction read only');
  try {
    const { rows: got } = await sql.query(text);
    check(got.length > 25 && got.every((x) => Object.keys(x).join() === 'what,how_many,first_google_sign_in' && Number(x.how_many) >= 0 && x.first_google_sign_in), `the count runs in a read-only transaction on this database too (${got.length} lines)`, got);
  } finally { await sql.query('rollback'); }
  check(await people() === before, 'and changes nothing');
  if (supabase) return;
  const url = (user, password) => `postgresql://${user}:${password}@127.0.0.1:${STACK.dbPort}/worked`;
  await bootstrap.run({ env: { KOOTT_ENV: 'local', ADMIN_DATABASE_URL: db.ADMIN_DATABASE_URL, DB_NAME: 'worked', DB_OWNER_PASSWORD: db.DB_OWNER_PASSWORD, DB_AUTHENTICATOR_PASSWORD: db.DB_AUTHENTICATOR_PASSWORD }, out: () => {} });
  const built = await rebuild.run({ argv: [], env: { KOOTT_ENV: 'local', DATABASE_URL: url('koott_owner', db.DB_OWNER_PASSWORD) }, out: () => {} });
  const c = new Client({ connectionString: url('koott_owner', db.DB_OWNER_PASSWORD) });
  c.on('error', () => {});
  await c.connect();
  try {
    const user = async (email, role = 'client', gid = null) => { const me = id(); await c.query('insert into users (id, email, role, google_id) values ($1,$2,$3,$4)', [me, email, role, gid]); return me; };
    const row = (email, who = null, gid = null) => c.query('insert into clients (id, user_id, email, google_id) values ($1,$2,$3,$4)', [id(), who, email, gid]);
    const doctor = (email) => c.query('insert into psychologists (id, email) values ($1,$2)', [id(), email]);
    await row(null, await user('meera@gmail.com', 'client', 'g-1'), 'g-1'); // connected
    await row(' ARUN.K@gmail.com', await user('Arun.K@Gmail.com')); // capitals in the login; a blank and capitals on her row, the same mailbox
    await row(null, await user('dev@example.com')); // not gmail
    await row('nila@gmail.com', await user('nila@own.example')); // not gmail; another address on the client row
    await user('capitals@gmail.com'); await user('Capitals@gmail.com'); // two logins, one with capitals
    await user('do.ts@gmail.com'); await user('dots@gmail.com'); // two logins, written differently
    await user(''); // no email
    await user('lena@company.example', 'admin'); await user('Sana@gmail.com', 'admin'); // staff
    await user('anu@gmail.com', 'psychologist'); await doctor('anu@gmail.com'); // a therapist with a login of that kind
    await doctor('Biju@gmail.com'); await user('biju@gmail.com'); // therapist and client
    await doctor('vinod@firm.example');
    await row('ravi@gmail.com'); // the only record
    await row('two@gmail.com'); await row('Two@gmail.com '); // two records
    await row('dev@example.com'); // a contact with Dev's address
    await row(null); // a contact without an address
    const expected = { 10: 10, 11: 2, 12: 3, 13: 5, 20: 1, 21: 1, 22: 0, 30: 2, 31: 1, 32: 1, 33: 2, 40: 2, 41: 1, 42: 1, 43: 1, 50: 1, 51: 1, 52: 1, 53: 1, 54: 1, 60: 1, 61: 0, 70: 2, 71: 1, 72: 1, 80: 4 };
    await c.query('begin transaction read only');
    const { rows: got } = await c.query(text.replace('select what, how_many, first_google_sign_in from counts', 'select place, what, how_many, first_google_sign_in from counts'));
    await c.query('rollback');
    const off = got.filter((x) => Number(x.how_many) !== expected[x.place]).map((x) => [x.place, x.what, x.how_many, expected[x.place]]);
    got.forEach((x) => console.log(`     ${String(x.how_many).padStart(3)}  ${x.what}: ${x.first_google_sign_in}`));
    check(built === 0 && got.length === Object.keys(expected).length && !off.length, `the count on production's structure: all ${got.length} numbers are the worked ones`, off);
    check(!got.some((x) => /gmail\.com$|example/.test(`${x.what} ${x.first_google_sign_in}`.replace(/not gmail\.com/g, ''))), 'and no address stands in the answer');
  } finally { await c.end(); }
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

const removeDatabase = () => (supabase ? supabaseCopy.remove(SUPA) : stack.remove(STACK, { stdio: 'ignore' }));

async function main(which = 'plain', only = '') {
  supabase = which === 'supabase';
  const parts = { shapes, wildcards, strangerFirst, sameMoment, pastContacts, oneTime, newPeople, refusals, linking, emailChangedMeanwhile, emailOnClientRows, office, otherWays, manyClients, times, backToOld, countFile };
  const names = only ? only.split(',') : Object.keys(parts);
  if (!['plain', 'supabase'].includes(which) || names.some((n) => !parts[n])) { console.error(`Usage: node deploy/local-aws/googleFlow.js [plain | supabase] [${Object.keys(parts).join(' | ')}]`); return 1; }
  const started = Date.now();
  let stand;
  try {
    if (supabase) {
      supabaseCopy.remove(SUPA); // what a stopped run left
      db = await supabaseCopy.start(SUPA);
      const lines = [];
      if (await migrate({ argv: [], connectionString: db.DATABASE_URL, out: (l) => lines.push(l) })) throw new Error(lines.slice(-3).join(' '));
    } else db = stack.start(STACK, { stdio: 'ignore' });
    settings = {
      PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: os.tmpdir(), TZ: 'UTC',
      NODE_ENV: 'production', KOOTT_ENV: 'local', LOG_LEVEL: 'info', LIVE_JOBS: 'off',
      DATABASE_URL: db.DATABASE_URL, DATABASE_API_URL: db.DATABASE_API_URL, DATABASE_API_KEY: db.DATABASE_API_KEY,
      STORAGE_URL: NOWHERE, STORAGE_KEY: secret(), AUTH_URL: NOWHERE, AUTH_KEY: secret(),
      JWT_SECRET: secret(), FRONTEND_URL: SITE, ALLOWED_ORIGINS: SITE, LISTING_WEBHOOK_SECRET: db.LISTING_WEBHOOK_SECRET || secret(),
      GOOGLE_SIGN_IN: 'direct', GOOGLE_SIGN_IN_CLIENT_ID: client.clientId, GOOGLE_SIGN_IN_CLIENT_SECRET: client.clientSecret, GOOGLE_SIGN_IN_RETURN_URLS: PAGE,
      GOOGLE_CLIENT_ID: 'calendars.apps.example.invalid', GOOGLE_CLIENT_SECRET: secret(),
      RAZORPAY_TEST_KEY_ID: 'rzp_test_none', RAZORPAY_TEST_KEY_SECRET: secret(), RAZORPAY_TEST_WEBHOOK_SECRET: secret(),
      EMAILS_OFF: 'on', EMAIL_USER: 'koott@example.invalid', EMAIL_PASSWORD: 'none', PHONE_OTP_TEST_NUMBERS: Array.from({ length: 200 }, (_, n) => phoneNo(n)).join(),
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
    for (const name of names) {
      const from = Date.now();
      console.log(`   ${name}`);
      await parts[name]();
      console.log(`     ${Math.round((Date.now() - from) / 1000)} s`);
    }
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
    removeDatabase();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log(`${passed} passed, ${failed} failed in ${Math.round((Date.now() - started) / 1000)} s`);
  return failed ? 1 : 0;
}

if (require.main === module) {
  ['SIGINT', 'SIGTERM'].forEach((s) => process.on(s, () => {
    running.forEach((p) => p.child.kill('SIGKILL'));
    removeDatabase();
    process.exit(1);
  }));
  main(process.argv[2], process.argv[3]).then((code) => process.exit(code));
}
