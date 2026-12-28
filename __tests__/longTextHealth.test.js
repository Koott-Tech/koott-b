/**
 * Story 5.9, criterion 4, for the two ways a signed-out visitor got a long text into the log:
 * `node server.js` runs as its own process (fake settings, .env not read, a database stand-in)
 * while /health is asked every 50 ms, and no answer may take longer than 100 ms. Each attack is
 * tried up to three times, and one try must stay under it.
 *
 *   1. A visitor over the general limit: the first refused request logs its full address when the
 *      security_logs row cannot be saved (the stand-in refuses it). Here ten visitors at once.
 *   2. POST /api/payment/success, which logs the order id before it checks it.
 *
 * Before the change one request of the first kind held /health for 0.7 s, ten for 7 s, and one of
 * the second with 40,000 letters for more than 9 s.
 */
jest.setTimeout(240000);

const http = require('http');
const { REQUIRED_OK } = require('./support/envTestKit.cjs');
const { startServer } = require('./support/ownServer.cjs');

const MAX_WAIT_MS = 100;
const TRIES = 3;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let run;
let database;

function ask(method, url, { body, from = '198.51.100.9' } = {}) {
  return new Promise((resolve, reject) => {
    const headers = { 'User-Agent': 'long-text-test', 'X-Forwarded-For': from, ...(body ? { 'Content-Type': 'application/json' } : {}) };
    const req = http.request({ host: '127.0.0.1', port: run.port, method, path: url, headers }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

/** Asks /health every 50 ms while `attack` runs. Resolves its answers and the longest wait. */
async function during(attack) {
  const waits = [];
  const probe = setInterval(() => {
    const start = performance.now();
    waits.push(ask('GET', '/health', { from: '198.51.100.1' }).then(() => performance.now() - start, () => Infinity));
  }, 50);
  await wait(200);
  const answers = await attack();
  await wait(200);
  clearInterval(probe);
  return { answers, asked: waits.length, longest: Math.max(...(await Promise.all(waits))) };
}

/**
 * The best of up to three attacks: a slow pattern holds /health every time, a busy machine does
 * not. `check` looks at the answers and the log of the attack that counts.
 */
async function longestWait(attack, check, prepare = async () => {}) {
  let best = Infinity;
  for (let i = 0; i < TRIES && best >= MAX_WAIT_MS; i += 1) {
    await prepare();
    run.out = '';
    const { answers, asked, longest } = await during(attack);
    best = Math.min(best, longest);
    if (longest < MAX_WAIT_MS) {
      expect(asked).toBeGreaterThan(5);
      check(answers);
    }
  }
  return best;
}

beforeAll(async () => {
  database = http.createServer((req, res) => {
    const refused = req.url.includes('/security_logs');
    const one = String(req.headers.accept).includes('pgrst.object');
    req.resume();
    // Without migration 0087: PostgREST's answer for a function it does not have, so the bookings door is open.
    if (req.url.includes('/rpc/switch_doors_')) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ code: 'PGRST202', message: 'no such function (test)' }));
    }
    res.writeHead(refused ? 500 : one ? 406 : 200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(refused ? { code: 'XX000', message: 'refused (test)' } : one ? { code: 'PGRST116', message: 'no rows' } : []));
  });
  await new Promise((r) => { database.listen(0, '127.0.0.1', r); });
  run = await startServer({ env: { ...REQUIRED_OK, SUPABASE_URL: `http://127.0.0.1:${database.address().port}`, SMTP_HOST: '127.0.0.1', SMTP_PORT: '9' } }); // the security alert's email goes nowhere
});
afterAll(async () => {
  if (run) { run.child.kill('SIGKILL'); await run.exit; }
  database.closeAllConnections();
  database.close();
});

it('ten refused requests at once with 15 KB of letters in the address', async () => {
  const ALLOWED = 500; // requests of one visitor in 15 minutes
  let visitors = [];
  let next = 1;
  // Only the first refused request of a visitor is logged, so each try has ten new ones at their limit.
  const prepare = async () => {
    visitors = Array.from({ length: 10 }, () => `198.18.0.${next++}`);
    for (let i = 0; i < ALLOWED; i += 10) {
      const answers = await Promise.all(visitors.flatMap((from) => Array.from({ length: 10 }, () => ask('GET', '/api/no-such-page', { from }))));
      expect(answers.every((a) => a.status === 404)).toBe(true);
    }
    await wait(300);
  };
  const attack = () => Promise.all(visitors.map((from) => ask('GET', `/api/no-such-page?${'a'.repeat(15000)}`, { from })));
  expect(await longestWait(attack, (answers) => {
    expect(answers.map((a) => a.status)).toEqual(Array(10).fill(429));
    // The addresses did reach the log: cut, with the mark.
    expect(run.out.split('\n').filter((l) => l.includes('Security log (console only)') && l.includes('[cut: '))).toHaveLength(10);
  }, prepare)).toBeLessThan(MAX_WAIT_MS);
});

it('payment/success with an order id of 40,000 letters, or that is not a text', async () => {
  const pay = (id) => ask('POST', '/api/payment/success', {
    body: JSON.stringify({ razorpay_order_id: id, razorpay_payment_id: 'pay_test', razorpay_signature: 'x' }),
    from: '203.0.113.7',
  });
  expect((await pay('order_test')).status).toBe(404); // the ordinary answer
  const attack = async () => [await pay('a'.repeat(40000)), await pay({ list: ['a'] })];
  expect(await longestWait(attack, (answers) => {
    expect(answers.map((a) => a.status)).toEqual([404, 404]);
    const lines = run.out.split('\n').filter((l) => l.includes('Looking up payment record'));
    expect(lines[0]).toContain('[cut: ');
    expect(lines[1]).toContain('[not a text]');
  })).toBeLessThan(MAX_WAIT_MS);
});
