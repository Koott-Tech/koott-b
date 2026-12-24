/**
 * Parallel AWS story 8.1, "Calendar connections": Google's code is tied to the state it was asked
 * with (PKCE, utils/oauthState), so a code that leaked from another connection connects nothing, also
 * with a good state of the caller's own. For a therapist's calendar and the company's account, with
 * no list and on each of two made-up addresses, where it also ends only where it began. The real
 * server.js app; Google is story 4.1's stand-in, which checks the verifier as Google does.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const mockStub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/auditLogger', () => mockStub());
jest.mock('../utils/emailService', () => mockStub());
jest.setTimeout(30000);

const { OAuth2Client } = require('google-auth-library');
const fake = require('./support/fakeSupabase.cjs');
const { loadServer, listen, close } = require('./support/serverApp.cjs');
const { MAIN, PORTAL, ENV, ask } = require('./support/twoSites.cjs');
const { standIn, TOKEN } = require('../deploy/local-aws/googleStandIn');

const OLD = { site: 'http://localhost:3000', api: 'https://api.old.example', host: 'api.old.example' }; // no list
const RETURN = '/api/oauth2/callback';
const PAGE = '/auth/google-calendar/callback';
const GOOGLE = { clientId: 'calendars.apps.example.invalid', clientSecret: 'made-up-secret', returnUrls: [OLD, MAIN, PORTAL].flatMap((s) => [`${s.site}${PAGE}`, `${s.api}${RETURN}`]) };
const app = loadServer(require, { GOOGLE_CLIENT_ID: GOOGLE.clientId, GOOGLE_CLIENT_SECRET: GOOGLE.clientSecret, GOOGLE_OAUTH_REDIRECT_URI: `${OLD.api}${RETURN}` });
const { generateToken } = require('../utils/helpers');
const oauthState = require('../utils/oauthState');
const { globalCache } = require('../utils/cache');

const id = (n) => `0e820000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [ANU, RAVI, ADMIN, BOSS] = [1, 2, 3, 4].map(id);
let srv; let google; let forms;
beforeAll(async () => { srv = await listen(app); });
afterAll(() => close(srv));
beforeEach(() => {
  globalCache.clear();
  fake.reset({
    psychologists: [ANU, RAVI].map((pid, i) => ({ id: pid, email: `t${i}@e2e.test`, first_name: 'T', last_name: 'X', is_active: true, google_calendar_credentials: null })),
    users: [ADMIN, BOSS].map((uid, i) => ({ id: uid, email: `a${i}@e2e.test`, role: 'admin', is_active: true })),
    google_oauth_tokens: [],
  });
  google = standIn(GOOGLE);
  forms = [];
  // What the library would send to Google, answered by the stand-in.
  const { transporter } = new OAuth2Client();
  jest.spyOn(Object.getPrototypeOf(transporter), 'request').mockImplementation(async ({ url, data }) => {
    if (String(url) !== TOKEN) throw new Error('nothing else outside may be asked');
    forms.push(Object.fromEntries(new URLSearchParams(String(data))));
    const [status, body] = google.answer(TOKEN, data);
    if (status !== 200) throw Object.assign(new Error('refused'), { response: { status, data: body } });
    return { data: body, status };
  });
  ['log', 'warn', 'error'].forEach((k) => jest.spyOn(console, k).mockImplementation(() => {}));
});
afterEach(() => { jest.restoreAllMocks(); ['SITE_ADDRESSES', 'SITE_CALL_SECRET'].forEach((k) => delete process.env[k]); });

const bearer = (who, role, at) => generateToken(who, role, at === OLD ? {} : { site: at.site });
const authorised = (url) => google.signIn(url, { sub: '1', email: 'calendar_owner@gmail.com' });
const calendar = {
  who: [ANU, RAVI],
  async begin(who, at) {
    const res = await ask(srv, 'get', `/api/psychologists/google-calendar/auth-url?redirect_uri=${encodeURIComponent(`${at.site}${PAGE}`)}`, { at, bearer: bearer(who, 'psychologist', at) });
    return res.body.data.url;
  },
  end: (who, at, { code, state }, page = `${at.site}${PAGE}`) => ask(srv, 'post', '/api/psychologists/google-calendar/connect', { at, bearer: bearer(who, 'psychologist', at), body: { code, state, redirect_uri: page } }),
  stored: () => fake.rows('psychologists').filter((p) => p.google_calendar_credentials).map((p) => p.id),
  owner: (who) => who,
};
const company = {
  who: [ADMIN, BOSS],
  begin: async (who, at) => (await ask(srv, 'get', '/api/oauth2/url?account=calendar', { at, bearer: bearer(who, 'admin', at) })).body.url,
  end: (_who, at, back) => ask(srv, 'get', `${RETURN}?${new URLSearchParams(back)}`, { at, origin: null }),
  stored: () => fake.rows('google_oauth_tokens').map((r) => r.account),
  owner: () => 'calendar',
};

describe.each([['no list', OLD], ['the main address', MAIN], ['the portal address', PORTAL]])('%s', (_a, at) => {
  beforeEach(() => { if (at !== OLD) Object.assign(process.env, ENV); });
  afterAll(() => { process.env.FRONTEND_URL = OLD.site; process.env.ALLOWED_ORIGINS = OLD.site; });

  describe.each([['a therapist’s calendar', calendar], ['the company’s account', company]])('%s', (_f, flow) => {
    const [me, other] = flow.who;
    test('connects as before; the verifier is Google’s to see only at the exchange', async () => {
      const url = await flow.begin(me, at);
      const q = Object.fromEntries(new URL(url).searchParams);
      expect(q).toMatchObject({ code_challenge_method: 'S256', code_challenge: expect.stringMatching(/^[\w-]{43}$/) });
      expect(q.redirect_uri).toBe(flow === calendar ? `${at.site}${PAGE}` : `${at.api}${RETURN}`);
      expect(url).not.toContain(oauthState.codeVerifier(q.state));
      expect((await flow.end(me, at, authorised(url))).status).toBe(200);
      expect(flow.stored()).toEqual([flow.owner(me)]);
      expect(forms).toHaveLength(1);
      expect(forms[0]).toMatchObject({ code_verifier: oauthState.codeVerifier(q.state), redirect_uri: q.redirect_uri });
    });
    test.each([['of another person', other], ['of an earlier attempt', me]])('a code %s, with the caller’s own good state: Google refuses it, nothing is stored', async (_c, victim) => {
      const leaked = authorised(await flow.begin(victim, at));
      const mine = authorised(await flow.begin(me, at));
      const res = await flow.end(me, at, { code: leaked.code, state: mine.state });
      expect([res.status, res.body.success]).toEqual([400, false]);
      expect(res.body.message).toMatch(flow === calendar ? /Please connect the calendar again/ : /Start again/);
      expect(forms).toHaveLength(1); // Google was asked, and it is Google who said no
      expect(flow.stored()).toEqual([]);
      expect(JSON.stringify(res.body)).not.toContain(leaked.code);
    });
  });
});

describe('a therapist’s calendar, when it is not the code', () => {
  const answered = (status, error) => Object.assign(new Error('refused'), { response: { status, data: { error } } });
  test.each([
    ['Google does not answer', Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })],
    ['Google has a fault', answered(503, 'backend_error')],
    ['our own client is refused', answered(401, 'invalid_client')],
    ['our return address is refused', answered(400, 'redirect_uri_mismatch')],
  ])('%s: 500 and in the log, not the therapist’s to mend', async (_c, error) => {
    const back = authorised(await calendar.begin(ANU, OLD));
    jest.spyOn(OAuth2Client.prototype, 'getToken').mockRejectedValue(error);
    const res = await calendar.end(ANU, OLD, back);
    expect(res.status).toBe(500);
    expect(console.error).toHaveBeenCalledWith('Error connecting Google Calendar:', error);
    expect(calendar.stored()).toEqual([]);
  });
});

describe('begun on one address, ended on the other', () => {
  beforeEach(() => { Object.assign(process.env, ENV); });
  afterAll(() => { process.env.FRONTEND_URL = OLD.site; process.env.ALLOWED_ORIGINS = OLD.site; });
  describe.each([['a therapist’s calendar', calendar], ['the company’s account', company]])('%s', (_f, flow) => {
    test.each([[MAIN, PORTAL], [PORTAL, MAIN]])('refused before Google is asked', async (here, there) => {
      const back = authorised(await flow.begin(flow.who[0], here));
      const res = await flow.end(flow.who[0], there, back);
      expect([res.status, res.body.code, forms.length, flow.stored()]).toEqual([400, 'OAUTH_STATE_INVALID', 0, []]);
      expect((await flow.end(flow.who[0], here, back)).status).toBe(200);
    });
  });
  test('the calendar’s page is this address’s own, at the start and at the end', async () => {
    for (const page of [`${PORTAL.site}${PAGE}`, `https://evil.example${PAGE}`, `${MAIN.site}${PAGE}?x=1`]) {
      expect((await ask(srv, 'get', `/api/psychologists/google-calendar/auth-url?redirect_uri=${encodeURIComponent(page)}`, { bearer: bearer(ANU, 'psychologist', MAIN) })).status).toBe(400);
      expect((await calendar.end(ANU, MAIN, authorised(await calendar.begin(ANU, MAIN)), page)).status).toBe(400);
    }
    expect(forms).toEqual([]);
  });
});

test('the verifier needs koott-b’s own key: the state alone, or another key, does not give it', () => {
  const { createHash } = require('crypto');
  const { REQUIRED_OK, withEnv } = require('./support/envTestKit.cjs');
  const state = 'a-state-anybody-can-read';
  const made = (JWT_SECRET) => withEnv({ ...REQUIRED_OK, JWT_SECRET }, () => oauthState.codeVerifier(state));
  const [one, again, other] = ['1', '1', '2'].map((n) => made(n.repeat(64)));
  expect(one).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(again).toBe(one);
  expect(other).not.toBe(one);
  expect([one, other]).not.toContain(createHash('sha256').update(state).digest('base64url'));
});
