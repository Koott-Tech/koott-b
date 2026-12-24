/**
 * Parallel AWS story 8.1, criterion 4: what is begun on one address is finished there. A phone code,
 * a new password and Google sign-in, on the real server.js app with two made-up addresses. Google is
 * the stand-in of story 4.1; messages and emails go to a mock. Everybody is made up.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
jest.mock('../utils/passwordCost', () => ({ PASSWORD_COST: 4 }));
const mockStub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/auditLogger', () => mockStub());
jest.mock('../utils/leads', () => mockStub());
jest.mock('../analytics/analytics.service', () => mockStub());
const mockSendOtp = jest.fn(async () => ({ success: true }));
jest.mock('../utils/whatsapp', () => ({ sendOtp: (...a) => mockSendOtp(...a) }));
const mockSendEmail = jest.fn(async () => true);
jest.mock('../utils/emailService', () => require('./support/fakeSupabase.cjs').stubModule({ sendEmail: (...a) => mockSendEmail(...a) }));
jest.setTimeout(30000);

const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const fake = require('./support/fakeSupabase.cjs');
const journey = require('./support/journeyApp.cjs');
const { loadServer, listen, close } = require('./support/serverApp.cjs');
const { MAIN, PORTAL, ENV, ask, cookiesOf } = require('./support/twoSites.cjs');
const { standIn } = require('../deploy/local-aws/googleStandIn');

const pageOf = (at) => `${at.site}/auth/callback`;
const GOOGLE = { clientId: 'sign-in.apps.example.invalid', clientSecret: 'made-up-secret', returnUrls: [pageOf(MAIN), pageOf(PORTAL)] };
const app = loadServer(require, {
  ...ENV, GOOGLE_SIGN_IN: 'direct', GOOGLE_SIGN_IN_CLIENT_ID: GOOGLE.clientId, GOOGLE_SIGN_IN_CLIENT_SECRET: GOOGLE.clientSecret, GOOGLE_SIGN_IN_RETURN_URLS: GOOGLE.returnUrls.join(','),
  KNOWN_PASSWORD_RULES: '["example:{email}"]',
});
const { globalCache } = require('../utils/cache');
const { IDS } = journey;
const realFetch = global.fetch;
let srv; let google;
beforeAll(async () => { srv = await listen(app); });
afterAll(async () => { await close(srv); ['SITE_ADDRESSES', 'GOOGLE_SIGN_IN', 'KNOWN_PASSWORD_RULES'].forEach((k) => delete process.env[k]); });

const [OWN, NEXT] = ['Made-Up-Words-42!', 'Quite-Other-Words-77?'];
const EMAIL = 'client@e2e.test';
beforeEach(() => {
  globalCache.clear();
  jest.clearAllMocks();
  const p = journey.seedPeople();
  p.users[0].password_hash = bcrypt.hashSync(OWN, 4);
  fake.reset(p);
  google = standIn(GOOGLE);
  global.fetch = async (input, init) => (await google.fetch(input, init)) || Promise.reject(new Error('nothing outside may be asked'));
  ['log', 'warn', 'error'].forEach((k) => jest.spyOn(console, k).mockImplementation(() => {}));
});
afterEach(async () => { await journey.settle(); jest.restoreAllMocks(); global.fetch = realFetch; });
const siteIn = (res) => { const t = cookiesOf(res).koott_session; return t ? jwt.decode(t).site : null; };

describe.each([['main', MAIN, PORTAL], ['portal', PORTAL, MAIN]])('begun on the %s address', (_n, here, there) => {
  const post = (at, path, body, cookie) => ask(srv, 'post', `/api/${path}`, { at, body, cookie });

  describe('a phone code', () => {
    const KNOWN = '+919999999999';
    const NEW = '+919999999998';
    const code = async (phone) => { expect((await post(here, 'phone-verification/send', { phone })).status).toBe(200); return mockSendOtp.mock.calls.at(-1)[1]; };
    test('signs in here only; tried there it is a wrong code', async () => {
      const it = await code(KNOWN);
      const wrong = await post(there, 'phone-verification/verify', { phone: KNOWN, code: it });
      expect([wrong.status, siteIn(wrong)]).toEqual([400, null]);
      const right = await post(here, 'phone-verification/verify', { phone: KNOWN, code: it });
      expect([right.status, siteIn(right)]).toEqual([200, here.site]);
    });
    test('its proof makes the account, and passes with an order, here only', async () => {
      const { token } = (await post(here, 'phone-verification/verify', { phone: NEW, code: await code(NEW) })).body.data;
      const about = { phoneToken: token, name: 'Ravi Made-Up', email: 'ravi@e2e.test', age: 30 };
      expect((await post(there, 'phone-verification/create-account', about)).body.code).toBe('PHONE_NOT_VERIFIED');
      const made = await post(here, 'phone-verification/create-account', about);
      expect([made.status, siteIn(made)]).toEqual([200, here.site]);
      const { phoneFromToken } = require('../utils/phoneVerification');
      expect([phoneFromToken(token, here.site), phoneFromToken(token, there.site)]).toEqual([NEW, null]);
    });
  });

  describe('a new password', () => {
    const forgot = async () => { expect((await post(here, 'auth/forgot-password', { email: EMAIL })).status).toBe(200); await journey.settle(); return mockSendEmail.mock.calls.at(-1)[0]; };
    test('the emailed code works here only', async () => {
      const otp = /\b(\d{6})\b/.exec((await forgot()).text)[1];
      const reset = (at) => post(at, 'auth/reset-password', { email: EMAIL, otp, newPassword: NEXT });
      expect((await reset(there)).status).toBe(400);
      expect((await reset(here)).status).toBe(200);
      expect(siteIn(await post(here, 'auth/login', { email: EMAIL, password: NEXT }))).toBe(here.site);
    });
    test('the emailed link leads here and works here only', async () => {
      fake.reset({ users: fake.rows('users'), clients: fake.rows('clients'), password_reset_sent: Array.from({ length: 4 }, () => ({ account: `users:${IDS.user}`, sent_at: new Date().toISOString() })) });
      const [, url] = /(https:\S+)/.exec((await forgot()).text);
      expect(url).toMatch(new RegExp(`^${here.site}/login#reset=`));
      const token = url.split('#reset=')[1];
      const reset = (at) => post(at, 'auth/reset-password', { token, newPassword: NEXT });
      const wrong = await reset(there);
      expect([wrong.status, JSON.stringify(wrong.body)]).toEqual([400, expect.stringContaining('RESET_LINK_INVALID')]);
      expect((await reset(here)).status).toBe(200);
    });
    test('nobody asked for the help email of a closed password: its link leads to the main site, and works there', async () => {
      fake.reset({ users: [{ ...fake.rows('users')[0], password_hash: bcrypt.hashSync(`example:${EMAIL}`, 4) }], clients: fake.rows('clients') });
      expect((await post(here, 'auth/login', { email: EMAIL, password: `example:${EMAIL}` })).status).toBe(401);
      await journey.settle();
      const [, url] = /(https:\S+)/.exec(mockSendEmail.mock.calls.at(-1)[0].text);
      expect(url).toMatch(new RegExp(`^${MAIN.site}/login#reset=`));
      expect((await post(MAIN, 'auth/reset-password', { token: url.split('#reset=')[1], newPassword: NEXT })).status).toBe(200);
    });
  });

  describe('Google', () => {
    const start = (at, redirectUri) => post(at, 'auth/google/start', { redirectUri, mode: 'page' });
    test('returns to this address only, whatever page is asked for', async () => {
      const res = await start(here, pageOf(here));
      expect(new URL(res.body.data.url).searchParams.get('redirect_uri')).toBe(pageOf(here));
      for (const page of [pageOf(there), 'https://evil.example/auth/callback', `${here.site}/profile`, `${here.site}.evil.example/auth/callback`]) expect((await start(here, page)).status).toBe(400);
    });
    test('is finished here only, even with this browser’s secret carried over by hand', async () => {
      const begin = async () => { const res = await start(here, pageOf(here)); return { cookie: `koott_google=${cookiesOf(res).koott_google}`, back: google.signIn(res.body.data.url, { sub: '110000000000000000001', email: 'meera_client@gmail.com' }) }; };
      fake.reset({ users: [{ ...fake.rows('users')[0], email: 'meera_client@gmail.com', google_id: '110000000000000000001' }], clients: [{ ...fake.rows('clients')[0], email: null }] });
      const one = await begin();
      const wrong = await post(there, 'auth/google-login', one.back, one.cookie);
      expect([wrong.status, siteIn(wrong), google.asked]).toEqual([401, null, []]);
      const two = await begin();
      const right = await post(here, 'auth/google-login', two.back, two.cookie);
      expect([right.status, siteIn(right)]).toEqual([200, here.site]);
    });
    test('an account is connected from inside here only: not there, and not with a session of the other address', async () => {
      fake.reset({ users: [{ ...fake.rows('users')[0], email: 'meera_client@gmail.com' }], clients: [{ ...fake.rows('clients')[0], email: null }] });
      const session = async (at) => `koott_session=${cookiesOf(await post(at, 'auth/login', { email: 'meera_client@gmail.com', password: OWN })).koott_session}`;
      const [home, other] = [await session(here), await session(there)];
      const begin = async (cookie) => {
        const res = await post(here, 'auth/google/start', { redirectUri: pageOf(here), mode: 'page', link: true }, cookie);
        return res.status === 200
          ? { own: `koott_google=${cookiesOf(res).koott_google}`, back: google.signIn(res.body.data.url, { sub: '110000000000000000001', email: 'meera_client@gmail.com' }) } : res.status;
      };
      const stored = () => fake.rows('users')[0].google_id || null;
      expect(await begin(other)).toBe(401);
      for (const [at, cookie] of [[there, home], [there, other], [here, other]]) {
        const one = await begin(home);
        expect([(await post(at, 'auth/google-login', one.back, `${one.own}; ${cookie}`)).status, stored()]).toEqual([401, null]);
      }
      const last = await begin(home);
      const right = await post(here, 'auth/google-login', last.back, `${last.own}; ${home}`);
      expect([right.status, siteIn(right), stored()]).toEqual([200, here.site, '110000000000000000001']);
    });
  });
});
