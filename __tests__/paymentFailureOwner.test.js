/**
 * Story 12.2, requirement 3 (R12; SB-22's remainder): the payment-failure report is the payer's.
 *
 * POST /api/payment/failure { razorpay_order_id, error } (koott-f checkoutApi.reportFailure,
 * from signed-in booking screens, with the session cookie):
 *   - no login: 401, nothing written;
 *   - an order that is someone else's (another client's, or a staff member who is not its
 *     payer): 404 "Payment record not found", exactly as an unknown order, nothing written;
 *   - the payer: as before (the attempt recorded, the payment stays pending, the slot stays
 *     held, a retry on the same order still books), except that razorpay_response keeps only
 *     Razorpay's failure fields (code, description, source, step, reason, metadata.order_id,
 *     metadata.payment_id) and the order id koott-f sends, each string capped.
 *
 * Written first: on the code before the fix (4d5d8b1) a stranger without a login recorded an
 * attempt on anyone's pending order, and the whole body (any size, any field) was stored.
 * No network: Supabase is in memory.
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const mockRzp = {
  orders: { create: jest.fn(), cancel: jest.fn(async () => ({})) },
  payments: { fetch: jest.fn(), refund: jest.fn(), fetchMultipleRefund: jest.fn(async () => ({ items: [] })) },
};
jest.mock('razorpay', () => jest.fn(() => mockRzp));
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
const { FAILURE_TEXT_MAX } = require('../controllers/paymentController');

const app = journey.buildApp({ '/api/payment': require('../routes/payment') });

const DATE = journey.istDate(6);
const TIME = '11:00:00';
const ORDER = 'order_E2E122FAIL01';
const PAY = 'pay_E2E122FAIL01';
const OTHER_USER = '0e2e1223-0000-4000-8000-0000000000b1';
const OTHER_CLIENT = '0e2e1223-0000-4000-8000-0000000000b2';

const seed = () => {
  const people = journey.seedPeople();
  people.users.push({ id: OTHER_USER, email: 'other@e2e.test', role: 'client', is_active: true });
  people.clients.push({ id: OTHER_CLIENT, user_id: OTHER_USER, first_name: 'Other', last_name: 'Client' });
  fake.reset({
    ...people,
    payments: [{
      id: '0e2e1223-0000-4000-8000-0000000000a1', transaction_id: 'TXN_E2E_122', razorpay_order_id: ORDER, status: 'pending',
      amount: 1500, client_id: IDS.client, psychologist_id: IDS.therapist, package_id: null, session_id: null,
      session_type: 'Individual Session', razorpay_response: null,
      razorpay_params: { orderId: ORDER, amount: 150000, notes: { scheduledDate: DATE, scheduledTime: TIME, psychologistId: IDS.therapist, clientId: IDS.client } },
    }],
    slot_locks: [{
      id: '0e2e1223-0000-4000-8000-0000000000c1', order_id: ORDER, psychologist_id: IDS.therapist, client_id: IDS.client,
      scheduled_date: DATE, scheduled_time: TIME, status: 'SLOT_HELD', slot_expires_at: new Date(Date.now() + 10 * 60000).toISOString(),
    }],
  });
};

/** What koott-f sends today: { razorpay_order_id, error: <Razorpay's payment.failed error> }. */
const attempt = (paymentId = 'pay_E2E122ATTEMPT1', extra = {}) => ({
  razorpay_order_id: ORDER,
  error: {
    code: 'BAD_REQUEST_ERROR', description: 'Payment declined (test)', source: 'bank', step: 'payment_authorization', reason: 'payment_failed',
    metadata: { order_id: ORDER, payment_id: paymentId },
  },
  ...extra,
});
const as = (userId, role) => `Bearer ${journey.tokenFor(userId, role)}`;
const report = (body, auth) => {
  const r = request(app).post('/api/payment/failure');
  return (auth ? r.set('Authorization', auth) : r).send(body);
};

const nothingWritten = () => {
  const [payment] = fake.rows('payments');
  expect(payment).toMatchObject({ status: 'pending', razorpay_response: null });
  expect(fake.log.some((l) => l.table === 'payments' && l.op === 'update')).toBe(false);
  expect(fake.rows('slot_locks')[0].status).toBe('SLOT_HELD');
};

beforeEach(() => {
  seed();
  jest.clearAllMocks();
  ['log', 'warn', 'error', 'info'].forEach((m) => jest.spyOn(console, m).mockImplementation(() => {}));
});
afterEach(async () => {
  await journey.settle();
  jest.restoreAllMocks();
});

describe('who may report a failed attempt', () => {
  it('no login: 401, nothing written', async () => {
    const res = await report(attempt());
    expect(res.status).toBe(401);
    nothingWritten();
  });

  it('another client: 404 as an unknown order, nothing written', async () => {
    const res = await report(attempt(), as(OTHER_USER, 'client'));
    expect(res.status).toBe(404);
    const unknown = await report({ ...attempt(), razorpay_order_id: 'order_E2E122NOSUCH' }, as(IDS.user, 'client'));
    expect(unknown.status).toBe(404);
    expect(res.body).toEqual(unknown.body);
    nothingWritten();
  });

  it('a staff member is not the payer: 404, nothing written', async () => {
    const res = await report(attempt(), as(IDS.ops, 'operations'));
    expect(res.status).toBe(404);
    nothingWritten();
  });
});

describe('the payer\'s own report behaves as before', () => {
  it('the attempt is recorded; the payment stays pending; the slot stays held', async () => {
    const res = await report(attempt(), as(IDS.user, 'client'));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      success: false, message: 'Payment declined (test)',
      data: { transactionId: 'TXN_E2E_122', orderId: ORDER, errorCode: 'BAD_REQUEST_ERROR', errorReason: 'payment_failed', isRiskCheckFailure: false },
    });
    const [payment] = fake.rows('payments');
    expect(payment.status).toBe('pending');
    expect(payment.razorpay_response).toEqual(attempt());
    expect(fake.rows('slot_locks')[0].status).toBe('SLOT_HELD');
    expect(fake.rows('sessions')).toHaveLength(0);
  });

  it('the same attempt twice is a duplicate; a retry on the same order still books', async () => {
    await report(attempt(), as(IDS.user, 'client'));
    const again = await report(attempt(), as(IDS.user, 'client'));
    expect(again.body).toMatchObject({ success: true, duplicate: true });
    const paid = await request(app).post('/api/payment/success')
      .send({ razorpay_order_id: ORDER, razorpay_payment_id: PAY, razorpay_signature: journey.checkoutSignature(ORDER, PAY) });
    expect(paid.status).toBe(200);
    expect(fake.rows('sessions')).toHaveLength(1);
  });
});

describe('only the failure fields are stored, each capped', () => {
  it('anything else in the body or the error is dropped', async () => {
    const body = attempt('pay_E2E122ATTEMPT2', {
      notes: 'x'.repeat(100000), card: { number: '4111 1111 1111 1111' }, clientEmail: 'client@e2e.test',
    });
    body.error.metadata.extra = 'not stored';
    body.error.field = 'not stored';
    body.error.raw = { deep: { deeper: 'not stored' } };
    const res = await report(body, as(IDS.user, 'client'));
    expect(res.status).toBe(200);
    expect(fake.rows('payments')[0].razorpay_response).toEqual(attempt('pay_E2E122ATTEMPT2'));
  });

  it('long strings are cut to the cap; non-strings are left out', async () => {
    const long = 'd'.repeat(FAILURE_TEXT_MAX + 500);
    const body = attempt('pay_E2E122ATTEMPT3');
    body.error.description = long;
    body.error.reason = { not: 'a string' };
    body.error.code = 12345;
    const res = await report(body, as(IDS.user, 'client'));
    expect(res.status).toBe(200);
    const stored = fake.rows('payments')[0].razorpay_response;
    expect(stored.error.description).toBe('d'.repeat(FAILURE_TEXT_MAX));
    expect(stored.error).not.toHaveProperty('reason');
    expect(stored.error).not.toHaveProperty('code');
    expect(JSON.stringify(stored).length).toBeLessThan(FAILURE_TEXT_MAX * 3);
  });

  it('the cap is a few hundred characters', () => {
    expect(FAILURE_TEXT_MAX).toBe(500);
  });
});
