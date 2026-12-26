/**
 * Story 5.10: passwords koott-b does not accept open no account. Rules, people and passwords here are
 * made up. The database is the in-memory fake, whose sign_in_try, set_account_password and so on
 * stand for the functions of migration 0065: these tests say nothing about locks or rollback in
 * Postgres. No email leaves.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
jest.mock('../utils/passwordCost', () => ({ PASSWORD_COST: 6 }));
const mockAudit = [];
jest.mock('../utils/auditLogger', () => ({
  logAction: async (a) => { mockAudit.push(a); },
  logRequest: async (_req, action, resource, resourceId, details) => { mockAudit.push({ action, resource, resourceId, details }); },
}));
const mockSendEmail = jest.fn(async () => true);
jest.mock('../utils/emailService', () => ({ sendEmail: (...a) => mockSendEmail(...a) }));
jest.mock('../utils/leads', () => require('./support/fakeSupabase.cjs').stubModule());
jest.mock('../analytics/analytics.service', () => require('./support/fakeSupabase.cjs').stubModule());

const request = require('supertest');
const bcrypt = require('bcryptjs');
const { OAuth2Client } = require('google-auth-library');
const journey = require('./support/journeyApp.cjs');
const fake = require('./support/fakeSupabase.cjs');

journey.setTestEnv();
process.env.FRONTEND_GOOGLE_CLIENT_ID = 'koott-f-client.apps.test';
// Invented, and alike for all: each kind has a fixed one and one with the email in it.
const RULES = { therapists: ['Example-word-1', 'example/first/{email}'], clients: ['Example-word-2', 'example:{email}'], staff: ['Example-word-3', 'example/staff/{email}'] };
process.env.KNOWN_PASSWORD_RULES = JSON.stringify(RULES);

const { globalCache } = require('../utils/cache');
const limits = require('../utils/accountLockout');
const passwordHash = require('../utils/passwordHash');
const { parseRules, madeBy, followsRule, isClosed, closedHash } = require('../utils/knownPasswords');
const { refusal, parseArgs, pool } = require('../scripts/closeKnownPasswords');

const app = journey.buildApp({
  '/api/auth': require('../routes/auth'),
  '/api/people': require('../routes/people').people,
  '/api/admin': require('../routes/admin'),
  '/api/psychologists': require('../routes/psychologists'),
  '/api/superadmin': require('../routes/superadmin'),
});

const OWN = 'My-Own-Words-42!';
const NEXT = 'Another-One-73?';
const WRONG = 'Wrong-One-1!';
const h = (text, cost = 6) => bcrypt.hashSync(text, cost);
const uuid = (n) => `0e510000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
const KINDS = {
  client: { table: 'users', id: uuid(1), email: 'Cleo.Client@e2e.test', role: 'client', known: 'example:Cleo.Client@e2e.test' },
  therapist: { table: 'psychologists', id: uuid(2), email: 'thea@e2e.test', known: 'Example-word-1' },
  staff: { table: 'users', id: uuid(3), email: 'stan@e2e.test', role: 'admin', known: 'example/staff/stan@e2e.test' },
  old: { table: 'clients', id: uuid(4), email: 'olga@e2e.test', known: 'example:olga@e2e.test' },
};
const NAMES = Object.keys(KINDS);

function seed(hashFor = () => h(OWN)) {
  const tables = { users: [], psychologists: [], clients: [] };
  NAMES.forEach((k) => {
    const { table, known: _known, ...row } = KINDS[k];
    tables[table].push({ ...row, password_hash: hashFor(KINDS[k]), is_active: true, first_name: 'Test', last_name: 'Person', ...(table === 'clients' && { user_id: null }) });
  });
  tables.clients.push({ id: uuid(5), user_id: uuid(1), first_name: 'Test', last_name: 'Client', email: null });
  fake.reset(tables);
}
const rowOf = (k) => fake.rows(KINDS[k].table).find((r) => r.id === KINDS[k].id);

let ip = 0;
const call = (method, url, body, token, from) => {
  ip += 1;
  const r = request(app)[method](url).set('X-Forwarded-For', from || `198.51.${100 + Math.floor(ip / 250)}.${(ip % 250) + 1}`);
  if (token) r.set('Authorization', `Bearer ${token}`);
  return r.send(body);
};
const login = (email, password, from) => call('post', '/api/auth/login', { email, password }, null, from);
const profile = (token) => call('get', '/api/auth/profile', undefined, token);
const seen = (r) => ({ status: r.status, body: r.body, headers: Object.keys(r.headers).filter((k) => k !== 'date').sort() });
const settle = () => new Promise((r) => { setTimeout(r, 40); });

beforeEach(() => { globalCache.clear?.(); mockSendEmail.mockClear(); mockAudit.length = 0; seed(); });

describe('the rules', () => {
  const rules = (list) => parseRules(JSON.stringify(list)).rules;

  test('forms: whole, part, email, braces; every letter case', () => {
    const [rule] = rules(['{{{local:4}}}-{email}']).everyone;
    expect(madeBy(rule, 'aBcdef@x.test')).toEqual(['{abcd}-abcdef@x.test', '{aBcd}-aBcdef@x.test', '{ABCD}-ABCDEF@X.TEST', '{Abcd}-Abcdef@x.test']);
  });

  test.each([['not json', '{'], ['no rule', '[]'], ['unknown list', '{"others":["x"]}'], ['empty rule', '[" "]'], ['unknown place', '["a{name}"]'], ['open brace', '["a{local"]'], ['not a text', '[7]']])('malformed: %s', (_what, raw) => {
    expect(parseRules(raw)).toEqual({ problem: expect.any(String) });
  });

  test('a problem never repeats the value', () => {
    expect(parseRules('["SecretPart{oops}"]').problem).not.toMatch(/SecretPart|oops/);
  });

  test("the email's part counts in any case, the rule's own text as written, and other emails do not", () => {
    const list = rules(['example:{local}!']);
    ['example:pat!', 'example:PAT!', 'example:Pat!', 'example:pAt!'].forEach((t) => expect(followsRule(t, ['Pat@x.test'], list)).toBe(true));
    ['Example:pat!', 'example:pat!!', 'example:pa!', ''].forEach((t) => expect(followsRule(t, ['Pat@x.test'], list)).toBe(false));
    expect(followsRule('example:pat!', ['tom@x.test'], list)).toBe(false);
  });

  test('what bcrypt takes for the same password is the same here', () => {
    const local = 'a'.repeat(80);
    const list = rules(['{local}', '9{email}']);
    const typed = `${'a'.repeat(72)}something else`;
    expect(bcrypt.compareSync(typed, h(local, 4))).toBe(true);
    expect(followsRule(typed, [`${local}@x.test`], list)).toBe(true);
    const twice = '9b@x.test\u00009b@x.test';
    expect(bcrypt.compareSync(twice, h('9b@x.test', 4))).toBe(followsRule(twice, ['b@x.test'], list));
  });

  test('a closed hash is recognised and matches nothing', async () => {
    expect(isClosed(closedHash())).toBe(true);
    expect(isClosed(h('x', 4))).toBe(false);
    expect(await bcrypt.compare(closedHash(), closedHash())).toBe(false);
  });
});

describe('the setting', () => {
  const { REQUIRED_OK } = require('./support/envTestKit.cjs');
  const env = require('../config/env');
  const about = (vars) => env.check({ ...REQUIRED_OK, ...vars }).filter((p) => p.name === 'KNOWN_PASSWORD_RULES');

  test.each(['staging', 'production'])('%s does not start without it, and names it', (KOOTT_ENV) => {
    expect(about({ KOOTT_ENV, KNOWN_PASSWORD_RULES: ' ' })).toEqual([{ name: 'KNOWN_PASSWORD_RULES', problem: expect.stringMatching(/required/) }]);
    expect(about({ KOOTT_ENV, KNOWN_PASSWORD_RULES: '["{email}x"]' })).toEqual([]);
  });

  test('malformed: refused everywhere, without its value', () => {
    const problems = about({ KNOWN_PASSWORD_RULES: '["HiddenWord{"]' });
    expect(problems).toHaveLength(1);
    expect(env.describe(problems)).not.toContain('HiddenWord');
  });

  test('a laptop starts without it', () => expect(about({ KOOTT_ENV: 'local', KNOWN_PASSWORD_RULES: '' })).toEqual([]));
});

describe.each(NAMES)('sign-in: %s', (kind) => {
  const { email, known, id } = KINDS[kind];

  test('a known password, before and after the account is closed, is answered as a wrong one', async () => {
    const wrong = seen(await login(email, WRONG));
    expect(wrong.status).toBe(401);
    expect(seen(await login('nobody@e2e.test', WRONG))).toEqual(wrong);
    seed((p) => h(p.known));
    expect(seen(await login(email, known))).toEqual(wrong);
    await settle();
    expect(isClosed(rowOf(kind).password_hash)).toBe(true);
    expect(seen(await login(email.toUpperCase(), known))).toEqual(wrong);
    await settle();
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
    const mail = mockSendEmail.mock.calls[0][0];
    expect(mail.to).toBe(email);
    expect(`${mail.subject} ${mail.text} ${mail.html}`.toLowerCase()).not.toContain(known.toLowerCase());
    expect(mail.text).not.toMatch(/google/i); // it opens no account by its email
    expect(JSON.stringify(mockAudit)).not.toContain(known);
  });

  test('sessions of the account end once, others go on', async () => {
    const other = NAMES.find((k) => k !== kind);
    const mine = (await login(email, OWN));
    const token = journey.sessionFrom(mine);
    const theirs = journey.sessionFrom(await login(KINDS[other].email, OWN));
    expect((await profile(token)).status).toBe(200);
    await settle();
    const users = fake.rows(KINDS[kind].table).map((r) => (r.id === id ? { ...r, password_hash: h(known) } : r));
    fake.reset({ ...Object.fromEntries(['users', 'psychologists', 'clients'].map((t) => [t, fake.rows(t)])), [KINDS[kind].table]: users });
    await login(email, known);
    await settle();
    expect((await profile(token)).status).toBe(401);
    expect((await profile(theirs)).status).toBe(200);
    const cutoffs = fake.rows('revoked_users').filter((r) => r.user_id === id);
    await login(email, known);
    await settle();
    expect(fake.rows('revoked_users').filter((r) => r.user_id === id)).toEqual(cutoffs);
  });

  test('closed by the script: the same help on a try with the known password, none on another', async () => {
    seed(() => closedHash());
    await login(email, WRONG);
    await settle();
    expect(mockSendEmail).not.toHaveBeenCalled();
    await login(email, known);
    await settle();
    expect(mockSendEmail.mock.calls.map(([m]) => m.to)).toEqual([email]);
  });

  test("the help email's link sets a new password once, during a lock", async () => {
    seed((p) => h(p.known));
    for (let n = 0; n < 6; n += 1) await login(email, known); // eslint-disable-line no-await-in-loop
    expect((await login(email, OWN)).status).toBe(429);
    await settle();
    const sent = mockSendEmail.mock.calls[0][0];
    // koott-f reads exactly this: 43 characters, base64url, after /login#reset=.
    expect(sent.text).toMatch(/^https?:\/\/[^/\s]+\/login#reset=[A-Za-z0-9_-]{43}$/m);
    expect(sent.about).toEqual({ kind: expect.stringContaining('Link for a new password'), id: expect.any(String) });
    const [, token] = /\/login#reset=([\w-]+)/.exec(sent.text);
    expect(JSON.stringify(fake.rows('password_links'))).not.toContain(token);
    expect((await call('post', '/api/auth/reset-password', { token, newPassword: known })).status).toBe(400);
    expect((await call('post', '/api/auth/reset-password', { token, newPassword: OWN })).status).toBe(200);
    expect((await call('post', '/api/auth/reset-password', { token, newPassword: NEXT })).body.message).toMatch(/no longer valid/);
    expect((await login(email, OWN)).status).toBe(200);
  });

  test('forgot password: code to the stored address, old password ends, new one works', async () => {
    expect((await call('post', '/api/auth/forgot-password', { email: email.toUpperCase() })).status).toBe(200);
    await settle();
    expect(mockSendEmail.mock.calls[0][0].to).toBe(email);
    const html = mockSendEmail.mock.calls[0][0].html.replace(/<style[\s\S]*?<\/style>|<[^>]*>/g, ' ');
    const codes = [...new Set(html.match(/\b[A-Z0-9]{6}\b/g))];
    let done;
    for (const otp of codes) { done = await call('post', '/api/auth/reset-password', { email, otp, newPassword: NEXT }); if (done.status === 200) break; } // eslint-disable-line no-await-in-loop
    expect(done.status).toBe(200);
    expect((await login(email, OWN)).status).toBe(401);
    expect((await login(email, NEXT)).status).toBe(200);
  });

  test('change while signed in: this browser stays, the other ends, a wrong current one is refused', async () => {
    const [a, b] = [journey.sessionFrom(await login(email, OWN)), journey.sessionFrom(await login(email, OWN))];
    expect((await call('put', '/api/auth/change-password', { currentPassword: WRONG, newPassword: NEXT }, a)).status).toBe(400);
    fake.failNext('rpc:set_account_password', 'rpc', { code: 'P0001', message: 'x' });
    expect((await call('put', '/api/auth/change-password', { currentPassword: OWN, newPassword: NEXT }, a)).status).toBe(500);
    expect((await login(email, OWN)).status).toBe(200);
    const done = await call('put', '/api/auth/change-password', { currentPassword: OWN, newPassword: NEXT }, a);
    expect(done.status).toBe(200);
    expect((await profile(journey.sessionFrom(done))).status).toBe(200);
    expect((await profile(b)).status).toBe(401);
    expect((await login(email, NEXT)).status).toBe(200);
  });
});

describe('sign-in, further', () => {
  test('the same bcrypt work on every path', async () => {
    // Asked for through the thread, once per sign-in; then done here again, where it can be counted.
    const asked = jest.spyOn(passwordHash, 'check');
    const compare = jest.spyOn(bcrypt, 'compareSync');
    const { check } = require('../utils/passwordWorker');
    const work = async (email, typed) => {
      asked.mockClear();
      await login(email, typed);
      compare.mockClear();
      asked.mock.calls.forEach(([text, hash]) => check(typeof text === 'string' ? text : '', hash, 6));
      return compare.mock.calls.reduce((n, [, hash]) => n + 2 ** Number(hash.split('$')[2]), 0);
    };
    const { email, known } = KINDS.therapist;
    const all = {};
    all.wrong = await work(email, WRONG);
    all.nobody = await work('nobody@e2e.test', WRONG);
    seed((p) => h(p.known)); all.known = await work(email, known); await settle();
    all.closed = await work(email, known);
    seed(() => null); all.none = await work(email, WRONG);
    seed(() => h(OWN, 4)); all.cheap = await work(email, WRONG);
    seed(() => h(OWN, 4)); all.nothingTyped = await work(email, { a: 1 });
    compare.mockRestore();
    asked.mockRestore();
    const { nothingTyped, ...same } = all;
    expect(Object.values(same)).toEqual(Array(Object.keys(same).length).fill(64));
    expect([0, 64]).toContain(nothingTyped); // the route may refuse it before the sign-in
  });

  test('no password opens nothing, also where the hash of an empty text is stored', async () => {
    const empty = bcrypt.hashSync('', 4);
    expect(await Promise.all(['', undefined, null, { a: 1 }].map((typed) => passwordHash.check(typed, empty)))).toEqual([false, false, false, false]);
    expect(await passwordHash.check(OWN, bcrypt.hashSync(OWN, 4))).toBe(true);
  });

  test('a pattern in place of an email finds nobody', async () => {
    for (const email of ['%@e2e.test', 'thea@e2e.tes_', '*']) expect((await login(email, OWN)).status).not.toBe(200); // eslint-disable-line no-await-in-loop
  });

  test('a failing email changes no answer and is not tried again that day', async () => {
    seed((p) => h(p.known));
    mockSendEmail.mockRejectedValueOnce(new Error('mail server down'));
    expect((await login(KINDS.staff.email, KINDS.staff.known)).status).toBe(401);
    await settle();
    await login(KINDS.staff.email, KINDS.staff.known);
    await settle();
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
  });

  test('without the limit no password is looked at', async () => {
    const compare = jest.spyOn(passwordHash, 'check');
    fake.failNext('rpc:sign_in_try', 'rpc', { code: 'PGRST202', message: 'x' });
    expect((await login(KINDS.client.email, OWN)).status).toBe(500);
    expect(compare).not.toHaveBeenCalled();
    compare.mockRestore();
  });

  test('limits: 5 per account however it is written, right one included; 30 per address over accounts', async () => {
    const forms = ['g.mail.per_son@gmail.com', 'gmailper_son@gmail.com', 'GMAIL.per_son@gmail.com', 'gm.ailper_son@gmail.com', 'gmailper_s.on@gmail.com', 'gmailper_so.n@gmail.com'];
    const statuses = [];
    for (const f of forms) statuses.push((await login(f, WRONG)).status); // eslint-disable-line no-await-in-loop
    expect(statuses).toEqual([401, 401, 401, 401, 401, 429]);
    fake.reset({});
    const spread = [];
    for (let n = 0; n < 32; n += 1) spread.push((await login(`many${n}@e2e.test`, WRONG, '203.0.113.9')).status); // eslint-disable-line no-await-in-loop
    expect(spread.filter((s) => s === 401)).toHaveLength(limits.PER_ADDRESS.max);
    expect(spread.slice(-2)).toEqual([429, 429]);
  });

  test('Google opens a closed and locked account', async () => {
    seed(() => closedHash());
    for (let n = 0; n < 6; n += 1) await login(KINDS.client.email, WRONG); // eslint-disable-line no-await-in-loop
    const verify = jest.spyOn(OAuth2Client.prototype, 'verifyIdToken').mockResolvedValue({
      getPayload: () => ({ iss: 'https://accounts.google.com', sub: '1100000000777', email: KINDS.client.email.toLowerCase(), email_verified: true, name: 'Test Client' }),
    });
    fake.reset({ users: fake.rows('users').filter((r) => r.role === 'client').map((r) => ({ ...r, email: r.email.toLowerCase(), google_id: '1100000000777' })), clients: fake.rows('clients').filter((r) => r.user_id) });
    const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const idToken = `${b64({ alg: 'RS256' })}.${b64({ iss: 'https://accounts.google.com', aud: process.env.FRONTEND_GOOGLE_CLIENT_ID, sub: '1', email: 'x@e2e.test' })}.c2ln`;
    const res = await call('post', '/api/auth/google-login', { idToken });
    verify.mockRestore();
    expect(res.status).toBe(200);
  });
});

describe('codes: 5 guesses, also at the same moment', () => {
  const later = new Date(Date.now() + 600000).toISOString();

  test('emailed code', async () => {
    fake.reset({ email_verifications: [{ id: uuid(20), email: 'x@e2e.test', verification_type: 'password_reset', is_verified: false, attempts: 0, expires_at: later, otp_hash: 'ab'.repeat(32) }] });
    const service = require('../utils/emailVerificationService');
    const answers = [];
    for (let n = 0; n < 4; n += 1) answers.push(...await Promise.all(Array.from({ length: 10 }, () => service.verifyOTP('x@e2e.test', '000000', 'password_reset')))); // eslint-disable-line no-await-in-loop
    const lookedAt = answers.filter((a) => a.message === 'Invalid OTP code').length;
    expect(lookedAt).toBe(fake.rows('email_verifications')[0].attempts);
    expect(lookedAt).toBeLessThanOrEqual(5);
  });

  test('phone code', async () => {
    fake.reset({ phone_verifications: [{ id: uuid(21), phone: '+919999999990', verified_at: null, attempts: 0, expires_at: later, code_hash: 'ab'.repeat(32) }] });
    const { verifyCode } = require('../utils/phoneVerification');
    const answers = [];
    for (let n = 0; n < 4; n += 1) answers.push(...await Promise.all(Array.from({ length: 10 }, () => verifyCode('+919999999990', '000000')))); // eslint-disable-line no-await-in-loop
    const lookedAt = answers.filter((a) => /does not match|Too many wrong attempts/.test(JSON.stringify(a)) && !/"status":429/.test(JSON.stringify(a))).length;
    expect(lookedAt).toBe(fake.rows('phone_verifications')[0].attempts);
    expect(lookedAt).toBeLessThanOrEqual(5);
  });
});

describe('staff give a new way in', () => {
  const bossToken = (role = 'admin') => {
    fake.reset({ users: [...fake.rows('users').filter((u) => ![uuid(8), uuid(9)].includes(u.id)), { id: uuid(9), email: 'boss@e2e.test', role, is_active: true }, { id: uuid(8), email: 'top@e2e.test', role: 'superadmin', is_active: true, password_hash: h(OWN) }], psychologists: fake.rows('psychologists'), clients: fake.rows('clients') });
    globalCache.delete(`auth_user:${uuid(9)}`);
    return journey.tokenFor(uuid(9), role);
  };

  test.each([['client', `/api/admin/users/${uuid(1)}/new-password`], ['old', `/api/admin/users/${uuid(4)}/new-password`], ['therapist', `/api/admin/psychologists/${uuid(2)}/new-password`]])('%s: a random password, shown once, audited without it', async (kind, url) => {
    seed(() => closedHash());
    const res = await call('post', url, {}, bossToken());
    expect(res.status).toBe(200);
    const { tempPassword } = res.body.data;
    expect((await login(KINDS[kind].email, tempPassword)).status).toBe(200);
    const rows = mockAudit.filter((a) => a.action === 'ACCOUNT_PASSWORD_SET_BY_STAFF');
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(tempPassword);
  });

  test("not a superadmin's, not by other roles; a failed write is told", async () => {
    const url = `/api/admin/users/${uuid(8)}/new-password`;
    expect((await call('post', url, {}, bossToken())).body.code).toBe('HIGHER_ROLE');
    expect((await call('put', `/api/admin/users/${uuid(8)}`, { password: NEXT }, bossToken())).body.code).toBe('HIGHER_ROLE');
    expect((await call('put', `/api/admin/users/${uuid(8)}`, { email: 'taken-over@e2e.test' }, bossToken())).body.code).toBe('HIGHER_ROLE');
    // Asked first: not what else is wrong with the request.
    expect((await call('put', `/api/admin/users/${uuid(8)}`, { password: 'short' }, bossToken())).body.code).toBe('HIGHER_ROLE');
    // A therapist whose row has the superadmin's email: the sign-in opens the therapist, and the superadmin's password would go.
    const token2 = bossToken();
    fake.reset({ users: fake.rows('users'), clients: [], psychologists: [{ ...rowOf('therapist'), email: 'top@e2e.test' }] });
    expect((await call('post', `/api/admin/psychologists/${uuid(2)}/new-password`, {}, token2)).body.code).toBe('HIGHER_ROLE');
    seed();
    expect((await call('post', `/api/admin/users/${uuid(1)}/new-password`, {}, bossToken('finance'))).status).toBe(403);
    const token = bossToken();
    fake.failNext('rpc:set_account_password', 'rpc', { code: 'P0001', message: 'x' });
    const res = await call('post', `/api/admin/users/${uuid(1)}/new-password`, {}, token);
    expect([res.status, res.body.code]).toEqual([500, 'PASSWORD_NOT_SET']);
    expect((await login(KINDS.client.email, OWN)).status).toBe(200);
  });
});

const linkHash = (token) => require('crypto').createHmac('sha256', `${process.env.JWT_SECRET}:password-link`).update(token).digest('hex');
/** A reset link of this account, as an email would have carried it. */
const giveLink = (table, id) => {
  const token = require('crypto').randomBytes(32).toString('base64url');
  fake.reset({ ...fakeTables(), password_links: [...fake.rows('password_links'), { token_hash: linkHash(token), account_table: table, account_id: id, expires_at: new Date(Date.now() + 3600000).toISOString() }] });
  return token;
};
const TABLES = ['users', 'psychologists', 'clients', 'email_verifications', 'password_links', 'password_reset_sent', 'password_help_sent', 'revoked_users', 'sign_in_limits', 'staff_profiles'];
const fakeTables = () => Object.fromEntries(TABLES.map((t) => [t, fake.rows(t)]));
const change = (table, id, values) => fake.reset({ ...fakeTables(), [table]: fake.rows(table).map((r) => (r.id === id ? { ...r, ...values } : r)) });
const byId = (table, id) => fake.rows(table).find((r) => r.id === id);
const signedIn = (role, id = uuid(9)) => {
  fake.reset({ ...fakeTables(), users: [...fake.rows('users').filter((u) => u.id !== id), { id, email: `${role}@e2e.test`, role, is_active: true }] });
  globalCache.delete(`auth_user:${id}`);
  return journey.tokenFor(id, role);
};
const therapist = KINDS.therapist.id;
/** The therapist's row is tied to a login of this role with another email. */
const tie = (role, email = 'tied@e2e.test') => {
  fake.reset({ ...fakeTables(), users: [...fake.rows('users'), { id: uuid(10), email, role, is_active: true, password_hash: h(OWN) }] });
  change('psychologists', therapist, { user_id: uuid(10) });
};
const ways = (type, id) => (type === 'therapist'
  ? [['post', `/api/admin/psychologists/${id}/new-password`, {}], ['put', `/api/admin/psychologists/${id}`, { password: NEXT, first_name: 'Changed' }], ['put', `/api/admin/psychologists/${id}`, { email: 'moved@e2e.test', first_name: 'Changed' }], ['post', `/api/people/psychologist/${id}/new-password`, {}]]
  : [['post', `/api/admin/users/${id}/new-password`, {}], ['put', `/api/admin/users/${id}`, { password: NEXT }], ['put', `/api/admin/users/${id}`, { email: 'moved@e2e.test' }], ['post', `/api/people/user/${id}/new-password`, {}]]);

describe('staff reach no login above their role', () => {
  test.each([
    ['hr', 'admin'], ['hr', 'superadmin'], ['admin', 'superadmin'],
  ])('%s: not a therapist who is tied to a login of %s, at any address, and nothing is saved', async (who, top) => {
    tie(top);
    const token = signedIn(who);
    const before = JSON.stringify([fake.rows('users'), fake.rows('psychologists')]);
    for (const [method, url, body] of ways('therapist', therapist)) {
      const res = await call(method, url, body, token); // eslint-disable-line no-await-in-loop
      expect([url, res.status, who === 'hr' && /admin.*new-password/.test(url) ? 'HIGHER_ROLE' : res.body.code]).toEqual([url, 403, 'HIGHER_ROLE']);
    }
    expect(JSON.stringify([fake.rows('users'), fake.rows('psychologists')])).toBe(before);
  });

  test("nor an admin's own login, for HR", async () => {
    const res = await call('post', `/api/people/user/${KINDS.staff.id}/new-password`, {}, signedIn('hr'));
    expect([res.status, res.body.code]).toEqual([403, 'HIGHER_ROLE']);
  });

  test('nor one who only shares the email with it', async () => {
    fake.reset({ ...fakeTables(), users: [{ id: uuid(10), email: 'THEA@e2e.test', role: 'admin', is_active: true, password_hash: h(OWN) }] });
    const token = signedIn('hr');
    for (const [method, url, body] of ways('therapist', therapist).slice(1)) expect((await call(method, url, body, token)).body.code).toBe('HIGHER_ROLE'); // eslint-disable-line no-await-in-loop
  });

  test("operations: not an admin's, and not a therapist's through a client", async () => {
    let token = signedIn('operations');
    for (const [method, url, body] of ways('staff', KINDS.staff.id).slice(1, 3)) expect((await call(method, url, body, token)).status).toBe(403); // eslint-disable-line no-await-in-loop
    fake.reset({ ...fakeTables(), users: [...fake.rows('users'), { id: uuid(11), email: 'thea@e2e.test', role: 'client', is_active: true, password_hash: h(OWN) }] });
    token = signedIn('operations');
    expect((await call('put', `/api/admin/users/${uuid(11)}`, { email: 'moved@e2e.test' }, token)).body.code).toBe('HIGHER_ROLE');
  });

  test.each([['hr', 'finance'], ['admin', 'admin'], ['superadmin', 'superadmin']])('%s may, when the tied login is one of %s', async (who, role) => {
    tie(role);
    const token = signedIn(who);
    expect((await call('put', `/api/admin/psychologists/${therapist}`, { password: NEXT }, token)).status).toBe(200);
    expect((await login(KINDS.therapist.email, NEXT)).status).toBe(200);
    expect((await login('tied@e2e.test', NEXT)).status).toBe(200);
  });

  test('the check is asked again while the password is stored', async () => {
    const passwords = require('../services/accountPasswords');
    tie('superadmin');
    const set = await passwords.setPassword({ account: await passwords.accountById('psychologists', therapist), password: NEXT, reason: 'x', roles: ['psychologist', 'admin'] });
    expect(set).toEqual({ ok: false, reason: 'role' });
    expect(await passwords.setEmail({ account: { table: 'psychologists', row: { id: therapist } }, email: 'moved@e2e.test', roles: ['psychologist'] })).toEqual({ ok: false, reason: 'role' });
  });

  test.each([['finance', OWN], ['client', OWN], ['psychologist', NEXT]])('a reset proves one email: a tied login of %s with another email', async (role, opens) => {
    tie(role);
    expect((await call('post', '/api/auth/reset-password', { token: giveLink('psychologists', therapist), newPassword: NEXT })).status).toBe(200);
    expect((await login(KINDS.therapist.email, NEXT)).status).toBe(200);
    expect((await login('tied@e2e.test', opens)).status).toBe(200);
  });

  test('the same the other way round, and when the person changes it', async () => {
    tie('finance');
    expect((await call('post', '/api/auth/reset-password', { token: giveLink('users', uuid(10)), newPassword: NEXT })).status).toBe(200);
    expect((await login(KINDS.therapist.email, OWN)).status).toBe(200);
    const token = journey.sessionFrom(await login(KINDS.therapist.email, OWN));
    expect((await call('put', '/api/auth/change-password', { currentPassword: OWN, newPassword: 'Third-One-91#' }, token)).status).toBe(200);
    expect((await login('tied@e2e.test', NEXT)).status).toBe(200);
  });
});

describe('the edit forms', () => {
  const pending = () => [{ id: uuid(20), email: KINDS.therapist.email, verification_type: 'password_reset', is_verified: false, attempts: 0, otp_hash: 'ab', expires_at: new Date(Date.now() + 600000).toISOString() }];

  test("the therapist's form changes no stored password, id or tie to another login", async () => {
    const token = signedIn('hr');
    for (const extra of [{ password_hash: h(NEXT) }, { private_note_password_hash: h(NEXT) }, { user_id: uuid(3) }, { google_id: '1' }, { id: uuid(77) }]) {
      expect((await call('put', `/api/admin/psychologists/${therapist}`, { ...extra, first_name: `A${Object.keys(extra)[0]}` }, token)).status).toBe(200); // eslint-disable-line no-await-in-loop
    }
    const row = byId('psychologists', therapist);
    expect(row).toMatchObject({ first_name: 'Aid' });
    expect(bcrypt.compareSync(OWN, row.password_hash)).toBe(true);
    ['private_note_password_hash', 'user_id', 'google_id'].forEach((key) => expect(row[key] ?? null).toBeNull());
  });

  test.each(['therapist', 'client'])("%s: a new email ends the sign-ins, links and codes from before, and is audited", async (kind) => {
    const { table, id, email } = KINDS[kind];
    const session = journey.sessionFrom(await login(email, OWN));
    fake.reset({ ...fakeTables(), email_verifications: pending().map((r) => ({ ...r, email })) });
    const link = giveLink(table, id);
    const token = signedIn('admin');
    expect((await profile(session)).status).toBe(200);
    expect((await call('put', `/api/admin/${table}/${id}`, { email: ' Moved.Here@e2e.test ' }, token)).status).toBe(200);
    expect(byId(table, id).email).toBe('moved.here@e2e.test');
    expect((await profile(session)).status).toBe(401);
    expect(fake.rows('email_verifications')).toEqual([]);
    expect((await call('post', '/api/auth/reset-password', { token: link, newPassword: NEXT })).body.error).toBe('RESET_LINK_INVALID');
    expect((await login('moved.here@e2e.test', OWN)).status).toBe(200);
    const audited = mockAudit.filter((a) => a.action === 'ACCOUNT_EMAIL_CHANGED_BY_STAFF');
    expect(audited).toEqual([expect.objectContaining({ resourceId: id })]);
    expect(JSON.stringify(audited)).not.toMatch(/moved/i);
  });

  test("a therapist's other row with the same email moves along: the old mailbox opens neither", async () => {
    tie('psychologist', 'thea@e2e.test');
    await call('put', `/api/admin/psychologists/${therapist}`, { email: 'moved@e2e.test' }, signedIn('hr'));
    expect(byId('users', uuid(10)).email).toBe('moved@e2e.test');
  });

  test('an email another login has is refused, in every table and Gmail spelling, and nothing is saved', async () => {
    fake.reset({ ...fakeTables(), users: [...fake.rows('users'), { id: uuid(12), email: 'gmailper_son@gmail.com', role: 'client', is_active: true, password_hash: h(OWN) }] });
    const token = signedIn('admin');
    const before = JSON.stringify([fake.rows('users'), fake.rows('psychologists')]);
    for (const [url, email] of [[`users/${uuid(1)}`, KINDS.therapist.email], [`users/${uuid(1)}`, KINDS.old.email], [`users/${uuid(1)}`, 'gmail.per_son@gmail.com'], [`psychologists/${therapist}`, 'CLEO.client@e2e.test'], [`psychologists/${therapist}`, 'stan@e2e.test'], [`psychologists/${therapist}`, KINDS.old.email], [`psychologists/${therapist}`, 'gmail.per_son@gmail.com']]) {
      expect([email, (await call('put', `/api/admin/${url}`, { email, first_name: 'Changed' }, token)).status]).toEqual([email, 400]); // eslint-disable-line no-await-in-loop
    }
    expect(JSON.stringify([fake.rows('users'), fake.rows('psychologists')])).toBe(before);
    // Taken between the look and the change: the database says no as well.
    const { setEmail } = require('../services/accountPasswords');
    expect(await setEmail({ account: { table: 'users', row: { id: uuid(1) } }, email: 'THEA@e2e.test', roles: ['client'] })).toEqual({ ok: false, reason: 'taken' });
  });

  test('reactivated: the sign-in from before the offboarding stays ended', async () => {
    const { id, email } = KINDS.staff;
    change('users', id, { role: 'finance' });
    const session = journey.sessionFrom(await login(email, OWN));
    const token = signedIn('admin');
    expect((await call('post', `/api/people/user/${id}/offboard`, {}, token)).status).toBe(200);
    expect((await profile(session)).status).toBe(401);
    expect((await call('post', `/api/people/user/${id}/reactivate`, {}, token)).status).toBe(200);
    expect((await profile(session)).status).toBe(401);
    // And in another process, or after a restart: the stored cutoff says so, not this one's memory.
    expect(fake.rows('revoked_users').map((r) => r.user_id)).toEqual([id]);
    globalCache.clear();
    expect((await profile(session)).status).toBe(401);
    await new Promise((r) => { setTimeout(r, 5); });
    expect((await profile(journey.sessionFrom(await login(email, OWN)))).status).toBe(200);
  });
});

describe('a login that is switched off', () => {
  test.each(NAMES.filter((k) => k !== 'old'))('%s: "Forgot password" answers as always and sends nothing', async (kind) => {
    const { table, id, email } = KINDS[kind];
    const usual = seen(await call('post', '/api/auth/forgot-password', { email: 'nobody@e2e.test' }));
    change(table, id, { is_active: false });
    expect(seen(await call('post', '/api/auth/forgot-password', { email }))).toEqual(usual);
    await settle();
    expect(mockSendEmail).not.toHaveBeenCalled();
    expect([fake.rows('email_verifications'), fake.rows('password_links')]).toEqual([[], []]);
  });
});

describe('reset codes', () => {
  const { email } = KINDS.staff;
  const WRONG_CODE = 'xxxxxx';
  const forgot = async (address = email) => { const res = await call('post', '/api/auth/forgot-password', { email: address }); await settle(); return res; };
  const reset = (address, otp, newPassword = NEXT) => call('post', '/api/auth/reset-password', { email: address, otp, newPassword });
  const codeOf = (mail) => /(?:^|\D)(\d{6})(?:\D|$)/.exec(mail.text)[1];
  const mails = () => mockSendEmail.mock.calls.map(([m]) => m);
  const older = (table, field, ms) => fake.reset({ ...fakeTables(), [table]: fake.rows(table).map((r) => ({ ...r, [field]: new Date(Date.parse(r[field]) - ms).toISOString() })) });

  test('one answer for none, wrong, used up, expired, and no account', async () => {
    const answers = { none: seen(await reset(email, WRONG_CODE)), nobody: seen(await reset('nobody@e2e.test', WRONG_CODE)) };
    await forgot();
    for (let n = 1; n <= 5; n += 1) answers[`wrong ${n}`] = seen(await reset(email, WRONG_CODE)); // eslint-disable-line no-await-in-loop
    answers.usedUp = seen(await reset(email, codeOf(mails()[0])));
    fake.reset({ ...fakeTables(), email_verifications: [] , password_reset_sent: [] });
    await forgot();
    older('email_verifications', 'expires_at', 16 * 60000);
    answers.expired = seen(await reset(email, codeOf(mails()[1])));
    expect(answers.none).toMatchObject({ status: 400, body: { message: 'Invalid or expired OTP', error: 'INVALID_OTP' } });
    expect(JSON.stringify(answers.none)).not.toMatch(/attempt/i);
    Object.entries(answers).forEach(([what, answer]) => expect([what, answer]).toEqual([what, answers.none]));
    expect((await login(email, OWN)).status).toBe(200);
  });

  test('a refused new password does not use up the code; the code works once', async () => {
    await forgot();
    const code = codeOf(mails()[0]);
    tie('client', 'other@e2e.test');
    expect((await reset(email, code, 'short')).status).toBe(400);
    expect((await reset(email, code)).status).toBe(200);
    expect((await reset(email, code)).body.error).toBe('INVALID_OTP');
  });

  test('a code that is gone when the password is stored changes nothing', async () => {
    const { setPassword, accountById } = require('../services/accountPasswords');
    expect(await setPassword({ account: await accountById('users', KINDS.staff.id), code: 'gone', password: NEXT, reason: 'x' })).toEqual({ ok: false, reason: 'code' });
  });

  test("used-up tries: the next email is a link, and no new code comes within the hour", async () => {
    await forgot();
    for (let n = 0; n < 5; n += 1) await reset(email, WRONG_CODE); // eslint-disable-line no-await-in-loop
    expect((await forgot()).body).toEqual((await forgot('nobody@e2e.test')).body);
    expect(mails()).toHaveLength(2);
    expect(mails()[1].text).not.toMatch(/has to be changed|\b\d{6}\b/);
    older('email_verifications', 'expires_at', 60 * 60000); // the code ended 45 minutes ago
    await forgot();
    expect(mails()[2].text).toContain('#reset=');
    const [, token] = /#reset=([\w-]+)/.exec(mails()[1].text);
    expect((await call('post', '/api/auth/reset-password', { token, newPassword: NEXT })).status).toBe(200);
    expect((await login(email, NEXT)).status).toBe(200);
  });

  test('a new code takes over the tries of the one before it, also of an expired one', async () => {
    await forgot();
    for (let n = 0; n < 4; n += 1) await reset(email, WRONG_CODE); // eslint-disable-line no-await-in-loop
    older('email_verifications', 'expires_at', 16 * 60000);
    await forgot();
    expect(fake.rows('email_verifications').map((r) => r.attempts)).toEqual([4]);
  });

  test('five emails an hour, the last one a link; what was sent stays usable', async () => {
    for (let n = 0; n < 8; n += 1) expect((await forgot()).status).toBe(200); // eslint-disable-line no-await-in-loop
    expect(mails().map((m) => /#reset=/.test(m.text))).toEqual([false, false, false, false, true]);
    expect(fake.rows('email_verifications')).toHaveLength(1);
    const [, token] = /#reset=([\w-]+)/.exec(mails()[4].text);
    expect((await reset(email, codeOf(mails()[3]))).status).toBe(200);
    expect((await call('post', '/api/auth/reset-password', { token, newPassword: OWN })).status).toBe(400); // ended by the new password
    older('password_reset_sent', 'sent_at', 60 * 60000);
    await forgot();
    expect(mails()).toHaveLength(6);
  });

  test('the link of a limit used up by a stranger lets the owner in', async () => {
    for (let n = 0; n < 8; n += 1) await forgot(); // eslint-disable-line no-await-in-loop
    older('email_verifications', 'expires_at', 16 * 60000);
    const [, token] = /#reset=([\w-]+)/.exec(mails()[4].text);
    expect((await call('post', '/api/auth/reset-password', { token, newPassword: NEXT })).status).toBe(200);
  });
});

describe('a password on the list is not taken as a new one', () => {
  const RULED = 'Example:Tied@e2e.test1'; // by the rule below and the other email of the therapist
  const env = require('../config/env');
  beforeEach(() => {
    process.env.KNOWN_PASSWORD_RULES = JSON.stringify({ everyone: ['Example:{email}1'], therapists: ['Example-word-1'] });
    tie('psychologist', 'Tied@e2e.test');
  });
  afterEach(() => { process.env.KNOWN_PASSWORD_RULES = JSON.stringify(RULES); });
  const common = (res) => expect([res.status, JSON.stringify(res.body)]).toEqual([400, expect.stringContaining('too common')]);

  test('at reset, change and by staff, with every email of the account', async () => {
    expect(env.KNOWN_PASSWORD_RULES).toBeTruthy();
    common(await call('post', '/api/auth/reset-password', { token: giveLink('psychologists', therapist), newPassword: RULED }));
    const session = journey.sessionFrom(await login(KINDS.therapist.email, OWN));
    common(await call('put', '/api/auth/change-password', { currentPassword: OWN, newPassword: RULED }, session));
    common(await call('put', `/api/admin/psychologists/${therapist}`, { password: RULED }, signedIn('hr')));
    common(await call('put', `/api/admin/users/${uuid(10)}`, { password: 'Example:THEA@E2E.TEST1' }, signedIn('admin')));
    expect((await login(KINDS.therapist.email, OWN)).status).toBe(200);
  });

  test('private notes: refused at set-up, change and reset; one from before goes on working', async () => {
    const session = journey.sessionFrom(await login(KINDS.therapist.email, OWN));
    const notes = (what, body) => call('post', `/api/psychologists/private-notes/${what}`, body, session);
    common(await notes('setup', { password: 'Example-word-1' }));
    expect((await notes('setup', { password: 'notes-pass' })).status).toBe(200);
    common(await notes('change', { currentPassword: 'notes-pass', newPassword: RULED }));
    common(await notes('reset', { loginPassword: OWN, newPassword: RULED }));
    change('psychologists', therapist, { private_note_password_hash: h(RULED) });
    expect((await notes('verify', { password: RULED })).status).toBe(200);
  });

  test('private notes are not reset with a known login password', async () => {
    const session = journey.sessionFrom(await login(KINDS.therapist.email, OWN));
    change('psychologists', therapist, { password_hash: h('Example-word-1') });
    const res = await call('post', '/api/psychologists/private-notes/reset', { loginPassword: 'Example-word-1', newPassword: 'notes-pass' }, session);
    expect(res.status).toBe(400);
    expect(byId('psychologists', therapist).private_note_password_hash ?? null).toBeNull();
  });
});

describe('staff make a new login', () => {
  const makers = {
    therapist: (email, by) => call('post', '/api/admin/psychologists', { first_name: 'New', email, phone: '+910000000000' }, by),
    colleague: (email, by) => call('post', '/api/people/onboard', { name: 'New Person', email, role: 'operations' }, by),
    admin: (email, by) => call('post', '/api/superadmin/create-admin', { email, password: NEXT, first_name: 'New', last_name: 'Admin' }, by),
  };
  const by = (role) => { const id = uuid(20); fake.reset({ ...fakeTables(), users: [...fake.rows('users').filter((u) => u.id !== id), { id, email: 'maker@e2e.test', role, is_active: true }] }); return journey.tokenFor(id, role); };
  const WHO = { therapist: 'hr', colleague: 'hr', admin: 'superadmin' };

  test.each(Object.keys(makers))('%s: not with an email that opens a login already, in any spelling or table', async (what) => {
    fake.reset({ ...fakeTables(), users: [...fake.rows('users'), { id: uuid(12), email: 'to.p_.boss@gmail.com', role: 'superadmin', is_active: true, password_hash: h(OWN) }] });
    const token = by(WHO[what]);
    const emails = () => [...fake.rows('users'), ...fake.rows('psychologists')].map((r) => r.email);
    const before = emails();
    for (const email of ['top_boss@gmail.com', 'T.op_boss@Gmail.com', 'to.p_.boss@gmail.com', 'THEA@e2e.test', 'STAN@e2e.test', KINDS.old.email]) {
      const res = await makers[what](email, token); // eslint-disable-line no-await-in-loop
      expect([email, res.status, res.body.success, res.body.message]).toEqual([email, expect.any(Number), false, expect.stringMatching(/already (has a Koott login|exists)/)]);
      expect(res.status).toBe(what === 'admin' || (what === 'therapist' && email === 'THEA@e2e.test') ? 400 : 409);
    }
    expect(emails()).toEqual(before);
    expect((await login('to.p_.boss@gmail.com', OWN)).status).toBe(200);
  });

  test.each(Object.keys(makers))('%s: with a free email it is made, and no answer has the hash', async (what) => {
    const res = await makers[what]('fresh.per_son@gmail.com', by(WHO[what]));
    expect(res.status).toBe(201);
    expect(res.text).not.toMatch(/password_hash|\$2[aby]\$/);
    expect([...fake.rows('users'), ...fake.rows('psychologists')].filter((r) => r.email === 'fresh.per_son@gmail.com')).toHaveLength(1);
  });

  test('a sign-up that got in between is said as such', async () => {
    const token = by('hr');
    fake.failNext('rpc:make_login', 'rpc', { code: '23505', message: 'x' });
    const res = await makers.colleague('fresh.per_son@gmail.com', token);
    expect([res.status, res.body.message]).toEqual([409, expect.stringMatching(/already has a Koott login/)]);
  });

  test('a therapist and a colleague with one email at the same moment: one is made', async () => {
    const token = by('hr');
    const all = await Promise.all([makers.therapist('one.per_son@gmail.com', token), makers.colleague('oneper_son@gmail.com', token), makers.therapist('oneper_son@gmail.com', token)]);
    expect(all.map((r) => r.status < 300).filter(Boolean)).toHaveLength(1);
    expect([...fake.rows('users'), ...fake.rows('psychologists')].filter((r) => /^one\.?per_son@/.test(r.email))).toHaveLength(1);
  });
});

describe('at the moment of the answer', () => {
  test('a session counts from the start of the sign-in, before the account was read', async () => {
    const real = passwordHash.check;
    let checkedAt;
    const slow = jest.spyOn(passwordHash, 'check').mockImplementation(async (...a) => { checkedAt = Date.now(); const same = await real(...a); await settle(); return same; });
    const session = journey.sessionFrom(await login(KINDS.staff.email, OWN));
    slow.mockRestore();
    expect(require('jsonwebtoken').decode(session).iat_ms).toBeLessThanOrEqual(checkedAt);
    // A new password stored meanwhile, by another process: this sign-in is from before it.
    fake.reset({ ...fakeTables(), revoked_users: [{ id: uuid(30), user_id: KINDS.staff.id, reason: 'x', created_at: new Date(checkedAt + 1).toISOString(), expires_at: new Date(Date.now() + 60000).toISOString() }] });
    globalCache.clear();
    expect((await profile(session)).status).toBe(401);
  });

  test('a known password is closed, and the help email made, only when the answer is out', async () => {
    const { ServerResponse } = require('http');
    const spy = jest.spyOn(ServerResponse.prototype, 'end');
    const rpc = jest.spyOn(require('../config/supabase').supabaseAdmin, 'rpc');
    seed((p) => h(p.known));
    await login(KINDS.therapist.email, KINDS.therapist.known);
    await settle();
    const names = rpc.mock.calls.map(([fn], i) => [fn, rpc.mock.invocationCallOrder[i]]);
    const answeredAt = spy.mock.invocationCallOrder[0];
    spy.mockRestore();
    rpc.mockRestore();
    const after = names.filter(([fn]) => ['close_known_password', 'claim_password_help'].includes(fn));
    expect(after.map(([fn]) => fn)).toEqual(['close_known_password', 'claim_password_help']);
    after.forEach(([, at]) => expect(at).toBeGreaterThan(answeredAt));
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
  });

  test("a cutoff stored by another process counts here after 5 seconds, not a minute", async () => {
    const session = journey.sessionFrom(await login(KINDS.staff.email, OWN));
    expect((await profile(session)).status).toBe(200);
    fake.reset({ ...fakeTables(), revoked_users: [{ id: uuid(30), user_id: KINDS.staff.id, reason: 'x', created_at: new Date(Date.now() + 1).toISOString(), expires_at: new Date(Date.now() + 600000).toISOString() }] });
    const start = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(start + 5100);
    const { status } = await profile(session);
    clock.mockRestore();
    expect(status).toBe(401);
  });

  test('a password replaced while it is checked opens nothing', async () => {
    const real = passwordHash.check;
    const compare = jest.spyOn(passwordHash, 'check').mockImplementation(async (...a) => { const same = await real(...a); if (same) change('users', KINDS.staff.id, { password_hash: h(NEXT) }); return same; });
    const res = await login(KINDS.staff.email, OWN);
    compare.mockRestore();
    expect(res.status).toBe(401);
    expect(journey.sessionFrom(res)).toBeFalsy();
  });

  test('what follows a refused password waits until the answer has left', async () => {
    const { afterAnswer } = require('../services/accountPasswords');
    const res = new (require('events'))();
    const work = jest.fn();
    afterAnswer(res, work);
    await settle();
    expect(work).not.toHaveBeenCalled();
    res.emit('close');
    await settle();
    expect(work).toHaveBeenCalledTimes(1);
  });
});

describe('at the start', () => {
  const said = async (vars, prepare = () => {}) => {
    const kept = { KOOTT_ENV: process.env.KOOTT_ENV, KNOWN_PASSWORD_RULES: process.env.KNOWN_PASSWORD_RULES };
    const logger = require('../utils/logger');
    const spies = ['warn', 'error'].map((level) => jest.spyOn(logger, level).mockImplementation(() => {}));
    Object.assign(process.env, vars);
    prepare();
    await jest.requireActual('../services/accountPasswords').reportSetup();
    const lines = spies.flatMap((s) => s.mock.calls.map(([, text]) => text));
    spies.forEach((s) => s.mockRestore());
    Object.entries(kept).forEach(([k, v]) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; });
    return lines;
  };

  test('the demo without the rules starts and says so once, elsewhere nothing', async () => {
    fake.failNext('password_reset_sent', 'select', { code: '42P01', message: 'x' });
    expect(await said({ KOOTT_ENV: 'local', KNOWN_PASSWORD_RULES: '' })).toEqual([expect.stringMatching(/0065/)]);
    require('../utils/schemaReady');
    const later = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 61000);
    expect(await said({ KOOTT_ENV: 'demo', KNOWN_PASSWORD_RULES: '' })).toEqual([expect.stringMatching(/^KNOWN_PASSWORD_RULES is not set/)]);
    later.mockRestore();
    expect(await said({ KOOTT_ENV: 'demo' })).toEqual([]);
  });
});

describe('scripts/closeKnownPasswords.js checks', () => {
  test('every candidate, and says so when it cannot read a hash', async () => {
    const checks = pool(2);
    try {
      const stored = h('Example-third', 4);
      expect(await Promise.all([
        checks.check(stored, ['Example-first', 'Example-second', 'Example-third']),
        checks.check(stored, ['Example-first', 'Example-second']),
        checks.check(stored, []),
        checks.check(`$9z$${stored.slice(4)}`, ['Example-third']),
      ])).toEqual([true, false, false, null]);
    } finally { await checks.end(); }
  });
});

describe('scripts/closeKnownPasswords.js refuses', () => {
  const OK = { KOOTT_ENV: 'local', DATABASE_API_URL: 'http://127.0.0.1:55999', KNOWN_PASSWORD_RULES: '["{email}x"]' };
  const { KNOWN_PRODUCTION_SUPABASE_REFS: [ref] } = require('../config/env');

  test('runs on this machine with the rules', () => expect(refusal(OK)).toBeNull());
  test.each([
    ['no rules', { KNOWN_PASSWORD_RULES: '' }, /KNOWN_PASSWORD_RULES is not set/],
    ['malformed rules', { KNOWN_PASSWORD_RULES: '["Hid{"]' }, /KNOWN_PASSWORD_RULES: (?!.*Hid)/],
    ['production Supabase', { SUPABASE_URL: `https://${ref}.supabase.co` }, /production Supabase|SUPABASE_URL/],
    ['production Supabase as production', { KOOTT_ENV: 'production', DATABASE_API_URL: '', SUPABASE_URL: `https://${ref}.supabase.co` }, /SUPABASE_URL names a production/],
    ['production without the flag', { KOOTT_ENV: 'production', DATABASE_API_URL: 'https://db.example.invalid' }, /--allow-production/],
    ['another machine without KOOTT_ENV', { KOOTT_ENV: '', DATABASE_API_URL: 'https://db.example.invalid' }, /KOOTT_ENV/],
  ])('%s', (_what, vars, why) => expect(refusal({ ...OK, ...vars })).toMatch(why));
  test('unknown options', () => {
    expect(parseArgs(['--aply']).problem).toBeDefined();
    expect(parseArgs([]).apply).toBe(false);
  });
});
