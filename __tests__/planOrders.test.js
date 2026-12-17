/**
 * Story 8.2, requirement 4 (R8; 12.1's rule; SB-12; AD-15): koott-b prices a plan order from the
 * plan.
 *
 * POST /api/payment/create-order with { planSlug } (or { planId }):
 *   - the amount sent to Razorpay is the plan's price read on the server (then 3.14's GST line);
 *   - a plan that is not buyable (planService.isBuyable: draft, retired, a per-session plan, or a
 *     package missing its price, sessions or validity) or unknown answers 400 PRICE_NOT_SET before
 *     any Razorpay call or payments row; a body amount that differs answers 400 PRICE_MISMATCH
 *     (with expectedPrice);
 *   - no slot is locked and no therapist is needed; the payments row records plan_id and the
 *     signed-in client (never one named in the body), status pending;
 *   - a coupon code answers 400 COUPON_NOT_ALLOWED and nothing is made (no coupon use claimed);
 *   - recordBookingAttribution runs with item kind `plan` (it writes payment_initiated).
 *
 * Written first: on the code before 8.2 a plan order was answered 400 "Missing required fields"
 * (no therapist, date or time) or, given them, priced as a therapist session.
 * No network: Supabase is in memory, Razorpay's SDK is mocked.
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const mockRzp = {
  orders: { create: jest.fn(), cancel: jest.fn(async () => ({})) },
  payments: { fetch: jest.fn(), refund: jest.fn() },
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
const analytics = require('../analytics/analytics.service');
const { IDS } = journey;

const quiet = jest.spyOn(console, 'log').mockImplementation(() => {});
const app = journey.buildApp({ '/api/payment': require('../routes/payment') });
quiet.mockRestore();

const ORDER = 'order_E2E82PLAN0001';
const OTHER_USER = '0e2e0820-0000-4000-8000-0000000000b1';
const OTHER_CLIENT = '0e2e0820-0000-4000-8000-0000000000b2';
const COUPON = '0e2e0820-0000-4000-8000-0000000000c1';
const PLAN_ID = '0e2e0820-0000-4000-8000-000000000001';

const plan = (over = {}) => ({
  id: PLAN_ID, slug: 'wellbeing-45', name: 'Wellbeing 45', kind: 'package', price: 4500, unit: 'per plan', note: '',
  features: [], highlight: false, session_count: 3, validity_days: 45, therapist_types: [], status: 'on_sale', sort_order: 10,
  ...over,
});

const seed = (planOver = {}, more = []) => {
  const people = journey.seedPeople();
  people.users.push({ id: OTHER_USER, email: 'other@e2e.test', role: 'client', is_active: true });
  people.clients.push({ id: OTHER_CLIENT, user_id: OTHER_USER, first_name: 'Other', last_name: 'Client' });
  return fake.reset({
    ...people,
    plans: [plan(planOver), ...more],
    coupons: [{ id: COUPON, code: 'TENOFF', discount_type: 'percentage', discount_value: 10, is_active: true }],
    coupon_redemptions: [],
  });
};

const planBody = (extra = {}) => ({ planSlug: 'wellbeing-45', amount: 4500, clientName: 'Test Client', clientEmail: 'client@e2e.test', ...extra });
const createOrder = (body, userId = IDS.user) => request(app)
  .post('/api/payment/create-order').set('Authorization', `Bearer ${journey.tokenFor(userId, 'client')}`).send(body);

const expectNothingMade = () => {
  expect(mockRzp.orders.create).not.toHaveBeenCalled();
  expect(fake.rows('slot_locks')).toHaveLength(0);
  expect(fake.rows('payments')).toHaveLength(0);
  expect(fake.rows('coupon_redemptions')).toHaveLength(0);
  expect(fake.log.some((l) => l.table === 'rpc:redeem_coupon' || l.table === 'coupons')).toBe(false);
  expect(analytics.recordBookingAttribution).not.toHaveBeenCalled();
};

beforeEach(() => {
  seed();
  jest.clearAllMocks();
  delete process.env.GST_MODE;
  mockRzp.orders.create.mockImplementation(async (opts) => ({ id: ORDER, amount: opts.amount, currency: 'INR', receipt: opts.receipt, status: 'created' }));
  ['log', 'warn', 'error', 'info'].forEach((m) => jest.spyOn(console, m).mockImplementation(() => {}));
});
afterEach(async () => {
  await journey.settle();
  jest.restoreAllMocks();
  delete process.env.GST_MODE;
  delete process.env.GST_RATE_PERCENT;
});

describe('a buyable plan: Razorpay is asked for the plan\'s price, read on the server', () => {
  it('makes the order at the plan\'s price, with no therapist, slot or time', async () => {
    const res = await createOrder(planBody());
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toMatchObject({
      orderId: ORDER, amount: 4500, amountInPaise: 450000, originalAmount: 4500, discountAmount: 0, couponCode: null,
      subtotal: 4500, taxAmount: 0, taxMode: 'off', currency: 'INR', keyId: journey.TEST_ENV.RAZORPAY_TEST_KEY_ID,
      slotHeldUntil: null,
      plan: { slug: 'wellbeing-45', name: 'Wellbeing 45', session_count: 3, validity_days: 45 },
    });

    expect(mockRzp.orders.create).toHaveBeenCalledTimes(1);
    const opts = mockRzp.orders.create.mock.calls[0][0];
    expect(opts).toMatchObject({ amount: 450000, currency: 'INR', payment_capture: 1 });
    expect(opts.notes).toMatchObject({ kind: 'plan', planId: PLAN_ID, planSlug: 'wellbeing-45', clientId: IDS.client, planSessions: '3', planValidityDays: '45' });
    expect(Object.keys(opts.notes).length).toBeLessThanOrEqual(15); // Razorpay's limit
    expect(JSON.stringify(opts.notes)).not.toMatch(/client@e2e\.test|Test Client/); // no personal data in Razorpay's notes

    expect(fake.rows('slot_locks')).toHaveLength(0);
    const [payment] = fake.rows('payments');
    expect(payment).toMatchObject({
      razorpay_order_id: ORDER, plan_id: PLAN_ID, client_id: IDS.client, psychologist_id: null, package_id: null,
      session_id: null, amount: 4500, status: 'pending', session_type: 'plan', session_count: 3,
    });
    expect(fake.rows('payments')).toHaveLength(1);
  });

  it('runs recordBookingAttribution for the order with item kind plan (it writes payment_initiated)', async () => {
    const res = await createOrder(planBody({ analytics: { anonymousId: 'x' } }));
    expect(res.status).toBe(200);
    expect(analytics.recordBookingAttribution).toHaveBeenCalledTimes(1);
    expect(analytics.recordBookingAttribution.mock.calls[0][0]).toMatchObject({
      paymentId: fake.rows('payments')[0].id, clientId: IDS.client, psychologistId: null, amount: 4500, itemKind: 'plan', rawContext: { anonymousId: 'x' },
    });
  });

  it('accepts the plan by its id as well as its slug', async () => {
    const res = await createOrder(planBody({ planSlug: undefined, planId: PLAN_ID }));
    expect(res.status).toBe(200);
    expect(fake.rows('payments')[0]).toMatchObject({ plan_id: PLAN_ID });
  });

  it('a body amount within ₹0.01 is compared, never charged', async () => {
    const res = await createOrder(planBody({ amount: 4499.995 }));
    expect(res.status).toBe(200);
    expect(mockRzp.orders.create.mock.calls[0][0].amount).toBe(450000);
  });

  it('adds 3.14\'s GST line on top of the plan\'s price under GST_MODE=added', async () => {
    process.env.GST_MODE = 'added';
    process.env.GST_RATE_PERCENT = '18';
    const res = await createOrder(planBody());
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ subtotal: 4500, taxAmount: 810, amount: 5310, amountInPaise: 531000, taxMode: 'added' });
    expect(fake.rows('payments')[0]).toMatchObject({ amount: 5310, tax_amount: 810, tax_mode: 'added' });
  });

  it('another client cannot be named: the order is always the signed-in client\'s', async () => {
    const res = await createOrder(planBody({ clientId: OTHER_CLIENT, client_id: OTHER_CLIENT }));
    expect(res.status).toBe(200);
    const [payment] = fake.rows('payments');
    expect(payment.client_id).toBe(IDS.client);
    expect(mockRzp.orders.create.mock.calls[0][0].notes.clientId).toBe(IDS.client);
  });

  it('refuses without a login', async () => {
    const res = await request(app).post('/api/payment/create-order').send(planBody());
    expect(res.status).toBe(401);
    expectNothingMade();
  });
});

describe('a plan that cannot be bought: 400 PRICE_NOT_SET before any Razorpay call or payments row', () => {
  it.each([
    ['no price', { price: null }],
    ['a price of 0', { price: 0 }],
    ['no sessions', { session_count: null }],
    ['no validity', { validity_days: null }],
    ['retired', { status: 'retired' }],
    ['a draft', { status: 'draft' }],
    ['a per-session plan', { kind: 'per_session' }],
  ])('a plan with %s is refused', async (_label, over) => {
    seed(over);
    const res = await createOrder(planBody({ amount: 1 }));
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ success: false, code: 'PRICE_NOT_SET' });
    expectNothingMade();
  });

  it('an unknown plan is refused the same way', async () => {
    const res = await createOrder(planBody({ planSlug: 'no-such-plan' }));
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ success: false, code: 'PRICE_NOT_SET' });
    expectNothingMade();
  });
});

describe('the browser\'s amount is only compared', () => {
  it.each([[1], [4499], [4600], [undefined]])('a body amount of %s answers 400 PRICE_MISMATCH with the plan\'s price', async (amount) => {
    const res = await createOrder(planBody({ amount }));
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ success: false, code: 'PRICE_MISMATCH', error: 'PRICE_MISMATCH', expectedPrice: 4500 });
    expectNothingMade();
  });
});

describe('coupons on plans are refused (held)', () => {
  it('a coupon code answers 400 COUPON_NOT_ALLOWED and no order is made, no use claimed', async () => {
    const res = await createOrder(planBody({ couponCode: 'TENOFF' }));
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ success: false, code: 'COUPON_NOT_ALLOWED' });
    expectNothingMade();
    expect(fake.rows('coupons')[0].redemption_count || 0).toBe(0);
  });

  it('an empty coupon field is no coupon', async () => {
    const res = await createOrder(planBody({ couponCode: '' }));
    expect(res.status).toBe(200);
  });
});
