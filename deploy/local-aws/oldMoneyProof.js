#!/usr/bin/env node
/**
 * Money in old rows reads the same after the move (story 2.1): the live site's own code on the old
 * side, koott-b on the copied rows of the new one, the same questions to both, and every figure they
 * both give compared: the dashboard, revenue, earnings, pending and completed payouts and the profile,
 * by month and by therapist. Made-up rows (scripts/finance-check/seed.js), two servers of its own.
 *
 *   node deploy/local-aws/oldMoneyProof.js
 *
 * The live site's code is not part of this repository. It is loaded from the folder beside it,
 * ../koott-backend, or LIVE_BACKEND=<folder>; without it nothing is run and the exit code is 2.
 * Nothing is written there. It is given made-up keys and no address but this proof's database.
 *
 *   September   closed by hand, with the zeros the old system leaves in a closed month
 *   August      only the four kinds of session both show differently on purpose, with both figures
 *               worked out by hand below
 *   October, November   nothing special, and what must not make a difference: refunds, a cancelled
 *               session, one booked in October and held in November, one without a price
 *
 * Exit 0 when all pass. Ports 55510 to 55513 of this machine.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const pairs = require('./copyPair');
const { docker } = require('./supabaseCopy');
const { roleToken } = require('./stack');
const seed = require('../../scripts/finance-check/seed');
const { PRODUCTION_COLUMNS } = require('../../scripts/database-copy/sides');

const ROOT = path.join(__dirname, '..', '..');
const LIVE = path.resolve(process.env.LIVE_BACKEND || path.join(ROOT, '..', 'koott-backend'));
const NAME = 'koott-copy-money';
const PORTS = { old: 55510, fresh: 55511, rest: 55512, oldRest: 55513 };
const { id } = seed;
const [ASHA, BINA] = seed.THERAPISTS;
const NOW = '2026-12-20T12:00:00+05:30';
const MONTHS = { July: ['2026-07-01', '2026-07-31'], August: ['2026-08-01', '2026-08-31'], September: ['2026-09-01', '2026-09-30'], October: ['2026-10-01', '2026-10-31'], November: ['2026-11-01', '2026-11-30'] };
let failed = 0;
let passed = 0;
function check(ok, what, detail) {
  if (ok) passed += 1; else failed += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${!ok && detail !== undefined ? `\n       ${String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 3000)}` : ''}`);
}

function rows() {
  const db = seed.build(['months', 'package']);
  // No two are made in the same moment, as in real life: the live site's reading in pages needs that.
  db.sessions.forEach((s, i) => { s.created_at = s.created_at.replace(':00:00+', `:${String(Math.floor(i / 60) % 60).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}+`); });
  const add = (key, date, over = {}, ledger = null) => {
    const s = seed.session(key, { psychologist_id: ASHA.id, client_id: id('client month 1'), ...seed.on(date), ...over });
    db.sessions.push(s);
    if (ledger) db.commission_history.push({ id: id(`ledger ${key}`), session_id: s.id, psychologist_id: s.psychologist_id, session_amount: s.price, commission_amount: 400, payment_status: 'pending', created_at: s.created_at, ...ledger });
  };
  // August: the four kinds.
  add('moved', '2026-08-03', { psychologist_id: BINA.id, original_psychologist_id: ASHA.id }, { psychologist_id: ASHA.id, payment_status: 'paid' });
  add('too large', '2026-08-04', { price: 500 }, { commission_amount: 900 });
  add('typed', '2026-08-05', {}, { commission_amount: 250, notes: 'MANUAL_COMMISSION_EDIT' });
  add('given back with a row', '2026-08-06', { status: 'refunded', price: 1500 }, {});
  add('plain', '2026-08-07');
  // October: what must make no difference.
  add('refunded', '2026-10-05', { status: 'refunded' });
  add('cancelled', '2026-10-07', { status: 'cancelled', price: 700 });
  add('later month', '2026-10-28', { scheduled_date: '2026-11-04', completion_date: '2026-11-04' }, {});
  add('no price', '2026-10-12', { price: null }, {});
  // July: all of the price stored for Koott. The live site's payouts read the row, its totals do not.
  add('all for Koott', '2026-07-13', { price: 500 }, { commission_amount: 500 });
  // June, which no question asks for: rows with nothing for Koott. Only the first two are to be counted.
  const none = (key, day, over, ledger) => add(`none ${key}`, `2026-06-${day}`, { client_id: null, ...over }, { commission_amount: 0, ...ledger });
  none('zero', '10');
  none('empty', '11', { price: 800 }, { session_amount: null, commission_amount: null, payment_status: null });
  none('paid', '12', {}, { payment_status: 'paid' });
  none('typed', '13', {}, { notes: 'MANUAL_COMMISSION_EDIT' });
  none('cancelled', '14', { status: 'cancelled' });
  none('a share', '15', {}, { commission_amount: 400 });
  none('package without an amount', '16', { price: 4500, session_type: 'package', session_count: 3 }, { session_amount: 0 });
  none('written by koott-b', '17', {}, { created_at: '2026-12-02T10:00:00+05:30' });
  const refund = (key, amount) => ({ id: id(`payment ${key}`), session_id: id(`session ${key}`), client_id: id('client month 1'), amount, status: 'refunded', provider: 'razorpay', provider_payment_id: `pay_${key.replace(/ /g, '')}`, created_at: '2026-10-05T09:00:00+05:30', completed_at: '2026-10-05T09:00:00+05:30' });
  db.payments = [refund('refunded', 1000), refund('given back with a row', 1500)];
  db.payouts = [{ id: id('payout'), psychologist_id: ASHA.id, payout_date: '2026-10-31', total_commission: 4000, tds_amount: 600, tds_percentage: 10, net_payout: 5400, status: 'completed', created_at: '2026-10-31T10:00:00+05:30' }];
  // As the live site's nightly job leaves a month: sessions and revenue, and 0 where it could not read.
  const month = (m, n, locked) => ({ id: id(`month ${m}`), year: 2026, month: m, total_sessions: n, completed_sessions: n, total_revenue: n * 1000, net_profit: n * 1000, active_doctors: 6, snapshot_locked: locked });
  db.monthly_finance_dashboard = [month(9, 1200, true), month(10, 1400, false)];
  for (const [table, list] of Object.entries(db)) {
    for (const row of list) for (const column of Object.keys(row)) if (!PRODUCTION_COLUMNS[table].includes(column) || row[column] === undefined || (table === 'doctor_commissions' && row[column] === null)) delete row[column];
  }
  return db;
}

const QUESTIONS = [];
for (const [name, [dateFrom, dateTo]] of Object.entries(MONTHS)) {
  const query = { dateFrom, dateTo, month: String(Number(dateFrom.slice(5, 7))), year: '2026' };
  QUESTIONS.push([`${name} dashboard`, 'financeController.getDashboard', { query: { ...query, includeCharts: 'true' } }], [`${name} revenue`, 'financeController.getRevenue', { query }], [`${name} earnings`, 'financeController.getCommissions', { query }],
    [`${name} pending`, 'financeController.getPendingPayouts', { query }], [`${name} completed`, 'financeController.getDoctorPayouts', { query: { ...query, status: 'completed' } }]);
  for (const t of [ASHA, BINA]) QUESTIONS.push([`${name} profile ${t.first_name}`, 'financeController.getDoctorFinanceProfile', { params: { psychologistId: t.id }, query }]);
}
QUESTIONS.push(['payout', 'financeController.getPayoutDetails', { params: { payoutId: id('payout'), id: id('payout') } }], ['staff list', 'sessionController.getAllSessions', { query: { limit: 30, dateFrom: '2026-08-01', dateTo: '2026-08-31' } }],
  ['finance list', 'financeController.getSessions', { query: { limit: 30, dateFrom: '2026-08-01', dateTo: '2026-08-31', includeUnpaid: 'true' } }]);

function child(script, env, argv = []) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [script, ...argv], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], timeout: 200000, env: { PATH: process.env.PATH, HOME: process.env.HOME, TZ: 'UTC', NODE_ENV: 'test', KOOTT_ENV: 'local', DOTENV_CONFIG_PATH: '/nonexistent', JWT_SECRET: crypto.randomBytes(30).toString('hex'), ...env } });
    let [text, errors] = ['', ''];
    p.stdout.on('data', (d) => { text += d; });
    p.stderr.on('data', (d) => { errors += d; });
    p.on('error', reject);
    p.on('close', (code) => resolve({ code, text, errors }));
  });
}
/** The settings one of the two is given: its own database, and closed addresses for the rest. */
const settings = (root, api) => {
  const [url, key] = root === LIVE ? [api.url, api.key] : ['http://127.0.0.1:9', 'made-up'];
  return { SUPABASE_URL: url, NEXT_PUBLIC_SUPABASE_URL: url, SUPABASE_ANON_KEY: 'made-up', NEXT_PUBLIC_SUPABASE_ANON_KEY: 'made-up', SUPABASE_SERVICE_ROLE_KEY: key, DATABASE_API_URL: api.url, DATABASE_API_KEY: api.key };
};
async function ask(root, api) {
  const r = await child(path.join(__dirname, 'oldMoneyAsk.js'), { ...settings(root, api), ROOT: root, API: api.url, KEY: api.key, NOW, QUESTIONS: JSON.stringify(QUESTIONS) });
  const line = r.text.split('\n').find((l) => l.startsWith('ANSWERS '));
  if (!line) throw new Error(`${path.basename(root)} gave no answers (exit code ${r.code}): ${r.errors.slice(-1500)}`);
  return JSON.parse(line.slice(8));
}

/** { 'August dashboard': { total_revenue: 3000, … }, 'August earnings Asha': { … }, … }: every number in the answers. */
function figures({ answers }) {
  const out = {};
  const numbers = (o) => Object.fromEntries(Object.entries(o || {}).filter(([k, v]) => !/(_at|_id|^id|phone.*|rank)$/.test(k) && (typeof v === 'number' || (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v)))).map(([k, v]) => [k, Number(v)]));
  const nameOf = (x) => (seed.THERAPISTS.find((t) => t.id === (x.psychologist_id || x.id)) || {}).first_name;
  for (const [name, a] of Object.entries(answers)) {
    const data = a.body?.data ?? a.body ?? {};
    if (a.status !== 200) out[name] = { failed: a.status };
    else if (/dashboard|profile/.test(name)) out[name] = numbers(data.summary);
    else if (/revenue/.test(name)) out[name] = numbers(data.summary || data);
    else for (const x of data.commissions || data.payouts || data.doctors || []) if (nameOf(x)) out[`${name} ${nameOf(x)}`] = numbers(x);
  }
  return out;
}

/** Live: net_revenue is always 0, because its own reading of the shares fails there. */
const BROKEN_THERE = ['net_revenue'];
/**
 * August, by hand. Five sessions, sold at 1000, 500, 1000, 1500 (given back) and 1000; a therapist gets 600
 * of 1000. Koott-b: moved 400/600, too large 500/0, typed 250/750, plain 400/600: Koott 1550, therapists 1950.
 */
const AUGUST = {
  dashboard: { total_company_commission: 1550, total_doctor_wallet: 1950, total_revenue: 5000, refund_total: 1500, net_profit: 1550, payout: 1950 },
  'earnings Asha': { total_commission_to_company: 1550, total_to_doctor_wallet: 1950, payout_paid: 600, pending_payout: 1350 },
  'profile Asha': { doctor_earnings: 1950, payout_paid: 600, payout_pending: 1350, cancelled_sessions: 1 },
  'completed Asha': { total_sessions: 1, total_doctor_wallet: 600, total_company_commission: 400 },
};

async function main() {
  if (!fs.existsSync(path.join(LIVE, 'controllers', 'financeController.js'))) {
    console.log(`Not run: the live site's code is not at ${LIVE}. Set LIVE_BACKEND to its folder.`);
    return 2;
  }
  const p = await pairs.start({ name: NAME, ports: { old: PORTS.old, fresh: PORTS.fresh }, rest: PORTS.rest });
  try {
    const { old, fresh, copy } = p;
    const go = async (argv) => { const r = await copy(argv); if (r.code) throw new Error(`${argv.join(' ')}: ${r.text}`); return r; };
    const db = rows();
    await old.query(`truncate ${Object.keys(db).map((t) => `public.${t}`).join(', ')} cascade`);
    for (const [table, list] of Object.entries(db)) {
      const alike = Map.groupBy(list, (r) => Object.keys(r).sort().join());
      for (const group of alike.values()) await old.query(seed.toSql({ [table]: group }));
    }
    await p.giveRights();
    await go(['start']);
    await pairs.until('the copy', async () => (await copy(['status'])).code === 0, 120000, 1000);
    await go(['fill-in']);
    // As `copy.js open` leaves it: a row from before that moment is the old system's.
    await fresh.query("insert into public.old_system_handover (opened_at) values ('2026-12-01T00:00:00+05:30')");

    // The old side gets an API as Supabase's, for the live code.
    const [word, secret] = [crypto.randomBytes(18).toString('hex'), crypto.randomBytes(24).toString('hex')];
    await old.query(`create role authenticator login noinherit password '${word}'; create role anon; create role service_role bypassrls; grant anon, service_role to authenticator;
      grant usage on schema public, extensions to anon, service_role; grant all on all tables in schema public to service_role; grant all on all sequences in schema public to service_role`);
    docker(['run', '-d', '--label', `${pairs.LABEL}=${NAME}`, '--name', `${NAME}-oldrest`, '--network', `${NAME}-base`, '--memory', '256m', '-p', `127.0.0.1:${PORTS.oldRest}:3000`, '-e', 'PGRST_DB_URI', '-e', 'PGRST_JWT_SECRET', '-e', 'PGRST_DB_SCHEMAS=public', '-e', 'PGRST_DB_EXTRA_SEARCH_PATH=public,extensions', '-e', 'PGRST_DB_ANON_ROLE=anon', pairs.REST],
      { env: { ...process.env, PGRST_DB_URI: `postgresql://authenticator:${word}@${NAME}-old:5432/old`, PGRST_JWT_SECRET: secret } });
    const oldApi = { url: `http://127.0.0.1:${PORTS.oldRest}`, key: roleToken('service_role', secret) };
    await pairs.until('the old side\'s API', async () => (await fetch(`${oldApi.url}/users?limit=1`, { headers: { authorization: `Bearer ${oldApi.key}` }, signal: AbortSignal.timeout(3000) })).ok);

    const [there, here] = [await ask(LIVE, oldApi), await ask(ROOT, p.api)];
    const [live, ours] = [figures(there), figures(here)];
    check(!here.refused.length && !Object.values(ours).some((f) => f.failed), 'koott-b answers every question on the copied rows, and asks nobody but the database', [here.refused, Object.entries(ours).filter(([, f]) => f.failed)]);

    const differ = (month) => {
      const out = {};
      let compared = 0;
      for (const place of new Set([...Object.keys(live), ...Object.keys(ours)].filter((k) => k.startsWith(month)))) {
        const [a, b] = [live[place], ours[place]];
        if (!a || !b) { out[place] = [a ? 'only live' : 'only koott-b']; continue; }
        for (const k of Object.keys(a).filter((x) => x in b && !BROKEN_THERE.includes(x))) { compared += 1; if (Math.abs(a[k] - b[k]) >= 0.005) (out[place] ||= {})[k] = `${a[k]} -> ${b[k]}`; }
      }
      return { out, compared };
    };
    for (const month of ['September', 'October', 'November']) {
      const { out, compared } = differ(month);
      const d = ours[`${month} dashboard`];
      const needed = ['total_revenue', 'net_profit', 'total_expenses', 'payout', 'pending_payouts', 'total_company_commission', 'total_doctor_wallet', 'total_sessions', 'completed_sessions'];
      check(compared > 100 && !Object.keys(out).length && needed.every((k) => k in d && k in live[`${month} dashboard`]) && d.total_doctor_wallet > 0, `${month}${month === 'September' ? ', closed by hand with zeros stored' : ''}: all ${compared} figures by month, therapist and payout are the live site's (revenue ${d.total_revenue}, Koott ${d.total_company_commission}, therapists ${d.total_doctor_wallet})`, out);
    }
    const locked = (await fresh.query('select snapshot_locked as locked, total_company_commission::int as koott, total_doctor_wallet::int as wallet, refund_total from public.monthly_finance_dashboard where month = 9')).rows[0];
    check(locked.locked && locked.koott === 0 && locked.wallet === 0 && locked.refund_total === null, 'and September\'s own row still says closed, 0 and 0, with no refund total: none of it is shown', locked);

    const august = differ('August').out;
    console.log('     August, live -> koott-b:');
    Object.entries(august).forEach(([place, f]) => console.log(`       ${place}: ${Array.isArray(f) ? f : Object.entries(f).map(([k, v]) => `${k} ${v}`).join('; ')}`));
    const wrong = Object.entries(AUGUST).flatMap(([place, f]) => Object.entries(f).filter(([k, v]) => ours[`August ${place}`]?.[k] !== v).map(([k, v]) => `${place} ${k}: ${ours[`August ${place}`]?.[k]}, by hand ${v}`));
    check(!wrong.length, 'August, the four kinds that differ on purpose: koott-b gives what is worked out by hand', wrong);
    const shares = (f) => [f?.total_company_commission, f?.total_doctor_wallet];
    const july = [ours['July dashboard'], ours['July pending Asha'], live['July pending Asha']].map(shares);
    const earned = [ours['July earnings Asha']?.total_commission_to_company, ours['July earnings Asha']?.total_to_doctor_wallet, ours['July profile Asha']?.company_earnings, ours['July profile Asha']?.doctor_earnings];
    check(july.every((f) => f[0] === 500 && f[1] === 0) && JSON.stringify(earned) === '[500,0,500,0]', 'July, all of the price stored for Koott: on every page as it is stored, as on the live site\'s payout list', [july, earned, ours['July pending Asha'], live['July pending Asha']]);
    const [paid] = here.answers.payout.body.data ? [here.answers.payout.body.data.payout || here.answers.payout.body.data] : [];
    check(Number(paid?.net_payout) === 5400 && Number(paid?.tds_amount) === 600, 'a past payout reads as it was paid', here.answers.payout);
    const list = (name) => {
      const by = new Map((here.answers[name].body.data?.sessions || []).map((s) => [s.id, [s.commission_amount, s.company_revenue, s.net_company_revenue]]));
      return ['moved', 'too large', 'typed', 'plain'].map((k) => by.get(id(`session ${k}`)));
    };
    const said = list('staff list').slice(0, 3);
    check(JSON.stringify(said) === JSON.stringify([[400, 400, 400], [500, 500, 500], [250, 250, 250]]), 'the staff\'s list shows Koott\'s share of the copied rows, never 0 for one that was not copied', said);
    const finance = list('finance list');
    check(JSON.stringify(finance) === JSON.stringify([[400, 400, 400], [500, 500, 500], [250, 250, 250], [null, null, null]]), 'finance\'s list shows the same, and nothing where no row says what Koott keeps', finance);

    const both = (...keys) => keys.map((k) => id(`session ${k}`)).sort().join(', ');
    const counted = await child(path.join(ROOT, 'scripts', 'count-old-money.js'), { ...settings(ROOT, p.api), DATABASE_URL: p.env.DATABASE_URL });
    console.log(counted.text.split('\n').filter(Boolean).map((l) => `     | ${l}`).join('\n'));
    const lines = [/^closed by hand: 1 of 2 .*: 2026-09$/m, /^refund total: 2 of 2 /m, new RegExp(`^share too large: 1 .*: ${id('session too large')}$`, 'm'), new RegExp(`^moved after paid: 1 .*: ${id('session moved')}$`, 'm'), new RegExp(`^typed by hand: 2 .*: ${both('typed', 'none typed')}$`, 'm'), new RegExp(`^nothing for Koott: 2 .*: ${both('none zero', 'none empty')}$`, 'm'), /2026-09 \(locked\): total_company_commission 0 stored, 480000 worked out/, /^stored and worked out: 2 of 2 /m];
    check(counted.code === 0 && lines.every((l) => l.test(counted.text)), 'count-old-money.js finds each of them on the copied database, reading only', [counted.text, counted.errors.slice(-800)]);

    // Sessions at ₹0 that were paid for (story 5.8, criterion 15): on production's tables and on koott-b's
    // alike. The rows, and what must be said of each, were written down before the first run.
    // Production's side also holds the rows above: two later sessions of a package and one without a price.
    const zero = Object.fromEntries(['paid', 'logged', 'cancelled', 'free', 'first', 'later', 'refunded', 'fee only', 'asked back'].map((k) => [k, id(`zero ${k}`)]));
    const z = (k) => `'${zero[k]}'`;
    const zeroRows = `insert into public.sessions (id, status, price, scheduled_date, scheduled_time, package_session_number) values
        (${z('paid')}, 'booked', 0, '2026-06-01', '10:00', null), (${z('logged')}, 'completed', 0, '2026-06-02', '10:00', null), (${z('cancelled')}, 'cancelled', 0, '2026-06-03', '10:00', null),
        (${z('free')}, 'booked', null, '2026-06-04', '10:00', null), (${z('first')}, 'completed', 4500, '2026-06-05', '10:00', 1), (${z('later')}, 'booked', 0, '2026-06-06', '10:00', 2),
        (${z('refunded')}, 'booked', 0, '2026-06-07', '10:00', null), (${z('fee only')}, 'booked', 0, '2026-06-08', '10:00', null);
      insert into public.payments (id, session_id, amount, status, notes) values
        ('${id('zp 1')}', ${z('paid')}, 1000, 'success', null), ('${id('zp 2')}', null, 1000, 'success', null), ('${id('zp 3')}', ${z('cancelled')}, 1000, 'success', null),
        ('${id('zp 4')}', ${z('later')}, 4500, 'success', null), ('${id('zp 5')}', ${z('refunded')}, 1000, 'refunded', null), ('${id('zp 6')}', ${z('fee only')}, 200, 'success', 'No-show reschedule fee');
      update public.sessions set payment_id = '${id('zp 2')}' where id = ${z('logged')};
      insert into public.audit_logs (action, resource, resource_id, details, timestamp) values
        ('ADMIN_SESSION_UPDATED', 'session', ${z('logged')}, '{"changes": {"price": {"from": 1200, "to": 0}, "status": {"from": "booked", "to": "cancelled"}}}', '2026-06-01T10:00:00Z'),
        ('ADMIN_SESSION_UPDATED', 'session', ${z('logged')}, '{"changes": {"status": {"from": "cancelled", "to": "completed"}}}', '2026-06-02T10:00:00Z');`;
    const asked = `insert into public.sessions (id, status, price, scheduled_date, scheduled_time) values (${z('asked back')}, 'booked', 0, '2026-06-09', '10:00');
      insert into public.payments (id, session_id, amount, status) values ('${id('zp 7')}', ${z('asked back')}, 1000, 'success');
      insert into public.refund_requests (session_id, payment_id, status) values (${z('asked back')}, '${id('zp 7')}', 'processing');`;
    const freshDb = await p.open(p.superuser.fresh.replace(/\/koott$/, '/fresh'));
    await old.query(zeroRows);
    await freshDb.query(zeroRows + asked);
    for (const [side, url, sums] of [['production\'s', p.env.OLD_DATABASE_URL, /^10 sessions are at ₹0 in all: 2 to look at, 3 later in a package, 1 whose money went back, 1 still cancelled, 3 free\. A plain count: 10\.$/m], ['koott-b\'s', p.env.FRESH_DATABASE_URL, /^8 sessions are at ₹0 in all: 2 to look at, 1 later in a package, 2 whose money went back, 1 still cancelled, 2 free\. A plain count: 8\.$/m]]) {
      const found = await child(path.join(ROOT, 'scripts', 'count-zero-prices.js'), { ...settings(ROOT, p.api), DATABASE_URL: url });
      console.log(found.text.split('\n').filter(Boolean).map((l) => `     | ${l}`).join('\n'));
      const listed = found.text.split('\n').filter((l) => /, likely ₹/.test(l));
      const wanted = [`${zero.paid}: booked, 2026-06, likely ₹1000 (payment)`, `${zero.logged}: completed, 2026-06, likely ₹1200 (change log, payment of ₹1000)`];
      check(found.code === 0 && sums.test(found.text) && JSON.stringify(listed) === JSON.stringify(wanted), `count-zero-prices.js on ${side} tables: the two that were paid for, and no other`, [found.text, found.errors.slice(-800)]);
    }
  } finally { await p.close(); }
  console.log(`${failed ? `${failed} FAILED, ` : 'All passed: '}${passed} checks`);
  return failed ? 1 : 0;
}

if (require.main === module) {
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { pairs.remove(NAME); process.exit(1); });
  main().then((code) => process.exit(code), (err) => { console.error(err.stack); pairs.remove(NAME); process.exit(1); });
}
