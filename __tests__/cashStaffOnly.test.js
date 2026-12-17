/**
 * Story 12.1, requirement 1 (R12; SB-07): cash is staff-only, at the server's amount.
 *
 * POST /api/payment/cash ("pay at clinic" for an assessment):
 *   - a signed-in client is refused 403 { success: false, message, code: 'CASH_STAFF_ONLY' } for
 *     their own reserved assessment, whatever the amount, and nothing changes: no payments row,
 *     the assessment_sessions row stays 'reserved', no slot leaves availability.time_slots, no
 *     follow-up rows;
 *   - booking staff (CASH_FOR_CLIENT_ROLES) still record cash, but payments.amount is the reserved
 *     assessment_sessions.amount; a body amount that differs answers 400 PRICE_MISMATCH and
 *     writes nothing;
 *   - each staff cash booking writes one audit entry, CASH_PAYMENT_RECORDED (money, protected).
 *
 * Written first: on the code before the fix the client cases booked the assessment (at any
 * amount), the staff mismatch case booked at the body's amount, and no audit entry was written.
 * No network: Supabase is in memory.
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
jest.mock('razorpay', () => jest.fn(() => ({ orders: { create: jest.fn() }, payments: { fetch: jest.fn() } })));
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
const auditLogger = require('../utils/auditLogger');
const { A, classOf, CLASSES } = require('../utils/auditActions');
const { IDS } = journey;

const quiet = jest.spyOn(console, 'log').mockImplementation(() => {});
const app = journey.buildApp({ '/api/payment': require('../routes/payment') });
quiet.mockRestore();

const ASSESSMENT = '0e2e1210-0000-4000-8000-0000000000a1';
const HOLD = '0e2e1210-0000-4000-8000-0000000000a2';
const DATE = journey.istDate(5);
const TIME = '10:00:00';
const SLOTS = ['09:00', '10:00', '11:00'];

const seed = (holdExtra = {}) => fake.reset({
  ...journey.seedPeople(),
  assessments: [{ id: ASSESSMENT, slug: 'adhd', assessment_price: 5000 }],
  assessment_sessions: [{
    id: HOLD, client_id: IDS.client, user_id: IDS.user, assessment_id: ASSESSMENT, assessment_slug: 'adhd',
    psychologist_id: IDS.therapist, scheduled_date: DATE, scheduled_time: TIME, status: 'reserved', amount: 5000,
    ...holdExtra,
  }],
  availability: [{ id: '0e2e1210-0000-4000-8000-0000000000b1', psychologist_id: IDS.therapist, date: DATE, time_slots: SLOTS }],
  payments: [],
});

const body = (extra = {}) => ({
  scheduledDate: DATE,
  scheduledTime: TIME,
  psychologistId: IDS.therapist,
  amount: 5000,
  assessmentSessionId: HOLD,
  assessmentType: 'assessment',
  paymentMethod: 'cash',
  ...extra,
});
const cash = (token) => request(app).post('/api/payment/cash').set('Authorization', `Bearer ${token}`);
const asClient = () => journey.tokenFor(IDS.user, 'client');
const asOps = () => journey.tokenFor(IDS.ops, 'operations');

const expectNothingChanged = () => {
  expect(fake.rows('payments')).toHaveLength(0);
  const holds = fake.rows('assessment_sessions');
  expect(holds).toHaveLength(1);
  expect(holds[0]).toMatchObject({ status: 'reserved' });
  expect(fake.rows('availability')[0].time_slots).toEqual(SLOTS);
};

beforeEach(() => {
  seed();
  jest.clearAllMocks();
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(async () => {
  await journey.settle();
  jest.restoreAllMocks();
});

describe('a client', () => {
  it.each([
    ['the reserved amount', 5000],
    ['a lower amount', 1],
    ['no clientId and the reserved amount', 5000],
  ])('is refused 403 CASH_STAFF_ONLY for their own reserved assessment (%s); nothing changes', async (_label, amount) => {
    const res = await cash(asClient()).send(body({ amount, clientId: IDS.client }));
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ success: false, code: 'CASH_STAFF_ONLY' });
    expect(typeof res.body.message).toBe('string');
    expectNothingChanged();
    expect(auditLogger.logRequest).not.toHaveBeenCalled();
  });
});

describe('booking staff', () => {
  it('record cash at the reserved assessment_sessions.amount, as today', async () => {
    const res = await cash(asOps()).send(body({ clientId: IDS.client }));
    expect(res.status).toBe(200);
    const pays = fake.rows('payments');
    expect(pays).toHaveLength(1);
    expect(pays[0]).toMatchObject({ amount: 5000, status: 'cash', payment_method: 'cash', client_id: IDS.client, assessment_session_id: HOLD });
    expect(fake.rows('assessment_sessions').find((s) => s.id === HOLD).status).toBe('booked');
  });

  it('the amount written is the reservation\'s, not the assessment list price', async () => {
    seed({ amount: 4200 });
    const res = await cash(asOps()).send(body({ clientId: IDS.client, amount: 4200 }));
    expect(res.status).toBe(200);
    expect(fake.rows('payments')[0].amount).toBe(4200);
  });

  it.each([1, 4999, 6000])('a body amount of %p that differs answers 400 PRICE_MISMATCH and writes nothing', async (amount) => {
    const res = await cash(asOps()).send(body({ clientId: IDS.client, amount }));
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ success: false, code: 'PRICE_MISMATCH' });
    expectNothingChanged();
  });

  it('a reservation with no amount answers 400 PRICE_NOT_SET and writes nothing', async () => {
    seed({ amount: null });
    const res = await cash(asOps()).send(body({ clientId: IDS.client }));
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ success: false, code: 'PRICE_NOT_SET' });
    expectNothingChanged();
  });

  it('writes one CASH_PAYMENT_RECORDED audit entry (money, protected) naming ids and the amount only', async () => {
    const res = await cash(asOps()).send(body({ clientId: IDS.client }));
    expect(res.status).toBe(200);
    expect(classOf(A.CASH_PAYMENT_RECORDED)).toBe(CLASSES.MONEY);
    expect(auditLogger.logRequest).toHaveBeenCalledTimes(1);
    const [, action, resource, resourceId, details] = auditLogger.logRequest.mock.calls[0];
    expect(action).toBe('CASH_PAYMENT_RECORDED');
    expect(resource).toBe('payment');
    expect(resourceId).toBe(fake.rows('payments')[0].id);
    expect(details).toMatchObject({ assessmentSessionId: HOLD, clientId: IDS.client, psychologistId: IDS.therapist, amount: 5000 });
    expect(JSON.stringify(details)).not.toMatch(/Test Client|client@e2e\.test|\+91/);
  });
});
