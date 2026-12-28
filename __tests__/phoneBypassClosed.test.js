/**
 * Story 10.3, requirements 1 and 2 (E10; SB-09, AD-18): the demo's testing-phase phone code
 * opens no existing account, and no phone code bypass can start against production.
 *
 *   Requirement 1  With PHONE_OTP_ANY_NUMBER on, the test code on a number that already has a
 *                  client account answers 409 PHONE_NEEDS_REAL_CODE: no koott_session cookie,
 *                  no token, no account details. The same phone token cannot sign in through
 *                  create-account either. A number with no account still creates one; a
 *                  signed-in client still adds the number to their own account. A real code
 *                  and a reserved PHONE_OTP_TEST_NUMBERS number still sign in (Boundaries).
 *   Requirement 2  config/env.js check() (what `node server.js` runs at boot) stops on
 *                  PHONE_OTP_ANY_NUMBER, PHONE_OTP_TEST_NUMBERS or PHONE_OTP_DEV_ECHO when a
 *                  database setting names a project in PRODUCTION_SUPABASE_REFS, or with
 *                  NODE_ENV=production and that list empty; a laptop, CI and the demo (list
 *                  set, its own project) start as today.
 *
 * Supabase is the in-memory fake; WhatsApp is mocked. Every project ref here is made up.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/auditLogger', () => stub());
jest.mock('../utils/emailService', () => stub());
jest.mock('../utils/leads', () => stub());
jest.mock('../analytics/analytics.service', () => stub());
const mockSendOtp = jest.fn(async () => ({ success: true }));
jest.mock('../utils/whatsapp', () => ({ sendOtp: (...a) => mockSendOtp(...a) }));

const path = require('path');
const { spawn } = require('child_process');
const request = require('supertest');
const journey = require('./support/journeyApp.cjs');
const fake = require('./support/fakeSupabase.cjs');
const { REQUIRED_OK } = require('./support/envTestKit.cjs');
const { freePort } = require('./support/ownServer.cjs');

journey.setTestEnv();

const app = journey.buildApp({ '/api/phone-verification': require('../routes/phoneVerification') });

const USER = '0e2e0000-0000-4000-8000-0000000000c1';
const CLIENT = '0e2e0000-0000-4000-8000-0000000000c2';
const OTHER_USER = '0e2e0000-0000-4000-8000-0000000000c3';
const OTHER_CLIENT = '0e2e0000-0000-4000-8000-0000000000c4';
const HELD = '+919800000001'; // the account's number
const FREE = '+919800000002'; // no account holds it

function seed() {
  fake.reset({
    users: [
      { id: USER, email: 'holder@e2e.test', role: 'client', is_active: true, name: 'Holder Person', password_hash: 'x' },
      { id: OTHER_USER, email: 'other@e2e.test', role: 'client', is_active: true, name: 'Other Person', password_hash: 'x' },
    ],
    clients: [
      { id: CLIENT, user_id: USER, first_name: 'Holder', last_name: 'Person', email: 'holder@e2e.test', phone_number: HELD },
      { id: OTHER_CLIENT, user_id: OTHER_USER, first_name: 'Other', last_name: 'Person', email: 'other@e2e.test', phone_number: null },
    ],
    phone_verifications: [],
    booking_leads: [],
  });
}

let ip = 0;
const visitor = () => `198.51.100.${(ip += 1) % 250}`;
const post = (p, body, headers = {}) => request(app).post(`/api/phone-verification${p}`).set('X-Forwarded-For', visitor()).set(headers).send(body);
const sessionCookies = (res) => [].concat(res.headers['set-cookie'] || []).filter((c) => c.startsWith('koott_session='));
const about = { name: 'New Tester', email: 'new-tester@e2e.test', yearOfBirth: new Date().getFullYear() - 30 };

beforeEach(() => {
  seed();
  mockSendOtp.mockClear();
  ['PHONE_OTP_ANY_NUMBER', 'PHONE_OTP_TEST_NUMBERS', 'PHONE_OTP_DEV_ECHO'].forEach((k) => delete process.env[k]);
  process.env.PHONE_OTP_TEST_CODE = '123456';
});

describe('requirement 1: the testing-phase code opens no existing account', () => {
  beforeEach(() => { process.env.PHONE_OTP_ANY_NUMBER = 'on'; });

  test('verify on a number with an account: 409, no session, no account details', async () => {
    const res = await post('/verify', { phone: HELD, code: '123456' });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      success: false,
      code: 'PHONE_NEEDS_REAL_CODE',
      message: 'This number already has a Koott account. Please verify it with a real code to sign in, or log in with your email.',
    });
    expect(sessionCookies(res)).toEqual([]);
    expect(JSON.stringify(res.body)).not.toMatch(/holder@e2e\.test|Holder|token|auth/i);
  });

  test('the same number cannot sign in through create-account with a test-code phone token', async () => {
    // A phone token from the test code on the number while it had no account…
    fake.reset({ ...{ users: [], clients: [], phone_verifications: [], booking_leads: [] } });
    const v = await post('/verify', { phone: HELD, code: '123456' });
    expect(v.status).toBe(200);
    expect(v.body.data).toMatchObject({ found: false, dummy: true });
    // …then the account holding it appears: create-account must not sign into it.
    seed();
    const c = await post('/create-account', { phoneToken: v.body.data.token, ...about });
    expect(c.status).toBe(409);
    expect(c.body.code).toBe('PHONE_NEEDS_REAL_CODE');
    expect(sessionCookies(c)).toEqual([]);
    expect(JSON.stringify(c.body)).not.toMatch(/holder@e2e\.test|token|auth/i);
  });

  // Create-account stores a password through utils/helpers.hashPassword at the production
  // cost 12 (bcryptjs, pure JS): fine idle, but it can pass Jest's 5 s default under a loaded coverage
  // run (npm run test:money). 30 s, as the suite's other slow tests; nothing checked is weakened.
  test('a number with no account still goes on to create one, signed in', async () => {
    const v = await post('/verify', { phone: FREE, code: '123456' });
    expect(v.status).toBe(200);
    expect(v.body.data).toMatchObject({ found: false, dummy: true, phone: FREE });
    expect(sessionCookies(v)).toEqual([]);
    const c = await post('/create-account', { phoneToken: v.body.data.token, ...about });
    expect(c.status).toBe(200);
    expect(c.body.data).toMatchObject({ created: true, auth: { user: { role: 'client', email: 'new-tester@e2e.test' } } });
    expect(sessionCookies(c)).toHaveLength(1);
  }, 30_000);

  test('a signed-in client adds the number to their own account as today', async () => {
    const res = await post('/verify', { phone: FREE, code: '123456' }, { Authorization: `Bearer ${journey.tokenFor(OTHER_USER, 'client')}` });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ attached: true });
    expect(fake.rows('clients').find((c) => c.id === OTHER_CLIENT).phone_number).toBe(FREE);
  });

  test('a wrong code is still refused as before', async () => {
    const res = await post('/verify', { phone: HELD, code: '654321' });
    expect(res.status).toBe(400);
    expect(sessionCookies(res)).toEqual([]);
  });
});

describe('unchanged: a real code and a reserved test number still sign in', () => {
  test('a real WhatsApp code on a number with an account signs in', async () => {
    const sent = await post('/send', { phone: HELD });
    expect(sent.status).toBe(200);
    const code = mockSendOtp.mock.calls[0][1];
    const res = await post('/verify', { phone: HELD, code });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ found: true, auth: { user: { id: USER, role: 'client' } } });
    expect(sessionCookies(res)).toHaveLength(1);
  });

  test('a number in PHONE_OTP_TEST_NUMBERS with the test code signs in', async () => {
    process.env.PHONE_OTP_TEST_NUMBERS = HELD;
    const res = await post('/verify', { phone: HELD, code: '123456' });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ found: true, auth: { user: { id: USER } } });
    expect(sessionCookies(res)).toHaveLength(1);
  });
});

describe('requirement 2: no phone bypass against production', () => {
  const loadEnv = () => require('../config/env');
  const MADE_UP_PROD = 'madeupprodref000000001';
  const MADE_UP_DEMO = 'madeupdemoref000000002';
  const BYPASSES = [
    ['PHONE_OTP_ANY_NUMBER', 'on'],
    ['PHONE_OTP_TEST_NUMBERS', '+919800000009'],
    ['PHONE_OTP_DEV_ECHO', 'on'],
  ];
  // KOOTT_ENV: needed with NODE_ENV=production since story 1.4.
  const prod = { ...REQUIRED_OK, NODE_ENV: 'production', KOOTT_ENV: 'production', SUPABASE_URL: `https://${MADE_UP_PROD}.supabase.co` };

  test('PRODUCTION_SUPABASE_REFS is declared in config/env.js with its doc', () => {
    const def = loadEnv().SETTINGS.find((s) => s.name === 'PRODUCTION_SUPABASE_REFS');
    expect(def).toMatchObject({ type: 'list', doc: expect.stringMatching(/PHONE_OTP_ANY_NUMBER/) });
    expect(def.required).toBeFalsy();
  });

  test.each(BYPASSES)('%s against a listed production project stops the boot, naming it', (name, value) => {
    const problems = loadEnv().check({ ...prod, PRODUCTION_SUPABASE_REFS: MADE_UP_PROD, [name]: value });
    expect(problems).toEqual([{ name, problem: expect.stringMatching(/production Supabase project/) }]);
    expect(JSON.stringify(problems)).not.toContain(MADE_UP_PROD);
  });

  test.each(BYPASSES)('%s with NODE_ENV=production and no PRODUCTION_SUPABASE_REFS stops the boot (fails closed)', (name, value) => {
    const problems = loadEnv().check({ ...prod, KOOTT_ENV: 'demo', SUPABASE_URL: `https://${MADE_UP_DEMO}.supabase.co`, [name]: value });
    expect(problems).toEqual([{ name, problem: expect.stringMatching(/needs PRODUCTION_SUPABASE_REFS/) }]);
  });

  test('all three on: each is named', () => {
    const all = Object.fromEntries(BYPASSES);
    const problems = loadEnv().check({ ...prod, PRODUCTION_SUPABASE_REFS: `other,${MADE_UP_PROD}`, ...all });
    expect(problems.map((p) => p.name).sort()).toEqual(BYPASSES.map(([n]) => n).sort());
  });

  test('a listed ref in DATABASE_URL (the pooler) counts too', () => {
    const problems = loadEnv().check({
      ...prod, SUPABASE_URL: `https://${MADE_UP_DEMO}.supabase.co`, PRODUCTION_SUPABASE_REFS: MADE_UP_PROD,
      DATABASE_URL: `postgresql://postgres.${MADE_UP_PROD}:pw@pooler.example.invalid:6543/postgres`, PHONE_OTP_ANY_NUMBER: 'on',
    });
    expect(problems.map((p) => p.name)).toEqual(['PHONE_OTP_ANY_NUMBER']);
  });

  test.each(BYPASSES)('%s on the demo (NODE_ENV=production, its own project, the list set) starts as today', (name, value) => {
    expect(loadEnv().check({
      ...prod, KOOTT_ENV: 'demo', SUPABASE_URL: `https://${MADE_UP_DEMO}.supabase.co`, PRODUCTION_SUPABASE_REFS: MADE_UP_PROD, [name]: value,
    })).toEqual([]);
  });

  test.each(BYPASSES)('%s on a laptop (development, local data) and in CI (test) starts as today', (name, value) => {
    expect(loadEnv().check({ ...REQUIRED_OK, NODE_ENV: 'development', [name]: value })).toEqual([]);
    expect(loadEnv().check({ ...REQUIRED_OK, NODE_ENV: 'test', [name]: value })).toEqual([]);
  });

  test('production with no bypass and no list starts as today', () => {
    expect(loadEnv().check(prod)).toEqual([]);
    expect(loadEnv().check({ ...prod, PHONE_OTP_ANY_NUMBER: 'off', PHONE_OTP_DEV_ECHO: 'false' })).toEqual([]);
  });

  test('the listed refs also join the local-data rule: a laptop may not name one', () => {
    const problems = loadEnv().check({ ...REQUIRED_OK, NODE_ENV: 'test', PRODUCTION_SUPABASE_REFS: MADE_UP_PROD, SUPABASE_URL: `https://${MADE_UP_PROD}.supabase.co` });
    expect(problems).toEqual([{ name: 'SUPABASE_URL', problem: expect.stringMatching(/production Supabase project/) }]);
  });

  test('`node server.js` with the bypass against a listed project exits before it listens, naming the setting', async () => {
    const port = await freePort();
    const env = {
      PATH: process.env.PATH, HOME: process.env.HOME, PORT: String(port), LIVE_JOBS: 'off', AUTO_TASKS: 'off', BOOKING_SWEEPER: 'off',
      ...prod, PRODUCTION_SUPABASE_REFS: MADE_UP_PROD, PHONE_OTP_ANY_NUMBER: 'on',
    };
    const child = spawn(process.execPath, ['-r', path.join(__dirname, 'support', 'noDotenv.cjs'), 'server.js'], { cwd: path.join(__dirname, '..'), env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { out += c; });
    const code = await new Promise((resolve) => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); resolve('still running after 15 s'); }, 15000);
      child.on('exit', (c) => { clearTimeout(timer); resolve(c); });
    });
    expect(code).toBe(1);
    expect(out).toMatch(/PHONE_OTP_ANY_NUMBER \(a phone code bypass must not run against a production Supabase project/);
    expect(out).not.toMatch(/running on port/);
  }, 20000);
});
