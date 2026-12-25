/**
 * GET /api/payment/booking-status/:orderId is public: the page after a payment polls it, for a guest
 * too. The session's date, time and Meet link go only to the signed-in client who owns the booking
 * (story 6.1). For everybody else these five fields are missing, not null, and the rest is as before.
 *
 * No network: Supabase is in memory.
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
jest.mock('razorpay', () => jest.fn(() => ({ orders: { create: jest.fn() }, payments: { fetch: jest.fn() } })));
// These tests make more calls than one visitor may in 15 minutes; the limit is not what they look at.
jest.mock('express-rate-limit', () => Object.assign(() => (req, res, next) => next(), jest.requireActual('express-rate-limit')));
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/emailService', () => stub());
jest.mock('../utils/whatsapp', () => stub());
jest.mock('../utils/meetLinkService', () => stub());
jest.mock('../utils/userInteractionLogger', () => stub());
jest.mock('../services/sessionReminderService', () => stub());
jest.mock('../services/receiptService', () => stub());
jest.mock('../analytics/analytics.service', () => stub());

const journey = require('./support/journeyApp.cjs');

journey.setTestEnv();

const jwt = require('jsonwebtoken');
const request = require('supertest');
const fake = require('./support/fakeSupabase.cjs');
const { IDS } = journey;

const quiet = jest.spyOn(console, 'log').mockImplementation(() => {});
const app = journey.buildApp({ '/api/payment': require('../routes/payment') });
quiet.mockRestore();

const id = (n) => `0e2e0000-0000-4000-8000-0000000000${n}`;
const [SESSION, OTHER_USER, OTHER_CLIENT, ADMIN, OLD_CLIENT] = ['f1', 'e1', 'e2', 'e3', 'e4'].map(id);
const ORDER = 'order_Owner00001';
const TIME = { scheduledDate: '2026-12-29', scheduledTime: '11:00:00' };
const LINK = 'https://meet.google.com/made-up-one';

const PUBLIC = { id: 'pay-1', status: 'success', amount: 1500, currency: 'INR', paidAt: '2026-12-24T10:01:00.000Z' };
const seed = ({ lock = true, client = IDS.client, link = LINK, session = true } = {}) => {
  const people = journey.seedPeople();
  people.users.push({ id: OTHER_USER, email: 'other@e2e.test', role: 'client', is_active: true }, { id: ADMIN, email: 'admin@e2e.test', role: 'admin', is_active: true });
  people.clients.push({ id: OTHER_CLIENT, user_id: OTHER_USER, first_name: 'Other' }, { id: OLD_CLIENT, user_id: null, first_name: 'Old' });
  const slot = { psychologist_id: IDS.therapist, client_id: client, scheduled_date: TIME.scheduledDate, scheduled_time: TIME.scheduledTime };
  fake.reset({
    ...people,
    sessions: session ? [{ id: SESSION, ...slot, status: 'booked', google_meet_link: link, session_type: 'individual', package_id: null }] : [],
    payments: [{ id: 'pay-1', razorpay_order_id: ORDER, client_id: client, psychologist_id: IDS.therapist, session_id: session ? SESSION : null, status: 'success', amount: 1500, created_at: '2026-12-24T10:00:00.000Z', completed_at: '2026-12-24T10:01:00.000Z', razorpay_params: { notes: TIME } }],
    slot_locks: lock ? [{ id: 'lock-1', order_id: ORDER, ...slot, status: session ? 'SESSION_CREATED' : 'PAYMENT_SUCCESS' }] : [],
  });
};

const ask = (token, as = 'Authorization') => {
  const r = request(app).get(`/api/payment/booking-status/${ORDER}`);
  if (!token) return r;
  return as === 'Cookie' ? r.set('Cookie', `koott_session=${token}`) : r.set('Authorization', `Bearer ${token}`);
};
const owner = () => journey.tokenFor(IDS.user, 'client');
const FULL = { ...TIME, meetLink: LINK };

beforeEach(() => { ['log', 'warn', 'error'].forEach((k) => jest.spyOn(console, k).mockImplementation(() => {})); });
afterEach(() => jest.restoreAllMocks());

/** With a held slot, and for a payment from before slots were held. */
describe.each([['with its slot', true], ['without one', false]])('a booking %s', (_, lock) => {
  beforeEach(() => seed({ lock }));

  it.each(['Cookie', 'Authorization'])('the owner sees the time and the link (%s)', async (as) => {
    const { status, body } = await ask(owner(), as);
    expect(status).toBe(200);
    expect(body.data.session).toEqual({ id: SESSION, status: 'booked', ...FULL, session_type: 'individual', package_id: null });
    expect(body.data.slotDetails).toEqual({ psychologistId: IDS.therapist, ...TIME });
  });

  it.each([
    ['a guest', () => null],
    ['another client', () => journey.tokenFor(OTHER_USER, 'client')],
    ['staff', () => journey.tokenFor(ADMIN, 'admin')],
    ['the therapist', () => journey.tokenFor(IDS.therapist, 'psychologist')],
    ['a sign-in that is not ours', () => jwt.sign({ userId: IDS.user, role: 'client' }, 'another-key-that-is-long-enough-000')],
    ['an expired sign-in of the owner', () => jwt.sign({ userId: IDS.user, role: 'client' }, process.env.JWT_SECRET, { expiresIn: -10 })],
    ['something that is no sign-in', () => 'nonsense'],
  ])('%s sees that it was paid, and neither time nor link', async (__, token) => {
    const full = (await ask(owner())).body;
    const { status, body } = await ask(token());
    expect(status).toBe(200);
    expect(body.data.session).toEqual({ id: SESSION, status: 'booked', session_type: 'individual', package_id: null });
    expect(body.data.slotDetails).toEqual({ psychologistId: IDS.therapist });
    expect(JSON.stringify(body)).not.toMatch(/2026-12-29|11:00|meet\.google/);
    // Nothing else changed.
    expect(body).toEqual({ ...full, data: { ...full.data, session: body.data.session, slotDetails: body.data.slotDetails } });
    expect(body.data).toMatchObject({ status: 'COMPLETED', payment: PUBLIC });
  });
});

it('the owner sees null while the link is being made', async () => {
  seed({ link: null });
  expect((await ask(owner())).body.data.session).toMatchObject({ ...TIME, meetLink: null });
  expect((await ask()).body.data.session).not.toHaveProperty('meetLink');
});

it('the payment says its currency and when it was paid, with and without a session, and never "completed_at"', async () => {
  for (const session of [true, false]) {
    seed({ session });
    const { payment } = (await ask()).body.data;
    expect(payment).toEqual(PUBLIC);
  }
});

it('before the session is there, a guest gets no time either', async () => {
  seed({ session: false });
  const { body } = await ask();
  expect(body.data).toMatchObject({ status: 'PAYMENT_SUCCESS', session: null, slotDetails: { psychologistId: IDS.therapist } });
  expect(JSON.stringify(body)).not.toMatch(/2026-12-29|11:00/);
  expect((await ask(owner())).body.data.slotDetails).toEqual({ psychologistId: IDS.therapist, ...TIME });
});

it('a client from before, who signs in with the client row itself, owns their booking', async () => {
  seed({ client: OLD_CLIENT });
  expect((await ask(journey.tokenFor(OLD_CLIENT, 'client'))).body.data.session).toMatchObject(FULL);
  expect((await ask(owner())).body.data.session).not.toHaveProperty('scheduledTime');
});

it('a client row that has a login is not opened by the row\'s own id', async () => {
  seed();
  expect((await ask(journey.tokenFor(IDS.client, 'client'))).body.data.session).not.toHaveProperty('scheduledTime');
});

it('a payment without a client belongs to nobody', async () => {
  seed({ client: null });
  expect((await ask(owner())).body.data.session).not.toHaveProperty('scheduledTime');
});

it('when the look-up of the client fails, the public answer comes and no error', async () => {
  seed();
  const { supabaseAdmin } = require('../config/supabase');
  const real = supabaseAdmin.from;
  jest.spyOn(supabaseAdmin, 'from').mockImplementation((table) => { if (table === 'clients') throw new Error('made up'); return real.call(supabaseAdmin, table); });
  const { status, body } = await ask(owner());
  expect([status, body.data.status, 'scheduledTime' in body.data.session]).toEqual([200, 'COMPLETED', false]);
});
