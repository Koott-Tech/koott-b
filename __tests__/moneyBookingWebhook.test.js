/**
 * Story 13.1 (R7): the client booking journey through HTTP, as the browser and Razorpay drive it.
 *
 *   POST /api/payment/create-order          the client's checkout (Razorpay order, slot held, payment pending)
 *   POST /api/payment/webhook               Razorpay's payment.captured → session created
 *   GET  /api/payment/booking-status/:id    what the "You're booked" page polls
 *
 * The webhook goes through the real raw-body HMAC check (AD-23: this guards the Express 5
 * upgrade): the signature is computed here over the exact bytes sent, with a test-only
 * secret, and a body that only matches after re-serialising must still verify.
 * No network: Supabase is in memory (support/fakeSupabase.cjs), Razorpay's SDK is mocked.
 */
const fs = require('fs');
const path = require('path');

jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const mockRzp = {
  orders: { create: jest.fn(), cancel: jest.fn(async () => ({})) },
  payments: { fetch: jest.fn(), refund: jest.fn(), fetchMultipleRefund: jest.fn(async () => ({ items: [] })) },
};
jest.mock('razorpay', () => jest.fn(() => mockRzp));
jest.mock('../utils/sessionSlots', () => ({
  ...jest.requireActual('../utils/sessionSlots'),
  // Working-hours grid is not what these tests are about: every start is bookable.
  checkSlotBookable: jest.fn(async () => ({ ok: true })),
}));
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/emailService', () => stub());
jest.mock('../utils/interaktService', () => stub());
jest.mock('../utils/meetLinkService', () => stub());
jest.mock('../utils/userInteractionLogger', () => stub());
jest.mock('../services/sessionReminderService', () => stub());
jest.mock('../services/receiptService', () => stub());
jest.mock('../analytics/analytics.service', () => stub());
jest.mock('../utils/leads', () => stub());
jest.mock('../utils/auditLogger', () => stub());

const journey = require('./support/journeyApp.cjs');

journey.setTestEnv();

const request = require('supertest');
const fake = require('./support/fakeSupabase.cjs');
const { IDS } = journey;

const app = journey.buildApp({ '/api/payment': require('../routes/payment') });
const clientToken = () => journey.tokenFor(IDS.user, 'client');

const DATE = journey.istDate(5);
const TIME = '10:00:00';
const ORDER = 'order_E2EJOURNEY01';
const PAY = 'pay_E2EJOURNEY01';

const orderBody = (extra = {}) => ({
  psychologistId: IDS.therapist,
  amount: 1500,
  packageId: 'individual',
  sessionType: 'Individual Session',
  sessionMode: 'video',
  sessionPlace: 'online',
  clientName: 'Test Client',
  clientEmail: 'client@e2e.test',
  clientPhone: '+919999999999',
  scheduledDate: DATE,
  scheduledTime: TIME,
  ...extra,
});

const capturedEvent = (amount = 150000, paymentId = PAY) => ({
  entity: 'event',
  event: 'payment.captured',
  payload: { payment: { entity: { id: paymentId, order_id: ORDER, amount, currency: 'INR', status: 'captured', method: 'upi', fee: 3540, tax: 540 } } },
});

/** Send a webhook exactly as Razorpay does: raw JSON bytes + signature over those bytes. */
const sendWebhook = (raw, { signature = journey.webhookSignature(raw), eventId = 'evt_e2e_1' } = {}) => {
  const r = request(app).post('/api/payment/webhook').set('Content-Type', 'application/json').set('x-razorpay-event-id', eventId);
  if (signature !== null) r.set('x-razorpay-signature', signature);
  return r.send(raw);
};

const createOrder = (body = orderBody()) => request(app)
  .post('/api/payment/create-order').set('Authorization', `Bearer ${clientToken()}`).send(body);

beforeEach(() => {
  fake.reset(journey.seedPeople());
  jest.clearAllMocks();
  mockRzp.orders.create.mockImplementation(async (opts) => ({ id: ORDER, amount: opts.amount, currency: 'INR', receipt: opts.receipt, status: 'created' }));
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(async () => {
  await journey.settle(); // after-booking work (Meet link, emails) is fire-and-forget
  jest.restoreAllMocks();
});

describe('server.js reads the notice as buildApp does (middleware/bodyLimits.js)', () => {
  it('mounts the limits, then the reader, then the payment routes', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    expect(src).toMatch(/app\.use\(requestSizeLimiter\)[\s\S]*app\.use\(readBody\)[\s\S]*app\.use\('\/api\/payment', paymentRoutes\)/);
  });
});

describe('POST /api/payment/create-order', () => {
  it('creates a Razorpay order at the server-side price, holds the slot and records a pending payment', async () => {
    const res = await createOrder();

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toMatchObject({
      orderId: ORDER, amount: 1500, amountInPaise: 150000, currency: 'INR', keyId: journey.TEST_ENV.RAZORPAY_TEST_KEY_ID,
    });
    expect(res.body.data.slotHeldUntil).toEqual(expect.any(String));

    expect(mockRzp.orders.create).toHaveBeenCalledTimes(1);
    const opts = mockRzp.orders.create.mock.calls[0][0];
    expect(opts).toMatchObject({ amount: 150000, currency: 'INR', payment_capture: 1 });
    expect(opts.notes).toMatchObject({ psychologistId: IDS.therapist, clientId: IDS.client, scheduledDate: DATE, scheduledTime: TIME, sessionMode: 'video' });

    const [lock] = fake.rows('slot_locks');
    expect(lock).toMatchObject({ order_id: ORDER, status: 'SLOT_HELD', client_id: IDS.client, psychologist_id: IDS.therapist });
    const [payment] = fake.rows('payments');
    expect(payment).toMatchObject({ razorpay_order_id: ORDER, status: 'pending', amount: 1500, client_id: IDS.client, session_id: null });
  });

  it('refuses without a login', async () => {
    const res = await request(app).post('/api/payment/create-order').send(orderBody());
    expect(res.status).toBe(401);
    expect(mockRzp.orders.create).not.toHaveBeenCalled();
  });

  it('refuses an amount that is not the therapist\'s price (no order, no hold)', async () => {
    const res = await createOrder(orderBody({ amount: 1 }));
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('PRICE_MISMATCH');
    expect(mockRzp.orders.create).not.toHaveBeenCalled();
    expect(fake.rows('slot_locks')).toHaveLength(0);
  });

  it('refuses a time another client is already paying for', async () => {
    fake.reset({
      ...journey.seedPeople(),
      slot_locks: [{
        id: 'lock-other', psychologist_id: IDS.therapist, client_id: 'someone-else', scheduled_date: DATE, scheduled_time: TIME,
        order_id: 'order_OTHER0000001', status: 'SLOT_HELD', slot_expires_at: new Date(Date.now() + 600000).toISOString(),
      }],
    });
    const res = await createOrder();
    expect(res.status).toBe(409);
    expect(res.body.conflict).toBe(true);
    expect(mockRzp.orders.cancel).toHaveBeenCalledWith(ORDER);
    expect(fake.rows('payments')).toHaveLength(0);
  });
});

describe('create-order → payment.captured webhook → session created', () => {
  it('books from a notice of 5 MB, the largest koott-b takes (story 5.9)', async () => {
    expect((await createOrder()).status).toBe(200);
    const event = capturedEvent();
    event.payload.payment.entity.notes = { filler: '' };
    event.payload.payment.entity.notes.filler = 'x'.repeat(5 * 1024 * 1024 - Buffer.byteLength(JSON.stringify(event)));
    const raw = JSON.stringify(event);
    expect(Buffer.byteLength(raw)).toBe(5 * 1024 * 1024);
    const hook = await sendWebhook(raw);
    expect(hook.body).toMatchObject({ success: true, message: 'Payment processed and session created' });
    expect(fake.rows('sessions')).toHaveLength(1);
  });

  it('books the session once Razorpay confirms the payment, and the status page sees it', async () => {
    expect((await createOrder()).status).toBe(200);

    const raw = JSON.stringify(capturedEvent());
    const hook = await sendWebhook(raw);

    expect(hook.status).toBe(200);
    expect(hook.body).toMatchObject({ success: true, message: 'Payment processed and session created' });
    const sessions = fake.rows('sessions');
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      id: hook.body.sessionId, client_id: IDS.client, psychologist_id: IDS.therapist,
      scheduled_date: DATE, scheduled_time: TIME, status: 'booked', price: 1500, source: 'website',
    });
    const [payment] = fake.rows('payments');
    expect(payment).toMatchObject({ status: 'success', razorpay_payment_id: PAY, session_id: hook.body.sessionId, payment_method: 'upi' });
    expect(sessions[0].payment_id).toBe(payment.id);
    expect(fake.rows('slot_locks')[0].status).toBe('SESSION_CREATED');

    const status = await request(app).get(`/api/payment/booking-status/${ORDER}`);
    expect(status.status).toBe(200);
    expect(status.body.data.session).toMatchObject({ id: hook.body.sessionId });
    expect(status.body.data.payment).toMatchObject({ status: 'success' });
  });

  it('verifies the signature over the raw bytes, not a re-serialised body', async () => {
    await createOrder();
    // Pretty-printed: JSON.stringify(req.body) would differ from these bytes.
    const raw = JSON.stringify(capturedEvent(), null, 2);
    const hook = await sendWebhook(raw);
    expect(hook.status).toBe(200);
    expect(fake.rows('sessions')).toHaveLength(1);
  });

  it('is idempotent: the same webhook delivered twice books one session', async () => {
    await createOrder();
    const raw = JSON.stringify(capturedEvent());
    const first = await sendWebhook(raw);
    const second = await sendWebhook(raw, { eventId: 'evt_e2e_retry' });
    expect(second.status).toBe(200);
    expect(second.body.sessionId).toBe(first.body.sessionId);
    expect(fake.rows('sessions')).toHaveLength(1);
  });

  it('rejects a bad signature (401) and books nothing', async () => {
    await createOrder();
    const raw = JSON.stringify(capturedEvent());
    const hook = await sendWebhook(raw, { signature: journey.webhookSignature(raw, 'not-the-webhook-secret') });
    expect(hook.status).toBe(401);
    expect(fake.rows('sessions')).toHaveLength(0);
    expect(fake.rows('payments')[0].status).toBe('pending');
  });

  it('rejects a body changed after signing (401)', async () => {
    await createOrder();
    const signed = JSON.stringify(capturedEvent());
    const tampered = JSON.stringify(capturedEvent(100));
    const hook = await sendWebhook(tampered, { signature: journey.webhookSignature(signed) });
    expect(hook.status).toBe(401);
    expect(fake.rows('sessions')).toHaveLength(0);
  });

  it('rejects a webhook with no signature (400)', async () => {
    const hook = await sendWebhook(JSON.stringify(capturedEvent()), { signature: null });
    expect(hook.status).toBe(400);
  });
});
