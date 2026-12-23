/**
 * Story 10.2 (E10 Sign-in and session security): the session travels in an httpOnly cookie
 * (AD-12), through HTTP on the real auth and phone routers.
 *
 *   Requirement 1  every login (email/password, Google exchange, client registration, phone
 *                  verify and create-account) sets one koott_session cookie: HttpOnly,
 *                  SameSite=Lax, Path=/, Secure only with NODE_ENV=production, Domain from
 *                  SESSION_COOKIE_DOMAIN (host-only when unset); "Remember me" on: Max-Age =
 *                  the session's life, off: none; no answer body carries the token.
 *   Requirement 2  a client's session lasts 30 days, every other role's 12 hours;
 *                  JWT_EXPIRES_IN is gone from config/env.js, SESSION_COOKIE_DOMAIN declared.
 *   Requirement 3  middleware/auth.js accepts the cookie or `Authorization: Bearer` as the
 *                  same session, the cookie first; the cookie is read without a package.
 *   Requirement 4  logout revokes at once (past the 60 s signed-in cache), on this server and
 *                  from the database; password change ends every other session and keeps
 *                  the browser that made it; password reset ends every session.
 *
 * Supabase is the in-memory fake (utils/tokenRevocation runs for real against it); Google's
 * check and the WhatsApp sender are mocked. No network, no real token or account.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/auditLogger', () => stub());
jest.mock('../utils/emailService', () => stub());
jest.mock('../utils/leads', () => stub());
jest.mock('../analytics/analytics.service', () => stub());
const mockSendOtp = jest.fn(async () => ({ success: true }));
jest.mock('../utils/interaktService', () => ({ sendOtp: (...a) => mockSendOtp(...a) }));
const request = require('supertest');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { OAuth2Client } = require('google-auth-library');
const journey = require('./support/journeyApp.cjs');
const fake = require('./support/fakeSupabase.cjs');

journey.setTestEnv();
process.env.FRONTEND_GOOGLE_CLIENT_ID = 'koott-f-client.apps.test';

const { globalCache } = require('../utils/cache');
const tokenRevocation = require('../utils/tokenRevocation');
const sessionCookie = require('../utils/sessionCookie');

const app = journey.buildApp({
  '/api/auth': require('../routes/auth'),
  '/api/phone-verification': require('../routes/phoneVerification'),
});

const PASSWORD = 'Old-Secret-Pass-1';
const NEW_PASSWORD = 'New-Secret-Pass-2!';
const HASH = bcrypt.hashSync(PASSWORD, 4);
const ID = '0e2e0000-0000-4000-8000-0000000000a1';
const CLIENT_ROW = '0e2e0000-0000-4000-8000-0000000000a2';
const EMAIL = 'person@e2e.test';
const DAY = 24 * 60 * 60;

// Registration, phone create-account, password change and reset store the new password through
// utils/helpers.hashPassword, which hashes at the production cost (12) with no seam; reset then logs
// in against that hash, so it does a cost-12 hash and a cost-12 compare in bcryptjs (pure JS). That is
// ~0.6 s on an idle laptop but can pass Jest's 5 s default under a loaded coverage run (npm run
// test:money), and a timed-out test leaves its request running after teardown. Those four tests take
// the same 30 s the suite's other slow files use; nothing checked is weakened.
const HASHES_AT_COST_12 = 30_000;
const STAFF_ROLES = ['admin', 'superadmin', 'finance', 'hr', 'operations', 'marketing', 'staff'];

/** One account, so the login's lookups (ilike is not modelled by the fake) find only it. */
function seedAccount(role) {
  if (role === 'psychologist') {
    return fake.reset({ psychologists: [{ id: ID, email: EMAIL, password_hash: HASH, is_active: true, first_name: 'Test', last_name: 'Therapist' }] });
  }
  const seed = { users: [{ id: ID, email: EMAIL, role, password_hash: HASH, is_active: true, name: 'Test Person', profile_picture_url: null }] };
  if (role === 'client') seed.clients = [{ id: CLIENT_ROW, user_id: ID, first_name: 'Test', last_name: 'Person', email: EMAIL, phone_number: '+919999999990' }];
  return fake.reset(seed);
}

let ip = 0;
const visitor = () => `198.51.100.${(ip += 1) % 250}`;
const login = (body = {}) => request(app).post('/api/auth/login').set('X-Forwarded-For', visitor()).send({ email: EMAIL, password: PASSWORD, ...body });
const sessionLine = (res) => [].concat(res.headers['set-cookie'] || []).filter((c) => c.startsWith('koott_session='));
const attrs = (line) => line.split(';').slice(1).map((a) => a.trim());
const withCookie = (r, token) => r.set('Cookie', `other=1; koott_session=${token}; theme=light`);
const profileByCookie = (token) => withCookie(request(app).get('/api/auth/profile'), token);
const profileByHeader = (token) => request(app).get('/api/auth/profile').set('Authorization', `Bearer ${token}`);

/** Another API server (or a restart): nothing remembered in memory, only the database. */
function forgetThisServer() {
  tokenRevocation.revokedTokens.clear();
  globalCache.clear();
}

beforeEach(() => {
  globalCache.clear();
  delete process.env.SESSION_COOKIE_DOMAIN;
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(async () => {
  await journey.settle();
  jest.restoreAllMocks();
});

// ── Requirement 1 ─────────────────────────────────────────────────────────────────────
describe('requirement 1: every login sets the session cookie, and no body carries the token', () => {
  const expectCookie = (res, { maxAge } = {}) => {
    const lines = sessionLine(res);
    expect(lines).toHaveLength(1);
    const a = attrs(lines[0]);
    expect(a).toEqual(expect.arrayContaining(['HttpOnly', 'SameSite=Lax', 'Path=/']));
    expect(a.some((x) => /^Secure$/i.test(x))).toBe(false); // NODE_ENV=test, as a laptop's http://localhost
    expect(a.some((x) => /^Domain=/i.test(x))).toBe(false); // host-only when SESSION_COOKIE_DOMAIN is unset
    if (maxAge === undefined) {
      expect(a.some((x) => /^(Max-Age|Expires)=/i.test(x))).toBe(false);
    } else {
      expect(a).toContain(`Max-Age=${maxAge}`);
    }
    const token = journey.sessionFrom(res);
    expect(jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] }).userId).toEqual(expect.any(String));
    expect(JSON.stringify(res.body)).not.toContain(token);
    return token;
  };

  test('email/password login (client): cookie with Max-Age of 30 days; body keeps user, drops token', async () => {
    seedAccount('client');
    const res = await login();
    expect(res.status).toBe(200);
    expectCookie(res, { maxAge: 30 * DAY });
    expect(Object.keys(res.body.data)).toEqual(['user']);
    expect(Object.keys(res.body.data.user).sort()).toEqual(['email', 'id', 'profile', 'profile_picture_url', 'role']);
  });

  test('email/password login (staff and therapist): cookie with Max-Age of 12 hours', async () => {
    for (const role of ['operations', 'psychologist']) {
      seedAccount(role);
      const res = await login();
      expect(res.status).toBe(200);
      expectCookie(res, { maxAge: 12 * 60 * 60 });
      expect(res.body.data.token).toBeUndefined();
    }
  });

  test('"Remember me" off: the cookie has no Max-Age, so it ends with the browser', async () => {
    seedAccount('client');
    const res = await login({ rememberMe: false });
    expect(res.status).toBe(200);
    const token = expectCookie(res);
    // The session's own life on the server is the same.
    const { iat, exp } = jwt.decode(token);
    expect(exp - iat).toBe(30 * DAY);
  });

  test('NODE_ENV=production adds Secure; SESSION_COOKIE_DOMAIN sets Domain', async () => {
    seedAccount('client');
    const before = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    process.env.SESSION_COOKIE_DOMAIN = 'koott-demo.duckdns.org';
    try {
      const res = await login();
      expect(res.status).toBe(200);
      const a = attrs(sessionLine(res)[0]);
      expect(a).toContain('Secure');
      expect(a).toContain('Domain=koott-demo.duckdns.org');
    } finally {
      process.env.NODE_ENV = before;
    }
  });

  test('client registration: 201, cookie, body keeps user only', async () => {
    fake.reset({});
    const res = await request(app).post('/api/auth/register/client').set('X-Forwarded-For', visitor()).send({
      email: 'new.person@e2e.test', password: NEW_PASSWORD, first_name: 'New', last_name: 'Person', phone_number: '+919999999991', child_name: 'Pending',
    });
    expect(res.status).toBe(201);
    expectCookie(res, { maxAge: 30 * DAY });
    expect(Object.keys(res.body.data)).toEqual(['user']);
  }, HASHES_AT_COST_12);

  test('Google exchange: cookie, body keeps user only', async () => {
    // Story 10.4: the client is linked by the Google subject stored on the account.
    const people = journey.seedPeople();
    fake.reset({ ...people, users: people.users.map((u) => (u.id === journey.IDS.user ? { ...u, google_id: '1100000000777' } : u)) });
    const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const idToken = `${b64({ alg: 'RS256' })}.${b64({ iss: 'https://accounts.google.com', aud: process.env.FRONTEND_GOOGLE_CLIENT_ID, sub: '1', email: 'client@e2e.test' })}.c2ln`;
    jest.spyOn(OAuth2Client.prototype, 'verifyIdToken').mockResolvedValue({
      getPayload: () => ({ iss: 'https://accounts.google.com', sub: '1100000000777', email: 'client@e2e.test', email_verified: true, name: 'Test Client' }),
    });
    const res = await request(app).post('/api/auth/google-login').send({ idToken });
    expect(res.status).toBe(200);
    expectCookie(res, { maxAge: 30 * DAY });
    expect(Object.keys(res.body.data)).toEqual(['user']);
  });

  test('phone verify (a known number) and create-account: cookie; auth keeps user only; the phone token stays', async () => {
    fake.reset(journey.seedPeople());
    const who = visitor();
    const phone = (path, body) => request(app).post(`/api/phone-verification${path}`).set('X-Forwarded-For', who).send(body);
    const sentCode = () => mockSendOtp.mock.calls[mockSendOtp.mock.calls.length - 1][1];

    await phone('/send', { phone: '+919999999999' });
    const known = await phone('/verify', { phone: '+919999999999', code: sentCode() });
    expect(known.status).toBe(200);
    expect(known.body.data.found).toBe(true);
    expectCookie(known, { maxAge: 30 * DAY });
    expect(Object.keys(known.body.data.auth)).toEqual(['user']);
    expect(typeof known.body.data.token).toBe('string'); // the phone token for create-account, not a session

    await phone('/send', { phone: '+919999999998' });
    const fresh = await phone('/verify', { phone: '+919999999998', code: sentCode() });
    expect(sessionLine(fresh)).toHaveLength(0); // a new number is not signed in
    const created = await phone('/create-account', {
      phoneToken: fresh.body.data.token, name: 'New Client', email: 'phone.new@e2e.test', yearOfBirth: new Date().getFullYear() - 30, rememberMe: false,
    });
    expect(created.status).toBe(200);
    expectCookie(created); // Remember me off
    expect(Object.keys(created.body.data.auth)).toEqual(['user']);
  }, HASHES_AT_COST_12);
});

// ── Requirement 2 ─────────────────────────────────────────────────────────────────────
describe('requirement 2: clients 30 days, every other role 12 hours', () => {
  test.each([['client', 30 * DAY], ...STAFF_ROLES.map((r) => [r, 12 * 60 * 60]), ['psychologist', 12 * 60 * 60]])(
    'a %s session expires after %i seconds',
    async (role, seconds) => {
      seedAccount(role);
      const res = await login();
      expect(res.status).toBe(200);
      const { iat, exp, role: claimRole } = jwt.decode(journey.sessionFrom(res));
      expect(claimRole).toBe(role);
      expect(exp - iat).toBe(seconds);
    },
  );

  test('JWT_EXPIRES_IN is gone; SESSION_COOKIE_DOMAIN is declared with its doc', () => {
    const env = require('../config/env');
    const names = env.SETTINGS.map((s) => s.name);
    expect(names).not.toContain('JWT_EXPIRES_IN');
    const domain = env.SETTINGS.find((s) => s.name === 'SESSION_COOKIE_DOMAIN');
    expect(domain).toMatchObject({ type: 'string' });
    expect(domain.doc).toMatch(/koott_session/);
    expect(env.template()).toContain('SESSION_COOKIE_DOMAIN=');
    expect(env.template()).not.toContain('JWT_EXPIRES_IN');
  });
});

// ── Requirement 3 ─────────────────────────────────────────────────────────────────────
describe('requirement 3: the API reads the cookie, then the header', () => {
  test('the same session is accepted as the cookie or as Bearer', async () => {
    seedAccount('client');
    const token = journey.sessionFrom(await login());
    const byCookie = await profileByCookie(token);
    const byHeader = await profileByHeader(token);
    expect(byCookie.status).toBe(200);
    expect(byHeader.status).toBe(200);
    expect(byCookie.body.data.user.email).toBe(EMAIL);
    expect(byHeader.body).toEqual(byCookie.body);
  });

  test('with both, the cookie is the session', async () => {
    seedAccount('client');
    const cookieToken = journey.sessionFrom(await login());
    const other = journey.tokenFor('0e2e0000-0000-4000-8000-0000000000ff', 'client'); // no such account
    const both = await withCookie(request(app).get('/api/auth/profile'), cookieToken).set('Authorization', `Bearer ${other}`);
    expect(both.status).toBe(200);
    expect(both.body.data.user.email).toBe(EMAIL);
    const badCookie = await withCookie(request(app).get('/api/auth/profile'), 'not-a-session').set('Authorization', `Bearer ${cookieToken}`);
    expect(badCookie.status).toBe(401);
  });

  test('no cookie and no header: 401', async () => {
    const res = await request(app).get('/api/auth/profile');
    expect(res.status).toBe(401);
  });

  test('readCookie parses the Cookie header by hand (no cookie-parser)', () => {
    const r = (cookie) => ({ headers: cookie === undefined ? {} : { cookie } });
    expect(sessionCookie.readCookie(r('koott_session=abc.def-ghi_j'))).toBe('abc.def-ghi_j');
    expect(sessionCookie.readCookie(r('a=1; koott_session="q.r.s"; b=2'))).toBe('q.r.s');
    expect(sessionCookie.readCookie(r('xkoott_session=nope; koott_session_old=nope'))).toBeNull();
    expect(sessionCookie.readCookie(r('koott_session=a%2Eb'))).toBe('a.b');
    expect(sessionCookie.readCookie(r('koott_session='))).toBeNull();
    expect(sessionCookie.readCookie(r(undefined))).toBeNull();
    expect(sessionCookie.readCookie(r('a=1; \t koott_session \t= abc \t;b=2'))).toBe('abc');
    // Only spaces and tabs are not part of a name: these are other cookies, which a sister site may set.
    for (const c of ['\xa0', '\ufeff', '\v', '\f', '\u2003']) {
      expect(sessionCookie.readCookie(r(`${c}koott_session=planted; koott_session=mine`))).toBe('mine');
      expect(sessionCookie.readCookie(r(`koott_session${c}=planted`))).toBeNull();
    }
    expect(sessionCookie.sessionToken({ headers: { authorization: 'Bearer h.t.x' } })).toBe('h.t.x');
    expect(sessionCookie.sessionToken({ headers: { authorization: 'Bearer h.t.x', cookie: 'koott_session=c.k.y' } })).toBe('c.k.y');
    const pkg = require('../package.json');
    expect(Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })).not.toContain('cookie-parser');
  });
});

// ── Requirement 4 ─────────────────────────────────────────────────────────────────────
describe('requirement 4: logout, password change and reset revoke on the server', () => {
  test('logout: revoked at once (the signed-in cache is warm), cookie cleared; cookie and header both 401', async () => {
    seedAccount('operations'); // staff: login fills the 60 s signed-in cache (rememberSignedIn)
    const token = journey.sessionFrom(await login());
    expect((await profileByCookie(token)).status).toBe(200);

    const out = await withCookie(request(app).post('/api/auth/logout'), token);
    expect(out.status).toBe(200);
    expect(out.body).toMatchObject({ success: true, message: 'Logged out successfully' });
    const cleared = sessionLine(out);
    expect(cleared).toHaveLength(1);
    expect(cleared[0]).toMatch(/^koott_session=;/);
    expect(cleared[0]).toMatch(/Expires=Thu, 01 Jan 1970/);
    expect(attrs(cleared[0])).toEqual(expect.arrayContaining(['HttpOnly', 'SameSite=Lax', 'Path=/']));

    expect((await profileByCookie(token)).status).toBe(401);
    expect((await profileByHeader(token)).status).toBe(401);
    expect(fake.rows('revoked_tokens')).toEqual([expect.objectContaining({ token_hash: tokenRevocation.hashToken(token), user_id: ID, reason: 'logout' })]);

    forgetThisServer(); // another API server, or after a restart: the database says so
    expect((await profileByHeader(token)).status).toBe(401);
  });

  test('logout with Bearer revokes that token; another session of the user stays signed in', async () => {
    seedAccount('client');
    const a = journey.sessionFrom(await login());
    const b = journey.sessionFrom(await login());
    expect(a).not.toBe(b);
    const out = await request(app).post('/api/auth/logout').set('Authorization', `Bearer ${a}`);
    expect(out.status).toBe(200);
    expect((await profileByHeader(a)).status).toBe(401);
    expect((await profileByHeader(b)).status).toBe(200);
  });

  test('logout with no session, or one already ended: 200 and the cookie cleared', async () => {
    const none = await request(app).post('/api/auth/logout');
    expect(none.status).toBe(200);
    expect(sessionLine(none)[0]).toMatch(/^koott_session=;/);
    const stale = await withCookie(request(app).post('/api/auth/logout'), 'not-a-session');
    expect(stale.status).toBe(200);
  });

  test('logout { revokeAll: true } ends every session of the user', async () => {
    seedAccount('client');
    const a = journey.sessionFrom(await login());
    const b = journey.sessionFrom(await login());
    await withCookie(request(app).post('/api/auth/logout'), a).send({ revokeAll: true });
    expect((await profileByHeader(b)).status).toBe(401);
  });

  test('password change: every other session 401; this browser gets a new cookie and stays signed in', async () => {
    seedAccount('client');
    const mine = journey.sessionFrom(await login());
    const other = journey.sessionFrom(await login());
    expect((await profileByCookie(other)).status).toBe(200); // warm the caches

    const res = await withCookie(request(app).put('/api/auth/change-password'), mine).send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, message: 'Password changed successfully', data: null });
    const fresh = journey.sessionFrom(res);
    expect(fresh).toEqual(expect.any(String));
    expect(fresh).not.toBe(mine);
    expect(JSON.stringify(res.body)).not.toContain(fresh);

    expect((await profileByCookie(other)).status).toBe(401);
    expect((await profileByHeader(mine)).status).toBe(401);
    expect((await profileByCookie(fresh)).status).toBe(200);

    forgetThisServer();
    expect((await profileByCookie(other)).status).toBe(401);
    expect((await profileByCookie(fresh)).status).toBe(200);
    expect(fake.rows('revoked_users')).toEqual([expect.objectContaining({ user_id: ID, reason: 'password_change' })]);
  }, HASHES_AT_COST_12);

  test('password reset: every session of the user 401; a later login signs in', async () => {
    seedAccount('client');
    const a = journey.sessionFrom(await login());
    const b = journey.sessionFrom(await login());
    expect((await profileByCookie(a)).status).toBe(200);

    fake.reset({
      ...Object.fromEntries(['users', 'clients', 'psychologists', 'revoked_users'].map((t) => [t, fake.rows(t)])),
      email_verifications: [{ id: '1', email: EMAIL, verification_type: 'password_reset', is_verified: false, attempts: 0, otp_hash: require('../utils/emailVerificationService').hashOTP(EMAIL, '123456'), expires_at: new Date(Date.now() + 600000).toISOString() }],
    });
    const res = await request(app).post('/api/auth/reset-password').send({ email: EMAIL, otp: '123456', newPassword: NEW_PASSWORD });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, message: 'Password reset successfully' });

    expect((await profileByCookie(a)).status).toBe(401);
    expect((await profileByHeader(b)).status).toBe(401);
    forgetThisServer();
    expect((await profileByHeader(b)).status).toBe(401);

    const again = await login({ password: NEW_PASSWORD });
    expect(again.status).toBe(200);
    expect((await profileByCookie(journey.sessionFrom(again))).status).toBe(200);
  }, HASHES_AT_COST_12);

  test('an expired session: 401', async () => {
    seedAccount('client');
    const expired = jwt.sign({ userId: ID, role: 'client', iat: Math.floor(Date.now() / 1000) - 100 }, process.env.JWT_SECRET, { expiresIn: 10 });
    const res = await profileByCookie(expired);
    expect(res.status).toBe(401);
  });
});
