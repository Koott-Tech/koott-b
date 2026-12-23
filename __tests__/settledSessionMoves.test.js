/**
 * Story 5.5: a session that was paid out stays with the therapist who was paid, and one that
 * moves before that pays the new therapist's own rate. Also what finance shows for a session
 * that was moved after it was paid, before such a move was refused.
 *
 * Gauri was paid ₹600 a session, Farah's rate is ₹700. Rows: scripts/finance-check/seed.js.
 */
jest.mock('../config/supabase', () => require('./support/pagedDatabase.cjs').mockModule());
jest.mock('razorpay', () => jest.fn(() => ({ orders: { create: jest.fn() }, payments: { fetch: jest.fn() } })));
jest.mock('../utils/sessionSlots', () => ({
  ...jest.requireActual('../utils/sessionSlots'), findOverlaps: jest.fn(async () => []), checkSlotBookable: jest.fn(async () => ({ ok: true })),
}));
const stub = (o) => require('./support/fakeSupabase.cjs').stubModule(o);
jest.mock('../utils/emailService', () => stub());
jest.mock('../utils/interaktService', () => stub());
jest.mock('../utils/sessionTransferNotifier', () => stub());
jest.mock('../utils/availabilityCalendarService', () => stub());
jest.mock('../services/sessionReminderService', () => stub());
jest.mock('../utils/auditLogger', () => stub());
jest.mock('../utils/noShowRescheduleFee', () => ({ recordNoShowRescheduleFee: jest.fn(async () => {}) }));
jest.mock('../utils/meetLinkService', () => stub({
  generateSessionMeetLink: jest.fn(async () => ({ success: true, meetLink: 'https://meet.google.com/abc-defg-hij', eventId: 'evt_new' })),
  deleteCalendarEvent: jest.fn(async () => ({ success: true })),
}));
const journey = require('./support/journeyApp.cjs');
journey.setTestEnv();

const db = require('./support/pagedDatabase.cjs');
const { call, clockAt, quiet, settle, DECEMBER } = require('./support/financeCalls.cjs');
const seed = require('../scripts/finance-check/seed');
const meet = require('../utils/meetLinkService');
const { recordNoShowRescheduleFee } = require('../utils/noShowRescheduleFee');

let finance; let admin; let sessions; let clients; let therapists;
beforeAll(() => {
  quiet();
  finance = require('../controllers/financeController');
  admin = require('../controllers/adminController');
  sessions = require('../controllers/sessionController');
  clients = journey.requireWithoutBabel(require('path').join(__dirname, '../controllers/clientController.js'), require); // Babel cannot parse it
  therapists = require('../controllers/psychologistController');
});

const { id } = seed;
const GAURI = id('therapist Gauri');
const FARAH = id('therapist Farah');
const HELD = id('session noshow completed 1');
const NO_SHOW = id('session noshow no-show');
const LATER = id('session noshow later');
const DEC = { month: 12, year: 2026 };
const DEC_RANGE = { dateFrom: '2026-12-01', dateTo: '2026-12-31' };
const row = (sessionId) => db.table('sessions').find((s) => s.id === sessionId);
const ledger = (sessionId) => db.rows('commission_history').filter((h) => h.session_id === sessionId);

const seedRows = () => {
  const rows = seed.build(['noshow']);
  const farah = { id: FARAH, first_name: 'Farah', last_name: 'Other', email: 'farah@therapist.example.test', is_active: true, individual_session_price: 1000 };
  rows.psychologists.push(farah);
  rows.doctor_commissions.push(seed.rate(farah, { ...seed.SINGLE, doctor_commission_first_session: 700, doctor_commission_followup: 700 }));
  return { ...rows, payouts: [], payments: [], audit_logs: [] };
};
beforeEach(() => {
  clockAt(DECEMBER);
  jest.clearAllMocks();
  db.load(seedRows());
});
afterEach(settle);
afterAll(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

const payGauri = () => call(finance.markPayoutAsPaid, { body: { psychologist_id: GAURI, ...DEC } });
const transfer = (sessionId, to = FARAH, more = {}) => call(sessions.transferSession, { params: { sessionId }, body: { new_psychologist_id: to, ...more } });
const edit = (sessionId, body) => call(admin.updateSession, { params: { sessionId }, body });
const state = () => ({ sessions: db.rows('sessions'), ledger: db.rows('commission_history'), payouts: db.rows('payouts') });

describe('a session already paid out is not moved', () => {
  const refusal = { status: 409, success: false, code: 'SESSION_PAID_OUT', message: "This session was already paid out to Gauri Noshow, so its therapist can't be changed." };
  beforeEach(async () => {
    expect((await payGauri()).status).toBe(200);
    // The no-show has been booked again since: it has a meeting, which stays as it is too.
    Object.assign(row(NO_SHOW), { status: 'booked', scheduled_date: '2026-12-29', google_calendar_event_id: 'evt_old' });
    jest.clearAllMocks();
  });

  test.each([
    ['the staff transfer', (s) => transfer(s, FARAH, { transfer_fee_amount: 200 })],
    ['the staff edit, and the undo that uses it', (s) => edit(s, { psychologist_id: FARAH, price: 1200, noshow_fee_amount: 200 })],
  ])('%s: 409 with who was paid, and nothing changed', async (_name, move) => {
    for (const s of [HELD, NO_SHOW]) {
      const before = state();
      expect(await move(s)).toMatchObject(refusal);
      await settle();
      expect(state()).toEqual(before);
    }
    expect(meet.deleteCalendarEvent).not.toHaveBeenCalled();
    expect(meet.generateSessionMeetLink).not.toHaveBeenCalled();
    expect(recordNoShowRescheduleFee).not.toHaveBeenCalled();
  });

  test('a client changing therapist is sent to the team, without a word about the payout', async () => {
    Object.assign(row(NO_SHOW), { status: 'rescheduled', scheduled_date: '2026-12-29' });
    db.table('packages').push({ id: id('plan farah'), psychologist_id: FARAH, package_type: 'individual', price: 1000, session_count: 1 });
    const before = state();
    const answer = await call(clients.switchTherapist, {
      user: { id: id('user noshow'), client_id: id('client noshow'), role: 'client' },
      params: { sessionId: NO_SHOW }, body: { psychologist_id: FARAH, new_date: '2026-12-30', new_time: '10:00' },
    });
    expect(answer).toMatchObject({ status: 409, success: false, code: 'NEEDS_TEAM', kind: 'switch' });
    expect(JSON.stringify(answer)).not.toMatch(/paid|Gauri/i);
    expect(state()).toEqual(before);
  });

  test('a client changing therapist on a session that holds what its therapist wrote: also the team, without a word about it', async () => {
    db.load(seedRows()); // nobody was paid
    Object.assign(row(LATER), { status: 'rescheduled', scheduled_date: '2026-12-29', condition: 'low mood' });
    db.table('packages').push({ id: id('plan farah'), psychologist_id: FARAH, package_type: 'individual', price: 1000, session_count: 1 });
    const before = state();
    const answer = await call(clients.switchTherapist, {
      user: { id: id('user noshow'), client_id: id('client noshow'), role: 'client' },
      params: { sessionId: LATER }, body: { psychologist_id: FARAH, new_date: '2026-12-30', new_time: '10:00' },
    });
    expect(answer).toMatchObject({ status: 409, success: false, code: 'NEEDS_TEAM', kind: 'switch' });
    expect(JSON.stringify(answer)).not.toMatch(/notes|answers|HOLDS|low mood/i);
    expect(state()).toEqual(before);
  });

  test.each([['transfer', () => transfer(HELD)], ['edit', () => edit(HELD, { psychologist_id: FARAH })]])('%s: when it cannot tell, it does not move the session', async (_name, move) => {
    db.fail({ table: 'commission_history' });
    const before = state();
    expect((await move()).status).toBe(500);
    expect(state()).toEqual(before);
  });

  test('other edits of a paid session, and moving it back to who was paid, still work', async () => {
    expect((await edit(HELD, { psychologist_id: GAURI, notes: 'a note' })).status).toBe(200);
    row(HELD).psychologist_id = FARAH; // as an older move left it
    expect((await edit(HELD, { psychologist_id: GAURI })).status).toBe(200);
    expect(row(HELD).psychologist_id).toBe(GAURI);
    row(HELD).psychologist_id = FARAH;
    expect((await transfer(HELD, GAURI)).status).toBe(200);
    expect(ledger(HELD)).toMatchObject([{ payment_status: 'paid', psychologist_id: GAURI, session_amount: 1000, commission_amount: 400 }]);
  });

  test.each([['transfer', () => transfer(LATER)], ['edit', () => edit(LATER, { psychologist_id: FARAH })]])('%s: paid out while the move was under way: also refused', async (_name, move) => {
    // Paid after the first look, found at the second: no calendar was touched for it.
    const { supabaseAdmin } = require('../config/supabase');
    const from = supabaseAdmin.from;
    let looks = 0;
    const spy = jest.spyOn(supabaseAdmin, 'from').mockImplementation((name) => {
      if (name === 'commission_history' && (looks += 1) === 2) {
        db.table('commission_history').push({ id: id('meanwhile'), session_id: LATER, psychologist_id: GAURI, session_amount: 1000, commission_amount: 400, payment_status: 'paid', notes: null });
      }
      return from(name);
    });
    expect(await move()).toMatchObject(refusal);
    spy.mockRestore();
    expect(row(LATER).psychologist_id).toBe(GAURI);
    expect(meet.generateSessionMeetLink).not.toHaveBeenCalled();
  });
});

test('a cancelled session handed to another therapist stays cancelled: no meeting, and nobody is told', async () => {
  const { notifySessionTransfer } = require('../utils/sessionTransferNotifier');
  await transfer(LATER);
  await new Promise((r) => { setTimeout(r, 30); });
  expect(notifySessionTransfer).toHaveBeenCalledTimes(1); // a booked one: they are
  Object.assign(row(LATER), { psychologist_id: GAURI, status: 'cancelled' });
  notifySessionTransfer.mockClear(); meet.generateSessionMeetLink.mockClear();
  expect((await transfer(LATER)).status).toBe(200);
  await new Promise((r) => { setTimeout(r, 30); });
  expect(row(LATER)).toMatchObject({ psychologist_id: FARAH, status: 'cancelled' });
  expect(meet.generateSessionMeetLink).not.toHaveBeenCalled();
  expect(notifySessionTransfer).not.toHaveBeenCalled();
});

describe('paid at the very moment it is moved', () => {
  const MOVES = [['transfer', () => transfer(HELD, FARAH, { transfer_fee_amount: 200 })], ['edit', () => edit(HELD, { psychologist_id: FARAH })]];
  const changedAnswer = { status: 409, success: false, code: 'SESSION_CHANGED', message: 'This session was changed by someone else just now, so nothing was saved. Please try again.' };
  const due = async (therapist) => (await call(finance.getPendingPayouts, { query: { ...DEC, psychologistId: therapist } })).data.payouts[0]?.pending_payout_amount || 0;
  /** Do `what` just before the first request that `when` accepts. */
  const between = (when, what) => {
    const { supabaseAdmin } = require('../config/supabase');
    const from = supabaseAdmin.from;
    let done = false;
    jest.spyOn(supabaseAdmin, 'from').mockImplementation((name) => {
      const q = from(name);
      const then = q.then;
      ['update', 'delete'].forEach((op) => { const real = q[op]; q[op] = (...a) => { q.op = op; return real(...a); }; });
      q.then = (ok, no) => (async () => { if (!done && when(name, q.op)) { done = true; await what(); } })().then(() => then(ok, no));
      return q;
    });
    // A session is saved in the database's own function (0063): that is "just before the save" now.
    const rpc = supabaseAdmin.rpc;
    jest.spyOn(supabaseAdmin, 'rpc').mockImplementation(async (fn, args) => {
      if (!done && ['change_session', 'claim_therapist_time'].includes(fn) && when('sessions', 'update')) { done = true; await what(); }
      return rpc(fn, args);
    });
  };
  const saving = (name, op) => name === 'sessions' && op === 'update';
  const clearing = (name, op) => name === 'commission_history' && op === 'delete';
  beforeEach(() => { row(HELD).updated_at = '2026-12-02T04:00:00.123456+00:00'; });
  afterEach(() => { jest.restoreAllMocks(); quiet(); });

  test.each(MOVES)('%s: settled between the last look and the save: refused, and Gauri keeps what she was paid', async (_name, move) => {
    between(saving, payGauri);
    expect(await move()).toMatchObject(changedAnswer);
    expect(row(HELD).psychologist_id).toBe(GAURI);
    expect(ledger(HELD)).toMatchObject([{ psychologist_id: GAURI, payment_status: 'paid', commission_amount: 400 }]);
    expect([await due(GAURI), await due(FARAH)]).toEqual([0, 0]);
    expect(recordNoShowRescheduleFee).not.toHaveBeenCalled();
  });

  test.each(MOVES)('%s: the same when only this session was set to paid', async (_name, move) => {
    between(saving, () => call(finance.updateSessionCommission, { params: { sessionId: HELD }, body: { commission_amount: 400, payout_status: 'paid' } }));
    expect(await move()).toMatchObject(changedAnswer);
    expect([row(HELD).psychologist_id, ledger(HELD).map((h) => [h.psychologist_id, h.payment_status])]).toEqual([GAURI, [[GAURI, 'paid']]]);
  });

  test.each(MOVES)('%s: another change within the same millisecond is noticed too', async (_name, move) => {
    between(saving, () => { row(HELD).updated_at = '2026-12-02T04:00:00.123457+00:00'; });
    expect(await move()).toMatchObject(changedAnswer);
  });

  // Production lists no trigger. The clock stands still here, so every change is in one millisecond.
  test.each(MOVES)('%s, on a database without the updated_at trigger: still refused', async (_name, move) => {
    for (const settleIt of [payGauri, () => call(finance.updateSessionCommission, { params: { sessionId: HELD }, body: { commission_amount: 100, payout_status: 'paid' } })]) {
      jest.restoreAllMocks(); quiet();
      db.load(seedRows());
      db.withoutTrigger();
      // The last change was made in this very millisecond, by the code or by another program.
      await call(finance.updateSessionCommission, { params: { sessionId: HELD }, body: { commission_amount: 300 } });
      if (settleIt !== payGauri) row(HELD).updated_at = '2026-12-20T06:30:00.000+00:00';
      between(saving, settleIt);
      expect(await move()).toMatchObject(changedAnswer);
      expect([row(HELD).psychologist_id, ledger(HELD).map((h) => [h.psychologist_id, h.payment_status])]).toEqual([GAURI, [[GAURI, 'paid']]]);
    }
  });

  test('a new updated_at is always later than the last one, to the microsecond', () => {
    const { nextStamp } = require('../utils/settledSession');
    expect(nextStamp('2030-01-01T00:00:00.123456+00:00')).toBe('2030-01-01T00:00:00.123457+00:00');
    expect(nextStamp('2030-01-01T05:30:00.999999+05:30')).toBe('2030-01-01T00:00:01.000000+00:00');
    expect(nextStamp('2030-01-01T00:00:00.12+00:00')).toBe('2030-01-01T00:00:00.120001+00:00');
    expect(nextStamp('2030-01-01T00:00:00.1234+00:00')).toBe('2030-01-01T00:00:00.123401+00:00');
    expect(nextStamp('2026-12-01T00:00:00+00:00')).toMatch(/^2026-12-20T06:30:00\.000\d{3}\+00:00$/);
    expect(nextStamp(null)).toMatch(/^2026-12-20T06:30:00\.000\d{3}\+00:00$/);
  });

  describe.each([['₹1,234.55', 1500, 265.45, 1234.55], ['₹0', 1000, 1000, 0]])('with %s typed by hand for Gauri', (_amount, session_amount, commission_amount, share) => {
    let typed;
    beforeEach(async () => {
      await call(finance.updateSessionCommission, { params: { sessionId: HELD }, body: { session_amount, commission_amount } });
      typed = ledger(HELD);
      expect(await due(GAURI)).toBe(share + 1200);
    });

    test.each(MOVES)('%s refused because someone else changed the session: her amount is as it was', async (_name, move) => {
      between(saving, () => { row(HELD).updated_at = '2026-12-20T07:00:00.000001+00:00'; });
      expect(await move()).toMatchObject(changedAnswer);
      expect(ledger(HELD)).toEqual(typed);
      expect(await due(GAURI)).toBe(share + 1200);
    });

    test.each(MOVES)('%s: her row stays behind: it is never shown or paid, also when the session comes back to her', async (_name, move) => {
      db.fail({ table: 'commission_history', op: 'delete' });
      expect((await move()).status).toBe(200);
      expect(ledger(HELD)).toEqual(typed); // left behind
      expect([await due(GAURI), await due(FARAH)]).toEqual([1200, 700]);
      const list = async () => (await call(sessions.getAllSessions, { query: {}, user: { id: id('staff'), role: 'admin' } })).data.sessions.find((s) => s.id === HELD);
      expect((await list()).commission_amount || 0).toBe(0);
      const moved = db.rows('sessions'); const left = db.rows('commission_history');

      expect((await call(finance.markPayoutAsPaid, { body: { psychologist_id: FARAH, ...DEC } })).data).toMatchObject({ total_doctor_wallet: 700 });
      expect(ledger(HELD)).toMatchObject([{ psychologist_id: FARAH, payment_status: 'paid', commission_amount: row(HELD).price - 700 }]);

      db.load({ ...seedRows(), sessions: moved, commission_history: left });
      db.fail({ table: 'commission_history', op: 'delete' }); // still cannot be deleted: it does not come back to life
      expect((await transfer(HELD, GAURI)).status).toBe(500);
      expect(row(HELD).psychologist_id).toBe(FARAH);
      expect((await transfer(HELD, GAURI)).status).toBe(200);
      expect(await due(GAURI)).toBe(1800); // her rate again
    });

    test.each(MOVES)('%s: the save fails: 500, and her amount is as it was', async (_name, move) => {
      db.fail({ table: 'sessions', op: 'update' });
      const before = state();
      expect((await move()).status).toBe(500);
      expect(state()).toEqual(before);
    });
  });

  test.each(MOVES)('%s: an old row that names no therapist was for Gauri, and does not go to Farah', async (_name, move) => {
    db.table('commission_history').push({ id: id('nobody'), session_id: HELD, psychologist_id: null, session_amount: 1000, commission_amount: 100, payment_status: 'pending', notes: 'MANUAL_COMMISSION_EDIT' });
    let paid;
    between(clearing, async () => { paid = await call(finance.markPayoutAsPaid, { body: { psychologist_id: FARAH, ...DEC } }); });
    expect((await move()).status).toBe(200);
    expect(paid.data).toMatchObject({ total_doctor_wallet: 700 });
    expect(ledger(HELD)).toMatchObject([{ psychologist_id: FARAH, payment_status: 'paid', commission_amount: 300 }]);
  });

  test.each(MOVES)('%s first, then Farah is paid: ₹700, not the ₹900 typed for Gauri', async (_name, move) => {
    await call(finance.updateSessionCommission, { params: { sessionId: HELD }, body: { commission_amount: 100 } });
    let paid;
    between(saving, async () => { paid = await payGauri(); });
    // Gauri is paid just before the session is saved: the move is refused, and she gets what was typed.
    expect(await move()).toMatchObject(changedAnswer);
    expect(paid.data).toMatchObject({ total_doctor_wallet: 900 + 1200 });
    db.load(seedRows());
    await call(finance.updateSessionCommission, { params: { sessionId: HELD }, body: { commission_amount: 100 } });
    jest.restoreAllMocks(); quiet();
    expect((await move()).status).toBe(200);
    expect((await call(finance.markPayoutAsPaid, { body: { psychologist_id: FARAH, ...DEC } })).data).toMatchObject({ session_count: 1, total_doctor_wallet: 700 });
  });

  test('typing an amount while the session moves: one of the two is refused', async () => {
    let answer;
    const type = () => call(finance.updateSessionCommission, { params: { sessionId: HELD }, body: { commission_amount: 100, payout_status: 'paid' } });
    between(saving, async () => { answer = (await transfer(HELD)).status; }); // before the amount reaches the session
    expect((await type()).status).toBe(200);
    expect([answer, row(HELD).psychologist_id]).toEqual([409, GAURI]); // the transfer saw that Gauri was paid
    db.load(seedRows());
    jest.restoreAllMocks(); quiet();
    between(saving, async () => { row(HELD).psychologist_id = FARAH; }); // a move that was saved first
    expect(await type()).toMatchObject(changedAnswer);
    expect(ledger(HELD)).toEqual([]);
    expect(await due(FARAH)).toBe(700);
  });

  test('a move of a booked session that is refused keeps the old meeting, and makes no new one', async () => {
    Object.assign(row(LATER), { google_calendar_event_id: 'evt_old' });
    db.table('psychologists').find((p) => p.id === GAURI).google_calendar_credentials = { access_token: 'made-up' };
    for (const move of [() => transfer(LATER), () => edit(LATER, { psychologist_id: FARAH })]) {
      jest.restoreAllMocks(); quiet(); meet.deleteCalendarEvent.mockClear(); meet.generateSessionMeetLink.mockClear();
      meet.generateSessionMeetLink.mockResolvedValue({ success: true, meetLink: 'https://meet.google.com/abc-defg-hij', eventId: 'evt_new' });
      between(saving, () => { row(LATER).updated_at = new Date(Date.now() + Math.random() * 1e6).toISOString(); });
      expect(await move()).toMatchObject(changedAnswer);
      expect(meet.deleteCalendarEvent).not.toHaveBeenCalled();
      expect(meet.generateSessionMeetLink).not.toHaveBeenCalled();
      expect(row(LATER).google_calendar_event_id).toBe('evt_old');
    }
  });
});

describe('a session not yet paid pays the new therapist their own rate', () => {
  beforeEach(async () => {
    const answer = await call(finance.updateSessionCommission, { params: { sessionId: HELD }, body: { commission_amount: 100 } });
    expect(answer.data).toMatchObject({ doctor_wallet: 900 }); // ₹900 by hand, for Gauri
  });
  const due = async (therapist) => (await call(finance.getPendingPayouts, { query: { ...DEC, psychologistId: therapist } })).data.payouts[0]?.pending_payout_amount;

  test.each([
    ['transfer', () => transfer(HELD)],
    ['edit', () => edit(HELD, { psychologist_id: FARAH })],
    ['edit, whose form sends the old amount back', () => edit(HELD, { psychologist_id: FARAH, therapist_commission: 900 })],
  ])('%s: ₹700, not the ₹900 set by hand for the other one', async (_name, move) => {
    expect(await due(GAURI)).toBe(900 + 600 + 600);
    expect((await move()).status).toBe(200);
    expect(row(HELD)).toMatchObject({ psychologist_id: FARAH, therapist_commission: null });
    expect(ledger(HELD).filter((h) => String(h.notes).includes('MANUAL'))).toEqual([]);
    expect(await due(FARAH)).toBe(700);
    expect(await due(GAURI)).toBe(1200);
  });

  test('a website booking, which carries the therapist\'s one-session plan: also ₹700', async () => {
    db.table('packages').push({ id: id('one'), psychologist_id: GAURI, package_type: 'individual', price: 1000, session_count: 1 });
    db.table('doctor_commissions').forEach((r) => { Object.assign(r, { doctor_commission_first_session_package: 3850, doctor_commission_followup_package: 3850 }); });
    row(HELD).package_id = id('one');
    expect((await transfer(HELD)).status).toBe(200);
    expect(ledger(HELD)).toEqual([]);
    expect(await due(FARAH)).toBe(700);
  });

  test('an amount typed with the move is kept', async () => {
    expect((await edit(HELD, { psychologist_id: FARAH, therapist_commission: 750 })).status).toBe(200);
    expect(await due(FARAH)).toBe(750);
  });

  test('an edit that leaves the therapist keeps the amount set by hand', async () => {
    expect((await edit(HELD, { psychologist_id: GAURI, notes: 'x' })).status).toBe(200);
    expect(await due(GAURI)).toBe(900 + 600 + 600);
  });
});

describe('a session that was moved after it was paid, in older data', () => {
  beforeEach(async () => { await payGauri(); row(HELD).psychologist_id = FARAH; });
  const settled = async (query = {}) => (await call(finance.getDoctorPayouts, { query: { status: 'completed', ...DEC_RANGE, ...query } })).data.payouts.map((p) => [p.psychologist.first_name, p.total_sessions, p.total_doctor_wallet]);
  const profile = async (t) => (await call(finance.getDoctorFinanceProfile, { params: { psychologistId: t }, query: DEC_RANGE })).data.summary;
  const earnings = async (query = {}) => (await call(finance.getCommissions, { query: { ...DEC_RANGE, ...query } })).data.commissions.map((c) => [c.psychologist.first_name, c.completed_payout, c.pending_payout]);
  const revenue = async (query = {}) => (await call(finance.getRevenue, { query: { ...DEC_RANGE, ...query } })).data;

  test('Completed: all ₹1,800 under Gauri, who was paid, and nothing under Farah', async () => {
    expect(await settled()).toEqual([['Gauri', 3, 1800]]);
    expect(await settled({ psychologistId: GAURI })).toEqual([['Gauri', 3, 1800]]);
    expect(await settled({ psychologistId: FARAH })).toEqual([]);
  });

  test('profile, therapist earnings and revenue say the same', async () => {
    expect(await profile(GAURI)).toMatchObject({ payout_paid: 1800, payout_pending: 0 });
    expect(await profile(FARAH)).toMatchObject({ payout_paid: 0, payout_pending: 0, total_sessions: 0, doctor_earnings: 0 });
    expect(await earnings()).toEqual([['Farah', 0, 0], ['Gauri', 1800, 0]]);
    expect(await earnings({ psychologistId: GAURI })).toEqual([['Gauri', 1800, 0]]);
    expect(await earnings({ psychologistId: FARAH })).toEqual([['Farah', 0, 0]]);
    const all = await revenue();
    expect(all).toMatchObject({ total_sessions: 2, total_revenue: 2000 });
    expect(all.by_doctor.map((d) => [d.first_name, d.revenue, d.session_count])).toEqual([['Gauri', 2000, 2]]);
    expect(await revenue({ psychologistId: GAURI })).toMatchObject({ total_sessions: 2, therapist_share: 1200 });
    expect(await revenue({ psychologistId: FARAH })).toMatchObject({ total_sessions: 0, therapist_share: 0 });
    const top = (await call(finance.getDashboard, { query: DEC_RANGE })).data.top_doctors;
    expect(top.map((d) => d.first_name)).toEqual(['Gauri']);
  });

  test('it is due to neither, and the session itself says who was paid', async () => {
    expect((await call(finance.markPayoutAsPaid, { body: { psychologist_id: FARAH, sessionIds: [HELD] } }))).toMatchObject({ status: 409, code: 'ALREADY_PAID' });
    const pending = (await call(finance.getPendingPayouts, { query: DEC })).data.payouts;
    expect(pending.map((p) => [p.psychologist.first_name, p.pending_payout_amount])).toEqual([['Gauri', 0]]);
    const paidTo = { id: GAURI, first_name: 'Gauri', last_name: 'Noshow' };
    const details = (await call(finance.getSessionDetails, { params: { sessionId: HELD } })).data.session;
    expect(details).toMatchObject({ psychologist: { first_name: 'Farah' }, commission_split: { paid_to: paidTo } });
    const listed = (await call(finance.getSessions, { query: { ...DEC_RANGE, includeUnpaid: 'true' } })).data.sessions;
    expect(listed.filter((s) => s.paid_to)).toMatchObject([{ id: HELD, paid_to: paidTo }]);
    // The therapist it is under now sees the session, and no money for it.
    const own = (await call(therapists.getSessions, { user: { id: FARAH, role: 'psychologist' }, query: { limit: 50 } })).data.sessions;
    expect(own.map((s) => [s.id, s.doctor_wallet])).toEqual([[HELD, 0]]);
  });
});

describe("the therapist's own list shows what finance pays", () => {
  const own = async (t) => (await call(therapists.getSessions, { user: { id: t, role: 'psychologist' }, query: { limit: 50 } })).data.sessions;

  test('a plan sold as a couple plan, without the Wix mark: ₹900 a session in both', async () => {
    const HEMA = id('therapist Hema');
    const rows = seed.build(['couple']);
    rows.packages[0].package_type = 'couple_package_3';
    db.load(rows);
    const [due] = (await call(finance.getPendingPayouts, { query: { ...DEC, psychologistId: HEMA } })).data.payouts;
    expect(due.session_details.map((s) => s.doctor_wallet)).toEqual([900, 900, 900]);
    const listed = await own(HEMA);
    expect(listed.map((s) => [s.doctor_wallet, s.session_type])).toEqual([[900, 'package'], [900, 'package'], [900, 'package']]);
  });

  test('two active rate sheets: both use the newest', async () => {
    db.table('doctor_commissions').forEach((r) => { r.effective_from = '2026-01-01'; });
    db.table('doctor_commissions').push(seed.rate({ id: GAURI }, { ...seed.SINGLE, id: id('newer sheet'), effective_from: '2026-06-01', doctor_commission_first_session: 650, doctor_commission_followup: 650 }));
    const [due] = (await call(finance.getPendingPayouts, { query: { ...DEC, psychologistId: GAURI } })).data.payouts;
    expect(due.pending_payout_amount).toBe(1950);
    expect(new Set((await own(GAURI)).map((s) => s.doctor_wallet))).toEqual(new Set([650]));
  });
});

test('after a move an amount typed for the new therapist by then stays', async () => {
  for (const oneRow of [true, false]) {
    db.load(seedRows());
    if (oneRow) db.oneRowASession();
    db.table('commission_history').push({ id: id('row held'), session_id: HELD, psychologist_id: GAURI, session_amount: 1000, commission_amount: 100, payment_status: 'pending', notes: null });
    const clearing = db.interrupt.bind(db);
    let calls = 0;
    clearing(1e9, () => {}); // count the requests of a whole transfer first
    const from = db.requests.length;
    await transfer(HELD);
    calls = db.requests.length - from;
    const last = db.requests.slice(from).findIndex((r) => r.table === 'commission_history' && r.op === 'delete') + 1;
    expect(last).toBeGreaterThan(0); expect(last).toBeLessThanOrEqual(calls);

    db.load(seedRows());
    if (oneRow) db.oneRowASession();
    db.table('commission_history').push({ id: id('row held'), session_id: HELD, psychologist_id: GAURI, session_amount: 1000, commission_amount: 100, payment_status: 'pending', notes: null });
    let typed;
    db.interrupt(last, async () => { typed = await call(finance.updateSessionCommission, { params: { sessionId: HELD }, body: { session_amount: 1000, commission_amount: 450 } }); });
    expect((await transfer(HELD)).status).toBe(200);
    expect(typed).toMatchObject({ status: 200, data: { doctor_wallet: 550 } });
    expect(ledger(HELD)).toMatchObject([{ psychologist_id: FARAH, commission_amount: 450, payment_status: 'pending' }]);
    expect((await call(finance.markPayoutAsPaid, { body: { psychologist_id: FARAH, ...DEC } })).data).toMatchObject({ total_doctor_wallet: 550 });
  }
});

test.each([['transfer', () => transfer(HELD)], ['edit', () => edit(HELD, { psychologist_id: FARAH })]])('%s: when an old row without a therapist cannot be put under the last one, the session does not move', async (_name, move) => {
  db.load(seedRows());
  db.table('commission_history').push({ id: id('nobody'), session_id: HELD, psychologist_id: null, session_amount: 1000, commission_amount: 100, payment_status: 'pending', notes: null });
  const before = state();
  db.fail({ table: 'commission_history', op: 'update' });
  expect((await move()).status).toBe(500);
  expect(state()).toEqual(before);
});

test('after a move only an unpaid row goes: one that was paid by then stays', async () => {
  db.load(seedRows());
  db.table('commission_history').push({ id: id('row held'), session_id: HELD, psychologist_id: GAURI, session_amount: 1000, commission_amount: 100, payment_status: 'pending', notes: null });
  const move = await require('../utils/settledSession').prepareMove(row(HELD), FARAH);
  db.table('commission_history').find((h) => h.session_id === HELD).payment_status = 'paid';
  await move.finish();
  expect(ledger(HELD)).toMatchObject([{ psychologist_id: GAURI, commission_amount: 100, payment_status: 'paid' }]);
});
