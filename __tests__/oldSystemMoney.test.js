/**
 * Story 2.1, finance's pages with rows of the old system: what it never noted (a payout of Razorpay,
 * a deposit of TDS) is not outstanding and not zero, but on a line of its own. Made-up amounts only.
 */
jest.mock('../config/supabase', () => require('./support/pagedDatabase.cjs').mockModule());
const { call, clockAt, quiet, DECEMBER } = require('./support/financeCalls.cjs');
const seed = require('../scripts/finance-check/seed');

const [ASHA] = seed.THERAPISTS;
const OPENED = '2026-12-10T00:30:00+05:30'; // still the 9th in UTC
const payment = (key, amount, completed_at, over = {}) => ({ id: seed.id(`payment ${key}`), amount, status: 'success', provider: 'razorpay', created_at: completed_at, completed_at, ...over });
const settlement = (key, gross, date) => ({ id: seed.id(`settlement ${key}`), date, category: 'Razorpay fees', amount: 0, total_amount: 0, settlement_gross: gross, settlement_received: gross, approval_status: 'approved', created_at: `${date}T18:00:00+05:30` });
const payout = (key, payout_date, tds_amount, created_at) => ({ id: seed.id(`payout ${key}`), psychologist_id: ASHA.id, payout_date, net_payout: tds_amount * 9, tds_amount, tds_percentage: 10, status: 'paid', notes: null, created_at });
const deposit = (key, month, amount, deposit_date = '2026-12-15') => ({ id: seed.id(`deposit ${key}`), period_month: `${month}-01`, deposit_date, amount });

/** koott-b as it just started, on these rows. */
function server(rows, handover = { opened_at: OPENED, razorpay_held: null }) {
  jest.resetModules();
  const db = require('./support/pagedDatabase.cjs');
  db.load({ psychologists: [ASHA], payments: [], expenses: [], payouts: [], tds_deposits: [], fixed_assets: [], balance_sheet_items: [], income_entries: [], sessions: [], refund_requests: [], old_system_handover: handover ? [handover] : [], ...rows });
  return {
    db,
    razorpay: () => call(require('../controllers/razorpaySettlementController').getSummary),
    tds: (fy = '2026') => call(require('../controllers/tdsController').getTds, { query: { fy } }),
    sheet: (as_of = '2026-12-20') => call(require('../controllers/financialStatementsController').balanceSheetReport, { query: { as_of } }),
  };
}
const receivable = (sheet) => sheet.data.assets.current.find((x) => /Razorpay/.test(x.name)).amount;
const tdsPayable = (sheet) => sheet.data.liabilities.current.find((x) => /^TDS/.test(x.name));

beforeAll(quiet);
beforeEach(() => clockAt(DECEMBER));
afterAll(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

const OLD = [payment('old 1', 1000, '2026-09-01T10:00:00+05:30'), payment('old 2', 2000, '2026-12-10T00:29:59+05:30'), payment('no completion', 500, null, { created_at: '2026-08-01T10:00:00+05:30' })];

describe('still with Razorpay', () => {
  const both = async (rows, handover) => { const s = server(rows, handover); const { data } = await s.razorpay(); const sheet = await s.sheet(); expect(receivable(sheet)).toBe(data.still_with_razorpay); return { ...data, sheet: sheet.data }; };
  const held = (razorpay_held, opened_at = OPENED) => ({ opened_at, razorpay_held });

  test('until somebody says what it held at the switch: null, never 0, with the number and amount of the old payments', async () => {
    const data = await both({ payments: [...OLD, payment('new', 700, '2026-12-10T00:30:00+05:30'), payment('direct', 50, '2026-09-01T10:00:00+05:30', { provider: 'cash' })] });
    expect(data).toMatchObject({ collected_via_razorpay: 4200, still_with_razorpay: null, from_old_system: { count: 3, amount: 3500, until: '2026-12-10' } });
    expect(data.sheet.not_tracked).toEqual({ razorpay: { count: 3, amount: 3500 }, tds: { payouts: 0, amount: 0 } });
    // Whatever holds the unknown line is unknown, so the sheet cannot say that it balances.
    expect(data.sheet.totals).toMatchObject({ non_current_assets: 0, current_assets: null, assets: null, difference: null });
  });

  test('0 is an amount like any other: then nothing is unknown', async () => {
    const data = await both({ payments: [...OLD, payment('new', 700, '2026-12-10T00:30:00+05:30')] }, held(0));
    expect(data).toMatchObject({ collected_via_razorpay: 4200, still_with_razorpay: 700, from_old_system: null });
    expect(data.sheet.not_tracked).toBeNull();
  });

  test('a payment begun in the old system and paid in the new one is the new one\'s', async () => {
    expect(await both({ payments: [payment('late', 300, '2026-12-11T10:00:00+05:30', { created_at: '2026-12-09T10:00:00+05:30' })] })).toMatchObject({ still_with_razorpay: 300, from_old_system: null });
  });

  test('an old payment sent back by Razorpay since the switch comes off; by hand, or before it, does not', async () => {
    const back = (key, paymentKey, amount_refunded, refunded_at, razorpay_refund_id = `rfnd_${key}`) => ({ id: seed.id(`refund ${key}`), payment_id: seed.id(`payment ${paymentKey}`), amount_refunded, refunded_at, razorpay_refund_id });
    const payments = [...OLD, payment('sent back', 400, '2026-12-08T10:00:00+05:30', { status: 'refunded' }), payment('new sent back', 900, '2026-12-12T10:00:00+05:30', { status: 'refunded' })];
    const refund_requests = [back('a', 'sent back', 400, '2026-12-13T10:00:00+05:30'), back('b', 'old 1', 100, '2026-12-13T10:00:00+05:30', null), back('c', 'old 1', 100, '2026-12-09T10:00:00+05:30'), back('d', 'new sent back', 900, '2026-12-13T10:00:00+05:30')];
    expect(await both({ payments, refund_requests }, held(2400))).toMatchObject({ still_with_razorpay: 2000 });
  });

  /**
   * Refunds as the site makes them: a request, then claim_refund and settle_refund of 0063
   * (guardsModel.cjs follows the SQL), which also say when the payment itself is refunded.
   */
  describe.each([['after a switch', { opened_at: OPENED, razorpay_held: 0 }], ['where nothing was copied', null]])('refunds, %s', (_where, handover) => {
    const PAID = '2026-12-12T10:00:00+05:30';
    async function after({ payments, paidOut = 0, refunds = [], dashboard = null, asOf }) {
      const s = server({ payments, sessions: [], expenses: paidOut ? [settlement('s', paidOut, '2026-12-15')] : [] }, handover);
      const { guards } = require('./support/guardsModel.cjs');
      const site = guards({ table: s.db.table, insert: (name, row) => { const made = { id: seed.id(`made ${s.db.table(name).length}`), ...row }; s.db.table(name).push(made); return made; } });
      refunds.forEach(({ of, amount, how }, i) => {
        const id = seed.id(`refund ${i}`);
        const p = s.db.table('payments').find((x) => x.id === of.id);
        s.db.table('refund_requests').push({ id, payment_id: p.id, session_id: null, razorpay_payment_id: null, amount_paid: p.amount, amount_suggested: amount, amount_refunded: null, status: 'pending', package_rule: 'share', slot_taken: false, razorpay_refund_id: null, razorpay_status: null, refund_key: null, decided_at: null, refunded_at: null });
        const claim = site.claim_refund({ p_request_id: id, p_amount: amount, p_by_hand: how === 'by hand', p_outside: [], p_decided_by: ASHA.id, p_note: 'made up' });
        if (!claim.ok) throw new Error(claim.reason);
        if (how === 'by hand') { // refundsController.markPaymentIfAllBack
          const back = s.db.table('refund_requests').filter((r) => r.payment_id === p.id && ['refunded', 'processing'].includes(r.status)).reduce((n, r) => n + r.amount_refunded, 0);
          if (back >= p.amount) p.status = 'refunded';
        } else if (how !== 'asked') site.settle_refund({ p_request_id: id, p_refund_id: `rfnd_${i}`, p_amount: amount, p_status: how, p_key: claim.request.refund_key });
      });
      if (dashboard) s.db.table('payments').find((x) => x.id === dashboard.id).status = 'refunded'; // the webhook, for a whole one
      const sheet = receivable(await s.sheet(asOf));
      if (!asOf) expect((await s.razorpay()).data.still_with_razorpay).toBe(sheet);
      return sheet;
    }
    const one = payment('one', 1000, PAID);
    const two = payment('two', 1000, PAID);
    test.each([
      ['a package session\'s share of 400, 600 paid out', { payments: [one], paidOut: 600, refunds: [{ of: one, amount: 400, how: 'processed' }] }, 0],
      ['the same before the payout', { payments: [one], refunds: [{ of: one, amount: 400, how: 'processed' }] }, 600],
      ['two shares of one payment', { payments: [one], refunds: [{ of: one, amount: 400, how: 'processed' }, { of: one, amount: 250, how: 'processed' }] }, 350],
      ['Razorpay has taken it and is not done', { payments: [one], paidOut: 600, refunds: [{ of: one, amount: 400, how: 'pending' }] }, 0],
      ['asked for, no answer of Razorpay yet', { payments: [one], refunds: [{ of: one, amount: 400, how: 'asked' }] }, 1000],
      ['it failed', { payments: [one], refunds: [{ of: one, amount: 400, how: 'failed' }] }, 1000],
      ['all of it back through Razorpay, another payment stays', { payments: [one, two], refunds: [{ of: one, amount: 1000, how: 'processed' }] }, 1000],
      ['all of it back in two', { payments: [one, two], refunds: [{ of: one, amount: 400, how: 'processed' }, { of: one, amount: 600, how: 'processed' }] }, 1000],
      ['asked for here, then all of it sent back in Razorpay\'s dashboard', { payments: [one, two], refunds: [{ of: one, amount: 400, how: 'asked' }], dashboard: one }, 1000],
      ['a part by hand, from the bank', { payments: [one], paidOut: 1000, refunds: [{ of: one, amount: 400, how: 'by hand' }] }, 0],
      ['400 by Razorpay, the other 600 by hand', { payments: [one], paidOut: 600, refunds: [{ of: one, amount: 400, how: 'processed' }, { of: one, amount: 600, how: 'by hand' }] }, 0],
      ['the same before the payout', { payments: [one], refunds: [{ of: one, amount: 400, how: 'processed' }, { of: one, amount: 600, how: 'by hand' }] }, 600],
      ['all of it by hand, before the payout', { payments: [one], refunds: [{ of: one, amount: 1000, how: 'by hand' }] }, 1000],
    ])('%s', async (_name, rows, expected) => { expect(await after(rows)).toBe(expected); });

    test('the sheet of a day before the refund does not have it yet', async () => {
      expect(await after({ payments: [one], refunds: [{ of: one, amount: 400, how: 'processed' }], asOf: '2026-12-13' })).toBe(1000);
    });
  });

  test('a corrected amount counts at once, without a restart', async () => {
    const s = server({ payments: OLD }, held(100));
    expect((await s.razorpay()).data.still_with_razorpay).toBe(100);
    s.db.table('old_system_handover')[0].razorpay_held = 250;
    expect((await s.razorpay()).data.still_with_razorpay).toBe(250);
  });

  test('the sheet of a day before the switch does not use it', async () => {
    const s = server({ payments: OLD }, held(100));
    expect(receivable(await s.sheet('2026-12-09'))).toBeNull();
    expect(receivable(await s.sheet('2026-12-10'))).toBe(100);
  });

  test('where nothing was copied everything is as before', async () => {
    const data = await both({ payments: OLD, expenses: [settlement('one', 800, '2026-08-02')] }, null);
    expect(data).toMatchObject({ collected_via_razorpay: 3500, still_with_razorpay: 2700, from_old_system: null });
    expect(data.sheet.totals.assets).toBe(2700);
  });

  /**
   * ₹10,000 at noon, from three weeks before the switch to the day looked at. Day 1 is Monday 11 January
   * 2027, day 10 Wednesday the 20th, day 50 Monday 1 March, day 90 Saturday 10 April. By hand, in
   * thousands: the payments no payout has reached by that evening.
   *   daily     paid out two days later: today's and yesterday's, always 20; also at the switch
   *   six days  the same without Sundays: Monday 10, Wednesday 20, Monday 10, Saturday 20; Sunday night 10
   *   weekly    each Monday up to the Friday before: Monday Sat-Mon 30, Wednesday Sat-Wed 50, Monday 30,
   *             Saturday a week and a day 80; Sunday night, from Saturday the 2nd, 90
   */
  const day = (n) => new Date(Date.UTC(2027, 0, 10 + n)).toISOString().slice(0, 10);
  const weekday = (n) => new Date(Date.UTC(2027, 0, 10 + n)).getUTCDay();
  const PATTERNS = {
    'every day, paid out two days later': { open: () => true, reach: (d) => [d - 2, d - 2], at: 20000, expected: { 1: 20000, 10: 20000, 50: 20000, 90: 20000 } },
    'six days a week, paid out two days later': { open: (d) => weekday(d) !== 0, reach: (d) => [d - 2, d - 2], at: 10000, expected: { 1: 10000, 10: 20000, 50: 10000, 90: 20000 } },
    'every day, a payout each Monday three days behind': { open: () => true, reach: (d) => (weekday(d) === 1 ? [d - 9, d - 3] : null), at: 90000, expected: { 1: 30000, 10: 50000, 50: 30000, 90: 80000 } },
  };
  const until = (n, { open, reach }) => {
    const days = Array.from({ length: n + 21 }, (_, i) => i - 20);
    const paid = days.filter(open);
    // Finance also enters the payouts of the last days before the switch.
    const payouts = days.filter((d) => d > -7 && reach(d)).map((d) => [d, paid.filter((p) => p >= reach(d)[0] && p <= reach(d)[1]).length * 10000]).filter(([, gross]) => gross);
    return { payments: paid.map((d) => payment(`day ${d}`, 10000, `${day(d)}T12:00:00+05:30`)), expenses: payouts.map(([d, gross]) => settlement(`day ${d}`, gross, day(d))) };
  };
  describe.each([['the evening before', '2027-01-10T23:00:00+05:30'], ['that night', '2027-01-11T00:30:00+05:30']])('opened %s', (_when, opened) => {
    test.each(Object.entries(PATTERNS))('%s: days 1, 10, 50 and 90 as worked out by hand', async (_name, pattern) => {
      const said = {};
      for (const n of Object.keys(pattern.expected)) {
        clockAt(`${day(Number(n))}T23:30:00+05:30`);
        const s = server(until(Number(n), pattern), held(pattern.at, opened));
        said[n] = (await s.razorpay()).data.still_with_razorpay;
        expect(receivable(await s.sheet(day(Number(n))))).toBe(said[n]);
      }
      expect(said).toEqual(pattern.expected);
    });
  });
});

describe('TDS', () => {
  const before = (key, date, tds) => payout(`old ${key}`, date, tds, `${date}T10:00:00+05:30`);
  const after = (key, date, tds) => payout(`new ${key}`, date, tds, '2026-12-12T10:00:00+05:30');
  const month = (r, m) => r.data.months.find((x) => x.month === m);

  test('what the old system deducted counts as deducted, not as outstanding, overdue or next due', async () => {
    const s = server({ payouts: [before('sep', '2026-09-30', 60), before('oct', '2026-10-31', 100), before('dec', '2026-12-05', 30), after('dec', '2026-12-12', 80)] });
    const r = await s.tds();
    expect(month(r, '2026-10')).toMatchObject({ tds: 100, outstanding: 0, old_tds: 100, old_tds_open: 100, status: 'old' });
    expect(month(r, '2026-12')).toMatchObject({ tds: 110, outstanding: 80, old_tds: 30, old_tds_open: 30, status: 'due' });
    expect(month(r, '2026-11')).toMatchObject({ tds: 0, outstanding: 0, status: 'none' });
    expect(month(r, '2026-11')).not.toHaveProperty('old_tds');
    expect(r.data).toMatchObject({ totals: { tds: 270, outstanding: 80 }, overdue_count: 0, next_due: { month: '2026-12', amount: 80, overdue: false }, from_old_system: { tds: 190, open: 190, payouts: 3, until: '2026-12-10' } });
    const sheet = await s.sheet();
    expect(tdsPayable(sheet)).toMatchObject({ amount: 80, detail: expect.stringContaining('Deducted ₹80 − paid to government ₹0') });
    expect(sheet.data.not_tracked).toEqual({ razorpay: { count: 0, amount: 0 }, tds: { payouts: 3, amount: 190 } });
  });

  test.each([
    ['less than the new part', 50, { outstanding: 30, old_tds_open: 30, status: 'due' }],
    ['the new part and some of the old', 90, { outstanding: 0, old_tds_open: 20, status: 'deposited' }],
    ['both', 110, { outstanding: 0, old_tds_open: 0, status: 'deposited' }],
    ['more than both', 120, { outstanding: -10, old_tds_open: 0, status: 'over' }],
  ])('a deposit pays the new system\'s part first: %s', async (_what, amount, expected) => {
    const s = server({ payouts: [before('dec', '2026-12-05', 30), after('dec', '2026-12-12', 80)], tds_deposits: [deposit('dec', '2026-12', amount)] });
    const r = await s.tds();
    expect(month(r, '2026-12')).toMatchObject({ deposited: amount, ...expected });
    expect(r.data).toMatchObject({ totals: { outstanding: expected.outstanding }, from_old_system: { open: expected.old_tds_open } });
    expect(tdsPayable(await s.sheet()).amount).toBe(expected.outstanding);
  });

  test('a month with only old TDS stays "old" until all of it is recorded as paid', async () => {
    const rows = (amount) => ({ payouts: [before('oct', '2026-10-31', 100)], tds_deposits: [deposit('oct', '2026-10', amount)] });
    expect(month(await server(rows(40)).tds(), '2026-10')).toMatchObject({ outstanding: 0, old_tds_open: 60, status: 'old' });
    const all = await server(rows(100)).tds();
    expect(month(all, '2026-10')).toMatchObject({ outstanding: 0, old_tds_open: 0, status: 'deposited' });
    expect(all.data.from_old_system).toEqual({ tds: 100, open: 0, payouts: 1, until: '2026-12-10' });
  });

  test('where nothing was copied everything is as before', async () => {
    const s = server({ payouts: [before('oct', '2026-10-31', 100)], tds_deposits: [deposit('oct', '2026-10', 40)] }, null);
    const r = await s.tds();
    expect(month(r, '2026-10')).toMatchObject({ tds: 100, outstanding: 60, status: 'overdue' });
    expect(r.data).toMatchObject({ overdue_count: 1, from_old_system: null });
    const sheet = await s.sheet();
    expect(tdsPayable(sheet).amount).toBe(60);
    expect(sheet.data.not_tracked).toBeNull();
  });
});

test('the balance sheet balances with the bank balance finance enters', async () => {
  // Old: ₹1,000 paid through Razorpay in October and long in the bank, and ₹1,000 of 9 December it still
  // held; ₹540 to the therapist and ₹60 TDS paid out for the first. New: ₹1,000 still with Razorpay.
  // Two times ₹600 are not paid to the therapist yet.
  const on = (key, date) => seed.session(key, { psychologist_id: ASHA.id, client_id: seed.id('client'), ...seed.on(date) });
  const rows = {
    sessions: [on('old', '2026-10-05'), on('held', '2026-12-09'), on('new', '2026-12-14')], doctor_commissions: [seed.rate(ASHA, seed.SINGLE)], packages: [], commission_history: [],
    payments: [payment('old', 1000, '2026-10-05T10:00:00+05:30'), payment('held', 1000, '2026-12-09T10:00:00+05:30'), payment('new', 1000, '2026-12-14T10:00:00+05:30')],
    payouts: [payout('old', '2026-10-31', 60, '2026-10-31T10:00:00+05:30')],
    balance_sheet_items: [{ id: seed.id('bank'), section: 'cash_bank', name: 'Bank', amount: 400, as_of: '2026-12-20', notes: null }],
  };
  const { data } = await server(rows, { opened_at: OPENED, razorpay_held: 1000 }).sheet();
  expect(data.totals).toMatchObject({ assets: 2400, liabilities: 1200, equity: 1200, difference: 0 });
  expect(data.not_tracked).toEqual({ razorpay: { count: 0, amount: 0 }, tds: { payouts: 1, amount: 60 } });
  // As it was: the first payment counted a second time, and the TDS still owed.
  expect((await server(rows, null).sheet()).data.totals.difference).toBe(940);
});

test('a database without the table is one where nothing was copied; any other failure is an error', async () => {
  const s = server({ payments: OLD });
  s.db.missingTables.add('old_system_handover');
  expect(await s.razorpay()).toMatchObject({ status: 200, data: { still_with_razorpay: 3500, from_old_system: null } });
  for (const page of ['razorpay', 'tds', 'sheet']) for (const on of [1, 2]) {
    const failing = server({ payments: OLD });
    failing.db.fail({ table: 'old_system_handover', on });
    expect([page, (await failing[page]()).status]).toEqual([page, 500]);
    expect([page, (await failing[page]()).status]).toEqual([page, 200]);
  }
});

test('a renewal call is asked for only when the package was used or bought in the last 60 days', async () => {
  const pack = (key, over = {}) => ({ id: seed.id(`pack ${key}`), client_id: seed.id(`client ${key}`), package_id: seed.id('plan'), remaining_sessions: 1, status: 'active', created_at: '2026-01-05T10:00:00+05:30', ...over });
  const used = (key, scheduled_date, over = {}) => ({ id: seed.id(`used ${key}`), client_id: seed.id(`client ${key}`), package_id: seed.id('plan'), package_group_id: null, status: 'completed', scheduled_date, ...over });
  // As many long-ended ones as an old system has: the old limit of 200 would not have reached the rest.
  const ended = Array.from({ length: 1200 }, (_, i) => pack(`ended ${i}`));
  jest.resetModules();
  const created = jest.fn(async () => true);
  jest.doMock('../controllers/tasksController', () => ({ createTask: created, remindDeadlines: async () => 0 }));
  jest.doMock('../utils/people', () => ({ ...jest.requireActual('../utils/people'), teamByName: async (name) => ({ id: name }), teamMembers: async () => [] }));
  const db = require('./support/pagedDatabase.cjs');
  db.load({
    client_packages: [...ended, pack('sixty'), pack('sixty one'), pack('cancelled'), pack('other package'), pack('by group', { package_id: null }), pack('just bought', { created_at: '2026-12-01T10:00:00+05:30' }), pack('two left', { remaining_sessions: 2 }), pack('closed', { status: 'expired' })],
    sessions: [used('ended 1', '2026-02-01'), used('sixty', '2026-10-21'), used('sixty one', '2026-10-20'), used('cancelled', '2026-12-01', { status: 'cancelled' }), used('other package', '2026-12-01', { package_id: seed.id('another') }),
      used('by group', '2026-12-01', { package_id: null, package_group_id: seed.id('pack by group') }), used('two left', '2026-12-01'), used('closed', '2026-12-01')],
  });
  await require('../services/autoTasksService').runAutoTasks();
  const keys = created.mock.calls.map(([t]) => t.auto_key).filter((k) => k.startsWith('renewal:')).sort();
  expect(keys).toEqual(['sixty', 'by group', 'just bought'].map((k) => `renewal:${seed.id(`pack ${k}`)}`).sort());
});
