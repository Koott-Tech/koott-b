/**
 * Story 10.4 (E10 Sign-in and session security): a Supabase / Google sign-in needs a
 * confirmed Google email, and accounts are linked by the Google subject (AD-11; SB-02).
 *
 *   Requirement 1  an unconfirmed email, a Supabase identity that is not a Google sign-in
 *                  (an email/password sign-up, a password session, a "google" claim with no
 *                  Google identity) and a Google ID token with email_verified false are 401
 *                  with the one refusal message: no session, no account created or changed,
 *                  a LOGIN_FAILED audit entry with the reason, no email in any log line. The
 *                  check reads only the identity, so it holds with the Supabase "Confirm
 *                  email" setting on (unconfirmed user) or off (auto-confirmed email sign-up).
 *   Requirement 2  an account (users, clients or psychologists) whose stored Google id is the
 *                  subject is the one signed in, even after the Google email changed; an
 *                  account linked to a different subject is never matched by email (401).
 *   Requirement 3  an old Supabase user id in google_id (the removed auth fallback wrote it on
 *                  clients rows) is relinked to the Google subject only through the Supabase
 *                  user id the identity check returns (plus the same confirmed email), never
 *                  by email alone; an old id that is not this person's is refused.
 *   Requirement 4  a new Google account stores the Google subject (users and clients rows).
 *
 * Written before the fix: every case marked "failed before" answered 200 (or created a
 * second account) at 153d6f8. Google and Supabase are mocked; no network, no real token.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/auditLogger', () => require('./support/fakeSupabase.cjs').stubModule());
jest.mock('../utils/emailService', () => stub());
jest.mock('../utils/tokenRevocation', () => ({
  isTokenRevoked: async () => false,
  isUserRevoked: async () => false,
  hashToken: (t) => `h:${String(t).length}`,
}));

const request = require('supertest');
const { OAuth2Client } = require('google-auth-library');
const journey = require('./support/journeyApp.cjs');
const fake = require('./support/fakeSupabase.cjs');
const logger = require('../utils/logger');
const auditLogger = require('../utils/auditLogger');
const AUDIT = require('../utils/auditActions').A;

journey.setTestEnv();
process.env.FRONTEND_GOOGLE_CLIENT_ID = 'koott-f-client.apps.test';

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const fakeJwt = (claims) => `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64(claims)}.${Buffer.from('sig').toString('base64url')}`;
const googleIdToken = (claims = {}) => fakeJwt({ iss: 'https://accounts.google.com', aud: process.env.FRONTEND_GOOGLE_CLIENT_ID, ...claims });

const SB_ID = '0b9e7c3e-5d6a-4f1e-9a51-6f2c1d000001'; // this person's Supabase user id
const OTHER_SB_ID = '0b9e7c3e-5d6a-4f1e-9a51-6f2c1d000999';
/** A Supabase access token; getUser is mocked, the claims only carry amr (how it signed in). */
const sbToken = (method = 'oauth') => fakeJwt({ iss: 'http://127.0.0.1:54321/auth/v1', sub: SB_ID, role: 'authenticated', amr: [{ method, timestamp: 1765411200 }] });

const ADMIN_EMAIL = 'admin@e2e.test';
const ADMIN_ID = '00000000-0000-4000-8000-0000000000ad';
const GOOGLE_SUB = '110000000000000000042';
const REFUSED = 'Google sign-in could not be verified. Please try again.';

const googleIdentityOf = (email, sub = GOOGLE_SUB, extra = {}) => ({
  provider: 'google', id: sub, identity_data: { sub, email, email_verified: true, ...extra },
});
const supabaseUser = (email, over = {}) => ({
  id: SB_ID,
  email,
  email_confirmed_at: '2026-12-11T00:00:00Z',
  app_metadata: { provider: 'google', providers: ['google'] },
  user_metadata: { full_name: 'Some Person', avatar_url: 'https://example.test/p.png' },
  identities: [googleIdentityOf(email)],
  ...over,
});

const supabaseMod = require('../config/supabase');
let app;
let verify;
let cap;
beforeAll(() => {
  app = journey.buildApp({ '/api/auth': require('../routes/auth') });
});
const seed = (extra = {}) => {
  const base = journey.seedPeople();
  base.users.push({ id: ADMIN_ID, email: ADMIN_EMAIL, role: 'admin', is_active: true, name: 'Test Admin' });
  Object.entries(extra).forEach(([t, rows]) => { base[t] = [...(base[t] || []), ...rows]; });
  fake.reset(base);
};
beforeEach(() => {
  seed();
  verify = jest.spyOn(OAuth2Client.prototype, 'verifyIdToken');
  auditLogger.logAction.mockClear();
  cap = logger.capture();
});
afterEach(async () => {
  cap.restore();
  jest.restoreAllMocks();
  await journey.settle();
});

const supabaseSays = (user) => jest.spyOn(supabaseMod.auth, 'getUser').mockResolvedValue({ data: { user }, error: null });
const googleSays = (payload) => verify.mockResolvedValue({ getPayload: () => ({ iss: 'https://accounts.google.com', ...payload }) });
const post = (token) => request(app).post('/api/auth/google-login').send({ idToken: token });
const sessionLine = (res) => (res.headers['set-cookie'] || []).filter((c) => c.startsWith('koott_session=') && !/^koott_session=;/.test(c));
const snapshot = () => JSON.stringify(['users', 'clients', 'psychologists'].map((t) => fake.rows(t)));
const failedAudits = () => auditLogger.logAction.mock.calls.map((c) => c[0]).filter((e) => e.action === AUDIT.LOGIN_FAILED);

// ── Requirement 1 ──────────────────────────────────────────────────────────────────────
describe('requirement 1: unconfirmed or non-Google identities are refused', () => {
  const cases = [
    ['"Confirm email" on: a Google identity whose Supabase email is not confirmed (failed before)', 'email-unverified',
      () => supabaseSays(supabaseUser(ADMIN_EMAIL, { email_confirmed_at: null })), () => sbToken()],
    ['"Confirm email" off: an auto-confirmed email/password sign-up with an admin\'s email', 'not-google',
      () => supabaseSays(supabaseUser(ADMIN_EMAIL, { app_metadata: { provider: 'email', providers: ['email'] }, identities: [{ provider: 'email', id: SB_ID, identity_data: { sub: SB_ID, email: ADMIN_EMAIL, email_verified: true } }] })), () => sbToken('password')],
    ['a "google" provider claim with no Google identity, subject only in user_metadata (failed before)', 'not-google',
      () => supabaseSays(supabaseUser(ADMIN_EMAIL, { identities: [], user_metadata: { sub: GOOGLE_SUB, email_verified: true } })), () => sbToken()],
    ['a password session of a Supabase user who also has a Google identity (failed before)', 'not-google-sign-in',
      () => supabaseSays(supabaseUser(ADMIN_EMAIL, { app_metadata: { provider: 'email', providers: ['email', 'google'] }, identities: [{ provider: 'email', id: SB_ID, identity_data: { sub: SB_ID } }, googleIdentityOf(ADMIN_EMAIL)] })), () => sbToken('password')],
    ['a Google identity whose own email_verified is false (failed before)', 'email-unverified',
      () => supabaseSays(supabaseUser(ADMIN_EMAIL, { identities: [googleIdentityOf(ADMIN_EMAIL, GOOGLE_SUB, { email_verified: false })] })), () => sbToken()],
    ['a Google ID token with email_verified false (failed before)', 'email-unverified',
      () => googleSays({ sub: GOOGLE_SUB, email: ADMIN_EMAIL, email_verified: false }), () => googleIdToken({ sub: GOOGLE_SUB })],
    ['a Google ID token with no email_verified claim (failed before)', 'email-unverified',
      () => googleSays({ sub: GOOGLE_SUB, email: ADMIN_EMAIL }), () => googleIdToken({ sub: GOOGLE_SUB })],
  ];

  test.each(cases)('%s: 401, no session, nothing created or changed, LOGIN_FAILED with the reason', async (_n, reason, arrange, tokenOf) => {
    arrange();
    const before = snapshot();
    const res = await post(tokenOf());
    expect(res.status).toBe(401);
    expect(res.body.message).toBe(REFUSED);
    expect(res.body.data).toBeUndefined();
    expect(sessionLine(res)).toHaveLength(0);
    expect(snapshot()).toBe(before);
    const audits = failedAudits();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ endpoint: '/api/auth/google-login', details: { reason, provider: 'google' } });
    expect(JSON.stringify(audits[0])).not.toContain(ADMIN_EMAIL);
    expect(cap.text()).not.toContain(ADMIN_EMAIL);
    expect(cap.text()).not.toContain('admin@');
  });

  test('the email that counts is the Google identity\'s, not the Supabase user\'s (failed before: landed in the admin account)', async () => {
    supabaseSays(supabaseUser(ADMIN_EMAIL, { identities: [googleIdentityOf('someone.else@example.test')] }));
    const res = await post(sbToken());
    expect(res.status).toBe(200);
    expect(res.body.data.user.role).toBe('client');
    expect(res.body.data.user.email).toBe('someone.else@example.test');
    expect(fake.rows('users').find((u) => u.id === ADMIN_ID).google_id).toBeUndefined();
  });

  test('the check reads only the identity: googleIdentity asks Supabase for nothing but the user', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'utils', 'googleIdentity.js'), 'utf8');
    expect(src).not.toMatch(/auth\.admin|\/settings|mailer_autoconfirm|CONFIRM_EMAIL/i);
  });
});

// ── Requirement 2 ──────────────────────────────────────────────────────────────────────
describe('requirement 2: accounts are linked by the Google subject', () => {
  test('a client whose users.google_id is the subject lands there after the Google email changed (failed before)', async () => {
    fake.reset({ ...journey.seedPeople(), users: journey.seedPeople().users.map((u) => (u.id === journey.IDS.user ? { ...u, google_id: GOOGLE_SUB } : u)) });
    googleSays({ sub: GOOGLE_SUB, email: 'renamed@example.test', email_verified: true });
    const usersBefore = fake.rows('users').length;
    const res = await post(googleIdToken({ sub: GOOGLE_SUB }));
    expect(res.status).toBe(200);
    expect(res.body.data.user.id).toBe(journey.IDS.user);
    expect(fake.rows('users')).toHaveLength(usersBefore);
    expect(fake.rows('users').find((u) => u.id === journey.IDS.user).email).toBe('client@e2e.test');
  });

  test('a therapist whose psychologists.google_id is the subject lands there after the email changed (failed before)', async () => {
    fake.reset({ ...journey.seedPeople(), psychologists: journey.seedPeople().psychologists.map((p) => ({ ...p, google_id: GOOGLE_SUB })) });
    supabaseSays(supabaseUser('therapist.new@example.test'));
    const res = await post(sbToken());
    expect(res.status).toBe(200);
    expect(res.body.data.user).toMatchObject({ id: journey.IDS.therapist, role: 'psychologist' });
  });

  test('a clients row whose google_id is the subject signs in to its users account (failed before)', async () => {
    fake.reset({ ...journey.seedPeople(), clients: journey.seedPeople().clients.map((c) => ({ ...c, google_id: GOOGLE_SUB })) });
    googleSays({ sub: GOOGLE_SUB, email: 'renamed@example.test', email_verified: true });
    const res = await post(googleIdToken({ sub: GOOGLE_SUB }));
    expect(res.status).toBe(200);
    expect(res.body.data.user.id).toBe(journey.IDS.user);
  });

  test.each([
    ['a staff (admin) account', () => fake.reset({ ...journey.seedPeople(), users: [...journey.seedPeople().users, { id: ADMIN_ID, email: ADMIN_EMAIL, role: 'admin', is_active: true, google_id: '119999999999999999999' }] }), ADMIN_EMAIL],
    ['a client account', () => fake.reset({ ...journey.seedPeople(), users: journey.seedPeople().users.map((u) => (u.id === journey.IDS.user ? { ...u, google_id: '119999999999999999999' } : u)) }), 'client@e2e.test'],
    ['a therapist', () => fake.reset({ ...journey.seedPeople(), psychologists: journey.seedPeople().psychologists.map((p) => ({ ...p, google_id: '119999999999999999999' })) }), 'therapist@e2e.test'],
  ])('%s linked to another Google subject is never matched by email: 401, no new account, id kept (failed before)', async (_n, arrange, email) => {
    arrange();
    googleSays({ sub: GOOGLE_SUB, email, email_verified: true });
    const before = snapshot();
    const res = await post(googleIdToken({ sub: GOOGLE_SUB }));
    expect(res.status).toBe(401);
    expect(res.body.message).toBe(REFUSED);
    expect(sessionLine(res)).toHaveLength(0);
    expect(snapshot()).toBe(before);
    expect(failedAudits()[0]).toMatchObject({ details: { reason: 'linked-to-another-google-account', provider: 'google' } });
    expect(cap.text()).not.toContain(email);
  });
});

// ── First link by the confirmed Google email (story 10.4, Assumed) ────────────────────
describe('an account the email finds with no Google id stored: the first link, once', () => {
  test.each([
    ['a client', 'client@e2e.test', 'users', journey.IDS.user, 'client'],
    ['an admin', ADMIN_EMAIL, 'users', ADMIN_ID, 'admin'],
    ['a therapist', 'therapist@e2e.test', 'psychologists', journey.IDS.therapist, 'psychologist'],
  ])('%s: signed in, the subject stored, later sign-ins match it after an email change (failed before this commit: 401)', async (_n, email, table, id, role) => {
    googleSays({ sub: GOOGLE_SUB, email, email_verified: true });
    const res = await post(googleIdToken({ sub: GOOGLE_SUB }));
    expect(res.status).toBe(200);
    expect(res.body.data.user).toMatchObject({ id, role });
    expect(fake.rows(table).find((r) => r.id === id).google_id).toBe(GOOGLE_SUB);
    if (role === 'client') expect(fake.rows('clients').find((c) => c.user_id === id).google_id).toBe(GOOGLE_SUB);

    googleSays({ sub: GOOGLE_SUB, email: 'changed@example.test', email_verified: true });
    const again = await post(googleIdToken({ sub: GOOGLE_SUB }));
    expect(again.status).toBe(200);
    expect(again.body.data.user).toMatchObject({ id, role });

    // Once: another Google account with the same email is now refused.
    googleSays({ sub: '119999999999999999999', email, email_verified: true });
    const other = await post(googleIdToken({ sub: '119999999999999999999' }));
    expect(other.status).toBe(401);
    expect(fake.rows(table).find((r) => r.id === id).google_id).toBe(GOOGLE_SUB);
  });

  test('an unconfirmed Google email never makes the first link', async () => {
    googleSays({ sub: GOOGLE_SUB, email: ADMIN_EMAIL, email_verified: false });
    const res = await post(googleIdToken({ sub: GOOGLE_SUB }));
    expect(res.status).toBe(401);
    expect(fake.rows('users').find((u) => u.id === ADMIN_ID).google_id).toBeUndefined();
  });
});

// ── Requirement 3 ──────────────────────────────────────────────────────────────────────
describe('requirement 3: old Supabase ids are relinked only through the Supabase user id', () => {
  const OLD_CLIENT = '00000000-0000-4000-8000-00000000c1d0';
  const OLD_EMAIL = 'old.client@example.test';
  const oldClientRow = (over = {}) => ({ id: OLD_CLIENT, user_id: null, email: OLD_EMAIL, first_name: 'Old', last_name: 'Client', google_id: SB_ID, ...over });

  test('an old clients row with this Supabase id: signed in to that row, subject stored once, no second client (failed before)', async () => {
    seed({ clients: [oldClientRow()] });
    supabaseSays(supabaseUser(OLD_EMAIL));
    const clientsBefore = fake.rows('clients').length;
    const res = await post(sbToken());
    expect(res.status).toBe(200);
    expect(fake.rows('clients')).toHaveLength(clientsBefore);
    const row = fake.rows('clients').find((c) => c.id === OLD_CLIENT);
    expect(row.google_id).toBe(GOOGLE_SUB);
    expect(row.user_id).toBe(res.body.data.user.id);
    const usersRow = fake.rows('users').find((u) => u.id === row.user_id);
    expect(usersRow).toMatchObject({ email: OLD_EMAIL, role: 'client', google_id: GOOGLE_SUB });

    // Later sign-ins match by the subject, even with a Google ID token (no Supabase id).
    googleSays({ sub: GOOGLE_SUB, email: OLD_EMAIL, email_verified: true });
    const again = await post(googleIdToken({ sub: GOOGLE_SUB }));
    expect(again.status).toBe(200);
    expect(again.body.data.user.id).toBe(row.user_id);
    expect(fake.rows('clients')).toHaveLength(clientsBefore);
    expect(fake.rows('users').filter((u) => u.email === OLD_EMAIL)).toHaveLength(1);
  });

  test('a users row holding this Supabase id is relinked to the subject (failed before)', async () => {
    fake.reset({ ...journey.seedPeople(), users: journey.seedPeople().users.map((u) => (u.id === journey.IDS.user ? { ...u, google_id: SB_ID } : u)) });
    supabaseSays(supabaseUser('client@e2e.test'));
    const res = await post(sbToken());
    expect(res.status).toBe(200);
    expect(res.body.data.user.id).toBe(journey.IDS.user);
    expect(fake.rows('users').find((u) => u.id === journey.IDS.user).google_id).toBe(GOOGLE_SUB);
  });

  test('an old Supabase id that is not this person\'s is not matched by email: 401, nothing changed (failed before)', async () => {
    fake.reset({ ...journey.seedPeople(), users: journey.seedPeople().users.map((u) => (u.id === journey.IDS.user ? { ...u, google_id: OTHER_SB_ID } : u)) });
    googleSays({ sub: GOOGLE_SUB, email: 'client@e2e.test', email_verified: true });
    const before = snapshot();
    const res = await post(googleIdToken({ sub: GOOGLE_SUB }));
    expect(res.status).toBe(401);
    expect(res.body.message).toBe(REFUSED);
    expect(snapshot()).toBe(before);
    expect(failedAudits()[0]).toMatchObject({ details: { reason: 'linked-to-another-google-account' } });
  });

  test('an old clients row with this Supabase id but another email is left alone', async () => {
    seed({ clients: [oldClientRow({ email: 'not.the.same@example.test' })] });
    supabaseSays(supabaseUser(OLD_EMAIL));
    const res = await post(sbToken());
    expect(res.status).toBe(200);
    expect(fake.rows('clients').find((c) => c.id === OLD_CLIENT)).toMatchObject({ user_id: null, google_id: SB_ID });
  });

  test('an old clients row with another Supabase id is not adopted by email', async () => {
    seed({ clients: [oldClientRow({ google_id: OTHER_SB_ID })] });
    supabaseSays(supabaseUser(OLD_EMAIL));
    const res = await post(sbToken());
    expect(res.status).toBe(200);
    expect(fake.rows('clients').find((c) => c.id === OLD_CLIENT)).toMatchObject({ user_id: null, google_id: OTHER_SB_ID });
  });
});

// ── Requirement 4 ──────────────────────────────────────────────────────────────────────
describe('requirement 4: a new Google account stores the Google subject', () => {
  test('through Supabase: users.google_id and clients.google_id are the Google subject, not the Supabase id (failed before)', async () => {
    supabaseSays(supabaseUser('brand.new@example.test'));
    const res = await post(sbToken());
    expect(res.status).toBe(200);
    const usersRow = fake.rows('users').find((u) => u.email === 'brand.new@example.test');
    expect(usersRow.google_id).toBe(GOOGLE_SUB);
    const clientRow = fake.rows('clients').find((c) => c.user_id === usersRow.id);
    expect(clientRow.google_id).toBe(GOOGLE_SUB);
    expect(JSON.stringify([usersRow, clientRow])).not.toContain(SB_ID);
  });
});
