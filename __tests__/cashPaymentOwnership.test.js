/**
 * POST /api/payment/cash ("pay at clinic" for an assessment) writes a payment row and books
 * the reserved assessment session for a client. Who that client is:
 *   - a client: always their own client row. A body clientId that names anyone else is
 *     refused 403 before anything is written (koott-f sends the client's own id; that works).
 *   - booking staff (admin, superadmin, operations — the admin Bookings area) may name a client.
 *   - any other role (therapist, finance, hr, ...) gets 403; no token gets 401.
 * The reserved assessment session must belong to that client too.
 *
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
const { IDS } = journey;

const quiet = jest.spyOn(console, 'log').mockImplementation(() => {});
const app = journey.buildApp({ '/api/payment': require('../routes/payment') });
quiet.mockRestore();

const OTHER_USER = '0e2e0000-0000-4000-8000-0000000000c1';
const OTHER_CLIENT = '0e2e0000-0000-4000-8000-0000000000c2';
const ADMIN = '0e2e0000-0000-4000-8000-0000000000c3';
const FINANCE = '0e2e0000-0000-4000-8000-0000000000c4';
const HR = '0e2e0000-0000-4000-8000-0000000000c5';
const ASSESSMENT = '0e2e0000-0000-4000-8000-0000000000c6';
const MY_HOLD = '0e2e0000-0000-4000-8000-0000000000d1';
const OTHER_HOLD = '0e2e0000-0000-4000-8000-0000000000d2';
const DATE = journey.istDate(5);
const TIME = '10:00:00';

const hold = (id, clientId, userId) => ({
  id, client_id: clientId, user_id: userId, assessment_id: ASSESSMENT, assessment_slug: 'adhd',
  psychologist_id: IDS.therapist, scheduled_date: DATE, scheduled_time: TIME, status: 'reserved', amount: 5000,
});

const seed = () => {
  const people = journey.seedPeople();
  people.users.push(
    { id: OTHER_USER, email: 'other@e2e.test', role: 'client', is_active: true },
    { id: ADMIN, email: 'admin@e2e.test', role: 'admin', is_active: true },
    { id: FINANCE, email: 'finance@e2e.test', role: 'finance', is_active: true },
    { id: HR, email: 'hr@e2e.test', role: 'hr', is_active: true },
  );
  people.clients.push({ id: OTHER_CLIENT, user_id: OTHER_USER, first_name: 'Other', last_name: 'Client', email: 'other@e2e.test' });
  return fake.reset({
    ...people,
    assessments: [{ id: ASSESSMENT, slug: 'adhd', assessment_price: 5000 }],
    assessment_sessions: [hold(MY_HOLD, IDS.client, IDS.user), hold(OTHER_HOLD, OTHER_CLIENT, OTHER_USER)],
    availability: [],
    payments: [],
  });
};

const body = (extra = {}) => ({
  scheduledDate: DATE,
  scheduledTime: TIME,
  psychologistId: IDS.therapist,
  amount: 5000,
  assessmentSessionId: MY_HOLD,
  assessmentType: 'assessment',
  paymentMethod: 'cash',
  ...extra,
});

const cash = (token) => {
  const r = request(app).post('/api/payment/cash');
  return token ? r.set('Authorization', `Bearer ${token}`) : r;
};
const as = (id, role) => journey.tokenFor(id, role);

const expectBooked = (res, sessionId, clientId) => {
  expect(res.status).toBe(200);
  expect(res.body).toMatchObject({ success: true, data: { assessmentSessionId: sessionId } });
  const pays = fake.rows('payments');
  expect(pays).toHaveLength(1);
  expect(pays[0]).toMatchObject({ client_id: clientId, status: 'cash', payment_method: 'cash', assessment_session_id: sessionId });
  expect(fake.rows('assessment_sessions').find((s) => s.id === sessionId).status).toBe('booked');
};
const expectNothingWritten = () => {
  expect(fake.rows('payments')).toHaveLength(0);
  expect(fake.rows('assessment_sessions')).toHaveLength(2);
  expect(fake.rows('assessment_sessions').every((s) => s.status === 'reserved')).toBe(true);
};

beforeEach(() => {
  seed();
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(async () => {
  await journey.settle();
  jest.restoreAllMocks();
});

describe('POST /api/payment/cash: a client', () => {
  it('books their own hold when koott-f sends their own clientId (unchanged)', async () => {
    const res = await cash(as(IDS.user, 'client')).send(body({ clientId: IDS.client }));
    expectBooked(res, MY_HOLD, IDS.client);
  });

  it('books their own hold with no clientId in the body', async () => {
    const res = await cash(as(IDS.user, 'client')).send(body());
    expectBooked(res, MY_HOLD, IDS.client);
  });

  it("is refused 403 naming another client's id, and nothing is written", async () => {
    const res = await cash(as(IDS.user, 'client')).send(body({ clientId: OTHER_CLIENT }));
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ success: false, message: 'You can only book and pay for yourself.' });
    expectNothingWritten();
  });

  it("is refused 403 settling another client's reserved session with their own id", async () => {
    const res = await cash(as(IDS.user, 'client')).send(body({ clientId: IDS.client, assessmentSessionId: OTHER_HOLD }));
    expect(res.status).toBe(403);
    expect(res.body.success).toBe(false);
    expectNothingWritten();
  });
});

describe('POST /api/payment/cash: staff', () => {
  it.each([
    ['operations', IDS.ops],
    ['admin', ADMIN],
  ])('%s may record cash for a named client', async (role, id) => {
    const res = await cash(as(id, role)).send(body({ clientId: OTHER_CLIENT, assessmentSessionId: OTHER_HOLD }));
    expectBooked(res, OTHER_HOLD, OTHER_CLIENT);
  });

  it('booking staff must name the client (400)', async () => {
    const res = await cash(as(IDS.ops, 'operations')).send(body());
    expect(res.status).toBe(400);
    expectNothingWritten();
  });

  it("booking staff can't attach a client's hold to a different client", async () => {
    const res = await cash(as(IDS.ops, 'operations')).send(body({ clientId: IDS.client, assessmentSessionId: OTHER_HOLD }));
    expect(res.status).toBe(403);
    expectNothingWritten();
  });

  it.each([
    ['psychologist', IDS.therapist],
    ['finance', FINANCE],
    ['hr', HR],
  ])('%s is refused 403', async (role, id) => {
    const res = await cash(as(id, role)).send(body({ clientId: OTHER_CLIENT, assessmentSessionId: OTHER_HOLD }));
    expect(res.status).toBe(403);
    expect(res.body.success).toBe(false);
    expectNothingWritten();
  });
});

describe('POST /api/payment/cash: signed out', () => {
  it('answers 401 and writes nothing', async () => {
    const res = await cash(null).send(body({ clientId: IDS.client }));
    expect(res.status).toBe(401);
    expectNothingWritten();
  });
});
