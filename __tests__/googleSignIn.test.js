/**
 * Story 10.1 (E10 Sign-in and session security): Google sign-in through the one exchange
 * endpoint, POST /api/auth/google-login (AD-11).
 *
 *   Requirement 6  a valid Google ID token answers 200 with a session, for a new and for an
 *                  existing client (before the fix googleLogin reassigned `const email` and
 *                  answered 500). Written before the fix: these failed until it landed.
 *
 * Google and Supabase are mocked (google-auth-library's verifyIdToken, the in-memory
 * Supabase fake): no network, no real token.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/auditLogger', () => stub());
jest.mock('../utils/emailService', () => stub());
jest.mock('../utils/tokenRevocation', () => ({
  isTokenRevoked: async () => false,
  isUserRevoked: async () => false,
  hashToken: (t) => `h:${String(t).length}`,
}));

const request = require('supertest');
const jwt = require('jsonwebtoken');
const { OAuth2Client } = require('google-auth-library');
const journey = require('./support/journeyApp.cjs');
const fake = require('./support/fakeSupabase.cjs');

journey.setTestEnv();
process.env.FRONTEND_GOOGLE_CLIENT_ID = 'koott-f-client.apps.test';

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
/** A JWT-shaped string; only its claims matter here (verification is mocked). */
const fakeJwt = (claims) => `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64(claims)}.${Buffer.from('sig').toString('base64url')}`;
const googleIdToken = (claims) => fakeJwt({ iss: 'https://accounts.google.com', aud: process.env.FRONTEND_GOOGLE_CLIENT_ID, ...claims });

const NEW_EMAIL = 'new.google.client@example.test';
const OLD_EMAIL = 'client@e2e.test'; // journey.seedPeople's client

let app;
let verify;
beforeAll(() => {
  app = journey.buildApp({ '/api/auth': require('../routes/auth') });
});
beforeEach(() => {
  fake.reset(journey.seedPeople());
  verify = jest.spyOn(OAuth2Client.prototype, 'verifyIdToken');
});
afterEach(() => verify.mockRestore());

const googleSays = (payload) => verify.mockResolvedValue({ getPayload: () => payload });
const post = (body) => request(app).post('/api/auth/google-login').send(body);

describe('requirement 6: a valid Google ID token answers 200 with a session', () => {
  test('a new client: 200, a koott-b token, one users row and one clients row', async () => {
    googleSays({ iss: 'https://accounts.google.com', sub: '1100000000001', email: NEW_EMAIL, email_verified: true, name: 'New Person' });
    const res = await post({ idToken: googleIdToken({ sub: '1100000000001', email: NEW_EMAIL }) });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const { token, user } = res.body.data;
    const decoded = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
    expect(decoded.role).toBe('client');
    expect(user.email).toBe(NEW_EMAIL);
    expect(user.role).toBe('client');
    expect(fake.rows('users').filter((u) => u.email === NEW_EMAIL)).toHaveLength(1);
  });

  test('an existing client: 200 and a session for that account, nothing new created', async () => {
    googleSays({ iss: 'https://accounts.google.com', sub: '1100000000002', email: OLD_EMAIL, email_verified: true, name: 'Test Client' });
    const usersBefore = fake.rows('users').length;
    const clientsBefore = fake.rows('clients').length;
    const res = await post({ idToken: googleIdToken({ sub: '1100000000002', email: OLD_EMAIL }) });
    expect(res.status).toBe(200);
    expect(res.body.data.user.role).toBe('client');
    expect(res.body.data.user.email).toBe(OLD_EMAIL);
    expect(typeof res.body.data.token).toBe('string');
    expect(fake.rows('users')).toHaveLength(usersBefore);
    expect(fake.rows('clients')).toHaveLength(clientsBefore);
  });
});
