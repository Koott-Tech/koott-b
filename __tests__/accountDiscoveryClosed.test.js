/**
 * Story 10.3, requirements 6 and 7 (E10; SB-21): sign-in answers no longer tell which emails
 * have an account, or which belong to staff and therapists.
 *
 *   Requirement 6  POST /api/auth/forgot-password: a client email, a staff email, a therapist
 *                  email and an unknown email all get the same status and the same message;
 *                  each account gets a code at the address Koott has (story 5.10), the unknown
 *                  one none. The email login keeps one message for an
 *                  unknown email and a wrong password (client, staff and therapist alike).
 *   Requirement 7  With no session: GET /api/email-verification/check-status/:email is gone
 *                  (404), and no public therapist answer (list, by slug, details, packages,
 *                  order) carries an email.
 *
 * The real server.js app (support/serverApp.cjs) on the in-memory fake Supabase; the email
 * code sender is mocked (no email leaves). Every person here is made up.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
jest.mock('../utils/passwordCost', () => ({ PASSWORD_COST: 6 }));
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/auditLogger', () => stub());
const mockSendCode = jest.fn(async () => true);
jest.mock('../utils/emailVerificationService', () => ({
  generateOTP: () => '012345',
  hashOTP: () => 'ab',
  sendOTPEmail: (...a) => mockSendCode(...a),
  isEmailVerified: async () => true,
}));

const request = require('supertest');
const bcrypt = require('bcryptjs');
const fake = require('./support/fakeSupabase.cjs');
const { loadServer, listen, close } = require('./support/serverApp.cjs');

const app = loadServer(require);
let srv;
beforeAll(async () => { srv = await listen(app); });
afterAll(() => close(srv));

const HASH = bcrypt.hashSync('Right-Pass-1!', 4);
const PEOPLE = {
  client: { id: '0e2e0000-0000-4000-8000-0000000000e1', email: 'client-fp@e2e.test', role: 'client' },
  staff: { id: '0e2e0000-0000-4000-8000-0000000000e2', email: 'staff-fp@e2e.test', role: 'admin' },
  therapist: { id: '0e2e0000-0000-4000-8000-0000000000e3', email: 'therapist-fp@e2e.test', role: 'psychologist' },
};
const THERAPIST_ROW = {
  id: PEOPLE.therapist.id, first_name: 'Test', last_name: 'Therapist', email: PEOPLE.therapist.email, phone: '+910000000001',
  password_hash: HASH, is_active: true, shown_on_site: true, slug: 'test-therapist', designation: 'Psychologist', individual_session_price: 999,
  created_at: '2026-12-01T00:00:00Z',
};

function seedAll() {
  fake.reset({
    users: [
      { ...PEOPLE.client, password_hash: HASH, is_active: true, name: 'Test Client' },
      { ...PEOPLE.staff, password_hash: HASH, is_active: true, name: 'Test Staff' },
      // Some therapists also have a users row (role psychologist): it must answer the same.
      { ...PEOPLE.therapist, password_hash: HASH, is_active: true, name: 'Test Therapist' },
    ],
    clients: [{ id: '0e2e0000-0000-4000-8000-0000000000e4', user_id: PEOPLE.client.id, first_name: 'Test', last_name: 'Client', email: PEOPLE.client.email }],
    psychologists: [THERAPIST_ROW],
  });
}

let ip = 0;
const from = () => `192.0.2.${(ip += 1) % 250}`;
const forgot = (email) => request(srv).post('/api/auth/forgot-password').set('X-Forwarded-For', from()).send({ email });
const settle = () => new Promise((r) => setTimeout(r, 30));

beforeEach(() => { seedAll(); mockSendCode.mockClear(); });

describe('requirement 6: forgot-password answers the same for every email', () => {
  test('client, staff, therapist and unknown: same status, same message; each account gets a code', async () => {
    const answers = {};
    for (const [who, email] of [['client', PEOPLE.client.email], ['staff', PEOPLE.staff.email], ['therapist', PEOPLE.therapist.email], ['unknown', 'nobody-fp@e2e.test']]) {
      // eslint-disable-next-line no-await-in-loop
      const res = await forgot(email);
      answers[who] = { status: res.status, body: res.body };
    }
    await settle();
    const expected = {
      status: 200,
      body: { success: true, message: 'If this email belongs to a Koott client account, we have sent it a code to reset the password.', data: null },
    };
    expect(answers).toEqual({ client: expected, staff: expected, therapist: expected, unknown: expected });
    expect(mockSendCode.mock.calls).toEqual([
      [PEOPLE.client.email, '012345', 'password_reset', 'client'],
      [PEOPLE.staff.email, '012345', 'password_reset', 'admin'],
      [PEOPLE.therapist.email, '012345', 'password_reset', 'psychologist'],
    ]);
  });

  test('a therapist with no users row answers the same too, and gets a code', async () => {
    fake.reset({ users: [], psychologists: [THERAPIST_ROW] });
    const res = await forgot(PEOPLE.therapist.email);
    expect(res.status).toBe(200);
    expect(res.body.message).toMatch(/^If this email belongs to a Koott client account/);
    await settle();
    expect(mockSendCode.mock.calls).toEqual([[PEOPLE.therapist.email, '012345', 'password_reset', 'psychologist']]);
  });

  test('a client whose code cannot be sent still gets the same answer', async () => {
    mockSendCode.mockRejectedValueOnce(new Error('mail server down'));
    const res = await forgot(PEOPLE.client.email);
    expect(res.status).toBe(200);
    expect(res.body.message).toMatch(/^If this email belongs to a Koott client account/);
  });

  test('no email is still 400', async () => {
    const res = await request(srv).post('/api/auth/forgot-password').set('X-Forwarded-For', from()).send({});
    expect(res.status).toBe(400);
  });
});

describe('requirement 6: the email login has one message for an unknown email and a wrong password', () => {
  const login = (email, password) => request(srv).post('/api/auth/login').set('X-Forwarded-For', from()).send({ email, password });
  const one = (person) => {
    // One account only.
    if (person === 'therapist') fake.reset({ users: [], psychologists: [THERAPIST_ROW] });
    else fake.reset({ users: [{ ...PEOPLE[person], password_hash: HASH, is_active: true }], clients: [], psychologists: [] });
  };

  test('unknown email and a wrong password for a client, staff member and therapist: one 401, one message', async () => {
    fake.reset({ users: [], clients: [], psychologists: [] });
    const unknown = await login('nobody-login@e2e.test', 'Whatever-1!');
    const wrong = {};
    for (const person of ['client', 'staff', 'therapist']) {
      one(person);
      // eslint-disable-next-line no-await-in-loop
      const res = await login(PEOPLE[person].email, 'Wrong-Pass-1!');
      wrong[person] = { status: res.status, message: res.body.message };
    }
    const expected = { status: 401, message: 'Invalid email or password' };
    expect({ status: unknown.status, message: unknown.body.message }).toEqual(expected);
    expect(wrong).toEqual({ client: expected, staff: expected, therapist: expected });
  });
});

describe('requirement 7: no public email lookups', () => {
  test('GET /api/email-verification/check-status/:email is gone (404)', async () => {
    const res = await request(srv).get(`/api/email-verification/check-status/${encodeURIComponent(PEOPLE.client.email)}`).set('X-Forwarded-For', from());
    expect(res.status).toBe(404);
    expect(JSON.stringify(res.body)).not.toContain(PEOPLE.client.email);
  });

  test.each([
    ['the list', '/api/public/psychologists'],
    ['by slug', '/api/public/psychologists/by-slug/test-therapist'],
    ['details', `/api/public/psychologists/${PEOPLE.therapist.id}/details`],
    ['packages', `/api/public/psychologists/${PEOPLE.therapist.id}/packages`],
    ['order', '/api/public/psychologists/order'],
  ])('the public therapist %s carries no email', async (_what, path) => {
    const res = await request(srv).get(path).set('X-Forwarded-For', from());
    expect(res.status).toBeLessThan(500);
    const text = JSON.stringify(res.body);
    expect(text).not.toContain(PEOPLE.therapist.email);
    expect(text).not.toMatch(/"email"\s*:/);
  });

  test('the list and the profile do answer the therapist (so the check above is not vacuous)', async () => {
    const list = await request(srv).get('/api/public/psychologists').set('X-Forwarded-For', from());
    expect(JSON.stringify(list.body)).toContain(PEOPLE.therapist.id);
    const details = await request(srv).get(`/api/public/psychologists/${PEOPLE.therapist.id}/details`).set('X-Forwarded-For', from());
    expect(details.status).toBe(200);
    expect(JSON.stringify(details.body)).toContain('Therapist');
  });
});

