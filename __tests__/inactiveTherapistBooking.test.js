/**
 * A switched-off therapist (psychologists.is_active = false, e.g. the two added from the live
 * koott.in pages) can't be paid for, held or booked by a client; neither can an id that
 * doesn't exist. Every new-booking entry point answers 404 { code: 'THERAPIST_NOT_BOOKABLE' }
 * before any Razorpay order, slot lock, payment row or session is written
 * (utils/bookableTherapist.js). Paths for work the client already paid for (reschedule,
 * package, credit) answer 409 { code: 'THERAPIST_NO_LONGER_AVAILABLE' } with what to do next.
 * An active therapist, or one with is_active null (older rows), is unchanged.
 *
 * No network: Supabase is in memory, Razorpay's SDK is mocked.
 */
const path = require('path');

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

const journey = require('./support/journeyApp.cjs');

journey.setTestEnv();

const request = require('supertest');
const fake = require('./support/fakeSupabase.cjs');
const { IDS } = journey;

const quiet = jest.spyOn(console, 'log').mockImplementation(() => {});
const app = journey.buildApp({
  '/api/payment': require('../routes/payment'),
  '/api/clients': journey.requireWithoutBabel(path.join(__dirname, '../routes/clients.js'), require, [path.join(__dirname, '../controllers/clientController.js')]),
});
quiet.mockRestore();

const INACTIVE = '0e2e0000-0000-4000-8000-0000000000f1';
const MISSING = '0e2e0000-0000-4000-8000-0000000000f9';
const PKG_INACTIVE = '0e2e0000-0000-4000-8000-0000000000f2';
const CLIENT_PKG = '0e2e0000-0000-4000-8000-0000000000f3';
const SESSION = '0e2e0000-0000-4000-8000-0000000000f4';
const DATE = journey.istDate(5);
const TIME = '10:00:00';
const ORDER = 'order_INACTIVE001';

const asClient = (r) => r.set('Authorization', `Bearer ${journey.tokenFor(IDS.user, 'client')}`);

const seed = ({ sessionTherapist = INACTIVE, payments = [], therapists = [] } = {}) => {
  const people = journey.seedPeople();
  people.psychologists.push(...therapists);
  people.psychologists.push({
    id: INACTIVE, first_name: 'Off', last_name: 'Therapist', individual_session_price: 1500, is_active: false,
  });
  return fake.reset({
    ...people,
    packages: [{ id: PKG_INACTIVE, psychologist_id: INACTIVE, package_type: 'package_3', session_count: 3, price: 4000 }],
    client_packages: [{ id: CLIENT_PKG, client_id: IDS.client, package_id: PKG_INACTIVE, psychologist_id: INACTIVE, total_sessions: 3, remaining_sessions: 2, status: 'active' }],
    sessions: [{ id: SESSION, client_id: IDS.client, psychologist_id: sessionTherapist, status: 'booked', scheduled_date: journey.istDate(6), scheduled_time: '11:00:00', session_type: 'Individual Session', price: 1500 }],
    payments,
    coupons: [{ id: 'c1', code: 'TENOFF', discount_type: 'percentage', discount_value: 10, is_active: true }],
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

const expectRefused = (res) => {
  expect(res.status).toBe(404);
  expect(res.body).toMatchObject({ success: false, code: 'THERAPIST_NOT_BOOKABLE' });
  expect(res.body.message).toMatch(/not taking bookings/);
};
const expectNoLongerAvailable = (res, kind) => {
  const { NO_LONGER_AVAILABLE_MESSAGES } = require('../utils/bookableTherapist');
  expect(res.status).toBe(409);
  expect(res.body).toMatchObject({ success: false, code: 'THERAPIST_NO_LONGER_AVAILABLE', message: NO_LONGER_AVAILABLE_MESSAGES[kind] });
};
const expectNothingWritten = () => {
  expect(mockRzp.orders.create).not.toHaveBeenCalled();
  expect(fake.rows('slot_locks')).toHaveLength(0);
  expect(fake.rows('payments')).toHaveLength(0);
};

beforeEach(() => {
  seed();
  jest.clearAllMocks();
  mockRzp.orders.create.mockImplementation(async (opts) => ({ id: ORDER, amount: opts.amount, currency: 'INR', receipt: opts.receipt, status: 'created' }));
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(async () => {
  await journey.settle();
  jest.restoreAllMocks();
});

describe('POST /api/payment/create-order', () => {
  const createOrder = (body) => asClient(request(app).post('/api/payment/create-order')).send(body);

  it('refuses a single session with an inactive therapist: no Razorpay order, lock or payment', async () => {
    expectRefused(await createOrder(orderBody({ psychologistId: INACTIVE })));
    expectNothingWritten();
  });

  it('refuses a package with an inactive therapist', async () => {
    expectRefused(await createOrder(orderBody({ psychologistId: INACTIVE, packageId: PKG_INACTIVE, amount: 4000 })));
    expectNothingWritten();
  });

  it('refuses an inactive therapist with a coupon too', async () => {
    expectRefused(await createOrder(orderBody({ psychologistId: INACTIVE, couponCode: 'TENOFF' })));
    expectNothingWritten();
  });

  it('refuses a therapist that does not exist the same way', async () => {
    expectRefused(await createOrder(orderBody({ psychologistId: MISSING })));
    expectNothingWritten();
  });

  it('still books an active therapist (order, hold, pending payment)', async () => {
    const res = await createOrder(orderBody());
    expect(res.status).toBe(200);
    expect(mockRzp.orders.create).toHaveBeenCalledTimes(1);
    expect(fake.rows('slot_locks')).toHaveLength(1);
    expect(fake.rows('payments')).toHaveLength(1);
  });

  it('cancels the Razorpay order if the therapist is switched off before the hold', async () => {
    // The controller's check passes; the therapist is switched off before holdSlot checks.
    const { supabaseAdmin } = require('../config/supabase');
    mockRzp.orders.create.mockImplementation(async (opts) => {
      await supabaseAdmin.from('psychologists').update({ is_active: false }).eq('id', IDS.therapist);
      return { id: ORDER, amount: opts.amount, currency: 'INR', receipt: opts.receipt, status: 'created' };
    });
    const res = await createOrder(orderBody());
    expectRefused(res);
    expect(mockRzp.orders.cancel).toHaveBeenCalledWith(ORDER);
    expect(fake.rows('slot_locks')).toHaveLength(0);
    expect(fake.rows('payments')).toHaveLength(0);
  });
});

describe('POST /api/payment/cash', () => {
  // Staff record cash (story 12.1: a client is refused cash outright, before this check).
  it('refuses an inactive therapist before writing a payment', async () => {
    const res = await request(app).post('/api/payment/cash').set('Authorization', `Bearer ${journey.tokenFor(IDS.ops, 'operations')}`).send({
      psychologistId: INACTIVE, clientId: IDS.client, amount: 1500, scheduledDate: DATE, scheduledTime: TIME,
      assessmentSessionId: '0e2e0000-0000-4000-8000-0000000000f5',
    });
    expectRefused(res);
    expect(fake.rows('payments')).toHaveLength(0);
  });
});

describe('slotLockService.holdSlot', () => {
  const { holdSlot } = require('../services/slotLockService');
  const hold = (psychologistId) => holdSlot({ psychologistId, clientId: IDS.client, scheduledDate: DATE, scheduledTime: TIME, orderId: ORDER });

  it('will not hold an inactive or unknown therapist', async () => {
    for (const id of [INACTIVE, MISSING]) {
      const r = await hold(id);
      expect(r).toMatchObject({ success: false, notBookable: true, code: 'THERAPIST_NOT_BOOKABLE' });
    }
    expect(fake.rows('slot_locks')).toHaveLength(0);
  });

  it('holds an active therapist as before', async () => {
    const r = await hold(IDS.therapist);
    expect(r.success).toBe(true);
    expect(fake.rows('slot_locks')).toHaveLength(1);
  });
});

describe('client booking routes', () => {
  it('reserve-slot refuses an inactive therapist', async () => {
    const res = await asClient(request(app).post('/api/clients/reserve-slot'))
      .send({ psychologist_id: INACTIVE, scheduled_date: DATE, scheduled_time: TIME });
    expectRefused(res);
    expect(fake.rows('sessions')).toHaveLength(1); // only the seeded one
  });

  it('book-remaining-session (package redemption) refuses an inactive therapist, telling the client to contact the team', async () => {
    const res = await asClient(request(app).post('/api/clients/book-remaining-session'))
      .send({ package_id: CLIENT_PKG, scheduled_date: DATE, scheduled_time: TIME });
    expectNoLongerAvailable(res, 'package');
    expect(res.body.message).toMatch(/contact our team/);
    expect(fake.rows('sessions')).toHaveLength(1);
  });

  it('book-session-with-credit refuses an inactive therapist, telling the client to contact the team', async () => {
    seed({ payments: [{
      id: 'p-credit', transaction_id: 'TXN_CREDIT', client_id: IDS.client, psychologist_id: INACTIVE,
      status: 'pending', razorpay_payment_id: 'pay_x', session_id: null, amount: 1500,
    }] });
    const res = await asClient(request(app).post('/api/clients/book-session-with-credit'))
      .send({ psychologist_id: INACTIVE, scheduled_date: DATE, scheduled_time: TIME, transaction_id: 'TXN_CREDIT' });
    expectNoLongerAvailable(res, 'credit');
    expect(fake.rows('sessions')).toHaveLength(1);
  });

  it('reschedule refuses to move a session onto an inactive therapist\'s calendar, pointing at Change therapist', async () => {
    const res = await asClient(request(app).put(`/api/clients/sessions/${SESSION}/reschedule`))
      .send({ new_date: journey.istDate(9), new_time: '12:00:00', psychologist_id: INACTIVE });
    expectNoLongerAvailable(res, 'reschedule');
    expect(res.body.message).toMatch(/Change therapist/);
    const [s] = fake.rows('sessions');
    expect(s.scheduled_date).toBe(journey.istDate(6));
  });

  it('switch-therapist refuses an inactive therapist (existing guard)', async () => {
    seed({ sessionTherapist: IDS.therapist });
    const res = await asClient(request(app).post(`/api/clients/sessions/${SESSION}/switch-therapist`))
      .send({ psychologist_id: INACTIVE, new_date: journey.istDate(9), new_time: '12:00:00' });
    expect(res.status).toBe(404);
    expect(fake.rows('sessions')[0].psychologist_id).toBe(IDS.therapist);
  });

  it('switch-therapist refuses a therapist who is not shown on koott.in, and takes the same one once shown', async () => {
    const to = '0e2e0000-0000-4000-8000-0000000000f6';
    const ask = async (shown) => {
      seed({ sessionTherapist: IDS.therapist, therapists: [{ id: to, first_name: 'Not', last_name: 'Shown', individual_session_price: 1500, is_active: true, shown_on_site: shown }] });
      return asClient(request(app).post(`/api/clients/sessions/${SESSION}/switch-therapist`))
        .send({ psychologist_id: to, new_date: journey.istDate(9), new_time: '12:00:00' });
    };
    const refused = await ask(false);
    expect([refused.status, refused.body.message]).toEqual([404, 'That therapist is not available.']);
    expect(fake.rows('sessions')[0].psychologist_id).toBe(IDS.therapist);
    expect((await ask(true)).status).toBe(200);
    expect(fake.rows('sessions')[0].psychologist_id).toBe(to);
  });

  it('assessment reserve-slot refuses an inactive therapist', async () => {
    const res = await asClient(request(app).post('/api/clients/assessments/reserve-slot'))
      .send({ psychologist_id: INACTIVE, scheduled_date: DATE, scheduled_time: TIME, assessment_slug: 'adhd' });
    expectRefused(res);
    expect(fake.rows('assessment_sessions')).toHaveLength(0);
  });
});

describe('assessment reschedule (client)', () => {
  const ASSESS = '0e2e0000-0000-4000-8000-0000000000f6';
  const OTHER_INACTIVE = '0e2e0000-0000-4000-8000-0000000000f7';
  const seedAssessment = (therapist) => {
    const { supabaseAdmin } = require('../config/supabase');
    return Promise.all([
      supabaseAdmin.from('assessment_sessions').insert({
        id: ASSESS, client_id: IDS.client, psychologist_id: therapist, status: 'booked',
        scheduled_date: journey.istDate(6), scheduled_time: '11:00:00',
      }),
      supabaseAdmin.from('psychologists').insert({ id: OTHER_INACTIVE, first_name: 'Other', last_name: 'Off', is_active: false }),
    ]);
  };
  const move = (body) => asClient(request(app).put(`/api/clients/assessments/sessions/${ASSESS}/reschedule`))
    .send({ new_date: journey.istDate(9), new_time: '12:00:00', ...body });

  it('with their own switched-off therapist: 409, contact our team', async () => {
    await seedAssessment(INACTIVE);
    const res = await move({});
    expectNoLongerAvailable(res, 'assessment');
    expect(fake.rows('assessment_sessions')[0].scheduled_date).toBe(journey.istDate(6));
  });

  it('onto a different switched-off therapist: plain 404 not bookable', async () => {
    await seedAssessment(IDS.therapist);
    expectRefused(await move({ psychologist_id: OTHER_INACTIVE }));
    expect(fake.rows('assessment_sessions')[0].psychologist_id).toBe(IDS.therapist);
  });
});

describe('is_active null (older rows) is bookable, like login and the rest of the code', () => {
  const { checkBookableTherapist } = require('../utils/bookableTherapist');
  const setActive = async (value) => {
    const { supabaseAdmin } = require('../config/supabase');
    await supabaseAdmin.from('psychologists').update({ is_active: value }).eq('id', IDS.therapist);
  };

  it('checkBookableTherapist: null and true pass; false and missing refuse', async () => {
    await setActive(null);
    expect((await checkBookableTherapist(IDS.therapist)).ok).toBe(true);
    await setActive(true);
    expect((await checkBookableTherapist(IDS.therapist)).ok).toBe(true);
    expect(await checkBookableTherapist(INACTIVE)).toMatchObject({ ok: false, status: 404, body: { code: 'THERAPIST_NOT_BOOKABLE' } });
    expect(await checkBookableTherapist(MISSING)).toMatchObject({ ok: false, status: 404, body: { code: 'THERAPIST_NOT_BOOKABLE' } });
    expect(await checkBookableTherapist(INACTIVE, { paid: 'package' }))
      .toMatchObject({ ok: false, status: 409, body: { code: 'THERAPIST_NO_LONGER_AVAILABLE' } });
  });

  it('create-order books a therapist whose is_active is null', async () => {
    await setActive(null);
    const res = await asClient(request(app).post('/api/payment/create-order')).send(orderBody());
    expect(res.status).toBe(200);
    expect(fake.rows('slot_locks')).toHaveLength(1);
  });

  it('holdSlot holds a therapist whose is_active is null', async () => {
    await setActive(null);
    const { holdSlot } = require('../services/slotLockService');
    const r = await holdSlot({ psychologistId: IDS.therapist, clientId: IDS.client, scheduledDate: DATE, scheduledTime: TIME, orderId: ORDER });
    expect(r.success).toBe(true);
  });
});
