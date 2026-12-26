/**
 * Story 5.8, decided on 26 December: neither the therapist's rate nor Koott's part is entered for what a
 * session needs, so its payout waits, on every screen and for Mark as paid, and goes on once a rate is
 * there. Before, the therapist got the whole price and Koott ₹0. Made-up people. On a real Postgres:
 * scripts/finance-check/run.js, part waiting.
 */
jest.mock('../config/supabase', () => require('./support/pagedDatabase.cjs').mockModule());
jest.mock('../utils/auditLogger', () => ({ logAction: jest.fn(async () => {}), logRequest: jest.fn(async () => {}) }));
const db = require('./support/pagedDatabase.cjs');
const { call, clockAt, quiet, settle, DECEMBER } = require('./support/financeCalls.cjs');
const seed = require('../scripts/finance-check/seed');
const finance = require('../controllers/financeController');
const { sessionShare } = require('../utils/sessionCommission');

const { id } = seed;
const W = { id: id('therapist Waits'), first_name: 'Wanda', last_name: 'Waits', email: 'wanda@example.test', is_active: true };
const DEC = { dateFrom: '2026-12-01', dateTo: '2026-12-31' };
const sid = (key) => id(`session ${key}`);
const add = (key, day, over) => seed.session(key, { psychologist_id: W.id, client_id: id('client w'), ...seed.on(`2026-12-${day}`), ...over });
const row = (key, over) => ({ id: id(`ledger ${key}`), session_id: sid(key), psychologist_id: W.id, payment_id: null, session_amount: 1000, commission_amount: 0, payment_status: 'pending', notes: null, created_at: '2026-12-10T09:00:00+05:30', ...over });
const pack = (n, over) => ({ session_type: 'Package Session', package_group_id: id('purchase w'), session_count: 3, package_session_number: n, price: n === 1 ? 3000 : 0, ...over });
const WAITING = ['single', 'couple', 'by the system', 'package 1', 'package 2'];
const load = (sheets = []) => db.load({
  psychologists: [W], users: [], packages: [], payments: [], payouts: [], refund_requests: [], audit_logs: [],
  clients: [{ id: id('client w'), first_name: 'A', last_name: 'B', created_at: '2026-01-05T10:00:00+05:30' }],
  sessions: [
    add('single', '01', { price: 2000 }), add('couple', '02', { price: 2500, session_type: 'couple' }), add('by the system', '03'),
    add('package 1', '04', pack(1)), add('package 2', '05', pack(2, { status: 'no_show' })), add('package 3', '28', pack(3, { status: 'booked' })),
    add('on the session', '06', { therapist_commission: 700 }), add('typed', '07'), add('paid', '08'), add('cancelled', '09', { status: 'cancelled' }),
  ],
  // `typed`: Finance typed that Koott keeps nothing. `paid`: settled long ago at the whole price.
  commission_history: [row('by the system'), row('typed', { notes: 'MANUAL_COMMISSION_EDIT' }), row('paid', { payment_status: 'paid' })],
  doctor_commissions: sheets,
});
const sheet = (over) => ({ ...seed.rate(W, over), created_at: '2026-12-15T09:00:00+05:30', updated_at: '2026-12-15T09:00:00+05:30' });
const RATES = { doctor_commission_first_session: 600, doctor_commission_followup: 500, commission_amounts: { individual: 400 }, doctor_commission_packages: { couple_session: 900, package_3_first_session: 1800, package_3_followup: 1500 } };
const get = async (handler, req) => { const r = await call(finance[handler], req); expect(r.status).toBe(200); return r.data; };
const pending = async () => (await get('getPendingPayouts', { query: DEC })).payouts[0];
const pay = (body) => call(finance.markPayoutAsPaid, { body: { psychologist_id: W.id, ...body } });
const paidIds = () => db.rows('commission_history').filter((h) => h.payment_status === 'paid').map((h) => h.session_id);
const change = (key, body) => call(finance.updateSessionCommission, { params: { sessionId: sid(key) }, body });

beforeAll(quiet);
beforeEach(() => { clockAt(DECEMBER); load(); });
afterEach(settle);
afterAll(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

describe('what waits', () => {
  const single = { price: 1000 };
  const couple = { price: 1000, session_type: 'couple' };
  const three = { price: 3000, session_type: 'Package Session', session_count: 3, package_session_number: 1 };
  const next = { ...three, price: 0, package_session_number: 2 };
  const [NO, NONE] = [{ amount: 0, waits: true }, { waits: false }];
  test.each([
    ["Koott's part alone, a next session without the others of its purchase", next, { commission_amounts: { package_3: 0 } }, { ...NO, noPrice: true }],
    ['no rate sheet', single, null, NO], ['a couple, no sheet', couple, null, NO], ['a package, no sheet', three, null, NO], ['its next session', next, null, NO],
    ['an empty sheet', single, {}, NO], ['only packages are entered', single, { commission_amounts: { package: 700 } }, NO],
    ['only single sessions are entered, a package', three, { doctor_commission_first_session: 600, commission_amounts: { individual: 400 } }, NO],
    ['another size of package is entered', three, { doctor_commission_packages: { package_5_followup: 2500 } }, NO],
    ['a box that was emptied', single, { commission_amounts: { individual: '' } }, NO],
    ["a therapist's rate of 0 and nothing for Koott", single, { doctor_commission_first_session: 0 }, NO],
    ["a typed 0 for Koott's part", single, { commission_amounts: { individual: 0 } }, { amount: 1000, ...NONE }],
    ['the same as text', single, { commission_amounts: { individual: '0' } }, { amount: 1000, ...NONE }],
    ['the same in the old column', single, { commission_amounts: { individual: '' }, commission_amount_individual: 0 }, { amount: 1000, ...NONE }],
    ['the same, a package', three, { commission_amounts: { package_3: 0 } }, { amount: 1000, ...NONE }],
    ["Koott's part of a package", three, { commission_amounts: { package: 600 } }, { amount: 800, ...NONE }],
    ['a rate', single, { doctor_commission_followup: 600 }, { amount: 600, ...NONE }],
    ["a couple's rate, a package of a couple", { ...three, session_type: 'couple' }, { doctor_commission_individual: 900 }, { amount: 900, ...NONE }],
    ['a session without a price', { price: 0 }, null, { amount: 0, ...NONE }],
    ['typed on the session', { ...single, therapist_commission: 700 }, null, { amount: 700, ...NONE }],
  ])('%s', (_, session, rates, want) => { expect(sessionShare(session, rates, null, { isFirstSession: true })).toMatchObject(want); });
});

test('Pending: a waiting session is shown without shares, is not due, and is in no sum; the others can be paid', async () => {
  const p = await pending();
  expect(p).toMatchObject({ waiting_sessions: 5, completed_sessions: 2, pending_payout_amount: 1700, total_doctor_wallet: 1700, can_mark_paid: true, payout_state: 'pending' });
  const of = (key) => p.session_details.find((s) => s.session_id === sid(key));
  for (const key of WAITING) expect([key, of(key)]).toEqual([key, expect.objectContaining({ payout_status: 'not_due', doctor_wallet: null, company_commission: null, waits_for_rate: true, wait_reason: 'no rate entered' })]);
  expect(WAITING.map((k) => of(k).session_amount)).toEqual([2000, 2500, 1000, 1000, 1000]);
  expect(of('package 3')).toMatchObject({ payout_status: 'not_due', doctor_wallet: null, waits_for_rate: false, wait_reason: 'no rate entered' }); // still to come
  expect(of('typed')).toMatchObject({ payout_status: 'pending', doctor_wallet: 1000, waits_for_rate: false, wait_reason: null });
});

test('every other place that shows or adds what is due agrees', async () => {
  const { summary, sessions } = await get('getDoctorFinanceProfile', { params: { psychologistId: W.id }, query: DEC });
  expect(summary).toMatchObject({ waiting_sessions: 5, payout_pending: 1700, payout_paid: 1000, payout_not_due: 0, doctor_earnings: 2700, not_split_amount: 8500 });
  expect(summary.upcoming_sessions).toBe(1);
  expect(sessions.find((s) => s.session_id === sid('single'))).toMatchObject({ payout_status: 'not_due', doctor_amount: null, company_amount: null, waits_for_rate: true, wait_reason: 'no rate entered' });
  // What came in is what each got and what is not split yet: nothing of it is called Koott's.
  // The other ₹1,000 is the cancelled session's, which is on this page in the gross alone, also with a rate.
  expect(summary.gross_revenue - 1000).toBe(summary.doctor_earnings + summary.company_earnings + summary.not_split_amount);

  const [earned] = (await get('getCommissions', { query: DEC })).commissions;
  expect(earned).toMatchObject({ waiting_sessions: 5, not_split_amount: 8500, pending_payout: 1700, total_to_doctor_wallet: 2700, company_earnings: summary.company_earnings });
  const revenue = await get('getRevenue', { query: DEC });
  expect(revenue).toMatchObject({ waiting_sessions: 4, // this report has completed sessions only, not the no-show
    not_split_amount: 8500, therapist_share: 2700 });
  const board = (await get('getDashboard', { query: DEC })).summary;
  expect(board).toMatchObject({ waiting_sessions: 5, not_split_amount: 8500, payout: 2700, pending_payouts: 0, total_doctor_wallet: 2700 }); // its own rule: completed is `payout`
  expect(board.net_profit).toBe(board.total_revenue - board.refund_total - 2700 - 8500); // set aside, not profit
  const { profitAndLoss, balanceSheet } = require('../utils/financialStatements');
  const pl = await profitAndLoss('2026-12-01', '2026-12-31');
  expect(pl.expenses).toMatchObject({ therapist_fees: 11200, therapist_fees_waiting: { sessions: 5, amount: 8500 } });
  expect(JSON.stringify(await balanceSheet('2026-12-31'))).toContain("set aside: no rate is entered, so the therapist's part is not known yet");

  const one = (await get('getSessionDetails', { params: { sessionId: sid('single') } })).session.commission_split;
  expect(one).toMatchObject({ doctor_wallet: null, company_commission: null, waits_for_rate: true, wait_reason: 'no rate entered' });
  const listed = (await get('getSessions', { query: { ...DEC, limit: 100 } })).sessions.find((s) => s.id === sid('by the system'));
  expect(JSON.stringify(listed)).not.toMatch(/"(company_commission|commission_amount|doctor_wallet)":\d/);

  const own = await call(require('../controllers/psychologistController').getSessions, { user: { id: W.id, role: 'psychologist' }, query: { limit: 100 } });
  const wallet = Object.fromEntries(own.data.sessions.map((s) => [s.id, [s.doctor_wallet, s.waits_for_rate]]));
  expect([wallet[sid('single')], wallet[sid('typed')], wallet[sid('paid')]]).toEqual([[null, true], [1000, false], [1000, false]]);
});

describe('Mark as paid', () => {
  test('by period: the others are paid, the waiting ones are left and counted; TDS and the payout know only the paid', async () => {
    const r = await pay({ month: 12, year: 2026 });
    expect(r).toMatchObject({ status: 200, data: { session_count: 2, total_doctor_wallet: 1700, waiting_sessions: 5, tds_amount: 170, net_payout: 1530 } });
    expect(paidIds().sort()).toEqual(['on the session', 'typed', 'paid'].map(sid).sort());
    expect(await pending()).toMatchObject({ waiting_sessions: 5, completed_sessions: 0, pending_payout_amount: 0, can_mark_paid: false, payout_state: 'not_due' });
    expect(await pay({ month: 12, year: 2026 })).toMatchObject({ status: 409, code: 'NO_RATE_ENTERED', message: "No rate is entered for these sessions, so they wait. Enter the therapist's rate or Koott's part first. Nothing was marked." });
    expect(db.rows('payouts')).toHaveLength(1);
  });

  test.each([
    [['typed', 'single'], 'No rate is entered for 1 of these sessions, so it waits. Nothing was marked. Reload to pay the others.'],
    [['typed', 'single', 'package 1'], 'No rate is entered for 2 of these sessions, so they wait. Nothing was marked. Reload to pay the others.'],
    [['single'], "No rate is entered for these sessions, so they wait. Enter the therapist's rate or Koott's part first. Nothing was marked."],
  ])('a list with one in it is refused whole: %j', async (keys, message) => {
    expect(await pay({ sessionIds: keys.map(sid) })).toMatchObject({ status: 409, code: 'NO_RATE_ENTERED', message });
    expect([paidIds(), db.rows('payouts')]).toEqual([[sid('paid')], []]);
  });
});

test('a rate is entered, from a later day on than the sessions: all go on by themselves, at the rate; what was paid stays', async () => {
  load([sheet({ ...RATES, effective_from: '2026-12-19T00:00:00+05:30' })]);
  const p = await pending();
  const { summary } = await get('getDoctorFinanceProfile', { params: { psychologistId: W.id }, query: DEC });
  expect([summary.gross_revenue - 1000, summary.not_split_amount, summary.waiting_sessions]).toEqual([summary.doctor_earnings + summary.company_earnings, 0, 0]);
  const of = Object.fromEntries(p.session_details.map((s) => [s.session_id, s.doctor_wallet]));
  expect(WAITING.map((k) => of[sid(k)])).toEqual([600, 900, 500, 500, 500]); // by the system: no longer ₹1,000
  expect(p).toMatchObject({ waiting_sessions: 0, completed_sessions: 7, pending_payout_amount: 1700 + 3000 });
  expect(await pay({ month: 12, year: 2026 })).toMatchObject({ status: 200, data: { session_count: 7, total_doctor_wallet: 4700, waiting_sessions: 0 } });
  expect(db.rows('commission_history').find((h) => h.session_id === sid('paid'))).toMatchObject({ session_amount: 1000, commission_amount: 0 });
});

test("a typed 0 for Koott's part: nothing waits, and the therapist gets the whole price, also of a package's later sessions", async () => {
  load([sheet({ commission_amounts: { individual: 0, package: 0 } })]);
  const p = await pending();
  expect(p).toMatchObject({ waiting_sessions: 0, pending_payout_amount: 1700 + 2000 + 2500 + 1000 + 1000 + 1000 });
  expect(p.session_details.find((s) => s.session_id === sid('package 3'))).toMatchObject({ doctor_wallet: 1000 }); // still to come
});

// Below zero: the rate was above the price, which is what such a row pays.
test.each([[400, 600], [-200, 1000]])("the system's row that was written by a rate keeps its amount, also when that rate is gone: Koott %i", async (koott, pays) => {
  load([]);
  db.table('commission_history').find((h) => h.session_id === sid('by the system')).commission_amount = koott;
  expect((await pending()).session_details.find((s) => s.session_id === sid('by the system'))).toMatchObject({ payout_status: 'pending', doctor_wallet: pays });
});

describe('the amounts of one session', () => {
  const REFUSED = { status: 409, code: 'NO_RATE_ENTERED', message: "No rate is entered for this session, so its payout waits. Enter the rate, or type the therapist's amount. Nothing was saved." };
  test.each([[{ commission_amount: 0 }], [{ commission_amount: 0, payout_status: 'paid' }], [{ commission_amount: 0, session_sequence: 'followup' }]])('%j alone does not decide it', async (body) => {
    const before = db.rows('commission_history');
    expect(await change('single', body)).toMatchObject(REFUSED);
    expect(db.rows('commission_history')).toEqual(before);
  });
  test.each([[{ session_amount: 2000, commission_amount: 0, doctor_wallet: 2000 }, 2000], [{ session_amount: 2000, commission_amount: 500 }, 1500]])('%j does', async (body, amount) => {
    expect((await change('single', body)).status).toBe(200);
    expect(await pending()).toMatchObject({ waiting_sessions: 4, pending_payout_amount: 1700 + amount });
  });
});

test('completing one writes no row while it waits, so the rate counts later', async () => {
  const { calculateAndRecordCommission } = require('../services/commissionCalculationService');
  await expect(calculateAndRecordCommission(sid('single'))).rejects.toThrow('not configured');
  expect(db.rows('commission_history').some((h) => h.session_id === sid('single'))).toBe(false);
});

test('what is owed to a therapist who waits keeps a client from being erased', async () => {
  const { ids, noRate } = await require('../services/clientErasure').nothingDue(id('client w'));
  expect([ids.filter((i) => WAITING.map(sid).includes(i)), noRate]).toEqual([[], 5]);
});
