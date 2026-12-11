/**
 * Story 13.3, requirement 2: the five SB-14 sites no longer log personal data or secrets.
 * Each test drives one site with known values and looks for them in
 *   - what the logger wrote (console.* goes through the console bridge, as on the server), and
 *   - what reached console.* at all (the site must be deleted or log only ids, not lean on
 *     the redaction list).
 *
 *   1. create psychologist: the request body (initial password, email, phone, names)
 *   2. payment success: the request body and every request header (authorization, cookie)
 *   3. payment order: the client's name, email and phone in the request body
 *   4. the Google OAuth callback (server.js's until story 10.1, now routes/oauth.js): the code
 *   5. Google sign-in: the Google account's email and name
 *
 * Written before the fix (expected to fail until the sites were changed).
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.setTimeout(30000);
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const mockRzp = {
  orders: { create: jest.fn(async () => { throw new Error('no Razorpay in tests'); }), cancel: jest.fn(async () => ({})) },
  payments: { fetch: jest.fn(), refund: jest.fn() },
};
jest.mock('razorpay', () => jest.fn(() => mockRzp));
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/emailService', () => stub());
jest.mock('../utils/interaktService', () => stub());
jest.mock('../utils/meetLinkService', () => stub());
jest.mock('../utils/userInteractionLogger', () => stub());
jest.mock('../utils/auditLogger', () => stub());
jest.mock('../utils/securityNotifications', () => stub());
jest.mock('../services/receiptService', () => stub());
jest.mock('../analytics/analytics.service', () => stub());

const util = require('util');
const request = require('supertest');
const journey = require('./support/journeyApp.cjs');
const fake = require('./support/fakeSupabase.cjs');

const KNOWN = {
  email: 'zebulon.quill@example.test',
  password: 'Hunter2-Secret-Pass',
  firstName: 'Zebulon',
  lastName: 'Quillfeather',
  phone: '+91 98765 43210',
  phoneDigits: '98765 43210',
  jwt: 'eyJhbGciOiJIUzI1NiJ9.eyJ1c2VySWQiOiJ1LTEifQ.c2lnbmF0dXJlLXZhbHVl',
  cookie: 'koott_session=cookieValueXyz123',
  oauthCode: '4/0AbCdEfGhIjKlMnOpQrStUvWxYz-knownOAuthCode',
};

const mockRes = () => {
  const res = { statusCode: 200, body: undefined };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  res.send = (b) => { res.body = b; return res; };
  res.set = () => res;
  res.setHeader = () => res;
  return res;
};

/** Everything logged while fn runs: through the logger (bridge on) and as raw console args. */
async function watchLogs(fn) {
  const logger = require('../utils/logger');
  const cap = logger.capture();
  logger.installConsoleBridge();
  const raw = [];
  ['log', 'info', 'warn', 'error', 'debug'].forEach((m) => {
    const bridged = console[m];
    console[m] = (...args) => {
      raw.push(args.map((a) => (typeof a === 'string' ? a : util.inspect(a, { depth: 10 }))).join(' '));
      bridged(...args);
    };
  });
  try {
    await fn();
    await journey.settle();
  } finally {
    logger.removeConsoleBridge();
    cap.restore();
  }
  return { logged: cap.text(), raw: raw.join('\n') };
}

const expectNone = ({ logged, raw }, values) => {
  values.forEach((v) => {
    expect(logged).not.toContain(v);
    expect(raw).not.toContain(v);
  });
};

beforeAll(() => {
  journey.setTestEnv();
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterAll(() => jest.restoreAllMocks());
beforeEach(() => fake.reset(journey.seedPeople()));

it('1. create psychologist logs no password, email, phone or name', async () => {
  const { createPsychologist } = require('../controllers/adminController');
  const req = {
    body: { email: KNOWN.email, password: KNOWN.password, first_name: KNOWN.firstName, last_name: KNOWN.lastName, phone: KNOWN.phone },
    user: { id: '0e2e0000-0000-4000-8000-0000000000a1', role: 'admin' },
    headers: {},
  };
  const out = await watchLogs(() => createPsychologist(req, mockRes()));
  expectNone(out, [KNOWN.email, KNOWN.password, KNOWN.firstName, KNOWN.lastName, KNOWN.phoneDigits]);
});

it('2. payment success logs neither the body nor the request headers', async () => {
  const { handlePaymentSuccess } = require('../controllers/paymentController');
  const headers = { authorization: `Bearer ${KNOWN.jwt}`, cookie: KNOWN.cookie, 'content-type': 'application/json' };
  // A null body takes the handler into its catch block, which logged body and headers again.
  const out = await watchLogs(async () => {
    await handlePaymentSuccess({ body: { razorpay_order_id: 'order_x', clientEmail: KNOWN.email }, headers }, mockRes());
    await handlePaymentSuccess({ body: null, headers }, mockRes());
  });
  expectNone(out, [KNOWN.jwt, KNOWN.cookie, 'cookieValueXyz123', KNOWN.email]);
});

it("3. payment order logs no client name, email or phone", async () => {
  const { createPaymentOrder } = require('../controllers/paymentController');
  const req = {
    body: {
      psychologistId: journey.IDS.therapist, amount: 1500, scheduledDate: journey.istDate(3), scheduledTime: '10:00:00',
      clientName: `${KNOWN.firstName} ${KNOWN.lastName}`, clientEmail: KNOWN.email, clientPhone: KNOWN.phone,
    },
    user: { id: journey.IDS.user, role: 'client' },
    headers: {},
  };
  const out = await watchLogs(() => createPaymentOrder(req, mockRes()));
  expectNone(out, [KNOWN.email, KNOWN.firstName, KNOWN.lastName, KNOWN.phoneDigits]);
});

describe('4. server.js Google OAuth callback', () => {
  let srv;
  let serverApp;
  beforeAll(async () => {
    serverApp = require('./support/serverApp.cjs');
    srv = await serverApp.listen(serverApp.loadServer(require, { GOOGLE_CLIENT_ID: 'client-id.apps.test', GOOGLE_CLIENT_SECRET: 'client-secret-test' }));
  });
  afterAll(() => serverApp.close(srv));

  // Since story 10.1 the callback is routes/oauth.js's and needs an admin's signed state
  // before it exchanges anything: the test brings one, so the exchange (and its failure) runs.
  it('logs no authorization code', async () => {
    const { OAuth2Client } = require('google-auth-library');
    const getToken = jest.spyOn(OAuth2Client.prototype, 'getToken').mockRejectedValue(new Error('invalid_grant (test)'));
    const ADMIN = '0e2e0000-0000-4000-8000-0000000000ad';
    fake.reset({ ...journey.seedPeople(), users: [{ id: ADMIN, email: 'admin@e2e.test', role: 'admin', is_active: true }] });
    const oauthState = require('../utils/oauthState');
    const state = oauthState.sign({ userId: ADMIN, purpose: oauthState.PURPOSES.COMPANY_GOOGLE, account: 'calendar' });
    try {
      const out = await watchLogs(() => request(srv)
        .get(`/api/oauth2/callback?code=${encodeURIComponent(KNOWN.oauthCode)}&scope=calendar&state=${encodeURIComponent(state)}`)
        .set('X-Forwarded-For', '198.51.100.40'));
      expect(getToken).toHaveBeenCalled();
      expectNone(out, [KNOWN.oauthCode, 'knownOAuthCode']);
    } finally {
      getToken.mockRestore();
    }
  });
});

it('5. Google sign-in logs neither the email nor the name', async () => {
  const { OAuth2Client } = require('google-auth-library');
  const verify = jest.spyOn(OAuth2Client.prototype, 'verifyIdToken').mockResolvedValue({
    getPayload: () => ({ email: KNOWN.email, name: `${KNOWN.firstName} ${KNOWN.lastName}`, sub: '1098765', picture: 'https://example.test/p.png' }),
  });
  // No built-in client id since story 13.4a: the test brings its own (fake) one.
  process.env.FRONTEND_GOOGLE_CLIENT_ID = 'client-id.apps.test';
  try {
    const { googleLogin } = require('../controllers/authController');
    // A Google-issued ID token's shape (story 10.1: the issuer picks the Google check).
    const claims = Buffer.from(JSON.stringify({ iss: 'https://accounts.google.com', sub: '1098765' })).toString('base64url');
    const idToken = `eyJhbGciOiJSUzI1NiJ9.${claims}.c2ln`;
    const out = await watchLogs(() => googleLogin({ body: { idToken }, headers: {} }, mockRes()));
    expect(verify).toHaveBeenCalled();
    expectNone(out, [KNOWN.email, KNOWN.firstName, KNOWN.lastName]);
  } finally {
    verify.mockRestore();
    delete process.env.FRONTEND_GOOGLE_CLIENT_ID;
  }
});
