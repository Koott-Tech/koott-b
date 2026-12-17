/**
 * Story 8.2, requirement 7 (R8; 12.3's IST rule): a plan session cannot be booked for a time after
 * the plan's expires_at (400 PLAN_EXPIRED, nothing changed). The session's date and time are an
 * India wall time (utils/istDate.istWallTime), compared with expires_at as instants, so the answer
 * is the same on a UTC server and an IST laptop: this file is in `npm run test:zones`.
 *
 * Written first: on the code before 8.2 a plan purchase made bookRemainingSession throw (500).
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
const { IDS } = journey;

const quiet = jest.spyOn(console, 'log').mockImplementation(() => {});
const app = journey.buildApp({
  '/api/clients': journey.requireWithoutBabel(path.join(__dirname, '../routes/clients.js'), require, [path.join(__dirname, '../controllers/clientController.js')]),
});
quiet.mockRestore();

const CP = '0e2e0824-0000-4000-8000-000000000030';
const PLAN = '0e2e0824-0000-4000-8000-000000000020';
const DATE = journey.istDate(5);
// The plan ends at 10:30 IST on DATE (05:00 UTC).
const EXPIRES = `${DATE}T05:00:00.000Z`;

const seed = () => fake.reset({
  ...journey.seedPeople(),
  plans: [{ id: PLAN, slug: 'wellbeing-45', name: 'Wellbeing 45', kind: 'package', price: 4500, session_count: 3, validity_days: 45, therapist_types: [], status: 'on_sale' }],
  client_packages: [{
    id: CP, client_id: IDS.client, psychologist_id: null, package_id: null, plan_id: PLAN, payment_id: null, session_count: 3, total_sessions: 3,
    remaining_sessions: 3, price: 4500, status: 'active', purchased_at: new Date().toISOString(), validity_days: 45, valid_until: EXPIRES, expires_at: EXPIRES,
    plan_therapist_types: [],
  }],
  sessions: [],
});

const book = (time) => request(app).post('/api/clients/book-remaining-session')
  .set('Authorization', `Bearer ${journey.tokenFor(IDS.user, 'client')}`)
  .send({ package_id: CP, psychologist_id: IDS.therapist, scheduled_date: DATE, scheduled_time: time });

beforeEach(() => {
  seed();
  ['log', 'warn', 'error', 'info'].forEach((m) => jest.spyOn(console, m).mockImplementation(() => {}));
});
afterEach(async () => {
  await journey.settle();
  jest.restoreAllMocks();
});

describe('a time after expires_at (IST wall time against the instant)', () => {
  it('11:00 IST on the last day, after the 10:30 IST end: 400 PLAN_EXPIRED, nothing changed', async () => {
    const before = JSON.stringify([fake.rows('client_packages'), fake.rows('sessions')]);
    const res = await book('11:00:00');
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ success: false, code: 'PLAN_EXPIRED' });
    expect(JSON.stringify([fake.rows('client_packages'), fake.rows('sessions')])).toBe(before);
  });

  it('10:00 IST on the last day, before the end: booked', async () => {
    const res = await book('10:00:00');
    expect(res.status).toBe(200);
    expect(fake.rows('sessions')).toHaveLength(1);
  });

  it('10:30 IST, exactly at the end: booked (on or before)', async () => {
    const res = await book('10:30:00');
    expect(res.status).toBe(200);
  });
});
