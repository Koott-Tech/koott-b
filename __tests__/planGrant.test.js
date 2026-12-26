/**
 * Story 8.2, requirement 5 (R8; UJ-4 step 3; AD-15, AD-16; INV-6): a confirmed payment grants the
 * plan once.
 *
 * Both success paths — the browser's confirm (POST /api/payment/success, handlePaymentSuccess) and
 * the Razorpay webhook (payment.captured) — once or several times, in any order or at the same
 * moment, leave exactly one client_packages row for the payment: the client, plan_id, no
 * therapist, no catalogue package, session_count and remaining_sessions from the plan, the price
 * paid, purchased_at, expires_at = payment time + validity_days. No sessions row. The payment is
 * marked success; its receipt row is made once; a later change or retirement of the plan changes
 * nothing already bought; the completion event (analytics outbox) says item kind `plan`.
 *
 * Written first: on the code before 8.2 a plan payment (no slot lock, no therapist) fell into the
 * legacy direct path, which tried to write a session and granted nothing.
 * No network: Supabase is in memory, Razorpay's SDK is mocked.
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

const quiet = jest.spyOn(console, 'log').mockImplementation(() => {});
const app = journey.buildApp({ '/api/payment': require('../routes/payment') });
quiet.mockRestore();

const ORDER = 'order_E2E82GRANT001';
const PAY = 'pay_E2E82GRANT001';
const PLAN_ID = '0e2e0821-0000-4000-8000-000000000001';
const DAY = 24 * 60 * 60 * 1000;

const PAYMENT_ID = '0e2e0821-0000-4000-8000-0000000000f1';
// The pending payments row create-order makes for this plan (planOrders.test.js pins that side;
// the first test below goes through create-order itself).
const pendingPayment = () => ({
  id: PAYMENT_ID, transaction_id: 'TXN_E2E82GRANT', razorpay_order_id: ORDER, client_id: IDS.client, plan_id: PLAN_ID,
  psychologist_id: null, package_id: null, session_id: null, amount: 4500, status: 'pending', session_type: 'plan', session_count: 3,
  razorpay_params: {
    orderId: ORDER, amount: 450000, currency: 'INR', receipt: 'TXN_E2E82GRANT',
    notes: { kind: 'plan', planId: PLAN_ID, planSlug: 'wellbeing-45', clientId: IDS.client, planSessions: '3', planValidityDays: '45', planTherapistTypes: 'counselling_psychologist' },
  },
  created_at: new Date().toISOString(),
});

const seed = ({ payment = true } = {}) => fake.reset({
  ...journey.seedPeople(),
  payments: payment ? [pendingPayment()] : [],
  plans: [{
    id: PLAN_ID, slug: 'wellbeing-45', name: 'Wellbeing 45', kind: 'package', price: 4500, unit: 'per plan', note: '',
    features: [], highlight: false, session_count: 3, validity_days: 45, therapist_types: ['counselling_psychologist'], status: 'on_sale', sort_order: 10,
  }],
  client_packages: [],
  receipts: [],
});

const createOrder = () => request(app).post('/api/payment/create-order')
  .set('Authorization', `Bearer ${journey.tokenFor(IDS.user, 'client')}`)
  .send({ planSlug: 'wellbeing-45', amount: 4500 });

const captured = (amount = 450000) => ({
  entity: 'event',
  event: 'payment.captured',
  payload: { payment: { entity: { id: PAY, order_id: ORDER, amount, currency: 'INR', status: 'captured', method: 'upi', fee: 1062, tax: 162 } } },
});
const webhook = (body = captured(), eventId = 'evt_e2e_plan_1') => {
  const raw = JSON.stringify(body);
  return request(app).post('/api/payment/webhook').set('Content-Type', 'application/json')
    .set('x-razorpay-event-id', eventId).set('x-razorpay-signature', journey.webhookSignature(raw)).send(raw);
};
const confirm = () => request(app).post('/api/payment/success').send({
  razorpay_order_id: ORDER, razorpay_payment_id: PAY, razorpay_signature: journey.checkoutSignature(ORDER, PAY),
});

// Staff change the plan (as PUT /api/admin/plans/:id would), in the in-memory database.
const changePlan = (patch) => require('../config/supabase').supabaseAdmin.from('plans').update(patch).eq('id', PLAN_ID);

const expectOneGrant = () => {
  const grants = fake.rows('client_packages');
  expect(grants).toHaveLength(1);
  const [payment] = fake.rows('payments');
  const [cp] = grants;
  expect(cp).toMatchObject({
    client_id: IDS.client, plan_id: PLAN_ID, payment_id: payment.id, psychologist_id: null, package_id: null,
    session_count: 3, total_sessions: 3, remaining_sessions: 3, price: 4500, amount_paid: 4500, total_amount: 4500,
    status: 'active', validity_days: 45, plan_therapist_types: ['counselling_psychologist'],
  });
  expect(Date.parse(cp.expires_at) - Date.parse(cp.purchased_at)).toBe(45 * DAY);
  expect(cp.valid_until).toBe(cp.expires_at);
  expect(Math.abs(Date.parse(cp.purchased_at) - Date.now())).toBeLessThan(60 * 1000);
  expect(payment).toMatchObject({ status: 'success', razorpay_payment_id: PAY, session_id: null });
  expect(payment.completed_at).toBe(cp.purchased_at);
  expect(fake.rows('sessions')).toHaveLength(0);
  expect(fake.rows('slot_locks')).toHaveLength(0);
  return cp;
};

beforeEach(async () => {
  seed();
  jest.clearAllMocks();
  mockRzp.orders.create.mockImplementation(async (opts) => ({ id: ORDER, amount: opts.amount, currency: 'INR', receipt: opts.receipt, status: 'created' }));
  ['log', 'warn', 'error', 'info'].forEach((m) => jest.spyOn(console, m).mockImplementation(() => {}));
});
afterEach(async () => {
  await journey.settle();
  jest.restoreAllMocks();
});

describe('create-order, then the webhook', () => {
  it('grants the plan the order was made for', async () => {
    seed({ payment: false });
    expect((await createOrder()).status).toBe(200);
    expect((await webhook()).status).toBe(200);
    expectOneGrant();
  });
});

describe('the webhook grants the plan', () => {
  it('one client package for the client, the plan, no therapist, with an end date; no session', async () => {
    const res = await webhook();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true });
    const cp = expectOneGrant();
    expect(res.body.planPurchase).toMatchObject({ clientPackageId: cp.id, planId: PLAN_ID, expiresAt: cp.expires_at });
  });

  it('the same webhook twice grants once', async () => {
    expect((await webhook()).status).toBe(200);
    const again = await webhook(captured(), 'evt_e2e_plan_retry');
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ success: true, alreadyProcessed: true });
    expectOneGrant();
  });

  it('a captured amount that is not the order\'s grants nothing: one task for Finance, 200', async () => {
    const res = await webhook(captured(100));
    expect(res.status).toBe(200);
    expect(fake.rows('client_packages')).toHaveLength(0);
    expect(fake.rows('payments')[0].status).toBe('success');
    expect(fake.rows('tasks').map((t) => t.auto_key)).toEqual([`paid-nothing:${fake.rows('payments')[0].id}`]);
  });
});

describe('the browser\'s confirm grants the plan', () => {
  it('answers the purchase, and a replay answers the same one', async () => {
    const res = await confirm();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true });
    const cp = expectOneGrant();
    expect(res.body.data.planPurchase).toMatchObject({ clientPackageId: cp.id, planId: PLAN_ID, expiresAt: cp.expires_at });

    const replay = await confirm();
    expect(replay.status).toBe(200);
    expect(replay.body.data.planPurchase.clientPackageId).toBe(cp.id);
    expectOneGrant();
  });

  it('the site asks three times: Razorpay says failed, failed, then captured; granted once, with one bill', async () => {
    const before = JSON.stringify(fake.rows('payments'));
    const razorpaySays = (status) => mockRzp.payments.fetch.mockResolvedValueOnce({ ...captured().payload.payment.entity, status });
    for (let i = 0; i < 2; i += 1) {
      razorpaySays('failed');
      const res = await confirm();
      expect([res.status, res.body.code, res.body.data?.planPurchase]).toEqual([402, 'NOT_PAID', undefined]);
      expect([fake.rows('client_packages').length, fake.rows('receipts').length, JSON.stringify(fake.rows('payments'))]).toEqual([0, 0, before]);
    }
    razorpaySays('captured');
    const third = await confirm();
    expect(third.status).toBe(200);
    const cp = expectOneGrant();
    razorpaySays('captured');
    const answers = [third, await confirm()].map((r) => r.body.data.planPurchase.clientPackageId);
    answers.push((await webhook()).body.planPurchase.clientPackageId);
    expect(answers).toEqual([cp.id, cp.id, cp.id]);
    expectOneGrant();
    expect(fake.rows('receipts')).toHaveLength(1);
  });

  it('a bad signature grants nothing', async () => {
    const res = await request(app).post('/api/payment/success').send({ razorpay_order_id: ORDER, razorpay_payment_id: PAY, razorpay_signature: 'nope' });
    expect(res.status).toBe(400);
    expect(fake.rows('client_packages')).toHaveLength(0);
  });
});

describe('both paths, in any order or at once: exactly one grant', () => {
  it('confirm, then webhook', async () => {
    await confirm();
    expect((await webhook()).status).toBe(200);
    expectOneGrant();
  });

  it('webhook, then confirm', async () => {
    await webhook();
    const res = await confirm();
    expect(res.status).toBe(200);
    expect(res.body.data.planPurchase.clientPackageId).toBe(fake.rows('client_packages')[0].id);
    expectOneGrant();
  });

  it('both at the same moment, twice each', async () => {
    const answers = await Promise.all([webhook(), confirm(), webhook(captured(), 'evt_2'), confirm()]);
    answers.forEach((a) => expect(a.status).toBe(200));
    const cp = expectOneGrant();
    expect(answers[1].body.data.planPurchase.clientPackageId).toBe(cp.id);
    expect(answers[3].body.data.planPurchase.clientPackageId).toBe(cp.id);
  });
});

describe('what the grant keeps and makes', () => {
  it('a later change or retirement of the plan does not change the purchase', async () => {
    await webhook();
    const before = fake.rows('client_packages')[0];
    await changePlan({ price: 9999, session_count: 10, validity_days: 5, therapist_types: [], status: 'retired' });
    expect(fake.rows('plans')[0]).toMatchObject({ status: 'retired', session_count: 10 });
    await confirm();
    expect(fake.rows('client_packages')).toEqual([before]);
  });

  it('a plan changed between the order and the payment: the purchase has what was ordered', async () => {
    await changePlan({ session_count: 10, validity_days: 5, therapist_types: [] });
    await webhook();
    expectOneGrant();
  });

  it('the payment\'s receipt row is made once, for the payment, with the plan as the item', async () => {
    await Promise.all([webhook(), confirm()]);
    await confirm();
    const receipts = fake.rows('receipts');
    expect(receipts).toHaveLength(1);
    const [payment] = fake.rows('payments');
    expect(receipts[0]).toMatchObject({ payment_id: payment.id, session_id: null });
    expect(receipts[0].receipt_details).toMatchObject({
      item_description: 'Wellbeing 45', quantity: '3', amount: 4500, transaction_id: payment.transaction_id, is_package: true, plan_id: PLAN_ID,
    });
  });

  it('the completion event (analytics outbox) says item kind plan', () => {
    const { describePayment } = require('../analytics/analyticsWorker');
    expect(describePayment({ session_type: 'plan', session_count: 3, amount: 4500 })).toEqual({ item_kind: 'plan', kind: 'plan' });
    // everything else as before
    expect(describePayment({ session_type: 'Individual Session', session_count: 1 })).toEqual({ item_kind: 'session', kind: 'individual' });
    expect(describePayment({ session_type: 'Package Session', session_count: 3 })).toEqual({ item_kind: 'package', kind: 'package' });
  });
});
