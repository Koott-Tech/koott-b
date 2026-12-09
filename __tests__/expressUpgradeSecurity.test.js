/**
 * Story 13.6, requirement 1: the two security checks the Express 5 upgrade could break,
 * written on Express 4 before any package moves, through the real server.js over HTTP.
 *
 * 1. The staff clients-only limit. utils/staffRoles.clientsOnly makes a non-admin's
 *    GET /api/admin/users and /api/admin/search/users list clients only. If that limit is
 *    lost (Express 5 reads req.query fresh, so a write to it does not stick), an Operations
 *    user asking for ?role=admin, or for no role, would get staff logins back.
 * 2. The Razorpay webhook's signature over the exact raw bytes, through server.js's own
 *    express.json parser: the bytes Razorpay signed book the session; a bad signature, or a
 *    signature over the re-serialised JSON instead of the bytes sent, is refused with 401
 *    and books nothing.
 *
 * No network: Supabase is in memory (support/fakeSupabase.cjs), Razorpay's SDK is mocked,
 * .env is not read (dotenv is mocked), and server.js never listens (support/serverApp.cjs).
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));

// Each test goes through the whole server.js stack (parsers, limiters, uploads, several
// requests per test); on a busy runner (seen in Linux Docker with 9 workers) Jest's 5 s
// default is too short for that. A real hang still fails, at 30 s.
jest.setTimeout(30000);
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const mockRzp = {
  orders: { create: jest.fn(), cancel: jest.fn(async () => ({})) },
  payments: { fetch: jest.fn(), refund: jest.fn(), fetchMultipleRefund: jest.fn(async () => ({ items: [] })) },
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

const request = require('supertest');
const journey = require('./support/journeyApp.cjs');
const fake = require('./support/fakeSupabase.cjs');

const { IDS } = journey;
let app;
let srv; // the one listening server for this file (support/serverApp.cjs)

const ADMIN_ID = '0e2e0000-0000-4000-8000-0000000000a1';
const FINANCE_ID = '0e2e0000-0000-4000-8000-0000000000f1';
const OTHER_CLIENT_USER = '0e2e0000-0000-4000-8000-0000000000c1';

/** People of every kind, so a list that is not limited to clients shows it. */
const seedStaffAndClients = () => {
  const base = journey.seedPeople();
  return {
    ...base,
    users: [
      ...base.users,
      { id: ADMIN_ID, email: 'admin@e2e.test', role: 'admin', is_active: true, created_at: '2026-12-01T00:00:00Z' },
      { id: FINANCE_ID, email: 'finance@e2e.test', role: 'finance', is_active: true, created_at: '2026-12-02T00:00:00Z' },
      { id: OTHER_CLIENT_USER, email: 'client2@e2e.test', role: 'client', is_active: true, created_at: '2026-12-03T00:00:00Z' },
    ],
    clients: [
      ...base.clients,
      { id: '0e2e0000-0000-4000-8000-0000000000c2', user_id: OTHER_CLIENT_USER, first_name: 'Second', last_name: 'Client', created_at: '2026-12-03T00:00:00Z' },
    ],
  };
};

beforeAll(() => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  app = require('./support/serverApp.cjs').loadServer(require);
});
beforeAll(async () => { srv = await require('./support/serverApp.cjs').listen(app); });
afterAll(() => require('./support/serverApp.cjs').close(srv));
afterAll(() => jest.restoreAllMocks());

beforeEach(() => {
  fake.reset(seedStaffAndClients());
  jest.clearAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(async () => {
  await journey.settle();
});

const opsToken = () => journey.tokenFor(IDS.ops, 'operations');
const adminToken = () => journey.tokenFor(ADMIN_ID, 'admin');
const STAFF_EMAILS = ['admin@e2e.test', 'finance@e2e.test', 'ops@e2e.test'];
const asOps = (url) => request(srv).get(url).set('Authorization', `Bearer ${opsToken()}`);

describe('requirement 1a: a non-admin staff role lists and searches clients only', () => {
  it.each([
    ['?role=admin'],
    ['?role=finance&search=e2e'],
    [''],
  ])('GET /api/admin/users%s as Operations returns clients only', async (qs) => {
    const res = await asOps(`/api/admin/users${qs}`);
    expect(res.status).toBe(200);
    const users = res.body.data.users;
    expect(users.length).toBeGreaterThan(0);
    users.forEach((u) => expect(u.role).toBe('client'));
    expect(users.map((u) => u.email)).not.toEqual(expect.arrayContaining([expect.stringMatching(/^(admin|finance|ops)@/)]));
  });

  it.each([
    ['?query=e2e&role=admin'],
    ['?query=e2e'],
  ])('GET /api/admin/search/users%s as Operations returns clients only', async (qs) => {
    const res = await asOps(`/api/admin/search/users${qs}`);
    expect(res.status).toBe(200);
    const users = res.body.data.users;
    expect(users.length).toBeGreaterThan(0);
    users.forEach((u) => expect(u.role).toBe('client'));
    STAFF_EMAILS.forEach((e) => expect(users.map((u) => u.email)).not.toContain(e));
  });

  it('an admin asking for ?role=admin still gets admins (the limit is for non-admins only)', async () => {
    const res = await request(srv).get('/api/admin/users?role=admin').set('Authorization', `Bearer ${adminToken()}`);
    expect(res.status).toBe(200);
    expect(res.body.data.users.map((u) => u.email)).toEqual(['admin@e2e.test']);
  });
});

// ── 1b: the Razorpay webhook through server.js's own parser ──────────────────
const DATE = journey.istDate(5);
const TIME = '10:00:00';
const ORDER = 'order_E2EUPGRADE01';
const PAY = 'pay_E2EUPGRADE01';

const capturedEvent = () => ({
  entity: 'event',
  event: 'payment.captured',
  payload: { payment: { entity: { id: PAY, order_id: ORDER, amount: 150000, currency: 'INR', status: 'captured', method: 'upi', fee: 3540, tax: 540 } } },
});

const createOrder = () => request(srv)
  .post('/api/payment/create-order')
  .set('Authorization', `Bearer ${journey.tokenFor(IDS.user, 'client')}`)
  .send({
    psychologistId: IDS.therapist, amount: 1500, packageId: 'individual', sessionType: 'Individual Session',
    sessionMode: 'video', sessionPlace: 'online', clientName: 'Test Client', clientEmail: 'client@e2e.test',
    clientPhone: '+919999999999', scheduledDate: DATE, scheduledTime: TIME,
  });

const sendWebhook = (raw, signature) => request(srv)
  .post('/api/payment/webhook')
  .set('Content-Type', 'application/json')
  .set('x-razorpay-event-id', `evt_upgrade_${Math.random().toString(36).slice(2)}`)
  .set('x-razorpay-signature', signature)
  .send(raw);

describe('requirement 1b: the webhook is checked over the exact raw bytes (real server.js parser)', () => {
  beforeEach(async () => {
    mockRzp.orders.create.mockImplementation(async (opts) => ({ id: ORDER, amount: opts.amount, currency: 'INR', receipt: opts.receipt, status: 'created' }));
    const order = await createOrder();
    expect(order.status).toBe(200);
  });

  it('a webhook signed over the exact bytes sent books the session', async () => {
    // Pretty-printed on purpose: JSON.stringify(req.body) would give different bytes.
    const raw = JSON.stringify(capturedEvent(), null, 2);
    const hook = await sendWebhook(raw, journey.webhookSignature(raw));
    expect(hook.status).toBe(200);
    expect(hook.body).toMatchObject({ success: true, message: 'Payment processed and session created' });
    expect(fake.rows('sessions')).toHaveLength(1);
    expect(fake.rows('payments')[0].status).toBe('success');
  });

  it('a bad signature is refused with 401 and books nothing', async () => {
    const raw = JSON.stringify(capturedEvent(), null, 2);
    const hook = await sendWebhook(raw, journey.webhookSignature(raw, 'not-the-webhook-secret'));
    expect(hook.status).toBe(401);
    expect(fake.rows('sessions')).toHaveLength(0);
    expect(fake.rows('payments')[0].status).toBe('pending');
  });

  it('a signature over the re-serialised JSON (not the bytes sent) is refused with 401 and books nothing', async () => {
    const raw = JSON.stringify(capturedEvent(), null, 2);
    const reserialised = JSON.stringify(JSON.parse(raw));
    expect(reserialised).not.toBe(raw);
    const hook = await sendWebhook(raw, journey.webhookSignature(reserialised));
    expect(hook.status).toBe(401);
    expect(fake.rows('sessions')).toHaveLength(0);
    expect(fake.rows('payments')[0].status).toBe('pending');
  });
});
