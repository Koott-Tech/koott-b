/**
 * Story 13.1 (R7): what happens after Razorpay Checkout closes, through HTTP.
 *
 *   POST /api/payment/success    the browser's verify call: checkout signature checked, booking confirmed
 *   POST /api/payment/failure    the browser reports a failed attempt: order stays open for a retry
 *   POST /api/payment/webhook    payment.failed (same rule), and a captured amount that does not match
 *
 * Signatures are computed here with test-only secrets. No network: Supabase is in memory,
 * Razorpay's SDK is mocked.
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const mockRzp = {
  orders: { create: jest.fn(), cancel: jest.fn(async () => ({})) },
  payments: { fetch: jest.fn(), refund: jest.fn(), fetchMultipleRefund: jest.fn(async () => ({ items: [] })) },
};
jest.mock('razorpay', () => jest.fn(() => mockRzp));
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/emailService', () => stub());
jest.mock('../utils/whatsapp', () => stub());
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

const DATE = journey.istDate(6);
const TIME = '11:00:00';
const ORDER = 'order_E2EOUTCOME01';
const PAY = 'pay_E2EOUTCOME01';

/** The state create-order leaves behind: a pending payment and a live hold. */
const seedPending = (lock = {}) => fake.reset({
  ...journey.seedPeople(),
  payments: [{
    id: '0e2e0000-0000-4000-8000-0000000000a1', transaction_id: 'TXN_E2E_1', razorpay_order_id: ORDER, status: 'pending',
    amount: 1500, client_id: IDS.client, psychologist_id: IDS.therapist, package_id: null, session_id: null,
    session_type: 'Individual Session', razorpay_response: null,
    razorpay_params: { orderId: ORDER, amount: 150000, notes: { scheduledDate: DATE, scheduledTime: TIME, psychologistId: IDS.therapist, clientId: IDS.client } },
  }],
  slot_locks: [{
    id: '0e2e0000-0000-4000-8000-0000000000b1', order_id: ORDER, psychologist_id: IDS.therapist, client_id: IDS.client,
    scheduled_date: DATE, scheduled_time: TIME, status: 'SLOT_HELD', slot_expires_at: new Date(Date.now() + 10 * 60000).toISOString(),
    ...lock,
  }],
});

const success = (body) => request(app).post('/api/payment/success').send(body);
const sendWebhook = (event) => {
  const raw = JSON.stringify(event);
  return request(app).post('/api/payment/webhook').set('Content-Type', 'application/json')
    .set('x-razorpay-signature', journey.webhookSignature(raw)).send(raw);
};

beforeEach(() => {
  seedPending();
  jest.clearAllMocks();
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(async () => {
  await journey.settle();
  jest.restoreAllMocks();
});

describe('payment success: POST /api/payment/success', () => {
  const valid = () => ({ razorpay_order_id: ORDER, razorpay_payment_id: PAY, razorpay_signature: journey.checkoutSignature(ORDER, PAY) });

  it('confirms the booking for a correctly signed checkout response', async () => {
    const res = await success(valid());

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, message: 'Payment verified and booking confirmed' });
    expect(res.body.data).toMatchObject({ transactionId: 'TXN_E2E_1', razorpayPaymentId: PAY, amount: 1500 });
    const sessions = fake.rows('sessions');
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({ id: res.body.data.sessionId, status: 'booked', scheduled_date: DATE, scheduled_time: TIME });
    expect(fake.rows('payments')[0]).toMatchObject({ status: 'success', razorpay_payment_id: PAY, session_id: res.body.data.sessionId });
    expect(fake.rows('slot_locks')[0].status).toBe('SESSION_CREATED');
  });

  it('agrees with a webhook that got there first: one session, "already processed"', async () => {
    const first = await success(valid());
    const again = await success(valid());
    expect(again.status).toBe(200);
    expect(again.body.message).toBe('Payment already processed');
    expect(again.body.sessionId).toBe(first.body.data.sessionId);
    expect(fake.rows('sessions')).toHaveLength(1);
  });

  it('rejects a forged signature (400) and books nothing', async () => {
    const res = await success({ ...valid(), razorpay_signature: journey.checkoutSignature(ORDER, PAY, 'wrong-secret') });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Invalid payment signature');
    expect(fake.rows('sessions')).toHaveLength(0);
    expect(fake.rows('payments')[0].status).toBe('pending');
  });

  it('rejects a response missing the signature (400)', async () => {
    const { razorpay_signature, ...rest } = valid();
    const res = await success(rest);
    expect(res.status).toBe(400);
    expect(fake.rows('sessions')).toHaveLength(0);
  });

  it('answers 404 for an order it never created', async () => {
    const other = 'order_E2EUNKNOWN01';
    const res = await success({ razorpay_order_id: other, razorpay_payment_id: PAY, razorpay_signature: journey.checkoutSignature(other, PAY) });
    expect(res.status).toBe(404);
  });
});

describe('payment failure', () => {
  const failedAttempt = (paymentId) => ({
    razorpay_order_id: ORDER,
    error: { code: 'BAD_REQUEST_ERROR', description: 'Payment declined (test)', reason: 'payment_failed', metadata: { payment_id: paymentId, order_id: ORDER } },
  });

  // The payer, signed in (story 12.2: the route needs a login and the payer's own order).
  const reportFailure = (body) => request(app).post('/api/payment/failure')
    .set('Authorization', `Bearer ${journey.tokenFor(IDS.user, 'client')}`).send(body);

  it('POST /api/payment/failure records the attempt; the payment stays pending and the slot stays held', async () => {
    const res = await reportFailure(failedAttempt('pay_E2EFAILED01'));
    expect(res.status).toBe(200);
    const [payment] = fake.rows('payments');
    expect(payment.status).toBe('pending');
    expect(payment.razorpay_response).toEqual(failedAttempt('pay_E2EFAILED01'));
    expect(fake.rows('slot_locks')[0].status).toBe('SLOT_HELD');
    expect(fake.rows('sessions')).toHaveLength(0);
  });

  it('webhook payment.failed records the attempt and leaves the order open for a retry', async () => {
    const res = await sendWebhook({
      event: 'payment.failed',
      payload: { payment: { entity: { id: 'pay_E2EFAILED02', order_id: ORDER, amount: 150000, status: 'failed', error_code: 'BAD_REQUEST_ERROR', error_description: 'Card declined (test)', error_reason: 'payment_failed' } } },
    });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const [payment] = fake.rows('payments');
    expect(payment.status).toBe('pending');
    expect(payment.razorpay_response.error).toMatchObject({ description: 'Card declined (test)', metadata: { payment_id: 'pay_E2EFAILED02', order_id: ORDER } });
    expect(fake.rows('slot_locks')[0].status).toBe('SLOT_HELD');
    expect(fake.rows('sessions')).toHaveLength(0);
  });

  it('a retry on the same order after a failed attempt still books', async () => {
    await reportFailure(failedAttempt('pay_E2EFAILED03'));
    const res = await success({ razorpay_order_id: ORDER, razorpay_payment_id: PAY, razorpay_signature: journey.checkoutSignature(ORDER, PAY) });
    expect(res.status).toBe(200);
    expect(fake.rows('sessions')).toHaveLength(1);
  });

  it('webhook payment.captured for the wrong amount books nothing, fails the hold and leaves it to Finance (200: no repeat helps)', async () => {
    const res = await sendWebhook({
      event: 'payment.captured',
      payload: { payment: { entity: { id: PAY, order_id: ORDER, amount: 100, currency: 'INR', status: 'captured' } } },
    });
    expect(res.status).toBe(200);
    expect(fake.rows('tasks')).toMatchObject([{ auto_key: `paid-nothing:${fake.rows('payments')[0].id}` }]);
    expect(fake.rows('sessions')).toHaveLength(0);
    expect(fake.rows('slot_locks')[0].status).toBe('FAILED');
    expect(fake.rows('payments')[0]).toMatchObject({ status: 'success', session_id: null, razorpay_payment_id: PAY });
  });
});
