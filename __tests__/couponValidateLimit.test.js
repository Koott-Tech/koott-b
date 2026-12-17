/**
 * Story 12.2, requirement 1 (R12; SB-11): POST /api/coupons/validate is limited to 10 checks per
 * 15 minutes per client, successes counted, keyed through utils/clientIp limiterKey.
 *
 *   - the 11th check from one client in the window answers 429 { success: false, code:
 *     'RATE_LIMITED' } and looks nothing up, even when the first ten were valid codes;
 *   - a forged first X-Forwarded-For hop does not make a new client (server.js trusts one hop:
 *     the key is the address koott-b's own proxy saw);
 *   - another client is not limited.
 *
 * Written first: on the code before the fix (5f49613) the route had no limiter of its own (and
 * the general one skips successful requests), so all checks answered.
 * The real server.js app on the in-memory fake Supabase. No network.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.setTimeout(30000);
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/emailService', () => stub());
jest.mock('../utils/securityNotifications', () => stub());

const request = require('supertest');
const journey = require('./support/journeyApp.cjs');
const fake = require('./support/fakeSupabase.cjs');
const { COUPON_VALIDATE_LIMIT } = require('../middleware/security');

let srv;
let serverApp;
beforeAll(async () => {
  ['log', 'warn', 'error'].forEach((m) => jest.spyOn(console, m).mockImplementation(() => {}));
  serverApp = require('./support/serverApp.cjs');
  srv = await serverApp.listen(serverApp.loadServer(require));
});
afterAll(async () => { await serverApp.close(srv); jest.restoreAllMocks(); });
beforeEach(() => fake.reset({
  ...journey.seedPeople(),
  coupons: [{ id: 'c-0001', code: 'TENOFF', discount_type: 'percentage', discount_value: 10, is_active: true, per_user_limit: null }],
  coupon_redemptions: [],
}));

const check = (xff, code = 'TENOFF') => request(srv).post('/api/coupons/validate')
  .set('Origin', 'http://localhost:3000')
  .set('X-Forwarded-For', xff)
  .set('Authorization', `Bearer ${journey.tokenFor(journey.IDS.user, 'client')}`)
  .send({ code, amount: 1500 });

test('the limit is 10 per 15 minutes', () => {
  expect(COUPON_VALIDATE_LIMIT).toEqual({ windowMs: 15 * 60 * 1000, max: 10 });
});

test('the 11th check from one client is refused, though every earlier one succeeded; the first hop is not trusted', async () => {
  const client = '192.0.2.120';
  for (let i = 0; i < 10; i += 1) {
    // A forged first hop on every request: the key stays the address koott-b's proxy saw.
    // eslint-disable-next-line no-await-in-loop
    const res = await check(`10.66.${i}.1, ${client}`);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  }
  const reads = fake.log.filter((l) => l.table === 'coupons').length;
  const over = await check(`10.77.0.1, ${client}`);
  expect(over.status).toBe(429);
  expect(over.body).toEqual({ success: false, message: 'Too many requests, please try again later.', code: 'RATE_LIMITED' });
  expect(fake.log.filter((l) => l.table === 'coupons').length).toBe(reads);
  // Another client is not limited.
  expect((await check('192.0.2.121')).status).toBe(200);
});

test('guesses count too: 10 unknown codes, then even the right one is refused', async () => {
  const client = '192.0.2.130';
  for (let i = 0; i < 10; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    expect((await check(client, `GUESS${i}`)).body).toEqual({ success: false, message: 'That coupon code is not recognised.' });
  }
  expect((await check(client)).status).toBe(429);
});
