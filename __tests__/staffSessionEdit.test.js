/**
 * Story 5.5: what a staff edit of a session does with the fields that are not sent, and what the
 * finance rows save of the amounts that are typed. The forms send only what someone changed.
 *
 * PUT /api/admin/sessions/:id and PUT /api/finance/sessions/:id are one handler; both addresses
 * are asked. Gauri gets ₹600 of ₹1,000, Indu ₹900 of each ₹1,500 of a ₹4,500 package.
 */
jest.mock('../config/supabase', () => require('./support/pagedDatabase.cjs').mockModule());
jest.mock('razorpay', () => jest.fn(() => ({ orders: { create: jest.fn() }, payments: { fetch: jest.fn() } })));
jest.mock('../utils/sessionSlots', () => ({ ...jest.requireActual('../utils/sessionSlots'), findOverlaps: jest.fn(async () => []) }));
const mockTold = [];
const mockWhile = {}; // { name, what }: something that happens during that call
jest.mock('../utils/emailService', () => mockListen('email'));
jest.mock('../utils/whatsapp', () => mockListen('whatsapp'));
jest.mock('../utils/availabilityCalendarService', () => mockListen('availability'));
jest.mock('../utils/meetLinkService', () => mockListen('meet', {
  generateSessionMeetLink: { success: true, meetLink: 'https://meet.google.com/its-new-one', eventId: 'evt_new' },
  updateCalendarEvent: { success: true, meetLink: 'https://meet.google.com/old-made-upp', eventId: 'evt_old' },
}));
jest.mock('../utils/auditLogger', () => ({ logAction: jest.fn(async () => {}), logRequest: jest.fn(async () => {}) }));
/** A module whose every function notes that it was called. */
function mockListen(who, answers = {}) {
  return new Proxy({}, {
    get: (_, name) => (name === 'then' || name === '__esModule' || typeof name === 'symbol' ? undefined : async (...args) => { mockTold.push([`${who} ${name}`, ...args]); if (mockWhile.name === name) mockWhile.what(); return answers[name] || { success: true }; }),
  });
}
const journey = require('./support/journeyApp.cjs');
journey.setTestEnv();
const db = require('./support/pagedDatabase.cjs');
const { call, clockAt, quiet, settle, DECEMBER } = require('./support/financeCalls.cjs');
const seed = require('../scripts/finance-check/seed');
const { findOverlaps } = require('../utils/sessionSlots');
const { logAction } = require('../utils/auditLogger');

let finance; let admin; let requests;
beforeAll(() => {
  quiet();
  finance = require('../controllers/financeController');
  admin = require('../controllers/adminController');
  requests = require('../controllers/rescheduleRequestsController');
});

const { id } = seed;
const [GAURI, INDU] = ['Gauri', 'Indu'].map((n) => id(`therapist ${n}`));
const [HELD, NO_SHOW, LATER] = ['completed 1', 'no-show', 'later'].map((k) => id(`session noshow ${k}`));
const FOLLOW_UP = id('session package 2');
const DEC = { dateFrom: '2026-12-01', dateTo: '2026-12-31' };
const ADDRESSES = ['/api/admin', '/api/finance'];
const CHANGED = { status: 409, success: false, code: 'SESSION_CHANGED' };
const row = (sessionId) => db.table('sessions').find((s) => s.id === sessionId);
const ledger = (sessionId) => db.rows('commission_history').filter((h) => h.session_id === sessionId);
const told = () => mockTold.map(([what]) => what);
const stored = () => [db.rows('sessions'), db.rows('commission_history'), db.rows('payments')];

const edit = async (baseUrl, sessionId, body) => {
  let answer;
  const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { answer = { status: this.statusCode, ...b }; return this; } };
  await admin.updateSession({ user: { id: id('staff'), role: 'finance' }, baseUrl, params: { sessionId }, body, headers: {} }, res);
  await settle();
  return answer;
};
const save = (sessionId, body) => call(finance.updateSessionCommission, { params: { sessionId }, body });
const details = async (sessionId) => (await call(finance.getSessionDetails, { params: { sessionId } })).data.session.commission_split;
const profile = async (therapist) => (await call(finance.getDoctorFinanceProfile, { params: { psychologistId: therapist }, query: DEC })).data.sessions;
const due = async (therapist) => (await call(finance.getPendingPayouts, { query: { ...DEC, psychologistId: therapist } })).data.payouts[0]?.pending_payout_amount || 0;

beforeEach(() => {
  clockAt(DECEMBER);
  mockTold.length = 0;
  jest.clearAllMocks();
  const rows = seed.build(['noshow', 'package']);
  rows.sessions.forEach((s) => Object.assign(s, { google_calendar_event_id: 'evt_old', google_meet_link: 'https://meet.google.com/old-made-upp', reminder_sent: true }));
  rows.clients.forEach((c) => { c.phone_number = '+910000000000'; });
  rows.psychologists.forEach((p) => { p.phone = '+910000000001'; });
  rows.payments = [{ id: id('payment'), session_id: LATER, amount: 1000, status: 'completed', payment_method: 'upi', transaction_id: 'made-up-1', razorpay_order_id: 'made-up-2', razorpay_payment_id: 'made-up-3' }];
  db.load({ ...rows, payouts: [], audit_logs: [], notifications: [] });
});
afterEach(settle);
afterAll(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

test('both addresses are this one handler', () => {
  for (const file of ['admin', 'finance']) {
    const route = require(`../routes/${file}`).stack.find((l) => l.route?.path === '/sessions/:sessionId' && l.route.methods.put);
    expect(route.route.stack[route.route.stack.length - 1].handle).toBe(admin.updateSession);
  }
});

describe.each(ADDRESSES)('PUT %s/sessions/:id, a date or time without a status', (at) => {
  const AT_REST = ['no_show', 'noshow', 'cancelled', 'refund_request', 'refunded'];

  test.each(AT_REST)('%s: the status stays, and nobody hears of it', async (status) => {
    row(NO_SHOW).status = status;
    for (const change of [{ scheduled_date: '2026-12-09' }, { scheduled_time: '18:00' }, { scheduled_date: '2026-12-10', scheduled_time: '19:00', status }]) {
      expect((await edit(at, NO_SHOW, change)).status).toBe(200);
      expect(row(NO_SHOW)).toMatchObject({ status, reminder_sent: true, google_calendar_event_id: 'evt_old' });
    }
    expect(row(NO_SHOW)).toMatchObject({ scheduled_date: '2026-12-10', scheduled_time: '19:00:00' });
    expect(told()).toEqual([]);
    expect(findOverlaps).not.toHaveBeenCalled(); // it takes no time
  });

  test('a no-show whose date is put right is still due: ₹1,800', async () => {
    await edit(at, NO_SHOW, { scheduled_date: '2026-12-09' });
    expect(await due(GAURI)).toBe(1800);
  });

  test.each(AT_REST)('%s: another therapist, and nobody hears of it either', async (status) => {
    row(NO_SHOW).status = status;
    expect((await edit(at, NO_SHOW, { psychologist_id: INDU, scheduled_date: '2026-12-09' })).status).toBe(200);
    expect(row(NO_SHOW)).toMatchObject({ status, psychologist_id: INDU });
    expect(told()).toEqual([]);
  });

  test('cancelled in the same save as its date: no message that it was moved', async () => {
    expect((await edit(at, LATER, { status: 'cancelled', scheduled_date: '2026-12-29' })).status).toBe(200);
    expect(row(LATER)).toMatchObject({ status: 'cancelled', reminder_sent: true });
    expect(told()).toEqual(['availability restoreAvailabilitySlot']); // only the therapist's hours
  });

  test.each(['booked', 'scheduled', 'confirmed', 'reschedule_requested', 'rescheduled'])('%s: becomes rescheduled and everyone hears of it, as before', async (status) => {
    row(LATER).status = status;
    expect((await edit(at, LATER, { scheduled_date: '2026-12-29' })).status).toBe(200);
    expect(row(LATER)).toMatchObject({ status: 'rescheduled', reminder_sent: false, scheduled_date: '2026-12-29' });
    expect(told()).toEqual(expect.arrayContaining(['meet updateCalendarEvent', 'email sendRescheduleNotification', 'whatsapp sendRescheduleNotification']));
    expect(findOverlaps).toHaveBeenCalled();
  });

  test('completed: 409, as before', async () => {
    const before = stored();
    expect(await edit(at, HELD, { scheduled_date: '2026-12-09' })).toMatchObject({ status: 409, code: 'SESSION_COMPLETED' });
    expect(stored()).toEqual(before);
  });

  test("the reschedule form brings a no-show back: calendar, messages, reminder and fee as before", async () => {
    const body = { scheduled_date: '2026-12-30', scheduled_time: '15:30:00', status: 'rescheduled', reason: 'Admin rescheduled', noshow_fee_amount: 500, noshow_fee_method: 'upi', noshow_fee_receipt_url: 'https://files.example.test/made-up.png' };
    expect((await edit(at, NO_SHOW, body)).status).toBe(200);
    expect(row(NO_SHOW)).toMatchObject({ status: 'rescheduled', scheduled_date: '2026-12-30', scheduled_time: '15:30:00', reminder_sent: false });
    expect(told()).toEqual(expect.arrayContaining(['meet updateCalendarEvent', 'email sendRescheduleNotification', 'whatsapp sendRescheduleNotification']));
    expect(db.rows('payments').filter((p) => p.session_id === NO_SHOW)).toMatchObject([{ amount: 500, payment_method: 'upi', receipt_url: 'https://files.example.test/made-up.png' }]);
    expect(await due(GAURI)).toBe(1200); // to be held again
  });

  test('original_scheduled_date sent empty: the date that is sent, else the stored one', async () => {
    for (const empty of ['', null]) {
      expect((await edit(at, LATER, { original_scheduled_date: empty, notes: 'x' })).status).toBe(200);
      expect(row(LATER).original_scheduled_date).toBe('2026-12-28');
      row(LATER).original_scheduled_date = null;
    }
    await edit(at, LATER, { original_scheduled_date: '', scheduled_date: '2026-12-29' });
    expect(row(LATER).original_scheduled_date).toBe('2026-12-29');
    await edit(at, LATER, { scheduled_date: '2026-12-30' });
    expect(row(LATER).original_scheduled_date).toBe('2026-12-29'); // not sent: as stored
  });

  describe('a session without an original date', () => {
    beforeEach(() => { db.table('sessions').forEach((s) => { s.original_scheduled_date = null; }); });
    const original = (sessionId) => row(sessionId).original_scheduled_date;

    test.each(['booked', 'scheduled', 'confirmed', 'reschedule_requested', 'rescheduled'])('%s: its first move records the date it had, the next one keeps that', async (status) => {
      row(LATER).status = status;
      await edit(at, LATER, { scheduled_time: '18:00' });
      expect(original(LATER)).toBeNull(); // another time is the same day
      await edit(at, LATER, { scheduled_date: '2026-12-29' });
      expect(original(LATER)).toBe('2026-12-28');
      await edit(at, LATER, { scheduled_date: '2026-12-30', status: 'rescheduled' });
      expect(original(LATER)).toBe('2026-12-28');
      expect((await call(finance.getSessionDetails, { params: { sessionId: LATER } })).data.session.original_scheduled_date).toBe('2026-12-28');
    });

    test('pending: the same, when it had a date; its status stays', async () => {
      row(LATER).status = 'pending';
      await edit(at, LATER, { scheduled_date: '2026-12-29' });
      expect(row(LATER)).toMatchObject({ status: 'pending', original_scheduled_date: '2026-12-28' });
      Object.assign(row(LATER), { scheduled_date: null, original_scheduled_date: null });
      await edit(at, LATER, { scheduled_date: '2026-12-30' });
      expect(row(LATER)).toMatchObject({ status: 'pending', scheduled_date: '2026-12-30', original_scheduled_date: null });
    });

    test('one that is sent wins', async () => {
      await edit(at, LATER, { scheduled_date: '2026-12-29', original_scheduled_date: '2026-12-01' });
      expect(original(LATER)).toBe('2026-12-01');
    });

    test.each(['no_show', 'cancelled'])('%s, brought back by the reschedule form: a move, so it is recorded', async (status) => {
      row(NO_SHOW).status = status;
      const body = { scheduled_date: '2026-12-30', scheduled_time: '15:30:00', status: 'rescheduled', status_was: status, reason: 'Admin rescheduled', noshow_fee_amount: 500, noshow_fee_method: 'upi', noshow_fee_receipt_url: 'https://files.example.test/made-up.png' };
      expect((await edit(at, NO_SHOW, body)).status).toBe(200);
      expect(row(NO_SHOW)).toMatchObject({ status: 'rescheduled', scheduled_date: '2026-12-30', original_scheduled_date: '2026-12-08' });
      expect(db.rows('payments').filter((p) => p.session_id === NO_SHOW)).toMatchObject([{ amount: 500 }]);
    });

    test.each(['no_show', 'cancelled', 'completed'])('live, and %s in the same save as its new date: it was a move, so it is recorded', async (status) => {
      for (const before of ['booked', 'pending', 'rescheduled']) {
        Object.assign(row(LATER), { status: before, scheduled_date: '2026-12-28', original_scheduled_date: null });
        expect((await edit(at, LATER, { scheduled_date: '2026-12-29', status })).status).toBe(200);
        expect([before, row(LATER).status, original(LATER)]).toEqual([before, status, '2026-12-28']);
      }
    });

    test.each(['no_show', 'cancelled', 'refund_request', 'refunded'])('%s: a date put right records nothing', async (status) => {
      row(NO_SHOW).status = status;
      await edit(at, NO_SHOW, { scheduled_date: '2026-12-09' });
      await edit(at, NO_SHOW, { scheduled_date: '2026-12-10', status });
      expect([row(NO_SHOW).scheduled_date, original(NO_SHOW)]).toEqual(['2026-12-10', null]);
      expect((await call(finance.getSessionDetails, { params: { sessionId: NO_SHOW } })).data.session).toMatchObject({ original_scheduled_date: null });
    });
  });
});

/**
 * The event each WhatsApp message carries (parallel AWS 7.1): a wrong one is lost or sent twice. It is a
 * change, made from the session's version as it was read, to the therapist and time of today.
 */
describe('the event of the WhatsApp messages about a change', () => {
  const phones = () => db.table('psychologists').forEach((p) => { p.phone = '+919000000002'; });
  const events = () => mockTold.filter(([what]) => what.startsWith('whatsapp')).map(([what, , d]) => [what.replace('whatsapp ', ''), d.event, d.recipientRole]);
  const SEEN = '2026-12-01T10:00:00.000001+00:00';
  const from = (therapist) => ({ session: LATER, therapist, change: true, from: SEEN });
  const TO_BOTH = [['sendBookingConfirmation', from(INDU), undefined], ['sendSessionNotificationPsychologist', from(INDU), undefined]];
  const MOVED = (therapist) => [['sendRescheduleNotification', from(therapist), 'client'], ['sendRescheduleNotification', from(therapist), undefined]];
  beforeEach(() => { phones(); row(LATER).updated_at = SEEN; });

  test.each(ADDRESSES)('PUT %s/sessions/:id: another therapist, another time, or both', async (at) => {
    const was = { ...row(LATER) };
    const edits = [[{ psychologist_id: INDU }, TO_BOTH], [{ scheduled_date: '2026-12-29' }, MOVED(was.psychologist_id)], [{ psychologist_id: INDU, scheduled_date: '2026-12-29' }, [...TO_BOTH, ...MOVED(INDU)]]];
    for (const [body, wanted] of edits) {
      Object.assign(row(LATER), was);
      mockTold.length = 0;
      expect((await edit(at, LATER, body)).status).toBe(200);
      expect(events()).toEqual(wanted);
    }
  });
  test('each move leaves a new version, also where the database sets none: there and back are two', async () => {
    db.withoutTrigger();
    for (const day of ['2026-12-29', '2026-12-28', '2026-12-29']) expect((await edit('/api/admin', LATER, { scheduled_date: day })).status).toBe(200);
    expect(new Set(events().map(([, e]) => e.from)).size).toBe(3);
  });
  test('a transfer', async () => {
    expect((await call(require('../controllers/sessionController').transferSession, { params: { sessionId: LATER }, body: { new_psychologist_id: INDU } })).status).toBe(200);
    await settle();
    expect(events()).toEqual([TO_BOTH[0]]); // the new therapist's phone is not read there: only the email
  });
});

describe('a transfer records the original date by the same rule', () => {
  const transfer = async (sessionId, more) => {
    const answer = await call(require('../controllers/sessionController').transferSession, { params: { sessionId }, body: { new_psychologist_id: INDU, ...more } });
    await settle();
    return answer.status;
  };
  const LATE = { new_date: '2027-01-05', new_time: '10:00' };

  test.each(['booked', 'pending', 'scheduled', 'confirmed', 'reschedule_requested', 'rescheduled'])('%s, to another date: recorded, and then kept', async (status) => {
    Object.assign(row(LATER), { status, original_scheduled_date: null });
    expect(await transfer(LATER, LATE)).toBe(200);
    expect(row(LATER)).toMatchObject({ psychologist_id: INDU, scheduled_date: '2027-01-05', original_scheduled_date: '2026-12-28' });
    expect(await transfer(LATER, { new_psychologist_id: GAURI, new_date: '2027-01-06' })).toBe(200);
    expect(row(LATER)).toMatchObject({ psychologist_id: GAURI, scheduled_date: '2027-01-06', original_scheduled_date: '2026-12-28' });
  });

  test.each([['only another therapist', LATER, 'booked', {}], ['another time', LATER, 'booked', { new_time: '18:00' }], ['a no-show', NO_SHOW, 'no_show', LATE], ['a cancelled one', NO_SHOW, 'cancelled', LATE], ['a completed one', HELD, 'completed', LATE]])('%s: nothing is recorded', async (_name, sessionId, status, more) => {
    Object.assign(row(sessionId), { status, original_scheduled_date: null });
    expect(await transfer(sessionId, more)).toBe(200);
    expect(row(sessionId)).toMatchObject({ psychologist_id: INDU, original_scheduled_date: null });
  });
});

test('a request of the client that is approved moves the session, with its messages', async () => {
  Object.assign(row(LATER), { status: 'reschedule_requested', reschedule_count: 0 });
  const request = id('request');
  db.table('notifications').push({ id: request, related_id: LATER, related_type: 'session', type: 'warning', user_id: id('staff'), is_read: false, title: 'Reschedule Request', message: `Nila asks to move from 2026-12-28 at 11:00:00 to 2026-12-30 at 15:00` });
  const handler = requests.handleRescheduleRequest || Object.values(requests).find((f) => typeof f === 'function');
  const answer = await call(handler, { params: { notificationId: request }, body: { action: 'approve' }, user: { id: id('staff'), role: 'admin' } });
  await settle();
  expect(answer.status).toBe(200);
  expect(row(LATER)).toMatchObject({ status: 'rescheduled', scheduled_date: '2026-12-30', scheduled_time: '15:00:00', reminder_sent: false });
  expect(told()).toEqual(expect.arrayContaining(['meet updateCalendarEvent', 'email sendRescheduleNotification', 'whatsapp sendRescheduleNotification']));
});

describe.each(ADDRESSES)('PUT %s/sessions/:id, status_was', (at) => {
  /** Do `what` just before the session is saved. */
  const justBeforeTheSave = (what) => {
    const { supabaseAdmin } = require('../config/supabase');
    const rpc = supabaseAdmin.rpc;
    let done = false;
    const spy = jest.spyOn(supabaseAdmin, 'rpc').mockImplementation(async (fn, args) => {
      if (!done && ['change_session', 'claim_therapist_time'].includes(fn)) { done = true; what(); }
      return rpc(fn, args);
    });
    return () => spy.mockRestore();
  };

  test('the same as stored: saved', async () => {
    expect((await edit(at, LATER, { status: 'completed', status_was: 'booked' })).status).toBe(200);
    expect(row(LATER).status).toBe('completed');
  });

  test('cancelled since the form was opened: 409, nothing saved, nobody told', async () => {
    row(LATER).status = 'cancelled';
    const before = stored();
    for (const body of [{ status: 'booked', status_was: 'booked', price: 900 }, { status: 'rescheduled', status_was: 'booked', scheduled_date: '2026-12-29' }]) {
      expect(await edit(at, LATER, body)).toMatchObject(CHANGED);
    }
    expect(stored()).toEqual(before);
    expect(told()).toEqual([]);
  });

  test.each([
    ['with status_was', { status: 'rescheduled', status_was: 'booked', scheduled_date: '2026-12-29' }],
    ['with a status that koott-b made itself', { scheduled_date: '2026-12-29' }],
    ['with another therapist', { status: 'booked', status_was: 'booked', psychologist_id: INDU }],
  ])('cancelled at the moment of saving, %s: 409, and the calendar was never touched', async (_name, body) => {
    const restore = justBeforeTheSave(() => { row(LATER).status = 'cancelled'; });
    expect(await edit(at, LATER, body)).toMatchObject(CHANGED);
    restore();
    expect(row(LATER)).toMatchObject({ status: 'cancelled', scheduled_date: '2026-12-28', psychologist_id: GAURI, price: 1000 });
    expect(told()).toEqual([]);
  });

  test('cancelled while its calendar is being changed: 409, it stays cancelled, and a meeting made anew is taken away', async () => {
    row(LATER).google_calendar_event_id = null;
    Object.assign(mockWhile, { name: 'generateSessionMeetLink', what: () => { row(LATER).status = 'cancelled'; } });
    expect(await edit(at, LATER, { scheduled_date: '2026-12-29' })).toMatchObject(CHANGED);
    delete mockWhile.name;
    expect(row(LATER)).toMatchObject({ status: 'cancelled', google_calendar_event_id: null });
    expect(told().filter((t) => !t.startsWith('availability'))).toEqual(['meet generateSessionMeetLink', 'meet deleteCalendarEvent']);
  });
});

describe.each(ADDRESSES)('PUT %s/sessions/:id, payment ids', (at) => {
  const payment = () => db.rows('payments').find((p) => p.id === id('payment'));

  test.each(['transaction_id', 'razorpay_order_id', 'razorpay_payment_id'])('%s emptied on its own: saved, and the method and the rest stay', async (field) => {
    const before = payment();
    for (const empty of [null, '']) {
      db.table('payments')[0][field] = 'made-up';
      expect(await edit(at, LATER, { [field]: empty })).toMatchObject({ status: 200, success: true, data: { id: LATER, status: 'booked' } });
      expect(payment()).toMatchObject({ ...before, [field]: null });
    }
  });

  const NONE = { status: 409, success: false, code: 'NO_OWN_PAYMENT', message: "This session has no payment of its own, so the payment details can't be saved here." };
  const FEE = { amount: 500, status: 'completed', payment_method: 'upi', notes: 'No-show reschedule fee (made up)' };
  const TYPED = [{ transaction_id: 'T2' }, { razorpay_order_id: 'order_T2' }, { razorpay_payment_id: 'pay_T2' }, { payment_method: 'cash' }, { payment_channel: 'direct' }];

  test('typed for a session without a payment of its own: 409, and nothing is saved or told', async () => {
    for (const rows of [[], [{ id: id('fee'), session_id: HELD, ...FEE }]]) {
      db.table('payments').push(...rows);
      const before = stored();
      for (const body of TYPED) {
        expect(await edit(at, HELD, { ...body, price: 1200, notes: 'a note' })).toMatchObject(NONE);
        expect(await edit(at, HELD, { ...body, status: 'no_show', status_was: 'completed' })).toMatchObject(NONE);
      }
      expect(stored()).toEqual(before);
      expect(told()).toEqual([]);
    }
  });

  test('empty ones, for a session without a payment: no effect, the rest is saved', async () => {
    const before = db.rows('payments');
    expect((await edit(at, HELD, { transaction_id: null, razorpay_order_id: '', razorpay_payment_id: null, payment_method: '', notes: 'a note' })).status).toBe(200);
    expect(row(HELD).notes).toBe('a note');
    expect(db.rows('payments')).toEqual(before);
  });

  test('a form that sends all of its fields, with what it was loaded with: saved as before', async () => {
    const whole = { client_id: row(HELD).client_id, psychologist_id: GAURI, status: 'completed', notes: 'a note' };
    const none = { transaction_id: null, razorpay_order_id: null, razorpay_payment_id: null };
    expect((await edit(at, HELD, { ...whole, ...none, payment_method: 'cash' })).status).toBe(200);
    expect(await edit(at, HELD, { ...whole, ...none, payment_method: 'cash', transaction_id: 'T2' })).toMatchObject(NONE);
    row(HELD).payment_id = id('payment'); // the one of its package, on another session
    const loaded = { transaction_id: 'made-up-1', razorpay_order_id: 'made-up-2', razorpay_payment_id: 'made-up-3' };
    const before = db.rows('payments');
    expect((await edit(at, HELD, { ...whole, ...loaded, payment_method: 'UPI Payment' })).status).toBe(200);
    expect(await edit(at, HELD, { ...whole, ...loaded, razorpay_payment_id: 'pay_T2' })).toMatchObject(NONE);
    expect(db.rows('payments')).toEqual(before);
  });

  test.each([['before', '2026-01-01T00:00:00Z'], ['after', '2027-01-01T00:00:00Z']])('a no-show fee recorded %s it: the session\'s own payment is meant', async (_when, created_at) => {
    db.table('payments')[0].created_at = '2026-06-01T00:00:00Z';
    db.table('payments').push({ id: id('fee'), session_id: LATER, created_at, ...FEE });
    expect((await edit(at, LATER, { payment_method: 'card', transaction_id: 'T2' })).status).toBe(200);
    expect(payment()).toMatchObject({ payment_method: 'card', transaction_id: 'T2' });
    expect(db.rows('payments').find((p) => p.id === id('fee'))).toMatchObject(FEE);
  });

  test('the payment cannot be read: 500 and nothing is saved; cannot be updated: 500', async () => {
    const before = stored();
    db.fail({ table: 'payments' });
    expect((await edit(at, LATER, { transaction_id: 'T2', notes: 'a note' })).status).toBe(500);
    expect(stored()).toEqual(before);
    db.fail({ table: 'payments', op: 'update' });
    const answer = await edit(at, LATER, { transaction_id: 'T2' });
    expect(answer).toMatchObject({ status: 500, success: false, message: 'Failed to update the payment details of this session' });
    expect(payment().transaction_id).toBe('made-up-1');
  });

  test('nothing about the payment sent: it stays', async () => {
    const before = payment();
    await edit(at, LATER, { notes: 'a note' });
    expect(payment()).toEqual(before);
  });
});

describe('amounts as they are typed', () => {
  const paid = (sessionId) => { const [h] = ledger(sessionId); return h && [h.session_amount, h.commission_amount, h.payment_status]; };

  test('a package follow-up shown as ₹900 / ₹900 / ₹0, paid with only Koott\'s ₹0: ₹900 is recorded', async () => {
    db.table('sessions').find((s) => s.id === id('session package 1')).price = 2700; // sold for what the therapist gets
    expect(await details(FOLLOW_UP)).toMatchObject({ session_amount: 900, doctor_wallet: 900, company_commission: 0 });
    expect((await save(FOLLOW_UP, { commission_amount: 0, payout_status: 'paid' })).data).toMatchObject({ session_amount: 900, doctor_wallet: 900 });
    expect(paid(FOLLOW_UP)).toEqual([900, 0, 'paid']);
    expect(row(FOLLOW_UP)).toMatchObject({ price: 0, therapist_commission: 900 });
  });

  test('and Koott\'s share of −₹100: ₹1,000 for the therapist, the stored price still ₹0', async () => {
    db.table('sessions').find((s) => s.id === id('session package 1')).price = 2700;
    expect((await save(FOLLOW_UP, { commission_amount: -100 })).data).toMatchObject({ session_amount: 900, doctor_wallet: 1000 });
    expect(row(FOLLOW_UP).price).toBe(0);
    expect(row(id('session package 1')).price).toBe(2700);
    expect(await due(INDU)).toBe(900 + 1000 + 900);
    // Another amount for the session is its part of the package, not what the client paid either.
    expect((await save(FOLLOW_UP, { session_amount: 1000, commission_amount: 50, doctor_wallet: 950 })).status).toBe(200);
    expect(row(FOLLOW_UP).price).toBe(0);
  });

  test('doctor_wallet that adds up is saved to the paisa', async () => {
    expect((await save(HELD, { session_amount: 1000, commission_amount: 265.45, doctor_wallet: 734.55 })).data).toMatchObject({ doctor_wallet: 734.55 });
    expect(await due(GAURI)).toBe(1934.55);
  });

  test.each([
    ['another amount', { session_amount: 1000, commission_amount: 400, doctor_wallet: 700 }],
    ['one paisa off', { session_amount: 1000, commission_amount: 265.45, doctor_wallet: 734.54 }],
    ['without the amount, taken from the row', { commission_amount: 400, doctor_wallet: 700 }],
    ['with paid', { session_amount: 1000, commission_amount: 400, doctor_wallet: 0, payout_status: 'paid' }],
    ['First, which is ₹600', { session_amount: 1000, commission_amount: 400, doctor_wallet: 700, session_sequence: 'first' }],
    ['Follow-up, which is ₹600', { session_amount: 1000, commission_amount: 300, doctor_wallet: 700, session_sequence: 'followup' }],
  ])('%s: 400 AMOUNTS_DO_NOT_MATCH, and nothing is saved', async (_name, body) => {
    const before = stored();
    expect(await save(HELD, body)).toMatchObject({ status: 400, success: false, code: 'AMOUNTS_DO_NOT_MATCH' });
    expect(stored()).toEqual(before);
  });

  test('First or Follow-up with the amount of that rate, or without one, is saved', async () => {
    expect((await save(HELD, { session_amount: 1000, commission_amount: 0, doctor_wallet: 600, session_sequence: 'first' })).status).toBe(200);
    expect((await save(HELD, { commission_amount: 0, session_sequence: 'followup' })).data.doctor_wallet).toBe(600);
  });

  test('not a number: 400', async () => {
    expect((await save(HELD, { commission_amount: 400, doctor_wallet: 'six hundred' }))).toMatchObject({ status: 400, message: 'doctor_wallet must be a valid number' });
  });

  test('a refund_request and a no-show can be set to paid', async () => {
    row(HELD).status = 'refund_request';
    for (const s of [HELD, NO_SHOW]) expect((await save(s, { commission_amount: 400, payout_status: 'paid' })).status).toBe(200);
    expect([paid(HELD), paid(NO_SHOW)]).toEqual([[1000, 400, 'paid'], [1000, 400, 'paid']]);
  });
});

test('an old Wix couple package from the finance address: its shown part does not replace the price', async () => {
  db.load({ ...seed.build(['couple', 'wix']), payments: [] });
  const [first, followUp] = [1, 2].map((k) => id(`session couple ${k}`));
  for (const s of [first, followUp]) {
    expect(await details(s)).toMatchObject({ session_amount: 1500, doctor_wallet: 900 });
    expect((await edit('/api/finance', s, { price: 1500, notes: 'a note' })).status).toBe(200);
  }
  expect([row(first).price, row(followUp).price]).toEqual([4500, 0]);
  await edit('/api/finance', first, { price: 4200 });
  expect(row(first).price).toBe(4200);
});

describe.each(['cancelled', 'canceled', 'refunded'])('a %s session', (status) => {
  beforeEach(() => { row(HELD).status = status; });
  const payOut = () => db.table('commission_history').push({ id: id('old'), session_id: HELD, psychologist_id: GAURI, session_amount: 1000, commission_amount: 400, payment_status: 'paid', notes: null });

  test('is ₹1,000 / ₹0 / ₹0 on every screen, also when it was paid out before', async () => {
    for (const before of [() => {}, payOut]) {
      before();
      expect(await details(HELD)).toMatchObject({ session_amount: 1000, doctor_wallet: 0, company_commission: 0 });
      expect((await profile(GAURI)).find((s) => s.session_id === HELD)).toMatchObject({ session_amount: 1000, doctor_amount: 0, company_amount: 0 });
    }
  });

  test.each([
    ["Koott's share changed", { commission_amount: 400 }],
    ['the amount changed', { session_amount: 900, commission_amount: 0 }],
    ["the therapist's amount changed", { commission_amount: 0, doctor_wallet: 600 }],
    ['First', { commission_amount: 0, session_sequence: 'first' }],
    ['Follow-up', { commission_amount: 0, session_sequence: 'followup' }],
    ['paid', { commission_amount: 0, payout_status: 'paid' }],
    ['paid, with the amounts as shown', { session_amount: 1000, commission_amount: 0, doctor_wallet: 0, payout_status: 'paid' }],
  ])('%s: 400 SESSION_NOT_PAID, and nothing is saved', async (_name, body) => {
    for (const before of [() => {}, payOut]) {
      before();
      const was = stored();
      expect(await save(HELD, body)).toMatchObject({ status: 400, success: false, code: 'SESSION_NOT_PAID' });
      expect(stored()).toEqual(was);
    }
  });

  test('back to pending, as shown: only that, and what was paid stays on the row', async () => {
    payOut();
    logAction.mockClear();
    expect(await save(HELD, { session_amount: 1000, commission_amount: 0, payout_status: 'pending' })).toMatchObject({ status: 200, data: { session_amount: 1000, commission_amount: 0, doctor_wallet: 0 } });
    expect(ledger(HELD)).toMatchObject([{ session_amount: 1000, commission_amount: 400, payment_status: 'pending', notes: null }]);
    expect(row(HELD)).toMatchObject({ price: 1000, therapist_commission: null });
    expect(logAction).toHaveBeenCalledWith(expect.objectContaining({ resourceId: HELD, details: { payment_status: 'pending' } }));
    expect(await due(GAURI)).toBe(1200);
  });

  test('back to pending, while someone else already put it back: 409, and nothing more is saved', async () => {
    payOut();
    const { supabaseAdmin } = require('../config/supabase');
    const from = supabaseAdmin.from;
    const spy = jest.spyOn(supabaseAdmin, 'from').mockImplementation((name) => {
      const q = from(name);
      const update = q.update;
      q.update = (...a) => { if (name === 'commission_history') db.table(name).forEach((h) => { h.payment_status = 'pending'; }); return update(...a); };
      return q;
    });
    const answer = await save(HELD, { session_amount: 1000, commission_amount: 0, payout_status: 'pending' });
    spy.mockRestore();
    expect(answer).toMatchObject(CHANGED);
    expect(ledger(HELD)).toMatchObject([{ session_amount: 1000, commission_amount: 400, payment_status: 'pending', notes: null }]);
  });

  test('as shown, or pending without a payout before: 200 and nothing is saved', async () => {
    const was = stored();
    for (const body of [{ commission_amount: 0 }, { commission_amount: 0, payout_status: 'pending' }, { commission_amount: 0, session_amount: 1000, doctor_wallet: 0 }]) expect((await save(HELD, body)).status).toBe(200);
    expect(stored()).toEqual(was);
  });
});

test('all kinds of sessions: the amount is the therapist\'s and Koott\'s together, to the paisa, and sending it back changes nothing', async () => {
  const MEERA = id('therapist Meera');
  const rows = seed.build(['month', 'noshow']);
  const kind = (key, over) => rows.sessions.push(seed.session(`kind ${key}`, { psychologist_id: MEERA, client_id: id('client noshow'), ...seed.on('2026-12-17'), ...over }));
  kind('first', {}); // this client's first with her
  kind('wix', { source: 'wix', price: 1100 });
  kind('free', { price: 0 });
  kind('free pair', { price: 0, session_type: 'Couple Session' });
  kind('assessment', { price: 0, session_type: 'free_assessment' });
  kind('coupon', { price: 899.99 });
  kind('refund request', { status: 'refund_request' });
  kind('refunded', { status: 'refunded', price: 1234.55 });
  kind('typed paisa', { price: 1234.55 });
  db.load({ ...rows, payouts: [], payments: [] });
  await save(id('session month1 11'), { commission_amount: 250 });
  await save(id('session kind typed paisa'), { commission_amount: 0.1, doctor_wallet: 1234.45 });

  const paisa = (v) => Math.round(v * 100);
  const mine = db.rows('sessions').filter((s) => s.psychologist_id === MEERA);
  const listed = new Map((await profile(MEERA)).map((s) => [s.session_id, s]));
  const pending = new Map((await call(finance.getPendingPayouts, { query: { ...DEC, psychologistId: MEERA } })).data.payouts[0].session_details.map((s) => [s.session_id, s]));
  const seen = [];
  for (const s of mine) {
    const { session_amount, doctor_wallet, company_commission } = await details(s.id);
    const three = [session_amount, doctor_wallet, company_commission];
    for (const [l, keys] of [[listed.get(s.id), ['session_amount', 'doctor_amount', 'company_amount']], [pending.get(s.id), ['session_amount', 'doctor_wallet', 'company_commission']]]) if (l) expect([s.id, ...keys.map((k) => l[k])]).toEqual([s.id, ...three]);
    const givenBack = ['cancelled', 'refunded'].includes(s.status);
    expect([s.id, paisa(doctor_wallet) + paisa(company_commission)]).toEqual([s.id, givenBack ? 0 : paisa(session_amount)]);
    const before = stored();
    expect(await save(s.id, { session_amount, commission_amount: company_commission, doctor_wallet })).toMatchObject({ status: 200, data: { session_amount, commission_amount: company_commission, doctor_wallet } });
    expect(stored()).toEqual(before);
    seen.push(three.join(' / '));
  }
  // single, no-show, below the rate, couple package, one at a loss, typed, free, coupon, typed to the paisa, given back
  expect(seen).toEqual(expect.arrayContaining(['1000 / 600 / 400', '500 / 500 / 0', '1500 / 900 / 600', '666.67 / 900 / -233.33', '666.66 / 900 / -233.34', '1000 / 750 / 250', '0 / 0 / 0', '899.99 / 600 / 299.99', '1234.55 / 1234.45 / 0.1', '1000 / 0 / 0', '1234.55 / 0 / 0']));
  expect(seen).toHaveLength(23);
});
