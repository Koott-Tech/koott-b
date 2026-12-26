#!/usr/bin/env node
/**
 * Can staff enter plans on the quiet new system, days before the switch, while the copy from the old
 * database runs (story 2.1)? Two Postgres servers with made-up rows (copyPair.js), the copy HEALTHY and
 * bookings arriving on the old side all the time, koott-b's real API on the new side with the jobs off.
 *
 *   node deploy/local-aws/plansDuringCopy.js      about a minute
 *
 * An admin who came by the copy signs in, adds and changes plans, and signs out; a client tries to buy one.
 * For every step it prints the answer, what koott-b logged, and the rows that came. Mail, Razorpay, Google,
 * Supabase's sign-in and koott-f are stand-ins that count; WhatsApp, Meta and everybody else are refused and
 * counted (flowGuard.cjs). KOOTT_ENV is `local` here, not `production`, which would refuse these addresses.
 * Exit 0 when all pass.
 */
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const bcrypt = require('bcryptjs');
const pairs = require('./copyPair');
const standIns = require('./flowStandIns');
const { more, idOf, SMALL } = require('./madeUpProduction');
const { processes, koottSettings } = require('./bookingFlow');
const { TEST_PHONES } = require('./flowSteps');
const { ownRun } = require('./ownRun');
const { TABLES } = require('../../scripts/database-copy/sides');

const { until, sleep } = pairs;
const run = ownRun('koott-plans-copy', { ports: { old: 55911, fresh: 55912, rest: 55913, api: 55914, outside: 55915, nearby: 55916, tap: 55917, mail: 55918, auth: 55919, site: 55920 } });
run.atEnd(() => pairs.remove(run.name));
const { ports } = run;
const SITE = `http://localhost:${ports.site}`;
const REFUSED = /old system still leads/;

let failed = 0;
let passed = 0;
function check(ok, what, detail) {
  if (ok) passed += 1; else failed += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${!ok && detail !== undefined ? `\n       ${JSON.stringify(detail).slice(0, 2000)}` : ''}`);
  return ok;
}
const secret = () => crypto.randomBytes(18).toString('hex');
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

async function main() {
  const pair = await pairs.start({ name: run.name, ports: { old: ports.old, fresh: ports.fresh }, rest: ports.rest });
  const { old, fresh } = pair;
  const one = async (client, sql, params) => (await client.query(sql, params)).rows[0];
  let koott; let outside; let mail; let auth; let booking = true; let booked = 0; let loop;
  try {
    // ── The old side: people with a password as the old system stores it ────────────────────
    const word = { admin: `${secret()}Aa1!`, next: `${secret()}Aa1!`, client: `${secret()}Aa1!` };
    const [admin, listed, client, phoned] = [60, 63, 5, 6].map((n) => ({ id: idOf('users', n), email: `user${n}@example.invalid` }));
    await more(old, 'users', 63, 63);
    word.listed = `example:${listed.email}`;
    const store = async (who, password) => old.query('update public.users set password_hash = $1, is_active = true where id = $2', [await bcrypt.hash(password, 10), who.id]);
    await store(admin, word.admin);
    await store(listed, word.listed);
    await store(client, word.client);
    await old.query('update public.clients set phone_number = $1 where user_id = $2', [TEST_PHONES[0], phoned.id]);

    await pair.giveRights();
    const start = await pair.copy(['start']);
    if (start.code) throw new Error(start.text);
    const healthy = () => until('a healthy copy', async () => (await pair.copy(['status'])).code === 0, 60000, 500);
    await healthy();
    const gate = await one(fresh, "select count(*)::int as n from pg_trigger where tgname = 'copy_refuses_writes' and tgenabled = 'O'");
    check(gate.n === TABLES.length, `the copy is HEALTHY and ${gate.n} tables refuse every write that is not its own`);
    loop = (async () => { for (let n = 700001; booking; n += 1) { await more(old, 'sessions', n, n); booked += 1; await sleep(300); } })();
    loop.catch(() => {});

    // ── koott-b on the new side ─────────────────────────────────────────────────────────────
    outside = await standIns.start({ dir: run.folder, ports, databaseApi: pair.api.url });
    mail = await standIns.mailServer(ports.mail, outside.cert);
    mail.mode('ok');
    let googleIs = null;
    auth = http.createServer((req, res) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(googleIs)));
    await new Promise((r) => { auth.listen(ports.auth, '127.0.0.1', r); });
    const made = { storage: secret(), auth: secret(), jwt: secret(), listing: secret(), revalidate: secret(), google: secret(), code: '482915' };
    const db = { DATABASE_URL: pair.env.DATABASE_URL, DATABASE_API_URL: pair.api.url, DATABASE_API_KEY: pair.api.key };
    const open = [ports.fresh, ports.rest, ports.api, ports.outside, ports.nearby, ports.mail, ports.auth];
    const settings = {
      ...koottSettings({ db, razorpay: outside.razorpay, certFile: outside.certFile, ports, guardPorts: open, made }),
      AUTH_URL: `http://127.0.0.1:${ports.auth}`, KNOWN_PASSWORD_RULES: '["example:{email}"]', ERROR_TRACKING: 'on',
      EMAILS_OFF: 'off', SMTP_HOST: '127.0.0.1', SMTP_PORT: String(ports.mail), SMTP_SECURE: 'on',
      INTERAKT_API_KEY: secret(), META_PIXEL_ID: '1234567890', META_CAPI_ACCESS_TOKEN: secret(),
    };
    const guardLog = path.join(run.folder, 'outside.log');
    koott = processes({ settings, ports: open, dir: run.folder, guardLog, name: 'plans' });
    let api = await koott.api(ports.api);
    await api.ready;

    const tables = (await fresh.query("select relname::text as t from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r' and relname <> all($1) order by 1", [TABLES])).rows.map((r) => r.t);
    const counts = async () => { const out = {}; for (const t of tables) out[t] = Number((await one(fresh, `select count(*) as n from public."${t}"`)).n); return out; };
    const attempts = () => (fs.existsSync(guardLog) ? fs.readFileSync(guardLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l).what) : []);

    /** One person's browser: keeps the cookie, and says what each step did. */
    const browser = () => {
      const b = { cookie: null };
      b.ask = async (what, method, target, body) => {
        const [text, before, calls, mails, tries] = [api.text.length, await counts(), outside.calls.length, mail.mails.length, attempts().length];
        const res = await fetch(`http://127.0.0.1:${ports.api}${target}`, { method, body: body && JSON.stringify(body), signal: AbortSignal.timeout(20000), headers: { origin: SITE, ...(b.cookie && { cookie: b.cookie }), ...(body && { 'content-type': 'application/json' }) } });
        const answer = { status: res.status, body: await res.json().catch(() => null), set: res.headers.getSetCookie().find((c) => c.startsWith('koott_session=')) };
        if (answer.set) b.cookie = answer.set.split(';')[0];
        await sleep(500); // what koott-b does after its answer
        answer.log = api.text.slice(text);
        answer.refused = [...new Set([...answer.log.matchAll(/old system still leads: (\w+)/g)].map((m) => m[1]))];
        const now = await counts();
        answer.rows = Object.fromEntries(tables.filter((t) => now[t] !== before[t]).map((t) => [t, now[t] - before[t]]));
        answer.calls = outside.calls.slice(calls).map((c) => c.split(' ').slice(0, 3).join(' '));
        answer.mails = mail.mails.length - mails;
        answer.outside = attempts().slice(tries);
        console.log(`---- ${what}: ${answer.status} ${JSON.stringify(answer.body?.message || answer.body?.error || '').slice(0, 170)}`);
        console.log(`       rows ${JSON.stringify(answer.rows)}; refused, in the log: ${answer.refused.join(', ') || 'none'} (${answer.log.split('\n').filter(Boolean).length} lines, ${(answer.log.match(/25006/g) || []).length} times code 25006, ${(answer.log.match(/CRITICAL/g) || []).length} CRITICAL); calls ${JSON.stringify(answer.calls)}, mails ${answer.mails}, elsewhere ${JSON.stringify(answer.outside)}`);
        return answer;
      };
      return b;
    };
    const planRow = (slug) => one(fresh, 'select name, price::float as price, session_count, validity_days, status, updated_by from public.plans where slug = $1', [slug]);

    // ── Signing in ──────────────────────────────────────────────────────────────────────────
    const staff = browser();
    const signIn = await staff.ask('admin signs in with the password', 'POST', '/api/auth/login', { email: admin.email, password: word.admin });
    check(signIn.status === 200 && signIn.set && /Max-Age=43200/.test(signIn.set) && signIn.body.data.user.role === 'admin', 'the password that came by the copy signs the admin in, for 12 hours', [signIn.body, signIn.set?.replace(/=[^;]+/, '=…')]);
    const wrong = await browser().ask('a wrong password', 'POST', '/api/auth/login', { email: admin.email, password: 'not-this-one' });
    check(wrong.status === 401 && !wrong.set, 'a wrong password is refused as always');
    const onList = await browser().ask('an admin whose password is on the list of known ones', 'POST', '/api/auth/login', { email: listed.email, password: word.listed });
    console.log(`       | ${onList.log.trim().split('\n').map((l) => l.slice(0, 260)).join('\n       | ')}`);
    check(onList.status === 401 && onList.mails === 0 && /after-answer-failed/.test(onList.log) && /25006/.test(onList.log), 'such an admin does not get in, and no email helps them', onList.log.slice(-600));
    const forgot = await browser().ask('"Forgot password"', 'POST', '/api/auth/forgot-password', { email: listed.email });
    console.log(`       | ${forgot.log.trim().slice(0, 500)}`);
    check(forgot.mails === 0 && /25006/.test(forgot.log), 'and "Forgot password" sends nothing', forgot.body);
    await store(listed, word.next);
    await until('the new password on the new side', async () => {
      const [a, b] = [await one(old, 'select password_hash as h from public.users where id = $1', [listed.id]), await one(fresh, 'select password_hash as h from public.users where id = $1', [listed.id])];
      return a.h === b.h;
    }, 15000);
    const helped = await browser().ask('the same admin, after a new password in the OLD system', 'POST', '/api/auth/login', { email: listed.email, password: word.next });
    check(helped.status === 200, 'a new password made in the old system comes over and works');

    const token = (sub) => `${Buffer.from('{"alg":"HS256"}').toString('base64url')}.${Buffer.from(JSON.stringify({ iss: `${settings.AUTH_URL}/auth/v1`, sub, amr: [{ method: 'oauth' }] })).toString('base64url')}.c2ln`;
    const googleSays = (email) => { const n = secret(); googleIs = { id: crypto.randomUUID(), email, email_confirmed_at: '2026-01-01T00:00:00Z', user_metadata: {}, identities: [{ provider: 'google', identity_data: { sub: n, email, email_verified: true } }] }; };
    googleSays(admin.email);
    const google = await browser().ask('the admin with Google', 'POST', '/api/auth/google-login', { accessToken: token('a') });
    const why = /\\"reason\\": \\"([\w-]+)/.exec(google.log)?.[1];
    check(google.status === 401 && !google.set && !['error', 'supabase-token'].includes(why), `Google (reason: ${why}) signs no staff in`, [google.body, google.log]);
    const phone = await browser().ask('a client with a phone code', 'POST', '/api/phone-verification/verify', { phone: TEST_PHONES[0], code: made.code });
    check(!phone.set || phone.body.data.auth.user.role === 'client', 'a phone code opens client accounts only', phone.body);

    // ── /admin/plans ────────────────────────────────────────────────────────────────────────
    const list = await staff.ask('read the plans', 'GET', '/api/admin/plans');
    check(list.status === 200 && list.body.data.plans.length === 6, 'the six plans of migration 0047 are listed', list.body);
    const add = await staff.ask('add a plan', 'POST', '/api/admin/plans', { slug: 'made-up-four', name: 'Made-up four', kind: 'package', price: 5200, session_count: 4, validity_days: 60 });
    const id = add.body?.data?.plan?.id;
    check(add.status === 201 && (await planRow('made-up-four'))?.status === 'draft', 'a new plan is stored, as a draft', add.body);
    check(add.refused.includes('audit_logs') && /Audit log \(console only/.test(add.log) && add.log.includes('PLAN_CREATED'), 'its audit entry is refused, and stands in the log instead');
    console.log(`       | ${add.log.trim().split('\n').join('\n       | ').slice(0, 2600)}`);
    const change = await staff.ask('change price, sessions and validity', 'PUT', `/api/admin/plans/${id}`, { price: 4800, session_count: 5, validity_days: 90 });
    const sale = await staff.ask('put it on sale', 'PUT', `/api/admin/plans/${id}`, { status: 'on_sale' });
    const row = await planRow('made-up-four');
    check(change.status === 200 && sale.status === 200 && same(row, { name: 'Made-up four', price: 4800, session_count: 5, validity_days: 90, status: 'on_sale', updated_by: admin.id }), 'every change is stored, with who made it', row);
    const other = list.body.data.plans[0];
    const gone = await staff.ask('retire another', 'POST', `/api/admin/plans/${other.id}/retire`);
    check(gone.status === 200 && (await planRow(other.slug)).status === 'retired', 'a plan can be retired');
    check([add, change, sale, gone].every((r) => same(r.calls, ['nearby POST /api/revalidate']) && !r.mails && !r.outside.length), 'each change tells koott-f once that the plans changed, and nobody else');

    // ── The public page, and a client who wants to buy ──────────────────────────────────────
    const visitor = await browser().ask('a visitor reads the plans', 'GET', '/api/plans');
    const shown = visitor.body.data.plans;
    check(shown.some((p) => p.slug === 'made-up-four' && p.buyable && p.price === 4800) && !shown.some((p) => p.slug === other.slug), 'the public list shows the new one as buyable, and no longer the retired one', shown);
    const buyer = browser();
    const inn = await buyer.ask('a client signs in with the password', 'POST', '/api/auth/login', { email: client.email, password: word.client });
    check(inn.status === 200, 'a client can sign in too');
    const order = await buyer.ask('the client orders the plan', 'POST', '/api/payment/create-order', { planSlug: 'made-up-four', amount: 4800, clientName: 'Made Up', clientEmail: client.email, clientPhone: TEST_PHONES[1] });
    check(order.status === 500 && !order.body.data && order.refused.includes('payments'), 'the order fails: no order number reaches the browser, so nothing can be paid', order.body);
    check(same([...outside.razorpay.orders.values()].map((o) => o.status), ['created']) && !outside.razorpay.payments.size, 'one unpaid order is left at Razorpay, and no payment');

    // ── Other pages ─────────────────────────────────────────────────────────────────────────
    const others = [
      await staff.ask('elsewhere: change a therapist (copied)', 'PUT', `/api/admin/psychologists/${idOf('psychologists', 4)}`, { description: 'Changed here' }),
      await staff.ask('elsewhere: an expense (copied)', 'POST', '/api/finance/expenses', { date: '2026-01-02', category: 'Rent', amount: 10, description: 'Made up' }),
      await staff.ask('elsewhere: a coupon (new)', 'POST', '/api/coupons/admin', { code: 'MADEUP10', discount_type: 'percentage', discount_value: 10 }),
      await staff.ask('elsewhere: a staff task (new)', 'POST', '/api/tasks', { title: 'Made up' }),
    ];
    check(others.slice(0, 2).every((r) => r.status === 500 && /25006/.test(r.log)), 'copied tables refuse, and the page only says that it failed', others.map((r) => [r.status, r.body, r.log.slice(0, 400)]));
    check(others.slice(2).every((r) => r.status === 201), 'tables only the new system has take a new row');

    // ── The session: a restart, then signing out ────────────────────────────────────────────
    const restart = async () => { api.child.kill('SIGTERM'); await api.exit; api = await koott.api(ports.api); await api.ready; };
    await restart();
    check((await staff.ask('the plans again, after koott-b was started anew', 'GET', '/api/admin/plans')).status === 200, 'the session outlives a restart');
    const kept = staff.cookie;
    const out = await staff.ask('sign out', 'POST', '/api/auth/logout', {});
    check(out.status === 200 && /^koott_session=;/.test(out.set || '') && out.refused.includes('revoked_tokens'), 'signing out clears the cookie; its row in revoked_tokens is refused', out.set);
    staff.cookie = kept;
    check((await staff.ask('the old cookie, kept by somebody', 'GET', '/api/admin/plans')).status === 401, 'this process refuses the signed-out session');
    await restart();
    const back = await staff.ask('the old cookie after another restart', 'GET', '/api/admin/plans');
    check(back.status === 200, 'KNOWN: after a restart the signed-out session is good again, up to its 12 hours, because its row was refused', back.status);

    // ── The copy ────────────────────────────────────────────────────────────────────────────
    booking = false;
    await loop;
    await healthy();
    const status = await pair.copy(['status']);
    check(status.code === 0 && /HEALTHY/.test(status.text), `copy.js status: HEALTHY, with ${booked} bookings that came meanwhile`, status.text);
    const compared = await pair.copy(['compare']);
    check(compared.code === 0 && /match/i.test(compared.text), 'copy.js compare: match', compared.text);
    console.log(`       | ${compared.text.split('\n').slice(-3).join('\n       | ')}`);
    check(mail.mails.length === 0 && attempts().length === 0, 'in all of it: no email, and no try to reach WhatsApp, Meta or anybody else', attempts());
    check(outside.calls.every((c) => /^nearby POST \/api\/revalidate|^api\.razorpay\.com POST \/v1\/orders /.test(c)), 'only koott-f and Razorpay were called', outside.calls);
    check(same([await planRow('made-up-four')], [row]), 'and the plan is as the admin left it');
    check(REFUSED.test(pair.log()), 'the database\'s own log has the refusals too');

    // ── The other way round: the same steps with the tables open, so that "nothing went out" means something ──
    for (const t of TABLES) await fresh.query(`alter table public."${t}" disable trigger copy_refuses_writes`);
    const mailed = await browser().ask('control, tables open: "Forgot password"', 'POST', '/api/auth/forgot-password', { email: listed.email });
    await until('the email', async () => mail.mails.length === 1, 10000).catch(() => {});
    check(mail.mails.length === 1 && mail.mails[0].to[0] === listed.email, 'control: the mail stand-in does get the email once the tables are open', [mailed.log.slice(0, 600), mail.mails]);
    await browser().ask('control: a phone code by WhatsApp', 'POST', '/api/phone-verification/send', { phone: '+12025550177' });
    check(attempts().some((w) => /interakt/.test(w)), 'control: and a WhatsApp message would have been noticed', attempts());
    const bought = await buyer.ask('control: the client orders the plan', 'POST', '/api/payment/create-order', { planSlug: 'made-up-four', amount: 4800, clientName: 'Made Up', clientEmail: client.email, clientPhone: TEST_PHONES[1] });
    check(bought.status === 200 && bought.body.data.orderId, 'control: with the tables open the same order is taken', bought.body);
    if (process.env.FLOW_LOGS) fs.writeFileSync(path.join(process.env.FLOW_LOGS, 'plans-api.log'), api.text);
  } finally {
    booking = false;
    if (koott) await koott.stop();
    if (outside) await outside.stop();
    if (mail) await mail.stop();
    if (auth) await new Promise((r) => { auth.close(r); auth.closeAllConnections(); });
    await pair.close();
  }
}

const began = Date.now();
main().catch((err) => check(false, `stopped: ${err.stack}`)).then(() => {
  console.log(`${failed ? `${failed} FAILED, ` : 'All passed: '}${passed} checks in ${Math.round((Date.now() - began) / 1000)} s; ${SMALL.users + 1} made-up logins`);
  process.exit(failed ? 1 : 0);
});
