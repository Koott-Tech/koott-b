/**
 * Story 8.2, requirement 6, koott-b half (R8; UJ-4 step 4): GET /api/clients/packages.
 *
 *   - a plan purchase is answered with plan_id, the plan's name and slug (plan_name, plan_slug),
 *     expires_at and the therapist types it covers (plan_therapist_types, empty = any), and its
 *     sessions counted from the sessions booked from it (package_group_id = the purchase), so
 *     remaining_sessions_for_booking is right for a plan;
 *   - therapist packages are listed exactly as today: the answer for a client with only therapist
 *     packages is deep-equal whether or not the rows carry 0053's columns (null on every therapist
 *     package once 0053 is applied).
 *
 * Written first: on the code before 8.2 a plan purchase had no plan_name / plan_slug and counted
 * none of its sessions, and 0053's null columns leaked into every therapist package's answer.
 * No network: Supabase is in memory.
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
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
const { IDS } = journey;

const quiet = jest.spyOn(console, 'log').mockImplementation(() => {});
const app = journey.buildApp({
  '/api/clients': journey.requireWithoutBabel(path.join(__dirname, '../routes/clients.js'), require, [path.join(__dirname, '../controllers/clientController.js')]),
});
quiet.mockRestore();

const id = (n) => `0e2e0822-0000-4000-8000-${String(n).padStart(12, '0')}`;
const PKG = id(1);
const CP = { pack: id(10), packOld: id(11), plan: id(12) };
const PLAN = id(20);
const PAYMENT = id(30);
const EXPIRES = '2027-02-01T05:00:00.000Z';

const therapistPackages = (with0053) => {
  const extra = with0053 ? { plan_id: null, payment_id: null, expires_at: null, plan_therapist_types: null } : {};
  return [
    {
      id: CP.pack, client_id: IDS.client, psychologist_id: IDS.therapist, package_id: PKG, package_type: 'package_3', session_count: 3, total_sessions: 3,
      remaining_sessions: 2, price: 4000, status: 'active', purchased_at: '2026-12-13T10:00:00+00:00', created_at: '2026-12-13T10:00:00+00:00',
      validity_days: 90, valid_until: '2027-03-13T10:00:00+00:00', ...extra,
    },
    {
      id: CP.packOld, client_id: IDS.client, psychologist_id: IDS.therapist, package_id: PKG, package_type: 'package_3', session_count: 3, total_sessions: 3,
      remaining_sessions: 0, price: 4000, status: 'active', purchased_at: '2026-10-01T10:00:00+00:00', created_at: '2026-10-01T10:00:00+00:00', ...extra,
    },
  ];
};
const packSessions = [
  { id: id(40), client_id: IDS.client, psychologist_id: IDS.therapist, package_id: PKG, package_group_id: CP.pack, status: 'completed', scheduled_date: '2026-12-14', created_at: '2026-12-13T10:00:00Z' },
  { id: id(41), client_id: IDS.client, psychologist_id: IDS.therapist, package_id: PKG, package_group_id: CP.packOld, status: 'completed', scheduled_date: '2026-10-02', created_at: '2026-10-01T10:00:00Z' },
  { id: id(42), client_id: IDS.client, psychologist_id: IDS.therapist, package_id: PKG, package_group_id: CP.packOld, status: 'completed', scheduled_date: '2026-10-09', created_at: '2026-10-01T10:00:00Z' },
  { id: id(43), client_id: IDS.client, psychologist_id: IDS.therapist, package_id: PKG, package_group_id: CP.packOld, status: 'booked', scheduled_date: '2026-10-16', created_at: '2026-10-01T10:00:00Z' },
];
const planPurchase = {
  id: CP.plan, client_id: IDS.client, psychologist_id: IDS.therapist, package_id: null, plan_id: PLAN, payment_id: PAYMENT, package_type: null,
  session_count: 3, total_sessions: 3, remaining_sessions: 1, price: 4500, amount_paid: 4500, total_amount: 4500, status: 'active',
  purchased_at: '2026-12-18T05:00:00+00:00', created_at: '2026-12-18T05:00:00+00:00', validity_days: 45, valid_until: EXPIRES, expires_at: EXPIRES,
  plan_therapist_types: ['counselling_psychologist'],
};
// Booked from the plan: no catalogue package, grouped under the purchase.
const planSessions = [
  { id: id(50), client_id: IDS.client, psychologist_id: IDS.therapist, package_id: null, package_group_id: CP.plan, status: 'completed', scheduled_date: '2026-12-20', created_at: '2026-12-18T06:00:00Z' },
  { id: id(51), client_id: IDS.client, psychologist_id: IDS.therapist, package_id: null, package_group_id: CP.plan, status: 'booked', scheduled_date: '2026-12-27', created_at: '2026-12-18T06:00:00Z' },
  { id: id(52), client_id: IDS.client, psychologist_id: IDS.therapist, package_id: null, package_group_id: CP.plan, status: 'cancelled', scheduled_date: '2026-12-24', created_at: '2026-12-18T06:00:00Z' },
];

const seed = ({ with0053 = false, plan = false, planOver = {}, sessions = true } = {}) => fake.reset({
  ...journey.seedPeople(),
  packages: [{ id: PKG, psychologist_id: IDS.therapist, package_type: 'package_3', session_count: 3, price: 4000, name: '3 sessions', description: 'Three' }],
  plans: [{ id: PLAN, slug: 'wellbeing-45', name: 'Wellbeing 45', kind: 'package', price: 4500, session_count: 3, validity_days: 45, therapist_types: [], status: 'retired' }],
  client_packages: [...therapistPackages(with0053), ...(plan ? [{ ...planPurchase, ...planOver }] : [])],
  sessions: [...packSessions, ...(plan && sessions ? planSessions : [])],
});

const getPackages = () => request(app).get('/api/clients/packages').set('Authorization', `Bearer ${journey.tokenFor(IDS.user, 'client')}`);

beforeEach(() => {
  ['log', 'warn', 'error', 'info'].forEach((m) => jest.spyOn(console, m).mockImplementation(() => {}));
});
afterEach(() => jest.restoreAllMocks());

describe('therapist packages are listed exactly as today', () => {
  it('the answer is deep-equal with or without 0053\'s columns on the rows', async () => {
    seed({ with0053: false });
    const today = await getPackages();
    seed({ with0053: true });
    const after = await getPackages();
    expect(today.status).toBe(200);
    expect(after.status).toBe(200);
    expect(after.body).toEqual(today.body);
    expect(today.body.data.clientPackages).toHaveLength(2);
    today.body.data.clientPackages.forEach((p) => {
      ['plan_id', 'plan_name', 'plan_slug', 'expires_at', 'plan_therapist_types', 'payment_id'].forEach((k) => expect(p).not.toHaveProperty(k));
    });
  });

  it('and a plan purchase beside them changes nothing in theirs', async () => {
    seed({ with0053: true });
    const alone = await getPackages();
    seed({ with0053: true, plan: true });
    const withPlan = await getPackages();
    const packs = withPlan.body.data.clientPackages.filter((p) => p.id !== CP.plan);
    expect(packs).toEqual(alone.body.data.clientPackages);
  });
});

describe('a plan purchase', () => {
  it('is answered with plan_id, the plan\'s name and slug, expires_at and the types it covers', async () => {
    seed({ with0053: true, plan: true });
    const res = await getPackages();
    const plan = res.body.data.clientPackages.find((p) => p.id === CP.plan);
    expect(plan).toMatchObject({
      plan_id: PLAN, plan_name: 'Wellbeing 45', plan_slug: 'wellbeing-45', expires_at: EXPIRES,
      plan_therapist_types: ['counselling_psychologist'], psychologist_id: IDS.therapist, package_id: null,
      validity_days: 45, valid_until: EXPIRES, total_sessions: 3, currency: 'INR',
    });
  });

  it('counts the sessions booked from it (a cancelled one is given back)', async () => {
    seed({ with0053: true, plan: true });
    const res = await getPackages();
    const plan = res.body.data.clientPackages.find((p) => p.id === CP.plan);
    expect(plan).toMatchObject({ completed_sessions: 1, remaining_sessions: 2, remaining_sessions_for_booking: 1, status: 'active' });
  });

  it('an unbound plan (no therapist yet) has psychologist null and every session left', async () => {
    seed({ with0053: true, plan: true, planOver: { psychologist_id: null }, sessions: false });
    const res = await getPackages();
    const plan = res.body.data.clientPackages.find((p) => p.id === CP.plan);
    expect(plan).toMatchObject({ psychologist_id: null, psychologist: null, remaining_sessions_for_booking: 3, completed_sessions: 0 });
  });
});
