/**
 * Story 5.5, criteria 4 to 8: what a therapist is owed, and settling it whole and once.
 * Rows: scripts/finance-check/seed.js. PostgREST stand-in: support/pagedDatabase.cjs; the
 * database function itself runs against a real Postgres in scripts/finance-check/run.js.
 */
jest.mock('../config/supabase', () => require('./support/pagedDatabase.cjs').mockModule());
jest.mock('../utils/auditLogger', () => ({ logAction: jest.fn(async () => {}) }));
const db = require('./support/pagedDatabase.cjs');
const { call, clockAt, quiet, settle, DECEMBER } = require('./support/financeCalls.cjs');
const seed = require('../scripts/finance-check/seed');
const finance = require('../controllers/financeController');
const { supabaseAdmin } = require('../config/supabase');
const { calculateAndRecordCommission, recalculateCommission } = require('../services/commissionCalculationService');

const { id } = seed;
const DEC = { month: 12, year: 2026 };
const DEC_RANGE = { dateFrom: '2026-12-01', dateTo: '2026-12-31' };

jest.setTimeout(60000);
beforeAll(quiet);
beforeEach(() => clockAt(DECEMBER));
afterEach(settle);
afterAll(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

const pending = async (query) => (await call(finance.getPendingPayouts, { query })).data.payouts;
const settled = async (query) => (await call(finance.getDoctorPayouts, { query: { status: 'completed', ...query } })).data.payouts;
const profile = async (therapist, query = {}) => (await call(finance.getDoctorFinanceProfile, { params: { psychologistId: therapist }, query })).data;
const pay = (body) => call(finance.markPayoutAsPaid, { body });
const ledger = (key) => db.rows('commission_history').filter((h) => h.session_id === id(`session ${key}`));
const amounts = (h) => ({ amount: h.session_amount, koott: h.commission_amount, therapist: h.session_amount - h.commission_amount, status: h.payment_status });

describe('criterion 4: a no-show is paid', () => {
  const GAURI = id('therapist Gauri');
  const NO_SHOW = id('session noshow no-show');
  beforeEach(() => db.load(seed.build(['noshow'])));

  test('₹1,800 due for three sessions and ₹600 for one still to be held, each in one group', async () => {
    const [row] = await pending({ ...DEC, psychologistId: GAURI });
    expect(row).toMatchObject({ completed_sessions: 3, pending_payout_amount: 1800, upcoming_sessions: 1, not_due_payout: 600, total_sessions: 4, payout_state: 'pending', can_mark_paid: true });
    const groups = row.session_details.map((s) => [s.session_id, s.payout_status, s.doctor_wallet]);
    expect(new Set(groups.map(([s]) => s)).size).toBe(4);
    expect(groups.filter(([, g]) => g === 'pending')).toHaveLength(3);
    expect(groups.find(([s]) => s === NO_SHOW)).toEqual([NO_SHOW, 'pending', 600]);

    const { summary, sessions } = await profile(GAURI, DEC_RANGE);
    expect(summary).toMatchObject({ payout_pending: 1800, payout_not_due: 600, payout_paid: 0, completed_sessions: 2, no_show_sessions: 1, upcoming_sessions: 1 });
    expect(sessions.find((s) => s.session_id === NO_SHOW).payout_status).toBe('pending');

    const { commissions } = (await call(finance.getCommissions, { query: DEC_RANGE })).data;
    expect(commissions[0]).toMatchObject({ pending_payout: 1800, not_due_payout: 600, completed_payout: 0, completed_sessions: 2, no_show_sessions: 1 });
  });

  test('marked as paid: ₹1,800 less TDS of ₹180 is ₹1,620, and the no-show is in Completed', async () => {
    const [row] = await pending({ ...DEC, psychologistId: GAURI });
    const due = row.session_details.filter((s) => s.payout_status === 'pending').map((s) => s.session_id);
    const paid = await pay({ psychologist_id: GAURI, sessionIds: due, ...DEC_RANGE, ...DEC });
    expect(paid).toMatchObject({ status: 200, success: true, data: { tds_percentage: 10, tds_amount: 180, net_payout: 1620, total_commission: 1200, session_count: 3, total_doctor_wallet: 1800, notes: 'Marked as paid for December 2026' } });

    const [after] = await pending(DEC);
    expect(after).toMatchObject({ pending_payout_amount: 0, completed_sessions: 0, payout_state: 'not_due', can_mark_paid: false, not_due_payout: 600 });
    const [done] = await settled(DEC_RANGE);
    expect(done).toMatchObject({ total_sessions: 3, total_doctor_wallet: 1800, total_company_commission: 1200 });
    expect(done.session_details.find((s) => s.session_id === NO_SHOW)).toMatchObject({ status: 'no_show', doctor_wallet: 600 });
    const { summary } = await profile(GAURI, DEC_RANGE);
    expect(summary).toMatchObject({ payout_paid: 1800, payout_pending: 0, payout_not_due: 600 });
  });

  test('cancelled and refunded sessions still pay nothing', async () => {
    const rows = seed.build(['noshow']);
    const [first] = rows.sessions;
    ['cancelled', 'refunded'].forEach((status) => rows.sessions.push({ ...first, id: id(status), status }));
    db.load(rows);
    expect((await pending(DEC))[0]).toMatchObject({ total_sessions: 4, pending_payout_amount: 1800, not_due_payout: 600 });
    const { summary, sessions } = await profile(GAURI, DEC_RANGE);
    expect(summary).toMatchObject({ payout_pending: 1800, payout_not_due: 600, cancelled_sessions: 2, doctor_earnings: 2400 });
    expect(sessions.filter((s) => s.payout_status === 'void').map((s) => s.doctor_amount)).toEqual([0, 0]);
    const dash = (await call(finance.getDashboard, { query: { allTime: 'true' } })).data.summary;
    expect(dash).toMatchObject({ total_doctor_wallet: 2400, refund_total: 2000 });
    expect((await pay({ psychologist_id: GAURI, sessionIds: [id('cancelled')] })).status).toBe(404);
  });
});

describe('criterion 5: a couple package that came from Wix', () => {
  const HEMA = id('therapist Hema');
  const load = (parts) => db.load(seed.build(parts));

  test.each([['without the mark', false], ['on a database without Wix data', true]])('%s: ₹1,500 in all', async (_name, noColumn) => {
    // A server of its own: once one has seen the column, it does not ask again.
    jest.resetModules();
    const own = require('./support/pagedDatabase.cjs');
    const { getPendingPayouts, markPayoutAsPaid } = require('../controllers/financeController');
    own.load(seed.build(['couple']));
    if (noColumn) own.missingColumns.sessions = ['wix_payload'];
    const [row] = (await call(getPendingPayouts, { query: DEC })).data.payouts;
    expect(row).toMatchObject({ pending_payout_amount: 1500, total_company_commission: 3000 });
    expect(own.requests.some((r) => r.filters.some((f) => String(f.value).includes('wix_payload')))).toBe(!noColumn);
    expect((await call(markPayoutAsPaid, { body: { psychologist_id: HEMA, ...DEC } })).data).toMatchObject({ total_doctor_wallet: 1500 });
  });

  test('with the Wix mark: shown as couple, ₹900 a session, ₹2,700 in all, Koott ₹1,800', async () => {
    load(['couple', 'wix']);
    const [row] = await pending({ ...DEC, psychologistId: HEMA });
    expect(row).toMatchObject({ pending_payout_amount: 2700, total_company_commission: 1800, session_counts_by_type: { couple_package_3: 3 } });
    expect(row.session_details.map((s) => [s.is_couple, s.session_type_label, s.session_amount, s.doctor_wallet, s.company_commission]))
      .toEqual([1, 2, 3].map((k) => [true, `Couple Package ${k}/3`, 1500, 900, 600]));
    const { summary, sessions } = await profile(HEMA, DEC_RANGE);
    expect(summary).toMatchObject({ doctor_earnings: 2700, company_earnings: 1800, gross_revenue: 4500 });
    expect(sessions.every((s) => s.is_couple && s.package_label.startsWith('Couple Package '))).toBe(true);
    const listed = (await call(finance.getSessions, { query: { ...DEC_RANGE, includeUnpaid: 'true' } })).data.sessions;
    expect(listed.map((s) => [s.is_couple, s.session_type])).toEqual([[true, 'package'], [true, 'package'], [true, 'package']]);
    expect((await call(finance.getSessionDetails, { params: { sessionId: id('session couple 2') } })).data.session).toMatchObject({ is_couple: true, session_type: 'package', commission_split: { doctor_wallet: 900, company_commission: 600, session_amount: 1500 } });
  });

  test('its last session completed in the new system is recorded at the couple rate', async () => {
    const rows = seed.build(['couple', 'wix']);
    rows.sessions[2].status = 'booked';
    db.load(rows);
    db.table('sessions').find((s) => s.id === id('session couple 3')).status = 'completed';
    await calculateAndRecordCommission(id('session couple 3'));
    expect(ledger('couple 3').map((h) => h.session_amount - h.commission_amount)).toEqual([900]);
    expect((await pending(DEC))[0]).toMatchObject({ pending_payout_amount: 2700, total_company_commission: 1800 });
    expect(db.rows('sessions').map((s) => s.session_type)).toEqual(['package', 'package', 'package']);
  });

  test('a session already settled at the individual rate keeps its amount', async () => {
    const rows = seed.build(['couple', 'wix']);
    rows.commission_history.push({ id: id('old'), session_id: id('session couple 1'), psychologist_id: HEMA, session_amount: 1500, commission_amount: 1000, payment_status: 'paid', notes: null });
    db.load(rows);
    const [done] = await settled(DEC_RANGE);
    expect(done.session_details).toMatchObject([{ session_amount: 1500, company_commission: 1000, doctor_wallet: 500, is_couple: true }]);
    expect((await pay({ psychologist_id: HEMA, ...DEC })).data).toMatchObject({ total_doctor_wallet: 1800, session_count: 2 });
    expect(amounts(ledger('couple 1')[0])).toEqual({ amount: 1500, koott: 1000, therapist: 500, status: 'paid' });
  });

  test('only the three short texts are read from the Wix data, never the value itself', async () => {
    load(['couple', 'wix']);
    await pending({ ...DEC, psychologistId: HEMA });
    await profile(HEMA);
    await call(finance.getSessionDetails, { params: { sessionId: id('session couple 1') } });
    const reads = db.requests.filter((r) => r.table === 'sessions');
    expect(reads.some((r) => r.select.includes('wix_payload'))).toBe(true);
    for (const r of reads) {
      expect(r.select).not.toMatch(/wix_payload(?!->>(bookingType|booking_type|session_type)\b)/);
      expect(r.select.trim()).not.toMatch(/^\*|,\s*\*/);
    }
  });
});

describe('criterion 6: a package paid on its first session', () => {
  const INDU = id('therapist Indu');
  beforeEach(() => db.load(seed.build(['package'])));

  test('each session is saved as ₹1,500 / ₹600 / ₹900, and ₹2,430 is paid', async () => {
    const paid = await pay({ psychologist_id: INDU, ...DEC });
    expect(paid.data).toMatchObject({ total_doctor_wallet: 2700, tds_amount: 270, net_payout: 2430, total_commission: 1800 });
    [1, 2, 3].forEach((k) => expect(ledger(`package ${k}`).map(amounts)).toEqual([{ amount: 1500, koott: 600, therapist: 900, status: 'paid' }]));
    const [done] = await settled(DEC_RANGE);
    expect(done).toMatchObject({ total_doctor_wallet: 2700, total_company_commission: 1800 });
  });

  test('rows saved below zero when the follow-ups were completed are put right', async () => {
    for (const k of [1, 2, 3]) await calculateAndRecordCommission(id(`session package ${k}`));
    expect(ledger('package 2')[0].commission_amount).toBe(-900); // as completing a ₹0 follow-up records it
    expect((await pending(DEC))[0]).toMatchObject({ pending_payout_amount: 2700, total_company_commission: 1800 });
    await pay({ psychologist_id: INDU, ...DEC });
    [1, 2, 3].forEach((k) => expect(ledger(`package ${k}`).map(amounts)).toEqual([{ amount: 1500, koott: 600, therapist: 900, status: 'paid' }]));
  });

  test('an amount corrected by hand is kept, and the package keeps its price', async () => {
    const changed = await call(finance.updateSessionCommission, { params: { sessionId: id('session package 2') }, body: { session_amount: 1500, commission_amount: 500 } });
    expect(changed).toMatchObject({ status: 200, data: { doctor_wallet: 1000, commission_amount: 500, session_amount: 1500 } });
    const paid = await pay({ psychologist_id: INDU, ...DEC });
    expect(paid.data).toMatchObject({ total_doctor_wallet: 2800 });
    expect(amounts(ledger('package 2')[0])).toEqual({ amount: 1500, koott: 500, therapist: 1000, status: 'paid' });
    [1, 3].forEach((k) => expect(amounts(ledger(`package ${k}`)[0])).toMatchObject({ koott: 600, therapist: 900 }));
    expect(db.rows('sessions').map((s) => s.price)).toEqual([4500, 0, 0]);
  });

  test.each([1, 2])('session %i: Koott\'s share typed on the sessions page, which sends no amount: ₹1,500 / ₹500 / ₹1,000', async (k) => {
    const sessionId = id(`session package ${k}`);
    // Exactly what koott-f's handleSaveCommission sends.
    const saved = await call(finance.updateSessionCommission, { params: { sessionId }, body: { commission_amount: 500 } });
    expect(saved).toMatchObject({ status: 200, data: { session_amount: 1500, commission_amount: 500, doctor_wallet: 1000 } });
    const shown = (await call(finance.getSessionDetails, { params: { sessionId } })).data.session.commission_split;
    expect(shown).toMatchObject({ session_amount: 1500, company_commission: 500, doctor_wallet: 1000 });
    const [row] = await pending({ ...DEC, psychologistId: INDU });
    expect(row).toMatchObject({ pending_payout_amount: 2800 });
    expect(row.session_details.map((s) => s.doctor_wallet)).toEqual([1, 2, 3].map((n) => (n === k ? 1000 : 900)));
    // Typed again: still its own part of the package.
    expect((await call(finance.updateSessionCommission, { params: { sessionId }, body: { commission_amount: 600 } })).data).toMatchObject({ session_amount: 1500, doctor_wallet: 900 });
    expect(db.rows('sessions').map((s) => s.price)).toEqual([4500, 0, 0]);
  });

  // Three at ₹2,000 with ₹900 a session for the therapist: Koott's loss of ₹700, exactly.
  const LOSS = [[666.67, 900, -233.33], [666.67, 900, -233.33], [666.66, 900, -233.34]];
  const three = (list) => list.map((s) => [s.session_amount, s.doctor_wallet ?? s.doctor_amount, s.company_commission ?? s.company_amount]);
  test.each([['no rows yet', false], ['rows recorded on completion', true]])('sold for less than the therapist gets (%s): ₹900 a session, and Koott\'s loss of ₹700 on every screen', async (_name, recorded) => {
    const rows = seed.build(['package']);
    rows.sessions[0].price = 2000;
    db.load(rows);
    if (recorded) for (const k of [1, 2, 3]) await calculateAndRecordCommission(id(`session package ${k}`));
    const [due] = await pending({ ...DEC, psychologistId: INDU });
    expect(due).toMatchObject({ pending_payout_amount: 2700, total_company_commission: -700, profile_gross_revenue: 2000 });
    expect(three(due.session_details)).toEqual(LOSS);
    const own = await profile(INDU, DEC_RANGE);
    expect(own.summary).toMatchObject({ gross_revenue: 2000, doctor_earnings: 2700, company_earnings: -700 });
    expect(three([...own.sessions].reverse())).toEqual(LOSS);
    for (const k of [1, 2, 3]) {
      const split = (await call(finance.getSessionDetails, { params: { sessionId: id(`session package ${k}`) } })).data.session.commission_split;
      expect(three([split])).toEqual([LOSS[k - 1]]);
    }
    expect((await call(finance.getDashboard, { query: DEC_RANGE })).data.summary).toMatchObject({ total_revenue: 2000, total_doctor_wallet: 2700, total_company_commission: -700 });
    expect((await call(finance.getRevenue, { query: DEC_RANGE })).data).toMatchObject({ total_revenue: 2000, therapist_share: 2700, net_revenue: -700 });
    const paid = await pay({ psychologist_id: INDU, ...DEC });
    expect(paid.data).toMatchObject({ total_doctor_wallet: 2700, total_commission: -700, tds_amount: 270, net_payout: 2430 });
    [1, 2, 3].forEach((k) => expect(ledger(`package ${k}`).map((h) => [h.session_amount, h.commission_amount])).toEqual([[LOSS[k - 1][0], LOSS[k - 1][2]]]));
    const [done] = await settled(DEC_RANGE);
    expect(done).toMatchObject({ total_doctor_wallet: 2700, total_company_commission: -700 });
    expect(three(done.session_details)).toEqual(LOSS);
  });

  test('a loss already spread over the rows stays as it is', async () => {
    const rows = seed.build(['package']);
    rows.sessions[0].price = 2000;
    [[1, 600, -300], [2, 700, -200], [3, 700, -200]].forEach(([k, amount, koott]) => rows.commission_history.push({ id: id(`spread ${k}`), session_id: id(`session package ${k}`), psychologist_id: INDU, session_amount: amount, commission_amount: koott, payment_status: 'pending', notes: null }));
    db.load(rows);
    const [due] = await pending({ ...DEC, psychologistId: INDU });
    expect(three(due.session_details)).toEqual([[600, 900, -300], [700, 900, -200], [700, 900, -200]]);
    expect(due.total_company_commission).toBe(-700);
  });

  test('several sessions of the package with a price: each shows its own loss', async () => {
    const rows = seed.build(['package']);
    rows.sessions.forEach((s) => { s.price = 700; });
    db.load(rows);
    const [due] = await pending({ ...DEC, psychologistId: INDU });
    expect(three(due.session_details)).toEqual([1, 2, 3].map(() => [700, 900, -200]));
  });

  test('also when the amount set by hand costs Koott money', async () => {
    await call(finance.updateSessionCommission, { params: { sessionId: id('session package 3') }, body: { session_amount: 1500, commission_amount: -100 } });
    expect((await pay({ psychologist_id: INDU, ...DEC })).data).toMatchObject({ total_doctor_wallet: 900 + 900 + 1600 });
    expect(amounts(ledger('package 3')[0])).toEqual({ amount: 1500, koott: -100, therapist: 1600, status: 'paid' });
  });

  test('a package amount that does not divide evenly still adds up', async () => {
    const rows = seed.build(['package']);
    rows.sessions[0].price = 4600; // Koott: 1,900 over three
    db.load(rows);
    await pay({ psychologist_id: INDU, ...DEC });
    const saved = [1, 2, 3].map((k) => ledger(`package ${k}`)[0]);
    expect(saved.reduce((t, h) => t + Math.round(h.session_amount * 100), 0)).toBe(460000);
    expect(saved.reduce((t, h) => t + Math.round(h.commission_amount * 100), 0)).toBe(190000);
  });
});

describe('a single session sold below the therapist\'s rate pays its price', () => {
  const GAURI = id('therapist Gauri');
  const KEY = 'noshow completed 1';
  const load = (session = {}, row = null) => {
    const rows = seed.build(['noshow']);
    Object.assign(rows.sessions[0], { price: 500 }, session);
    rows.doctor_commissions[0].doctor_commission_packages = { couple_session: 800 };
    if (row) rows.commission_history.push({ id: id('row'), session_id: id(`session ${KEY}`), psychologist_id: GAURI, payment_status: 'pending', notes: null, ...row });
    db.load(rows);
  };
  const first = async () => {
    const [due] = await pending({ ...DEC, psychologistId: GAURI });
    const s = due.session_details.find((d) => d.session_id === id(`session ${KEY}`));
    return [s.session_amount, s.doctor_wallet, s.company_commission];
  };

  test.each([
    ['₹500, rate ₹600', {}, null, [500, 500, 0]],
    ['the same, recorded at a loss by the system', {}, { session_amount: 500, commission_amount: -100 }, [500, 500, 0]],
    ['a couple session at ₹500, rate ₹800', { session_type: 'Couple Session' }, null, [500, 500, 0]],
    ['corrected by hand at a loss: as typed', {}, { session_amount: 500, commission_amount: -100, notes: 'MANUAL_COMMISSION_EDIT' }, [500, 600, -100]],
    ['the therapist\'s amount typed on the booking: as typed', { therapist_commission: 650 }, null, [500, 650, -150]],
    ['at the usual price nothing changes', { price: 1000 }, null, [1000, 600, 400]],
  ])('%s', async (_name, session, row, want) => {
    load(session, row);
    expect(await first()).toEqual(want);
    await pay({ psychologist_id: GAURI, ...DEC });
    expect(amounts(ledger(KEY)[0])).toEqual({ amount: want[0], koott: want[2], therapist: want[1], status: 'paid' });
  });

  test('Koott\'s ₹0 is the same on the revenue report and the dashboard', async () => {
    load();
    expect((await call(finance.getRevenue, { query: DEC_RANGE })).data).toMatchObject({ total_revenue: 1500, therapist_share: 1100, net_revenue: 400 });
  });

  test('settled at another amount earlier: kept', async () => {
    load({}, { session_amount: 500, commission_amount: -100, payment_status: 'paid' });
    expect((await settled(DEC_RANGE))[0]).toMatchObject({ total_doctor_wallet: 600, total_company_commission: -100 });
  });
});

describe('a session with no type saved', () => {
  test('is a client\'s first session like any other: ₹700 for it, ₹600 for the next', async () => {
    const rows = seed.build(['noshow']);
    rows.sessions[0].session_type = null;
    rows.doctor_commissions[0].doctor_commission_first_session = 700;
    db.load(rows);
    const [due] = await pending({ ...DEC, psychologistId: id('therapist Gauri') });
    expect(due.session_details.filter((s) => s.payout_status === 'pending').map((s) => [s.is_first_session, s.doctor_wallet])).toEqual([[true, 700], [false, 600], [false, 600]]);
  });
});

describe('an id that is not one', () => {
  test.each([
    ['session details', () => call(finance.getSessionDetails, { params: { sessionId: 'abc' } })],
    ['a session\'s share', () => call(finance.updateSessionCommission, { params: { sessionId: 'abc' }, body: { commission_amount: 1 } })],
    ['mark as paid: a session', () => pay({ psychologist_id: id('therapist Gauri'), sessionIds: [id('session noshow completed 1'), 'abc'] })],
    ['mark as paid: the therapist', () => pay({ psychologist_id: 'abc', ...DEC })],
    ['profile', () => call(finance.getDoctorFinanceProfile, { params: { psychologistId: 'abc' } })],
    ['pending payouts', () => call(finance.getPendingPayouts, { query: { psychologistId: 'abc' } })],
    ['completed payouts', () => call(finance.getDoctorPayouts, { query: { psychologist_id: 'abc' } })],
    ['revenue', () => call(finance.getRevenue, { query: { psychologistId: 'abc' } })],
    ['earnings', () => call(finance.getCommissions, { query: { psychologistId: 'abc' } })],
  ])('%s: 400, and the database is not asked', async (_name, ask) => {
    db.load(seed.build(['noshow']));
    expect(await ask()).toMatchObject({ status: 400, success: false, code: 'BAD_REQUEST' });
    expect(db.requests).toEqual([]);
  });
});

describe('criterion 7: a large payout is settled whole and once', () => {
  const ASHA = seed.THERAPISTS[0].id;
  const PERIOD = { dateFrom: '2026-09-01', dateTo: '2026-11-30' };

  test('1,050 sessions: one payout of ₹6,30,000 less ₹63,000, then nothing more to pay', async () => {
    db.load(seed.build(['months']));
    const paid = await pay({ psychologist_id: ASHA, ...PERIOD });
    expect(paid.data).toMatchObject({ session_count: 1050, total_doctor_wallet: 630000, tds_amount: 63000, net_payout: 567000 });
    expect(db.rows('payouts')).toHaveLength(1);
    expect(db.rows('commission_history').filter((h) => h.payment_status === 'paid')).toHaveLength(1050);
    const again = await pay({ psychologist_id: ASHA, ...PERIOD });
    expect(again).toMatchObject({ status: 409, success: false, code: 'ALREADY_PAID', message: 'These sessions are already marked as paid. Nothing new to pay.' });
    expect(db.rows('payouts')).toHaveLength(1);
  });

  test('two people press at the same moment: one payout', async () => {
    db.load(seed.build(['months']));
    const both = await Promise.all([pay({ psychologist_id: ASHA, ...PERIOD }), pay({ psychologist_id: ASHA, ...PERIOD })]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(db.rows('payouts')).toHaveLength(1);
  });

  test('if the sessions cannot be saved, no payout is recorded', async () => {
    db.load(seed.build(['noshow']));
    db.fail({ table: 'rpc:settle_therapist_payout', op: 'rpc', error: { code: 'P0001', message: 'settle_therapist_payout: 2 of 3 sessions were marked' } });
    const failed = await pay({ psychologist_id: id('therapist Gauri'), ...DEC });
    expect(failed).toMatchObject({ status: 500, success: false });
    expect(db.rows('payouts')).toEqual([]);
    expect(db.rows('commission_history')).toEqual([]);
    expect(db.requests.filter((r) => ['insert', 'update', 'upsert'].includes(r.op))).toEqual([]);
  });

  test('without migration 0061 nothing is marked, and it says what to run', async () => {
    db.load(seed.build(['noshow']));
    db.missingFunctions.add('settle_therapist_payout');
    const refused = await pay({ psychologist_id: id('therapist Gauri'), ...DEC });
    expect(refused).toMatchObject({ status: 503, code: 'DATABASE_UPDATE_NEEDED' });
    expect(refused.message).toMatch(/0061_settle_therapist_payout\.sql/);
    expect(db.rows('payouts')).toEqual([]);
  });

  test.each(['55P03', '40P01'])('someone else is at it (%s): nothing marked, try again', async (code) => {
    db.load(seed.build(['noshow']));
    db.fail({ table: 'rpc:settle_therapist_payout', op: 'rpc', error: { code, message: 'canceling statement due to lock timeout' } });
    expect(await pay({ psychologist_id: id('therapist Gauri'), ...DEC })).toMatchObject({ status: 409, code: 'PAYOUT_BUSY' });
  });

  test('a session on the list that is no longer payable stops the payout', async () => {
    db.load(seed.build(['noshow']));
    const ids = ['completed 1', 'completed 2', 'no-show'].map((k) => id(`session noshow ${k}`));
    db.table('sessions').find((s) => s.id === ids[1]).status = 'cancelled';
    expect(await pay({ psychologist_id: id('therapist Gauri'), sessionIds: ids })).toMatchObject({ status: 409, code: 'PAYOUT_CHANGED' });
    expect(db.rows('payouts')).toEqual([]);
  });

  test('some of the listed sessions already paid: refused, and nothing saved', async () => {
    db.load(seed.build(['noshow']));
    const GAURI = id('therapist Gauri');
    const ids = ['completed 1', 'completed 2', 'no-show'].map((k) => id(`session noshow ${k}`));
    expect((await pay({ psychologist_id: GAURI, sessionIds: [ids[0]] })).data).toMatchObject({ session_count: 1 });
    const before = [db.rows('payouts'), db.rows('commission_history')];
    expect(await pay({ psychologist_id: GAURI, sessionIds: ids })).toMatchObject({ status: 409, success: false, code: 'PAYOUT_CHANGED' });
    expect([db.rows('payouts'), db.rows('commission_history')]).toEqual(before);
    expect(await pay({ psychologist_id: GAURI, sessionIds: [ids[0]] })).toMatchObject({ status: 409, code: 'ALREADY_PAID' });
    // Without a list it is "whatever is still due".
    expect((await pay({ psychologist_id: GAURI, ...DEC })).data).toMatchObject({ session_count: 2, total_doctor_wallet: 1200 });
  });

  test('the four figures the receipt is checked against are those of the rows saved', async () => {
    const rows = seed.build(['noshow']);
    Object.assign(rows.sessions[0], { price: 999.99, therapist_commission: null });
    rows.commission_history.push({ id: id('odd'), session_id: rows.sessions[0].id, psychologist_id: id('therapist Gauri'), session_amount: 999.99, commission_amount: 333.34, payment_status: 'pending', notes: 'MANUAL_COMMISSION_EDIT' });
    db.load(rows);
    const ids = ['completed 1', 'no-show'].map((k) => id(`session noshow ${k}`));
    const { status, data } = await pay({ psychologist_id: id('therapist Gauri'), sessionIds: ids, receipt_no: 'KTC-PO-7' });
    expect(status).toBe(200);
    const saved = db.rows('commission_history').filter((h) => h.payment_status === 'paid');
    expect(saved.map((h) => h.session_id).sort()).toEqual([...ids].sort()); // exactly those asked for
    const share = saved.reduce((t, h) => t + Math.round(h.session_amount * 100) - Math.round(h.commission_amount * 100), 0);
    const [payout] = db.rows('payouts');
    expect(data).toMatchObject({ session_count: 2, total_doctor_wallet: 1266.65, tds_amount: 126.67, net_payout: 1139.98, notes: 'Marked as paid for 2 selected sessions · receipt KTC-PO-7' });
    expect(Math.round(data.total_doctor_wallet * 100)).toBe(share);
    expect([payout.tds_amount, payout.net_payout]).toEqual([data.tds_amount, data.net_payout]);
    expect(Math.round(payout.tds_amount * 100) + Math.round(payout.net_payout * 100)).toBe(share);
  });

  test('the code and migration 0061 agree', async () => {
    const sql = require('fs').readFileSync(require('path').join(__dirname, '../supabase/migrations/0061_settle_therapist_payout.sql'), 'utf8');
    db.load(seed.build(['noshow']));
    await pay({ psychologist_id: id('therapist Gauri'), ...DEC });
    const [called] = db.requests.filter((r) => r.op === 'rpc');
    const head = /create or replace function public\.(\w+)\(([^)]*)\)/.exec(sql);
    expect(called.table).toBe(`rpc:${head[1]}`);
    expect(Object.keys(called.payload)).toEqual(head[2].split(',').map((p) => p.trim().split(/\s+/)[0]));
    // Every field of a session is one the function reads, and the other way round.
    const read = /jsonb_to_recordset\(p_sessions\) as x\(\s*(id uuid[^)]*ledger_koott[^)]*)\)/.exec(sql)[1].split(',').map((c) => c.trim().split(/\s+/)[0]);
    expect(Object.keys(called.payload.p_sessions[0]).sort()).toEqual([...read].sort());
    // Every refusal the function gives is answered with its own code.
    const reasons = [...new Set([...sql.matchAll(/'ok', false, 'reason', '(\w+)'/g)].map((m) => m[1]))].sort();
    expect(reasons).toEqual(['already_paid', 'changed', 'nothing_to_pay']);
    const codes = {};
    for (const reason of reasons) {
      db.load(seed.build(['noshow']));
      const rpc = jest.spyOn(supabaseAdmin, 'rpc').mockResolvedValue({ data: { ok: false, reason }, error: null });
      codes[reason] = (await pay({ psychologist_id: id('therapist Gauri'), ...DEC })).code;
      rpc.mockRestore();
    }
    expect(codes).toEqual({ already_paid: 'ALREADY_PAID', changed: 'PAYOUT_CHANGED', nothing_to_pay: 'NOTHING_TO_PAY' });
    // A move that read the session before the payout is refused after it (settledSessionMoves).
    expect(sql).toMatch(/\n {2}update public\.sessions set updated_at = clock_timestamp\(\) where id = any \(v_ids\);\s+return jsonb_build_object\('ok', true/);
    expect(sql).toMatch(/set lock_timeout = '5s'/); // the wait whose end is PAYOUT_BUSY
    expect(sql).toMatch(/revoke execute on function public\.settle_therapist_payout\([^)]*\) from public, anon, authenticated;/);
    expect(sql).toMatch(/grant execute on function public\.settle_therapist_payout\([^)]*\) to service_role;/);
  });

  test('a no-show paid once is not paid again when it is rescheduled and held', async () => {
    db.load(seed.build(['noshow']));
    const GAURI = id('therapist Gauri');
    await pay({ psychologist_id: GAURI, ...DEC });
    Object.assign(db.table('sessions').find((s) => s.id === id('session noshow no-show')), { status: 'completed', scheduled_date: '2026-12-18' });
    expect((await pending(DEC))[0]).toMatchObject({ pending_payout_amount: 0, completed_sessions: 0 });
    expect(await pay({ psychologist_id: GAURI, ...DEC })).toMatchObject({ status: 409, code: 'ALREADY_PAID' });
    expect(await calculateAndRecordCommission(id('session noshow no-show'))).toBeTruthy();
    await recalculateCommission(id('session noshow no-show'));
    expect(ledger('noshow no-show')).toMatchObject([{ payment_status: 'paid' }]);
  });
});

describe('criterion 8: what the payout page asks for', () => {
  beforeEach(async () => {
    db.load(seed.build(['months', 'noshow']));
    await pay({ psychologist_id: seed.THERAPISTS[0].id, month: 10, year: 2026 });
    await pay({ psychologist_id: seed.THERAPISTS[1].id, month: 10, year: 2026 });
  });
  const OCT = { dateFrom: '2026-10-01', dateTo: '2026-10-31' };

  test('the paid therapists leave Pending and are in Completed, and both totals are right', async () => {
    const open = await pending({ month: 10, year: 2026, listOnly: 'true' });
    const done = await settled({ ...OCT, listOnly: 'true' });
    expect(open.map((p) => p.psychologist.first_name)).toEqual(['Chitra', 'Divya', 'Esha', 'Fathima']);
    expect(done.map((p) => p.psychologist.first_name)).toEqual(['Asha', 'Bina']);
    expect(open.reduce((t, p) => t + p.pending_payout_amount, 0)).toBe(840 * 600);
    expect(done.reduce((t, p) => t + p.total_doctor_wallet, 0)).toBe(560 * 600);
  });

  test('the lists carry amounts but no session, and one therapist only that therapist\'s', async () => {
    const lists = [await pending({ month: 10, year: 2026, listOnly: 'true' }), await settled({ ...OCT, listOnly: 'true' })];
    lists.flat().forEach((p) => expect(p.session_details).toEqual([]));
    expect(db.requests.filter((r) => r.table === 'clients' && r.select.includes('first_name'))).toEqual([]);
    db.requests.length = 0;
    const one = await settled({ ...OCT, psychologistId: seed.THERAPISTS[0].id });
    expect(one).toHaveLength(1);
    expect(one[0].session_details).toHaveLength(350);
    const listed = db.requests.filter((r) => r.table === 'sessions' && r.filters.some((f) => f.column === 'scheduled_date'));
    listed.forEach((r) => expect(r.filters).toContainEqual({ column: 'psychologist_id', op: 'eq', value: seed.THERAPISTS[0].id }));
  });

  test('a period longer than a month', async () => {
    const rows = (await call(finance.getPendingPayouts, { query: { dateFrom: '2026-09-01', dateTo: '2026-11-30', listOnly: 'true' } })).data;
    expect(rows).toMatchObject({ dateFrom: '2026-09-01', dateTo: '2026-11-30' });
    expect(rows.payouts.reduce((t, p) => t + p.completed_sessions, 0)).toBe(3700 - 560);
  });
});
