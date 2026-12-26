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
 * runs those parts alone (totals, smallCases, settling, moving, boundaries, editing, waiting, tooHigh, likeProduction). Exit 0 when all pass.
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
    // The move has looked (not paid) and is inside its save of the session; Gauri is paid
    // meanwhile. Her payout still reads the session as hers, waits for the lock, finds it moved and
    // marks nothing.
    await fill(['noshow', 'package']);
    await koottB([byHand]);
    const before = await now();
    check(`${handler}: the time of the last change has its microseconds`, /\.\d{4,6}\+/.test(before.stamp), true);
    await hold('sessions', 'before update', 3000);
    let at = Date.now() + 4000;
    let [moved, paid] = await Promise.all([koottB([ask(handler)], { at }), koottB([mark(GAURI, DEC)], { at: at + 1200 })]);
    await release('sessions');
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

/**
 * A payout, a move and a typed amount, the second let in before every call to the database that the
 * first one makes. On koott-b's own database, and as production's: without the updated_at trigger
 * and without the unique key on commission_history.session_id.
 */
async function boundaries() {
  const [GAURI, FARAH] = ['Gauri', 'Farah'].map((n) => id(`therapist ${n}`));
  const MOST = 45; // more calls than any of them makes
  const TYPED = [0, 633.33, 900];
  const pay = (who) => ['markPayoutAsPaid', { body: { psychologist_id: who, sessionIds: ['$S'] } }];
  const type = (wallet) => ['updateSessionCommission', { params: { sessionId: '$S' }, body: { session_amount: 1000, commission_amount: Math.round((1000 - wallet) * 100) / 100 } }];
  const MOVES = {
    transfer: ['transfer', { params: { sessionId: '$S' }, body: { new_psychologist_id: FARAH } }],
    edit: ['edit', { params: { sessionId: '$S' }, body: { psychologist_id: FARAH } }],
  };
  // [name, the amount typed before, outer, inner, the amounts either may leave behind for Gauri]
  const cases = [
    ...Object.entries(MOVES).flatMap(([name, move]) => TYPED.flatMap((w) => [
      [`${name}, Gauri's payout in between, ₹${w} typed`, w, move, pay(GAURI), [w]],
      [`${name}, Farah's payout in between, ₹${w} typed`, w, move, pay(FARAH), [w]],
      [`Gauri's payout, ${name} in between, ₹${w} typed`, w, pay(GAURI), move, [w]],
    ])),
    ...TYPED.flatMap((w) => [
      [`₹${w} typed, Gauri's payout in between`, 500, type(w), pay(GAURI), [500, w]],
      [`Gauri's payout, ₹${w} typed in between`, 500, pay(GAURI), type(w), [500, w]],
      [`₹${w} typed, a transfer in between`, 500, type(w), MOVES.transfer, [500, w]],
      [`₹${w} typed for the first time, a payout in between`, null, type(w), pay(GAURI), [600, w]],
      [`₹${w} typed, ₹450 typed in between`, 500, type(w), type(450), [450, w]],
    ]),
  ];
  const keyOf = (c, k) => id(`session between ${c} ${k}`);
  for (const likeProd of [false, true]) {
    if (likeProd) {
      await db.query('alter table public.sessions disable trigger trg_sessions_updated_at');
      await db.query('drop index public.commission_history_session_uniq');
    }
    const where = likeProd ? 'as production' : "koott-b's own";
    await fill(['noshow'], (rows) => {
      const farah = { id: FARAH, first_name: 'Farah', last_name: 'Other', email: 'farah@therapist.example.test', is_active: true };
      rows.psychologists.push(farah);
      rows.doctor_commissions.push(seed.rate(farah, { ...seed.SINGLE, doctor_commission_first_session: 700, doctor_commission_followup: 700 }));
      cases.forEach(([, before], c) => Array.from({ length: MOST }, (_, k) => k).forEach((k) => {
        // A time of day each, so that no two overlap when they move to Farah.
        const minute = c * MOST + k;
        const s = seed.session(`between ${c} ${k}`, { psychologist_id: GAURI, client_id: id('client noshow'), ...seed.on(`2026-12-${String(1 + Math.floor(minute / 24)).padStart(2, '0')}`), scheduled_time: `${String(minute % 24).padStart(2, '0')}:00:00` });
        if (minute >= 24 * 19) Object.assign(s, seed.on(`2025-${String(1 + Math.floor((minute - 456) / 672)).padStart(2, '0')}-${String(1 + (Math.floor((minute - 456) / 24) % 28)).padStart(2, '0')}`), { scheduled_time: `${String(minute % 24).padStart(2, '0')}:00:00` });
        rows.sessions.push(s);
        if (before !== null) rows.commission_history.push({ id: id(`ledger ${s.id}`), session_id: s.id, psychologist_id: GAURI, payment_id: null, session_amount: 1000, commission_amount: 1000 - before, company_revenue: null, net_company_revenue: null, payment_status: 'pending', session_date: null, notes: 'MANUAL_COMMISSION_EDIT', created_at: s.created_at });
      }));
    });
    // Two processes, each with half of the cases: no two cases share a session.
    const halves = await Promise.all([0, 1].map((half) => koottB(cases.map(([name, , outer, inner], c) => [name, 'between', { outer, inner, sessions: Array.from({ length: MOST }, (_, k) => keyOf(c, k)) }]).filter((_, c) => c % 2 === half))));
    const all = Object.assign({}, ...halves);
    const state = async () => new Map((await db.query(`select s.id, s.psychologist_id as therapist, coalesce((select json_agg(json_build_array(h.psychologist_id, h.payment_status, (h.session_amount - h.commission_amount)::float)) from public.commission_history h where h.session_id = s.id), '[]') as rows from public.sessions s`)).rows.map((r) => [r.id, r]));
    const after = await state();
    // Whoever is still owed is paid now, to see that nothing is in the way and what it comes to.
    const open = cases.flatMap(([name]) => all[name].answers.map((a) => a.session)).filter((s) => !after.get(s).rows.some((r) => r[1] === 'paid'));
    const late = await koottB(open.map((s) => { const [handler, request] = pay(after.get(s).therapist); return [s, handler, JSON.parse(JSON.stringify(request).replaceAll('$S', s))]; }));
    const end = await state();
    let calls = 0;
    for (const [name, , outer, inner, amounts] of cases) {
      const wrong = [];
      all[name].answers.forEach((a, k) => {
        const [was, is] = [after.get(a.session), end.get(a.session)];
        const asked = [[outer, a.outer], [inner, a.inner]];
        const ok = (handler) => asked.some(([request, answer]) => request[0] === handler && answer.status === 200);
        const moves = asked.filter(([request]) => ['transfer', 'edit'].includes(request[0]));
        const paid = is.rows.filter((r) => r[1] === 'paid');
        const typedNow = asked.filter(([request, answer]) => request[0] === 'updateSessionCommission' && answer.status === 200).map(([request]) => Math.round((1000 - request[1].body.commission_amount) * 100) / 100);
        const allowed = is.therapist === FARAH ? [700, ...typedNow] : (typedNow.length ? typedNow : amounts.slice(0, 1));
        const problems = [
          asked.every(([, answer]) => [200, 409].includes(answer.status) || answer.body.code === 'NOTHING_TO_PAY') || 'an answer other than 200, 409 or nothing to pay',
          asked.every(([, answer]) => answer.status === 200 || ['SESSION_CHANGED', 'SESSION_PAID_OUT', 'PAYOUT_CHANGED', 'ALREADY_PAID', 'NOTHING_TO_PAY'].includes(answer.body.code)) || 'a refusal without a code',
          asked.some(([, answer]) => answer.status === 200) || 'both refused',
          (moves.length ? (was.therapist === FARAH) === moves.some(([, answer]) => answer.status === 200) : was.therapist === GAURI) || 'the move is not what was answered',
          (was.rows.some((r) => r[1] === 'paid')) === ok('markPayoutAsPaid') || 'the payout is not what was answered',
          (ok('markPayoutAsPaid') || late[a.session].status === 200) || 'a later payout is refused',
          paid.length === 1 || 'not paid once',
          paid[0]?.[0] === is.therapist || 'someone else was paid',
          allowed.includes(paid[0]?.[2]) || `paid ₹${paid[0]?.[2]}, not one of ${allowed}`,
          is.rows.filter((r) => r[0] === is.therapist).length === 1 || 'two rows for one therapist',
        ].filter((p) => p !== true);
        if (problems.length) wrong.push([k + 1, a.outer.status, a.outer.body.code, a.inner.status, a.inner.body.code, ...problems]);
      });
      calls += all[name].answers.length;
      check(`${where}: ${name}, at each of ${all[name].answers.length} calls`, [all[name].answers.length > 5, wrong], [true, []]);
    }
    console.log(`     ${calls} times one inside the other`);
  }

  // Deleting the last therapist's row fails after the session has moved.
  for (const likeProd of [true, false]) {
    if (!likeProd) {
      await db.query('truncate public.commission_history');
      await db.query('create unique index commission_history_session_uniq on public.commission_history (session_id)');
      await db.query('alter table public.sessions enable trigger trg_sessions_updated_at');
    }
    const where = likeProd ? 'as production' : "koott-b's own";
    const S = id('session noshow completed 1');
    const of = (request) => JSON.parse(JSON.stringify(request).replaceAll('$S', S));
    const back = ['transfer', { params: { sessionId: S }, body: { new_psychologist_id: GAURI } }];
    const due = (who) => ['getPendingPayouts', { query: { month: 12, year: 2026, psychologistId: who } }];
    const rows = async () => (await db.query('select psychologist_id, payment_status, (session_amount - commission_amount)::float as share from public.commission_history where session_id = $1 order by share', [S])).rows.map(Object.values);
    const shown = (a) => data(a).payouts.flatMap((p) => p.session_details).filter((d) => d.session_id === S).map((d) => d.doctor_wallet);
    const refuse = async (on) => {
      if (!on) { await db.query('drop trigger finance_check_refuse on public.commission_history'); await db.query('drop function public.finance_check_refuse()'); return; }
      await db.query(`create function public.finance_check_refuse() returns trigger language plpgsql as $f$ begin raise exception 'made to fail'; end $f$`);
      await db.query('create trigger finance_check_refuse before delete on public.commission_history for each row execute function public.finance_check_refuse()');
    };
    for (const [name, move] of Object.entries(MOVES)) for (const wallet of TYPED) {
      await fill(['noshow'], (r) => {
        const farah = { id: FARAH, first_name: 'Farah', last_name: 'Other', email: 'farah@therapist.example.test', is_active: true };
        r.psychologists.push(farah);
        r.doctor_commissions.push(seed.rate(farah, { ...seed.SINGLE, doctor_commission_first_session: 700, doctor_commission_followup: 700 }));
      });
      await koottB([['typed', ...of(type(wallet))]]);
      await refuse(true);
      let a = await koottB([['moved', ...of(move)], ['farah', ...due(FARAH)], ['gauri', ...due(GAURI)], ['back', ...back]]);
      check(`${where}: ${name}, the row of ₹${wallet} cannot be deleted: moved, and the row counts for nobody`, [a.moved.status, shown(a.farah), shown(a.gauri), await rows()], [200, [700], [], [[GAURI, 'pending', wallet]]]);
      check('  and it does not go back while that row would count again', [a.back.status, (await db.query('select psychologist_id from public.sessions where id = $1', [S])).rows[0].psychologist_id], [500, FARAH]);
      await refuse(false);
      if (wallet === 900) {
        a = await koottB([['paid', ...of(pay(FARAH))], ['farah', 'getDoctorPayouts', { query: { status: 'completed', dateFrom: '2026-12-01', dateTo: '2026-12-31' } }]]);
        check('  the new therapist is paid ₹700, once', [a.paid.status, data(a.paid).total_doctor_wallet, data(a.farah).payouts.map((p) => p.total_doctor_wallet), (await rows()).filter((r) => r[1] === 'paid')], [200, 700, [700], [[FARAH, 'paid', 700]]]);
      } else {
        a = await koottB([['back', ...back], ['gauri', ...due(GAURI)], ['paid', ...of(pay(GAURI))]]);
        check('  back with Gauri: her rate, not the amount typed before', [a.back.status, shown(a.gauri), data(a.paid).total_doctor_wallet, await rows()], [200, [600], 600, [[GAURI, 'paid', 600]]]);
      }
    }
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

  // ₹0 typed on the session that carries the package's ₹4,500.
  await fill(['noshow', 'package']);
  const INDU = id('therapist Indu');
  const due = ['due', 'getPendingPayouts', { query: { month: 12, year: 2026, psychologistId: INDU } }];
  a = await koottB([save('zero', FIRST, { session_amount: 0, commission_amount: 0, doctor_wallet: 0 }), due, ['pay', 'markPayoutAsPaid', { body: { psychologist_id: INDU, sessionIds: [FIRST, FOLLOW_UP] } }]]);
  check("₹0 typed on a package's first session: ₹0 is shown and paid, and the price stays", [a.zero.status, data(a.due).payouts[0].session_details.map((d) => d.doctor_wallet), data(a.pay).total_doctor_wallet, await ledger(FIRST), (await session(FIRST)).price], [200, [0, 900, 900], 900, [{ amount: 0, koott: 0, status: 'paid' }], 4500]);

  await koottB([save('settled', HELD, { session_amount: 1000, commission_amount: 265.45, payout_status: 'paid' })]);
  await db.query(`update public.sessions set status = 'cancelled' where id = $1`, [HELD]);
  a = await koottB([save('paid', HELD, { commission_amount: 0, payout_status: 'paid' }), save('changed', HELD, { commission_amount: 400 }), save('back', HELD, { commission_amount: 0, payout_status: 'pending' })]);
  check('cancelled: paid and other amounts are refused, back to pending is saved', [a.paid.body.code, a.changed.body.code, a.back.status, await ledger(HELD)], ['SESSION_NOT_PAID', 'SESSION_NOT_PAID', 200, [{ amount: 1000, koott: 265.45, status: 'pending' }]]);
}

/** Payouts that wait because no rate is entered (story 5.8), while the rate is typed and while two people pay. */
async function waiting() {
  const PEOPLE = Array.from({ length: 40 }, (_, i) => id(`therapist waits ${i}`));
  const [open, sure] = [(t) => id(`session open ${t}`), (t) => id(`session sure ${t}`)];
  const load = () => fill([], (rows) => {
    rows.clients.push({ id: id('client waits'), user_id: null, first_name: 'Nila', last_name: 'Varghese', email: null, phone_number: null, child_name: null, created_at: '2025-01-10T10:00:00+05:30' });
    PEOPLE.forEach((t, i) => {
      rows.psychologists.push({ id: t, first_name: `W${i}`, last_name: 'Waits', email: `waits${i}@therapist.example.test`, is_active: true });
      // One of ₹1,000 without a rate, half of them with the row an older koott-b wrote; one of ₹700 that is typed on the session.
      rows.sessions.push({ ...seed.session('x', { id: open(t), psychologist_id: t, client_id: id('client waits'), ...seed.on('2026-12-02') }) });
      rows.sessions.push({ ...seed.session('x', { id: sure(t), psychologist_id: t, client_id: id('client waits'), ...seed.on('2026-12-03'), therapist_commission: 700 }) });
      if (i % 2) rows.commission_history.push({ id: id(`ledger waits ${t}`), session_id: open(t), psychologist_id: t, payment_id: null, session_amount: 1000, commission_amount: 0, company_revenue: null, net_company_revenue: null, payment_status: 'pending', session_date: null, notes: null, created_at: '2026-12-02T12:00:00+05:30' });
    });
  });
  const DEC = { month: 12, year: 2026 };
  const pays = ['markPayoutAsPaid', { body: { psychologist_id: '$S', ...DEC } }];
  // From a later day on than the sessions were held.
  const rate = ['updateCommissionRate', { params: { psychologistId: '$S' }, body: { commission_amounts: { individual: 400 }, doctor_commission_first_session: 600, doctor_commission_followup: 600, effective_from: '2026-12-19' } }];
  const paidTo = async () => new Map((await db.query("select h.session_id as id, (h.session_amount - h.commission_amount)::float as amount from public.commission_history h where h.payment_status = 'paid'")).rows.map((r) => [r.id, r.amount]));
  const booked = async () => (await db.query('select psychologist_id as t, count(*)::int as n from public.payouts group by 1')).rows;

  await load();
  const { typed: { answers } } = await koottB([['typed', 'between', { outer: pays, inner: rate, sessions: PEOPLE }]]);
  let [paid, first] = [await paidTo(), 0];
  const wrong = answers.filter(({ session: t, outer, inner }) => {
    const seen = paid.has(open(t));
    first += seen ? 1 : 0;
    const said = outer.status === 200 && pick(outer.body.data, ['session_count', 'total_doctor_wallet', 'waiting_sessions']);
    const want = seen ? { session_count: 2, total_doctor_wallet: 1300, waiting_sessions: 0 } : { session_count: 1, total_doctor_wallet: 700, waiting_sessions: 1 };
    // It may be refused because a row changed under it; then nothing is marked.
    const good = outer.status === 200 ? JSON.stringify(said) === JSON.stringify(want) && paid.get(sure(t)) === 700 && (!seen || paid.get(open(t)) === 600) : outer.status === 409 && !paid.has(sure(t)) && !seen;
    return !good || inner.status !== 200;
  });
  console.log(`     the rate entered before each of ${answers.length} calls of Mark as paid: ${first} times it was still seen`);
  check('the rate typed while the payout is made: paid at the rate, or left waiting, never the whole price', [answers.length > 5, first > 0, first < answers.length, wrong], [true, true, true, []]);
  const rest = answers.map((a) => a.session);
  const again = await koottB(rest.map((t) => [t, pays[0], { body: { psychologist_id: t, ...DEC } }]));
  paid = await paidTo();
  check('what was left goes on by itself, at the rate, though it holds from a later day', [Object.values(again).every((a) => [200, 409].includes(a.status)), rest.filter((t) => paid.get(open(t)) !== 600 || paid.get(sure(t)) !== 700)], [true, []]);

  await load();
  for (const t of PEOPLE.slice(0, 6)) {
    const at = Date.now() + 4000;
    const both = await Promise.all([1, 2].map(() => koottB([['mark', pays[0], { body: { psychologist_id: t, ...DEC } }]], { at })));
    const codes = both.map((b) => b.mark.body.code || b.mark.status).sort();
    paid = await paidTo();
    check('two people at the same moment: the sure one is paid once, the waiting one by nobody', [codes[0], ['ALREADY_PAID', 'NO_RATE_ENTERED', 'PAYOUT_CHANGED', 'PAYOUT_BUSY'].includes(codes[1]), paid.get(sure(t)), paid.has(open(t)), (await booked()).find((b) => b.t === t)?.n], [200, true, 700, false, 1]);
  }
  const t = PEOPLE[7];
  const b = await koottB([['list', pays[0], { body: { psychologist_id: t, sessionIds: [open(t), sure(t)] } }], ['alone', pays[0], { body: { psychologist_id: t, sessionIds: [open(t)] } }]]);
  check('a list with a waiting one: refused whole', [b.list.status, b.list.body.code, b.alone.body.code, (await paidTo()).has(sure(t))], [409, 'NO_RATE_ENTERED', 'NO_RATE_ENTERED', false]);

  // Only Koott's part of a package of three at ₹4,000 is entered: paid in any order, the shares are what was paid.
  for (const [i, [koott, order]] of [[0, [1, 2, 3]], [900, [3, 1, 2]], [900, [2, 3, 1]]].entries()) {
    const of = (n) => id(`session thirds ${n}`);
    await fill([], (rows) => {
      rows.clients.push({ id: id('client waits'), user_id: null, first_name: 'Nila', last_name: 'Varghese', email: null, phone_number: null, child_name: null, created_at: '2025-01-10T10:00:00+05:30' });
      const who = { id: PEOPLE[0], first_name: 'W0', last_name: 'Waits', email: 'waits0@therapist.example.test', is_active: true };
      rows.psychologists.push(who);
      rows.doctor_commissions.push(seed.rate(who, { doctor_commission_first_session: null, doctor_commission_followup: null, commission_amounts: { package_3: koott } }));
      [1, 2, 3].forEach((n) => rows.sessions.push(seed.session('x', { id: of(n), psychologist_id: who.id, client_id: id('client waits'), session_type: 'Package Session', package_group_id: id('purchase thirds'), session_count: 3, package_session_number: n, price: n === 1 ? 4000 : 0, ...seed.on(`2026-12-0${n}`) })));
    });
    for (const n of order) await koottB([['one', pays[0], { body: { psychologist_id: PEOPLE[0], sessionIds: [of(n)] } }]]);
    const { rows: [all] } = await db.query("select count(*)::int as n, sum(session_amount)::float as paid, sum(commission_amount)::float as koott, max(session_amount - commission_amount)::float as most from public.commission_history where payment_status = 'paid'");
    check(`Koott's part ₹${koott} of ₹4,000 for three, paid in the order ${order}: they add up`, all, { n: 3, paid: 4000, koott, most: i ? 1033.34 : 1333.34 });
  }

  // The same package at ₹4,500 with Koott's part 900, one of it settled by an older koott-b or by the old system: the
  // therapists' money is 3,600, and 1,200 is each one's own part. [what is stored, what the two others are paid, sums]
  for (const [what, settled, each, sums] of [
    ['the whole price, most to Koott', [1, 4500, 3300], [1200, 1200], [4500, 900]], ['more than its share of the price', [1, 2300, 1100], [1200, 1200], [4500, 900]],
    ['₹0', [2, 0, 0], [1200, 1200], [4500, 2100]], ['most to the therapist', [1, 4500, 1200], [150, 150], [4500, 900]],
    ['nothing: its price is gone and there is no payment', null, [], [0, 0]],
  ]) {
    const of = (n) => id(`session thirds ${n}`);
    await fill([], (rows) => {
      rows.clients.push({ id: id('client waits'), user_id: null, first_name: 'Nila', last_name: 'Varghese', email: null, phone_number: null, child_name: null, created_at: '2025-01-10T10:00:00+05:30' });
      const who = { id: PEOPLE[0], first_name: 'W0', last_name: 'Waits', email: 'waits0@therapist.example.test', is_active: true };
      rows.psychologists.push(who);
      rows.doctor_commissions.push(seed.rate(who, { doctor_commission_first_session: null, doctor_commission_followup: null, commission_amounts: { package_3: 900 } }));
      [1, 2, 3].forEach((n) => rows.sessions.push(seed.session('x', { id: of(n), psychologist_id: who.id, client_id: id('client waits'), session_type: 'Package Session', package_group_id: id('purchase thirds'), session_count: 3, package_session_number: n, price: n === 1 && settled ? 4500 : 0, ...seed.on(`2026-12-0${n}`) })));
      if (settled) rows.commission_history.push({ id: id('ledger thirds'), session_id: of(settled[0]), psychologist_id: who.id, session_amount: settled[1], commission_amount: settled[2], payment_status: 'paid', created_at: '2026-12-10T09:00:00+05:30' });
    });
    const open = [3, 2, 1].filter((n) => n !== settled?.[0]);
    const answers = [];
    for (const n of open) answers.push((await koottB([['one', pays[0], { body: { psychologist_id: PEOPLE[0], sessionIds: [of(n)] } }]])).one);
    const { rows } = await db.query("select session_id as id, session_amount::float as paid, commission_amount::float as koott from public.commission_history where payment_status = 'paid'");
    const total = (k) => Math.round(rows.reduce((t, r) => t + r[k] * 100, 0)) / 100;
    check(`beside one settled at ${what}`, [answers.map((x) => x.body.code || x.status), rows.filter((r) => open.some((n) => of(n) === r.id)).map((r) => Math.round((r.paid - r.koott) * 100) / 100), total('paid'), total('koott')],
      [open.map(() => (settled ? 200 : 'NO_RATE_ENTERED')), each, ...sums]);
  }
}

/** amounts-too-high.sql: the list for finance, and its last figure against the API's own answer. */
async function tooHigh() {
  const file = fs.readFileSync(path.join(__dirname, 'amounts-too-high.sql'), 'utf8');
  const limit = 'where greatest(amount_stored, new_api_pays) > 1.5 * rate';
  const run = async (sql) => {
    const c = await connect();
    try {
      const answers = [].concat(await c.query(sql));
      const write = async (text) => c.query(text).then(() => 'done', (e) => e.code);
      const later = await write('update public.sessions set price = 1 where false');
      const inside = await write(sql.replace(/\ncommit;\s*$/, '\nupdate public.sessions set price = 1 where false;\ncommit;'));
      return { rows: answers.find((x) => x.command === 'SELECT').rows, writes: { inside, later } };
    } finally { await c.end(); }
  };
  const KIND = {
    single: {}, 'single with a plan': { package_id: id('plan single') }, couple: { session_type: 'Couple Session' }, 'one session of a couple plan': { package_id: id('plan one couple') }, 'old, without a type': { session_type: null, package_id: id('plan package') },
    package: { session_type: 'Package Session', package_id: id('plan package'), session_count: 3 }, 'couple package': { session_type: 'Couple Package', package_id: id('plan couple'), session_count: 3 },
  };
  const names = {};
  const fillRows = (withWix) => fill(['noshow', 'couple', 'package'], (rows) => {
    const [GAURI, HEMA, INDU] = ['Gauri', 'Hema', 'Indu'].map((n) => id(`therapist ${n}`));
    const more = [['Nora', null], ['Omana', { doctor_commission_first_session: 1250, doctor_commission_followup: 1300, doctor_commission_individual: 1500, commission_amounts: { individual: 500, package_3: 1100 }, doctor_commission_packages: { package_3_first_session: 3850, package_3_followup: 3900, couple_followup: 1400 } }]]
      .map(([first, sheet]) => { const t = { id: id(`therapist ${first}`), first_name: first, last_name: 'Rows', email: `${first.toLowerCase()}@therapist.example.test`, is_active: true }; rows.psychologists.push(t); if (sheet) rows.doctor_commissions.push(seed.rate(t, sheet)); return t.id; });
    rows.doctor_commissions.find((d) => d.psychologist_id === HEMA).doctor_commission_packages.couple_followup = 0; // a typed 0 pays nothing
    // Gauri's sheet is older than every session, Hema's was changed in place among them, the others were made among them.
    rows.doctor_commissions.forEach((d) => { const at = '2026-01-01T00:00:00+05:30'; Object.assign(d, { [GAURI]: { created_at: at, updated_at: at }, [HEMA]: { created_at: at, updated_at: '2026-12-10T00:00:00+05:30' } }[d.psychologist_id] || { created_at: '2026-12-09T00:00:00+05:30', updated_at: '2026-12-09T00:00:00+05:30' }); });
    rows.packages.push({ id: id('plan one couple'), psychologist_id: HEMA, name: 'Couple', package_type: 'couple', session_count: 1, price: 2500 });
    rows.packages.push({ id: id('plan single'), psychologist_id: GAURI, name: 'Individual', package_type: 'individual', session_count: 1, price: 1000 });
    if (withWix) seed.build(['couple', 'wix']).sessions.filter((s) => s.wix_payload).forEach((w) => { rows.sessions.find((s) => s.id === w.id).wix_payload = w.wix_payload; });
    let n = 0;
    const add = (name, over, row, client = 'client noshow') => {
      n += 1;
      const s = seed.session(`list ${n}`, { psychologist_id: GAURI, client_id: id(client), ...seed.on(`2026-12-${String(1 + (n % 19)).padStart(2, '0')}`), ...over });
      rows.sessions.push(s);
      if (name) names[s.id] = name;
      if (row) rows.commission_history.push({ id: id(`ledger list ${n}`), session_id: s.id, psychologist_id: s.psychologist_id, payment_id: null, session_amount: 1000, commission_amount: 400, company_revenue: null, net_company_revenue: null, payment_status: 'pending', session_date: null, notes: null, created_at: s.created_at, ...row });
    };
    const HAND = { notes: 'MANUAL_COMMISSION_EDIT' };
    const PART = { ...KIND.package, psychologist_id: INDU };
    // To be listed.
    add('₹3,850 on a ₹1,000 session', KIND['single with a plan'], { commission_amount: -2850 });
    add('the same, typed by hand', {}, { commission_amount: -2850, ...HAND });
    add('a whole package on one session', { ...PART, price: 4500, package_session_number: 1, package_group_id: id('purchase whole') }, { session_amount: 4500, commission_amount: 1800 });
    add('no rate sheet', { psychologist_id: more[0] }, {});
    add('no rate sheet, all of it to the therapist', { psychologist_id: more[0] }, { commission_amount: 0 });
    add('₹3,850 on an old sheet', { ...seed.on('2025-11-10') }, { commission_amount: -2850 });
    // The amount stands on the session: without a row, with one that says nothing, or next to another therapist's.
    const ON = { therapist_commission: 3850 };
    add('₹3,850 on the session, no row', ON);
    add('the same, a package', { ...PART, ...ON, price: 4500, package_session_number: 1 });
    add('the same, with a row of 0/0', { ...ON, price: 0 }, { session_amount: 0, commission_amount: 0 });
    add("the same, with another therapist's row", ON, { psychologist_id: INDU });
    add('the same, no rate sheet', { ...ON, psychologist_id: more[0] });
    // Not to be listed: innocent ones …
    add('no row, at the rate', {});
    add('no row, below the couple rate', { ...KIND.couple, psychologist_id: more[1], price: 700 });
    add('just above the rate on the session', { therapist_commission: 650 });
    add('the row counts, not the session', ON, {});
    ['cancelled', 'refunded', 'booked'].forEach((status) => add(`${status}, amount on the session`, { ...ON, status }));
    add('no therapist', { ...ON, psychologist_id: null });
    add('at the rate', {}, {});
    add('a package session at its share', { ...PART, price: 0, package_session_number: 2, package_group_id: id('purchase whole') }, { session_amount: 1500, commission_amount: 600 });
    add('a couple rate', { ...KIND.couple, psychologist_id: more[1], price: 2000 }, { session_amount: 2000, commission_amount: 500 });
    add('a couple package session of Wix', { ...KIND['couple package'], psychologist_id: HEMA, price: 0, package_session_number: 2, package_group_id: id('purchase couple') }, { session_amount: 1500, commission_amount: 600 });
    add('typed by hand just above the rate', {}, { commission_amount: 350, ...HAND });
    add('typed by hand, ₹0', {}, { session_amount: 0, commission_amount: 0, ...HAND });
    // … and too high, but not going to be paid.
    add('paid', {}, { commission_amount: -2850, payment_status: 'paid' });
    ['cancelled', 'canceled', 'refunded', 'booked'].forEach((status) => add(status, { status }, { commission_amount: -2850 }));
    add("another therapist's old row", {}, { commission_amount: -2850, psychologist_id: INDU });
    add('an assessment', { session_type: 'free_assessment' }, { commission_amount: -2850 });
    // Packages of which only Koott's part is entered: each order of the price, one given back or paid, and what an older koott-b wrote.
    const koottOnly = { id: id('therapist Pia'), first_name: 'Pia', last_name: 'Rows', email: 'pia@therapist.example.test', is_active: true };
    rows.psychologists.push(koottOnly);
    rows.doctor_commissions.push({ ...seed.rate(koottOnly, { doctor_commission_first_session: null, doctor_commission_followup: null, commission_amounts: { package_3: 900, couple_package_3: 0 } }), created_at: '2026-12-05T00:00:00+05:30', updated_at: '2026-12-05T00:00:00+05:30' });
    // The tables are filled in this order, and a session names its payment.
    const after = ['sessions', 'commission_history'].map((t) => [t, rows[t]]);
    after.forEach(([t]) => delete rows[t]);
    Object.assign(rows, { payments: [] }, Object.fromEntries(after));
    let bought = 0;
    for (const kind of ['package', 'couple package']) for (const priced of [1, 3]) for (const price of [4500, 4000.01, 0]) for (const odd of ['none', 'cancelled', 'cancelled at ₹0', 'refunded, booked again', 'paid', 'paid whole', 'written', 'on the session', 'by hand', 'another therapist',
      'paid, most to Koott', 'paid, most to the therapist', 'paid at ₹0 to another', 'paid, given back', 'paid, given back, booked again', 'paid and typed', 'paid, a next one cancelled', 'without its purchase',
      'stored, all their money', 'stored, the whole price', 'stored, a third', 'stored, a third and nothing', 'stored, nothing left', 'stored on a next one', 'stored, not held yet', "from before Koott's part", 'all of it for Koott, from before it']) {
      bought += 1;
      const payment_id = id(`payment thirds ${bought}`);
      rows.payments.push({ id: payment_id, session_id: null, client_id: id('client noshow'), ...(bought % 4 ? { amount: 4720, tax_amount: bought % 2 ? 720 : 0, tax_mode: bought % 2 ? 'added' : null } : { amount: 0, tax_amount: 0, tax_mode: null }), status: bought % 5 ? (bought % 7 ? 'success' : 'pending') : 'refunded' });
      const one = (k, over, row) => add(null, { ...KIND[kind], psychologist_id: koottOnly.id, package_group_id: odd === 'without its purchase' ? null : id(`purchase thirds ${bought}`), package_session_number: k, price: k === priced ? price : 0, payment_id: k === priced ? payment_id : null, ...over }, row && { psychologist_id: koottOnly.id, created_at: '2026-12-16T00:00:00+05:30', ...row });
      const given = { cancelled: { status: 'cancelled' }, 'cancelled at ₹0': { status: 'cancelled', price: 0 }, 'refunded, booked again': { status: 'refunded' }, 'on the session': { therapist_commission: 777 }, 'another therapist': { psychologist_id: INDU }, 'paid, given back': { status: 'refunded' }, 'paid, given back, booked again': { status: 'cancelled' }, 'stored, not held yet': { status: 'booked' } }[odd] || {};
      const paidAs = (session_amount, commission_amount, more) => ({ session_amount, commission_amount, payment_status: 'paid', ...more });
      const stored = (commission_amount, more) => ({ session_amount: 4500, commission_amount, ...more });
      const SOONER = { created_at: '2026-12-04T00:00:00+05:30' };
      const row = { paid: { session_amount: 2300, commission_amount: 1100, payment_status: 'paid' }, 'paid whole': { session_amount: 4500, commission_amount: 900, payment_status: 'paid' }, written: { session_amount: 4500, commission_amount: 3300 }, 'paid, most to Koott': paidAs(4500, 3300), 'paid, most to the therapist': paidAs(4500, 1200.01), 'paid at ₹0 to another': paidAs(0, 0, { psychologist_id: INDU }),
        'paid, given back': paidAs(2300, 1100), 'paid, given back, booked again': paidAs(2300, 1100), 'paid and typed': paidAs(4500, 3300), 'by hand': { session_amount: 2000, commission_amount: 500, ...HAND },
        // Not paid yet, and its amount counts all the same: the others share what it leaves. Not where nobody decided it.
        'stored, all their money': stored(900), 'stored, the whole price': stored(0), 'stored, a third': stored(3000), 'stored, a third and nothing': stored(3000), 'stored, nothing left': stored(5000), 'stored, not held yet': stored(900),
        "from before Koott's part": stored(0, SOONER), 'all of it for Koott, from before it': stored(4500, SOONER) }[odd];
      one(1, given, row);
      one(2, { 'paid and typed': { therapist_commission: 1777 }, 'paid, a next one cancelled': { status: 'cancelled' } }[odd] || {}, ['written', 'stored, a third and nothing'].includes(odd) ? { session_amount: 1100, commission_amount: 1100 } : odd === 'stored on a next one' ? { session_amount: 1500, commission_amount: -1500.01 } : null);
      one(3, {});
      if (odd === 'refunded, booked again' || odd === 'paid, given back, booked again') one(1, { price: 0, payment_id: null });
    }
    // An older rate that was saved again after a sheet without any, and then a new one: what stood there is not certain, so
    // a row of between counts as stored. Beside it one whose two older sheets had none.
    [['Rosa', { doctor_commission_first_session: 600, doctor_commission_followup: 600 }], ['Sara', {}]].forEach(([first_name, oldest]) => {
      const who = { id: id(`therapist ${first_name}`), first_name, last_name: 'Rows', email: `${first_name.toLowerCase()}@therapist.example.test`, is_active: true };
      rows.psychologists.push(who);
      [[oldest, '2026-01-05'], [{}, '2026-06-05'], [{ doctor_commission_first_session: 300, doctor_commission_followup: 300 }, '2026-12-17']].forEach(([over, day], i) => rows.doctor_commissions.push({
        ...seed.rate(who, { doctor_commission_first_session: null, doctor_commission_followup: null, ...over }), id: id(`sheet ${first_name} ${i}`), is_active: i === 2, effective_from: day, created_at: `${day}T00:00:00+05:30`, updated_at: `${day}T00:00:00+05:30` }));
      for (const [session_amount, commission_amount] of [[500, 0], [500, 500], [500, 200]]) add(null, { psychologist_id: who.id, price: 500 }, { session_amount, commission_amount, psychologist_id: who.id, created_at: '2026-12-16T00:00:00+05:30' });
    });
    // Every kind of row there could be, to compare the figures.
    let turn = 0;
    for (const kind of Object.values(KIND)) for (const psychologist_id of [GAURI, HEMA, INDU, more[0], more[1]]) for (const price of [0, 500, 4500]) for (const [session_amount, commission_amount] of [[0, 0], [0, -900], [0, 400], [null, 400], [null, null], [500, 600], [500, 500], [500, 0], [1500, 600], [4500, 600.55], [633.33, -100.01], ['no row'], ["another's", 1]]) {
      turn += 1;
      add(null, { ...kind, psychologist_id, price, package_session_number: 1 + (turn % 3), therapist_commission: turn % 4 ? null : 777, status: turn % 7 ? 'completed' : 'no_show', package_group_id: kind.package_id && turn % 5 ? id(`purchase list ${turn % 11}`) : null, ...(turn % 13 ? {} : { session_count: null }) },
        session_amount === 'no row' ? null : session_amount === "another's" ? { commission_amount: -2850, psychologist_id: psychologist_id === INDU ? GAURI : INDU } : { session_amount, commission_amount, notes: [null, null, 'MANUAL_COMMISSION_EDIT', 'MANUAL_COMMISSION_EDIT|SEQ:first', 'MANUAL_COMMISSION_EDIT|SEQ:followup'][turn % 5], ...(turn % 6 ? {} : { psychologist_id: null }) }, ['client noshow', 'client couple', 'client package'][turn % 3]);
    }
    for (let i = 0; i < 4; i += 1) for (let k = 0; k < 6; k += 1) rows.clients.push({ ...rows.clients[0], id: id(`client loose ${i} ${k}`), user_id: null });
    // A package's next session whose number and count were never written, beside its first one (also a cancelled one, and with one of them paid), beside none, without a purchase, and where nothing says how many.
    for (const [i, [kind, session_type]] of [['package', 'Package Session'], ['couple package', 'couple'], ['single', 'couple'], ['one session of a couple plan', 'Individual Session']].entries()) for (const beside of ['first', 'second', 'none', 'cancelled', 'paid']) for (let k = 0; k < 6; k += 1) {
      const to = { ...KIND[kind], session_type, psychologist_id: [HEMA, INDU, more[1]][k % 3], package_group_id: id(`purchase loose ${i} ${beside} ${k}`) };
      if (beside !== 'none') add(null, { ...to, session_count: 3, package_session_number: beside === 'second' ? 2 : 1, price: 4500, ...(beside === 'cancelled' && { status: 'cancelled' }) }, null, `client loose ${i} ${k}`);
      for (const price of [0, 1200]) add(null, { ...to, session_count: 1, package_session_number: null, price }, beside === 'paid' && price ? { session_amount: null, payment_status: 'paid' } : null, `client loose ${i} ${k}`);
      if (beside === 'none') add(null, { ...to, package_group_id: null, session_count: 1, package_session_number: null, price: 1200 }, null, `client loose ${i} ${k}`);
    }
  });
  const compare = async (what) => {
    const { rows } = await run(file.replace(limit, 'where true'));
    const a = await koottB(['Gauri', 'Hema', 'Indu', 'Nora', 'Omana', 'Pia', 'Rosa', 'Sara'].flatMap((n) => [[12, 2026], [11, 2025]].map(([month, year]) => [`${n} ${year}`, 'getPendingPayouts', { query: { month, year, psychologistId: id(`therapist ${n}`) } }])));
    const pays = new Map(Object.values(a).flatMap((x) => data(x).payouts).flatMap((p) => p.session_details).map((d) => [d.session_id, d.doctor_wallet]));
    const other = rows.filter((r) => (r.new_api_pays === null ? null : Number(r.new_api_pays)) !== pays.get(r.session_id));
    check(`${what}: what the API pays, for each of ${rows.length} rows`, [rows.length > 990, other.length, other.slice(0, 4).map((r) => ({ ...r, api: pays.get(r.session_id) }))], [true, 0, []]);
  };

  await fillRows(false);
  await compare('without the Wix data');
  if (!(await db.query(`select 1 from information_schema.columns where table_schema = 'public' and table_name = 'sessions' and column_name = 'wix_payload'`)).rows.length) {
    await db.query('alter table public.sessions add column wix_payload jsonb');
    await db.query(`notify pgrst, 'reload schema'`);
    await new Promise((r) => { setTimeout(r, 1500); });
  }
  await fillRows(true);
  await compare('with it');
  // Some of these were booked before the new system took over: they never pay the couple follow-up rate.
  await db.query("insert into public.old_system_handover (opened_at) values ('2026-12-10T00:30:00+05:30')");
  await compare('with an old system before');
  // The couple's rate for sessions booked on the site, off for some days (utils/coupleRate.js).
  await db.query(`update public.sessions set booked_by = (array['website', 'staff', null])[1 + abs(hashtext(id::text)) % 3]`);
  await db.query(`insert into public.app_settings (key, value) values ('couple_rate', '{"changes": [{"on": false, "at": "2026-12-05T00:00:00.000Z", "by": null}, {"on": true, "at": "2026-12-14T00:00:00.000Z", "by": null}]}')`);
  await compare("with an old system before, and the site's couple rate off for some days");
  await db.query('delete from public.old_system_handover');
  await compare("with the site's couple rate off for some days");
  await db.query("delete from public.app_settings where key = 'couple_rate'");
  await db.query('update public.sessions set booked_by = null');
  check('the limit is the one line that was taken out for that', file.split(limit).length, 2);
  const { rows, writes } = await run(file);
  const named = rows.filter((r) => names[r.session_id]);
  named.forEach((r) => console.log(`     ${names[r.session_id].padEnd(32)} stored ${r.amount_stored}, rate ${r.usual_rate}, the new API pays ${r.new_api_pays}${r.note ? ` (${r.note})` : ''}`));
  const list = Object.fromEntries(named.map((r) => [names[r.session_id], [r.amount_stored, r.usual_rate, r.new_api_pays].map((v) => (v === null ? null : Number(v))).concat(r.note)]));
  check('the list', Object.fromEntries(Object.entries(list).sort()), Object.fromEntries(Object.entries({
    '₹3,850 on a ₹1,000 session': [3850, 600, 1000, ''], 'the same, typed by hand': [3850, 600, 3850, 'typed by hand'], 'a whole package on one session': [2700, 900, 2700, ''],
    'no rate sheet': [600, 0, 600, 'no usual rate'], 'no rate sheet, all of it to the therapist': [1000, 0, null, 'waits: no rate entered'], '₹3,850 on an old sheet': [3850, 600, 1000, 'rate changed since'],
    '₹3,850 on the session, no row': [3850, 600, 3850, 'amount on the session'], 'the same, a package': [3850, 900, 3850, 'amount on the session'], 'the same, with a row of 0/0': [3850, 600, 3850, 'amount on the session'],
    "the same, with another therapist's row": [3850, 600, 3850, 'amount on the session'], 'the same, no rate sheet': [3850, 0, 3850, 'amount on the session, no usual rate'],
  }).sort()));
  check('its columns; it cannot write, and its connection can afterwards', [Object.keys(rows[0]), writes], [['session_date', 'session_id', 'amount_stored', 'usual_rate', 'new_api_pays', 'note'], { inside: '25006', later: 'done' }]);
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
    const parts = { totals: () => totals(tableFile), smallCases, settling, moving, boundaries, editing, waiting, tooHigh, likeProduction };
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
