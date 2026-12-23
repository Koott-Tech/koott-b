/**
 * Parallel AWS story 4.1, koott-b's half: "Continue with Google" without Supabase in between
 * (GOOGLE_SIGN_IN=direct). Google is a local stand-in with its own signing keys
 * (deploy/local-aws/googleStandIn.js); nothing leaves this process. Everybody here is made up:
 * Gmail allows no underscore, so those addresses are nobody's. Two processes at once, and the
 * same on Postgres, are proven by deploy/local-aws/googleFlow.js.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
jest.mock('../utils/passwordCost', () => ({ PASSWORD_COST: 4 }));
const mockStub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/auditLogger', () => mockStub());
jest.mock('../utils/emailService', () => mockStub());
const mockRevoked = new Set();
jest.mock('../utils/tokenRevocation', () => ({
  isTokenRevoked: async (t) => mockRevoked.has(t),
  isUserRevoked: async () => false,
  noteCutoff: () => {},
  hashToken: (t) => `h:${String(t).length}`,
}));

const request = require('supertest');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const journey = require('./support/journeyApp.cjs');
const fake = require('./support/fakeSupabase.cjs');
const { standIn } = require('../deploy/local-aws/googleStandIn');
const auditLogger = require('../utils/auditLogger');
const logger = require('../utils/logger');
const AUDIT = require('../utils/auditActions').A;

const CLIENT = 'sign-in.apps.example.invalid';
const CALENDARS = 'calendars.apps.example.invalid';
const PAGE = 'https://site.example.invalid/auth/callback';
const PAGE_2 = 'https://other.example.invalid/auth/callback';
const ATTEMPT = 'made-up-attempt-0001';
const REFUSED = { success: false, message: 'Google sign-in could not be verified. Please try again.', code: 'UNAUTHORIZED' };

const PEOPLE = {
  client: { sub: '110000000000000000001', email: 'meera_client@gmail.com' },
  therapist: { sub: '110000000000000000002', email: 'anu_therapist@gmail.com' },
  staff: { sub: '110000000000000000003', email: 'lena@company.example', hd: 'company.example' },
};
const { IDS } = journey;
const seed = () => {
  const p = journey.seedPeople();
  p.users[0].email = PEOPLE.client.email;
  p.users[1].email = PEOPLE.staff.email;
  p.clients[0].email = null;
  p.psychologists[0].email = PEOPLE.therapist.email;
  return p;
};
const row = (table, id) => fake.rows(table).find((r) => r.id === id);
const change = (table, id, more) => fake.reset(Object.fromEntries(['users', 'clients', 'psychologists', 'sign_in_limits'].map((t) => [t, fake.rows(t).map((r) => (t === table && r.id === id ? { ...r, ...more } : r))])));
const accounts = () => JSON.stringify(['users', 'clients', 'psychologists'].map((t) => fake.rows(t)));

const realFetch = global.fetch;
let app; let google; let cap; let supabaseAsked;
beforeAll(() => {
  journey.setTestEnv();
  app = journey.buildApp({ '/api/auth': require('../routes/auth') });
});
beforeEach(() => {
  Object.assign(process.env, {
    GOOGLE_SIGN_IN: 'direct', GOOGLE_SIGN_IN_CLIENT_ID: CLIENT, GOOGLE_SIGN_IN_CLIENT_SECRET: 'made-up-secret', GOOGLE_SIGN_IN_RETURN_URLS: `${PAGE}, ${PAGE_2}`,
    GOOGLE_CLIENT_ID: CALENDARS, GOOGLE_CLIENT_SECRET: 'calendar-secret', FRONTEND_GOOGLE_CLIENT_ID: CALENDARS,
  });
  google = standIn({ clientId: CLIENT, clientSecret: 'made-up-secret', returnUrls: [PAGE, PAGE_2] });
  global.fetch = async (input, init) => {
    const answer = await google.fetch(input, init);
    if (!answer) throw new Error('nothing outside may be asked');
    return answer;
  };
  mockRevoked.clear();
  fake.reset(seed());
  auditLogger.logAction.mockClear();
  supabaseAsked = jest.spyOn(require('../config/supabase').auth, 'getUser');
  cap = logger.capture();
});
afterEach(async () => {
  cap.restore();
  jest.restoreAllMocks();
  global.fetch = realFetch;
  Object.keys(process.env).filter((k) => k.startsWith('GOOGLE_') || k === 'FRONTEND_GOOGLE_CLIENT_ID').forEach((k) => delete process.env[k]);
  await journey.settle();
});

/** A browser: it keeps its cookies and sends them. */
function browser() {
  const jar = new Map();
  const post = async (path, body) => {
    const res = await request(app).post(`/api/auth/${path}`).set('Cookie', [...jar].map(([k, v]) => `${k}=${v}`).join('; ')).send(body);
    (res.headers['set-cookie'] || []).forEach((line) => { const [pair] = line.split(';'); const at = pair.indexOf('='); jar.set(pair.slice(0, at), pair.slice(at + 1)); });
    return res;
  };
  return {
    jar,
    post,
    start: (more = {}) => post('google/start', { redirectUri: PAGE, mode: 'popup', attempt: ATTEMPT, ...more }),
    exchange: (body) => post('google-login', body),
    hold: (id, role) => { const t = journey.tokenFor(id, role); jar.set('koott_session', t); return t; },
    /** From the button to koott-b's answer. */
    async signIn(person, { wrong, ...more } = {}) {
      const started = await this.start(more);
      if (started.status !== 200) return started;
      return post('google-login', google.signIn(started.body.data.url, person, wrong));
    },
  };
}
const readable = (state) => JSON.parse(Buffer.from(state.split('.')[0], 'base64url').toString('latin1'));
const urlOf = (res) => new URL(res.body.data.url);
const failures = () => auditLogger.logAction.mock.calls.map(([e]) => e).filter((e) => e.action === AUDIT.LOGIN_FAILED);
const sent = (res) => { const { date, ...rest } = res.headers; return rest; };

/** One refusal like every other: the answer, no session, nothing stored, the reason in the audit entry alone. */
let usualHeaders;
async function refused(res, reason, before, secrets = []) {
  expect({ status: res.status, body: res.body }).toEqual({ status: 401, body: REFUSED });
  usualHeaders = usualHeaders || sent(res);
  expect(sent(res)).toEqual(usualHeaders);
  expect(res.headers['set-cookie']).toBeUndefined();
  if (before !== undefined) expect(accounts()).toBe(before);
  await journey.settle();
  expect(failures().at(-1)).toMatchObject({ details: { reason, provider: 'google' }, userEmail: null });
  const written = cap.text() + JSON.stringify(failures());
  [...secrets, ...google.tokens, ...Object.values(PEOPLE).map((p) => p.email)].forEach((s) => expect(written).not.toContain(s));
  expect(cap.text()).not.toContain(reason);
}

describe('criterion 1: a sign-in starts at koott-b', () => {
  test("Google's address: one-time state and nonce, a code challenge, only identity, email and name, a choice of account", async () => {
    const b = browser();
    const first = await b.start();
    const second = await b.start();
    expect(first.status).toBe(200);
    expect(Object.keys(first.body.data)).toEqual(['url']);
    const [q, r] = [first, second].map((x) => Object.fromEntries(urlOf(x).searchParams));
    expect(urlOf(first).origin + urlOf(first).pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(Object.keys(q).sort()).toEqual(['client_id', 'code_challenge', 'code_challenge_method', 'nonce', 'prompt', 'redirect_uri', 'response_type', 'scope', 'state']);
    expect(q).toMatchObject({ client_id: CLIENT, code_challenge_method: 'S256', prompt: 'select_account', redirect_uri: PAGE, response_type: 'code', scope: 'openid email profile' });
    ['state', 'nonce', 'code_challenge'].forEach((k) => { expect(q[k].length).toBeGreaterThanOrEqual(43); expect(q[k]).not.toBe(r[k]); });
  });

  test('the cookie: ten minutes, httpOnly, this host only; in production __Host- and Secure; it gives away nothing in the address', async () => {
    const line = (await browser().start()).headers['set-cookie'];
    expect(line).toHaveLength(1);
    expect(line[0]).toMatch(/^koott_google=[\w-]{43}; Max-Age=600; Path=\/; Expires=[^;]+; HttpOnly; SameSite=Lax$/);
    const was = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    process.env.SESSION_COOKIE_DOMAIN = 'example.invalid';
    try {
      const res = await browser().start();
      const [made] = res.headers['set-cookie'];
      expect(made).toMatch(/^__Host-koott_google=[\w-]{43}; Max-Age=600; Path=\/; Expires=[^;]+; HttpOnly; Secure; SameSite=Lax$/);
      expect(res.body.data.url).not.toContain(made.slice(20, 63));
    } finally { process.env.NODE_ENV = was; delete process.env.SESSION_COOKIE_DOMAIN; }
  });

  test('the readable part of the state names the mode and the attempt, in plain ASCII', async () => {
    const state = async (more) => readable(urlOf(await browser().start(more)).searchParams.get('state'));
    expect(await state()).toMatchObject({ mode: 'popup', attempt: ATTEMPT, returnUrl: null });
    expect(await state({ mode: 'page', attempt: undefined })).toMatchObject({ mode: 'page', attempt: null, returnUrl: null });
  });

  test('the page a person came from goes nowhere: not to Google, the state, the cookie, the answer, a log or the audit entry', async () => {
    const page = 'https://site.example.invalid/conditions/example?x=1';
    for (const returnUrl of [page, '/conditions/example', encodeURIComponent(page), { page }]) {
      const b = browser();
      const res = await b.start({ returnUrl });
      const back = google.signIn(res.body.data.url, PEOPLE.client);
      const done = await b.exchange({ ...back, returnUrl });
      expect([res.status, done.status]).toEqual([200, 200]);
      await b.start({ returnUrl, link: true, mode: 'page' });
      await browser().start({ returnUrl, link: true });
      await journey.settle();
      expect(readable(back.state).returnUrl).toBeNull();
      const all = [res, done].map((r) => r.text + JSON.stringify(r.headers)).join() + JSON.stringify([...b.jar, readable(back.state), auditLogger.logAction.mock.calls]) + cap.text();
      expect(auditLogger.logAction).toHaveBeenCalled();
      expect(all).not.toMatch(/conditions|example\?x|%2Fcond/i);
    }
  });

  test.each([
    'https://site.example.invalid/auth/callback/', 'https://site.example.invalid/auth/callback?x=1', 'https://site.example.invalid/auth/callback#x', 'HTTPS://site.example.invalid/auth/callback',
    'https://SITE.example.invalid/auth/callback', 'http://site.example.invalid/auth/callback', 'https://site.example.invalid:443/auth/callback', 'https://site.example.invalid/auth/../auth/callback',
    'https://site.example.invalid/auth/%63allback', 'https://site.example.invalid/Auth/callback', 'https://site.example.invalid.evil.example/auth/callback', 'https://a@site.example.invalid/auth/callback',
    ' https://site.example.invalid/auth/callback', 'https://site.example.invalid/auth/callback ', `${PAGE},${PAGE_2}`, 'https://evil.example/auth/callback', '//site.example.invalid/auth/callback', '/auth/callback', '*', '', null, undefined, [PAGE], { a: 1 },
  ])('a return address that is not on the list, letter for letter: 400 (%j)', async (redirectUri) => {
    const res = await browser().start({ redirectUri });
    expect(res.status).toBe(400);
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(res.body.data).toBeUndefined();
  });

  test('other input that is not allowed: 400', async () => {
    for (const more of [{ mode: 'x' }, { mode: undefined }, { attempt: 'short' }, { attempt: undefined }, { attempt: `${ATTEMPT}<` }, { attempt: 5 }, { link: 'true' }]) {
      expect((await browser().start(more)).status).toBe(400);
    }
  });
});

describe("criterion 2: only Google's real, fresh answer signs in", () => {
  test('a good answer makes a session, and only the sign-in client was used', async () => {
    const res = await browser().signIn(PEOPLE.client);
    expect(res.status).toBe(200);
    expect(Object.keys(res.body.data)).toEqual(['user']);
    expect(res.body.data.user).toMatchObject({ id: IDS.user, role: 'client' });
    expect(jwt.verify(journey.sessionFrom(res), process.env.JWT_SECRET)).toMatchObject({ userId: IDS.user, role: 'client' });
    expect(supabaseAsked).not.toHaveBeenCalled();
  });

  const old = Math.floor(Date.now() / 1000) - 7200;
  test.each([
    ['signed by another key', { key: 'other' }, 'google-id-token'],
    ['signed by a key Google does not name', { key: 'unknown' }, 'google-id-token'],
    ['for another client id', { claims: { aud: 'somebody-else.apps.example.invalid' } }, 'google-id-token'],
    ['for the client of calendars and Meet', { claims: { aud: CALENDARS } }, 'google-id-token'],
    ['from another issuer', { claims: { iss: 'https://accounts.example.invalid' } }, 'google-id-token'],
    ['expired', { claims: { iat: old, exp: old + 3600 } }, 'google-id-token'],
    ["with another attempt's nonce", { claims: { nonce: 'n'.repeat(43) } }, 'nonce'],
    ['without a nonce', { claims: { nonce: undefined } }, 'nonce'],
    ['with an unconfirmed email', { claims: { email_verified: false } }, 'email-unverified'],
    ['with an unconfirmed email, as the text "false"', { claims: { email_verified: 'false' } }, 'email-unverified'],
    ['with rubbish for a confirmed email', { claims: { email_verified: 1 } }, 'email-unverified'],
    ['that does not say if the email is confirmed', { claims: { email_verified: undefined } }, 'email-unverified'],
    ['without an email', { claims: { email: undefined } }, 'no-email'],
  ])('an answer %s: refused', async (_n, wrong, reason) => {
    const before = accounts();
    const b = browser();
    const back = google.signIn((await b.start()).body.data.url, PEOPLE.staff, wrong);
    await refused(await b.exchange(back), reason, before, [back.code, back.state]);
  });

  test('a code used a second time, even where Google would take it again: refused, with its own state and with a new one', async () => {
    const b = browser();
    const back = google.signIn((await b.start()).body.data.url, PEOPLE.client, { codeAgain: true, anyVerifier: true });
    expect((await b.exchange(back)).status).toBe(200);
    const before = accounts();
    await refused(await b.exchange(back), 'state-used-before', before, [back.code]);
    const next = urlOf(await b.start()).searchParams.get('state');
    await refused(await b.exchange({ code: back.code, state: next }), 'code-used-before', before, [back.code]);
  });

  test('a state used a second time, with a fresh code: refused; twice at the same moment: one session', async () => {
    const b = browser();
    const { url } = (await b.start()).body.data;
    expect((await b.exchange(google.signIn(url, PEOPLE.client))).status).toBe(200);
    await refused(await b.exchange(google.signIn(url, PEOPLE.client)), 'state-used-before', accounts());
    const again = google.signIn((await b.start()).body.data.url, PEOPLE.client, { codeAgain: true });
    expect((await Promise.all([1, 2, 3].map(() => b.exchange(again)))).map((r) => r.status).sort()).toEqual([200, 401, 401]);
  });

  test('a state from another browser: refused, with a cookie of its own and with none', async () => {
    const mine = browser();
    const back = google.signIn((await mine.start()).body.data.url, PEOPLE.client);
    const other = browser();
    await other.start();
    const before = accounts();
    await refused(await other.exchange(back), 'state-of-another-browser', before, [back.code]);
    await refused(await browser().exchange(back), 'state-of-another-browser', before, [back.code]);
    expect((await mine.exchange(back)).status).toBe(200); // the owner's attempt was not used up
  });

  test("a code and state read in a log are worth nothing: without the browser's cookie before their use, and with it after", async () => {
    const b = browser();
    const back = google.signIn((await b.start()).body.data.url, PEOPLE.client, { codeAgain: true });
    const before = accounts();
    await refused(await browser().exchange(back), 'state-of-another-browser', before, [back.code, back.state]);
    expect((await b.exchange(back)).status).toBe(200);
    await refused(await b.exchange(back), 'state-used-before', accounts(), [back.code, back.state]);
  });

  test('every refusal and failure says one of these sentences, as the popup shows them', async () => {
    const said = async (res) => [res.status, res.body.message];
    expect(await said(await browser().start({ mode: 'x' }))).toEqual([400, 'Google sign-in could not be started. Please try again.']);
    expect(await said(await browser().exchange({}))).toEqual([400, 'Google sign-in could not be completed. Please try again.']);
    expect(await said(await browser().exchange({ code: 'c', state: 's' }))).toEqual([401, REFUSED.message]);
    fake.failNext('users', 'select', { code: 'XX000', message: 'made-up' });
    expect(await said(await browser().signIn(PEOPLE.client))).toEqual([500, 'Google authentication failed. Please try again.']);
    for (const [table, op] of [['rpc:make_login', 'rpc'], ['clients', 'insert']]) {
      fake.failNext(table, op, { code: 'XX000', message: 'made-up' });
      const before = accounts();
      expect(await said(await browser().signIn({ sub: '141', email: 'not_yet@gmail.com' }))).toEqual([500, 'Google authentication failed. Please try again.']);
      expect(accounts()).toBe(before);
    }
    delete process.env.GOOGLE_SIGN_IN_CLIENT_ID;
    expect(await said(await browser().start())).toEqual([503, 'Google sign-in is not available']);
  });

  test('a state older than ten minutes: refused; a little younger: good', async () => {
    const at = async (ms) => {
      const b = browser();
      const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() - ms);
      let started;
      try { started = await b.start(); } finally { clock.mockRestore(); }
      return b.exchange(google.signIn(started.body.data.url, PEOPLE.client));
    };
    expect((await at(9.9 * 60 * 1000)).status).toBe(200);
    await refused(await at(10 * 60 * 1000 + 1), 'state-too-old');
  });

  test('a changed state, a state of the calendar connection, and rubbish: refused', async () => {
    const b = browser();
    const { state } = google.signIn((await b.start()).body.data.url, PEOPLE.client);
    const [body, sig] = state.split('.');
    const changed = Buffer.from(JSON.stringify({ ...readable(state), attempt: 'somebody-elses-attempt' })).toString('base64url');
    const oauthState = require('../utils/oauthState');
    const calendar = oauthState.sign({ userId: IDS.user, purpose: oauthState.PURPOSES.THERAPIST_CALENDAR });
    const before = accounts();
    for (const bad of [`${changed}.${sig}`, `${body}.${sig.slice(0, -2)}AA`, body, `${body}.`, `${state}.x`, calendar, 'x', '.']) {
      await refused(await b.exchange({ code: 'c', state: bad }), 'state-not-ours', before);
    }
    expect(oauthState.verify(state, { purpose: oauthState.PURPOSES.THERAPIST_CALENDAR })).toBeNull();
    expect(google.asked).toEqual([]);
  });

  test('a good Google ID token on its own, or beside a code: refused', async () => {
    const idToken = google.idToken(PEOPLE.client, { nonce: 'x' });
    const before = accounts();
    const b = browser();
    for (const body of [{ idToken }, { accessToken: idToken }, { idToken, ...google.signIn((await b.start()).body.data.url, PEOPLE.client) }]) {
      await refused(await b.exchange(body), 'token-instead-of-code', before);
    }
    expect(google.asked).toEqual([]);
  });

  test('a return address taken off the list meanwhile, and a Google that does not answer: refused', async () => {
    const b = browser();
    const back = google.signIn((await b.start()).body.data.url, PEOPLE.client);
    process.env.GOOGLE_SIGN_IN_RETURN_URLS = PAGE_2;
    await refused(await b.exchange(back), 'return-address');
    process.env.GOOGLE_SIGN_IN_RETURN_URLS = PAGE;
    global.fetch = async () => { throw new Error(`down ${back.code}`); };
    await refused(await b.exchange(back), 'google-unreachable', undefined, [back.code]);
  });

  test('no code or no state: 400', async () => {
    for (const body of [{}, { code: 'c' }, { state: 's' }, { code: '', state: 's' }, { code: ['c'], state: 's' }]) expect((await browser().exchange(body)).status).toBe(400);
  });

  test('without the sign-in client the one for calendars never stands in: 503', async () => {
    const b = browser();
    const back = google.signIn((await b.start()).body.data.url, PEOPLE.client);
    for (const name of ['GOOGLE_SIGN_IN_CLIENT_ID', 'GOOGLE_SIGN_IN_CLIENT_SECRET']) {
      const was = process.env[name];
      delete process.env[name];
      expect([(await b.start()).status, (await b.exchange(back)).status]).toEqual([503, 503]);
      process.env[name] = was;
    }
    expect(google.asked).toEqual([]);
  });

  test('when one-time use cannot be counted, nobody gets in', async () => {
    const b = browser();
    const back = google.signIn((await b.start()).body.data.url, PEOPLE.client);
    fake.failNext('rpc:sign_in_try', 'rpc', { code: 'PGRST202', message: 'none' });
    const res = await b.exchange(back);
    expect(res.status).toBe(500);
    expect(journey.sessionFrom(res)).toBeNull();
    expect(google.asked).toEqual([]);
  });
});

describe('criterion 3: the same person gets the same account', () => {
  const DAY = 86400;
  test.each([
    ['client', 'users', IDS.user, 'client', 30 * DAY],
    ['therapist', 'psychologists', IDS.therapist, 'psychologist', DAY / 2],
    ['staff', 'users', IDS.ops, 'operations', DAY / 2],
  ])('%s: their own account twice, with the session length of the role; the Google id is stored once', async (kind, table, id, role, seconds) => {
    const count = JSON.parse(accounts()).map((r) => r.length);
    for (const email of [PEOPLE[kind].email, 'moved_on@elsewhere.example']) { // the second time the Google email has changed
      const res = await browser().signIn({ ...PEOPLE[kind], email });
      expect(res.status).toBe(200);
      expect(res.body.data.user).toMatchObject({ id, role });
      const claims = jwt.decode(journey.sessionFrom(res));
      expect(claims.exp - claims.iat).toBe(seconds);
      expect(row(table, id).google_id).toBe(PEOPLE[kind].sub);
    }
    expect(JSON.parse(accounts()).map((r) => r.length)).toEqual(count);
  });

  test('stored with capitals: the same account; a wildcard sign in an address finds only itself', async () => {
    change('users', IDS.user, { email: 'Meera_Client@Gmail.com' });
    expect((await browser().signIn(PEOPLE.client)).body.data.user.id).toBe(IDS.user);
    expect(row('users', IDS.user).email).toBe('Meera_Client@Gmail.com');
    for (const [n, email] of ['anu%@gmail.com', 'anu*@gmail.com', 'anu-therapist@gmail.com', 'an__therapist@gmail.com'].entries()) {
      const res = await browser().signIn({ sub: `12${n}`, email });
      expect(res.status).toBe(200);
      expect(Object.values(IDS)).not.toContain(res.body.data.user.id);
    }
    expect(row('psychologists', IDS.therapist).google_id).toBeUndefined();
  });

  test('through Supabase first, then directly: one account', async () => {
    process.env.GOOGLE_SIGN_IN = 'supabase';
    const { sub, email } = PEOPLE.client;
    supabaseAsked.mockResolvedValue({ data: { user: { id: 'sb-1', email, email_confirmed_at: '2026-12-01', user_metadata: {}, identities: [{ provider: 'google', id: sub, identity_data: { sub, email, email_verified: true } }] } }, error: null });
    const token = `x.${Buffer.from(JSON.stringify({ iss: 'http://127.0.0.1/auth/v1', amr: [{ method: 'oauth' }] })).toString('base64url')}.x`;
    const first = await browser().exchange({ idToken: token });
    process.env.GOOGLE_SIGN_IN = 'direct';
    const second = await browser().signIn(PEOPLE.client);
    expect([first, second].map((r) => r.body.data.user.id)).toEqual([IDS.user, IDS.user]);
    expect(fake.rows('users')).toHaveLength(2);
  });

  test('a new person: one login and one client row, also when two arrive together; both get in', async () => {
    const person = { sub: '110000000000000000009', email: 'new_person@gmail.com', name: 'New Person' };
    const all = await Promise.all([browser().signIn(person), browser().signIn(person), browser().signIn(person)]);
    expect(all.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(new Set(all.map((r) => r.body.data.user.id)).size).toBe(1);
    expect(fake.rows('users').filter((u) => u.email === person.email)).toHaveLength(1);
    expect(fake.rows('clients').filter((c) => c.google_id === person.sub)).toHaveLength(1);
  });

  test('two first links at once: both reach the one account', async () => {
    const all = await Promise.all([1, 2].map(() => browser().signIn(PEOPLE.staff)));
    expect(all.map((r) => [r.status, r.body.data.user.id])).toEqual([[200, IDS.ops], [200, IDS.ops]]);
  });

  test('linked on another device between the two looks: theirs, also where Google does not run the address; another Google id: refused', async () => {
    const { findGoogleAccount } = require('../services/googleAccountLink');
    const nothing = { eq: () => ({ limit: async () => ({ data: [] }) }) };
    const { supabaseAdmin } = require('../config/supabase');
    const tooEarly = { from: (t) => ({ select: (c) => { const q = supabaseAdmin.from(t).select(c); return { eq: (col, v) => (col === 'google_id' ? nothing.eq() : q.eq(col, v)) }; } }) };
    const look = (subject, email, googleRunsEmail) => findGoogleAccount(tooEarly, { subject, email, googleRunsEmail, supabaseUserId: null });
    change('users', IDS.ops, { google_id: PEOPLE.staff.sub });
    for (const runs of [true, false]) expect(await look(PEOPLE.staff.sub, PEOPLE.staff.email, runs)).toMatchObject({ kind: 'user', row: { id: IDS.ops }, link: null });
    expect(await look('119', PEOPLE.staff.email, true)).toMatchObject({ refused: 'linked-to-another-google-account' });
  });

  test('staff give the account another email between the look and the write: the old mailbox is not stored on it', async () => {
    const { matchForLink, findGoogleAccount, linkGoogleAccount, LinkChanged } = require('../services/googleAccountLink');
    const { supabaseAdmin } = require('../config/supabase');
    for (const [table, id, person] of [['users', IDS.user, PEOPLE.client], ['users', IDS.ops, PEOPLE.staff], ['psychologists', IDS.therapist, PEOPLE.therapist]]) {
      for (const link of id === IDS.user ? [true, false] : [false]) {
        fake.reset(seed());
        const identity = { subject: person.sub, email: person.email, googleRunsEmail: true, supabaseUserId: null };
        const match = await (link ? matchForLink(supabaseAdmin, id, identity) : findGoogleAccount(supabaseAdmin, identity)); // eslint-disable-line no-await-in-loop
        change(table, id, { email: 'new_owner@gmail.com' });
        await expect(linkGoogleAccount(supabaseAdmin, match, identity)).rejects.toThrow(LinkChanged); // eslint-disable-line no-await-in-loop
        expect(row(table, id).google_id ?? null).toBeNull();
      }
    }
  });

  test('a login with the same mailbox in another Gmail spelling is not doubled: refused', async () => {
    const before = accounts();
    await refused(await browser().signIn({ sub: '125', email: 'm.eera_client@gmail.com' }), 'email-taken', before);
  });

  test.each([['client', 'users', IDS.user], ['therapist', 'psychologists', IDS.therapist], ['staff', 'users', IDS.ops]])('a switched-off login (%s): refused, before and after its first link', async (kind, table, id) => {
    change(table, id, { is_active: false });
    await refused(await browser().signIn(PEOPLE[kind]), 'switched-off', accounts());
    change(table, id, { google_id: PEOPLE[kind].sub });
    await refused(await browser().signIn(PEOPLE[kind]), 'switched-off', accounts());
  });

  test('an account that holds another Google id: refused', async () => {
    change('users', IDS.ops, { google_id: '119' });
    await refused(await browser().signIn(PEOPLE.staff), 'linked-to-another-google-account', accounts());
  });

  test('the session counts from the start of the request, so whatever ends sign-ins meanwhile ends it', async () => {
    const b = browser();
    const back = google.signIn((await b.start()).body.data.url, PEOPLE.client);
    const ask = global.fetch;
    let asked;
    global.fetch = async (...a) => { asked = asked || Date.now(); await new Promise((r) => { setTimeout(r, 30); }); return ask(...a); };
    expect(jwt.decode(journey.sessionFrom(await b.exchange(back))).iat_ms).toBeLessThanOrEqual(asked);
  });

  describe('an address that Google does not run itself', () => {
    const SHAPES = [
      ['client', 'users', IDS.user, 'dev@firm.example'], ['therapist', 'psychologists', IDS.therapist, 'vinod@firm.example'], ['staff', 'users', IDS.ops, 'Sana@Firm.example'],
    ];
    test.each(SHAPES)('%s: no first link by email, however the answer is written', async (_k, table, id, email) => {
      change(table, id, { email: email });
      const before = accounts();
      for (const hd of [undefined, '', 'evil.example', true, ['firm.example']]) {
        await refused(await browser().signIn({ sub: '126', email: 'x' }, { wrong: { claims: { email: email.toLowerCase(), hd } } }), 'email-not-run-by-google', before);
      }
      const other = 'somebody@notgmail.com';
      change(table, id, { email: other });
      await refused(await browser().signIn({ sub: '126', email: other }), 'email-not-run-by-google', accounts());
    });

    test('a contact without a login: refused, and no second account', async () => {
      change('clients', IDS.client, { email: 'ravi@firm.example', user_id: null });
      await refused(await browser().signIn({ sub: '127', email: 'ravi@firm.example' }), 'email-not-run-by-google', accounts());
    });

    test('once linked, the Google id is enough', async () => {
      change('users', IDS.user, { email: 'dev@firm.example', google_id: '128' });
      expect((await browser().signIn({ sub: '128', email: 'dev@firm.example' })).body.data.user.id).toBe(IDS.user);
    });
  });
});

describe('criterion 3: linking Google from inside the account', () => {
  const DEV = { sub: '130000000000000000001', email: 'dev@firm.example' };
  const signedIn = (id = IDS.user, role = 'client') => { const b = browser(); b.hold(id, role); return b; };
  beforeEach(() => { change('users', IDS.user, { email: 'Dev@Firm.example' }); });

  test("the signed-in client's own confirmed address: linked, and Google alone signs in after that", async () => {
    const res = await signedIn().signIn(DEV, { link: true });
    expect(res.status).toBe(200);
    expect(res.body.data.user.id).toBe(IDS.user);
    expect(row('users', IDS.user)).toMatchObject({ google_id: DEV.sub, email: 'Dev@Firm.example' });
    expect(row('clients', IDS.client).google_id).toBe(DEV.sub);
    expect((await browser().signIn(DEV)).body.data.user.id).toBe(IDS.user);
  });

  test('without a session, or as a therapist or staff member: refused at the start', async () => {
    const before = accounts();
    for (const b of [browser(), signedIn(IDS.therapist, 'psychologist'), signedIn(IDS.ops, 'operations')]) {
      await refused(await b.start({ link: true }), 'link-without-a-client-session', before);
    }
    const b = signedIn();
    mockRevoked.add(b.jar.get('koott_session'));
    await refused(await b.start({ link: true }), 'link-without-a-client-session', before);
  });

  test("the session gone, ended, another person's, or the same person's next one: refused", async () => {
    const swap = {
      gone: (b) => b.jar.delete('koott_session'),
      ended: (b) => mockRevoked.add(b.jar.get('koott_session')),
      "another person's": (b) => b.hold('0e2e0000-0000-4000-8000-0000000000aa', 'client'),
      'their next one': (b) => b.jar.set('koott_session', jwt.sign({ userId: IDS.user, role: 'client', n: 2 }, process.env.JWT_SECRET, { expiresIn: '1h' })),
      'a staff one': (b) => b.hold(IDS.ops, 'operations'),
    };
    fake.reset({ ...seed(), users: [...seed().users.map((u) => (u.id === IDS.user ? { ...u, email: DEV.email } : u)), { id: '0e2e0000-0000-4000-8000-0000000000aa', email: 'second@firm.example', role: 'client', is_active: true }] });
    const before = accounts();
    for (const swapped of Object.values(swap)) {
      mockRevoked.clear();
      const b = signedIn();
      const back = google.signIn((await b.start({ link: true })).body.data.url, DEV);
      swapped(b);
      await refused(await b.exchange(back), 'link-not-this-session', before, [back.code]);
    }
  });

  test('another address, an account that has a Google id, a Google id that another account has, an account that is no client: refused', async () => {
    const attempt = async (reason, person = DEV) => refused(await signedIn().signIn(person, { link: true }), reason, accounts());
    await attempt('link-another-email', { sub: '131', email: 'other_person@gmail.com' });
    change('clients', IDS.client, { google_id: 'old-id' });
    await attempt('link-account-has-a-google-id');
    change('clients', IDS.client, { google_id: null });
    change('users', IDS.user, { google_id: '119' });
    await attempt('link-account-has-a-google-id');
    change('users', IDS.user, { google_id: null });
    for (const [table, id] of [['psychologists', IDS.therapist], ['users', IDS.ops]]) {
      change(table, id, { google_id: DEV.sub });
      await attempt('link-google-id-on-another-account');
      change(table, id, { google_id: null });
    }
    change('users', IDS.user, { is_active: false });
    await attempt('switched-off');
    change('users', IDS.user, { is_active: true, role: 'operations' }); // the session still says client
    await attempt('link-not-a-client');
  });
});

describe('criteria 4 and 5: the setting', () => {
  test.each([undefined, '', 'supabase'])('off (%j): the start answers 503, a code is no sign-in, and an ID token works as before', async (value) => {
    if (value === undefined) delete process.env.GOOGLE_SIGN_IN; else process.env.GOOGLE_SIGN_IN = value;
    const started = await browser().start();
    expect([started.status, started.headers['set-cookie']]).toEqual([503, undefined]);
    expect((await browser().exchange({ code: 'c', state: 's' })).status).toBe(400);
    jest.spyOn(require('google-auth-library').OAuth2Client.prototype, 'verifyIdToken').mockResolvedValue({ getPayload: () => ({ sub: '140', email: PEOPLE.client.email, email_verified: true }) });
    const res = await browser().exchange({ idToken: google.idToken(PEOPLE.client) });
    expect(res.body.data.user.id).toBe(IDS.user);
    expect(google.asked).toEqual([]);
  });

  test('direct: a token issued by Supabase is refused, and Supabase is not asked', async () => {
    const claims = { iss: 'https://auth.example.invalid/auth/v1', sub: IDS.user, role: 'authenticated', amr: [{ method: 'oauth' }] };
    const token = jwt.sign(claims, crypto.randomBytes(32));
    await refused(await browser().exchange({ idToken: token }), 'token-instead-of-code', accounts());
    await refused(await browser().exchange({ accessToken: token }), 'token-instead-of-code', accounts());
    expect((await request(app).get('/api/auth/profile').set('Authorization', `Bearer ${token}`)).status).toBe(401);
    expect(supabaseAsked).not.toHaveBeenCalled();
  });
});
