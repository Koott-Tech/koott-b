/**
 * Story 13.1 (R7): refunds end to end, through HTTP.
 *
 *   PUT  /api/clients/sessions/:id/cancel   the client cancels 24 h+ ahead → refund request, refunded automatically
 *   GET  /api/clients/refunds               the client sees it listed
 *   GET  /api/refunds                       Operations' queue
 *   POST /api/refunds/:id/refund            Operations approves (Razorpay refund)
 *   POST /api/payment/webhook               refund.processed / refund.failed, and a dashboard refund
 *
 * No network: Supabase is in memory, Razorpay's SDK is mocked, signatures use test-only secrets.
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const mockRzp = {
  orders: { create: jest.fn(), cancel: jest.fn(async () => ({})) },
  payments: { fetch: jest.fn(), refund: jest.fn(), fetchMultipleRefund: jest.fn() },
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

const path = require('path');

// Loading clientController's dependencies prints set-up notes (Google OAuth); keep the run quiet.
const quiet = jest.spyOn(console, 'log').mockImplementation(() => {});
const app = journey.buildApp({
  '/api/payment': require('../routes/payment'),
  // routes/clients.js → controllers/clientController.js, which Babel cannot parse (see requireWithoutBabel)
  '/api/clients': journey.requireWithoutBabel(path.join(__dirname, '../routes/clients.js'), require, [path.join(__dirname, '../controllers/clientController.js')]),
  '/api/refunds': require('../routes/refunds'),
});
quiet.mockRestore();
const asClient = (r) => r.set('Authorization', `Bearer ${journey.tokenFor(IDS.user, 'client')}`);
const asOps = (r) => r.set('Authorization', `Bearer ${journey.tokenFor(IDS.ops, 'operations')}`);

const SESSION = '0e2e0000-0000-4000-8000-0000000000c1';
const PAYMENT = '0e2e0000-0000-4000-8000-0000000000c2';
const REQUEST = '0e2e0000-0000-4000-8000-0000000000c3';
const RZP_PAY = 'pay_E2EREFUND001';

/** A paid, booked session `days` ahead, as the booking journey leaves it. */
/**
 * IST date and hour `hours` from now. A fractional `days` with a fixed 10:00 start landed in the
 * past between 10:00 and 12:00 IST (istDate(0.5) is still today then), so the "under 24 h" case
 * failed for two hours a day; `hours` puts the session exactly that far ahead.
 */
const istIn = (hours) => {
  const t = new Date(Date.now() + 330 * 60000 + hours * 3600000).toISOString();
  return { scheduled_date: t.slice(0, 10), scheduled_time: `${t.slice(11, 13)}:00:00` };
};
const seedPaidSession = ({ days = 5, hours = null, refundRequests = [], status = 'booked' } = {}) => fake.reset({
  ...journey.seedPeople(),
  sessions: [{
    id: SESSION, client_id: IDS.client, psychologist_id: IDS.therapist, payment_id: PAYMENT, status,
    ...(hours == null ? { scheduled_date: journey.istDate(days), scheduled_time: '10:00:00' } : istIn(hours)),
    price: 1500, session_type: 'Individual Session',
  }],
  payments: [{
    id: PAYMENT, session_id: SESSION, client_id: IDS.client, psychologist_id: IDS.therapist, amount: 1500, currency: 'INR',
    status: 'success', razorpay_order_id: 'order_E2EREFUND01', razorpay_payment_id: RZP_PAY,
  }],
  refund_requests: refundRequests,
});

const openRequest = (extra = {}) => ({
  id: REQUEST, session_id: SESSION, payment_id: PAYMENT, client_id: IDS.client, psychologist_id: IDS.therapist,
  razorpay_payment_id: RZP_PAY, currency: 'INR', amount_paid: 1500, amount_suggested: 1500, status: 'pending',
  source: 'staff', created_at: new Date().toISOString(), ...extra,
});

const capturedAtRazorpay = () => mockRzp.payments.fetch.mockResolvedValue({ id: RZP_PAY, status: 'captured', amount: 150000, amount_refunded: 0 });
const refundMade = (status = 'processed') => mockRzp.payments.refund.mockImplementation(async (_id, opts) => ({
  id: 'rfnd_E2E000001', status, amount: opts.amount, notes: opts.notes,
}));

const sendWebhook = (event) => {
  const raw = JSON.stringify(event);
  return request(app).post('/api/payment/webhook').set('Content-Type', 'application/json')
    .set('x-razorpay-signature', journey.webhookSignature(raw)).send(raw);
};

beforeEach(() => {
  jest.clearAllMocks();
  mockRzp.payments.fetchMultipleRefund.mockResolvedValue({ items: [] });
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(async () => {
  await journey.settle();
  jest.restoreAllMocks();
});

describe('client refund request: PUT /api/clients/sessions/:id/cancel', () => {
  it('24 h+ ahead: cancels, opens a refund request and refunds it through Razorpay at once', async () => {
    seedPaidSession({ days: 5 });
    capturedAtRazorpay();
    refundMade('processed');

    const res = await asClient(request(app).put(`/api/clients/sessions/${SESSION}/cancel`)).send({ reason: 'Test cancel' });

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ outcome: 'cancelled', refund: { status: 'sent', amount: 1500 }, sessionId: SESSION });
    expect(mockRzp.payments.refund).toHaveBeenCalledWith(RZP_PAY, expect.objectContaining({ amount: 150000, speed: 'normal' }));
    const [rr] = fake.rows('refund_requests');
    expect(rr).toMatchObject({ session_id: SESSION, source: 'client', status: 'refunded', razorpay_refund_id: 'rfnd_E2E000001', amount_refunded: 1500 });
    expect(fake.rows('payments')[0].status).toBe('refunded');
    expect(fake.rows('sessions')[0].status).toBe('refunded');

    const list = await asClient(request(app).get('/api/clients/refunds'));
    expect(list.status).toBe(200);
    expect(list.body.data.refunds).toEqual([expect.objectContaining({ id: rr.id, status: 'refunded', amount_refunded: 1500 })]);
  });

  it('when Razorpay refuses, the request is left for Operations and still listed for the client', async () => {
    seedPaidSession({ days: 5 });
    capturedAtRazorpay();
    mockRzp.payments.refund.mockRejectedValue({ statusCode: 400, error: { description: 'Refund failed (test)' } });

    const res = await asClient(request(app).put(`/api/clients/sessions/${SESSION}/cancel`)).send({});

    expect(res.status).toBe(200);
    expect(res.body.data.refund.status).toBe('with_team');
    expect(fake.rows('sessions')[0].status).toBe('canceled');
    const [rr] = fake.rows('refund_requests');
    expect(rr).toMatchObject({ status: 'failed', failure_reason: 'Refund failed (test)' });
    expect(fake.rows('payments')[0].status).toBe('success');

    const list = await asClient(request(app).get('/api/clients/refunds'));
    expect(list.body.data.refunds).toEqual([expect.objectContaining({ id: rr.id, status: 'failed' })]);
  });

  it('under 24 h ahead: nothing is cancelled or refunded (409 WITHIN_24H)', async () => {
    seedPaidSession({ hours: 12 });
    const res = await asClient(request(app).put(`/api/clients/sessions/${SESSION}/cancel`)).send({});
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('WITHIN_24H');
    expect(fake.rows('sessions')[0].status).toBe('booked');
    expect(fake.rows('refund_requests')).toHaveLength(0);
    expect(mockRzp.payments.refund).not.toHaveBeenCalled();
  });
});

it('what staff typed, and Razorpay\'s words, never go to the client', async () => {
  const fs = require('fs');
  const code = fs.readFileSync(require.resolve('../controllers/clientController'), 'utf8');
  const read = /const getClientRefunds = [\s\S]*?\.select\(`([\s\S]*?)`\)/.exec(code)[1];
  expect(read).toContain('amount_refunded');
  expect(read).not.toMatch(/reason|decision_note|decided_by|requested_by/);
});

describe('a cancelled session leaves "upcoming": GET /api/clients/sessions?status=upcoming', () => {
  const upcomingIds = async () => {
    const res = await asClient(request(app).get('/api/clients/sessions?status=upcoming'));
    expect(res.status).toBe(200);
    return res.body.data.sessions.map((x) => x.id);
  };

  it('refunded at once: listed before the cancel, gone after it', async () => {
    seedPaidSession({ days: 5 });
    capturedAtRazorpay();
    refundMade('processed');
    expect(await upcomingIds()).toContain(SESSION);

    await asClient(request(app).put(`/api/clients/sessions/${SESSION}/cancel`)).send({});
    expect(fake.rows('sessions')[0].status).toBe('refunded');
    expect(await upcomingIds()).not.toContain(SESSION);
  });

  it('refund left for Operations: the session says "canceled" and is gone too', async () => {
    seedPaidSession({ days: 5 });
    capturedAtRazorpay();
    mockRzp.payments.refund.mockRejectedValue({ statusCode: 400, error: { description: 'Refund failed (test)' } });
    expect(await upcomingIds()).toContain(SESSION);

    await asClient(request(app).put(`/api/clients/sessions/${SESSION}/cancel`)).send({});
    expect(fake.rows('sessions')[0].status).toBe('canceled');
    expect(await upcomingIds()).not.toContain(SESSION);

    const res = await asClient(request(app).get('/api/clients/sessions?status=cancelled'));
    expect(res.body.data.sessions.map((x) => x.id)).toContain(SESSION);
  });
});

describe('refund approve: POST /api/refunds/:id/refund (Operations)', () => {
  it('lists the open request and refunds it through Razorpay', async () => {
    seedPaidSession({ status: 'canceled', refundRequests: [openRequest()] });
    capturedAtRazorpay();
    refundMade('processed');

    const queue = await asOps(request(app).get('/api/refunds'));
    expect(queue.status).toBe(200);
    expect(queue.body.data.requests).toEqual([expect.objectContaining({ id: REQUEST, kind: 'refund', canRefund: true })]);

    const res = await asOps(request(app).post(`/api/refunds/${REQUEST}/refund`)).send({ amount: 1500, note: 'Approved (test)' });

    expect(res.status).toBe(200);
    expect(res.body.data.refund).toEqual({ id: 'rfnd_E2E000001', status: 'processed', amount: 1500 });
    const call = mockRzp.payments.refund.mock.calls[0];
    expect(call[0]).toBe(RZP_PAY);
    expect(call[1]).toMatchObject({ amount: 150000, notes: { refund_request_id: REQUEST, session_id: SESSION } });
    expect(fake.rows('refund_requests')[0]).toMatchObject({ status: 'refunded', decided_by: IDS.ops, decision_note: 'Approved (test)' });
    expect(fake.rows('payments')[0].status).toBe('refunded');
    expect(fake.rows('sessions')[0].status).toBe('refunded');
  });

  it('a client\'s cancellation request: approving cancels the session, then refunds', async () => {
    seedPaidSession({ hours: 12, refundRequests: [openRequest({ source: 'client_request' })] });
    capturedAtRazorpay();
    refundMade('pending');

    const res = await asOps(request(app).post(`/api/refunds/${REQUEST}/refund`)).send({});

    expect(res.status).toBe(200);
    expect(fake.rows('refund_requests')[0].status).toBe('processing'); // Razorpay has it; the webhook finishes it
    expect(fake.rows('sessions')[0].status).toBe('refunded');
  });

  it('never refunds twice: an already refunded request is 409', async () => {
    seedPaidSession({ status: 'refunded', refundRequests: [openRequest({ status: 'refunded' })] });
    const res = await asOps(request(app).post(`/api/refunds/${REQUEST}/refund`)).send({});
    expect(res.status).toBe(409);
    expect(mockRzp.payments.refund).not.toHaveBeenCalled();
  });

  it('refuses more than was paid (400)', async () => {
    seedPaidSession({ status: 'canceled', refundRequests: [openRequest()] });
    const res = await asOps(request(app).post(`/api/refunds/${REQUEST}/refund`)).send({ amount: 5000 });
    expect(res.status).toBe(400);
    expect(mockRzp.payments.refund).not.toHaveBeenCalled();
  });

  it('is closed to clients (403)', async () => {
    seedPaidSession({ status: 'canceled', refundRequests: [openRequest()] });
    const res = await asClient(request(app).post(`/api/refunds/${REQUEST}/refund`)).send({});
    expect(res.status).toBe(403);
    expect(mockRzp.payments.refund).not.toHaveBeenCalled();
  });
});

describe('refund webhook: POST /api/payment/webhook', () => {
  const refundEvent = (event, extra = {}) => ({
    event,
    payload: {
      refund: { entity: { id: 'rfnd_E2E000001', payment_id: RZP_PAY, amount: 150000, status: event.split('.')[1], notes: { refund_request_id: REQUEST }, ...extra } },
      payment: { entity: { id: RZP_PAY, order_id: 'order_E2EREFUND01', amount: 150000, amount_refunded: 150000 } },
    },
  });

  it('refund.processed finishes a request that was processing', async () => {
    seedPaidSession({ status: 'refunded', refundRequests: [openRequest({ status: 'processing', razorpay_refund_id: 'rfnd_E2E000001' })] });
    const res = await sendWebhook(refundEvent('refund.processed'));
    expect(res.status).toBe(200);
    expect(fake.rows('refund_requests')[0]).toMatchObject({ status: 'refunded', razorpay_status: 'processed', amount_refunded: 1500 });
  });

  it('refund.failed marks the request failed so Operations can try again', async () => {
    seedPaidSession({ status: 'refunded', refundRequests: [openRequest({ status: 'processing', razorpay_refund_id: 'rfnd_E2E000001' })] });
    const res = await sendWebhook(refundEvent('refund.failed'));
    expect(res.status).toBe(200);
    expect(fake.rows('refund_requests')[0]).toMatchObject({ status: 'failed', razorpay_status: 'failed' });
  });

  it('refund.created matched by the request id in its notes moves a pending request to processing', async () => {
    seedPaidSession({ status: 'canceled', refundRequests: [openRequest()] });
    const res = await sendWebhook(refundEvent('refund.created'));
    expect(res.status).toBe(200);
    expect(fake.rows('refund_requests')[0]).toMatchObject({ status: 'processing', razorpay_refund_id: 'rfnd_E2E000001' });
  });

  it('a full refund made in the Razorpay dashboard (no request) marks the payment and session refunded', async () => {
    seedPaidSession({ status: 'canceled' });
    const res = await sendWebhook(refundEvent('refund.processed', { notes: {} }));
    expect(res.status).toBe(200);
    expect(fake.rows('payments')[0].status).toBe('refunded');
    expect(fake.rows('sessions')[0].status).toBe('refunded');
  });

  it('an unsigned refund webhook changes nothing (401)', async () => {
    seedPaidSession({ status: 'refunded', refundRequests: [openRequest({ status: 'processing', razorpay_refund_id: 'rfnd_E2E000001' })] });
    const raw = JSON.stringify(refundEvent('refund.processed'));
    const res = await request(app).post('/api/payment/webhook').set('Content-Type', 'application/json')
      .set('x-razorpay-signature', journey.webhookSignature(raw, 'not-the-webhook-secret')).send(raw);
    expect(res.status).toBe(401);
    expect(fake.rows('refund_requests')[0].status).toBe('processing');
  });
});
