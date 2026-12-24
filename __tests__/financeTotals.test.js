/**
 * Story 5.5, criteria 1 and 2: finance counts every session, and every screen gives the same
 * figure for a month. The rows are scripts/finance-check/seed.js (3,700 made-up sessions, many
 * sharing one date and time), served 1,000 at a time as PostgREST does (support/pagedDatabase).
 */
jest.mock('../config/supabase', () => require('./support/pagedDatabase.cjs').mockModule());
jest.mock('../utils/auditLogger', () => ({ logAction: jest.fn(async () => {}) }));
const db = require('./support/pagedDatabase.cjs');
const { call, clockAt, quiet, settle, DECEMBER, JANUARY } = require('./support/financeCalls.cjs');
const seed = require('../scripts/finance-check/seed');
const finance = require('../controllers/financeController');
const { profitAndLoss } = require('../utils/financialStatements');
const snapshots = require('../services/monthlyFinanceSnapshotService');

const range = (from, to) => ({ dateFrom: from, dateTo: to });
const SEPT = range('2026-09-01', '2026-09-30');
const OCT = range('2026-10-01', '2026-10-31');
const NOV = range('2026-11-01', '2026-11-30');
const OCTOBER = { sessions: 1400, revenue: 1400000, therapists: 840000, koott: 560000 };
const sumOf = (rows, field) => rows.reduce((t, r) => t + r[field], 0);
const fromMonthly = (rows, month) => rows.find((r) => r.month === month);

jest.setTimeout(60000); // the whole three months, on every screen
beforeAll(quiet);
beforeEach(() => { clockAt(DECEMBER); db.load(seed.build(['months'])); });
afterEach(settle);
afterAll(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

const dashboard = async (query) => (await call(finance.getDashboard, { query })).data;

describe('criterion 1: the dashboard counts every session', () => {
  test.each([
    ['September', SEPT, 1200, 1200000, 720000, 480000],
    ['October', OCT, 1400, 1400000, 840000, 560000],
    ['November', NOV, 1100, 1100000, 660000, 440000],
    ['the three months together', range('2026-09-01', '2026-11-30'), 3700, 3700000, 2220000, 1480000],
  ])('%s', async (_name, query, sessions, revenue, therapists, koott) => {
    const { summary } = await dashboard(query);
    expect(summary).toMatchObject({
      total_sessions: sessions, completed_sessions: sessions, total_revenue: revenue, total_doctor_wallet: therapists, total_company_commission: koott,
    });
  });

  test('the quarter, the year and all time', async () => {
    const { metrics } = await dashboard({ dateFrom: '2026-12-01', dateTo: '2026-12-20' });
    expect(metrics.revenue.qtd).toBe(2500000);
    expect(metrics.revenue.ytd).toBe(3700000);
    const all = await dashboard({ allTime: 'true' });
    expect(all.summary).toMatchObject({ total_sessions: 3700, total_revenue: 3700000, total_doctor_wallet: 2220000, total_company_commission: 1480000 });
  });

  test('recent bookings: the time and what Koott keeps, and null when nothing says it', async () => {
    const rows = seed.build(['months']);
    const newest = rows.sessions.slice(-3);
    newest.forEach((s, i) => Object.assign(s, { booking_created_at: `2026-12-0${i + 1}T05:00:00+00:00`, scheduled_time: '16:30:00', price: 1000 }));
    const row = (s, over) => ({ id: s.id, session_id: s.id, psychologist_id: s.psychologist_id, session_amount: 1000, commission_amount: 400, payment_status: 'pending', ...over });
    rows.commission_history = (rows.commission_history || []).filter((h) => !newest.some((s) => s.id === h.session_id));
    rows.commission_history.push(row(newest[1], { commission_amount: 0 }), row(newest[2], { commission_amount: 1500 }));
    db.load(rows);
    const { recent_sessions: recent } = await dashboard({ allTime: 'true' });
    expect(recent.map((s) => [s.id, s.scheduled_time, s.commission_amount]))
      .toEqual([[newest[2].id, '16:30:00', 1000], [newest[1].id, '16:30:00', 0], [newest[0].id, '16:30:00', null]]);
  });

  test('on 5 January, November is still November', async () => {
    clockAt(JANUARY);
    const { summary } = await dashboard(NOV);
    expect(summary).toMatchObject({ total_sessions: 1100, total_revenue: 1100000, total_doctor_wallet: 660000 });
  });

  test.each([1000, 1001, 2000, 2001])('exactly %i sessions at one date and time are each counted once', async (n) => {
    const rows = seed.build(['months']);
    const [therapist] = seed.THERAPISTS;
    rows.commission_history = [];
    rows.sessions = Array.from({ length: n }, (_, i) => seed.session(`edge ${i}`, { psychologist_id: therapist.id, client_id: rows.clients[i % 90].id, ...seed.on('2026-10-15') }));
    db.load(rows);
    const { summary, charts } = await dashboard({ ...OCT, includeCharts: 'true' });
    expect(summary).toMatchObject({ total_sessions: n, total_revenue: n * 1000, total_doctor_wallet: n * 600, total_company_commission: n * 400 });
    expect(fromMonthly(charts.monthlyRevenue, 'Oct 2026').revenue).toBe(n * 1000);
    const { payouts } = (await call(finance.getPendingPayouts, { query: { month: 10, year: 2026, psychologistId: therapist.id } })).data;
    expect(payouts[0]).toMatchObject({ completed_sessions: n, pending_payout_amount: n * 600 });
    expect(new Set(payouts[0].session_details.map((s) => s.session_id)).size).toBe(n);
    const revenue = (await call(finance.getRevenue, { query: OCT })).data;
    expect(revenue).toMatchObject({ total_sessions: n, total_revenue: n * 1000 });
  });
});

test('the revenue report names each month once, in order', async () => {
  db.load(seed.build(['months']));
  const revenue = (await call(finance.getRevenue, { query: { dateFrom: '2026-09-01', dateTo: '2026-11-30' } })).data;
  expect(revenue.monthly_breakdown).toEqual([
    { month: 'September 2026', monthKey: '2026-09', revenue: 1200000 },
    { month: 'October 2026', monthKey: '2026-10', revenue: 1400000 },
    { month: 'November 2026', monthKey: '2026-11', revenue: 1100000 },
  ]);
});

/** October on every screen, as { sessions, revenue, therapists }. */
async function october() {
  const screens = {};
  const dash = await dashboard({ ...OCT, includeCharts: 'true' });
  screens.dashboard = { sessions: dash.summary.total_sessions, revenue: dash.summary.total_revenue, therapists: dash.summary.total_doctor_wallet, koott: dash.summary.total_company_commission };
  screens.charts = {
    revenue: fromMonthly(dash.charts.monthlyRevenue, 'Oct 2026').revenue,
    therapists: fromMonthly(dash.charts.monthlyDoctorWallet, 'Oct 2026').wallet,
    koott: fromMonthly(dash.charts.monthlyCommission, 'Oct 2026').commission,
  };
  const revenue = (await call(finance.getRevenue, { query: OCT })).data;
  screens.revenueReport = { sessions: revenue.total_sessions, revenue: revenue.total_revenue, therapists: revenue.therapist_share, koott: revenue.net_revenue };
  screens.revenueByTherapist = { sessions: sumOf(revenue.by_doctor, 'session_count'), revenue: sumOf(revenue.by_doctor, 'revenue') };

  const listed = [];
  for (let page = 1, pages = 1; page <= pages; page += 1) {
    const { data } = await call(finance.getSessions, { query: { ...OCT, dateBasis: 'booked', includeUnpaid: 'true', limit: 500, page } });
    listed.push(...data.sessions);
    pages = data.pagination.totalPages;
    expect(data.pagination.total).toBe(1400);
  }
  expect(new Set(listed.map((s) => s.id)).size).toBe(1400);
  screens.sessionsList = { sessions: listed.length, revenue: sumOf(listed, 'price') };

  const earnings = (await call(finance.getCommissions, { query: OCT })).data.commissions;
  screens.earnings = { sessions: sumOf(earnings, 'total_sessions'), revenue: sumOf(earnings, 'total_revenue'), therapists: sumOf(earnings, 'total_to_doctor_wallet'), koott: sumOf(earnings, 'company_earnings') };
  screens.earningsDue = { therapists: sumOf(earnings, 'pending_payout') + sumOf(earnings, 'completed_payout') };

  const profiles = [];
  for (const t of seed.THERAPISTS) profiles.push((await call(finance.getDoctorFinanceProfile, { params: { psychologistId: t.id }, query: OCT })).data.summary);
  screens.profiles = { sessions: sumOf(profiles, 'total_sessions'), revenue: sumOf(profiles, 'gross_revenue'), therapists: sumOf(profiles, 'doctor_earnings'), koott: sumOf(profiles, 'company_earnings') };

  const pending = (await call(finance.getPendingPayouts, { query: { month: 10, year: 2026, listOnly: 'true' } })).data.payouts;
  const settled = (await call(finance.getDoctorPayouts, { query: { ...OCT, status: 'completed', listOnly: 'true' } })).data.payouts;
  screens.payoutTabs = {
    sessions: sumOf(pending, 'total_sessions') + sumOf(settled, 'total_sessions'),
    therapists: sumOf(pending, 'pending_payout_amount') + sumOf(settled, 'total_doctor_wallet'),
    koott: sumOf(pending, 'total_company_commission') + sumOf(settled, 'total_company_commission'),
  };

  const pl = await profitAndLoss(OCT.dateFrom, OCT.dateTo);
  screens.profitAndLoss = { sessions: pl.sessions_counted, revenue: pl.income.session_fees, therapists: pl.expenses.therapist_fees };

  await snapshots.generateMonthlySnapshot(2026, 10);
  const [stored] = db.rows('monthly_finance_dashboard').filter((r) => r.month === 10);
  screens.snapshot = { sessions: stored.total_sessions, revenue: stored.total_revenue, therapists: stored.total_doctor_wallet, koott: stored.total_company_commission };
  return screens;
}

describe('criterion 2: every screen shows the same October', () => {
  const agree = (screens) => {
    for (const [screen, figures] of Object.entries(screens)) {
      expect({ screen, ...figures }).toEqual({ screen, ...Object.fromEntries(Object.keys(figures).map((k) => [k, OCTOBER[k]])) });
    }
  };

  test('before anything is paid, with commission rows that have no session date or company revenue', async () => {
    agree(await october());
  });

  test('after one therapist was marked as paid', async () => {
    const paid = await call(finance.markPayoutAsPaid, { body: { psychologist_id: seed.THERAPISTS[1].id, month: 10, year: 2026 } });
    expect(paid.status).toBe(200);
    agree(await october());
  });

  test('on a database whose commission rows do not have those two columns at all', async () => {
    db.missingColumns.commission_history = ['session_date', 'company_revenue', 'net_company_revenue'];
    agree(await october());
  });

  test('sessions with no session type saved are counted too, and a free assessment is not', async () => {
    const rows = seed.build(['months']);
    rows.sessions.forEach((s, i) => { if (i % 7 === 0) s.session_type = null; });
    rows.sessions.push(seed.session('free', { psychologist_id: seed.THERAPISTS[0].id, client_id: rows.clients[0].id, session_type: 'free_assessment', price: 0, ...seed.on('2026-10-10') }));
    db.load(rows);
    agree(await october());
  });
});

describe('the shares add up to the rupee and the paisa', () => {
  test('prices and shares with paise do not drift over 1,400 sessions', async () => {
    const rows = seed.build(['months']);
    rows.sessions.forEach((s) => { s.price = 1000.1; });
    rows.commission_history = rows.sessions.map((s, i) => ({ id: seed.id(`exact ${i}`), session_id: s.id, psychologist_id: s.psychologist_id, session_amount: 1000.1, commission_amount: 399.97, payment_status: 'pending', notes: null }));
    db.load(rows);
    const revenue = (await call(finance.getRevenue, { query: OCT })).data;
    expect(revenue).toMatchObject({ total_revenue: 1400140, therapist_share: 840182, net_revenue: 559958 });
    const pending = (await call(finance.getPendingPayouts, { query: { month: 10, year: 2026 } })).data.payouts;
    expect(Math.round(sumOf(pending, 'pending_payout_amount') * 100)).toBe(84018200);
  });
});

describe('the finance lists a page asks 2,000 of', () => {
  const entries = (n) => Array.from({ length: n }, (_, i) => ({ id: seed.id(`entry ${i}`), date: '2026-10-15', amount: 10, category: 'Rent', approval_status: 'approved', created_at: '2026-10-15T09:00:00+05:30' }));

  test.each([['getIncome', 'income_entries', 'income'], ['getExpenses', 'expenses', 'expenses']])('%s gives all 1,500, each once', async (handler, table, field) => {
    db.load({ [table]: entries(1500) });
    const { data } = await call(finance[handler], { query: { ...OCT, limit: 2000 } });
    expect(new Set(data[field].map((r) => r.id)).size).toBe(1500);
    expect(data.pagination.total).toBe(1500);
    db.load({ [table]: entries(1500) });
    db.fail({ table, on: 2 });
    expect((await call(finance[handler], { query: { ...OCT, limit: 2000 } })).status).toBe(500);
  });
});

describe('the forecast', () => {
  const { getForecast } = require('../controllers/financeTargetsController');
  const october = async () => (await call(getForecast, { query: { from: '2026-10', to: '2026-10' } })).data.months[0].actual;

  test('counts sessions with no type saved, as the dashboard does, and no free assessment', async () => {
    const rows = seed.build(['months']);
    const inOctober = rows.sessions.filter((s) => s.scheduled_date.startsWith('2026-10'));
    inOctober.slice(0, 7).forEach((s) => { s.session_type = null; });
    inOctober.slice(7, 9).forEach((s) => { s.session_type = 'free_assessment'; });
    db.load(rows);
    expect((await call(finance.getDashboard, { query: OCT })).data.summary.total_revenue).toBe(1398000);
    expect(await october()).toBe(1398000);
  });
});
