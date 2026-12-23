/**
 * Story 5.5, through the real server.js: a price below ₹0 is refused on every staff address that
 * saves one, before anything is saved; and the old POST /api/finance/payouts, which would have
 * marked everything pending as paid, only says to use Mark as paid (story 5.6). Finance may read a therapist's free times, no more.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/emailService', () => stub());
jest.mock('../utils/interaktService', () => stub());
jest.mock('../utils/meetLinkService', () => stub());

const request = require('supertest');
const jwt = require('jsonwebtoken');
const journey = require('./support/journeyApp.cjs');
const fake = require('./support/fakeSupabase.cjs');
const { loadServer, listen, close } = require('./support/serverApp.cjs');

const app = loadServer(require);
let srv;
beforeAll(async () => { ['log', 'warn', 'error'].forEach((l) => jest.spyOn(console, l).mockImplementation(() => {})); srv = await listen(app); });
afterAll(async () => { await close(srv); jest.restoreAllMocks(); });

const { IDS } = journey;
const [ADMIN, SESSION, ROW, PLAN, FINANCE] = ['d1', 'd2', 'd3', 'd4', 'd5'].map((k) => `0e2e0000-0000-4000-8000-0000000000${k}`);
const TABLES = ['sessions', 'commission_history', 'payouts', 'payments', 'psychologists', 'packages', 'client_packages', 'users', 'plans'];
const stored = () => TABLES.map((t) => fake.rows(t).map((r) => ({ ...r, last_active_at: null }))); // set by any request
let ip = 0;
const send = (method, url, body, [userId, role] = [ADMIN, 'superadmin']) => request(srv)[method](url).send(body).set('Origin', 'http://localhost:3000').set('X-Forwarded-For', `203.0.113.${(ip += 1) % 250}`)
  .set('Authorization', `Bearer ${jwt.sign({ userId, role, iat_ms: Date.now(), jti: `t-${ip}` }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' })}`);

beforeEach(() => {
  const people = journey.seedPeople();
  fake.reset({
    ...people,
    users: [...people.users, { id: ADMIN, email: 'admin@e2e.test', role: 'superadmin', is_active: true, name: 'Test Admin', password_hash: 'x' },
      { id: FINANCE, email: 'finance@e2e.test', role: 'finance', is_active: true, name: 'Test Finance', password_hash: 'x' }],
    sessions: [{ id: SESSION, client_id: IDS.client, psychologist_id: IDS.therapist, status: 'completed', session_type: 'Individual Session', session_count: 1, price: 1000, scheduled_date: '2026-12-02', scheduled_time: '10:00:00' }],
    commission_history: [{ id: ROW, session_id: SESSION, psychologist_id: IDS.therapist, session_amount: 1000, commission_amount: 400, payment_status: 'pending' }],
    payouts: [],
    availability: ['2031-01-06', '2031-01-07'].map((date) => ({ id: `0e2e0000-0000-4000-8000-0000000${date.replace(/-/g, '').slice(3)}`, psychologist_id: IDS.therapist, date, time_slots: ['10:00', '11:00'], is_available: true })),
  });
});

const booking = { client_id: IDS.client, psychologist_id: IDS.therapist, scheduled_date: '2026-12-02', scheduled_time: '10:00', payment_received_date: '2026-12-01', payment_method: 'cash', receipt_url: 'https://files.example.test/made-up.png' };
const psychiatry = { price15: 500, price30: 900 };
test.each([
  ['put', `/api/admin/sessions/${SESSION}`, { price: -300 }],
  ['put', `/api/admin/sessions/${SESSION}`, { price: '-0.5', scheduled_date: '2026-12-30', status: 'booked' }],
  ['put', `/api/finance/sessions/${SESSION}`, { price: -300 }],
  ['put', `/api/finance/sessions/${SESSION}/commission`, { session_amount: -300, commission_amount: -900 }],
  ['post', '/api/admin/bookings/manual', { ...booking, amount: -300 }],
  ['post', '/api/admin/bookings/manual-package', { ...booking, session_type: 'package_3', amount: -300, schedules: ['02', '09', '16'].map((d) => ({ date: `2026-12-${d}`, time: '10:00' })) }],
  ['post', '/api/admin/bookings/record-only', { ...booking, amount: -300 }],
  ['post', '/api/admin/bookings/record-only-package', { ...booking, session_type: 'package', total_sessions: 3, total_amount: -300, records: [{ scheduled_date: '2026-10-02', scheduled_time: '10:00', status: 'completed' }] }],
  ['post', '/api/admin/psychologists', { first_name: 'New', last_name: 'Person', email: 'new@therapist.example.test', phone: '+910000000002', price: -300 }],
  ['post', '/api/admin/psychologists', { first_name: 'New', last_name: 'Person', email: 'new@therapist.example.test', phone: '+910000000002', packages: [{ session_count: 3, price: -300 }] }],
  ['put', `/api/admin/psychologists/${IDS.therapist}`, { first_name: 'Other', price: -300 }],
  ['put', `/api/admin/psychologists/${IDS.therapist}`, { first_name: 'Other', packages: [{ name: 'Three', sessions: 3, price: -300 }] }],
  ['put', `/api/admin/psychologists/${IDS.therapist}`, { first_name: 'Other', psychiatrist_15min_price: -300 }],
  ['put', `/api/admin/psychologists/${IDS.therapist}`, { first_name: 'Other', better_parent_pricing: { individual: -300 } }],
  ['put', `/api/admin/psychologists/${IDS.therapist}/psychiatry-pricing`, { ...psychiatry, price30: -900 }],
  ['post', '/api/admin/plans', { name: 'Made up', price: -300, session_count: 3, validity_days: 90, id: PLAN }],
])('%s %s %j: 400, and nothing is saved', async (method, url, body) => {
  const before = stored();
  const res = await send(method, url, body);
  expect([res.status, res.body.success]).toEqual([400, false]);
  expect(stored()).toEqual(before);
});

test('a price of ₹0 is saved', async () => {
  const res = await send('put', `/api/admin/sessions/${SESSION}`, { price: 0 });
  expect(res.status).toBe(200);
  expect(fake.rows('sessions')[0].price).toBe(0);
});

test('POST /api/finance/payouts names Mark as paid; nothing is read or saved', async () => {
  const before = stored();
  const res = await send('post', '/api/finance/payouts', { psychologist_id: IDS.therapist, payout_date: '2026-12-20', total_commission: 600, payment_method: 'upi' });
  expect(res.status).toBe(410);
  expect(res.body).toMatchObject({ success: false, code: 'USE_MARK_AS_PAID', message: expect.stringContaining('Mark as paid') });
  expect(stored()).toEqual(before);
  expect((await send('post', '/api/finance/payouts/mark-paid', {})).status).toBe(400); // the one that is used is there
});

describe('finance and a therapist\'s times', () => {
  const finance = (method, url, body) => send(method, url, body, [FINANCE, 'finance']);
  const OF = `/api/admin/psychologists/${IDS.therapist}`;

  test('reads the free times, as dates and hours only', async () => {
    const res = await finance('get', `${OF}/availability?startDate=2031-01-06&endDate=2031-01-07`);
    expect(res.status).toBe(200);
    const days = res.body.data.availability;
    expect(days.length).toBeGreaterThan(0);
    days.forEach((d) => {
      expect(Object.keys(d).sort()).toEqual(['available_slots', 'booked_times', 'date', 'is_available', 'time_slots']);
      [...d.available_slots, ...d.booked_times, ...d.time_slots].forEach((t) => expect(t).toMatch(/^\d{1,2}:\d{2}( [AP]M)?$/));
    });
    expect(JSON.stringify(days)).toContain('10:00');
  });

  test.each([
    ['get', '/calendar-events'], ['get', '/blocking-options'], ['get', '/booking-details'], ['get', '/working-hours'], ['get', '/date-blocks'],
    ['post', '/availability'], ['put', '/availability'], ['delete', '/availability'], ['put', '/working-hours'], ['post', '/date-blocks'], ['put', ''],
  ])('%s %s stays closed', async (method, path) => {
    expect((await finance(method, `${OF}${path}`, {})).status).toBe(403);
  });

  test.each(['set', 'bulk-set', 'sync-google-calendar'])('nor may it change them: POST /api/availability-controller/%s', async (what) => {
    expect((await finance('post', `/api/availability-controller/${what}`, { psychologist_id: IDS.therapist })).status).toBe(403);
  });
});
