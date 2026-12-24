/**
 * Story 10.1, requirement 8 (SB-08; AD-18, AD-20): no unauthenticated route can set the
 * company Google account. Through the real server.js app:
 *
 *   - GET /api/oauth2/callback?code=… with no session and no state: 400, nothing exchanged,
 *     no google_oauth_tokens row changes (before, server.js's test callback exchanged any
 *     code and stored it as the Meet account);
 *   - server.js's test-Meet-link callback (localhost redirect, test Meet event) is gone;
 *     routes/oauth.js is the one connect flow;
 *   - GET /api/oauth2/url is admin-only; its URL carries a signed state bound to that admin
 *     and the account (meet | calendar), 10 minutes, and the redirect from config/env.js;
 *   - the callback with that state writes only that account's row, writes an audit entry
 *     (COMPANY_GOOGLE_ACCOUNT_CONNECTED, a sign-in and account security action) without
 *     tokens, and logs neither the code nor a token.
 *
 * Supabase is the in-memory fake; Google's code exchange is mocked (no network). Every token
 * here is fake.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.setTimeout(30000);
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const mockAudit = { logAction: jest.fn(async () => ({ success: true })) };
jest.mock('../utils/auditLogger', () => require('./support/fakeSupabase.cjs').stubModule(mockAudit));
jest.mock('../utils/tokenRevocation', () => ({
  isTokenRevoked: async () => false,
  isUserRevoked: async () => false,
  hashToken: (t) => `h:${String(t).length}`,
}));
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/emailService', () => stub());
jest.mock('../utils/whatsapp', () => stub());
jest.mock('../analytics/analytics.service', () => stub());

const fs = require('fs');
const path = require('path');
const util = require('util');
const request = require('supertest');
const { OAuth2Client } = require('google-auth-library');
const journey = require('./support/journeyApp.cjs');
const fake = require('./support/fakeSupabase.cjs');
const serverApp = require('./support/serverApp.cjs');

const ADMIN = '0e2e0000-0000-4000-8000-0000000000ad';
const REDIRECT = 'https://api.example.test/api/oauth2/callback';
const CODE = '4/0AbCdEf-company-connect-code-test';
const TOKENS = { access_token: 'ya29.fake-company-access-token', refresh_token: '1//fake-company-refresh-token', expiry_date: 4102444800000, scope: 'calendar', token_type: 'Bearer' };
const OLD_ROWS = [
  { account: 'meet', access_token: 'old-meet-access', refresh_token: 'old-meet-refresh', expiry_date: 1 },
  { account: 'calendar', access_token: 'old-cal-access', refresh_token: 'old-cal-refresh', expiry_date: 1 },
];

let srv;
let oauthState;
let getToken;
beforeAll(async () => {
  srv = await serverApp.listen(serverApp.loadServer(require, {
    GOOGLE_CLIENT_ID: 'company-client.apps.test',
    GOOGLE_CLIENT_SECRET: 'company-secret-test',
    GOOGLE_OAUTH_REDIRECT_URI: REDIRECT,
  }));
  oauthState = require('../utils/oauthState');
});
afterAll(() => serverApp.close(srv));

beforeEach(() => {
  const seed = journey.seedPeople();
  seed.users.push({ id: ADMIN, email: 'admin@e2e.test', role: 'admin', is_active: true, name: 'Test Admin' });
  fake.reset({ ...seed, google_oauth_tokens: OLD_ROWS });
  mockAudit.logAction.mockClear();
  getToken = jest.spyOn(OAuth2Client.prototype, 'getToken').mockResolvedValue({ tokens: { ...TOKENS } });
});
afterEach(() => getToken.mockRestore());

const tokensTable = () => fake.rows('google_oauth_tokens');
const row = (account) => tokensTable().find((r) => r.account === account);
const as = (userId, role) => ({ Authorization: `Bearer ${journey.tokenFor(userId, role)}` });
const stateFor = (over = {}) => oauthState.sign({ userId: ADMIN, purpose: oauthState.PURPOSES.COMPANY_GOOGLE, account: 'calendar', ...over });
const callback = (query) => request(srv).get('/api/oauth2/callback').query(query);

describe('the callback refuses anything without a good state', () => {
  test('code with no session and no state: 400, nothing exchanged, no row changes', async () => {
    const res = await callback({ code: CODE, scope: 'calendar' });
    expect(res.status).toBe(400);
    expect(getToken).not.toHaveBeenCalled();
    expect(tokensTable()).toEqual(OLD_ROWS);
    expect(mockAudit.logAction).not.toHaveBeenCalled();
  });

  test.each([
    ['altered', () => { const [b, m] = stateFor().split('.'); const p = JSON.parse(Buffer.from(b, 'base64url')); p.a = 'meet'; return `${Buffer.from(JSON.stringify(p)).toString('base64url')}.${m}`; }],
    ['expired', () => stateFor({ now: Date.now() - 11 * 60 * 1000 })],
    ["a therapist's calendar state", () => oauthState.sign({ userId: ADMIN, purpose: oauthState.PURPOSES.THERAPIST_CALENDAR })],
    ['a koott-b login token', () => journey.tokenFor(ADMIN, 'admin')],
  ])('a state that is %s: 400, nothing exchanged', async (_kind, stateOf) => {
    const res = await callback({ code: CODE, state: stateOf() });
    expect(res.status).toBe(400);
    expect(getToken).not.toHaveBeenCalled();
    expect(tokensTable()).toEqual(OLD_ROWS);
  });

  test('a good state issued to someone who is not an active admin: 401, nothing exchanged', async () => {
    const res = await callback({ code: CODE, state: stateFor({ userId: journey.IDS.ops }) });
    expect(res.status).toBe(401);
    fake.reset({ users: [{ id: ADMIN, email: 'admin@e2e.test', role: 'admin', is_active: false }], google_oauth_tokens: OLD_ROWS });
    const off = await callback({ code: CODE, state: stateFor() });
    expect(off.status).toBe(401);
    expect(getToken).not.toHaveBeenCalled();
    expect(tokensTable()).toEqual(OLD_ROWS);
  });
});

describe('GET /api/oauth2/url is admin-only and signs a state', () => {
  test('no session: 401; a non-admin: 403', async () => {
    expect((await request(srv).get('/api/oauth2/url').query({ account: 'meet' })).status).toBe(401);
    expect((await request(srv).get('/api/oauth2/url').query({ account: 'meet' }).set(as(journey.IDS.ops, 'operations'))).status).toBe(403);
    expect((await request(srv).get('/api/oauth2/url').query({ account: 'meet' }).set(as(journey.IDS.user, 'client'))).status).toBe(403);
  });

  test('an admin: 400 without a known account', async () => {
    expect((await request(srv).get('/api/oauth2/url').set(as(ADMIN, 'admin'))).status).toBe(400);
    expect((await request(srv).get('/api/oauth2/url').query({ account: 'tokens' }).set(as(ADMIN, 'admin'))).status).toBe(400);
  });

  test('an admin: the URL has the redirect from config/env.js and a state for this admin and account, 10 minutes', async () => {
    const before = Date.now();
    const res = await request(srv).get('/api/oauth2/url').query({ account: 'meet' }).set(as(ADMIN, 'admin'));
    expect(res.status).toBe(200);
    const url = new URL(res.body.url);
    expect(url.searchParams.get('redirect_uri')).toBe(REDIRECT);
    expect(url.searchParams.get('scope')).toMatch(/calendar/);
    const s = oauthState.verify(url.searchParams.get('state'), { purpose: oauthState.PURPOSES.COMPANY_GOOGLE, userId: ADMIN });
    expect(s).toMatchObject({ userId: ADMIN, account: 'meet' });
    expect(s.expiresAt - before).toBeGreaterThanOrEqual(10 * 60 * 1000 - 1000);
    expect(s.expiresAt - Date.now()).toBeLessThanOrEqual(10 * 60 * 1000);
  });
});

describe('the connect writes only that account, with an audit entry, and logs no secret', () => {
  const watch = async (fn) => {
    const logger = require('../utils/logger');
    const cap = logger.capture();
    const seen = [];
    const spies = ['log', 'info', 'warn', 'error', 'debug'].map((m) => jest.spyOn(console, m).mockImplementation((...a) => seen.push(util.format(...a))));
    try { await fn(); } finally { spies.forEach((s) => s.mockRestore()); cap.restore(); }
    return `${cap.text()}\n${seen.join('\n')}`;
  };

  test.each(['calendar', 'meet'])('account %s: 200, only that row changes', async (account) => {
    const other = account === 'meet' ? 'calendar' : 'meet';
    const { url } = (await request(srv).get('/api/oauth2/url').query({ account }).set(as(ADMIN, 'admin'))).body;
    const state = new URL(url).searchParams.get('state');
    let res;
    const out = await watch(async () => { res = await callback({ code: CODE, state }); });
    expect(res.status).toBe(200);
    expect(getToken).toHaveBeenCalledWith({ code: CODE, codeVerifier: oauthState.codeVerifier(state) });
    expect(row(account)).toMatchObject({ access_token: TOKENS.access_token, refresh_token: TOKENS.refresh_token });
    expect(row(other)).toEqual(OLD_ROWS.find((r) => r.account === other));

    const { A, isProtected, classOf, CLASSES } = require('../utils/auditActions');
    expect(isProtected(A.COMPANY_GOOGLE_ACCOUNT_CONNECTED)).toBe(true);
    expect(classOf(A.COMPANY_GOOGLE_ACCOUNT_CONNECTED)).toBe(CLASSES.SIGN_IN);
    const audits = mockAudit.logAction.mock.calls.map(([e]) => e).filter((e) => e.action === A.COMPANY_GOOGLE_ACCOUNT_CONNECTED);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ userId: ADMIN, details: { account } });
    const auditText = JSON.stringify(audits[0]);
    [CODE, TOKENS.access_token, TOKENS.refresh_token].forEach((secret) => expect(auditText).not.toContain(secret));
    [CODE, TOKENS.access_token, TOKENS.refresh_token, 'company-connect-code', 'fake-company'].forEach((secret) => expect(out).not.toContain(secret));
  });
});

test("server.js holds no OAuth callback of its own and no localhost redirect", () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  expect(src).not.toMatch(/app\.get\(\s*['"]\/api\/oauth2\/callback/);
  expect(src).not.toMatch(/localhost:5001\/api\/oauth2\/callback/);
  expect(src).not.toMatch(/createMeetLinkWithOAuth/);
});
