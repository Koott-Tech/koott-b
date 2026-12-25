/**
 * Story 5.5, after its second review: every screen shows the same three amounts for a session,
 * saving what is shown changes nothing, and nobody is paid by a price of ₹0 or below ₹0.
 * Rows: scripts/finance-check/seed.js. Moves between therapists: settledSessionMoves.test.js.
 */
jest.mock('../config/supabase', () => require('./support/pagedDatabase.cjs').mockModule());
jest.mock('../utils/auditLogger', () => ({ logAction: jest.fn(async () => {}), logRequest: jest.fn(async () => {}) }));
const stub = (o) => require('./support/fakeSupabase.cjs').stubModule(o);
jest.mock('../utils/emailService', () => stub());
jest.mock('../utils/whatsapp', () => stub());
jest.mock('../utils/meetLinkService', () => stub());
jest.mock('../utils/availabilityCalendarService', () => stub());
const db = require('./support/pagedDatabase.cjs');
const { call, clockAt, quiet, settle, DECEMBER } = require('./support/financeCalls.cjs');
const seed = require('../scripts/finance-check/seed');
const month = require('../scripts/finance-check/month');
const finance = require('../controllers/financeController');
const admin = require('../controllers/adminController');
const sessions = require('../controllers/sessionController');
const { calculateAndRecordCommission } = require('../services/commissionCalculationService');

const { id } = seed;
const DEC = { dateFrom: '2026-12-01', dateTo: '2026-12-31' };
const [GAURI, HEMA, INDU] = ['Gauri', 'Hema', 'Indu'].map((n) => id(`therapist ${n}`));
const HELD = id('session noshow completed 1');

beforeAll(quiet);
beforeEach(() => clockAt(DECEMBER));
afterEach(settle);
afterAll(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

const row = (sessionId) => db.table('sessions').find((s) => s.id === sessionId);
const ledger = (sessionId) => db.rows('commission_history').filter((h) => h.session_id === sessionId);
const three = (s) => s && [s.session_amount, s.doctor_wallet ?? s.doctor_amount, s.company_commission ?? s.company_amount];
const save = (sessionId, body) => call(finance.updateSessionCommission, { params: { sessionId }, body });
const pay = (therapist, sessionIds) => call(finance.markPayoutAsPaid, { body: { psychologist_id: therapist, ...(sessionIds ? { sessionIds } : DEC) } });
const profileRow = async (therapist, sessionId) => (await call(finance.getDoctorFinanceProfile, { params: { psychologistId: therapist }, query: DEC })).data.sessions.find((s) => s.session_id === sessionId);
const pending = async (therapist) => (await call(finance.getPendingPayouts, { query: { ...DEC, psychologistId: therapist } })).data.payouts[0];
const details = async (sessionId) => (await call(finance.getSessionDetails, { params: { sessionId } })).data.session;
/** [amount, therapist, Koott] of a session on the pending list, in the profile and in its details. */
const everywhere = async (therapist, sessionId) => [
  three((await pending(therapist)).session_details.find((s) => s.session_id === sessionId)),
  three(await profileRow(therapist, sessionId)),
  three((await details(sessionId)).commission_split),
];
const paidAs = async (therapist, sessionId) => {
  expect((await pay(therapist, [sessionId])).status).toBe(200);
  const [h] = ledger(sessionId);
  return [h.session_amount, Math.round((h.session_amount - h.commission_amount) * 100) / 100, h.commission_amount];
};
/** The amounts are the same on each screen, and are what Mark as paid then saves. */
const agree = async (therapist, sessionId, want) => {
  expect(await everywhere(therapist, sessionId)).toEqual([want, want, want]);
  expect(await paidAs(therapist, sessionId)).toEqual(want);
};

describe("one therapist's December, worked out by hand", () => {
  test('every figure is the same', async () => {
    db.load({ ...seed.build(['month']), payouts: [] });
    const answers = {};
    for (const [name, handler, req] of month.QUESTIONS) {
      const { status, ...body } = await call(finance[handler], req);
      answers[name] = { status, body };
    }
    for (const [what, got, want] of month.compare(answers)) expect([what, got]).toEqual([what, want]);
    expect(db.rows('payouts')).toHaveLength(2); // one for each therapist
  });
});

describe('the rows of the therapist page', () => {
  const FIRST = id('session package 1');
  const FOLLOW_UP = id('session package 2');
  beforeEach(() => db.load(seed.build(['package', 'noshow'])));
  const asShown = (r) => ({ session_amount: r.session_amount, commission_amount: r.company_amount });

  test('a package session shows its own part, and the summary keeps what came in', async () => {
    for (const s of [FIRST, FOLLOW_UP]) expect(three(await profileRow(INDU, s))).toEqual([1500, 900, 600]);
    const early = (await call(finance.getDoctorFinanceProfile, { params: { psychologistId: INDU }, query: { dateFrom: '2026-12-01', dateTo: '2026-12-05' } })).data;
    expect(early.sessions).toHaveLength(1);
    expect(early.summary).toMatchObject({ gross_revenue: 4500, company_earnings: 1800, doctor_earnings: 900 });
  });

  test.each([['first', FIRST], ['follow-up', FOLLOW_UP], ['single', HELD]])('%s: sent back as shown, nothing changes', async (_name, s) => {
    const therapist = s === HELD ? GAURI : INDU;
    const before = [db.rows('sessions'), db.rows('commission_history')];
    const answer = await save(s, asShown(await profileRow(therapist, s)));
    expect(answer).toMatchObject({ status: 200, data: { session_id: s, doctor_wallet: s === HELD ? 600 : 900 } });
    expect([db.rows('sessions'), db.rows('commission_history')]).toEqual(before);
  });

  test('a cancelled session sent back as shown and put back pays its rate again: ₹600', async () => {
    row(HELD).status = 'cancelled';
    const shown = await profileRow(GAURI, HELD);
    expect(three(shown)).toEqual([1000, 0, 0]);
    expect((await save(HELD, asShown(shown))).status).toBe(200);
    expect(ledger(HELD)).toEqual([]);
    row(HELD).status = 'completed';
    await agree(GAURI, HELD, [1000, 600, 400]);
  });

  test('sent back as shown with a payout status: settled at what was shown', async () => {
    expect((await save(FOLLOW_UP, { ...asShown(await profileRow(INDU, FOLLOW_UP)), payout_status: 'paid' })).status).toBe(200);
    expect(ledger(FOLLOW_UP)).toMatchObject([{ session_amount: 1500, commission_amount: 600, payment_status: 'paid' }]);
    expect((await pending(INDU)).pending_payout_amount).toBe(1800);
  });
});

describe('a row not yet paid of another therapist', () => {
  beforeEach(() => {
    const rows = seed.build(['noshow', 'package']);
    rows.commission_history.push({ id: id('old row'), session_id: HELD, psychologist_id: INDU, session_amount: 1000, commission_amount: 100, payment_status: 'pending', notes: 'MANUAL_COMMISSION_EDIT|SEQ:first' });
    db.load(rows);
  });

  test("does not count: ₹600 by the session's own therapist's rate, not ₹900, and it is paid to them", async () => {
    const listed = (await call(finance.getSessions, { query: { ...DEC, includeUnpaid: 'true' } })).data.sessions.find((s) => s.id === HELD);
    expect(listed).toMatchObject({ commission_amount: null, company_revenue: null, net_company_revenue: null, paid_to: null });
    await agree(GAURI, HELD, [1000, 600, 400]);
    expect(ledger(HELD)).toMatchObject([{ id: id('old row'), psychologist_id: GAURI, payment_status: 'paid' }]);
  });

  test("set to paid, or typed, it becomes the session's own therapist's", async () => {
    expect((await save(HELD, { session_amount: 1000, commission_amount: 400, payout_status: 'paid' })).status).toBe(200);
    expect(ledger(HELD)).toMatchObject([{ psychologist_id: GAURI, commission_amount: 400, payment_status: 'paid' }]);
    const done = (await call(finance.getDoctorPayouts, { query: { ...DEC, status: 'completed' } })).data.payouts;
    expect(done.map((p) => [p.psychologist.first_name, p.total_doctor_wallet])).toEqual([['Gauri', 600]]);
  });

  test('a row that was paid stays with who was paid, and as it is', async () => {
    db.table('commission_history')[0].payment_status = 'paid';
    const before = ledger(HELD);
    expect(await save(HELD, { session_amount: 1000, commission_amount: 300 })).toMatchObject({ status: 409, code: 'SESSION_PAID_OUT', message: "This session was already paid out to Indu Package, so its amounts can't be changed." });
    expect(ledger(HELD)).toEqual(before);
  });

  test('beside a row of their own, theirs counts', async () => {
    db.table('commission_history').push({ id: 'ffffffff-ffff-4fff-8fff-ffffffffffff', session_id: HELD, psychologist_id: GAURI, session_amount: 1000, commission_amount: 350, payment_status: 'pending', notes: 'MANUAL_COMMISSION_EDIT' });
    expect(await everywhere(GAURI, HELD)).toEqual([[1000, 650, 350], [1000, 650, 350], [1000, 650, 350]]);
  });
});

describe('nobody gets less than ₹0 by typing', () => {
  const FIRST = id('session package 1');
  beforeEach(() => db.load(seed.build(['noshow', 'package'])));

  test.each([
    ['a single session, only the share', HELD, { commission_amount: 1000.01 }, 1000],
    ['a single session, both amounts', HELD, { session_amount: 800, commission_amount: 801 }, 800],
    ['a package session: against its own ₹1,500, not the ₹4,500 paid', FIRST, { commission_amount: 1501 }, 1500],
    ['and when it is also set to paid', FIRST, { session_amount: 1500, commission_amount: 1600, payout_status: 'paid' }, 1500],
  ])('%s: 400, and nothing saved', async (_name, s, body, amount) => {
    const before = [db.rows('sessions'), db.rows('commission_history')];
    expect(await save(s, body)).toMatchObject({ status: 400, success: false, code: 'SHARE_TOO_HIGH', message: `Koott's share can't be more than ₹${amount} for this session: the therapist would get less than ₹0.` });
    expect([db.rows('sessions'), db.rows('commission_history')]).toEqual(before);
  });

  test('after a coupon it is the price that was paid', async () => {
    row(HELD).price = 700; // ₹1,000 less a coupon of ₹300: the session is saved with what was paid
    expect((await save(HELD, { commission_amount: 800 }))).toMatchObject({ status: 400, code: 'SHARE_TOO_HIGH' });
    expect((await save(HELD, { commission_amount: 700 })).data).toMatchObject({ doctor_wallet: 0 });
  });

  test.each([['the whole amount', HELD, 1000, 0], ['below zero', HELD, -200, 1200], ['the whole of a package session', FIRST, 1500, 0]])('%s stays allowed', async (_name, s, koott, therapist) => {
    expect(await save(s, { commission_amount: koott })).toMatchObject({ status: 200, data: { doctor_wallet: therapist } });
    expect((await pending(s === HELD ? GAURI : INDU)).session_details.find((d) => d.session_id === s).doctor_wallet).toBe(therapist);
  });

  test("the therapist's own amount on the booking cannot do it: below ₹0 it counts as not typed", async () => {
    await call(admin.updateSession, { params: { sessionId: HELD }, body: { therapist_commission: -50 } });
    await agree(GAURI, HELD, [1000, 600, 400]);
  });

  test('an old row like that loads as ₹1,000 / ₹0 / ₹1,000 on every page, can be corrected, and is paid as ₹0', async () => {
    const rows = seed.build(['noshow']);
    rows.commission_history.push({ id: id('old'), session_id: HELD, psychologist_id: GAURI, session_amount: 1000, commission_amount: 1200, payment_status: 'pending', notes: 'MANUAL_COMMISSION_EDIT' });
    db.load(rows);
    expect(await everywhere(GAURI, HELD)).toEqual([[1000, 0, 1000], [1000, 0, 1000], [1000, 0, 1000]]);
    const listed = (await call(finance.getSessions, { query: { ...DEC, includeUnpaid: 'true' } })).data.sessions.find((s) => s.id === HELD);
    expect(listed.commission_amount).toBe(1000);
    // The staff's list says the same, and nothing where the row does not say.
    const staff = async () => { const s = (await call(sessions.getAllSessions, { query: {}, user: { id: id('staff'), role: 'admin' } })).data.sessions.find((x) => x.id === HELD); return [s.commission_amount, s.company_revenue, s.net_company_revenue]; };
    expect(await staff()).toEqual([1000, 1000, 1000]);
    Object.assign(db.table('commission_history').find((h) => h.session_id === HELD), { commission_amount: null });
    expect(await staff()).toEqual([null, null, null]);
    Object.assign(db.table('commission_history').find((h) => h.session_id === HELD), { commission_amount: 1200 });
    expect((await pay(GAURI)).data).toMatchObject({ session_count: 3, total_doctor_wallet: 1200, total_commission: 1800 });
    expect(ledger(HELD)).toMatchObject([{ session_amount: 1000, commission_amount: 1000 }]);
    db.load(rows);
    expect((await save(HELD, { commission_amount: 400 })).data).toMatchObject({ session_amount: 1000, doctor_wallet: 600 });
    await agree(GAURI, HELD, [1000, 600, 400]);
  });
});

describe('₹0 is an amount', () => {
  const [FIRST, SECOND, THIRD] = [1, 2, 3].map((k) => id(`session package ${k}`));
  const old = (sessionId, over) => db.table('commission_history').push({ id: id(`old ${sessionId}`), session_id: sessionId, psychologist_id: sessionId === HELD ? GAURI : INDU, session_amount: 0, commission_amount: 0, payment_status: 'pending', notes: null, ...over });
  beforeEach(() => db.load(seed.build(['noshow', 'package'])));

  test.each([
    ['0 / 0 / 0', 0, 0],
    ['0 / 1,200 / −1,200', 1200, -1200],
  ])("typed %s on a package's first session, a follow-up and a single one: that is shown and paid, never the ₹4,500", async (_name, wallet, koott) => {
    for (const s of [FIRST, SECOND, HELD]) {
      db.load(seed.build(['noshow', 'package']));
      expect(await save(s, { session_amount: 0, commission_amount: koott, doctor_wallet: wallet })).toMatchObject({ status: 200, data: { session_amount: 0, commission_amount: koott, doctor_wallet: wallet } });
      expect(row(FIRST).price).toBe(4500);
      await agree(s === HELD ? GAURI : INDU, s, [0, wallet, koott]);
      const shown = await profileRow(s === HELD ? GAURI : INDU, s); // paid now, and still the same
      expect(three(shown)).toEqual([0, wallet, koott]);
    }
  });

  test('the others of the package keep their ₹900, and the package its price', async () => {
    await save(FIRST, { session_amount: 0, commission_amount: 0, doctor_wallet: 0 });
    expect(three(await profileRow(INDU, SECOND))).toEqual([1500, 900, 600]);
    expect((await pay(INDU)).data).toMatchObject({ session_count: 3, total_doctor_wallet: 1800 });
    expect((await call(finance.getDoctorFinanceProfile, { params: { psychologistId: INDU }, query: DEC })).data.summary.gross_revenue).toBe(4500);
  });

  // Rows the system wrote when nobody had worked the amount out.
  test.each([
    ["₹0 and ₹0 on a follow-up: the rate", SECOND, {}, [1500, 900, 600]],
    ['₹0 and −₹900 on a follow-up, as production wrote them: ₹900', SECOND, { commission_amount: -900 }, [1500, 900, 600]],
    ['₹0 and −₹850: ₹850, as it says', THIRD, { commission_amount: -850 }, null, 850],
    ['₹0 and ₹400 on a single session: its price less ₹400', HELD, { commission_amount: 400 }, [1000, 600, 400]],
    ['₹0 and ₹0 on a single session: the price, as before', HELD, {}, [1000, 1000, 0]],
    ['no amount and ₹400 on a single session', HELD, { session_amount: null, commission_amount: 400 }, [1000, 600, 400]],
    ['paid, with ₹0', HELD, { payment_status: 'paid' }, [0, 0, 0]],
    ["no amount on a package's first session: its share, not ₹4,500", FIRST, { session_amount: null }, [1500, 900, 600]],
    ['nor less what Koott was to keep', FIRST, { session_amount: null, commission_amount: 600 }, [1500, 900, 600]],
    ["₹0 and ₹0 there: its share too", FIRST, {}, [1500, 900, 600]],
    ['an amount typed for the therapist there, without one for the session', FIRST, { session_amount: null, notes: 'MANUAL_COMMISSION_EDIT' }, [1500, 900, 600]],
  ])('an old row of %s', async (_name, s, over, want, wallet = null) => {
    old(s, over);
    const shown = three(await profileRow(s === HELD ? GAURI : INDU, s));
    if (want) expect(shown).toEqual(want); else expect(shown[1]).toBe(wallet);
    if (over.payment_status !== 'paid') await agree(s === HELD ? GAURI : INDU, s, shown);
  });

  test("₹0 for the therapist on the booking form is an empty box, not an amount: the rate", async () => {
    row(HELD).therapist_commission = 0; // the form for a booking by hand saves 0 when nothing is typed
    await agree(GAURI, HELD, [1000, 600, 400]);
  });
});

describe('the edit window of the finance pages', () => {
  const [FIRST, FOLLOW_UP] = [1, 2].map((k) => id(`session package ${k}`));
  const edit = (sessionId, body, baseUrl = '/api/finance') => {
    let answer;
    const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { answer = { status: this.statusCode, ...b }; return this; } };
    return admin.updateSession({ user: { id: id('staff'), role: 'finance' }, baseUrl, params: { sessionId }, body, headers: {} }, res).then(() => answer);
  };
  beforeEach(() => db.load(seed.build(['noshow', 'package'])));

  test('the shown part of a package is not a new price: ₹4,500 and ₹0 stay', async () => {
    expect((await edit(FIRST, { status: 'completed', price: 1500 })).status).toBe(200);
    expect((await edit(FOLLOW_UP, { status: 'completed', price: 1500 })).status).toBe(200);
    expect((await edit(FOLLOW_UP, { status: 'completed', price: null })).status).toBe(200); // an empty box for ₹0
    expect([FIRST, FOLLOW_UP].map((s) => row(s).price)).toEqual([4500, 0]);
    expect((await pending(INDU)).pending_payout_amount).toBe(2700);
  });

  test('a price that is typed is saved, and so is one from the bookings page', async () => {
    await edit(FIRST, { price: 4200 });
    expect(row(FIRST).price).toBe(4200);
    await edit(HELD, { price: 600 });
    expect(row(HELD).price).toBe(600);
    db.load(seed.build(['package']));
    await edit(FIRST, { price: 1500 }, '/api/admin');
    expect(row(FIRST).price).toBe(1500);
  });

  test('all it was given, sent back: nothing the money goes by changes', async () => {
    row(FOLLOW_UP).therapist_commission = 950;
    const given = await details(FOLLOW_UP);
    // As AdminEditSessionModal.jsx sends it: an empty value becomes null.
    const back = Object.fromEntries(['price', 'therapist_commission', 'session_type', 'session_count', 'package_session_number', 'package_group_id', 'package_id', 'status'].map((k) => [k, given[k] || null]));
    const before = db.rows('sessions');
    expect((await edit(FOLLOW_UP, back)).status).toBe(200);
    expect(db.rows('sessions').map(({ updated_at, ...s }) => s)).toEqual(before.map(({ updated_at, ...s }) => s));
  });
});

describe('a session without a price is never read as sold cheaply', () => {
  const load = (session, recorded = null) => {
    const rows = seed.build(['noshow']);
    Object.assign(rows.sessions[0], session);
    rows.doctor_commissions[0].doctor_commission_packages = { couple_session: 700 };
    if (recorded) rows.commission_history.push({ id: id('recorded'), session_id: HELD, psychologist_id: GAURI, payment_status: 'pending', notes: null, ...recorded });
    db.load(rows);
  };
  const COUPLE = { session_type: 'Couple Session' };

  // As on the live site: a couple's session pays the couple rate, one person's pays nothing.
  test.each([
    ['a couple, ₹0', { ...COUPLE, price: 0 }, null, [700, 700, 0]],
    ['a couple, no price at all', { ...COUPLE, price: null }, null, [700, 700, 0]],
    ['a couple, ₹0, recorded when it was completed', { ...COUPLE, price: 0 }, { session_amount: 0, commission_amount: 0 }, [700, 700, 0]],
    ['a couple, ₹0, recorded below zero', { ...COUPLE, price: 0 }, { session_amount: 0, commission_amount: -700 }, [700, 700, 0]],
    ['a couple at ₹500, which is sold cheaply', { ...COUPLE, price: 500 }, null, [500, 500, 0]],
    ['one person, ₹0', { price: 0 }, null, [0, 0, 0]],
    ['one person, no price at all', { price: null }, null, [0, 0, 0]],
    ['one person, ₹0, ₹650 typed for the therapist', { price: 0, therapist_commission: 650 }, null, [650, 650, 0]],
    ['the same, recorded when it was completed', { price: 0, therapist_commission: 650 }, { session_amount: 0, commission_amount: 0 }, [650, 650, 0]],
  ])('%s', async (_name, session, recorded, want) => {
    load(session, recorded);
    await agree(GAURI, HELD, want);
  });

  test('one that was cancelled and put back, beside one that was free: nothing stored tells them apart, so both pay the same', async () => {
    const FREE = id('session noshow completed 2');
    load({ ...COUPLE, price: 700 });
    Object.assign(row(FREE), { ...COUPLE, price: 0 });
    const edit = (body) => call(admin.updateSession, { params: { sessionId: HELD }, body });
    await edit({ status: 'cancelled', price: 0 }); // what the edit window sends for a cancelled session
    await edit({ status: 'completed', price: null });
    expect(row(HELD).price).toBeNull(); // it does not come back: story 5.8
    for (const s of [HELD, FREE]) expect(three((await pending(GAURI)).session_details.find((d) => d.session_id === s))).toEqual([700, 700, 0]);
  });

  test("an assessment is on no list, and a package's ₹0 follow-ups pay as before", async () => {
    load({ price: 0, session_type: 'free_assessment' });
    expect((await pending(GAURI)).completed_sessions).toBe(2);
    db.load(seed.build(['package']));
    await agree(INDU, id('session package 2'), [1500, 900, 600]);
  });

  test("Koott's share typed for one is taken from the amount shown, and does not become its price", async () => {
    load({ ...COUPLE, price: 0 });
    expect((await save(HELD, { commission_amount: 100 })).data).toMatchObject({ session_amount: 700, doctor_wallet: 600 });
    expect(row(HELD).price).toBe(0);
    await agree(GAURI, HELD, [700, 600, 100]);
  });
});

describe('a website booking whose completion stored too much', () => {
  test('₹1,000 with ₹3,850 stored for the therapist: ₹1,000 on every screen and when paid', async () => {
    const rows = seed.build(['noshow']);
    rows.packages.push({ id: id('one'), psychologist_id: GAURI, package_type: 'individual', price: 1000, session_count: 1 });
    rows.sessions[0].package_id = id('one');
    Object.assign(rows.doctor_commissions[0], { doctor_commission_first_session_package: 3850, doctor_commission_followup_package: 3850 });
    db.load(rows);
    await calculateAndRecordCommission(HELD);
    expect(ledger(HELD)).toMatchObject([{ session_amount: 1000, commission_amount: -2850 }]);
    await agree(GAURI, HELD, [1000, 1000, 0]);
  });

  test('without that stored row: ₹600, the rate', async () => {
    const rows = seed.build(['noshow']);
    rows.packages.push({ id: id('one'), psychologist_id: GAURI, package_type: 'individual', price: 1000, session_count: 1 });
    rows.sessions[0].package_id = id('one');
    db.load(rows);
    await agree(GAURI, HELD, [1000, 600, 400]);
  });
});
