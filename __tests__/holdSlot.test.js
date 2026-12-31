/**
 * POST /api/payment/hold-slot (31 Dec 2026 design update): a time is held while the client reads Review.
 *
 *   - free for the right length, by the same rule as create-order; 15 minutes; no order, no payment
 *   - one per client: again renews or moves it; create-order and a booking from a package end it
 *   - everybody else gets create-order's refusal; the client's own free times still show it
 *   - a hold without an order is ended by the clean-up without asking Razorpay
 *
 * The real routes and the real slot rules; Supabase is in memory, Razorpay is mocked.
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const mockRzp = { orders: { create: jest.fn(), fetchPayments: jest.fn(), fetch: jest.fn() }, payments: { fetch: jest.fn(), refund: jest.fn() } };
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

const path = require('path');
const journey = require('./support/journeyApp.cjs');

journey.setTestEnv();

const request = require('supertest');
const fake = require('./support/fakeSupabase.cjs');
const { IDS } = journey;

const quiet = jest.spyOn(console, 'log').mockImplementation(() => {});
const app = journey.buildApp({
  '/api/payment': require('../routes/payment'),
  '/api/availability': require('../routes/availability'),
  '/api/clients': journey.requireWithoutBabel(path.join(__dirname, '../routes/clients.js'), require, [path.join(__dirname, '../controllers/clientController.js')]),
});
quiet.mockRestore();

const id = (n) => `0e2e3112-0000-4000-8000-${String(n).padStart(12, '0')}`;
const OTHER = { user: id(1), client: id(2) };
const THIRD = { user: id(3), client: id(4) };
const T2 = id(5);
const PKG = { three: id(10), couple: id(11), plain: id(12) };
const PURCHASE = id(20);
const DATE = journey.istDate(6);
const HOURS = ['9:00 AM', '10:00 AM', '11:00 AM', '12:00 PM', '1:00 PM', '2:00 PM'];

const seed = () => {
  const people = journey.seedPeople();
  [OTHER, THIRD].forEach((p, i) => {
    people.users.push({ id: p.user, email: `other${i}@e2e.test`, role: 'client', is_active: true });
    people.clients.push({ id: p.client, user_id: p.user, first_name: 'Other', last_name: 'Client' });
  });
  people.psychologists.push({ ...people.psychologists[0], id: T2, email: 't2@e2e.test' });
  fake.reset({
    ...people,
    availability: [IDS.therapist, T2].map((t, i) => ({ id: id(30 + i), psychologist_id: t, date: DATE, is_available: true, time_slots: HOURS })),
    packages: [
      { id: PKG.three, psychologist_id: IDS.therapist, package_type: 'package_3', session_count: 3, price: 4000, name: '3 sessions' },
      { id: PKG.couple, psychologist_id: IDS.therapist, package_type: 'couple', session_count: 1, price: 2500, name: 'Couple' },
      { id: PKG.plain, psychologist_id: IDS.therapist, package_type: 'package', session_count: 3, price: 6000, name: 'Older' },
    ],
    client_packages: [{ id: PURCHASE, client_id: IDS.client, psychologist_id: IDS.therapist, package_id: PKG.three, package_type: 'package_3', total_sessions: 3, session_count: 3, remaining_sessions: 2, status: 'active' }],
  });
};

const as = (r, user = IDS.user, role = 'client') => (user ? r.set('Authorization', `Bearer ${journey.tokenFor(user, role)}`) : r);
const hold = (time, body = {}, user) => as(request(app).post('/api/payment/hold-slot'), user).send({ psychologistId: IDS.therapist, scheduledDate: DATE, scheduledTime: time, ...body });
const order = (time, user, body = {}) => as(request(app).post('/api/payment/create-order'), user).send({
  psychologistId: IDS.therapist, amount: 1500, packageId: 'individual', sessionType: 'Individual Session', clientName: 'Test Client', clientEmail: 'client@e2e.test', scheduledDate: DATE, scheduledTime: time, ...body,
});
const times = async (user, type = 'individual') => (await as(request(app).get(`/api/availability/public/psychologist/${IDS.therapist}/slots?startDate=${DATE}&endDate=${DATE}&type=${type}`), user)).body.data.days.flatMap((d) => d.slots.map((s) => s.time.slice(0, 5)));
const live = (client = IDS.client) => fake.rows('slot_locks').filter((l) => l.client_id === client && ['SLOT_HELD', 'PAYMENT_PENDING'].includes(l.status));

let n = 0;
beforeEach(() => {
  seed();
  require('../utils/cache').globalCache.clear();
  jest.clearAllMocks();
  mockRzp.orders.create.mockImplementation(async (o) => ({ id: `order_E2EHOLD${String(n += 1).padStart(5, '0')}`, amount: o.amount, currency: 'INR', receipt: o.receipt, status: 'created' }));
  ['log', 'warn', 'error', 'info'].forEach((m) => jest.spyOn(console, m).mockImplementation(() => {}));
});
afterEach(async () => { await journey.settle(); jest.restoreAllMocks(); });

it('holds a free time for 15 minutes, with no order, no payment and no word to Razorpay', async () => {
  const before = Date.now();
  const res = await hold('10:00');
  expect(res.status).toBe(200);
  expect(res.body).toEqual({ success: true, data: { slotHeldUntil: expect.stringMatching(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/) } });
  const left = Date.parse(res.body.data.slotHeldUntil) - before;
  expect(left).toBeGreaterThanOrEqual(15 * 60000);
  expect(left).toBeLessThan(15 * 60000 + 10000);
  expect(live()).toEqual([expect.objectContaining({ order_id: null, status: 'SLOT_HELD', session_minutes: 50, scheduled_time: '10:00:00' })]);
  expect(fake.rows('payments')).toHaveLength(0);
  expect(mockRzp.orders.create).not.toHaveBeenCalled();
});

it('another client is refused as by create-order, for the hold and for the order; their list hides the time, the holder\'s shows it', async () => {
  await hold('10:00');
  const taken = await hold('10:00', {}, OTHER.user);
  const orderTaken = await order('10:00', OTHER.user);
  expect([taken.status, orderTaken.status]).toEqual([409, 409]);
  expect(taken.body).toMatchObject({ success: false, code: 'SLOT_TAKEN', conflict: true, message: orderTaken.body.message });
  expect(orderTaken.body.code).toBe('SLOT_TAKEN');
  expect(live(OTHER.client)).toHaveLength(0);
  expect(await times(OTHER.user)).not.toContain('10:00');
  expect(await times(null)).not.toContain('10:00');
  expect(await times(IDS.user)).toContain('10:00');
});

it('the same client again renews it, or moves it, also to another therapist: never two', async () => {
  await hold('10:00');
  await hold('10:00');
  expect(live()).toHaveLength(1);
  expect((await hold('12:00')).status).toBe(200);
  expect(live().map((l) => l.scheduled_time)).toEqual(['12:00:00']);
  expect(await times(OTHER.user)).toContain('10:00');
  expect((await hold('9:00 AM', { psychologistId: T2 })).status).toBe(200);
  expect(live().map((l) => l.psychologist_id)).toEqual([T2]);
  // Two at once: at most one stays.
  await Promise.all([hold('11:00'), hold('13:00', { psychologistId: T2 }), hold('12:00')]);
  expect(live().length).toBeLessThanOrEqual(1);
});

it('a hold that is refused leaves the client the one they have', async () => {
  await hold('12:00', {}, OTHER.user);
  await hold('10:00');
  expect((await hold('12:00')).status).toBe(409);
  expect(live().map((l) => l.scheduled_time)).toEqual(['10:00:00']);
});

it('measures the time as create-order does: by the package, else by the length that is sent', async () => {
  fake.table('sessions').push({ id: id(40), psychologist_id: IDS.therapist, client_id: OTHER.client, status: 'booked', scheduled_date: DATE, scheduled_time: '10:00:00', session_type: 'Individual Session' });
  expect((await hold('9:00')).status).toBe(200); // 50 minutes and the break fit before 10:00
  for (const body of [{ packageId: PKG.couple }, { sessionMinutes: 80 }, { packageId: PKG.plain, sessionMinutes: 80 }]) {
    expect((await hold('9:00', body)).body.code).toBe('SLOT_TAKEN');
  }
  const [couple] = await times(IDS.user, 'couple');
  expect((await hold(couple, { packageId: PKG.couple })).status).toBe(200);
  expect(live()).toEqual([expect.objectContaining({ session_minutes: 80 })]);
  expect((await hold('10:00')).body.code).toBe('SLOT_TAKEN'); // a session is there
  expect((await hold('10:30')).body.code).toBe('SLOT_TAKEN'); // not a start of the therapist
});

it('refuses what is not a time to hold, and who may not', async () => {
  const bad = [[{ scheduledDate: 'tomorrow' }, 400], [{ scheduledTime: '' }, 400], [{ psychologistId: 'x' }, 400], [{ sessionMinutes: 47 }, 400], [{ packageId: id(99) }, 400], [{ packageId: 'x' }, 400], [{ psychologistId: id(98) }, 404]];
  for (const [body, status] of bad) expect([body, (await hold('10:00', body)).status]).toEqual([body, status]);
  expect((await hold('10:00', {}, null)).status).toBe(401);
  expect((await as(request(app).post('/api/payment/hold-slot'), IDS.ops, 'operations').send({ psychologistId: IDS.therapist, scheduledDate: DATE, scheduledTime: '10:00' })).status).toBe(403);
  expect(fake.rows('slot_locks')).toHaveLength(0);
});

describe('what takes its place', () => {
  it.each([['the same time', '10:00'], ['another time', '12:00']])('create-order for %s: one hold is left, with its order, and one payment', async (_n, time) => {
    await hold('10:00');
    const res = await order(time);
    expect(res.status).toBe(200);
    expect(res.body.data.slotHeldUntil).toBeTruthy();
    expect(live()).toEqual([expect.objectContaining({ order_id: res.body.data.orderId, scheduled_time: expect.stringMatching(`^${time}`) })]);
    expect(fake.rows('payments').map((p) => p.status)).toEqual(['pending']);
  });

  it('back on Review after an order: the order, its hold and its payment stay as they are, and the next order replaces them', async () => {
    const first = (await order('10:00')).body.data.orderId;
    expect((await hold('10:00')).status).toBe(200);
    expect(live().map((l) => l.order_id).sort()).toEqual([first, null].sort());
    expect(fake.rows('payments')).toEqual([expect.objectContaining({ status: 'pending', razorpay_order_id: first })]);
    const second = (await order('10:00')).body.data.orderId;
    expect(live().map((l) => l.order_id)).toEqual([second]);
    expect(fake.rows('payments').map((p) => p.status).sort()).toEqual(['failed', 'pending']);
  });

  it.each([['the same time', '10:00'], ['another time', '12:00']])('a session from a package at %s is booked, and the hold is over', async (_n, time) => {
    await hold('10:00', { packageId: PKG.three });
    const res = await as(request(app).post('/api/clients/book-remaining-session')).send({ package_id: PURCHASE, scheduled_date: DATE, scheduled_time: time });
    expect([res.status, res.body.message]).toEqual([200, res.body.message]);
    expect(fake.rows('sessions')).toHaveLength(1);
    expect(live()).toHaveLength(0);
  });

  it('somebody else\'s hold still refuses a session from a package', async () => {
    await hold('10:00', {}, OTHER.user);
    const res = await as(request(app).post('/api/clients/book-remaining-session')).send({ package_id: PURCHASE, scheduled_date: DATE, scheduled_time: '10:00' });
    expect([res.status, res.body.code]).toEqual([409, 'SLOT_TAKEN']);
  });
});

it('it ends by itself: the time is free again, and the clean-up closes the row without Razorpay or a payment', async () => {
  await hold('10:00');
  const row = fake.table('slot_locks')[0];
  row.created_at = new Date(Date.now() - 16 * 60000).toISOString();
  const { releaseExpiredSlots } = require('../services/slotLockService');
  await releaseExpiredSlots();
  expect(live()).toHaveLength(1); // 15 minutes old but renewed: the time it ends at decides
  row.slot_expires_at = new Date(Date.now() - 1000).toISOString();
  expect(await times(OTHER.user)).toContain('10:00');
  expect(await releaseExpiredSlots()).toMatchObject({ success: true, released: 1, paymentsUpdated: 0 });
  expect(live()).toHaveLength(0);
  expect(mockRzp.orders.fetchPayments).not.toHaveBeenCalled();
});

it('a client can ask 40 times in 15 minutes', async () => {
  const codes = [];
  for (let i = 0; i < 41; i += 1) codes.push((await hold('10:00', {}, THIRD.user)).status);
  expect(codes.slice(0, 40).every((c) => c === 200)).toBe(true);
  expect(codes[40]).toBe(429);
});
