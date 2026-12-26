/**
 * Story 12.1, requirement 3 (R12; CH-06; AD-15): every live path that writes a session row.
 *
 * Each case drives one path through its entry point (HTTP for the client and payment routes,
 * the controller for the admin ones) and records every row sent to sessions.insert, in order,
 * ids and times aside. The snapshot (__snapshots__/sessionInsertRows.test.js.snap) was
 * recorded on the code before the one-insert change (5f85f38), so moving each insert into
 * sessionCreationService.insertSessionRow must leave every row deep-equal to what it was.
 * Story 5.3 changed the rows: each says who booked it (booked_by), and the four staff calls write
 * the row first, with its own id, group and emergency contact, and add the event to it afterwards. A purchase has
 * its first session's id. No row is without a session_type: the lists leave such a session out.
 *
 *   webhook, slot lock            sessionCreationService.createSessionFromSlotLock
 *   webhook, no slot lock         razorpayWebhookController.handleLegacyPaymentDirect
 *   success handler (+ retry)     paymentController.handlePaymentSuccess
 *   credit booking                clientController.bookSessionWithCredit
 *   remaining package session     clientController.bookRemainingSession
 *   manual booking                adminController.createManualBooking
 *   record-only booking           adminController.createRecordOnlyBooking
 *   manual package (upfront)      adminController.createManualPackageBooking
 *   record-only package           adminController.createRecordOnlyPackage
 *   book next package session     adminController.bookPackageNextSession
 *
 * No network: Supabase is in memory, Razorpay and Google are mocked.
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const mockRzp = {
  orders: { create: jest.fn(), cancel: jest.fn(async () => ({})) },
  payments: { fetch: jest.fn(), refund: jest.fn(), fetchMultipleRefund: jest.fn(async () => ({ items: [] })) },
};
jest.mock('razorpay', () => jest.fn(() => mockRzp));
jest.mock('../utils/sessionSlots', () => ({
  ...jest.requireActual('../utils/sessionSlots'),
  checkSlotBookable: jest.fn(async () => ({ ok: true })),
  findOverlaps: jest.fn(async () => []),
}));
const stub = (o) => require('./support/fakeSupabase.cjs').stubModule(o);
jest.mock('../utils/emailService', () => stub());
const mockTold = []; // [function, details] of each WhatsApp message
jest.mock('../utils/whatsapp', () => new Proxy({}, {
  get: (_, name) => (name === '__esModule' || name === 'then' || typeof name === 'symbol' ? undefined : async (to, details) => { mockTold.push([name, details]); return { success: true }; }),
}));
jest.mock('../utils/meetLinkService', () => stub({
  generateSessionMeetLink: jest.fn(async () => ({
    success: true, meetLink: 'https://meet.google.com/abc-defg-hij', eventId: 'evt_row_1',
    eventLink: 'https://calendar.google.com/event?eid=row1', method: 'oauth',
  })),
}));
jest.mock('../utils/userInteractionLogger', () => stub());
jest.mock('../services/sessionReminderService', () => stub());
jest.mock('../services/receiptService', () => stub());
jest.mock('../analytics/analytics.service', () => stub());
jest.mock('../utils/leads', () => stub());
jest.mock('../utils/auditLogger', () => stub());
jest.mock('../utils/availabilityCalendarService', () => ({
  ...jest.requireActual('../utils/availabilityCalendarService'),
  isTimeSlotAvailable: jest.fn(async () => true),
}));

const path = require('path');
const journey = require('./support/journeyApp.cjs');

journey.setTestEnv();

const request = require('supertest');
const fake = require('./support/fakeSupabase.cjs');
const { IDS } = journey;

const quiet = jest.spyOn(console, 'log').mockImplementation(() => {});
const app = journey.buildApp({
  '/api/payment': require('../routes/payment'),
  '/api/clients': journey.requireWithoutBabel(path.join(__dirname, '../routes/clients.js'), require, [path.join(__dirname, '../controllers/clientController.js')]),
});
const admin = require('../controllers/adminController');
quiet.mockRestore();

const clientToken = () => journey.tokenFor(IDS.user, 'client');
const DATE = '2031-03-11';
const TIME = '11:00:00';
const ORDER = 'order_E2EROWS00001';
const PAY = 'pay_E2EROWS00001';
const PKG = '0e2e1213-0000-4000-8000-000000000001';
const CPKG = '0e2e1213-0000-4000-8000-000000000002';
const COUPLE_PKG = '0e2e1213-0000-4000-8000-000000000003';
const FOR = { name: 'Amma Test', relationship: 'Mother', age: 58 };

const FIXED = new Map([
  [IDS.user, '<user>'], [IDS.client, '<client>'], [IDS.therapist, '<therapist>'], [IDS.ops, '<ops>'],
  [PKG, '<package>'], [CPKG, '<client-package>'], [COUPLE_PKG, '<couple-package>'],
]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TIME_KEYS = ['created_at', 'updated_at', 'booking_created_at'];

/** Every row sent to sessions.insert since the last reset, ids and times aside. */
function insertedRows() {
  const seen = new Map();
  const id = (v) => {
    if (FIXED.has(v)) return FIXED.get(v);
    if (!seen.has(v)) seen.set(v, `<id-${seen.size + 1}>`);
    return seen.get(v);
  };
  return fake.log
    .filter((l) => l.table === 'sessions' && (l.op === 'insert' || l.op === 'upsert'))
    .flatMap((l) => (Array.isArray(l.payload) ? l.payload : [l.payload]))
    .map((row) => JSON.parse(JSON.stringify(row, (k, v) => {
      if (TIME_KEYS.includes(k) && typeof v === 'string') return '<now>';
      if (typeof v === 'string' && UUID.test(v)) return id(v);
      return v;
    })));
}

const seed = (extra = {}) => fake.reset({
  ...journey.seedPeople(),
  psychologists: journey.seedPeople().psychologists.map((p) => ({ ...p, phone: '+919999999998' })),
  packages: [
    { id: PKG, psychologist_id: IDS.therapist, package_type: 'package_3', session_count: 3, price: 4000, name: '3 sessions', is_active: true },
    { id: COUPLE_PKG, psychologist_id: IDS.therapist, package_type: 'couple_package_3', session_count: 3, price: 6000, name: '3 couple sessions', is_active: true },
  ],
  ...extra,
});

const orderBody = (extra = {}) => ({
  psychologistId: IDS.therapist, amount: 1500, packageId: 'individual', sessionType: 'Individual Session',
  sessionMode: 'video', sessionPlace: 'online', clientName: 'Test Client', clientEmail: 'client@e2e.test',
  clientPhone: '+919999999999', scheduledDate: DATE, scheduledTime: TIME, ...extra,
});
const createOrder = (body = orderBody()) => request(app)
  .post('/api/payment/create-order').set('Authorization', `Bearer ${clientToken()}`).send(body);
const sendWebhook = (amount) => {
  const raw = JSON.stringify({
    entity: 'event', event: 'payment.captured',
    payload: { payment: { entity: { id: PAY, order_id: ORDER, amount, currency: 'INR', status: 'captured', method: 'upi' } } },
  });
  return request(app).post('/api/payment/webhook').set('Content-Type', 'application/json')
    .set('x-razorpay-event-id', 'evt_rows_1').set('x-razorpay-signature', journey.webhookSignature(raw)).send(raw);
};
const paymentSuccess = () => request(app).post('/api/payment/success')
  .send({ razorpay_order_id: ORDER, razorpay_payment_id: PAY, razorpay_signature: journey.checkoutSignature(ORDER, PAY) });

/** Calls an admin controller as Express would, as an operations user. */
async function callAdmin(handler, body) {
  const res = {
    statusCode: 200, body: null, headersSent: false, locals: {},
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; this.headersSent = true; return this; },
    set() { return this; },
    setHeader() {},
    on() {},
  };
  await handler({
    body, user: { id: IDS.ops, role: 'operations', email: 'ops@e2e.test' }, headers: {}, params: {}, query: {},
    method: 'POST', originalUrl: '/api/admin/test', path: '/test',
  }, res);
  await journey.settle();
  return res;
}

/** Each new session told to client and therapist, named by its own id: a wrong one is lost or sent twice (parallel AWS 7.1).
 * `retried`: the session's own work tries again what did not go, so staff get no task of it (7.3). */
const toldOf = (sessions, retried) => sessions.flatMap((s) => ['sendBookingConfirmation', 'sendSessionNotificationPsychologist']
  .map((name) => [name, { session: s.id, therapist: IDS.therapist, ...(retried && { retried }) }, String(s.scheduled_date).slice(0, 10)]));
const told = () => mockTold.map(([name, d]) => [name, d.event, String(d.date).slice(0, 10)]);
const sorted = (list) => [...list].sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
async function expectTold({ retried = true } = {}) {
  await journey.settle();
  const made = fake.rows('sessions').filter((s) => s.scheduled_date >= DATE);
  expect(made.length).toBeGreaterThan(0);
  expect(sorted(told())).toEqual(sorted(toldOf(made, retried)));
}

beforeEach(() => {
  mockTold.length = 0;
  seed();
  jest.clearAllMocks();
  mockRzp.orders.create.mockImplementation(async (opts) => ({ id: ORDER, amount: opts.amount, currency: 'INR', receipt: opts.receipt, status: 'created' }));
  ['log', 'warn', 'error', 'info'].forEach((m) => jest.spyOn(console, m).mockImplementation(() => {}));
});
afterEach(async () => {
  await journey.settle();
  jest.restoreAllMocks();
});

describe('paid online bookings', () => {
  it('webhook through the slot lock (createSessionFromSlotLock): individual', async () => {
    expect((await createOrder()).status).toBe(200);
    expect((await sendWebhook(150000)).status).toBe(200);
    expect(insertedRows()).toMatchSnapshot();
    await expectTold();
  });

  it('webhook through the slot lock: a package, booked for someone else', async () => {
    expect((await createOrder(orderBody({ packageId: PKG, amount: 4000, sessionType: 'Package Session', bookingFor: FOR }))).status).toBe(200);
    expect((await sendWebhook(400000)).status).toBe(200);
    expect(insertedRows()).toMatchSnapshot();
    await expectTold();
  });

  it('webhook with no slot lock (handleLegacyPaymentDirect)', async () => {
    expect((await createOrder(orderBody({ packageId: PKG, amount: 4000, sessionType: 'Package Session' }))).status).toBe(200);
    seed({ payments: fake.rows('payments') }); // a legacy order: no slot lock
    expect((await sendWebhook(400000)).status).toBe(200);
    expect(insertedRows()).toMatchSnapshot();
    await expectTold();
  });

  it('the success handler\'s own insert (handlePaymentSuccess), after the slot-lock insert fails', async () => {
    expect((await createOrder(orderBody({ bookingFor: FOR }))).status).toBe(200);
    fake.failNext('sessions', 'insert', { code: 'XX000', message: 'boom' });
    expect((await paymentSuccess()).status).toBe(200);
    expect(insertedRows()).toMatchSnapshot();
  });
  it('and it tells client and therapist itself, when the shared way stopped before it took the payment', async () => {
    expect((await createOrder()).status).toBe(200);
    jest.spyOn(require('../utils/therapistLock'), 'withTherapistLock').mockRejectedValueOnce(new Error('no lock'));
    expect((await paymentSuccess()).status).toBe(200);
    await expectTold();
  });

  it('the success handler\'s retry without session_mode / session_place (before 0033)', async () => {
    expect((await createOrder()).status).toBe(200);
    fake.failNext('sessions', 'insert', { code: 'XX000', message: 'boom' });
    fake.failNext('sessions', 'insert', { code: '42703', message: 'column "session_mode" of relation "sessions" does not exist' });
    expect((await paymentSuccess()).status).toBe(200);
    expect(insertedRows()).toMatchSnapshot();
  });

  it('the credit booking (bookSessionWithCredit)', async () => {
    seed({
      payments: [{
        id: '0e2e1213-0000-4000-8000-0000000000d1', transaction_id: 'TXN_ROWS_CREDIT', client_id: IDS.client, psychologist_id: IDS.therapist,
        status: 'pending', razorpay_payment_id: 'pay_rows_credit', session_id: null, amount: 1500, booking_for: FOR,
      }],
    });
    const res = await request(app).post('/api/clients/book-session-with-credit').set('Authorization', `Bearer ${clientToken()}`)
      .send({ psychologist_id: IDS.therapist, scheduled_date: DATE, scheduled_time: TIME, transaction_id: 'TXN_ROWS_CREDIT' });
    expect(res.status).toBe(200);
    expect(insertedRows()).toMatchSnapshot();
    await expectTold({ retried: false });
  });

  /* Story 5.8: one payment, one session. */
  const PAID = '0e2e1213-0000-4000-8000-0000000000d1';
  const credit = (more = {}, tables = {}) => {
    seed({ payments: [{ id: PAID, transaction_id: 'TXN_ROWS_CREDIT', client_id: IDS.client, psychologist_id: IDS.therapist, status: 'pending', razorpay_order_id: 'order_rows_credit', razorpay_payment_id: 'pay_rows_credit', session_id: null, amount: 1500, ...more }], ...tables });
    return () => request(app).post('/api/clients/book-session-with-credit').set('Authorization', `Bearer ${clientToken()}`)
      .send({ psychologist_id: IDS.therapist, scheduled_date: DATE, scheduled_time: TIME, transaction_id: 'TXN_ROWS_CREDIT' });
  };
  const used = (more) => ({ id: '0e2e1213-0000-4000-8000-0000000000d2', client_id: IDS.client, psychologist_id: IDS.therapist, payment_id: PAID, scheduled_date: '2031-01-02', scheduled_time: '09:00:00', status: 'booked', ...more });

  it.each(['booked', 'canceled'])('a payment that has its session, %s: 409 PAYMENT_USED, nothing booked', async (status) => {
    const res = await credit({}, { sessions: [used({ status })] })();
    expect([res.status, res.body.code]).toEqual([409, 'PAYMENT_USED']);
    expect(insertedRows()).toEqual([]);
  });
  it('a payment whose money goes back: 409 PAYMENT_REFUNDING, nothing booked', async () => {
    const res = await credit({}, { refund_requests: [{ id: '0e2e1213-0000-4000-8000-0000000000d3', payment_id: PAID, slot_taken: true, status: 'processing' }] })();
    expect([res.status, res.body.code]).toEqual([409, 'PAYMENT_REFUNDING']);
    expect(insertedRows()).toEqual([]);
  });
  it('the same booking asked for twice gets the same answer', async () => {
    const ask = credit();
    const first = await ask();
    Object.assign(fake.table('payments')[0], { status: 'pending', session_id: null }); // stopped before its payment
    const again = await ask();
    expect([first.status, again.status, again.body.data.sessionId]).toEqual([200, 200, first.body.data.sessionId]);
    expect(fake.rows('sessions')).toHaveLength(1);
  });
  it('a package: its purchase is recorded; when it cannot be, the payment waits for the job', async () => {
    const pack = { packages: [{ id: PKG, psychologist_id: IDS.therapist, package_type: 'package_3', session_count: 3, price: 1500 }], client_packages: [] };
    expect((await credit({ package_id: PKG }, pack)()).status).toBe(200);
    const [s] = fake.rows('sessions');
    expect([fake.rows('client_packages').map((c) => c.first_session_id), s.package_id, s.package_group_id, fake.rows('payments')[0].session_id]).toEqual([[s.id], PKG, fake.rows('client_packages')[0].id, s.id]);

    const ask = credit({ package_id: PKG }, pack);
    fake.failNext('client_packages', 'insert', { message: 'connection lost' });
    expect((await ask()).status).toBe(200);
    expect(fake.rows('payments')[0]).toMatchObject({ status: 'success', session_id: null });
  });
});

describe('a client books a remaining package session', () => {
  it('bookRemainingSession', async () => {
    seed({
      client_packages: [{ id: CPKG, client_id: IDS.client, package_id: PKG, psychologist_id: IDS.therapist, total_sessions: 3, remaining_sessions: 2, status: 'active', created_at: '2031-01-01T00:00:00Z' }],
      sessions: [{ id: '0e2e1213-0000-4000-8000-0000000000e1', client_id: IDS.client, psychologist_id: IDS.therapist, package_id: PKG, package_group_id: CPKG, status: 'completed', scheduled_date: '2031-02-01', scheduled_time: '10:00:00' }],
    });
    const res = await request(app).post('/api/clients/book-remaining-session').set('Authorization', `Bearer ${clientToken()}`)
      .send({ package_id: CPKG, scheduled_date: DATE, scheduled_time: TIME });
    expect(res.status).toBe(200);
    expect(insertedRows()).toMatchSnapshot();
    await expectTold();
  });
});

describe('staff bookings', () => {
  const manual = (extra = {}) => ({
    client_id: IDS.client, psychologist_id: IDS.therapist, session_type: 'individual', scheduled_date: DATE, scheduled_time: '11:00',
    amount: 1500, therapist_commission: '600', payment_received_date: '2031-03-01', payment_method: 'upi', notes: 'paid by upi', ...extra,
  });

  it('manual booking (createManualBooking): individual', async () => {
    const res = await callAdmin(admin.createManualBooking, manual());
    expect(res.statusCode).toBe(201);
    expect(insertedRows()).toMatchSnapshot();
    await expectTold({ retried: false });
  });

  it('manual booking: a catalogue package', async () => {
    const res = await callAdmin(admin.createManualBooking, manual({ session_type: 'package_3', amount: 4000 }));
    expect(res.statusCode).toBe(201);
    expect(insertedRows()).toMatchSnapshot();
    await expectTold({ retried: false });
  });

  it('record-only booking (createRecordOnlyBooking)', async () => {
    const res = await callAdmin(admin.createRecordOnlyBooking, manual({ status: 'completed', meet_link: 'https://meet.google.com/rec-ord-only', scheduled_date: '2026-11-02' }));
    expect(res.statusCode).toBeLessThan(300);
    expect(insertedRows()).toMatchSnapshot();
  });

  it('manual package booked upfront (createManualPackageBooking)', async () => {
    const res = await callAdmin(admin.createManualPackageBooking, {
      client_id: IDS.client, psychologist_id: IDS.therapist, session_type: 'couple_package_3', amount: 6000, therapist_commission: '900',
      payment_received_date: '2031-03-01', payment_method: 'cash', notes: 'three dates',
      schedules: [{ date: DATE, time: '11:00' }, { date: '2031-03-18', time: '11:00' }, { date: '2031-03-25', time: '11:00' }],
    });
    expect(res.statusCode).toBe(200);
    expect(insertedRows()).toMatchSnapshot();
    await expectTold({ retried: false });
  });

  it('record-only package (createRecordOnlyPackage)', async () => {
    const res = await callAdmin(admin.createRecordOnlyPackage, {
      client_id: IDS.client, psychologist_id: IDS.therapist, session_type: 'package', total_sessions: 3, total_amount: 4000,
      payment_method: 'cash', payment_received_date: '2026-10-01', notes: 'offline',
      records: [{ scheduled_date: '2026-10-02', scheduled_time: '10:00', status: 'completed' }, { scheduled_date: '2026-10-09', scheduled_time: '10:00', status: 'no_show' }],
    });
    expect(res.statusCode).toBe(200);
    expect(insertedRows()).toMatchSnapshot();
  });

  it('book next package session (bookPackageNextSession)', async () => {
    seed({
      client_packages: [{ id: CPKG, client_id: IDS.client, package_id: PKG, remaining_sessions: 2, status: 'active', created_at: '2031-01-01T00:00:00Z' }],
      sessions: [{ id: '0e2e1213-0000-4000-8000-0000000000e1', client_id: IDS.client, psychologist_id: IDS.therapist, package_id: PKG, package_group_id: CPKG, session_type: 'package', status: 'completed', scheduled_date: '2031-02-01', scheduled_time: '10:00:00' }],
    });
    const res = await callAdmin(admin.bookPackageNextSession, { client_id: IDS.client, package_id: PKG, package_group_id: CPKG, scheduled_date: DATE, scheduled_time: '11:00' });
    expect(res.statusCode).toBe(200);
    expect(insertedRows()).toMatchSnapshot();
    await expectTold();
  });
});

describe('insertSessionRow: what the one function owns', () => {
  const { insertSessionRow } = require('../services/sessionCreationService');
  const row = (extra = {}) => ({ client_id: IDS.client, psychologist_id: IDS.therapist, scheduled_date: DATE, scheduled_time: TIME, status: 'booked', price: 1, ...extra });
  const inserts = () => fake.log.filter((l) => l.table === 'sessions' && l.op === 'insert').map((l) => l.payload[0]);

  it('writes the row as given and answers { data, error: null, uniqueViolation: false }', async () => {
    const out = await insertSessionRow(row());
    expect(out.error).toBeNull();
    expect(out.uniqueViolation).toBe(false);
    expect(out.data).toMatchObject(row());
    expect(inserts()).toEqual([row({ booked_by: 'website' })]);
  });

  it('paidBy writes the payment\'s price over the row\'s, and booking_for when set (story 3.14)', async () => {
    await insertSessionRow(row(), { paidBy: { amount: 1500 } });
    expect(inserts()[0]).toEqual(row({ price: 1500, booked_by: 'website' }));
    await insertSessionRow(row({ scheduled_time: '15:00:00' }), { paidBy: { amount: 1770, tax_amount: 270, tax_mode: 'added', booking_for: FOR } });
    expect(inserts()[1]).toEqual(row({ scheduled_time: '15:00:00', price: 1500, booking_for: FOR, booked_by: 'website' }));
  });

  it('does not change the caller\'s row object', async () => {
    const mine = row({ session_mode: 'video' });
    fake.failNext('sessions', 'insert', { code: '42703', message: 'column "session_mode" of relation "sessions" does not exist' });
    await insertSessionRow(mine, { paidBy: { amount: 1500 } });
    expect(mine).toEqual(row({ session_mode: 'video' }));
  });

  it('before 0033: writes again without session_mode / session_place', async () => {
    fake.failNext('sessions', 'insert', { code: '42703', message: 'column "session_place" of relation "sessions" does not exist' });
    const out = await insertSessionRow(row({ session_mode: 'audio', session_place: 'in_person' }));
    expect(out.error).toBeNull();
    expect(inserts()).toEqual([row({ session_mode: 'audio', session_place: 'in_person', booked_by: 'website' }), row({ booked_by: 'website' })]);
  });

  it.each([['42703', 'column "booked_by" of relation "sessions" does not exist'], ['PGRST204', "Could not find the 'booked_by' column of 'sessions' in the schema cache"]])('before 0071 (%s): a paid booking is written without booked_by', async (code, message) => {
    fake.failNext('sessions', 'insert', { code, message });
    const out = await insertSessionRow(row(), { bookedBy: 'staff' });
    expect(out.error).toBeNull();
    expect(inserts()).toEqual([row({ booked_by: 'staff' }), row()]);
  });

  it('a 42703 for a row without those columns is returned, not retried', async () => {
    fake.failNext('sessions', 'insert', { code: '42703', message: 'column "x" does not exist' });
    const out = await insertSessionRow(row());
    expect(out).toEqual({ data: null, error: { code: '42703', message: 'column "x" does not exist' }, uniqueViolation: false });
    expect(inserts()).toHaveLength(1);
  });

  it.each([
    [{ code: '23505', message: 'x' }],
    [{ code: 'XX', message: 'duplicate key value violates unique constraint "sessions_slot"' }],
    [{ code: 'XX', message: 'x', hint: 'Unique slot' }],
  ])('marks a unique / duplicate violation (%p)', async (error) => {
    fake.failNext('sessions', 'insert', error);
    const out = await insertSessionRow(row());
    expect(out).toMatchObject({ data: null, uniqueViolation: true });
    expect(out.error).toEqual(error);
  });
});
