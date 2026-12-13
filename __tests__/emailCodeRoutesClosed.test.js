/**
 * Story 10.5 (E10; SB-18, SB-21's last signal, SB-22): the email-code routes don't serve
 * strangers or reveal verified emails.
 *
 *   Requirement 1  DELETE /api/email-verification/cleanup: no session 401, a client 403 (no
 *                  row deleted); admin and superadmin 200 with cleanedCount, expired rows only.
 *   Requirement 2  send-otp / resend-otp / verify-otp refuse password_reset and email_change
 *                  (400, today's validation shape), sending no email and writing no row;
 *                  registration (and no type) still send.
 *   Requirement 3  a public send replaces only its own flow's pending code: a client's
 *                  password-reset code survives a stranger's registration send.
 *   Requirement 4  every request counts: 10 per IP (IPv6 by /64) across addresses and 3
 *                  sends per address (lower-cased) across IPs, per 15 minutes; 429 with
 *                  today's limiter body, nothing sent.
 *   Requirement 5  resend-otp answers the same for a verified address and a fresh one; the
 *                  verified one gets no email and its row is unchanged; send-otp's data
 *                  carries no `attempts`.
 *
 * The real server.js app (support/serverApp.cjs) on the in-memory fake Supabase; the email
 * sender is mocked (codes are read from the message it would send). Every person is made up.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/auditLogger', () => stub());
const mockSendEmail = jest.fn(async () => ({ success: true }));
jest.mock('../utils/emailService', () => ({ sendEmail: (...a) => mockSendEmail(...a) }));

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

const ADMIN = '0e2e0000-0000-4000-8000-0000000005a1';
const SUPER = '0e2e0000-0000-4000-8000-0000000005a2';
const STAFF_EMAIL = 'staff-ev@e2e.test';
const THERAPIST_EMAIL = 'therapist@e2e.test';
const CLIENT_EMAIL = 'client@e2e.test';

const seed = (extra = {}) => {
  const people = journey.seedPeople();
  fake.reset({
    ...people,
    users: [
      ...people.users,
      { id: ADMIN, email: STAFF_EMAIL, role: 'admin', is_active: true, name: 'Test Admin', password_hash: 'x' },
      { id: SUPER, email: 'super-ev@e2e.test', role: 'superadmin', is_active: true, name: 'Test Super', password_hash: 'x' },
    ],
    email_verifications: [],
    revoked_users: [],
    ...extra,
  });
};

const sessionFor = (userId, role) => jwt.sign(
  { userId, role, iat_ms: Date.now(), jti: `${role}-${Math.random()}` },
  process.env.JWT_SECRET,
  { algorithm: 'HS256', expiresIn: '1h' },
);

// Every request comes from its own address unless a test says otherwise, so the per-IP
// limit only bites where a test means it to.
let n = 0;
const nextIp = () => { n += 1; return `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}`; };
let k = 0;
const address = (tag) => { k += 1; return `${tag}-${k}@e2e.test`; };

const post = (path, body, ip = nextIp()) => request(srv).post(`/api/email-verification${path}`).set('X-Forwarded-For', ip).send(body);
const rows = () => fake.rows('email_verifications');
const sentTo = (email) => mockSendEmail.mock.calls.filter(([m]) => m.to === email);
const codeIn = (call) => call[0].text.match(/verification code: (\d{6})/)[1];
const settle = () => new Promise((r) => setTimeout(r, 30));
const inMinutes = (m) => new Date(Date.now() + m * 60000).toISOString();

const LIMIT_BODY = {
  success: false,
  error: 'Email verification limit exceeded',
  message: 'Too many email verification attempts. Please try again in 15 minutes.',
};

beforeEach(() => { seed(); globalCache.clear(); mockSendEmail.mockClear(); });

describe('requirement 1: only staff can run the cleanup', () => {
  const ROWS = [
    { id: 'ev-expired', email: 'old-ev@e2e.test', otp_hash: 'a'.repeat(64), verification_type: 'registration', is_verified: false, attempts: 0, expires_at: inMinutes(-60), created_at: inMinutes(-75) },
    { id: 'ev-live', email: 'new-ev@e2e.test', otp_hash: 'b'.repeat(64), verification_type: 'registration', is_verified: false, attempts: 0, expires_at: inMinutes(10), created_at: inMinutes(-5) },
  ];
  const cleanup = (token) => {
    const r = request(srv).delete('/api/email-verification/cleanup').set('X-Forwarded-For', nextIp());
    // As koott-f's browser sends it: the cookie, from the listed origin (story 10.2).
    return token ? r.set('Cookie', `koott_session=${token}`).set('Origin', 'http://localhost:3000') : r;
  };

  test('no session: 401, nothing deleted', async () => {
    seed({ email_verifications: ROWS });
    const res = await cleanup().set('Origin', 'http://localhost:3000');
    expect(res.status).toBe(401);
    expect(rows().map((r) => r.id).sort()).toEqual(['ev-expired', 'ev-live']);
  });

  test('a client session: 403, nothing deleted', async () => {
    seed({ email_verifications: ROWS });
    const res = await cleanup(sessionFor(journey.IDS.user, 'client'));
    expect(res.status).toBe(403);
    expect(rows().map((r) => r.id).sort()).toEqual(['ev-expired', 'ev-live']);
  });

  test('a client session by Bearer: 403 too', async () => {
    seed({ email_verifications: ROWS });
    const res = await request(srv).delete('/api/email-verification/cleanup').set('X-Forwarded-For', nextIp())
      .set('Authorization', `Bearer ${sessionFor(journey.IDS.user, 'client')}`);
    expect(res.status).toBe(403);
    expect(rows()).toHaveLength(2);
  });

  test.each([['admin', ADMIN], ['superadmin', SUPER]])('%s: 200 with cleanedCount; only the expired row is gone', async (role, id) => {
    seed({ email_verifications: ROWS });
    const res = await cleanup(sessionFor(id, role));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, data: { cleanedCount: 1 } });
    expect(rows().map((r) => r.id)).toEqual(['ev-live']);
  });
});

describe('requirement 2: the public routes send no password-reset or email-change code', () => {
  const PEOPLE = [['a client', CLIENT_EMAIL], ['a staff member', STAFF_EMAIL], ['a therapist', THERAPIST_EMAIL], ['an unknown address', 'nobody-ev@e2e.test']];
  const CASES = [];
  ['/send-otp', '/resend-otp'].forEach((route) => ['password_reset', 'email_change'].forEach((type) => PEOPLE.forEach(([who, email]) => CASES.push([route, type, who, email]))));

  test.each(CASES)('%s with %s for %s: 400 Validation failed, no email, no row', async (route, type, _who, email) => {
    const res = await post(route, { email, verification_type: type });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ success: false, message: 'Validation failed' });
    expect(res.body.error).toEqual(expect.arrayContaining([expect.objectContaining({ path: 'verification_type', msg: 'Invalid verification type' })]));
    await settle();
    expect(mockSendEmail).not.toHaveBeenCalled();
    expect(rows()).toEqual([]);
  });

  test.each(['password_reset', 'email_change'])('verify-otp refuses %s the same way (the code stays unused)', async (type) => {
    const service = require('../utils/emailVerificationService');
    const row = { id: 'ev-pending', email: CLIENT_EMAIL, otp_hash: service.hashOTP(CLIENT_EMAIL, '424242'), verification_type: type, user_role: 'client', is_verified: false, attempts: 0, expires_at: inMinutes(10), created_at: inMinutes(-1) };
    seed({ email_verifications: [row] });
    const res = await post('/verify-otp', { email: CLIENT_EMAIL, otp: '424242', verification_type: type });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ success: false, message: 'Validation failed' });
    expect(res.body.error).toEqual(expect.arrayContaining([expect.objectContaining({ path: 'verification_type', msg: 'Invalid verification type' })]));
    expect(rows()).toEqual([row]);
  });

  test.each([['registration', { verification_type: 'registration' }], ['no verification_type', {}]])('%s still sends as today', async (_what, extra) => {
    const email = address('reg');
    const res = await post('/send-otp', { email, ...extra });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, message: 'OTP sent successfully', data: { email } });
    expect(sentTo(email)).toHaveLength(1);
    expect(rows()).toEqual([expect.objectContaining({ email, verification_type: 'registration', is_verified: false })]);
  });

  test('verify-otp still verifies a registration code', async () => {
    const email = address('reg-verify');
    await post('/send-otp', { email });
    const res = await post('/verify-otp', { email, otp: codeIn(sentTo(email)[0]) });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, message: 'Email verified successfully' });
  });
});

describe('requirement 3: a public send never wipes another flow\'s pending code', () => {
  // The reset stores the new password through utils/helpers.hashPassword at the production
  // cost 12 (bcryptjs, pure JS): fine idle, but it can pass Jest's 5 s default under a loaded coverage
  // run (npm run test:money). 30 s, as the suite's other slow tests; nothing checked is weakened.
  test('a client\'s password-reset code still resets after a stranger\'s registration send', async () => {
    const forgot = await request(srv).post('/api/auth/forgot-password').set('X-Forwarded-For', nextIp()).send({ email: CLIENT_EMAIL });
    expect(forgot.status).toBe(200);
    await settle();
    const [resetMail] = sentTo(CLIENT_EMAIL);
    expect(resetMail).toBeDefined();
    const resetCode = codeIn(resetMail);

    const stranger = await post('/send-otp', { email: CLIENT_EMAIL, verification_type: 'registration' });
    expect(stranger.status).toBe(200);
    expect(rows().map((r) => r.verification_type).sort()).toEqual(['password_reset', 'registration']);

    const reset = await request(srv).post('/api/auth/reset-password').set('X-Forwarded-For', nextIp())
      .send({ email: CLIENT_EMAIL, otp: resetCode, newPassword: 'Fresh-Garden-71!' });
    expect(reset.status).toBe(200);
    expect(reset.body).toMatchObject({ success: true, message: 'Password reset successfully' });
  }, 30_000);

  test('a second registration send replaces the first (tries and expiry kept)', async () => {
    const email = address('twice');
    await post('/send-otp', { email });
    const first = codeIn(sentTo(email)[0]);
    const wrong = first === '000000' ? '000001' : '000000';
    expect((await post('/verify-otp', { email, otp: wrong })).status).toBe(400);
    const { expires_at: firstExpiry } = rows()[0];

    await post('/send-otp', { email });
    const second = codeIn(sentTo(email)[1]);
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatchObject({ verification_type: 'registration', attempts: 1, expires_at: firstExpiry });
    if (second !== first) expect((await post('/verify-otp', { email, otp: first })).status).toBe(400);
    expect((await post('/verify-otp', { email, otp: second })).status).toBe(200);
  });
});

describe('requirement 4: every request counts, per IP and per address', () => {
  test('one IP: 10 sends to 10 addresses go out; the 11th answers 429 and sends nothing', async () => {
    const ip = nextIp();
    const statuses = [];
    for (let i = 0; i < 10; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      statuses.push((await post('/send-otp', { email: address('one-ip') }, ip)).status);
    }
    expect(statuses).toEqual(Array(10).fill(200));
    const eleventh = address('one-ip');
    const res = await post('/send-otp', { email: eleventh }, ip);
    expect(res.status).toBe(429);
    expect(res.body).toMatchObject(LIMIT_BODY);
    expect(mockSendEmail).toHaveBeenCalledTimes(10);
    expect(sentTo(eleventh)).toHaveLength(0);
  });

  test('IPv6 counts by /64: rotating inside one /64 gains nothing', async () => {
    const statuses = [];
    for (let i = 1; i <= 11; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      statuses.push((await post('/send-otp', { email: address('v6') }, `2001:db8:5:5::${i.toString(16)}`)).status);
    }
    expect(statuses).toEqual([...Array(10).fill(200), 429]);
    expect(mockSendEmail).toHaveBeenCalledTimes(10);
  });

  test('one address from 4 IPs: 3 sends go out; the 4th answers 429 and sends nothing', async () => {
    const email = address('one-addr');
    const statuses = [];
    for (let i = 0; i < 4; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      statuses.push((await post('/send-otp', { email })).status);
    }
    expect(statuses).toEqual([200, 200, 200, 429]);
    expect(sentTo(email)).toHaveLength(3);
  });

  test('the 429 for an address carries today\'s limiter body', async () => {
    const email = address('limit-body');
    for (let i = 0; i < 3; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await post('/send-otp', { email });
    }
    const res = await post('/send-otp', { email });
    expect(res.status).toBe(429);
    expect(res.body).toMatchObject(LIMIT_BODY);
  });

  test('send-otp and resend-otp count together, and the address is counted lower-cased', async () => {
    const tag = `Mixed-${(k += 1)}`;
    const statuses = [];
    statuses.push((await post('/send-otp', { email: `${tag}@e2e.test` })).status);
    statuses.push((await post('/resend-otp', { email: `${tag.toLowerCase()}@e2e.test` })).status);
    statuses.push((await post('/send-otp', { email: `${tag.toUpperCase()}@E2E.TEST` })).status);
    statuses.push((await post('/resend-otp', { email: `${tag.toLowerCase()}@e2e.test` })).status);
    expect(statuses).toEqual([200, 200, 200, 429]);
    expect(mockSendEmail).toHaveBeenCalledTimes(3);
  });
});

describe('requirement 5: resend says the same whether or not the address verified', () => {
  test('a verified address and a fresh one: same status, same body but the address; only the fresh one gets a code', async () => {
    const verified = address('verified');
    const fresh = address('fresh');
    const verifiedRow = { id: 'ev-verified', email: verified, otp_hash: 'c'.repeat(64), verification_type: 'registration', user_role: 'client', is_verified: true, verified_at: inMinutes(-30), attempts: 1, expires_at: inMinutes(-20), created_at: inMinutes(-35) };
    seed({ email_verifications: [verifiedRow] });

    const a = await post('/resend-otp', { email: verified });
    const b = await post('/resend-otp', { email: fresh });
    expect(a.status).toBe(200);
    expect(b.status).toBe(a.status);
    expect(a.body).toMatchObject({ success: true, message: 'OTP resent successfully', data: { email: verified } });
    expect(b.body).toMatchObject({ success: true, message: 'OTP resent successfully', data: { email: fresh } });
    expect(Object.keys(a.body).sort()).toEqual(Object.keys(b.body).sort());
    expect(Object.keys(a.body.data).sort()).toEqual(Object.keys(b.body.data).sort());
    expect(a.body.data).not.toHaveProperty('attempts');
    // The expiry reads the same way for both: about 15 minutes from now.
    [a, b].forEach((res) => {
      const ms = new Date(res.body.data.expiresAt).getTime() - Date.now();
      expect(ms).toBeGreaterThan(14 * 60000);
      expect(ms).toBeLessThanOrEqual(15 * 60000 + 1000);
    });
    const shape = (body) => ({ ...body, data: { ...body.data, email: '<address>', expiresAt: '<15 minutes>' } });
    expect(shape(a.body)).toEqual(shape(b.body));

    expect(sentTo(verified)).toHaveLength(0);
    expect(sentTo(fresh)).toHaveLength(1);
    expect(rows().find((r) => r.email === verified)).toEqual(verifiedRow);
    expect(rows().filter((r) => r.email === verified)).toHaveLength(1);
  });

  test('send-otp\'s data echoes the address and the expiry only (no attempts)', async () => {
    const email = address('no-attempts');
    const res = await post('/send-otp', { email });
    expect(res.status).toBe(200);
    expect(Object.keys(res.body.data).sort()).toEqual(['email', 'expiresAt']);
    const wrong = codeIn(sentTo(email)[0]) === '000000' ? '000001' : '000000';
    await post('/verify-otp', { email, otp: wrong });
    const again = await post('/resend-otp', { email });
    expect(again.status).toBe(200);
    expect(Object.keys(again.body.data).sort()).toEqual(['email', 'expiresAt']);
  });
});
