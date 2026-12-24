/**
 * Story 12.1, requirement 2 (R12; SB-12, SF-12): no order without a server price.
 *
 * POST /api/payment/create-order:
 *   - a therapist with no individual_session_price (null or 0), or a package with no price,
 *     answers 400 PRICE_NOT_SET before any coupon, Razorpay order, slot lock or payments row;
 *   - a body amount that differs from the server's answers 400 PRICE_MISMATCH as before;
 *   - Razorpay's amount is always computed from the server's price (then the coupon, then the
 *     GST), never from the body: the body's amount is only compared;
 *   - an assessment order (assessmentSessionId set) is priced from that reservation's
 *     assessment_sessions.amount, after checking it is the caller's and still 'reserved'.
 *
 * Written first: on the code before the fix a ₹1 order for an unpriced therapist and for an
 * unpriced package were created, an assessment order was compared with the therapist's
 * session price, and Razorpay got the body's amount (to the paisa).
 * No network: Supabase is in memory, Razorpay's SDK is mocked.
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

const DATE = journey.istDate(6);
const TIME = '11:00:00';
const ORDER = 'order_E2E121PRICE01';
const PKG = '0e2e1212-0000-4000-8000-000000000001';
const COUPON = '0e2e1212-0000-4000-8000-0000000000c1';
const ASSESSMENT = '0e2e1212-0000-4000-8000-0000000000a1';
const HOLD = '0e2e1212-0000-4000-8000-0000000000a2';
const OTHER_USER = '0e2e1212-0000-4000-8000-0000000000b1';
const OTHER_CLIENT = '0e2e1212-0000-4000-8000-0000000000b2';

const seed = ({ therapistPrice = 1500, packagePrice = 4000, hold = {} } = {}) => {
  const people = journey.seedPeople();
  people.psychologists = people.psychologists.map((p) => ({ ...p, individual_session_price: therapistPrice }));
  people.users.push({ id: OTHER_USER, email: 'other@e2e.test', role: 'client', is_active: true });
  people.clients.push({ id: OTHER_CLIENT, user_id: OTHER_USER, first_name: 'Other', last_name: 'Client' });
  return fake.reset({
    ...people,
    packages: [{ id: PKG, psychologist_id: IDS.therapist, package_type: 'package_3', session_count: 3, price: packagePrice, name: '3 sessions' }],
    coupons: [{ id: COUPON, code: 'TENOFF', discount_type: 'percentage', discount_value: 10, is_active: true }],
    coupon_redemptions: [],
    assessments: [{ id: ASSESSMENT, slug: 'adhd', assessment_price: 5000 }],
    assessment_sessions: [{
      id: HOLD, client_id: IDS.client, user_id: IDS.user, assessment_id: ASSESSMENT, psychologist_id: IDS.therapist,
      scheduled_date: DATE, scheduled_time: TIME, status: 'reserved', amount: 5000, ...hold,
    }],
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
  ...extra,
});
const assessmentBody = (extra = {}) => orderBody({
  amount: 5000, packageId: null, sessionType: 'Assessment Session', assessmentSessionId: HOLD, assessmentType: 'assessment', ...extra,
});
const createOrder = (body, userId = IDS.user) => request(app)
  .post('/api/payment/create-order').set('Authorization', `Bearer ${journey.tokenFor(userId, 'client')}`).send(body);

const expectNothingMade = () => {
  expect(mockRzp.orders.create).not.toHaveBeenCalled();
  expect(fake.rows('slot_locks')).toHaveLength(0);
  expect(fake.rows('payments')).toHaveLength(0);
  expect(fake.rows('coupon_redemptions')).toHaveLength(0);
  expect(fake.log.some((l) => l.table === 'coupons')).toBe(false);
};

beforeEach(() => {
  seed();
  jest.clearAllMocks();
  mockRzp.orders.create.mockImplementation(async (opts) => ({ id: ORDER, amount: opts.amount, currency: 'INR', receipt: opts.receipt, status: 'created' }));
  ['log', 'warn', 'error', 'info'].forEach((m) => jest.spyOn(console, m).mockImplementation(() => {}));
});
afterEach(async () => {
  await journey.settle();
  jest.restoreAllMocks();
});

describe('a missing server price: 400 PRICE_NOT_SET before anything is made', () => {
  it.each([
    ['null', null],
    ['0', 0],
  ])('a therapist whose individual_session_price is %s: a ₹1 order is refused', async (_label, price) => {
    seed({ therapistPrice: price });
    const res = await createOrder(orderBody({ amount: 1, couponCode: 'TENOFF' }));
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ success: false, code: 'PRICE_NOT_SET' });
    expectNothingMade();
  });

  it.each([
    ['null', null],
    ['0', 0],
  ])('a package whose price is %s: a ₹1 order is refused', async (_label, price) => {
    seed({ packagePrice: price });
    const res = await createOrder(orderBody({ amount: 1, packageId: PKG, sessionType: 'Package Session', couponCode: 'TENOFF' }));
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ success: false, code: 'PRICE_NOT_SET' });
    expectNothingMade();
  });

  it.each([[null], [0], ['abc']])('held earlier at an amount no one chose, the assessment priced %j: refused, nothing made', async (price) => {
    seed();
    fake.table('assessments')[0].assessment_price = price;
    const res = await createOrder(assessmentBody());
    expect([res.status, res.body.code]).toEqual([400, 'PRICE_NOT_SET']);
    expectNothingMade();
  });

  it('what the site is told of an assessment: a number, or null when it cannot be bought', async () => {
    seed();
    const row = fake.table('assessments')[0];
    row.status = 'published';
    for (const [price, want] of [['4500.00', 4500], [0, null], [-1, null], [null, null], ['abc', null]]) {
      row.assessment_price = price;
      const { getAllAssessments, getAssessmentBySlug } = require('../controllers/assessmentsController');
      const answer = async (fn, req) => { const res = { set: () => res, status: () => res, json: jest.fn() }; await fn({ query: {}, params: {}, ...req }, res); return res.json.mock.calls[0][0].data; };
      const list = (await answer(getAllAssessments, {})).assessments[0];
      const one = await answer(getAssessmentBySlug, { params: { slug: 'adhd' } });
      expect([list.assessment_price, one.assessment_price]).toEqual([want, want]);
    }
  });

  it('a reservation with no amount: an assessment order is refused', async () => {
    seed({ hold: { amount: null } });
    const res = await createOrder(assessmentBody({ amount: 1 }));
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ success: false, code: 'PRICE_NOT_SET' });
    expectNothingMade();
  });
});

describe('a different amount: 400 PRICE_MISMATCH as before', () => {
  it('an individual order at the wrong price', async () => {
    const res = await createOrder(orderBody({ amount: 1 }));
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ success: false, error: 'PRICE_MISMATCH', code: 'PRICE_MISMATCH', expectedPrice: 1500 });
    expectNothingMade();
  });
});

describe('Razorpay is charged from the server price, never the body', () => {
  // The reservation is at another time: these are orders for the therapist's own hours.
  const therapyOnly = () => seed({ hold: { scheduled_time: '16:00:00' } });
  it('a body amount within the 1-paisa tolerance is compared, not charged', async () => {
    therapyOnly();
    const res = await createOrder(orderBody({ amount: 1500.009 }));
    expect(res.status).toBe(200);
    expect(mockRzp.orders.create.mock.calls[0][0].amount).toBe(150000);
    expect(fake.rows('payments')[0].amount).toBe(1500);
    expect(res.body.data).toMatchObject({ amount: 1500, amountInPaise: 150000, originalAmount: 1500 });
  });

  it('the coupon is taken off the server price', async () => {
    therapyOnly();
    const res = await createOrder(orderBody({ amount: 1500.009, couponCode: 'TENOFF' }));
    expect(res.status).toBe(200);
    expect(mockRzp.orders.create.mock.calls[0][0].amount).toBe(135000);
    expect(fake.rows('coupon_redemptions')[0]).toMatchObject({ original_amount: 1500, discount_amount: 150, final_amount: 1350 });
  });

  it('a correctly priced order is unchanged (₹1500 → 150000 paise)', async () => {
    therapyOnly();
    const res = await createOrder(orderBody());
    expect(res.status).toBe(200);
    expect(mockRzp.orders.create.mock.calls[0][0].amount).toBe(150000);
  });
});

describe('an assessment order is priced from its own reservation', () => {
  it('the reservation\'s amount (₹5000), not the therapist\'s session price (₹1500), is charged', async () => {
    const res = await createOrder(assessmentBody());
    expect(res.status).toBe(200);
    expect(mockRzp.orders.create.mock.calls[0][0].amount).toBe(500000);
    expect(fake.rows('payments')[0]).toMatchObject({ amount: 5000, assessment_session_id: HOLD });
  });

  it('the therapist\'s session price sent for an assessment answers PRICE_MISMATCH with the reservation\'s price', async () => {
    const res = await createOrder(assessmentBody({ amount: 1500 }));
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'PRICE_MISMATCH', expectedPrice: 5000 });
    expectNothingMade();
  });

  it('another client\'s reservation answers 404, as an unknown one', async () => {
    seed({ hold: { client_id: OTHER_CLIENT, user_id: OTHER_USER } });
    const res = await createOrder(assessmentBody());
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ success: false, code: 'ASSESSMENT_NOT_FOUND' });
    expectNothingMade();
  });

  it('an assessment that names no reservation is refused before anything is made: nobody could tell what was paid for', async () => {
    const res = await createOrder(orderBody({ assessmentType: 'assessment' }));
    expect([res.status, res.body.message]).toEqual([400, 'Missing required fields for payment']);
    expectNothingMade();
  });

  it('a reservation that is no longer reserved answers 409', async () => {
    seed({ hold: { status: 'booked' } });
    const res = await createOrder(assessmentBody());
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ success: false, code: 'ASSESSMENT_NOT_RESERVED' });
    expectNothingMade();
  });
});
