/**
 * Story 13.1 (R7): the client's phone login (the login sheet and the booking flow), through HTTP.
 *
 *   POST /api/phone-verification/send             a 6-digit code on WhatsApp (Interakt, mocked here)
 *   POST /api/phone-verification/verify           the code → phone token, and a login for a known number
 *   POST /api/phone-verification/create-account   a new number becomes a client account, signed in
 *
 * Real mode, not the test-number bypass: the code is generated, stored as a keyed hash and
 * checked. The test reads the code from the mocked WhatsApp sender. No network, no SMS.
 * (__tests__/phoneVerification.test.js covers the bypass modes at function level.)
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const mockSendOtp = jest.fn(async () => ({ success: true }));
jest.mock('../utils/whatsapp', () => ({ sendOtp: (...a) => mockSendOtp(...a) }));
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/emailService', () => stub());
jest.mock('../utils/leads', () => stub());
jest.mock('../analytics/analytics.service', () => stub());

const journey = require('./support/journeyApp.cjs');

journey.setTestEnv();

const jwt = require('jsonwebtoken');
const request = require('supertest');
const fake = require('./support/fakeSupabase.cjs');
const { phoneFromToken } = require('../utils/phoneVerification');
const { IDS } = journey;

const app = journey.buildApp({ '/api/phone-verification': require('../routes/phoneVerification') });

const KNOWN = '+919999999999'; // seedPeople's client
const NEW = '+919999999998';

// The routes rate-limit per IP (10 sends / 20 verifies per 15 min); each test is its own visitor.
let ip = 0;
let visitor;
const send = (phone, channel) => request(app).post('/api/phone-verification/send').set('X-Forwarded-For', visitor)
  .send({ phone, ...(channel ? { channel } : {}) });
const verify = (phone, code, headers = {}) => request(app).post('/api/phone-verification/verify').set('X-Forwarded-For', visitor)
  .set(headers).send({ phone, code });
const createAccount = (body) => request(app).post('/api/phone-verification/create-account').set('X-Forwarded-For', visitor).send(body);
const sentCode = () => mockSendOtp.mock.calls[mockSendOtp.mock.calls.length - 1][1];

beforeEach(() => {
  ip += 1;
  visitor = `198.51.100.${ip}`; // TEST-NET-2, documentation range
  fake.reset(journey.seedPeople());
  jest.clearAllMocks();
  mockSendOtp.mockImplementation(async () => ({ success: true }));
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(async () => {
  await journey.settle();
  jest.restoreAllMocks();
});

describe('POST /api/phone-verification/send', () => {
  it('sends a 6-digit code on WhatsApp and stores only its hash', async () => {
    const res = await send('9999999999'); // bare 10 digits = India

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ phone: KNOWN, channel: 'whatsapp', resendAfter: 30 });
    expect(res.body.data.devCode).toBeUndefined(); // never echoed outside dev-echo mode
    expect(mockSendOtp).toHaveBeenCalledWith(KNOWN, expect.stringMatching(/^\d{6}$/), expect.anything()); // and the code's row, for the record
    const [row] = fake.rows('phone_verifications');
    expect(row.phone).toBe(KNOWN);
    expect(row.code_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(Object.values(row)).not.toContain(sentCode()); // the code itself is never stored
  });

  it('a code that may have arrived stays good (story 7.1)', async () => {
    mockSendOtp.mockResolvedValueOnce({ success: false, unknown: true, reason: 'not known, it may have arrived' });
    expect((await send(KNOWN)).status).toBe(200);
    expect(fake.rows('phone_verifications')).toHaveLength(1);
  });

  it('rejects an invalid number (400) without sending', async () => {
    const res = await send('12345');
    expect(res.status).toBe(400);
    expect(mockSendOtp).not.toHaveBeenCalled();
  });

  it('makes a second request wait out the 30 s resend gap (429)', async () => {
    await send(KNOWN);
    const again = await send(KNOWN);
    expect(again.status).toBe(429);
    expect(again.body.retryAfter).toBeGreaterThan(0);
    expect(mockSendOtp).toHaveBeenCalledTimes(1);
  });

  it('SMS has no provider yet: 503 SMS_UNAVAILABLE', async () => {
    const res = await send(KNOWN, 'sms');
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('SMS_UNAVAILABLE');
  });

  it('a WhatsApp failure is 502 and does not count against the resend limit', async () => {
    mockSendOtp.mockResolvedValueOnce({ success: false });
    const res = await send(KNOWN);
    expect(res.status).toBe(502);
    expect(fake.rows('phone_verifications')).toHaveLength(0);
  });
});

describe('POST /api/phone-verification/verify', () => {
  it('signs a known number straight into its client account', async () => {
    await send(KNOWN);
    const res = await verify(KNOWN, sentCode());

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ phone: KNOWN, found: true, name: 'Test Client' });
    expect(phoneFromToken(res.body.data.token)).toBe(KNOWN);
    const { auth } = res.body.data;
    expect(auth.user).toMatchObject({ id: IDS.user, role: 'client', email: 'client@e2e.test' });
    expect(auth.token).toBeUndefined(); // story 10.2: the session is the koott_session cookie
    expect(jwt.verify(journey.sessionFrom(res), process.env.JWT_SECRET)).toMatchObject({ userId: IDS.user, role: 'client' });
    expect(auth.user.profile.password_hash).toBeUndefined();
    expect(fake.rows('phone_verifications')[0].verified_at).toEqual(expect.any(String));
  });

  it('keeps a new number as a lead, with a phone token for the About form', async () => {
    await send(NEW);
    const res = await verify(NEW, sentCode());
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ phone: NEW, found: false });
    expect(res.body.data.auth).toBeUndefined();
    expect(phoneFromToken(res.body.data.token)).toBe(NEW);
  });

  it('a wrong code is 400 with the tries left, and signs nobody in', async () => {
    await send(KNOWN);
    const wrong = sentCode() === '000000' ? '111111' : '000000';
    const res = await verify(KNOWN, wrong);
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('That code does not match. 4 tries left.');
    expect(res.body.data).toBeUndefined();
    expect(fake.rows('phone_verifications')[0]).toMatchObject({ attempts: 1, verified_at: null });
  });

  it('a used code cannot be used again', async () => {
    await send(KNOWN);
    const code = sentCode();
    expect((await verify(KNOWN, code)).status).toBe(200);
    const again = await verify(KNOWN, code);
    expect(again.status).toBe(400);
    expect(again.body.message).toBe('This code has expired. Please ask for a new one.');
  });

  it('after 5 wrong tries the code is locked (429), even the right one', async () => {
    await send(KNOWN);
    const code = sentCode();
    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i += 1) await verify(KNOWN, wrong);
    const res = await verify(KNOWN, code);
    expect(res.status).toBe(429);
  });

  it('a signed-in client verifying their number has it attached to their account', async () => {
    fake.reset({ ...journey.seedPeople(), clients: [{ ...journey.seedPeople().clients[0], phone_number: null }] });
    await send(NEW);
    const res = await verify(NEW, sentCode(), { Authorization: `Bearer ${journey.tokenFor(IDS.user, 'client')}` });
    expect(res.status).toBe(200);
    expect(res.body.data.attached).toBe(true);
    expect(fake.rows('clients')[0].phone_number).toBe(NEW);
  });
});

describe('POST /api/phone-verification/create-account', () => {
  const about = (phoneToken, extra = {}) => ({
    phoneToken, name: 'New Client', email: 'new.client@e2e.test', yearOfBirth: new Date().getFullYear() - 30, ...extra,
  });

  // Create-account stores a password through utils/helpers.hashPassword at the production
  // cost 12 (bcryptjs, pure JS): fine idle, but it can pass Jest's 5 s default under a loaded coverage
  // run (npm run test:money). 30 s, as the suite's other slow tests; nothing checked is weakened.
  it('creates and signs in a client for a verified new number', async () => {
    await send(NEW);
    const { token } = (await verify(NEW, sentCode())).body.data;
    const res = await createAccount(about(token));

    expect(res.status).toBe(200);
    expect(res.body.data.created).toBe(true);
    const user = fake.rows('users').find((u) => u.email === 'new.client@e2e.test');
    expect(user).toMatchObject({ role: 'client', phone_number: NEW });
    expect(fake.rows('clients').find((c) => c.user_id === user.id)).toMatchObject({ phone_number: NEW, age: 30 });
    expect(res.body.data.auth.token).toBeUndefined(); // story 10.2
    expect(jwt.verify(journey.sessionFrom(res), process.env.JWT_SECRET)).toMatchObject({ userId: user.id, role: 'client' });
    expect(res.body.data.auth.user.profile.password_hash).toBeUndefined();
  }, 30_000);

  it('refuses without a verified phone token (400 PHONE_NOT_VERIFIED)', async () => {
    const res = await createAccount(about('not-a-token'));
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('PHONE_NOT_VERIFIED');
    expect(fake.rows('users')).toHaveLength(2);
  });

  it('refuses an email that already has an account (409 EMAIL_EXISTS)', async () => {
    await send(NEW);
    const { token } = (await verify(NEW, sentCode())).body.data;
    const res = await createAccount(about(token, { email: 'client@e2e.test' }));
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('EMAIL_EXISTS');
  });
});
