/**
 * Story 10.3, requirement 4 (E10; SF-04, AD-14): koott-b refuses staff APIs to the wrong role.
 *
 *   - A client session (the koott_session cookie, as a browser sends it) calling one read
 *     route of each staff router gets 403; the test fails if any answers 200 (or anything
 *     but 403). Which role may call what stays 11.1's (AD-14): only "a client may not".
 *   - The role koott-f's server reads (requirement 3): GET /api/auth/profile, the cookie the
 *     only credential, answers 200 { success, message, data: { user: { id, email, role,
 *     profile_picture_url, profile } } }; no session, a revoked or an expired one is 401.
 *     Failed profile reads do not lock it: the login limiter (5 failures / 15 min, keyed by
 *     IP) counts login attempts, not session reads, so koott-f's server (one IP for every
 *     visitor) keeps getting answers.
 *
 * The real server.js app (support/serverApp.cjs) on the in-memory fake Supabase. No network.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());

const request = require('supertest');
const jwt = require('jsonwebtoken');
const journey = require('./support/journeyApp.cjs');
const fake = require('./support/fakeSupabase.cjs');
const { loadServer, listen, close } = require('./support/serverApp.cjs');

const app = loadServer(require);
let srv;
beforeAll(async () => { srv = await listen(app); });
afterAll(() => close(srv));

const { globalCache } = require('../utils/cache');
const tokenRevocation = require('../utils/tokenRevocation');

const ADMIN = '0e2e0000-0000-4000-8000-0000000000d1';
const seed = () => fake.reset({ ...journey.seedPeople(), users: [...journey.seedPeople().users, { id: ADMIN, email: 'admin@e2e.test', role: 'admin', is_active: true, name: 'Test Admin', password_hash: 'x' }] });

/** A session as koott-b issues one (utils/helpers.generateToken's claims). */
const sessionFor = (userId, role, opts = {}) => jwt.sign(
  { userId, role, iat_ms: Date.now(), jti: `${role}-${Math.random()}` },
  process.env.JWT_SECRET,
  { algorithm: 'HS256', expiresIn: '1h', ...opts },
);
let ip = 0;
const viaCookie = (r, token) => r.set('Cookie', `koott_session=${token}`).set('X-Forwarded-For', `203.0.113.${(ip += 1) % 250}`);

beforeEach(() => { seed(); globalCache.clear(); });

// One read route of each staff router (server.js mounts; routes/*.js guards).
const STAFF_READS = [
  ['admin', '/api/admin/nav-counts'],
  ['admin (shared staff list)', '/api/admin/psychologists'],
  ['admin event registrations', '/api/admin/event-registrations'],
  ['superadmin', '/api/superadmin/staff'],
  ['finance', '/api/finance/dashboard'],
  ['marketing', '/api/marketing/live'],
  ['HR people', '/api/people'],
  ['HR teams', '/api/teams'],
  ['HR documents', '/api/documents'],
  ['HR safety', '/api/safety/alerts'],
  ['HR careers admin', '/api/careers/admin'],
  ['operations leads', '/api/leads'],
  ['operations refunds', '/api/refunds'],
  ['staff tasks', '/api/tasks'],
  ['staff training', '/api/training'],
  ['marketing blog calendar', '/api/blog-calendar'],
  ['therapist profile', '/api/psychologists/profile'],
  ['therapist sessions', '/api/psychologists/sessions'],
];

describe('a client session is refused every staff router', () => {
  test.each(STAFF_READS)('%s: GET %s is 403', async (_router, path) => {
    const res = await viaCookie(request(srv).get(path), sessionFor(journey.IDS.user, 'client'));
    expect(res.status).not.toBe(200);
    expect(res.status).toBe(403);
  });

  test('the same client session is a signed-in client (so the 403s are the role, not the session)', async () => {
    const res = await viaCookie(request(srv).get('/api/auth/profile'), sessionFor(journey.IDS.user, 'client'));
    expect(res.status).toBe(200);
    expect(res.body.data.user.role).toBe('client');
  });
});

describe('GET /api/auth/profile: the role koott-f\'s server reads, the cookie the only credential', () => {
  test('an admin\'s cookie: 200, the role at data.user.role, no secret', async () => {
    const res = await viaCookie(request(srv).get('/api/auth/profile'), sessionFor(ADMIN, 'admin'));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      message: expect.any(String),
      data: { user: { id: ADMIN, email: 'admin@e2e.test', role: 'admin', profile_picture_url: null, profile: expect.any(Object) } },
    });
    expect(JSON.stringify(res.body)).not.toMatch(/password_hash/);
  });

  test('the role comes from the account, not the token: a client account with an "admin" token reads client', async () => {
    const res = await viaCookie(request(srv).get('/api/auth/profile'), sessionFor(journey.IDS.user, 'admin'));
    expect(res.status).toBe(200);
    expect(res.body.data.user.role).toBe('client');
  });

  test('no cookie: 401', async () => {
    const res = await request(srv).get('/api/auth/profile').set('X-Forwarded-For', '203.0.113.251');
    expect(res.status).toBe(401);
  });

  test('a revoked session: 401', async () => {
    const token = sessionFor(ADMIN, 'admin');
    await tokenRevocation.revokeToken(token, 60 * 60 * 1000, ADMIN, 'logout');
    const res = await viaCookie(request(srv).get('/api/auth/profile'), token);
    expect(res.status).toBe(401);
  });

  test('an expired session: 401', async () => {
    const res = await viaCookie(request(srv).get('/api/auth/profile'), sessionFor(ADMIN, 'admin', { expiresIn: -10 }));
    expect(res.status).toBe(401);
  });

  test('many failed reads from one address do not lock the next good one out', async () => {
    const from = '203.0.113.252';
    for (let i = 0; i < 8; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const bad = await request(srv).get('/api/auth/profile').set('X-Forwarded-For', from).set('Cookie', 'koott_session=not-a-session');
      expect(bad.status).toBe(401);
    }
    const good = await request(srv).get('/api/auth/profile').set('X-Forwarded-For', from).set('Cookie', `koott_session=${sessionFor(ADMIN, 'admin')}`);
    expect(good.status).toBe(200);
  });
});
