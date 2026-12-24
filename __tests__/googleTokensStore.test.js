/**
 * Story 13.4a, requirement 5 (AD-18): nothing on local disk at runtime.
 *
 *   - The Meet account's OAuth tokens (utils/meetLinkService.js) and the calendar account's
 *     (utils/googleOAuthClient.js) are read from and written to the google_oauth_tokens table
 *     (migration 0043), never oauth-tokens.json / tokens.json: a refresh writes the row and
 *     no file.
 *   - The service account comes only from GOOGLE_SERVICE_ACCOUNT_JSON
 *     (utils/googleServiceAccount.js): it loads with the variable set and no file, and fails
 *     with a named error, never the value, when it is unset or not JSON.
 *
 * Supabase is the in-memory fake; googleapis is replaced by a fake OAuth client (no network).
 * Every token here is fake.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
jest.mock('googleapis', () => {
  const { EventEmitter } = require('events');
  class FakeOAuth2 extends EventEmitter {
    constructor(...args) { super(); this.args = args; this.credentials = {}; }
    setCredentials(c) { this.credentials = { ...c }; }
    async getAccessToken() {
      this.credentials = { ...this.credentials, access_token: 'fresh-access-token', expiry_date: Date.parse('2099-01-01T00:00:00Z') };
      return { token: this.credentials.access_token };
    }
    generateAuthUrl() { return 'https://accounts.google.test/auth'; }
    async getToken() { return { tokens: { access_token: 'code-access-token', refresh_token: 'code-refresh-token', expiry_date: 42 } }; }
  }
  class FakeJWT { constructor(o) { this.opts = o; } async authorize() { return {}; } }
  return { google: { auth: { OAuth2: FakeOAuth2, JWT: FakeJWT }, calendar: (o) => ({ fake: 'calendar', auth: o.auth }) } };
});

const fs = require('fs');
let fake; // the fake's instance in the current module registry (reset before each test)

const TABLE = 'google_oauth_tokens';
const settle = () => new Promise((r) => setTimeout(r, 20));
let writes;

beforeEach(() => {
  jest.resetModules();
  fake = require('./support/fakeSupabase.cjs');
  ['GOOGLE_REFRESH_TOKEN', 'GOOGLE_OAUTH_ACCESS_TOKEN', 'GOOGLE_OAUTH_REFRESH_TOKEN', 'GOOGLE_OAUTH_EXPIRY_DATE', 'GOOGLE_SERVICE_ACCOUNT_JSON']
    .forEach((k) => delete process.env[k]);
  Object.assign(process.env, { GOOGLE_CLIENT_ID: 'client-id.test', GOOGLE_CLIENT_SECRET: 'client-secret-test', JWT_SECRET: 'made-up-secret-of-the-tests-0123456789' });
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  writes = [
    jest.spyOn(fs, 'writeFileSync').mockImplementation(() => {}),
    jest.spyOn(fs, 'writeFile').mockImplementation((...a) => a[a.length - 1]?.()),
    jest.spyOn(fs.promises, 'writeFile').mockImplementation(async () => {}),
  ];
});
afterEach(() => jest.restoreAllMocks());

const noFileWritten = () => writes.forEach((w) => expect(w).not.toHaveBeenCalled());

describe('Meet account tokens (meetLinkService)', () => {
  it('loads the stored tokens, and a refresh writes the table row and no file', async () => {
    fake.reset({ [TABLE]: [{ account: 'meet', access_token: 'stale-access-token', refresh_token: 'meet-refresh-token', expiry_date: 1 }] });
    const meet = require('../utils/meetLinkService');
    await settle();
    const token = await meet.getValidOAuthToken();
    expect(token).toBe('fresh-access-token');
    const rows = fake.rows(TABLE).filter((r) => r.account === 'meet');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ access_token: 'fresh-access-token', refresh_token: 'meet-refresh-token', expiry_date: Date.parse('2099-01-01T00:00:00Z') });
    noFileWritten();
  });

  it('storeOAuthTokens (the Meet account callback) writes the row and no file', async () => {
    fake.reset({});
    const meet = require('../utils/meetLinkService');
    await settle();
    await expect(meet.storeOAuthTokens({ access_token: 'cb-access', refresh_token: 'cb-refresh', expiry_date: 99 })).resolves.toBe(true);
    expect(fake.rows(TABLE)).toEqual([expect.objectContaining({ account: 'meet', access_token: 'cb-access', refresh_token: 'cb-refresh', expiry_date: 99 })]);
    noFileWritten();
  });

  it('with no stored row, the company refresh token from GOOGLE_REFRESH_TOKEN is used', async () => {
    fake.reset({});
    process.env.GOOGLE_REFRESH_TOKEN = 'company-refresh-token';
    const meet = require('../utils/meetLinkService');
    await settle();
    expect(await meet.getValidOAuthToken()).toBe('fresh-access-token');
    expect(fake.rows(TABLE)).toEqual([expect.objectContaining({ account: 'meet', refresh_token: 'company-refresh-token', access_token: 'fresh-access-token' })]);
    noFileWritten();
  });
});

describe('calendar account tokens (googleOAuthClient)', () => {
  it('a token refresh merges into the stored row and writes no file', async () => {
    fake.reset({ [TABLE]: [{ account: 'calendar', access_token: 'old-cal-access', refresh_token: 'cal-refresh', expiry_date: 5 }] });
    const { getOAuth2Client } = require('../utils/googleOAuthClient');
    const client = await getOAuth2Client();
    expect(client.credentials).toMatchObject({ access_token: 'old-cal-access', refresh_token: 'cal-refresh' });
    client.emit('tokens', { access_token: 'new-cal-access', expiry_date: 77 });
    await settle();
    expect(fake.rows(TABLE)).toEqual([expect.objectContaining({ account: 'calendar', access_token: 'new-cal-access', refresh_token: 'cal-refresh', expiry_date: 77 })]);
    noFileWritten();
  });

  it('exchangeCode stores the new tokens in the table', async () => {
    fake.reset({});
    const { exchangeCode } = require('../utils/googleOAuthClient');
    await exchangeCode('one-time-code', 'calendar', { state: 'signed' });
    expect(fake.rows(TABLE)).toEqual([expect.objectContaining({ account: 'calendar', access_token: 'code-access-token', refresh_token: 'code-refresh-token', expiry_date: 42 })]);
    noFileWritten();
  });
});

describe('the service account (GOOGLE_SERVICE_ACCOUNT_JSON only)', () => {
  const KEY = { client_email: 'svc@project.iam.test', private_key: 'fake-private-key-material' };

  it('loads from the variable with no file on disk', () => {
    const exists = jest.spyOn(fs, 'existsSync');
    const read = jest.spyOn(fs, 'readFileSync');
    process.env.GOOGLE_SERVICE_ACCOUNT_JSON = JSON.stringify(KEY);
    const { loadServiceAccount } = require('../utils/googleServiceAccount');
    expect(loadServiceAccount()).toEqual(KEY);
    expect(exists).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  it('fails with a named error when the variable is unset', () => {
    const { loadServiceAccount } = require('../utils/googleServiceAccount');
    expect(() => loadServiceAccount()).toThrow('GOOGLE_SERVICE_ACCOUNT_JSON is not set');
  });

  it('fails with a named error, not the value, when the variable is not JSON', () => {
    process.env.GOOGLE_SERVICE_ACCOUNT_JSON = '{"private_key": "half-a-secret';
    const { loadServiceAccount } = require('../utils/googleServiceAccount');
    let err;
    try { loadServiceAccount(); } catch (e) { err = e; }
    expect(err && err.message).toBe('GOOGLE_SERVICE_ACCOUNT_JSON is not valid JSON');
    expect(String(err && err.stack)).not.toMatch(/half-a-secret/);
  });

  it('meetLinkService takes its service account from the variable', async () => {
    fake.reset({});
    process.env.GOOGLE_SERVICE_ACCOUNT_JSON = JSON.stringify(KEY);
    const meet = require('../utils/meetLinkService');
    await meet.serviceAccountReady;
    expect(meet.serviceAccount).toEqual(KEY);
  });
});
