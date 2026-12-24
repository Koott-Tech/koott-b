/**
 * Story 10.1 (E10 Sign-in and session security): Google sign-in through the one exchange
 * endpoint, POST /api/auth/google-login (AD-11).
 *
 *   Requirement 6  a valid Google ID token answers 200 with a session, for a new and for an
 *                  existing client (before the fix googleLogin reassigned `const email` and
 *                  answered 500). Written before the fix (a7dafce): these failed until it landed.
 *   Requirement 3  a Supabase access token from a Google sign-in, or a Google ID token, is
 *                  checked by utils/googleIdentity only; the answer is a koott-b session that
 *                  signs in on the next request; an invalid, expired, altered or non-Google
 *                  token gets 401 with one message and creates no account.
 *   Requirement 4  a valid Supabase token sent as Bearer to GET /api/auth/profile answers 401
 *                  and creates no client row; a koott-b session on the same route works.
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
/** seedPeople with a Google id stored on the client or therapist row (story 10.4). */
const seedLinked = ({ user, therapist } = {}) => {
  const p = journey.seedPeople();
  fake.reset({
    ...p,
    users: p.users.map((u) => ({ ...u, ...(u.id === journey.IDS.user && user ? { google_id: user } : {}) })),
    psychologists: p.psychologists.map((x) => (therapist ? { ...x, google_id: therapist } : x)),
  });
};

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
    const { user } = res.body.data;
    const token = journey.sessionFrom(res); // story 10.2: the session is the cookie
    expect(res.body.data.token).toBeUndefined();
    const decoded = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
    expect(decoded.role).toBe('client');
    expect(user.email).toBe(NEW_EMAIL);
    expect(user.role).toBe('client');
    expect(fake.rows('users').filter((u) => u.email === NEW_EMAIL)).toHaveLength(1);
  });

  test('an existing client: 200 and a session for that account, nothing new created', async () => {
    seedLinked({ user: '1100000000002' });
    googleSays({ iss: 'https://accounts.google.com', sub: '1100000000002', email: OLD_EMAIL, email_verified: true, name: 'Test Client' });
    const usersBefore = fake.rows('users').length;
    const clientsBefore = fake.rows('clients').length;
    const res = await post({ idToken: googleIdToken({ sub: '1100000000002', email: OLD_EMAIL }) });
    expect(res.status).toBe(200);
    expect(res.body.data.user.role).toBe('client');
    expect(res.body.data.user.email).toBe(OLD_EMAIL);
    expect(typeof journey.sessionFrom(res)).toBe('string');
    expect(res.body.data.token).toBeUndefined();
    expect(fake.rows('users')).toHaveLength(usersBefore);
    expect(fake.rows('clients')).toHaveLength(clientsBefore);
  });
});

// ── Requirement 3: one exchange, one verification function ─────────────────────────────
const supabaseMod = require('../config/supabase');
// Story 10.4: a Supabase session counts only as a Google sign-in (amr `oauth`) whose Google
// identity carries the confirmed email.
const SB_TOKEN = fakeJwt({ iss: 'http://127.0.0.1:54321/auth/v1', sub: 'supabase-user-uuid', role: 'authenticated', amr: [{ method: 'oauth', timestamp: 1765411200 }] });
const supabaseUser = (over = {}) => {
  const email = over.email || NEW_EMAIL;
  return {
    id: 'supabase-user-uuid',
    email,
    email_confirmed_at: '2026-12-11T00:00:00Z',
    app_metadata: { provider: 'google', providers: ['google'] },
    user_metadata: { full_name: 'New Person', avatar_url: 'https://example.test/p.png' },
    identities: [{ provider: 'google', id: '1100000000009', identity_data: { sub: '1100000000009', email, email_verified: true } }],
    ...over,
  };
};
const supabaseSays = (user) => jest.spyOn(supabaseMod.auth, 'getUser').mockResolvedValue(
  user ? { data: { user }, error: null } : { data: { user: null }, error: { message: 'invalid JWT (test)', status: 401 } });
const profile = (token) => request(app).get('/api/auth/profile').set('Authorization', `Bearer ${token}`);

describe('requirement 3: the exchange', () => {
  afterEach(() => jest.restoreAllMocks());

  test('a Supabase access token from a Google sign-in: 200, and the session signs in on the next request', async () => {
    const getUser = supabaseSays(supabaseUser());
    const res = await post({ idToken: SB_TOKEN });
    expect(res.status).toBe(200);
    expect(getUser).toHaveBeenCalledWith(SB_TOKEN);
    expect(verify).not.toHaveBeenCalled();
    const { user } = res.body.data;
    const token = journey.sessionFrom(res);
    expect(Object.keys(res.body.data).sort()).toEqual(['user']); // story 10.2: no token in the body
    expect(Object.keys(user).sort()).toEqual(['email', 'id', 'profile', 'profile_picture_url', 'role']);
    expect(user.profile_picture_url).toBe('https://example.test/p.png');
    const usersRow = fake.rows('users').find((u) => u.email === NEW_EMAIL);
    expect(usersRow.google_id).toBe('1100000000009');
    expect(user.id).toBe(usersRow.id);
    const me = await profile(token);
    expect(me.status).toBe(200);
    expect(me.body.data.user.email).toBe(NEW_EMAIL);
  });

  test('`accessToken` is read as well as `idToken`', async () => {
    supabaseSays(supabaseUser());
    const res = await post({ accessToken: SB_TOKEN });
    expect(res.status).toBe(200);
  });

  test('an existing client signs in to the same account the email login gives', async () => {
    seedLinked({ user: '1100000000010' });
    supabaseSays(supabaseUser({ email: OLD_EMAIL, identities: [{ provider: 'google', id: '1100000000010', identity_data: { sub: '1100000000010', email: OLD_EMAIL, email_verified: true } }] }));
    const res = await post({ idToken: SB_TOKEN });
    expect(res.status).toBe(200);
    expect(res.body.data.user.id).toBe(journey.IDS.user); // users.id, as POST /api/auth/login
    const me = await profile(journey.sessionFrom(res));
    expect(me.status).toBe(200);
    expect(me.body.data.user.profile.id).toBe(journey.IDS.client);
  });

  test('a therapist with that Google id stored uses their password: refused (parallel AWS story 4.2)', async () => {
    seedLinked({ therapist: '1100000000009' });
    supabaseSays(supabaseUser({ email: 'therapist@e2e.test' }));
    const res = await post({ idToken: SB_TOKEN });
    expect(res.status).toBe(401);
    expect(journey.sessionFrom(res)).toBeNull();
  });

  test('a switched-off login gets no session', async () => {
    const p = journey.seedPeople();
    fake.reset({ ...p, users: p.users.map((u) => ({ ...u, is_active: false, google_id: '1100000000009' })).filter((u) => u.id === journey.IDS.user) });
    supabaseSays(supabaseUser({ email: OLD_EMAIL }));
    const res = await post({ idToken: SB_TOKEN });
    expect(res.status).toBe(401);
    expect(res.body.message).toBe('This login has been switched off. Please contact Koott.');
    expect(res.body.data).toBeUndefined();
  });

  const REFUSED = 'Google sign-in could not be verified. Please try again.';
  const refusedCases = [
    ['an invalid Supabase token', () => supabaseSays(null), () => SB_TOKEN],
    ['a Supabase session that is not from Google', () => supabaseSays(supabaseUser({ app_metadata: { provider: 'email', providers: ['email'] }, identities: [{ provider: 'email', id: 'x', identity_data: { sub: 'x' } }] })), () => SB_TOKEN],
    ['a Google ID token Google refuses (bad signature / altered)', () => verify.mockRejectedValue(new Error('Invalid token signature (test)')), () => googleIdToken({ sub: '1', email: NEW_EMAIL })],
    ['a Google ID token whose account id is a number', () => googleSays({ iss: 'https://accounts.google.com', sub: 1100000000001, email: NEW_EMAIL, email_verified: true }), () => googleIdToken({ sub: '1', email: NEW_EMAIL })],
    ['a Google identity at Supabase whose account id is in a list', () => supabaseSays(supabaseUser({ identities: [{ provider: 'google', id: '1100000000009', identity_data: { sub: ['1100000000009'], email: NEW_EMAIL, email_verified: true } }] })), () => SB_TOKEN],
    ['an expired Google ID token', () => verify.mockRejectedValue(new Error('Token used too late (test)')), () => googleIdToken({ sub: '1', email: NEW_EMAIL, exp: 1 })],
    ['a Google ID token with no email', () => googleSays({ iss: 'https://accounts.google.com', sub: '1' }), () => googleIdToken({ sub: '1' })],
    ['a string that is not a token', () => supabaseSays(null), () => 'not-a-token'],
  ];
  test.each(refusedCases)('%s: 401, one message, no account created', async (_name, arrange, tokenOf) => {
    arrange();
    const before = { users: fake.rows('users').length, clients: fake.rows('clients').length };
    const res = await post({ idToken: tokenOf() });
    expect(res.status).toBe(401);
    expect(res.body.message).toBe(REFUSED);
    expect(res.body.data).toBeUndefined();
    expect(fake.rows('users')).toHaveLength(before.users);
    expect(fake.rows('clients')).toHaveLength(before.clients);
  });

  test('no token: 400', async () => {
    const res = await post({});
    expect(res.status).toBe(400);
  });

  test('a Google ID token with no client id configured: 503', async () => {
    const saved = process.env.FRONTEND_GOOGLE_CLIENT_ID;
    delete process.env.FRONTEND_GOOGLE_CLIENT_ID;
    delete process.env.GOOGLE_CLIENT_ID;
    try {
      const res = await post({ idToken: googleIdToken({ sub: '1', email: NEW_EMAIL }) });
      expect(res.status).toBe(503);
    } finally {
      process.env.FRONTEND_GOOGLE_CLIENT_ID = saved;
    }
  });

  test('the identity function answers { provider, subject, email, emailVerified }', async () => {
    googleSays({ iss: 'https://accounts.google.com', sub: '42', email: 'Mixed.Case@Example.TEST', email_verified: true, name: 'A B', picture: 'https://example.test/a.png' });
    const { verifyGoogleIdentity } = require('../utils/googleIdentity');
    await expect(verifyGoogleIdentity(googleIdToken({ sub: '42' }))).resolves.toEqual({
      provider: 'google', subject: '42', email: 'mixed.case@example.test', emailVerified: true, supabaseUserId: null,
      profile: { name: 'A B', picture: 'https://example.test/a.png' },
    });
  });

  test('nothing else in koott-b calls supabase.auth.getUser or verifyIdToken', () => {
    const fs = require('fs');
    const path = require('path');
    const root = path.join(__dirname, '..');
    const skip = new Set(['node_modules', '__tests__', 'coverage', 'scripts', 'supabase', '.git']);
    const hits = [];
    const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).forEach((d) => {
      if (skip.has(d.name)) return;
      const p = path.join(dir, d.name);
      if (d.isDirectory()) return walk(p);
      if (!/\.(c?js)$/.test(d.name)) return;
      const text = fs.readFileSync(p, 'utf8');
      if (/auth\.getUser\s*\(|verifyIdToken\s*\(/.test(text)) hits.push(path.relative(root, p));
    });
    walk(root);
    expect(hits).toEqual([path.join('utils', 'googleIdentity.js')]);
  });
});

// ── Requirement 4: the Supabase fallback is gone from middleware/auth.js ─────────────────
describe('requirement 4: a Supabase token is not a login', () => {
  afterEach(() => jest.restoreAllMocks());

  test('a valid Supabase token on GET /api/auth/profile: 401, no client row; a koott-b session works', async () => {
    const getUser = supabaseSays(supabaseUser({ email: 'brand-new@example.test' }));
    const before = { users: fake.rows('users').length, clients: fake.rows('clients').length };
    const refused = await profile(SB_TOKEN);
    expect(refused.status).toBe(401);
    expect(getUser).not.toHaveBeenCalled();
    expect(fake.rows('users')).toHaveLength(before.users);
    expect(fake.rows('clients')).toHaveLength(before.clients);

    const ok = await profile(journey.tokenFor(journey.IDS.user, 'client'));
    expect(ok.status).toBe(200);
    expect(ok.body.data.user.email).toBe(OLD_EMAIL);
  });
});
