/**
 * Story 5.5, criterion 3: a finance read that fails in any page or group answers with an error,
 * never with a lower figure or ₹0, and the stored month stays as it was.
 */
jest.mock('../config/supabase', () => require('./support/pagedDatabase.cjs').mockModule());
jest.mock('../utils/auditLogger', () => ({ logAction: jest.fn(async () => {}) }));
const db = require('./support/pagedDatabase.cjs');
const { call, clockAt, quiet, settle, DECEMBER } = require('./support/financeCalls.cjs');
const seed = require('../scripts/finance-check/seed');
const finance = require('../controllers/financeController');
const statements = require('../controllers/financialStatementsController');
const tds = require('../controllers/tdsController');
const targets = require('../controllers/financeTargetsController');
const settlements = require('../controllers/razorpaySettlementController');
const snapshots = require('../services/monthlyFinanceSnapshotService');

const ASHA = seed.THERAPISTS[0].id;
const OCT = { dateFrom: '2026-10-01', dateTo: '2026-10-31' };
const SCREENS = {
  dashboard: () => call(finance.getDashboard, { query: { ...OCT, includeCharts: 'true' } }),
  'revenue report': () => call(finance.getRevenue, { query: OCT }),
  'sessions list': () => call(finance.getSessions, { query: { ...OCT, dateBasis: 'booked', includeUnpaid: 'true', limit: 500 } }),
  'therapist earnings': () => call(finance.getCommissions, { query: OCT }),
  'one therapist': () => call(finance.getDoctorFinanceProfile, { params: { psychologistId: ASHA }, query: { dateFrom: '2026-09-01', dateTo: '2026-11-30' } }),
  'pending payouts': () => call(finance.getPendingPayouts, { query: { month: 10, year: 2026 } }),
  'completed payouts': () => call(finance.getDoctorPayouts, { query: { ...OCT, status: 'completed' } }),
  'profit and loss': () => call(statements.profitLoss, { query: { from: OCT.dateFrom, to: OCT.dateTo } }),
  'balance sheet': () => call(statements.balanceSheetReport, { query: { asOf: '2026-12-20', as_of: '2026-12-20', date: '2026-12-20' } }),
  TDS: () => call(tds.getTds, { query: { fy: '2026' } }),
  forecast: () => call(targets.getForecast, { query: {} }),
  'Razorpay settlements': () => call(settlements.getSummary),
  'free assessments': () => call(finance.getFreeAssessments, { query: {} }),
  'mark as paid': () => call(finance.markPayoutAsPaid, { body: { psychologist_id: ASHA, ...OCT } }),
};
const load = (into = db) => {
  const rows = seed.build(['months']);
  rows.commission_history.forEach((h, i) => { if (i % 5 === 0) h.payment_status = 'paid'; });
  rows.sessions.forEach((s, i) => { if (i % 4 === 0) s.payment_id = seed.id(`payment ${i}`); });
  rows.payments = rows.sessions.filter((s) => s.payment_id).map((s) => ({ id: s.payment_id, amount: 1000, status: 'success', payment_method: 'upi', created_at: s.created_at }));
  const old = [{ id: seed.id('older payout'), psychologist_id: ASHA, payout_date: '2026-10-05', net_payout: 900, tds_amount: 100, tds_percentage: 10, status: 'paid', notes: null }];
  const assessment = { id: seed.id('assessment'), assessment_number: 'A-1', psychologist_id: ASHA, client_id: rows.clients[0].id, session_id: rows.sessions[0].id, user_id: null, scheduled_date: '2026-10-02', scheduled_time: '10:00', status: 'booked', created_at: '2026-10-01T10:00:00+05:30' };
  into.load({ ...rows, free_assessments: [assessment], payouts: old, fixed_assets: [], balance_sheet_items: [], tds_deposits: [], finance_targets: [], expense_categories: [], expenses: [], income_entries: [], monthly_finance_dashboard: [] });
};

jest.setTimeout(120000);
beforeAll(quiet);
beforeEach(() => { clockAt(DECEMBER); load(); });
afterEach(settle);
afterAll(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

describe.each(Object.entries(SCREENS))('%s', (name, open) => {
  test('every read it makes: when that one fails, so does the screen', async () => {
    expect((await open()).status).toBe(200); // the one-off "does this column exist" checks are answered here
    load();
    expect((await open()).status).toBe(200);
    await settle();
    const reads = db.requests.filter((r) => r.op === 'select').length;
    // The background store of the month is not the screen's to report; it has its own test below.
    const own = db.requests.filter((r) => r.op === 'select' && !(r.table === 'monthly_finance_dashboard' && r.select === 'id, snapshot_locked'));
    expect(reads).toBeGreaterThan(1);
    const seen = {};
    const targets = own.map((r) => { seen[r.table] = (seen[r.table] || 0) + 1; return { table: r.table, on: seen[r.table] }; });
    // Every read of a small screen; of a large one the first, the last and some between, per table.
    const chosen = targets.filter((t) => t.on <= 3 || t.on === seen[t.table] || t.on % 7 === 0);
    for (const target of chosen) {
      load();
      db.fail(target);
      const answer = await open();
      await settle();
      expect({ screen: name, ...target, status: answer.status, success: answer.success }).toEqual({ screen: name, ...target, status: 500, success: false });
      expect(answer.data).toBeUndefined();
      expect(db.rows('payouts')).toHaveLength(1); // the older one
    }
  });
});

describe('a server that has just started, and still asks whether a table or column exists', () => {
  /** A server of its own: once one has seen the table, it does not ask again. */
  const fresh = () => {
    jest.resetModules();
    const own = require('./support/pagedDatabase.cjs');
    const { getTds } = require('../controllers/tdsController');
    const { getForecast } = require('../controllers/financeTargetsController');
    const { getSummary } = require('../controllers/razorpaySettlementController');
    const { profitLoss, balanceSheetReport } = require('../controllers/financialStatementsController');
    load(own);
    return {
      own,
      TDS: () => call(getTds, { query: { fy: '2026' } }),
      forecast: () => call(getForecast),
      'Razorpay settlements': () => call(getSummary),
      'profit and loss': () => call(profitLoss, { query: { from: OCT.dateFrom, to: OCT.dateTo } }),
      'balance sheet': () => call(balanceSheetReport, { query: { asOf: '2026-12-20' } }),
    };
  };

  test.each(['TDS', 'forecast', 'Razorpay settlements', 'profit and loss', 'balance sheet'])('%s: a failed check is an error, not "there is none", and is not remembered', async (name) => {
    const first = fresh();
    expect((await first[name]()).status).toBe(200);
    const asked = {};
    const checks = [];
    const usual = first.own.requests.length;
    const reads = first.own.requests.filter((r) => r.op === 'select').map((r) => { asked[r.table] = (asked[r.table] || 0) + 1; return { table: r.table, on: asked[r.table], select: r.select }; });
    await first[name]();
    const later = first.own.requests.slice(usual).map((r) => `${r.table} ${r.select}`);
    reads.forEach((r) => { const at = later.indexOf(`${r.table} ${r.select}`); if (at < 0) checks.push(r); else later.splice(at, 1); });
    expect(checks.length).toBeGreaterThan(0);
    for (const { table, on, select } of checks) {
      const server = fresh();
      server.own.fail({ table, on });
      expect([select, (await server[name]()).status]).toEqual([select, 500]);
      expect([select, (await server[name]()).status]).toEqual([select, 200]);
    }
  });
});

describe('the stored month', () => {
  const stored = { id: seed.id('stored'), year: 2026, month: 10, total_revenue: 123, total_sessions: 4, snapshot_locked: false };
  const october = () => db.rows('monthly_finance_dashboard').filter((r) => r.month === 10);

  test.each([['sessions', 2], ['commission_history', 1], ['doctor_commissions', 1], ['expenses', 1], ['clients', 1], ['monthly_finance_dashboard', 1]])(
    'a failed read of %s (number %i) keeps what is stored', async (table, on) => {
      await snapshots.generateMonthlySnapshot(2026, 10); // answers the one-off checks
      load();
      db.table('monthly_finance_dashboard').push({ ...stored });
      db.fail({ table, on });
      await expect(snapshots.generateMonthlySnapshot(2026, 10)).rejects.toBeTruthy();
      expect(october()).toEqual([stored]);
    });

  const FIGURES = ['net_profit', 'total_expenses', 'pending_payout', 'payout_received', 'pending_sessions', 'completed_sessions', 'rescheduled_sessions', 'reschedule_requested_sessions', 'no_show_sessions', 'upcoming_sessions', 'active_doctors', 'total_company_commission', 'total_doctor_wallet', 'refund_total'];
  const locked = { ...stored, ...Object.fromEntries(FIGURES.map((k) => [k, 0])), snapshot_locked: true };

  test('a locked month is never written, and is what the dashboard shows', async () => {
    db.table('monthly_finance_dashboard').push({ ...locked });
    await snapshots.generateMonthlySnapshot(2026, 10);
    const { data } = await SCREENS.dashboard();
    await settle();
    expect(data.summary).toMatchObject({ total_revenue: 123, total_sessions: 4, refund_total: 0 });
    expect(october()).toEqual([locked]);
  });

  // The old system has no refund total, and nothing wrote its shares and payouts: they stand at 0.
  test.each([true, false])('a month from the old system is worked out, locked (%s) or not, and never shown as zero', async (isLocked) => {
    db.table('monthly_finance_dashboard').push({ ...locked, refund_total: null, snapshot_locked: isLocked });
    const { data } = await SCREENS.dashboard();
    await settle();
    expect(data.summary).toMatchObject({ total_revenue: 1400000, total_company_commission: 560000, total_doctor_wallet: 840000, payout: 840000, refund_total: 0 });
    if (isLocked) expect(october()).toEqual([{ ...locked, refund_total: null }]);
  });

  test('otherwise it holds the month\'s figures, once', async () => {
    db.table('monthly_finance_dashboard').push({ ...stored });
    await SCREENS.dashboard();
    await settle();
    expect(october()).toMatchObject([{ id: stored.id, total_revenue: 1400000, total_sessions: 1400, total_doctor_wallet: 840000 }]);
  });
});
