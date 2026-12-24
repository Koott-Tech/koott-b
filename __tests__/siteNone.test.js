/**
 * Parallel AWS story 8.1, criterion 3: with no list koott-b behaves as before. The values here are
 * written out as they were before the story, not taken from the code.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
jest.mock('../utils/passwordCost', () => ({ PASSWORD_COST: 4 }));
const mockStub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/auditLogger', () => mockStub());
jest.mock('../utils/emailService', () => mockStub());

const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const fake = require('./support/fakeSupabase.cjs');
const { loadServer, listen, close } = require('./support/serverApp.cjs');
const { PORTAL, KEY, setCookies, cookiesOf } = require('./support/twoSites.cjs');

const ORIGIN = 'http://localhost:3000';
const app = loadServer(require, { SESSION_COOKIE_DOMAIN: 'demo.example' });
let srv;
beforeAll(async () => { srv = await listen(app); });
afterAll(async () => { await close(srv); delete process.env.SESSION_COOKIE_DOMAIN; });
beforeEach(() => {
  fake.reset({ users: [{ id: '0e810000-0000-4000-8000-000000000001', email: 'lena@e2e.test', role: 'operations', is_active: true, name: 'Lena', password_hash: bcrypt.hashSync('Made-Up-Words-42!', 4) }] });
  ['log', 'warn', 'error'].forEach((k) => jest.spyOn(console, k).mockImplementation(() => {}));
});
afterEach(() => jest.restoreAllMocks());
const login = () => request(srv).post('/api/auth/login').set('Origin', ORIGIN).send({ email: 'lena@e2e.test', password: 'Made-Up-Words-42!' });

test('the cookie, the token and its domain are the old ones', async () => {
  const res = await login();
  expect(setCookies(res)).toEqual([expect.stringMatching(/^koott_session=[^;]+; Max-Age=43200; Domain=demo\.example; Path=\/; Expires=[^;]+; HttpOnly; SameSite=Lax$/)]);
  const token = cookiesOf(res).koott_session;
  expect(Object.keys(jwt.decode(token)).sort()).toEqual(['exp', 'iat', 'iat_ms', 'jti', 'role', 'userId']);
  const out = await request(srv).post('/api/auth/logout').set('Origin', ORIGIN).set('Cookie', `koott_session=${token}`);
  expect(setCookies(out).map((l) => l.split('=')[0])).toEqual(['koott_session', 'koott_notes_unlock']);
});

test('any Host is served, the two headers of the site say nothing, and pages outside ALLOWED_ORIGINS are answered without leave to read', async () => {
  const get = (headers) => request(srv).get('/api/public/reviews').set(headers);
  for (const headers of [{ Host: 'anything.example' }, { Host: '10.0.0.4', 'X-Forwarded-Host': 'x.example' }, { 'x-koott-site': PORTAL.site, 'x-koott-site-key': KEY }]) expect((await get(headers)).status).toBe(200);
  const stranger = await get({ Origin: 'https://evil.example' });
  expect([stranger.status, stranger.headers['access-control-allow-origin']]).toEqual([200, undefined]);
  expect((await get({ Origin: ORIGIN })).headers['access-control-allow-origin']).toBe(ORIGIN);
  expect((await request(srv).options('/api/auth/login').set('Origin', 'https://evil.example')).status).toBe(204);
});
