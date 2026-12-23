/**
 * Parallel AWS story 4.1: how often Google sign-in may be asked for from one address. Its two calls
 * carry no email, so an office shares the counts of its address (middleware/security.js, GOOGLE_LIMIT).
 * The real server.js app; Google is the local stand-in, every person is made up.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
jest.mock('../utils/auditLogger', () => require('./support/fakeSupabase.cjs').stubModule());

const request = require('supertest');
const fake = require('./support/fakeSupabase.cjs');
const { loadServer, listen, close } = require('./support/serverApp.cjs');
const { standIn } = require('../deploy/local-aws/googleStandIn');
const { GOOGLE_LIMIT } = require('../middleware/security');

const PAGE = 'https://site.example.invalid/auth/callback';
const app = loadServer(require);
const google = standIn({ clientId: 'sign-in.apps.example.invalid', clientSecret: 'made-up-secret', returnUrls: [PAGE] });
const realFetch = global.fetch;
let srv;
beforeAll(async () => { srv = await listen(app); });
afterAll(() => close(srv));
beforeEach(() => {
  Object.assign(process.env, { GOOGLE_SIGN_IN: 'direct', GOOGLE_SIGN_IN_CLIENT_ID: 'sign-in.apps.example.invalid', GOOGLE_SIGN_IN_CLIENT_SECRET: 'made-up-secret', GOOGLE_SIGN_IN_RETURN_URLS: PAGE });
  global.fetch = (input, init) => google.fetch(input, init);
  fake.reset({ users: [], clients: [], psychologists: [], sign_in_limits: [] });
});
afterEach(() => {
  global.fetch = realFetch;
  Object.keys(process.env).filter((k) => k.startsWith('GOOGLE_')).forEach((k) => delete process.env[k]);
});

const post = (ip, path, body, cookie = '') => request(srv).post(`/api/auth/${path}`).set('X-Forwarded-For', ip).set('Cookie', cookie).send(body);
const start = (ip, more) => post(ip, 'google/start', { redirectUri: PAGE, mode: 'page', ...more });
async function back(ip, n) {
  const res = await start(ip);
  return { cookie: res.headers['set-cookie'][0].split(';')[0], ...google.signIn(res.body.data.url, { sub: `11${n}`, email: `person_${n}@gmail.com` }) };
}
const exchange = (ip, { cookie, ...body }, path = 'google-login') => post(ip, path, body, cookie);
const times = async (n, fn) => { const list = []; for (let i = 0; i < n; i += 1) list.push((await fn(i)).status); return list; }; // eslint-disable-line no-await-in-loop
const count = (list) => list.reduce((o, s) => ({ ...o, [s]: (o[s] || 0) + 1 }), {});

test('thirty people in one office sign in at once, after a mistake each', async () => {
  const ip = '192.0.2.1';
  expect(count(await times(30, () => exchange(ip, { code: 'junk', state: 'junk' })))).toEqual({ 401: 30 });
  const all = await Promise.all(Array.from({ length: 30 }, (_, n) => back(ip, n)));
  expect(count((await Promise.all(all.map((b) => exchange(ip, b)))).map((r) => r.status))).toEqual({ 200: 30 });
});

test('refusals from one address stop at the limit, whatever email or spelling of the path; another address goes on', async () => {
  const ip = '192.0.2.2';
  const good = await back(ip, 40);
  const paths = ['google-login', 'Google-Login', 'google-login/', 'google-login?again=1'];
  const all = await times(GOOGLE_LIMIT.refused + 20, (n) => exchange(ip, { code: `c${n}`, state: 's', email: `made_up${n}@gmail.com` }, paths[n % 4]));
  expect(count(all)).toEqual({ 401: GOOGLE_LIMIT.refused, 429: 20 });
  const over = await exchange(ip, good);
  expect([over.status, over.body.message]).toEqual([429, 'Too many login attempts. Please try again in 15 minutes.']);
  expect((await exchange('192.0.2.3', good)).status).toBe(200);
});

test('successes count apart: they take none of the refusals, and have a limit too', async () => {
  const ip = '192.0.2.4';
  const all = await times(GOOGLE_LIMIT.signedIn + 1, async (n) => exchange(ip, await back(`192.0.2.${100 + (n % 2)}`, 50)));
  expect(count(all)).toEqual({ 200: GOOGLE_LIMIT.signedIn, 429: 1 });
});

test('starts have a limit of their own, whatever email is sent, and passwords are counted as before', async () => {
  const ip = '192.0.2.7';
  expect(count(await times(GOOGLE_LIMIT.starts + 3, (n) => start(ip, { email: `made_up${n}@gmail.com` })))).toEqual({ 200: GOOGLE_LIMIT.starts, 429: 3 });
  expect((await exchange(ip, { code: 'junk', state: 'junk' })).status).toBe(401);
  expect(await times(6, () => post(ip, 'login', { email: 'nobody_here@gmail.com', password: 'Wrong-Words-42!' }))).toEqual([401, 401, 401, 401, 401, 429]);
});

describe('Google and the password behind one address', () => {
  const EMAIL = 'nobody_here@gmail.com';
  const password = (ip, email = EMAIL) => post(ip, 'login', { email, password: 'Wrong-Words-42!' });
  const junk = (ip, n) => exchange(ip, { code: `c${n}`, state: 's', ...(n % 2 && { email: EMAIL }) });

  test('the password tries used up: Google still signs in', async () => {
    const ip = '192.0.2.10';
    expect(await times(6, () => password(ip))).toEqual([401, 401, 401, 401, 401, 429]);
    await times(6, () => post(ip, 'login', { password: 'Wrong-Words-42!' })); // and those without an email
    expect((await exchange(ip, { code: 'junk', state: 'junk' })).status).toBe(401);
    expect((await exchange(ip, await back(ip, 60))).status).toBe(200);
  });

  test("Google's tries used up, some with the person's email in the body: all five password tries are left", async () => {
    const ip = '192.0.2.11';
    expect(count(await times(GOOGLE_LIMIT.refused + 1, (n) => junk(ip, n)))).toEqual({ 401: GOOGLE_LIMIT.refused, 429: 1 });
    expect(await times(6, () => password(ip))).toEqual([401, 401, 401, 401, 401, 429]);
  });
});

test.each([undefined, 'supabase'])('with the setting %s: five refusals for each address and email, as before', async (value) => {
  if (value) process.env.GOOGLE_SIGN_IN = value; else delete process.env.GOOGLE_SIGN_IN;
  const ip = value ? '192.0.2.8' : '192.0.2.9';
  const wrong = (email) => post(ip, 'google-login', { idToken: 'junk', ...(email && { email }) });
  expect(await times(6, () => wrong())).toEqual([401, 401, 401, 401, 401, 429]);
  expect((await wrong('made_up@gmail.com')).status).toBe(401);
});
