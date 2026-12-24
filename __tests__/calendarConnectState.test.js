/**
 * Story 10.1, requirement 7 (SF-06), koott-b side: "Connect Google Calendar" carries a state.
 *
 *   GET  /api/psychologists/google-calendar/auth-url   the Google URL has a `state` koott-b
 *        signed (utils/oauthState), bound to this therapist, expiring in 10 minutes
 *   POST /api/psychologists/google-calendar/connect { code, state, redirect_uri }
 *        a missing, altered or expired state, one issued to another user or for another
 *        flow: 400, the code is not exchanged and nothing is stored; the matching state
 *        connects the calendar as before
 *
 * Supabase is the in-memory fake; Google's token exchange and userinfo are mocked: no network.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
jest.mock('../utils/tokenRevocation', () => ({
  isTokenRevoked: async () => false,
  isUserRevoked: async () => false,
  hashToken: (t) => `h:${String(t).length}`,
}));
jest.mock('googleapis', () => ({
  google: { oauth2: () => ({ userinfo: { get: async () => ({ data: { email: 'calendar-owner@example.test' } }) } }) },
}));

const request = require('supertest');
const { OAuth2Client } = require('google-auth-library');
const journey = require('./support/journeyApp.cjs');
const fake = require('./support/fakeSupabase.cjs');

journey.setTestEnv();
Object.assign(process.env, { GOOGLE_CLIENT_ID: 'calendar-client.apps.test', GOOGLE_CLIENT_SECRET: 'calendar-secret-test' });

const oauthState = require('../utils/oauthState');

const OTHER = '0e2e0000-0000-4000-8000-0000000000bb';
const REDIRECT = 'http://localhost:3000/auth/google-calendar/callback';
const therapistToken = () => journey.tokenFor(journey.IDS.therapist, 'psychologist');

let app;
let getToken;
beforeAll(() => {
  app = journey.buildApp({ '/api/psychologists/google-calendar': require('../routes/googleCalendar') });
});
beforeEach(() => {
  const seed = journey.seedPeople();
  seed.psychologists.push({ id: OTHER, first_name: 'Other', last_name: 'Therapist', email: 'other@e2e.test', is_active: true });
  seed.psychologists.forEach((p) => { p.google_calendar_credentials = null; });
  fake.reset(seed);
  getToken = jest.spyOn(OAuth2Client.prototype, 'getToken').mockResolvedValue({
    tokens: { access_token: 'fake-access', refresh_token: 'fake-refresh', scope: 'calendar', token_type: 'Bearer', expiry_date: 42 },
  });
});
afterEach(() => getToken.mockRestore());

const authUrl = () => request(app)
  .get('/api/psychologists/google-calendar/auth-url')
  .query({ redirect_uri: REDIRECT })
  .set('Authorization', `Bearer ${therapistToken()}`);
const connect = (body) => request(app)
  .post('/api/psychologists/google-calendar/connect')
  .set('Authorization', `Bearer ${therapistToken()}`)
  .send({ code: 'one-time-code (test)', redirect_uri: REDIRECT, ...body });
const stored = () => fake.rows('psychologists').find((p) => p.id === journey.IDS.therapist).google_calendar_credentials;

test('auth-url: the Google URL carries a state signed for this therapist, valid 10 minutes', async () => {
  const before = Date.now();
  const res = await authUrl();
  expect(res.status).toBe(200);
  const state = new URL(res.body.data.url).searchParams.get('state');
  expect(state).toBeTruthy();
  const s = oauthState.verify(state, { purpose: oauthState.PURPOSES.THERAPIST_CALENDAR, userId: journey.IDS.therapist });
  expect(s).not.toBeNull();
  expect(s.expiresAt - before).toBeGreaterThanOrEqual(10 * 60 * 1000 - 1000);
  expect(s.expiresAt - Date.now()).toBeLessThanOrEqual(10 * 60 * 1000);
  // Not this therapist's: another user's id does not verify.
  expect(oauthState.verify(state, { purpose: oauthState.PURPOSES.THERAPIST_CALENDAR, userId: OTHER })).toBeNull();
});

test('connect with the matching state: the calendar is connected as before', async () => {
  const state = new URL((await authUrl()).body.data.url).searchParams.get('state');
  const res = await connect({ state });
  expect(res.status).toBe(200);
  expect(res.body.success).toBe(true);
  expect(getToken).toHaveBeenCalledWith({ code: 'one-time-code (test)', codeVerifier: oauthState.codeVerifier(state) });
  expect(stored()).toMatchObject({ access_token: 'fake-access', refresh_token: 'fake-refresh', oauth_email: 'calendar-owner@example.test' });
});

const P = oauthState.PURPOSES;
test.each([
  ['missing', () => undefined],
  ['empty', () => ''],
  ['altered', () => { const s = oauthState.sign({ userId: journey.IDS.therapist, purpose: P.THERAPIST_CALENDAR }); const [b, m] = s.split('.'); const p = JSON.parse(Buffer.from(b, 'base64url')); p.e += 3600000; return `${Buffer.from(JSON.stringify(p)).toString('base64url')}.${m}`; }],
  ['expired', () => oauthState.sign({ userId: journey.IDS.therapist, purpose: P.THERAPIST_CALENDAR, now: Date.now() - 11 * 60 * 1000 })],
  ['issued to another user', () => oauthState.sign({ userId: OTHER, purpose: P.THERAPIST_CALENDAR })],
  ['for the company account flow', () => oauthState.sign({ userId: journey.IDS.therapist, purpose: P.COMPANY_GOOGLE, account: 'calendar' })],
  ['a koott-b login token', () => therapistToken()],
])('connect with a state that is %s: 400, nothing exchanged or stored', async (_kind, stateOf) => {
  const res = await connect({ state: stateOf() });
  expect(res.status).toBe(400);
  expect(res.body.success).toBe(false);
  expect(res.body.code).toBe('OAUTH_STATE_INVALID');
  expect(getToken).not.toHaveBeenCalled();
  expect(stored()).toBeNull();
});
