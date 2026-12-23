/**
 * Story 5.10: how often POST /api/auth/reset-password may be asked with an email's link. 10 an hour
 * per link, 100 an hour per address over all links, and the general limit per address on top.
 * Requests with a code, or with anything that has not the form of a link, share 3 an hour per
 * address and email, as before. Neither this route nor "Forgot password" shares the sign-in's tries.
 *
 * The real server.js app on the in-memory fake Supabase. Every person here is made up.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
jest.mock('../utils/passwordCost', () => ({ PASSWORD_COST: 4 }));
jest.mock('../utils/auditLogger', () => require('./support/fakeSupabase.cjs').stubModule());

const crypto = require('crypto');
const request = require('supertest');
const fake = require('./support/fakeSupabase.cjs');
const { loadServer, listen, close } = require('./support/serverApp.cjs');

const app = loadServer(require);
let srv;
beforeAll(async () => { srv = await listen(app); });
afterAll(() => close(srv));

const NEW = 'My-Own-Words-42!';
const invented = () => crypto.randomBytes(32).toString('base64url');
const reset = (ip, body, agent = 'test') => request(srv).post('/api/auth/reset-password').set('X-Forwarded-For', ip).set('User-Agent', agent).send({ newPassword: NEW, ...body });
const times = async (n, fn) => { const list = []; for (let i = 0; i < n; i += 1) list.push((await fn(i)).status); return list; }; // eslint-disable-line no-await-in-loop

/** n people, each with a reset link. */
function links(n) {
  const people = Array.from({ length: n }, (_, i) => ({ token: invented(), id: `0e510000-0000-4000-8000-00000000010${i}` }));
  fake.reset({
    users: people.map(({ id }, i) => ({ id, email: `office${i}@e2e.test`, role: 'client', is_active: true, password_hash: null })),
    clients: [], psychologists: [],
    password_links: people.map(({ id, token }) => ({
      token_hash: crypto.createHmac('sha256', `${process.env.JWT_SECRET}:password-link`).update(token).digest('hex'),
      account_table: 'users', account_id: id, expires_at: new Date(Date.now() + 3600000).toISOString(),
    })),
  });
  return people.map((p) => p.token);
}

test('eight people behind one address each use their own link', async () => {
  const tokens = links(8);
  expect(await times(8, (i) => reset('192.0.2.1', { token: tokens[i] }))).toEqual(Array(8).fill(200));
});

test('weak passwords cost tries of that link only, 10 an hour', async () => {
  const [mine, theirs] = links(2);
  const weak = { newPassword: 'weak' };
  expect(await times(9, () => reset('192.0.2.2', { token: mine, ...weak }))).toEqual(Array(9).fill(400));
  expect((await reset('192.0.2.2', { token: theirs })).status).toBe(200);
  expect((await reset('192.0.2.2', { token: mine })).status).toBe(200);
  // Per link, not per address: the eleventh is refused from anywhere.
  const over = await reset('192.0.2.3', { token: mine });
  expect([over.status, over.body.error]).toEqual([429, 'Password reset limit exceeded']);
});

test.each([
  ['a broken token', () => ({ token: `${invented()}x` })],
  ['a token of other characters', () => ({ token: '%'.repeat(43) })],
  ['a list', () => ({ token: [invented()] })],
  ['a code', () => ({ email: 'office0@e2e.test', otp: '000000' })],
])('%s: 3 an hour, as before', async (what, body) => {
  links(1);
  expect(await times(4, () => reset(`192.0.2.${10 + what.length}`, body()))).toEqual([400, 400, 400, 429]);
});

test('invented links: 100 an hour from one address, whatever the browser says it is', async () => {
  links(1);
  const answers = await times(101, (i) => reset('192.0.2.50', { token: invented() }, `browser ${i}`));
  expect(answers).toEqual([...Array(100).fill(400), 429]);
  expect((await reset('192.0.2.51', { token: invented() })).status).toBe(400);
});

test('the general limit per address covers this route too', async () => {
  links(1);
  let last;
  let n = 0;
  for (; n < 520; n += 1) { last = await reset('192.0.2.60', { token: invented() }); if (last.body.error === 'Too many requests') break; } // eslint-disable-line no-await-in-loop
  expect([n, last.status]).toEqual([500, 429]); // 500 outside production, 150 there (middleware/security.js)
}, 30000);

test('a token on another address of sign-in frees nothing', async () => {
  links(1);
  const wrong = () => request(srv).post('/api/auth/google-login').set('X-Forwarded-For', '192.0.2.70').send({ token: invented() });
  expect((await times(6, wrong)).slice(-1)).toEqual([429]);
});

describe('the way back does not share the tries of the sign-in, behind one address', () => {
  const EMAIL = 'office0@e2e.test';
  const post = (route, ip, body) => request(srv).post(`/api/auth/${route}`).set('X-Forwarded-For', ip).send({ email: EMAIL, ...body });
  const wrong = (ip) => post('login', ip, { password: 'Not-The-Words-13!' });

  test('after five wrong passwords "Forgot password" sends a code, and a code may be tried', async () => {
    links(1);
    expect(await times(6, () => wrong('192.0.2.70'))).toEqual([401, 401, 401, 401, 401, 429]);
    expect((await post('forgot-password', '192.0.2.70')).status).toBe(200);
    for (let i = 0; i < 100 && !fake.rows('email_verifications').length; i += 1) await new Promise((r) => { setTimeout(r, 20); }); // eslint-disable-line no-await-in-loop
    expect(fake.rows('email_verifications')).toHaveLength(1);
    expect(await times(4, () => post('reset-password', '192.0.2.70', { otp: '000000', newPassword: NEW }))).toEqual([400, 400, 400, 429]);
  });

  test('a new password opens the account at once, on every address that was refused', async () => {
    const [token] = links(1);
    const right = (ip) => post('login', ip, { password: NEW });
    expect(await times(5, () => wrong('192.0.2.72'))).toEqual(Array(5).fill(401));
    const locked = await wrong('192.0.2.72');
    expect([locked.status, locked.body.message]).toEqual([429, expect.stringMatching(/^Account temporarily locked .* in (29|30) minute/)]);
    expect(await times(6, () => right('192.0.2.73'))).toEqual(Array(6).fill(429)); // the lock is the account's
    expect((await reset('192.0.2.74', { token })).status).toBe(200); // on another device
    expect([(await right('192.0.2.72')).status, (await right('192.0.2.73')).status]).toEqual([200, 200]);
    // And the count starts again from nothing.
    expect(await times(6, () => wrong('192.0.2.72'))).toEqual([401, 401, 401, 401, 401, 429]);
  });

  test('a sign-in without a password, which the database never counts, still stops after five', async () => {
    links(1);
    expect(await times(6, () => post('login', '192.0.2.75', {}))).toEqual([400, 400, 400, 400, 400, 429]);
  });

  test('refused codes cost no try of the sign-in', async () => {
    links(1);
    expect(await times(3, () => post('reset-password', '192.0.2.71', { otp: '000000', newPassword: NEW }))).toEqual([400, 400, 400]);
    expect(await times(4, () => wrong('192.0.2.71'))).toEqual([401, 401, 401, 401]);
  });
});
