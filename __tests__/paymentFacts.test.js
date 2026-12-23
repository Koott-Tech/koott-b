/**
 * Story 5.8, criteria 11 and 12: why a payment failed, and Razorpay's fee and the way it was paid,
 * whichever notice of the payment comes first. Made-up people; Supabase in memory, Razorpay a stand-in.
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const mockRzp = { orders: { create: jest.fn(), fetchPayments: jest.fn() }, payments: { fetch: jest.fn(), refund: jest.fn() } };
jest.mock('razorpay', () => jest.fn(() => mockRzp));
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
const mockEmail = { sendSessionConfirmation: jest.fn(async () => ({})), sendEmail: jest.fn(async () => ({})) };
jest.mock('../utils/emailService', () => mockEmail);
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
const quiet = jest.spyOn(console, 'log').mockImplementation(() => {});
const app = journey.buildApp({ '/api/payment': require('../routes/payment') });
quiet.mockRestore();
const { supabaseAdmin } = require('../config/supabase');
const { recordRazorpayFee } = require('../utils/paymentChannel');

const DATE = journey.istDate(5);
const ORDER = 'order_FACTS000001';
const PAY = 'pay_FACTS000001';
const asClient = (r) => r.set('Authorization', `Bearer ${journey.tokenFor(IDS.user, 'client')}`);
const createOrder = () => asClient(request(app).post('/api/payment/create-order')).send({
  psychologistId: IDS.therapist, amount: 1500, packageId: 'individual', sessionType: 'Individual Session', clientName: 'Sara Test', clientEmail: 'sara@e2e.test', clientPhone: '+919999999999', scheduledDate: DATE, scheduledTime: '11:00:00',
});
const send = (event, entity) => {
  const raw = JSON.stringify({ event, payload: { payment: { entity } } });
  return request(app).post('/api/payment/webhook').set('Content-Type', 'application/json').set('x-razorpay-signature', journey.webhookSignature(raw)).send(raw);
};
const captured = (more = {}) => send('payment.captured', { id: PAY, order_id: ORDER, amount: 150000, currency: 'INR', status: 'captured', method: 'card', fee: 3540, tax: 540, ...more });
const browser = (more = {}) => asClient(request(app).post('/api/payment/success')).send({
  razorpay_order_id: ORDER, razorpay_payment_id: PAY, razorpay_signature: journey.checkoutSignature(ORDER, PAY), ...more,
});
const payment = () => fake.rows('payments')[0];
const status = async () => (await asClient(request(app).get(`/api/payment/booking-status/${ORDER}`))).body;

beforeEach(() => {
  jest.clearAllMocks();
  fake.reset({ ...journey.seedPeople(), payments: [], slot_locks: [], sessions: [],
    availability: [{ id: 'av1', psychologist_id: IDS.therapist, date: DATE, time_slots: ['11:00 AM'], is_available: true }] });
  mockRzp.orders.create.mockImplementation(async (o) => ({ id: ORDER, amount: o.amount, currency: 'INR', receipt: o.receipt, status: 'created' }));
  ['log', 'warn', 'error'].forEach((k) => jest.spyOn(console, k).mockImplementation(() => {}));
});
afterEach(async () => { await journey.settle(); jest.restoreAllMocks(); });

describe('criterion 11: why a payment failed', () => {
  const failed = { id: PAY, order_id: ORDER, amount: 150000, status: 'failed', method: 'card', error_code: 'BAD_REQUEST_ERROR', error_description: 'Payment processing failed', error_reason: 'payment_risk_check_failed', card: { last4: '0000' } };
  const fail = async () => {
    expect((await createOrder()).status).toBe(200);
    expect((await send('payment.failed', failed)).status).toBe(200);
    await supabaseAdmin.from('payments').update({ status: 'failed' }).eq('razorpay_order_id', ORDER);
  };
  it.each([['with a held time', false], ['without one', true]])('%s: failureReason, and nothing else of the answer', async (_n, noLock) => {
    await fail();
    if (noLock) await supabaseAdmin.from('slot_locks').delete().eq('order_id', ORDER);
    const body = await status();
    expect(Boolean(body.legacy)).toBe(noLock);
    expect(body.data).toMatchObject({ status: 'FAILED', failureReason: 'payment_risk_check_failed' });
    expect(JSON.stringify(body)).not.toMatch(/last4|BAD_REQUEST_ERROR|razorpay_response/);
  });
  it('a hold that ran out says it too; a payment that is still open does not', async () => {
    await createOrder();
    await send('payment.failed', failed);
    expect((await status()).data).toMatchObject({ status: 'SLOT_HELD', failureReason: null });
    await supabaseAdmin.from('slot_locks').update({ status: 'EXPIRED' }).eq('order_id', ORDER);
    expect((await status()).data).toMatchObject({ status: 'EXPIRED', failureReason: 'payment_risk_check_failed' });
  });
  it('a reason that is not a word is not passed on', async () => {
    await fail();
    await supabaseAdmin.from('payments').update({ razorpay_response: { error: { reason: { card: 'x' }, description: null } } }).eq('razorpay_order_id', ORDER);
    expect((await status()).data.failureReason).toBeNull();
  });
});

describe('criterion 12: card and ₹35.40, whichever notice comes first', () => {
  const steps = {
    'the browser, then the webhook': async () => { await browser(); await captured(); },
    'the webhook, then the browser': async () => { await captured(); await browser(); },
    'the webhook twice': async () => { await captured(); await captured(); },
    'all together': async () => { await Promise.all([browser(), captured(), captured(), browser()]); },
    'the browser, then a cleanup that asks Razorpay': async () => {
      await browser();
      mockRzp.orders.fetchPayments.mockResolvedValue({ items: [{ id: PAY, order_id: ORDER, amount: 150000, currency: 'INR', status: 'captured', method: 'card', fee: 3540 }] });
      await require('../utils/razorpayRecovery').recoverIfPaid(ORDER);
    },
  };
  it.each(Object.entries(steps))('%s', async (_n, go) => {
    await createOrder();
    await go();
    await journey.settle();
    expect(payment()).toMatchObject({ status: 'success', payment_method: 'card', gateway_fee: 35.4, payment_channel: 'razorpay' });
    expect(fake.rows('sessions')).toHaveLength(1);
    expect(mockEmail.sendSessionConfirmation).toHaveBeenCalledTimes(1);
  });
  it('an empty answer never replaces what is known, nor a fee staff typed', async () => {
    await createOrder();
    await captured();
    await captured({ fee: null, method: null });
    expect(payment()).toMatchObject({ payment_method: 'card', gateway_fee: 35.4 });
    await supabaseAdmin.from('payments').update({ gateway_fee: 20 }).eq('razorpay_order_id', ORDER);
    await captured();
    expect(payment().gateway_fee).toBe(20);
    await supabaseAdmin.from('payments').update({ gateway_fee: null, payment_method: null }).eq('razorpay_order_id', ORDER);
    await recordRazorpayFee(payment().id, { fee: 0 });
    expect(payment()).toMatchObject({ payment_method: null, gateway_fee: null });
  });
  it('the browser cannot say what the fee was', async () => {
    await createOrder();
    await browser({ payment: { entity: { fee: 1, method: 'cash' } }, method: 'cash' });
    await journey.settle();
    expect(payment().gateway_fee ?? null).toBeNull();
    expect(payment().payment_method ?? null).toBeNull();
    await captured();
    expect(payment()).toMatchObject({ payment_method: 'card', gateway_fee: 35.4 });
  });
});
