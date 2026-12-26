/**
 * Story 5.8: staff change a plan while a client pays for it. The client gets what stood in their order: the
 * number of sessions, the type and the validity (utils/orderedPlan.js), and every screen says that number.
 * Red before: a client who paid for 3 sessions got 5, 2 or 1.
 * No network: Supabase is in memory, Razorpay is a stand-in. The real database: guardsPlans.js ("sessions 3 to …").
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const mockRzp = { orders: { create: jest.fn(), cancel: jest.fn(async () => ({})) }, payments: { fetch: jest.fn(), refund: jest.fn() } };
jest.mock('razorpay', () => jest.fn(() => mockRzp));
jest.mock('../utils/sessionSlots', () => ({ ...jest.requireActual('../utils/sessionSlots'), checkSlotBookable: jest.fn(async () => ({ ok: true })) }));
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/emailService', () => stub());
jest.mock('../utils/whatsapp', () => stub());
jest.mock('../utils/meetLinkService', () => require('./support/fakeSupabase.cjs').stubModule({ generateSessionMeetLink: jest.fn(async () => ({ success: true, meetLink: 'https://meet.google.com/abc-defg-hij', eventId: 'ev1', method: 'oauth' })) }));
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
  '/api/clients': journey.requireWithoutBabel(path.join(__dirname, '../routes/clients.js'), require, [path.join(__dirname, '../controllers/clientController.js')]),
  '/api/admin': require('../routes/admin'),
});
quiet.mockRestore();
const { noteOf, asOrdered, orderedPlan, soldPlans, typeOfSize } = require('../utils/orderedPlan');
const { recordPurchase } = require('../services/sessionCreationService');
const { packageOf } = require('../utils/packageRefunds');
const { assertClientPackageHasAvailableSlot } = require('../services/packageService');

const id = (n) => `0e2e5800-0000-4000-8000-${String(n).padStart(12, '0')}`;
const PKG = id(1); const SESSION = id(2); const PAY = id(3); const ORDER = 'order_E2E58COUNT001';
const PLAN = { id: PKG, psychologist_id: IDS.therapist, package_type: 'package_3', session_count: 3, price: 3900, name: '3 sessions', validity_days: 90, is_active: true };
const db = () => require('../config/supabase').supabaseAdmin;
const asClient = (r) => r.set('Authorization', `Bearer ${journey.tokenFor(IDS.user, 'client')}`);
const change = (values) => db().from('packages').update(values).eq('id', PKG);

const paidFor = (note) => ({
  id: PAY, session_id: SESSION, client_id: IDS.client, psychologist_id: IDS.therapist, package_id: PKG, amount: 3900, currency: 'INR', status: 'success',
  razorpay_order_id: ORDER, razorpay_params: { notes: {}, ...(note && { ordered_plan: note }) }, created_at: '2026-12-01T00:00:00Z',
});
const seed = ({ plan = {}, note = noteOf(PLAN), ...more } = {}) => fake.reset({
  ...journey.seedPeople(), packages: [{ ...PLAN, ...plan }], client_packages: [], slot_locks: [], refund_requests: [], receipts: [],
  sessions: [{ id: SESSION, client_id: IDS.client, psychologist_id: IDS.therapist, package_id: PKG, payment_id: PAY, status: 'booked', session_type: 'Package Session', session_count: 1, price: 3900, scheduled_date: journey.istDate(6), scheduled_time: '11:00:00', created_at: '2026-12-01T00:00:00Z' }],
  payments: [paidFor(note)], ...more,
});
const record = () => recordPurchase({ clientId: IDS.client, psychologistId: IDS.therapist, packageId: PKG, sessionId: SESSION, price: 3900 });
const purchase = () => fake.rows('client_packages')[0];

beforeEach(() => { jest.clearAllMocks(); jest.spyOn(console, 'log').mockImplementation(() => {}); });

test('the order keeps the plan as it stands, in our own row and not in Razorpay’s notes', async () => {
  seed({ sessions: [], payments: [] });
  mockRzp.orders.create.mockResolvedValue({ id: ORDER, amount: 390000, currency: 'INR' });
  const r = await asClient(request(app).post('/api/payment/create-order')).send({
    psychologistId: IDS.therapist, scheduledDate: journey.istDate(6), scheduledTime: '11:00:00', packageId: PKG, sessionType: 'Package Session', amount: 3900, clientName: 'Test Client', clientEmail: 'client@e2e.test',
  });
  expect(r.status).toBe(200);
  expect(fake.rows('payments')[0].razorpay_params.ordered_plan).toEqual({ id: PKG, name: '3 sessions', package_type: 'package_3', session_count: 3, validity_days: 90 });
  expect(JSON.stringify(mockRzp.orders.create.mock.calls)).not.toMatch(/ordered_plan|validity/);
});

describe('what is recorded', () => {
  it.each([[5, 'package_5'], [2, 'package_2'], [1, 'individual']])('the plan has %i sessions by then: 3, as ordered', async (sessions, type) => {
    seed({ plan: { session_count: sessions, package_type: type, validity_days: 30 } });
    expect(await record()).not.toBe(false);
    expect(purchase()).toMatchObject({ package_id: PKG, package_type: 'package_3', total_sessions: 3, remaining_sessions: 2, validity_days: 90 });
    expect(fake.rows('sessions')[0]).toMatchObject({ package_group_id: SESSION, session_count: 3 });
  });

  test('the plan is gone from the database: a purchase without a plan, of 3', async () => {
    seed({ packages: [] });
    expect(await recordPurchase({ clientId: IDS.client, psychologistId: IDS.therapist, packageId: null, sessionId: SESSION, price: 3900 })).not.toBe(false);
    expect(purchase()).toMatchObject({ package_id: null, package_type: 'package_3', total_sessions: 3 });
  });

  test('one session ordered, a plan of 3 by then: no purchase', async () => {
    seed({ note: noteOf({ ...PLAN, session_count: 1, package_type: 'individual' }) });
    expect(await record()).not.toBe(false);
    expect(fake.rows('client_packages')).toHaveLength(0);
  });

  test('an order from before does not say: as the plan is, as today', async () => {
    seed({ note: null, plan: { session_count: 5, package_type: 'package_5' } });
    await record();
    expect(purchase()).toMatchObject({ package_type: 'package_5', total_sessions: 5 });
  });
});

test('a booking that stayed half done, its plan of one session by then: the repair records 3', async () => {
  seed({ plan: { session_count: 1, package_type: 'individual' }, session_work: [], whatsapp_messages: [] });
  const { findHalfDone, repair } = require('../services/halfDoneBookings');
  const { bookings } = await findHalfDone();
  expect(bookings.map((b) => b.wants.includes('purchase'))).toEqual([true]);
  expect((await repair(bookings[0])).done).toContain('the package is recorded');
  expect(purchase()).toMatchObject({ total_sessions: 3 });
});

describe('from the order to the booking', () => {
  const PLACE = { psychologistId: IDS.therapist, scheduledDate: journey.istDate(6), scheduledTime: '11:00:00', packageId: PKG, sessionType: 'Package Session', amount: 3900, clientName: 'Test Client', clientEmail: 'client@e2e.test' };
  const mail = require('../utils/emailService');
  it.each([['changed to 5', () => change({ session_count: 5, package_type: 'package_5' })], ['gone', async () => {
    await db().from('packages').delete().eq('id', PKG);
    await db().from('payments').update({ package_id: null }).eq('razorpay_order_id', ORDER); // on delete set null
  }]])('the booking email says of 3, the plan %s', async (_name, happens) => {
    seed({ sessions: [], payments: [], session_work: [] });
    mockRzp.orders.create.mockResolvedValue({ id: ORDER, amount: 390000, currency: 'INR' });
    expect((await asClient(request(app).post('/api/payment/create-order')).send(PLACE)).status).toBe(200);
    await happens();
    const paid = await request(app).post('/api/payment/success').send({ razorpay_order_id: ORDER, razorpay_payment_id: 'pay_E2E58', razorpay_signature: journey.checkoutSignature(ORDER, 'pay_E2E58') });
    expect(paid.status).toBe(200);
    for (let i = 0; i < 100 && !mail.sendSessionConfirmation.mock.calls.length; i += 1) await journey.settle();
    expect(mail.sendSessionConfirmation.mock.calls[0][0].packageInfo).toMatchObject({ totalSessions: 3, remainingSessions: 3, packageType: 'package_3' });
  });

  it.each([[3, 1, 'Package Session'], [1, 3, 'Individual Session']])('booked with a credit: ordered %i, the plan has %i now: %s', async (ordered, now, type) => {
    const of = (n) => ({ session_count: n, package_type: n > 1 ? `package_${n}` : 'individual' });
    seed({ plan: of(now), sessions: [], payments: [{ ...paidFor(noteOf({ ...PLAN, ...of(ordered) })), session_id: null, session_type: null, status: 'pending', transaction_id: 'TXN_58', razorpay_payment_id: 'pay_58' }] });
    const r = await asClient(request(app).post('/api/clients/book-session-with-credit')).send({ psychologist_id: IDS.therapist, scheduled_date: PLACE.scheduledDate, scheduled_time: PLACE.scheduledTime, transaction_id: 'TXN_58' });
    expect(r.status).toBe(200);
    expect(fake.rows('sessions')[0].session_type).toBe(type);
    expect(fake.rows('client_packages')).toHaveLength(ordered > 1 ? 1 : 0);
  });
});

describe('the sessions that follow', () => {
  const book = () => assertClientPackageHasAvailableSlot(db(), IDS.client, { ...PLAN, ...fake.rows('packages')[0] });
  const more = async (n) => { for (let i = 0; i < n; i += 1) await db().from('sessions').insert({ id: id(20 + i), client_id: IDS.client, psychologist_id: IDS.therapist, package_id: PKG, status: 'booked', package_group_id: SESSION, session_count: 3, package_session_number: i + 2 }); };

  it.each([[5], [2]])('a plan of %i by then: a third may be booked, a fourth may not', async (sessions) => {
    seed({ plan: { session_count: sessions, package_type: `package_${sessions}` } });
    await record();
    await more(1);
    expect((await book()).ok).toBe(true);
    await more(2);
    expect((await book()).ok).toBe(false);
  });

  test('bought again, 3 ordered and 5 by then: this order counts for 3, not for 5', async () => {
    seed({ plan: { session_count: 5, package_type: 'package_5' } });
    await record();
    const again = { ...paidFor(noteOf(PLAN)), id: id(4), session_id: null };
    const check = () => assertClientPackageHasAvailableSlot(db(), IDS.client, fake.rows('packages')[0], { purchasePaymentId: again.id, payment: again });
    await more(4);
    expect((await check()).ok).toBe(true); // 5 of 6
    await db().from('sessions').insert({ id: id(30), client_id: IDS.client, psychologist_id: IDS.therapist, package_id: PKG, status: 'booked' });
    expect(await check()).toMatchObject({ ok: false, used: 6, limit: 6 });
  });

  test('the client’s list says 3, and 2 left', async () => {
    seed();
    await record();
    await change({ session_count: 5, package_type: 'package_5' });
    const { clientPackages: [p] } = (await asClient(request(app).get('/api/clients/packages'))).body.data;
    expect(p).toMatchObject({ total_sessions: 3, remaining_sessions_for_booking: 2, package: { session_count: 3, package_type: 'package_3' } });
  });

  test('a single session whose plan has 3 today brings no free package', async () => {
    seed({ note: noteOf({ ...PLAN, session_count: 1, package_type: 'individual' }) });
    expect(await packageOf(fake.rows('sessions')[0])).toBeNull(); // given back: all of what was paid
    const { clientPackages } = (await asClient(request(app).get('/api/clients/packages'))).body.data;
    expect(clientPackages.filter((p) => p.total_sessions > 1)).toEqual([]);
    expect(fake.rows('client_packages').filter((p) => p.total_sessions > 1)).toEqual([]);
  });

  test('a part given back is a third, whatever the plan says now', async () => {
    seed({ plan: { session_count: 5, package_type: 'package_5' } });
    await record();
    expect(await packageOf(fake.rows('sessions')[0])).toMatchObject({ total: 3 });
  });
});

describe('what is read', () => {
  const asOps = (r) => r.set('Authorization', `Bearer ${journey.tokenFor(IDS.ops, 'operations')}`);
  test('the client’s sessions and one session, and staff’s open packages: 3, not the 5 of today', async () => {
    seed({ plan: { session_count: 5, package_type: 'package_5' } });
    await record();
    const list = await asClient(request(app).get('/api/clients/sessions'));
    expect((list.body.data.sessions || list.body.data)[0].package).toMatchObject({ session_count: 3, package_type: 'package_3', total_sessions: 3 });
    const one = await asClient(request(app).get(`/api/clients/sessions/${SESSION}`));
    expect((one.body.data.session || one.body.data).package).toMatchObject({ session_count: 3, total_sessions: 3 });
    const staff = await asOps(request(app).get('/api/admin/bookings/packages-with-remaining'));
    expect(JSON.stringify(staff.body)).toMatch(/package_3/);
    expect(JSON.stringify(staff.body)).not.toMatch(/package_5/);
  });

  it.each([['package_5', 'package_3'], ['couple_package_5', 'couple_package_3'], ['psychiatry_15_package_5', 'psychiatry_15_package_3'], ['individual', 'package_3'], ['couple', 'couple'], [null, null]])('%s, sold as 3: %s', (type, as) => {
    expect(typeOfSize(type, 3)).toBe(as);
  });

  test('asOrdered', () => {
    const now = { ...PLAN, session_count: 5, package_type: 'package_5', price: 6500 };
    expect(asOrdered(now, paidFor(noteOf(PLAN)))).toMatchObject({ id: PKG, session_count: 3, package_type: 'package_3', price: 6500 });
    expect(asOrdered(now, paidFor(null))).toBe(now);
    expect(asOrdered(null, paidFor(null))).toBeNull();
    expect(asOrdered(null, paidFor(noteOf(PLAN)))).toMatchObject({ id: null, session_count: 3 });
    expect(orderedPlan({ razorpay_params: { ordered_plan: { session_count: 'x' } } })).toBeNull();
  });

  test('soldPlans: by the purchase, by the order, or as it is now', async () => {
    seed({ note: noteOf({ ...PLAN, session_count: 1, package_type: 'individual', name: 'Single' }) });
    const now = { ...PLAN, session_count: 5, package_type: 'couple_package_5' };
    const sold = await soldPlans([
      { id: 'a', package_id: PKG, package_group_id: 'g', session_count: 3 },
      { id: 'b', package_id: PKG, payment_id: PAY },
      { id: 'c', package_id: PKG },
      { id: 'd', package_id: null },
    ], [now]);
    expect(sold.get('a')).toMatchObject({ session_count: 3, package_type: 'couple_package_3', name: 'Package (3 sessions)' });
    expect(sold.get('b')).toMatchObject({ session_count: 1, package_type: 'individual', name: 'Single' });
    expect(sold.get('c')).toEqual(now);
    expect(sold.has('d')).toBe(false);
  });
});
