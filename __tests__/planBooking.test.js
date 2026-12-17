/**
 * Story 8.2, requirement 7, koott-b half (R8; UJ-4 step 4; R12 one session-creation function;
 * AD-15): booking a session from a plan through POST /api/clients/book-remaining-session
 * (behind serializeByTherapist) with { package_id: <the plan purchase>, psychologist_id,
 * scheduled_date, scheduled_time }.
 *
 *   - books an individual 50-minute session through insertSessionRow (no catalogue package; the
 *     session joins the purchase: package_group_id; its price is the plan's price ÷ its sessions,
 *     to the paisa), and the purchase's remaining_sessions is one lower;
 *   - the first booking binds the plan to that therapist; after that only that therapist;
 *   - refusals, each changing nothing: an expired plan (400 PLAN_EXPIRED; a time after expires_at is
 *     in planExpiryIst.test.js), no sessions left (409 PLAN_USED_UP), a therapist the plan does not
 *     cover or not its bound therapist (403 PLAN_NOT_FOR_THERAPIST), another client's plan (403), a
 *     slot already taken (409, as today);
 *   - a cancelled plan session gives the session back to the plan, as package sessions do (no
 *     refund request: plan refunds are held).
 *
 * Written first: on the code before 8.2 a plan purchase (no catalogue package) made
 * bookRemainingSession throw (500) and bound nothing.
 * No network: Supabase is in memory.
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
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
jest.mock('../analytics/analytics.service', () => stub());
jest.mock('../utils/auditLogger', () => stub());

const path = require('path');
const journey = require('./support/journeyApp.cjs');

journey.setTestEnv();

const request = require('supertest');
const fake = require('./support/fakeSupabase.cjs');
const sessionCreation = require('../services/sessionCreationService');
const { IDS } = journey;

const quiet = jest.spyOn(console, 'log').mockImplementation(() => {});
const app = journey.buildApp({
  '/api/clients': journey.requireWithoutBabel(path.join(__dirname, '../routes/clients.js'), require, [path.join(__dirname, '../controllers/clientController.js')]),
});
quiet.mockRestore();

const id = (n) => `0e2e0823-0000-4000-8000-${String(n).padStart(12, '0')}`;
const T2 = id(2); // a second therapist, another type
const T3 = id(3); // a third, the covered type
const OTHER_USER = id(4);
const OTHER_CLIENT = id(5);
const PLAN = id(20);
const CP = id(30);
const PAYMENT = id(40);
const DAY = 24 * 60 * 60 * 1000;
const DATE = journey.istDate(5);
const TIME = '11:00:00';

const purchase = (over = {}) => ({
  id: CP, client_id: IDS.client, psychologist_id: null, package_id: null, plan_id: PLAN, payment_id: PAYMENT, package_type: null,
  session_count: 3, total_sessions: 3, remaining_sessions: 3, price: 4500, amount_paid: 4500, total_amount: 4500, status: 'active',
  purchased_at: new Date().toISOString(), validity_days: 45,
  valid_until: new Date(Date.now() + 45 * DAY).toISOString(), expires_at: new Date(Date.now() + 45 * DAY).toISOString(),
  plan_therapist_types: [],
  ...over,
});

const seed = (over = {}, { sessions = [] } = {}) => {
  const people = journey.seedPeople();
  people.psychologists = [
    { ...people.psychologists[0], specialist_category: 'counselling_psychologist' },
    { id: T2, first_name: 'Two', last_name: 'Therapist', email: 't2@e2e.test', is_active: true, individual_session_price: 2000, specialist_category: 'psychiatrist' },
    { id: T3, first_name: 'Three', last_name: 'Therapist', email: 't3@e2e.test', is_active: true, individual_session_price: 1800, specialist_category: 'counselling_psychologist' },
  ];
  people.users.push({ id: OTHER_USER, email: 'other@e2e.test', role: 'client', is_active: true });
  people.clients.push({ id: OTHER_CLIENT, user_id: OTHER_USER, first_name: 'Other', last_name: 'Client' });
  return fake.reset({
    ...people,
    plans: [{ id: PLAN, slug: 'wellbeing-45', name: 'Wellbeing 45', kind: 'package', price: 4500, session_count: 3, validity_days: 45, therapist_types: [], status: 'on_sale' }],
    payments: [{ id: PAYMENT, client_id: IDS.client, plan_id: PLAN, amount: 4500, status: 'success', session_type: 'plan', session_count: 3 }],
    client_packages: [purchase(over)],
    sessions,
    refund_requests: [],
  });
};

const book = (body = {}, userId = IDS.user) => request(app).post('/api/clients/book-remaining-session')
  .set('Authorization', `Bearer ${journey.tokenFor(userId, 'client')}`)
  .send({ package_id: CP, psychologist_id: IDS.therapist, scheduled_date: DATE, scheduled_time: TIME, ...body });

// Staff change the plan (as PUT /api/admin/plans/:id would), in the in-memory database.
const changePlan = (patch) => require('../config/supabase').supabaseAdmin.from('plans').update(patch).eq('id', PLAN);

const snapshot = () => JSON.stringify(['client_packages', 'sessions', 'payments', 'refund_requests'].map((t) => fake.rows(t)));
const expectNothingChanged = (before) => expect(snapshot()).toBe(before);

let insertSpy;
beforeEach(() => {
  seed();
  jest.clearAllMocks();
  ['log', 'warn', 'error', 'info'].forEach((m) => jest.spyOn(console, m).mockImplementation(() => {}));
  insertSpy = jest.spyOn(sessionCreation, 'insertSessionRow');
});
afterEach(async () => {
  await journey.settle();
  jest.restoreAllMocks();
});

describe('booking from a plan', () => {
  it('books an individual 50-minute session through the one session-creation function, one fewer left', async () => {
    const res = await book();
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);

    const sessions = fake.rows('sessions');
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      client_id: IDS.client, psychologist_id: IDS.therapist, package_id: null, package_group_id: CP, package_session_number: 1,
      scheduled_date: DATE, scheduled_time: TIME, status: 'booked', session_type: 'Individual Session', price: 1500, source: 'website',
    });
    expect(insertSpy).toHaveBeenCalledTimes(1);
    expect(insertSpy.mock.calls[0][1]).toMatchObject({ source: 'bookFromPlan', paidBy: { amount: 1500 } });
    expect(res.body.data.session).toMatchObject({ id: sessions[0].id });
    expect(res.body.data.packageInfo).toMatchObject({ totalSessions: 3, remainingSessions: 2 });

    const [cp] = fake.rows('client_packages');
    expect(cp).toMatchObject({ psychologist_id: IDS.therapist, remaining_sessions: 2 });
  });

  it('the per-session price is the plan\'s price ÷ its sessions, to the paisa', async () => {
    seed({ price: 1000, session_count: 3, total_sessions: 3, remaining_sessions: 3 });
    expect((await book()).status).toBe(200);
    expect(fake.rows('sessions')[0].price).toBe(333.33);
  });

  it('the first booking binds the plan to that therapist; another therapist is then refused', async () => {
    expect((await book()).status).toBe(200);
    expect(fake.rows('client_packages')[0].psychologist_id).toBe(IDS.therapist);
    const before = snapshot();
    const res = await book({ psychologist_id: T3, scheduled_date: journey.istDate(6) });
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ success: false, code: 'PLAN_NOT_FOR_THERAPIST' });
    expectNothingChanged(before);
  });

  it('a bound plan books with its therapist without naming them', async () => {
    seed({ psychologist_id: IDS.therapist });
    const res = await book({ psychologist_id: undefined });
    expect(res.status).toBe(200);
    expect(fake.rows('sessions')[0].psychologist_id).toBe(IDS.therapist);
  });

  it('two first bookings at once for two therapists: one binds and books, the other is refused', async () => {
    const [a, b] = await Promise.all([book(), book({ psychologist_id: T3 })]);
    expect([a.status, b.status].sort()).toEqual([200, 403]);
    expect(fake.rows('sessions')).toHaveLength(1);
    expect(fake.rows('client_packages')[0].psychologist_id).toBe(fake.rows('sessions')[0].psychologist_id);
    expect(fake.rows('client_packages')[0].remaining_sessions).toBe(2);
  });

  it('the last session booked twice at once: one books, the other 409 PLAN_USED_UP', async () => {
    seed({ psychologist_id: IDS.therapist, session_count: 1, total_sessions: 1, remaining_sessions: 1 });
    const [a, b] = await Promise.all([book(), book({ scheduled_date: journey.istDate(6) })]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect([a.body.code, b.body.code]).toContain('PLAN_USED_UP');
    expect(fake.rows('sessions')).toHaveLength(1);
    expect(fake.rows('client_packages')[0].remaining_sessions).toBe(0);
  });
});

describe('refusals change nothing', () => {
  it('an expired plan: 400 PLAN_EXPIRED', async () => {
    seed({ expires_at: new Date(Date.now() - 1000).toISOString(), valid_until: new Date(Date.now() - 1000).toISOString() });
    const before = snapshot();
    const res = await book();
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ success: false, code: 'PLAN_EXPIRED' });
    expectNothingChanged(before);
    expect(insertSpy).not.toHaveBeenCalled();
  });

  it('no sessions left: 409 PLAN_USED_UP', async () => {
    seed({ psychologist_id: IDS.therapist, session_count: 2, total_sessions: 2, remaining_sessions: 0 }, {
      sessions: [1, 2].map((n) => ({ id: id(60 + n), client_id: IDS.client, psychologist_id: IDS.therapist, package_id: null, package_group_id: CP, status: n === 1 ? 'completed' : 'booked', scheduled_date: journey.istDate(n), scheduled_time: '09:00:00' })),
    });
    const before = snapshot();
    const res = await book();
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ success: false, code: 'PLAN_USED_UP' });
    expectNothingChanged(before);
  });

  it('a therapist of a type the plan does not cover: 403 PLAN_NOT_FOR_THERAPIST, the plan stays unbound', async () => {
    seed({ plan_therapist_types: ['counselling_psychologist'] });
    const before = snapshot();
    const res = await book({ psychologist_id: T2 });
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ success: false, code: 'PLAN_NOT_FOR_THERAPIST' });
    expectNothingChanged(before);
  });

  it('a covered type books (empty types = any therapist; the plan row\'s later types do not matter)', async () => {
    seed({ plan_therapist_types: ['counselling_psychologist'] });
    await changePlan({ therapist_types: ['psychiatrist'] }); // changed after the purchase
    const res = await book({ psychologist_id: T3 });
    expect(res.status).toBe(200);
    expect(fake.rows('client_packages')[0].psychologist_id).toBe(T3);
  });

  it('another client\'s plan: 403, nothing changed', async () => {
    const before = snapshot();
    const res = await book({}, OTHER_USER);
    expect(res.status).toBe(403);
    expect(res.body.success).toBe(false);
    expectNothingChanged(before);
  });

  it('an unbound plan with no therapist named: 400, nothing changed', async () => {
    const before = snapshot();
    const res = await book({ psychologist_id: undefined });
    expect(res.status).toBe(400);
    expectNothingChanged(before);
  });

  it('a slot already taken: 409 as today, the plan stays unbound and full', async () => {
    seed({}, { sessions: [{ id: id(70), client_id: OTHER_CLIENT, psychologist_id: IDS.therapist, status: 'booked', scheduled_date: DATE, scheduled_time: TIME }] });
    const before = snapshot();
    const res = await book();
    expect(res.status).toBe(409);
    expectNothingChanged(before);
  });

  it('a slot taken at the insert (unique violation): 409, the binding and the count are given back', async () => {
    fake.failNext('sessions', 'insert', { code: '23505', message: 'duplicate key value violates unique constraint "sessions_no_double_booking"' });
    const before = snapshot();
    const res = await book();
    expect(res.status).toBe(409);
    expectNothingChanged(before);
  });
});

describe('cancelling a plan session gives it back, as a package session', () => {
  it('a cancelled session (24 h or more ahead) asks for no refund, and the plan can book again', async () => {
    seed({ psychologist_id: IDS.therapist, session_count: 1, total_sessions: 1, remaining_sessions: 1 });
    expect((await book()).status).toBe(200);
    expect((await book({ scheduled_date: journey.istDate(6) })).body.code).toBe('PLAN_USED_UP');

    const [session] = fake.rows('sessions');
    const cancel = await request(app).put(`/api/clients/sessions/${session.id}/cancel`)
      .set('Authorization', `Bearer ${journey.tokenFor(IDS.user, 'client')}`).send({});
    expect(cancel.status).toBe(200);
    expect(fake.rows('refund_requests')).toHaveLength(0);

    const again = await book({ scheduled_date: journey.istDate(6) });
    expect(again.status).toBe(200);
    expect(fake.rows('sessions').filter((s) => s.status === 'booked')).toHaveLength(1);
  });
});
