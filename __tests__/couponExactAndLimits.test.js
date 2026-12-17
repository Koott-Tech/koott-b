/**
 * Story 12.2, requirement 1 (R12; SB-11; AD-15, AD-16): coupons match exactly and their limits
 * hold under parallel orders.
 *
 *   - POST /api/coupons/validate and POST /api/payment/create-order find a coupon only by its
 *     exact code (trimmed, compared upper-case with .eq): `%`, `A%`, `_____` and other patterns
 *     answer the same "not recognised" as an unknown code, and the answer never names a code
 *     the caller did not type.
 *   - The limit check and the redemption are one SQL function (0052 redeem_coupon: locks the
 *     coupon row, checks max_redemptions and per_user_limit, inserts). Two orders using the
 *     last allowed use at the same moment: one is made, the other gets the existing "limit
 *     reached" answer (400 COUPON_INVALID) and no Razorpay order.
 *   - A claim whose order is never made (Razorpay down) is taken back; a made order's
 *     redemption row carries its order and payment ids. Amounts are unchanged.
 *
 * Written first: on the code before the fix (5f49613) the patterns matched the stored coupon
 * (`.ilike`) and both parallel last uses were made. The fake Supabase runs redeem_coupon
 * without an await inside, as the real function's row lock makes it run one at a time; the
 * real function was also run twice at once against the local database (story Status).
 * Two therapists: one therapist's orders already run one at a time (utils/therapistLock).
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const mockRzp = {
  orders: { create: jest.fn(), cancel: jest.fn(async () => ({})) },
  payments: { fetch: jest.fn(), refund: jest.fn() },
};
jest.mock('razorpay', () => jest.fn(() => mockRzp));
jest.mock('../utils/sessionSlots', () => ({
  ...jest.requireActual('../utils/sessionSlots'),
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

const quiet = jest.spyOn(console, 'log').mockImplementation(() => {});
const app = journey.buildApp({ '/api/payment': require('../routes/payment'), '/api/coupons': require('../routes/coupons') });
quiet.mockRestore();

const DATE = journey.istDate(6);
const TIME = '11:00:00';
const COUPON = '0e2e1222-0000-4000-8000-0000000000c1';
const THERAPIST_2 = '0e2e1222-0000-4000-8000-000000000003';
const USER_2 = '0e2e1222-0000-4000-8000-0000000000b1';
const CLIENT_2 = '0e2e1222-0000-4000-8000-0000000000b2';

const seed = (coupon = {}) => {
  const people = journey.seedPeople();
  people.psychologists.push({ ...people.psychologists[0], id: THERAPIST_2, email: 'therapist2@e2e.test' });
  people.users.push({ id: USER_2, email: 'client2@e2e.test', role: 'client', is_active: true });
  people.clients.push({ id: CLIENT_2, user_id: USER_2, first_name: 'Second', last_name: 'Client' });
  return fake.reset({
    ...people,
    coupons: [{ id: COUPON, code: 'TENOFF', discount_type: 'percentage', discount_value: 10, is_active: true, redemption_count: 0, per_user_limit: null, ...coupon }],
    coupon_redemptions: [],
  });
};

const orderBody = (extra = {}) => ({
  psychologistId: IDS.therapist,
  amount: 1500,
  packageId: 'individual',
  sessionType: 'Individual Session',
  clientName: 'Test Client',
  clientEmail: 'client@e2e.test',
  clientPhone: '+919999999999',
  scheduledDate: DATE,
  scheduledTime: TIME,
  couponCode: 'TENOFF',
  ...extra,
});
const bearer = (userId) => `Bearer ${journey.tokenFor(userId, 'client')}`;
const createOrder = (body, userId = IDS.user) => request(app)
  .post('/api/payment/create-order').set('Authorization', bearer(userId)).send(body);
// Each check from its own address: the validate limit (10 per 15 minutes) is tested in
// couponValidateLimit.test.js.
let ipSeq = 0;
const validate = (code, userId = IDS.user) => request(app)
  .post('/api/coupons/validate').set('X-Forwarded-For', `198.51.100.${(ipSeq += 1) % 250}`)
  .set('Authorization', bearer(userId)).send({ code, amount: 1500 });

let orderSeq = 0;
beforeEach(() => {
  seed();
  jest.clearAllMocks();
  // Razorpay answers after a moment, as the real API does (a network round trip): that is
  // the window in which two orders used to both pass the count check.
  mockRzp.orders.create.mockImplementation(async (opts) => {
    await new Promise((r) => setTimeout(r, 25));
    orderSeq += 1;
    return { id: `order_E2E122C${String(orderSeq).padStart(4, '0')}`, amount: opts.amount, currency: 'INR', receipt: opts.receipt, status: 'created' };
  });
  ['log', 'warn', 'error', 'info'].forEach((m) => jest.spyOn(console, m).mockImplementation(() => {}));
});
afterEach(async () => {
  await journey.settle();
  jest.restoreAllMocks();
});

const NOT_RECOGNISED = 'That coupon code is not recognised.';
const PATTERNS = ['%', 'A%', '_____', 'ten%', 'TEN%', '%off', 'T_NOFF', 'tenof_', '______', '%%', '\\%'];

describe('only an exact code matches', () => {
  it.each(PATTERNS)('validate %j: the same "not recognised" as an unknown code, no code named', async (code) => {
    const res = await validate(code);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: false, message: NOT_RECOGNISED });
    expect(JSON.stringify(res.body)).not.toMatch(/TENOFF/i);
    const unknown = await validate('NOSUCHCODE');
    expect(unknown.body).toEqual(res.body);
  });

  it.each(PATTERNS)('create-order with %j: 400 COUPON_INVALID "not recognised", nothing made', async (code) => {
    const res = await createOrder(orderBody({ couponCode: code }));
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ success: false, message: NOT_RECOGNISED, code: 'COUPON_INVALID' });
    expect(mockRzp.orders.create).not.toHaveBeenCalled();
    expect(fake.rows('payments')).toHaveLength(0);
    expect(fake.rows('coupon_redemptions')).toHaveLength(0);
  });

  it.each(['TENOFF', 'tenoff', '  TenOff  '])('the code itself, %j, in any case and trimmed, still works', async (code) => {
    const res = await validate(code);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, data: { code: 'TENOFF', originalAmount: 1500, discountAmount: 150, finalAmount: 1350 } });
  });

  it('the coupon is looked up with an exact comparison, never a pattern', async () => {
    await validate('tenoff');
    const reads = fake.log.filter((l) => l.table === 'coupons' && l.op === 'select');
    expect(reads.length).toBeGreaterThan(0);
    reads.forEach((r) => expect(r.filters).toEqual([{ kind: 'eq', col: 'code', val: 'TENOFF' }]));
  });
});

describe('the last allowed use, twice at the same moment', () => {
  it('max_redemptions 1, two clients: one order is made, the other gets "reached its usage limit"', async () => {
    seed({ max_redemptions: 1 });
    const [a, b] = await Promise.all([
      createOrder(orderBody()),
      createOrder(orderBody({ psychologistId: THERAPIST_2, clientEmail: 'client2@e2e.test' }), USER_2),
    ]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([200, 400]);
    const refused = a.status === 400 ? a : b;
    expect(refused.body).toEqual({ success: false, message: 'That coupon has reached its usage limit.', code: 'COUPON_INVALID' });
    expect(fake.rows('coupon_redemptions')).toHaveLength(1);
    expect(mockRzp.orders.create).toHaveBeenCalledTimes(1);
    expect(fake.rows('payments')).toHaveLength(1);
  });

  it('per_user_limit 1, one client on two therapists: one order is made, the other gets "already used"', async () => {
    seed({ per_user_limit: 1 });
    const [a, b] = await Promise.all([
      createOrder(orderBody()),
      createOrder(orderBody({ psychologistId: THERAPIST_2 })),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 400]);
    const refused = a.status === 400 ? a : b;
    expect(refused.body).toEqual({ success: false, message: 'You have already used this coupon.', code: 'COUPON_INVALID' });
    expect(fake.rows('coupon_redemptions')).toHaveLength(1);
  });

  it('with a use left for each, both orders are made', async () => {
    seed({ max_redemptions: 2 });
    const [a, b] = await Promise.all([
      createOrder(orderBody()),
      createOrder(orderBody({ psychologistId: THERAPIST_2, clientEmail: 'client2@e2e.test' }), USER_2),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(fake.rows('coupon_redemptions')).toHaveLength(2);
  });
});

describe('the redemption is the order\'s', () => {
  it('a made order: one redemption with its order id, payment id and today\'s amounts; one redeem_coupon call', async () => {
    const res = await createOrder(orderBody());
    expect(res.status).toBe(200);
    const [row] = fake.rows('coupon_redemptions');
    expect(row).toMatchObject({
      coupon_id: COUPON, client_id: IDS.client, order_id: res.body.data.orderId, payment_id: res.body.data.paymentId,
      original_amount: 1500, discount_amount: 150, final_amount: 1350,
    });
    expect(res.body.data).toMatchObject({ amount: 1350, originalAmount: 1500, discountAmount: 150, couponCode: 'TENOFF' });
    expect(fake.log.filter((l) => l.table === 'rpc:redeem_coupon')).toHaveLength(1);
  });

  it('Razorpay fails after the claim: the order is not made and the use is given back', async () => {
    seed({ max_redemptions: 1 });
    mockRzp.orders.create.mockRejectedValueOnce(Object.assign(new Error('gateway down (test)'), { statusCode: 502 }));
    const first = await createOrder(orderBody());
    expect(first.status).toBe(500);
    await journey.settle();
    expect(fake.rows('coupon_redemptions')).toHaveLength(0);
    const again = await createOrder(orderBody());
    expect(again.status).toBe(200);
    expect(fake.rows('coupon_redemptions')).toHaveLength(1);
  });

  it('a database without 0052 (redeem_coupon missing): the order is made as before, the redemption recorded', async () => {
    fake.failNext('rpc:redeem_coupon', 'rpc', { code: 'PGRST202', message: 'Could not find the function public.redeem_coupon' });
    const res = await createOrder(orderBody());
    expect(res.status).toBe(200);
    expect(fake.rows('coupon_redemptions')).toHaveLength(1);
    expect(fake.rows('coupon_redemptions')[0]).toMatchObject({ order_id: res.body.data.orderId, final_amount: 1350 });
  });

  it('redeem_coupon fails otherwise: "could not verify" (400 COUPON_INVALID), nothing made', async () => {
    fake.failNext('rpc:redeem_coupon', 'rpc', { code: '57014', message: 'canceling statement due to statement timeout' });
    const res = await createOrder(orderBody());
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ success: false, message: 'We could not verify that coupon just now.', code: 'COUPON_INVALID' });
    expect(mockRzp.orders.create).not.toHaveBeenCalled();
    expect(fake.rows('payments')).toHaveLength(0);
  });
});
