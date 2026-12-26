/**
 * Shared set-up for the money and login journey tests (story 13.1, requirements 7–8).
 *
 * setTestEnv()  fake, test-only secrets: no real Razorpay keys, JWT secret or Supabase URL.
 *               Call it before requiring any route (config/razorpay.js reads env at load).
 * buildApp()    the real routers behind the same JSON body parser server.js uses, so tests
 *               go through HTTP (supertest) exactly as the browser and Razorpay do. server.js
 *               itself is not imported: it listens on a port and starts cron jobs on load.
 *               moneyWebhook.test.js checks server.js still keeps the raw body this way.
 */
const crypto = require('crypto');
const jwt = require('jsonwebtoken');

const TEST_ENV = {
  JWT_SECRET: 'journey-test-jwt-secret',
  RAZORPAY_TEST_KEY_ID: 'rzp_test_journey',
  RAZORPAY_TEST_KEY_SECRET: 'journey-test-key-secret',
  RAZORPAY_TEST_WEBHOOK_SECRET: 'journey-test-webhook-secret',
  FRONTEND_URL: 'http://localhost:3000',
  ALLOWED_ORIGINS: 'http://localhost:3000', // koott-b does not start without it: the Origin check is on, as in production
  REFUND_EMAILS: 'off',
  LIVE_JOBS: 'off',
};

function setTestEnv() {
  unrefBackgroundTimers();
  Object.assign(process.env, TEST_ENV);
  ['RAZORPAY_USE_PRODUCTION', 'RAZORPAY_WEBHOOK_SECRET', 'RAZORPAY_SUCCESS_URL', 'REQUIRE_PHONE_OTP',
    'PHONE_OTP_ANY_NUMBER', 'PHONE_OTP_TEST_NUMBERS', 'PHONE_OTP_DEV_ECHO', 'PAYMENT_ALERT_EMAIL', 'COMPANY_ADMIN_EMAIL']
    .forEach((k) => delete process.env[k]);
}

/**
 * Modules loaded here start timers that outlive a test file (utils/tokenRevocation.js cleans
 * up hourly; createPaymentOrder races Razorpay against a 30 s timeout). Unref'd, they no
 * longer keep Jest from exiting when a file is run on its own. Behaviour is unchanged.
 */
function unrefBackgroundTimers() {
  if (global.__journeyTimersUnrefd) return;
  global.__journeyTimersUnrefd = true;
  const { setInterval: realInterval, setTimeout: realTimeout } = global;
  global.setInterval = (...a) => { const t = realInterval(...a); t?.unref?.(); return t; };
  global.setTimeout = (fn, ms, ...a) => { const t = realTimeout(fn, ms, ...a); if (ms >= 1000) t?.unref?.(); return t; };
}

/**
 * A signed-in person's request comes from a page of the site, and the browser says so by itself. A test
 * that gives an Origin or Referer of its own keeps it, and is refused or not by middleware/csrf.js.
 */
function fromTheSite(req, _res, next) {
  if (req.headers.authorization && !req.headers.origin && !req.headers.referer) req.headers.origin = TEST_ENV.FRONTEND_URL;
  next();
}

function buildApp(mounts) {
  const express = require('express');
  const app = express();
  app.set('trust proxy', 1); // as server.js: req.ip from X-Forwarded-For (rate limits key on it)
  app.set('query parser', 'extended'); // as server.js (qs, as Express 4 did)
  app.use(fromTheSite);
  // server.js's own limits and parsers.
  const { requestSizeLimiter, readBody } = require('../../middleware/bodyLimits');
  app.use(requestSizeLimiter, readBody);
  Object.entries(mounts).forEach(([path, router]) => app.use(path, router));
  return app;
}

/**
 * Load a CommonJS file without Jest's Babel transform, its dependencies still through
 * `jestRequire` (so jest.mock applies). Needed for controllers/clientController.js, which
 * declares `let package` (line ~4139): legal in Node's sloppy-mode CommonJS, a syntax error
 * under Babel's strict module parsing. `alsoRaw` lists other absolute paths (e.g. the route
 * file that requires it) to load the same way. Not instrumented for coverage.
 */
function requireWithoutBabel(absPath, jestRequire, alsoRaw = []) {
  const fs = require('fs');
  const path = require('path');
  const raw = new Set([absPath, ...alsoRaw].map((p) => require.resolve(p)));
  const cache = new Map();
  const load = (file) => {
    if (cache.has(file)) return cache.get(file).exports;
    const mod = { exports: {} };
    cache.set(file, mod);
    const dir = path.dirname(file);
    const req = (spec) => {
      const resolved = spec.startsWith('.') ? require.resolve(path.resolve(dir, spec)) : spec;
      return raw.has(resolved) ? load(resolved) : jestRequire(resolved);
    };
    // `jest` as Jest gives it to every file it loads: server.js knows by it that it is under test.
    // eslint-disable-next-line no-new-func
    new Function('exports', 'require', 'module', '__filename', '__dirname', 'jest', fs.readFileSync(file, 'utf8'))(mod.exports, req, mod, file, dir, jest);
    return mod.exports;
  };
  return load(require.resolve(absPath));
}

/** A backend login token, as utils/helpers.generateToken makes it. */
const tokenFor = (userId, role) => jwt.sign({ userId, role }, process.env.JWT_SECRET, { expiresIn: '1h' });

/**
 * The session a login answer set: the koott_session cookie's token from Set-Cookie (story
 * 10.2: no login body carries it), or null. Tests and scripts send it on as Bearer.
 */
function sessionFrom(res) {
  const raw = res && res.headers && res.headers['set-cookie'];
  const list = Array.isArray(raw) ? raw : (raw ? [raw] : []);
  const line = list.find((c) => c.startsWith('koott_session=') && !/expires=Thu, 01 Jan 1970/i.test(c));
  if (!line) return null;
  return decodeURIComponent(line.slice('koott_session='.length).split(';')[0]) || null;
}

/** What Razorpay puts in X-Razorpay-Signature: HMAC-SHA256 of the exact body, webhook secret. */
const webhookSignature = (rawBody, secret = TEST_ENV.RAZORPAY_TEST_WEBHOOK_SECRET) =>
  crypto.createHmac('sha256', secret).update(rawBody).digest('hex');

/** What Razorpay Checkout returns to the browser: HMAC-SHA256 of "order|payment", key secret. */
const checkoutSignature = (orderId, paymentId, secret = TEST_ENV.RAZORPAY_TEST_KEY_SECRET) =>
  crypto.createHmac('sha256', secret).update(`${orderId}|${paymentId}`).digest('hex');

/** A date `days` from today, IST calendar (YYYY-MM-DD). */
const istDate = (days) => new Date(Date.now() + 330 * 60000 + days * 86400000).toISOString().slice(0, 10);

/** Resolves after background work started with .then()/setImmediate has run. */
const settle = () => new Promise((r) => setTimeout(r, 20));

/** Obviously fake people for the journeys. */
const IDS = {
  user: '0e2e0000-0000-4000-8000-000000000001',
  client: '0e2e0000-0000-4000-8000-000000000002',
  therapist: '0e2e0000-0000-4000-8000-000000000003',
  ops: '0e2e0000-0000-4000-8000-000000000004',
};

const seedPeople = () => ({
  users: [
    { id: IDS.user, email: 'client@e2e.test', role: 'client', is_active: true, name: 'Test Client' },
    { id: IDS.ops, email: 'ops@e2e.test', role: 'operations', is_active: true, first_name: 'Test', last_name: 'Ops' },
  ],
  clients: [
    { id: IDS.client, user_id: IDS.user, first_name: 'Test', last_name: 'Client', email: 'client@e2e.test', phone_number: '+919999999999' },
  ],
  psychologists: [
    { id: IDS.therapist, first_name: 'Test', last_name: 'Therapist', email: 'therapist@e2e.test', individual_session_price: 1500, is_active: true, shown_on_site: true },
  ],
});

module.exports = { TEST_ENV, setTestEnv, buildApp, requireWithoutBabel, tokenFor, sessionFrom, webhookSignature, checkoutSignature, istDate, settle, IDS, seedPeople };
