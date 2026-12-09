/**
 * GET /api/payment/status/:transactionId tells the caller a payment's status, amount,
 * session id and dates. Who may read which payment:
 *   - a client: only payments on their own client row.
 *   - a therapist: only a payment whose session is theirs.
 *   - admin, superadmin, operations (admin Bookings area) and finance: any payment.
 *   - anyone else (hr, marketing, staff): none.
 * A payment the caller may not read answers 404 with the same body as an unknown
 * transaction id, so ids can't be probed. No token: 401.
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

const OTHER_USER = '0e2e0000-0000-4000-8000-0000000000e1';
const OTHER_CLIENT = '0e2e0000-0000-4000-8000-0000000000e2';
const ADMIN = '0e2e0000-0000-4000-8000-0000000000e3';
const FINANCE = '0e2e0000-0000-4000-8000-0000000000e4';
const HR = '0e2e0000-0000-4000-8000-0000000000e5';
const MARKETING = '0e2e0000-0000-4000-8000-0000000000e6';
const OTHER_THERAPIST = '0e2e0000-0000-4000-8000-0000000000e7';
const MY_SESSION = '0e2e0000-0000-4000-8000-0000000000f1';
const OTHER_SESSION = '0e2e0000-0000-4000-8000-0000000000f2';
const MY_TXN = 'TXN_MINE_0001';
const OTHER_TXN = 'TXN_OTHER_0002';
const UNSESSIONED_TXN = 'TXN_NOSESSION_0003';

const payment = (transactionId, clientId, sessionId, amount) => ({
  id: `pay-${transactionId}`, transaction_id: transactionId, client_id: clientId, session_id: sessionId,
  psychologist_id: IDS.therapist, amount, status: 'success',
  created_at: '2026-12-01T10:00:00.000Z', completed_at: '2026-12-01T10:05:00.000Z',
});

const seed = () => {
  const people = journey.seedPeople();
  people.users.push(
    { id: OTHER_USER, email: 'other@e2e.test', role: 'client', is_active: true },
    { id: ADMIN, email: 'admin@e2e.test', role: 'admin', is_active: true },
    { id: FINANCE, email: 'finance@e2e.test', role: 'finance', is_active: true },
    { id: HR, email: 'hr@e2e.test', role: 'hr', is_active: true },
    { id: MARKETING, email: 'marketing@e2e.test', role: 'marketing', is_active: true },
  );
  people.clients.push({ id: OTHER_CLIENT, user_id: OTHER_USER, first_name: 'Other', last_name: 'Client', email: 'other@e2e.test' });
  people.psychologists.push({ id: OTHER_THERAPIST, first_name: 'Other', last_name: 'Therapist', email: 'other-therapist@e2e.test', is_active: true });
  return fake.reset({
    ...people,
    sessions: [
      { id: MY_SESSION, client_id: IDS.client, psychologist_id: IDS.therapist, status: 'booked' },
      { id: OTHER_SESSION, client_id: OTHER_CLIENT, psychologist_id: OTHER_THERAPIST, status: 'booked' },
    ],
    payments: [
      payment(MY_TXN, IDS.client, MY_SESSION, 1500),
      payment(OTHER_TXN, OTHER_CLIENT, OTHER_SESSION, 2500),
      payment(UNSESSIONED_TXN, OTHER_CLIENT, null, 3500),
    ],
  });
};

const status = (txn, token) => {
  const r = request(app).get(`/api/payment/status/${txn}`);
  return token ? r.set('Authorization', `Bearer ${token}`) : r;
};
const as = (id, role) => journey.tokenFor(id, role);

const expectStatus = (res, amount, sessionId) => {
  expect(res.status).toBe(200);
  expect(res.body).toEqual({
    success: true,
    data: {
      status: 'success', amount, sessionId,
      createdAt: '2026-12-01T10:00:00.000Z', completedAt: '2026-12-01T10:05:00.000Z',
    },
  });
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

describe('GET /api/payment/status/:transactionId — a client', () => {
  it('reads their own payment (unchanged shape)', async () => {
    expectStatus(await status(MY_TXN, as(IDS.user, 'client')), 1500, MY_SESSION);
  });

  it("gets 404 for another client's payment, identical to an unknown id", async () => {
    const theirs = await status(OTHER_TXN, as(IDS.user, 'client'));
    const unknown = await status('TXN_DOES_NOT_EXIST', as(IDS.user, 'client'));
    expect(theirs.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(theirs.body).toEqual(unknown.body);
    expect(theirs.body).toEqual({ success: false, message: 'Payment not found' });
  });
});

describe('GET /api/payment/status/:transactionId — staff', () => {
  it.each([
    ['admin', ADMIN],
    ['operations', IDS.ops],
    ['finance', FINANCE],
  ])('%s reads any payment', async (role, id) => {
    expectStatus(await status(OTHER_TXN, as(id, role)), 2500, OTHER_SESSION);
    expectStatus(await status(UNSESSIONED_TXN, as(id, role)), 3500, null);
  });

  it.each([
    ['hr', HR],
    ['marketing', MARKETING],
  ])('%s gets 404', async (role, id) => {
    const res = await status(OTHER_TXN, as(id, role));
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ success: false, message: 'Payment not found' });
  });
});

describe('GET /api/payment/status/:transactionId — a therapist', () => {
  it('reads a payment for their own session', async () => {
    expectStatus(await status(MY_TXN, as(IDS.therapist, 'psychologist')), 1500, MY_SESSION);
  });

  it("gets 404 for another therapist's session's payment, and for one with no session", async () => {
    for (const txn of [OTHER_TXN, UNSESSIONED_TXN]) {
      const res = await status(txn, as(IDS.therapist, 'psychologist'));
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ success: false, message: 'Payment not found' });
    }
  });
});

describe('GET /api/payment/status/:transactionId — signed out', () => {
  it('answers 401', async () => {
    const res = await status(MY_TXN, null);
    expect(res.status).toBe(401);
  });
});
