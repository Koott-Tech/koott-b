#!/usr/bin/env node
/**
 * Story 5.5 on a real Postgres 17 and PostgREST: finance's totals at production's size, and Mark
 * as paid (migration 0061) when two people press at once, when a lock is held and when a write
 * fails. The jest suites use a stand-in for the database and cannot see what only a real one shows.
 *
 *   node scripts/finance-check/run.js [table-file]     about two minutes on a quiet Mac
 *
 * It starts containers of its own (project koott-fin-check, from deploy/local-aws, 127.0.0.1 only)
 * and removes them and their volume at the end, pass or fail. The rows are seed.js, made up.
 * With table-file, October's figure on every screen is written there. FINANCE_CHECK_ONLY=settling,moving
 * runs those parts alone (totals, smallCases, settling, moving, editing, likeProduction). Exit 0 when all pass.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { Client } = require('pg');
const stack = require('../../deploy/local-aws/stack');
const seed = require('./seed');
const month = require('./month');

const { id } = seed;
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'koott-fin-check-'));
const CHECK = { project: 'koott-fin-check', envFile: path.join(WORK, 'env'), dbPort: 55572, restPort: 55570 };
const DECEMBER = '2026-12-20T12:00:00+05:30';
const MONTHS = { '2026-09': [1200, 30], '2026-10': [1400, 31], '2026-11': [1100, 30] };
const range = (month) => ({ dateFrom: `${month}-01`, dateTo: `${month}-${MONTHS[month][1]}` });
const ALL = { dateFrom: '2026-09-01', dateTo: '2026-11-30' };
const ASHA = seed.THERAPISTS[0].id;

let failed = 0;
function check(what, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok ? '' : `\n       got  ${JSON.stringify(got)}\n       want ${JSON.stringify(want)}`}`);
}
const pick = (o, keys) => Object.fromEntries(keys.map((k) => [k, o?.[k]]));
const sum = (rows, k) => Math.round(rows.reduce((t, r) => t + Number(r[k]), 0) * 100) / 100;

let settings;
let db;
const connect = async () => {
  const c = new Client({ connectionString: settings.ADMIN_DATABASE_URL.replace(/\/postgres$/, '/koott') });
  await c.connect();
  return c;
};
/** Ask koott-b, in a process of its own, against this stack only. */
function koottB(questions, { now = DECEMBER, at = null } = {}) {
  const closed = 'http://127.0.0.1:9'; // sign-in and files: not used, and nothing listens there
  const env = {
    PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: 'test', KOOTT_ENV: 'local', DOTENV_CONFIG_PATH: path.join(WORK, 'none'),
    SUPABASE_URL: closed, NEXT_PUBLIC_SUPABASE_URL: closed, SUPABASE_ANON_KEY: 'made-up', NEXT_PUBLIC_SUPABASE_ANON_KEY: 'made-up', SUPABASE_SERVICE_ROLE_KEY: 'made-up',
    DATABASE_API_URL: settings.DATABASE_API_URL, DATABASE_API_KEY: settings.DATABASE_API_KEY, JWT_SECRET: 'made-up-for-the-finance-check-only-0123456789',
    CHECK_NOW: now, CHECK_QUESTIONS: JSON.stringify(questions), ...(at ? { CHECK_AT: String(at) } : {}),
  };
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(__dirname, 'ask.js')], { cwd: WORK, env });
    let out = ''; let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => {
      const line = out.split('\n').find((l) => l.startsWith('ANSWERS '));
      if (code !== 0 || !line) reject(new Error(`koott-b exit ${code}: ${err.slice(-1500)}`));
      else resolve(JSON.parse(line.slice(8)));
    });
  });
}

const data = (a) => (a.status === 200 ? a.body.data : { failed: a.status, message: a.body?.message });
const questionsFor = (name, period, month) => [
  [`${name} dashboard`, 'getDashboard', { query: { ...period, includeCharts: 'true' } }],
  [`${name} revenue`, 'getRevenue', { query: period }],
  ...[1, 2, 3].map((page) => [`${name} sessions ${page}`, 'getSessions', { query: { ...period, dateBasis: 'booked', includeUnpaid: 'true', limit: 500, page } }]),
  [`${name} earnings`, 'getCommissions', { query: period }],
  ...seed.THERAPISTS.map((t) => [`${name} profile ${t.first_name}`, 'getDoctorFinanceProfile', { params: { psychologistId: t.id }, query: period }]),
  [`${name} pending`, 'getPendingPayouts', { query: { ...period, listOnly: 'true' } }],
  [`${name} completed`, 'getDoctorPayouts', { query: { ...period, status: 'completed', listOnly: 'true' } }],
  [`${name} p&l`, 'profitLoss', { query: { from: period.dateFrom, to: period.dateTo } }],
  ...(month ? [[`${name} snapshot`, 'snapshot', { body: { year: 2026, month } }]] : []),
];
/** Each screen's { sessions, revenue, therapists, koott } for a period, where it shows them. */
function screens(name, a, label) {
  const d = (k) => data(a[`${name} ${k}`]);
  const dash = d('dashboard'); const rev = d('revenue'); const pl = d('p&l');
  const pages = [1, 2, 3].flatMap((p) => d(`sessions ${p}`).sessions || []);
  const earnings = d('earnings').commissions; const pend = d('pending').payouts; const done = d('completed').payouts;
  const profiles = seed.THERAPISTS.map((t) => d(`profile ${t.first_name}`).summary);
  const chart = (rows, field) => (rows || []).find((r) => r.month === label)?.[field];
  return {
    Dashboard: [dash.summary?.total_sessions, dash.summary?.total_revenue, dash.summary?.total_doctor_wallet, dash.summary?.total_company_commission],
    ...(label ? { 'Dashboard charts': [null, chart(dash.charts?.monthlyRevenue, 'revenue'), chart(dash.charts?.monthlyDoctorWallet, 'wallet'), chart(dash.charts?.monthlyCommission, 'commission')] } : {}),
    'Revenue report': [rev.total_sessions, rev.total_revenue, rev.therapist_share, rev.net_revenue],
    ...(label ? { 'Sessions list': [new Set(pages.map((s) => s.id)).size, sum(pages, 'price'), null, null] } : {}),
    'Therapist earnings': [sum(earnings, 'total_sessions'), sum(earnings, 'total_revenue'), sum(earnings, 'total_to_doctor_wallet'), sum(earnings, 'company_earnings')],
    "Therapists' profiles, added": [sum(profiles, 'total_sessions'), sum(profiles, 'gross_revenue'), sum(profiles, 'doctor_earnings'), sum(profiles, 'company_earnings')],
    'Payouts, Pending and Completed': [sum(pend, 'total_sessions') + sum(done, 'total_sessions'), null, sum(pend, 'pending_payout_amount') + sum(done, 'total_doctor_wallet'), sum(pend, 'total_company_commission') + sum(done, 'total_company_commission')],
    'Profit and loss': [pl.sessions_counted, pl.income?.session_fees, pl.expenses?.therapist_fees, null],
  };
}
const agree = (what, found, [n, r, t, k]) => {
  for (const [screen, got] of Object.entries(found)) check(`${what}: ${screen}`, got, [n, r, t, k].map((v, i) => (got[i] === null ? null : v)));
};

async function fill(parts, change = () => {}) {
  await db.query('truncate public.payments, public.payouts, public.commission_history, public.sessions, public.packages, public.doctor_commissions, public.clients, public.psychologists, public.users, public.monthly_finance_dashboard cascade');
  const rows = seed.build(parts);
  change(rows);
  await db.query(seed.toSql(rows));
  await db.query('analyze');
}
const paidRows = async (where = 'true') => (await db.query(`select count(*)::int as n, coalesce(sum(session_amount - commission_amount), 0)::float as therapist from public.commission_history where payment_status = 'paid' and ${where}`)).rows[0];
const payouts = async () => (await db.query('select tds_amount::float, net_payout::float, total_commission::float from public.payouts order by id')).rows;
const mark = (psychologistId, body) => ['mark', 'markPayoutAsPaid', { body: { psychologist_id: psychologistId, ...body } }];

async function totals(tableFile) {
  await fill(['months']);
  const answers = await koottB([
    ...Object.keys(MONTHS).flatMap((m) => questionsFor(m, range(m), Number(m.slice(5)))),
    ...questionsFor('all', ALL),
    ['tiles', 'getDashboard', { query: { dateFrom: '2026-12-01', dateTo: '2026-12-20' } }],
    ['ever', 'getDashboard', { query: { allTime: 'true' } }],
  ]);
  for (const [m, [n]] of Object.entries(MONTHS)) {
    const label = { '2026-09': 'Sep 2026', '2026-10': 'Oct 2026', '2026-11': 'Nov 2026' }[m];
    const found = screens(m, answers, label);
    const stored = (await db.query('select total_sessions, total_revenue::float, total_doctor_wallet::float, total_company_commission::float from public.monthly_finance_dashboard where year = 2026 and month = $1', [Number(m.slice(5))])).rows[0];
    found['Monthly snapshot'] = Object.values(stored || {});
    agree(m, found, [n, n * 1000, n * 600, n * 400]);
    if (m === '2026-10' && tableFile) {
      const line = (cells) => cells.map((c, i) => String(c ?? 'not shown')[i ? 'padStart' : 'padEnd'](i ? 12 : 34)).join('');
      fs.writeFileSync(tableFile, `October 2026, as koott-b answered it from a real Postgres 17\n\n${line(['Screen', 'Sessions', 'Revenue', 'Therapists', 'Koott'])}\n${Object.entries(found).map(([s, v]) => line([s, ...v])).join('\n')}\n\nEach therapist's October (profile)\n${line(['Therapist', 'Sessions', 'Revenue', 'Therapist', 'Koott'])}\n${seed.THERAPISTS.map((t) => { const s = data(answers[`${m} profile ${t.first_name}`]).summary; return line([`${t.first_name} ${t.last_name}`, s.total_sessions, s.gross_revenue, s.doctor_earnings, s.company_earnings]); }).join('\n')}\n`);
    }
  }
  agree('three months', screens('all', answers), [3700, 3700000, 2220000, 1480000]);
  check('quarter and year', pick(data(answers.tiles).metrics.revenue, ['qtd', 'ytd']), { qtd: 2500000, ytd: 3700000 });
  check('all time', pick(data(answers.ever).summary, ['total_sessions', 'total_revenue']), { total_sessions: 3700, total_revenue: 3700000 });
  const times = Object.entries(answers).map(([k, v]) => [k, v.ms]).sort((x, y) => y[1] - x[1]);
  console.log(`     slowest answers: ${times.slice(0, 4).map(([k, ms]) => `${k} ${ms} ms`).join(', ')}`);

  const january = await koottB([['november', 'getDashboard', { query: range('2026-11') }]], { now: '2027-01-05T12:00:00+05:30' });
  check('on 5 January, November', pick(data(january.november).summary, ['total_sessions', 'total_revenue']), { total_sessions: 1100, total_revenue: 1100000 });

  for (const n of [1000, 1001, 2000, 2001]) {
    await fill(['months'], (rows) => {
      rows.commission_history = [];
      rows.sessions = Array.from({ length: n }, (_, i) => seed.session(`edge ${i}`, { psychologist_id: ASHA, client_id: rows.clients[i % 90].id, ...seed.on('2026-10-15') }));
    });
    const edge = await koottB([
      ['dash', 'getDashboard', { query: range('2026-10') }], ['rev', 'getRevenue', { query: range('2026-10') }],
      ['pend', 'getPendingPayouts', { query: { month: 10, year: 2026, psychologistId: ASHA } }],
    ]);
    const row = data(edge.pend).payouts[0];
    check(`${n} sessions at one date and time`, [data(edge.dash).summary.total_revenue, data(edge.rev).total_sessions, row.completed_sessions, new Set(row.session_details.map((s) => s.session_id)).size, row.pending_payout_amount], [n * 1000, n, n, n, n * 600]);
  }
}

async function smallCases() {
  const DEC = { month: 12, year: 2026 };
  const [GAURI, HEMA, INDU] = ['Gauri', 'Hema', 'Indu'].map((n) => id(`therapist ${n}`));
  await fill(['noshow', 'couple', 'package', 'clients']);
  const one = (therapist) => ['one', 'getPendingPayouts', { query: { ...DEC, psychologistId: therapist } }];
  const amounts = (a) => pick(data(a).payouts[0], ['completed_sessions', 'pending_payout_amount', 'upcoming_sessions', 'not_due_payout', 'total_company_commission']);

  let a = await koottB([one(GAURI), ['pay', ...mark(GAURI, DEC).slice(1)], ['after', 'getPendingPayouts', { query: { ...DEC, psychologistId: GAURI } }], ['again', ...mark(GAURI, DEC).slice(1)],
    ['done', 'getDoctorPayouts', { query: { status: 'completed', dateFrom: '2026-12-01', dateTo: '2026-12-31', psychologistId: GAURI } }]]);
  check('no-show: due and not yet due', amounts(a.one), { completed_sessions: 3, pending_payout_amount: 1800, upcoming_sessions: 1, not_due_payout: 600, total_company_commission: 1200 });
  check('no-show: paid', pick(data(a.pay), ['session_count', 'total_doctor_wallet', 'tds_amount', 'net_payout']), { session_count: 3, total_doctor_wallet: 1800, tds_amount: 180, net_payout: 1620 });
  check('no-show: nothing left, and it is in Completed', [amounts(a.after).pending_payout_amount, data(a.done).payouts[0].total_doctor_wallet, data(a.done).payouts[0].session_details.map((s) => s.status).sort()], [0, 1800, ['completed', 'completed', 'no_show']]);
  check('no-show: a second try', [a.again.status, a.again.body.code], [409, 'ALREADY_PAID']);

  a = await koottB([one(HEMA)]);
  check('couple package on a database without Wix data', amounts(a.one).pending_payout_amount, 1500);
  await db.query(`alter table public.sessions add column wix_payload jsonb`);
  await db.query('update public.sessions set wix_payload = $1 where id = $2', [JSON.stringify({ bookingType: 'Couple Therapy Package', note: 'made up' }), id('session couple 1')]);
  await db.query(`update public.sessions set status = 'booked' where id = $1`, [id('session couple 3')]);
  await db.query(`notify pgrst, 'reload schema'`);
  await new Promise((r) => { setTimeout(r, 1500); });
  a = await koottB([['before', 'getPendingPayouts', { query: { ...DEC, psychologistId: HEMA } }]]);
  check('couple package with the Wix mark, last session to come', amounts(a.before), { completed_sessions: 2, pending_payout_amount: 1800, upcoming_sessions: 1, not_due_payout: 900, total_company_commission: 1200 });
  await db.query(`update public.sessions set status = 'completed' where id = $1`, [id('session couple 3')]);
  a = await koottB([['record', 'complete', { body: { sessionId: id('session couple 3') } }], one(HEMA), mark(HEMA, DEC)]);
  check('couple package completed', [amounts(a.one).pending_payout_amount, amounts(a.one).total_company_commission, data(a.one).payouts[0].session_details.map((s) => s.is_couple)], [2700, 1800, [true, true, true]]);
  check('couple package paid', pick(data(a.mark), ['total_doctor_wallet', 'net_payout']), { total_doctor_wallet: 2700, net_payout: 2430 });
  check('stored session types unchanged', (await db.query(`select distinct session_type from public.sessions where client_id = $1`, [id('client couple')])).rows, [{ session_type: 'package' }]);

  a = await koottB([mark(INDU, DEC)]);
  check('package: TDS and paid', pick(data(a.mark), ['tds_amount', 'net_payout']), { tds_amount: 270, net_payout: 2430 });
  check('package: each session saved', (await db.query(`select h.session_amount::float a, h.commission_amount::float k from public.commission_history h join public.sessions s on s.id = h.session_id where s.client_id = $1`, [id('client package')])).rows, [1, 2, 3].map(() => ({ a: 1500, k: 600 })));

  await fill(['month']);
  a = await koottB(month.QUESTIONS);
  for (const [what, got, want] of month.compare(a)) check(`worked out by hand: ${what}`, got, want);
  check('worked out by hand: payouts saved, one each', (await payouts()).map((p) => p.net_payout).sort((x, y) => x - y), [1111.09, 7605]);
  await fill(['noshow', 'couple', 'package', 'clients']);

  a = await koottB([...['Zoya', 'thomas zoya', 'zoya.thomas@pick', '', 'nair', '%', 'a),or(id.not.is.null'].map((search) => [`find ${search}`, 'getClientOptions', { query: { search } }]), ['every', 'getClientOptions', {}]]);
  const found = (term) => data(a[`find ${term}`]).clients?.map((c) => c.display_name) ?? data(a[`find ${term}`]);
  check('client search', [found('Zoya'), found('thomas zoya'), found('zoya.thomas@pick'), found('').length, found('')[0], found('nair').length, found('%'), found('a),or(id.not.is.null')], [['Zoya Thomas'], ['Zoya Thomas'], ['Zoya Thomas'], 50, 'Aarav Nair 0000', 50, [], []]);
  check('without a search, every client', data(a.every).clients.length, 2503);
  console.log(`     client search took ${a['find Zoya'].ms} ms`);
}

async function settling() {
  const whole = { session_count: 1050, total_doctor_wallet: 630000, tds_amount: 63000, net_payout: 567000 };
  await fill(['months']);
  const alone = (await koottB([mark(ASHA, ALL), ['again', ...mark(ASHA, ALL).slice(1)]]));
  check('1,050 sessions paid', pick(data(alone.mark), Object.keys(whole)), whole);
  check('and saved', [await paidRows(), await payouts()], [{ n: 1050, therapist: 630000 }, [{ tds_amount: 63000, net_payout: 567000, total_commission: 420000 }]]);
  check('a second try', [alone.again.status, alone.again.body.code, (await payouts()).length], [409, 'ALREADY_PAID', 1]);
  console.log(`     it took ${alone.mark.ms} ms`);

  for (let round = 1; round <= 5; round += 1) {
    await fill(['months']);
    const at = Date.now() + 4000;
    const both = await Promise.all([1, 2].map(() => koottB([mark(ASHA, ALL)], { at })));
    check(`two servers at the same moment, round ${round}`, [both.map((b) => b.mark.status).sort(), both.find((b) => b.mark.status !== 200)?.mark.body.code, await paidRows(), (await payouts()).length], [[200, 409], 'ALREADY_PAID', { n: 1050, therapist: 630000 }, 1]);
  }

  // The function itself, called by two connections with the same sessions listed in opposite order.
  const call = 'select public.settle_therapist_payout($1, $2, 10, $3, $4, null) as r';
  const rowsOf = async (where) => (await db.query(`select s.id, 1000 as amount, 400 as koott, s.scheduled_date::text, s.price::float, s.therapist_commission::float, h.id as ledger_id, h.session_amount::float as ledger_amount, h.commission_amount::float as ledger_koott from public.sessions s left join public.commission_history h on h.session_id = s.id where s.psychologist_id = '${ASHA}' and ${where} order by s.id`)).rows;
  const [x, y] = [await connect(), await connect()];
  for (let round = 0; round < 10; round += 1) {
    await fill(['months']);
    const rows = await rowsOf('true');
    const both = await Promise.all([[x, rows], [y, [...rows].reverse()]].map(([c, r]) => c.query(call, [ASHA, JSON.stringify(r), '2026-12-20', 'check']).then((q) => q.rows[0].r.ok || q.rows[0].r.reason, (e) => e.code)));
    if (round === 9 || [...both].sort().join() !== 'already_paid,true') check('ten times two connections, ids in opposite order: no deadlock, one payout', [[...both].map(String).sort(), (await payouts()).length], [['already_paid', 'true'], 1]);
  }

  // Overlapping payouts: one of a month, one of everything.
  await fill(['months']);
  const month = await rowsOf(`s.scheduled_date between '2026-10-01' and '2026-10-31'`);
  const everything = await rowsOf('true');
  const overlap = await Promise.all([[x, everything], [y, month]].map(([c, r]) => c.query(call, [ASHA, JSON.stringify(r), '2026-12-20', 'check']).then((q) => q.rows[0].r)));
  check('overlapping payouts: one of them', [overlap.filter((r) => r.ok).length, (await payouts()).length], [1, 1]);

  await fill(['noshow']);
  const GAURI = id('therapist Gauri');
  const due = ['completed 1', 'completed 2', 'no-show'].map((k) => id(`session noshow ${k}`));
  const small = (await db.query(`select id, 1000 as amount, 400 as koott, scheduled_date::text, price::float, therapist_commission from public.sessions where id = any($1)`, [due])).rows;
  const settle = async (rows, who = GAURI) => (await db.query(call, [who, JSON.stringify(rows), '2026-12-20', 'check'])).rows[0].r;
  const changed = async (what, rows, who) => check(`refused when ${what}`, [await settle(rows, who), (await payouts()).length, (await paidRows()).n], [{ ok: false, reason: 'changed' }, 0, 0]);
  const withRow = (more) => small.map((r, i) => (i ? r : { ...r, ...more }));
  await changed('the price is another', withRow({ price: 900 }));
  await changed('the date is another', withRow({ scheduled_date: '2026-11-02' }));
  await changed('the therapist is another', small, ASHA);
  await changed('a commission row is expected and not there', withRow({ ledger_id: id('nothing') }));
  await changed('a session does not exist', withRow({ id: id('nobody') }));
  await db.query(`update public.sessions set status = 'cancelled' where id = $1`, [due[1]]);
  await changed('a session was cancelled', small);
  await db.query(`update public.sessions set status = 'completed' where id = $1`, [due[1]]);
  await db.query(`insert into public.commission_history (session_id, session_amount, commission_amount, payment_status) values ($1, 1000, 300, 'pending')`, [due[0]]);
  await changed('a commission row came in between', small);
  await db.query('delete from public.commission_history');

  // Some of the list were paid in the meantime: nothing is saved. Asked of the API, and of the
  // function itself with rows read before the other payout.
  const list = (ids) => mark(GAURI, { sessionIds: ids });
  let b = await koottB([list([due[0]]), ['some', ...list(due).slice(1)], ['one', ...list([due[0]]).slice(1)]]);
  check('a list with one session already paid', [b.mark.status, b.some.status, b.some.body.code, b.one.body.code, (await payouts()).length, (await paidRows()).n], [200, 409, 'PAYOUT_CHANGED', 'ALREADY_PAID', 1, 1]);
  check('and by the function', [await settle(small), (await payouts()).length, (await paidRows()).n], [{ ok: false, reason: 'changed' }, 1, 1]);

  // Paid out: it is not moved. Not yet paid: the new therapist gets their own rate.
  await fill(['noshow', 'package']);
  const INDU = id('therapist Indu');
  const all = async () => (await db.query(`select (select json_agg(s order by s.id) from public.sessions s)::text || (select json_agg(h order by h.id) from public.commission_history h)::text as t`)).rows[0].t;
  const move = (key, handler, session) => [key, handler, { params: { sessionId: session }, body: handler === 'edit' ? { psychologist_id: INDU } : { new_psychologist_id: INDU } }];
  const of = (t) => ({ query: { month: 12, year: 2026, psychologistId: t, dateFrom: '2026-12-01', dateTo: '2026-12-31', status: 'completed' } });
  await koottB([['by hand', 'updateSessionCommission', { params: { sessionId: due[1] }, body: { commission_amount: 100 } }]]);
  b = await koottB([['before', 'getPendingPayouts', of(GAURI)], move('moved', 'edit', due[1]), ['theirs', 'getPendingPayouts', of(INDU)], ['old', 'getPendingPayouts', of(GAURI)]]);
  check('moved before it is paid: ₹900 by hand for one, ₹600 for the other', [data(b.before).payouts[0].pending_payout_amount, b.moved.status, data(b.theirs).payouts[0].pending_payout_amount, data(b.old).payouts[0].pending_payout_amount], [2100, 200, 2700 + 600, 1200]);
  await koottB([mark(GAURI, { month: 12, year: 2026 })]);
  const before = await all();
  b = await koottB([move('transfer', 'transfer', due[0]), move('edit', 'edit', due[2])]);
  check('already paid out: not moved', [b.transfer.status, b.transfer.body.code, b.transfer.body.message, b.edit.status, b.edit.body.code, (await all()) === before], [409, 'SESSION_PAID_OUT', "This session was already paid out to Gauri Noshow, so its therapist can't be changed.", 409, 'SESSION_PAID_OUT', true]);
  await db.query('update public.sessions set psychologist_id = $1 where id = $2', [INDU, due[0]]);
  b = await koottB([['paid', 'getDoctorPayouts', of(GAURI)], ['not', 'getDoctorPayouts', of(INDU)], ['every', 'getDoctorPayouts', { query: { status: 'completed', dateFrom: '2026-12-01', dateTo: '2026-12-31' } }], ['due', 'getPendingPayouts', of(INDU)]]);
  check('moved after it was paid, in older data: it counts for who was paid', [data(b.paid).payouts[0].total_doctor_wallet, data(b.not).payouts, data(b.every).payouts.map((p) => [p.psychologist.first_name, p.total_doctor_wallet]), data(b.due).payouts[0].pending_payout_amount], [1200, [], [['Gauri', 1200]], 3300]);
  await fill(['noshow']);

  // Someone else holds one of the sessions for longer than the function waits.
  await x.query('begin'); await x.query('select 1 from public.sessions where id = $1 for update', [due[2]]);
  let a = await koottB([mark(GAURI, { month: 12, year: 2026 })]);
  await x.query('rollback');
  check('a session held by someone else', [a.mark.status, a.mark.body.code, a.mark.ms >= 4900 && a.mark.ms < 8000, (await payouts()).length], [409, 'PAYOUT_BUSY', true, 0]);

  // Saving the last session fails: the payout goes too.
  await db.query(`create function public.finance_check_refuse() returns trigger language plpgsql as $f$ begin if new.session_id = '${due[2]}' then raise exception 'made to fail'; end if; return new; end $f$`);
  await db.query('create trigger finance_check_refuse before insert or update on public.commission_history for each row execute function public.finance_check_refuse()');
  a = await koottB([mark(GAURI, { month: 12, year: 2026 })]);
  check('a session that cannot be saved', [a.mark.status, (await payouts()).length, (await paidRows()).n], [500, 0, 0]);
  await db.query('drop trigger finance_check_refuse on public.commission_history'); await db.query('drop function public.finance_check_refuse()');

  for (const token of [settings.ANON_TOKEN, stack.roleToken('authenticated', settings.PGRST_JWT_SECRET)]) {
    const res = await fetch(`${settings.DATABASE_API_URL}/rpc/settle_therapist_payout`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ p_psychologist_id: GAURI, p_sessions: small, p_tds_percent: 10, p_payout_date: '2026-12-20', p_notes: 'x', p_user_id: null }) });
    check('anyone but the API is refused', [[401, 403].includes(res.status), (await payouts()).length], [true, 0]);
  }
  await Promise.all([x.end(), y.end()]);
}

/**
 * A session moves to another therapist while it is being paid, on two servers, both ways round.
 * To make them really overlap, a trigger holds one of them inside its own write until the other
 * has started: the move after it has looked and before it saves, or the payout before it ends.
 */
async function moving() {
  const [GAURI, INDU] = [id('therapist Gauri'), id('therapist Indu')];
  const HELD = id('session noshow completed 1');
  const DEC = { month: 12, year: 2026 };
  const now = async () => (await db.query(`select s.psychologist_id as therapist, s.updated_at::text as stamp, (select json_agg(json_build_array(h.psychologist_id, h.payment_status, (h.session_amount - h.commission_amount)::float)) from public.commission_history h where h.session_id = s.id) as rows from public.sessions s where s.id = $1`, [HELD])).rows[0];
  const hold = async (table, when, ms) => {
    await db.query(`create function public.finance_check_hold() returns trigger language plpgsql as $f$ begin perform pg_sleep(${ms / 1000}); return coalesce(new, old); end $f$`);
    await db.query(`create trigger a_finance_check_hold ${when} on public.${table} for each row when (${table === 'sessions' ? `old.id = '${HELD}'` : `old.session_id = '${HELD}'`}) execute function public.finance_check_hold()`);
  };
  const release = async (table) => { await db.query(`drop trigger a_finance_check_hold on public.${table}`); await db.query('drop function public.finance_check_hold()'); };
  const ask = (handler) => ['move', handler, { params: { sessionId: HELD }, body: handler === 'edit' ? { psychologist_id: INDU } : { new_psychologist_id: INDU } }];
  const byHand = ['typed', 'updateSessionCommission', { params: { sessionId: HELD }, body: { commission_amount: 100 } }];

  // Also on a database whose sessions have no updated_at trigger: production's structure lists none.
  for (const [handler, trigger] of [['transfer', true], ['edit', true], ['transfer', false]]) {
    if (!trigger) { await db.query('alter table public.sessions disable trigger trg_sessions_updated_at'); console.log('     without the updated_at trigger'); }
    // The move has looked (not paid) and waits in its delete of Gauri's ₹900 row; she is paid
    // meanwhile. Her payout takes the row lock after it, finds the row gone and marks nothing.
    await fill(['noshow', 'package']);
    await koottB([byHand]);
    const before = await now();
    check(`${handler}: the time of the last change has its microseconds`, /\.\d{4,6}\+/.test(before.stamp), true);
    await hold('commission_history', 'before delete', 3000);
    let at = Date.now() + 4000;
    let [moved, paid] = await Promise.all([koottB([ask(handler)], { at }), koottB([mark(GAURI, DEC)], { at: at + 1200 })]);
    await release('commission_history');
    let after = await now();
    check(`${handler} first, the payout during it: one of them, and nobody is paid twice`, [moved.move.status, paid.mark.status, paid.mark.body.code, after.therapist === INDU, after.rows, (await payouts()).length], [200, 409, 'PAYOUT_CHANGED', true, null, 0]);
    const later = await koottB([mark(INDU, DEC)]);
    check(`${handler} first: the new therapist gets their own ₹600, not the ₹900 typed`, [data(later.mark).total_doctor_wallet, (await now()).rows], [2700 + 600, [[INDU, 'paid', 600]]]);

    // The payout is inside its transaction and has locked the session; the move looks (nothing is
    // committed: not paid), then waits for the lock with its save.
    await fill(['noshow', 'package']);
    await hold('sessions', 'before update', 3000);
    at = Date.now() + 4000;
    [paid, moved] = await Promise.all([koottB([mark(GAURI, DEC)], { at }), koottB([ask(handler)], { at: at + 1200 })]);
    await release('sessions');
    after = await now();
    check(`the payout first, ${handler} during it: refused, and it stays with who was paid`, [paid.mark.status, data(paid.mark).total_doctor_wallet, moved.move.status, moved.move.body.code, after.therapist === GAURI, after.rows, (await payouts()).length], [200, 1800, 409, 'SESSION_CHANGED', true, [[GAURI, 'paid', 600]], 1]);
  }

  await db.query('alter table public.sessions enable trigger trg_sessions_updated_at');

  // Both at the same moment, with nothing held back: always one of the two.
  const seen = {};
  for (let round = 0; round < 6; round += 1) {
    await fill(['noshow', 'package']);
    await koottB([byHand]);
    const at = Date.now() + 3500;
    const [moved, paid] = await Promise.all([koottB([ask(round % 2 ? 'edit' : 'transfer')], { at: at + 10 * round }), koottB([mark(GAURI, DEC)], { at })]);
    const s = await now();
    const settledWith = (s.rows || []).filter((r) => r[1] === 'paid');
    const right = moved.move.status === 200
      ? s.therapist === INDU && !settledWith.length && paid.mark.status === 409
      : moved.move.status === 409 && s.therapist === GAURI && s.rows?.length === 1 && s.rows[0][2] === 900 && (paid.mark.status === 200) === (settledWith.length === 1);
    const how = `move ${moved.move.status}, payout ${paid.mark.status}`;
    seen[how] = (seen[how] || 0) + 1;
    check(`at the same moment, round ${round + 1}: ${how}`, right || { moved: moved.move, paid: paid.mark.body, s }, true);
  }
}

/** What a staff edit and a finance row save when only the changed fields are sent. */
async function editing() {
  const [HELD, NO_SHOW, LATER, FIRST, FOLLOW_UP] = ['noshow completed 1', 'noshow no-show', 'noshow later', 'package 1', 'package 2'].map((k) => id(`session ${k}`));
  const PAYMENT = id('payment');
  await fill(['noshow', 'package']);
  await db.query(`insert into public.payments (id, session_id, client_id, amount, status, payment_method, transaction_id, razorpay_order_id) values ($1, $2, $3, 1000, 'completed', 'upi', 'made-up-1', 'made-up-2')`, [PAYMENT, LATER, id('client noshow')]);
  const edit = (key, sessionId, body, baseUrl = '/api/finance') => [key, 'edit', { params: { sessionId }, body, baseUrl }];
  const save = (key, sessionId, body) => [key, 'updateSessionCommission', { params: { sessionId }, body }];
  const session = async (sessionId) => (await db.query('select status, scheduled_date::text as date, original_scheduled_date::text as original, price::float from public.sessions where id = $1', [sessionId])).rows[0];
  const ledger = async (sessionId) => (await db.query('select session_amount::float as amount, commission_amount::float as koott, payment_status as status from public.commission_history where session_id = $1', [sessionId])).rows;
  const payment = async () => (await db.query('select payment_method, transaction_id, razorpay_order_id from public.payments where id = $1', [PAYMENT])).rows[0];

  let a = await koottB([
    edit('no-show', NO_SHOW, { scheduled_date: '2026-12-09', original_scheduled_date: '' }), edit('booked', LATER, { scheduled_date: '2026-12-29' }, '/api/admin'),
    edit('id', LATER, { transaction_id: null }), edit('stale', LATER, { status: 'booked', status_was: 'booked' }), edit('seen', LATER, { status: 'confirmed', status_was: 'rescheduled' }),
  ]);
  check('a no-show with another date stays a no-show', [a['no-show'].status, await session(NO_SHOW)], [200, { status: 'no_show', date: '2026-12-09', original: '2026-12-09', price: 1000 }]);
  check('a booked one becomes rescheduled', [a.booked.status, a.booked.body.data?.status], [200, 'rescheduled']);
  check('an emptied transaction id alone: saved, the rest stays', [a.id.status, a.id.body.data?.id, await payment()], [200, LATER, { payment_method: 'upi', transaction_id: null, razorpay_order_id: 'made-up-2' }]);
  check('status_was: another by now, and the same', [a.stale.status, a.stale.body.code, a.seen.status, (await session(LATER)).status], [409, 'SESSION_CHANGED', 200, 'confirmed']);

  // Someone else is cancelling the session, not yet committed, when the edit reaches its save.
  for (const [what, body] of [['with status_was', { status: 'rescheduled', status_was: 'confirmed', scheduled_date: '2026-12-30' }], ['with only a date', { scheduled_date: '2026-12-30' }]]) {
    await db.query(`update public.sessions set status = 'confirmed' where id = $1`, [LATER]);
    const other = await connect();
    await other.query('begin'); await other.query(`update public.sessions set status = 'cancelled' where id = $1`, [LATER]);
    const waiting = koottB([edit('late', LATER, body)]);
    let held = 0;
    for (let i = 0; i < 100 && !held; i += 1) {
      await new Promise((r) => { setTimeout(r, 100); });
      held = (await db.query(`select count(*)::int as n from pg_locks where not granted`)).rows[0].n;
    }
    await other.query('commit'); await other.end();
    a = await waiting;
    check(`cancelled while it is saved, ${what}: it waited, and nothing is saved`, [held > 0, a.late.status, a.late.body.code, await session(LATER)], [true, 409, 'SESSION_CHANGED', { status: 'cancelled', date: '2026-12-29', original: '2026-12-28', price: 1000 }]);
  }

  await db.query('update public.sessions set price = 2700 where id = $1', [FIRST]); // sold for what the therapist gets
  a = await koottB([save('raised', id('session package 3'), { commission_amount: -100 }), save('paid', FOLLOW_UP, { commission_amount: 0, payout_status: 'paid' }), save('wrong', HELD, { session_amount: 1000, commission_amount: 265.45, doctor_wallet: 734.54 }), save('right', HELD, { session_amount: 1000, commission_amount: 265.45, doctor_wallet: 734.55 })]);
  check('a package follow-up of ₹900, paid with Koott at ₹0', [a.paid.status, await ledger(FOLLOW_UP), (await session(FOLLOW_UP)).price], [200, [{ amount: 900, koott: 0, status: 'paid' }], 0]);
  check('and one with Koott at −₹100', [data(a.raised).doctor_wallet, await ledger(id('session package 3')), (await session(id('session package 3'))).price, (await session(FIRST)).price], [1000, [{ amount: 900, koott: -100, status: 'pending' }], 0, 2700]);
  check("the therapist's amount: refused one paisa off, else saved", [a.wrong.status, a.wrong.body.code, a.right.status, await ledger(HELD)], [400, 'AMOUNTS_DO_NOT_MATCH', 200, [{ amount: 1000, koott: 265.45, status: 'pending' }]]);

  await koottB([save('settled', HELD, { commission_amount: 265.45, payout_status: 'paid' })]);
  await db.query(`update public.sessions set status = 'cancelled' where id = $1`, [HELD]);
  a = await koottB([save('paid', HELD, { commission_amount: 0, payout_status: 'paid' }), save('changed', HELD, { commission_amount: 400 }), save('back', HELD, { commission_amount: 0, payout_status: 'pending' })]);
  check('cancelled: paid and other amounts are refused, back to pending is saved', [a.paid.body.code, a.changed.body.code, a.back.status, await ledger(HELD)], ['SESSION_NOT_PAID', 'SESSION_NOT_PAID', 200, [{ amount: 1000, koott: 265.45, status: 'pending' }]]);
}

/** As production's: no unique key on session_id, no session date or company revenue on the rows. */
async function likeProduction() {
  await db.query('drop index if exists public.commission_history_session_uniq');
  await db.query('alter table public.commission_history drop column session_date, drop column company_revenue, drop column net_company_revenue');
  await db.query(`notify pgrst, 'reload schema'`);
  await new Promise((r) => { setTimeout(r, 1500); });
  await fill(['months'], (rows) => rows.commission_history.forEach((h) => { delete h.session_date; delete h.company_revenue; delete h.net_company_revenue; }));
  const a = await koottB([mark(ASHA, range('2026-10')), ...questionsFor('2026-10', range('2026-10'))]);
  check('commission rows as in production: one therapist paid', pick(data(a.mark), ['session_count', 'net_payout']), { session_count: 350, net_payout: 189000 });
  agree('and October still agrees', screens('2026-10', a, 'Oct 2026'), [1400, 1400000, 840000, 560000]);
}

async function main() {
  const [tableFile] = process.argv.slice(2);
  const quiet = { stdio: ['ignore', 'ignore', 'inherit'] };
  try {
    settings = stack.start(CHECK, quiet);
    db = await connect();
    await db.query('set role koott_owner');
    const parts = { totals: () => totals(tableFile), smallCases, settling, moving, editing, likeProduction };
    const only = process.env.FINANCE_CHECK_ONLY;
    for (const [name, part] of Object.entries(parts)) if (!only || only.split(',').includes(name)) await part();
  } finally {
    if (db) await db.end().catch(() => {});
    stack.remove(CHECK, quiet);
    fs.rmSync(WORK, { recursive: true });
  }
  console.log(failed ? `\n${failed} failed` : '\nall passed');
  process.exitCode = failed ? 1 : 0;
}
main().catch((error) => { console.error(error.message); process.exitCode = 1; });
