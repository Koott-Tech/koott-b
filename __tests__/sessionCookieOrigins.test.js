/**
 * Story 10.2, requirement 5 (AD-12): credentials only for listed origins, on the real
 * server.js (support/serverApp.cjs; ALLOWED_ORIGINS=http://localhost:3000, as a laptop).
 *
 *   - CORS: an origin not in ALLOWED_ORIGINS gets neither Access-Control-Allow-Origin nor
 *     Access-Control-Allow-Credentials (preflight included); a listed one gets both.
 *   - A POST, PUT, PATCH or DELETE carrying the koott_session cookie from an unlisted Origin
 *     (or with no Origin and no listed Referer) gets 403; from a listed one it passes as
 *     today. Without the cookie (a Bearer caller: tests, scripts) nothing changes.
 *
 * Before this story server.js sent Access-Control-Allow-Credentials: true to every origin.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());

const request = require('supertest');
const journey = require('./support/journeyApp.cjs');
const fake = require('./support/fakeSupabase.cjs');

const LISTED = 'http://localhost:3000';
const UNLISTED = 'https://evil.example';

let app;
let srv;
beforeAll(async () => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  app = require('./support/serverApp.cjs').loadServer(require);
  srv = await require('./support/serverApp.cjs').listen(app);
});
afterAll(() => require('./support/serverApp.cjs').close(srv));
afterAll(() => jest.restoreAllMocks());
beforeEach(() => fake.reset(journey.seedPeople()));
afterEach(() => journey.settle());

let ip = 0;
const from = (r) => r.set('X-Forwarded-For', `203.0.113.${(ip += 1) % 250}`);
// Each its own session (a jti, as utils/helpers.generateToken gives): a logout in one test
// must not end the next test's.
const session = () => require('jsonwebtoken').sign(
  { userId: journey.IDS.user, role: 'client', jti: require('crypto').randomUUID() }, process.env.JWT_SECRET, { expiresIn: '1h' });
const cookie = (token = session()) => `koott_session=${token}`;

describe('CORS sends credentials only to a listed origin', () => {
  test('unlisted origin: no Allow-Origin, no Allow-Credentials', async () => {
    const res = await from(request(srv).get('/api/health').set('Origin', UNLISTED));
    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    expect(res.headers['access-control-allow-credentials']).toBeUndefined();
    expect(res.headers.vary).toMatch(/Origin/);
  });

  test('unlisted origin preflight: 204 without either header', async () => {
    const res = await from(request(srv).options('/api/auth/login').set('Origin', UNLISTED).set('Access-Control-Request-Method', 'POST'));
    expect(res.status).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    expect(res.headers['access-control-allow-credentials']).toBeUndefined();
  });

  test('no Origin (a script): neither header', async () => {
    const res = await from(request(srv).get('/api/health'));
    expect(res.headers['access-control-allow-credentials']).toBeUndefined();
  });

  test('listed origin (http://localhost:3000 on a laptop): both, as today', async () => {
    const res = await from(request(srv).get('/api/health').set('Origin', LISTED));
    expect(res.headers['access-control-allow-origin']).toBe(LISTED);
    expect(res.headers['access-control-allow-credentials']).toBe('true');
    const pre = await from(request(srv).options('/api/auth/login').set('Origin', LISTED).set('Access-Control-Request-Method', 'POST'));
    expect(pre.status).toBe(204);
    expect(pre.headers['access-control-allow-origin']).toBe(LISTED);
    expect(pre.headers['access-control-allow-credentials']).toBe('true');
  });
});

describe('a write carrying the session cookie must come from a listed origin', () => {
  test.each(['post', 'put', 'patch', 'delete'])('%s with the cookie from an unlisted Origin: 403', async (method) => {
    const res = await from(request(srv)[method]('/api/auth/logout').set('Origin', UNLISTED).set('Cookie', cookie()));
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ success: false, code: 'FORBIDDEN' });
    expect(res.headers['set-cookie']).toBeUndefined(); // the logout did not run
  });

  test('with the cookie and no Origin or Referer: 403', async () => {
    const res = await from(request(srv).post('/api/auth/logout').set('Cookie', cookie()));
    expect(res.status).toBe(403);
  });

  test('with the cookie, an unlisted Referer and no Origin: 403', async () => {
    const res = await from(request(srv).post('/api/auth/logout').set('Referer', `${UNLISTED}/page`).set('Cookie', cookie()));
    expect(res.status).toBe(403);
  });

  test('with the cookie from the listed Origin: passes as today', async () => {
    const out = await from(request(srv).post('/api/auth/logout').set('Origin', LISTED).set('Cookie', cookie()));
    expect(out.status).toBe(200);
    const unknown = await from(request(srv).put('/api/no-such-route').set('Origin', LISTED).set('Cookie', cookie()));
    expect(unknown.status).toBe(404); // reached the routes
  });

  test('with the cookie, no Origin and a listed Referer: passes', async () => {
    const res = await from(request(srv).post('/api/auth/logout').set('Referer', `${LISTED}/account`).set('Cookie', cookie()));
    expect(res.status).toBe(200);
  });

  test('reads (GET) with the cookie from anywhere are not refused here', async () => {
    const res = await from(request(srv).get('/api/auth/profile').set('Origin', UNLISTED).set('Cookie', cookie()));
    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBeUndefined(); // the browser cannot read it
  });

  test('Bearer only (tests and scripts), no Origin: unchanged', async () => {
    const res = await from(request(srv).post('/api/auth/logout').set('Authorization', `Bearer ${session()}`));
    expect(res.status).toBe(200);
  });
});
