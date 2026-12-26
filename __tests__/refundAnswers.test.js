/**
 * Story 5.8, fix round: what Razorpay's own SDK makes of each answer to a refund, and which of
 * them is a clear no. The SDK is the real one; "Razorpay" is an HTTP server in this process.
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const http = require('http');
const Razorpay = jest.requireActual('razorpay');
const { sendRefund, isClearNo, notReached } = require('../utils/razorpayRefunds');

const asked = [];
let answer;
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', () => { asked.push({ url: req.url, key: req.headers['x-refund-idempotency'], body: JSON.parse(body || '{}') }); answer(req, res); });
});
const json = (status, body) => (_req, res) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
const no = (description) => ({ error: { code: 'BAD_REQUEST_ERROR', description } });

beforeAll(() => new Promise((ready) => { server.listen(0, '127.0.0.1', ready); }));
afterAll(() => new Promise((closed) => { server.close(closed); server.closeAllConnections(); }));
beforeEach(() => { asked.length = 0; });

const instance = () => {
  const rzp = new Razorpay({ key_id: 'rzp_test_none', key_secret: 'none' });
  rzp.api.rq.defaults.baseURL = `http://127.0.0.1:${server.address().port}`;
  return rzp;
};
const send = (rzp = instance()) => sendRefund(rzp, 'pay_1', { amount: 130000, notes: { refund_request_id: 'r1', refund_key: 'refund-key-1' } }, 'refund-key-1');

it('the key goes with the refund, in the header Razorpay documents, and only with that one', async () => {
  answer = json(200, { id: 'rfnd_1', amount: 130000, status: 'processed', notes: { refund_request_id: 'r1', refund_key: 'refund-key-1' } });
  expect(await send()).toEqual({ id: 'rfnd_1', amount: 1300, status: 'processed', request_id: 'r1', key: 'refund-key-1', reason: null });
  await instance().payments.refund('pay_2', { amount: 100 });
  expect(asked.map((a) => [/pay_\d/.exec(a.url)[0], a.key, a.body.amount])).toEqual([['pay_1', 'refund-key-1', 130000], ['pay_2', undefined, 100]]);
});

it.each([
  ['refused (400)', json(400, no('The total refund amount is greater than the refund payment amount')), true],
  ['wrong key (401)', json(401, no('Authentication failed')), true],
  ['the same key is still being handled (409)', json(409, no('Request in progress')), false],
  ['too many requests (429)', json(429, no('Too many requests')), false],
  ['an error of theirs (500)', json(500, no('We are facing some trouble')), false],
  ['a gateway page instead of an answer (502)', (_q, res) => { res.writeHead(502); res.end('<html>'); }, false],
  ['the line was cut', (req) => req.socket.destroy(), false],
])('%s: a clear no is %s', async (_name, how, clear) => {
  answer = how;
  const error = await send().then(() => null, (e) => e);
  expect(error).not.toBeNull();
  expect(isClearNo(error)).toBe(clear);
});

it('a connection that stays silent: every call of our own instance ends, as no answer', async () => {
  answer = () => {};
  let config;
  const { RAZORPAY_TEST_KEY_ID, RAZORPAY_TEST_KEY_SECRET } = process.env;
  Object.assign(process.env, { RAZORPAY_TEST_KEY_ID: 'rzp_test_none', RAZORPAY_TEST_KEY_SECRET: 'none' });
  try { jest.isolateModules(() => { config = require('../config/razorpay'); }); } finally {
    for (const [k, v] of Object.entries({ RAZORPAY_TEST_KEY_ID, RAZORPAY_TEST_KEY_SECRET })) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  const rzp = config.getRazorpayInstance();
  expect(rzp.api.rq.defaults.timeout).toBe(30000);
  Object.assign(rzp.api.rq.defaults, { baseURL: `http://127.0.0.1:${server.address().port}`, timeout: 100 }); // only shorter
  for (const call of [() => rzp.payments.fetch('pay_1'), () => rzp.payments.fetchMultipleRefund('pay_1', {}), () => rzp.refunds.fetch('rfnd_1'), () => rzp.orders.fetchPayments('order_1'), () => rzp.orders.create({ amount: 100 }), () => rzp.payments.all({})]) {
    const error = await call().then(() => null, (e) => e);
    expect(error).not.toBeNull();
    expect([isClearNo(error), notReached(error).code]).toEqual([false, 'RAZORPAY_NOT_REACHED']);
  }
  expect(asked).toHaveLength(6);
});

it('no answer in time is not a no', async () => {
  answer = () => {};
  const rzp = instance();
  const wait = send(rzp);
  expect(rzp.api.rq.defaults.timeout).toBe(30000);
  await new Promise((r) => { setTimeout(r, 50); });
  server.closeAllConnections();
  const error = await wait.then(() => null, (e) => e);
  expect(isClearNo(error)).toBe(false);
});
