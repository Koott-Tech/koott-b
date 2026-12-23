/**
 * GET /api/clients/follow-up suggests only what the client can do: a therapist who takes new bookings,
 * or, at one who is not shown on koott.in, a session already paid for (then with the purchase to book
 * from, and times of that package's length). GET /api/clients/packages names the therapist of every
 * therapist's package. The real server.js on the in-memory fake Supabase.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.setTimeout(30000);
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
jest.mock('../utils/securityNotifications', () => require('./support/fakeSupabase.cjs').stubModule());

const request = require('supertest');
const jwt = require('jsonwebtoken');
const fake = require('./support/fakeSupabase.cjs');
const { loadServer, listen, close } = require('./support/serverApp.cjs');

const app = loadServer(require);
let srv;
beforeAll(async () => {
  ['log', 'warn', 'error'].forEach((k) => jest.spyOn(console, k).mockImplementation(() => {}));
  srv = await listen(app);
});
afterAll(() => { jest.restoreAllMocks(); return close(srv); });

const id = (n) => `02050000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [THERAPIST, OTHER, USER, CLIENT, PACK, PURCHASE, PLAN] = [1, 2, 10, 20, 40, 50, 70].map(id);
const DAY = 864e5;
const day = (n) => new Date(Date.now() + n * DAY).toISOString().slice(0, 10);

const session = (n, over) => ({ id: id(60 + n), client_id: CLIENT, psychologist_id: THERAPIST, status: 'completed', scheduled_date: day(-20 + n), scheduled_time: '10:00:00', session_type: 'individual', ...over });
const purchase = (over) => ({ id: PURCHASE, client_id: CLIENT, psychologist_id: THERAPIST, package_id: PACK, status: 'active', purchased_at: day(-30), created_at: day(-30), ...over });
const used = (n) => Array.from({ length: n }, (_, i) => session(i, { package_id: PACK, package_group_id: PURCHASE }));

function setUp({ therapist = {}, packageType = 'package_3', purchases = [], sessions = [session(0)] } = {}) {
  const person = (pid, over) => ({ id: pid, first_name: 'Test', last_name: 'Person', email: `f${pid.slice(-2)}@e2e.test`, designation: 'Psychologist', is_active: true, shown_on_site: true, ...over });
  fake.reset({
    users: [{ id: USER, email: 'follow-24@e2e.test', role: 'client', is_active: true }],
    clients: [{ id: CLIENT, user_id: USER, first_name: 'Client', last_name: 'Follow' }],
    psychologists: [person(THERAPIST, therapist), person(OTHER)],
    packages: [{ id: PACK, psychologist_id: THERAPIST, package_type: packageType, session_count: 3, price: 4000 }],
    client_packages: purchases,
    sessions,
    availability: [{ id: id(80), psychologist_id: THERAPIST, date: day(3), is_available: true, time_slots: ['10:00', '11:00', '12:00'] }],
  });
}
let ip = 0;
async function followUp() {
  const token = jwt.sign({ userId: USER, role: 'client', iat_ms: Date.now(), jti: 'follow-24' }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' });
  const res = await request(srv).get('/api/clients/follow-up').timeout(10000)
    .set('X-Forwarded-For', `198.51.100.${(ip += 1) % 250}`).set('Origin', 'http://localhost:3000').set('Authorization', `Bearer ${token}`);
  expect(res.status).toBe(200);
  return res.body.data;
}
const NOT_BOOKABLE = { suggest: false, reason: 'not_bookable' };
const HIDDEN = { shown_on_site: false };

test('a therapist who takes bookings is suggested as before, without a purchase', async () => {
  setUp({ purchases: [purchase()] });
  const answer = await followUp();
  expect(answer).toMatchObject({ suggest: true, package_id: null, therapist: { id: THERAPIST, name: 'Test Person', bookable: true } });
  expect(Object.keys(answer.therapist).sort()).toEqual(['bookable', 'designation', 'id', 'name', 'photo']);
  expect(answer.slots.length).toBeGreaterThan(0);
});

test.each([['hidden', HIDDEN], ['switched off', { is_active: false }]])('a %s therapist is not suggested when nothing is paid for', async (_, therapist) => {
  setUp({ therapist });
  expect(await followUp()).toEqual(NOT_BOOKABLE);
});

test('a hidden therapist with paid sessions left: the purchase to book from', async () => {
  setUp({ therapist: HIDDEN, purchases: [purchase()], sessions: used(2) });
  const answer = await followUp();
  expect(answer).toMatchObject({ suggest: true, package_id: PURCHASE, therapist: { id: THERAPIST, bookable: false } });
  expect(answer.slots.length).toBeGreaterThan(0);
});

test('the times are for the length of the package', async () => {
  setUp({ therapist: HIDDEN, purchases: [purchase()], sessions: used(1) });
  const individual = (await followUp()).slots.map((s) => s.time);
  setUp({ therapist: HIDDEN, packageType: 'couple_package_3', purchases: [purchase()], sessions: used(1) });
  const couple = (await followUp()).slots.map((s) => s.time);
  expect(couple.length).toBeGreaterThan(0);
  expect(couple).not.toEqual(individual);
  // An older couple's package is typed as any other: only its sessions say it (story 5.8).
  setUp({ therapist: HIDDEN, purchases: [purchase()], sessions: used(1).map((x) => ({ ...x, session_type: 'Couple Session' })) });
  expect((await followUp()).slots.map((s) => s.time)).toEqual(couple);
});

test.each([
  ['every session is used', { purchases: [purchase()], sessions: used(3) }],
  ['every session is used, booked before sessions carried their purchase', { purchases: [purchase()], sessions: used(3).map((x) => ({ ...x, package_group_id: null })) }],
  ['the purchase was refunded', { purchases: [purchase({ status: 'refunded' })], sessions: used(1) }],
  ['the purchase is another client\'s', { purchases: [purchase({ client_id: id(21) })] }],
  ['the therapist is switched off, though sessions are left', { therapist: { is_active: false }, purchases: [purchase()], sessions: used(1) }],
])('a hidden therapist is not suggested when %s', async (_, given) => {
  setUp({ therapist: HIDDEN, ...given });
  expect(await followUp()).toEqual(NOT_BOOKABLE);
});

describe('a plan from the Pricing page', () => {
  const plan = (over) => purchase({ package_id: null, plan_id: PLAN, total_sessions: 3, expires_at: new Date(Date.now() + 30 * DAY).toISOString(), ...over });
  test('bound to the hidden therapist, with sessions left', async () => {
    setUp({ therapist: HIDDEN, purchases: [plan()] });
    expect(await followUp()).toMatchObject({ suggest: true, package_id: PURCHASE });
  });
  test.each([['ended', { expires_at: new Date(Date.now() - DAY).toISOString() }], ['bound to someone else', { psychologist_id: OTHER }], ['bound to nobody yet', { psychologist_id: null }]])('%s: not suggested', async (_, over) => {
    setUp({ therapist: HIDDEN, purchases: [plan(over)] });
    expect(await followUp()).toEqual(NOT_BOOKABLE);
  });
});

describe('My packages names the therapist (GET /api/clients/packages)', () => {
  const packages = async () => {
    const token = jwt.sign({ userId: USER, role: 'client', iat_ms: Date.now(), jti: 'packages-24' }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' });
    const res = await request(srv).get('/api/clients/packages').timeout(10000)
      .set('X-Forwarded-For', `198.51.100.${(ip += 1) % 250}`).set('Origin', 'http://localhost:3000').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    return res.body.data.clientPackages;
  };
  const NAMED = { id: THERAPIST, first_name: 'Test', last_name: 'Person', slug: 'stored-address' };
  const THEIRS = { ...HIDDEN, slug: 'stored-address' };

  test.each([['bought here', THERAPIST], ['copied from the old system, named only through the package', null]])('%s', async (_, psychologistId) => {
    setUp({ therapist: THEIRS, purchases: [purchase({ psychologist_id: psychologistId })], sessions: used(1) });
    const [one, ...rest] = await packages();
    expect(rest).toEqual([]);
    expect(one).toMatchObject({ id: PURCHASE, psychologist: NAMED, remaining_sessions_for_booking: 2 });
    expect(one.package).not.toHaveProperty('psychologist');
  });

  test('a plan that is bound to nobody has no therapist', async () => {
    setUp({ purchases: [purchase({ psychologist_id: null, package_id: null, plan_id: PLAN, total_sessions: 3 })] });
    expect((await packages())[0].psychologist).toBeNull();
  });
});
