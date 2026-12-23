/**
 * Story 5.10, R16: when the line for passwords is full (utils/passwordHash.js), nobody loses a try, a
 * code or a link. The place in the line is taken before any of them is counted or used, and given back
 * whatever the answer is. Made-up people, the in-memory database and the real line with its threads.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const mockCost = { PASSWORD_COST: 4 };
jest.mock('../utils/passwordCost', () => mockCost);
jest.mock('../utils/auditLogger', () => ({ logAction: async () => {}, logRequest: async () => {} }));
const mockSendEmail = jest.fn(async () => true);
jest.mock('../utils/emailService', () => ({ sendEmail: (...a) => mockSendEmail(...a) }));
jest.mock('../analytics/analytics.service', () => require('./support/fakeSupabase.cjs').stubModule());

const bcrypt = require('bcryptjs');
const request = require('supertest');
const journey = require('./support/journeyApp.cjs');
const fake = require('./support/fakeSupabase.cjs');

journey.setTestEnv();
process.env.KNOWN_PASSWORD_RULES = '["example:{email}"]';
const { supabaseAdmin } = require('../config/supabase');
const { globalCache } = require('../utils/cache');
const passwordHash = require('../utils/passwordHash');

const app = journey.buildApp({
  '/api/auth': require('../routes/auth'),
  '/api/admin': require('../routes/admin'),
  '/api/psychologists': require('../routes/psychologists'),
});
let server;
beforeAll((done) => { server = app.listen(0, '127.0.0.1', done); });
afterAll((done) => { server.close(done); });

const OWN = 'My-Own-Words-42!';
const NEXT = 'Quite-Other-Words-77?';
const HASH = bcrypt.hashSync(OWN, 4);
const PLACES = passwordHash.AT_ONCE + passwordHash.WAITING;
const uuid = (n) => `0e516000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const email = (n) => `person${n}@e2e.test`;
const ADMIN = uuid(900);
const LINKS = ['L'.repeat(42), 'M'.repeat(42)].map((s, i) => `${s}${i}`);
let n = 0;
const send = (method, url, body, token) => {
  n += 1;
  const r = request(server)[method](url).set('X-Forwarded-For', `198.51.${100 + (n >> 8)}.${n & 255}`);
  if (token) r.set('Authorization', `Bearer ${token}`);
  return r.send(body);
};
const login = (who, password = OWN) => send('post', '/api/auth/login', { email: email(who), password });
const settle = (ms = 40) => new Promise((r) => { setTimeout(r, ms); });
const counted = () => fake.rows('sign_in_limits').filter((r) => r.tries > 0 && !r.key.startsWith('no-code:')).length;
const row = (id) => [...fake.rows('users'), ...fake.rows('psychologists')].find((r) => r.id === uuid(id));

const held = [];
/** Every place that is free, taken; and how many that were. */
const fill = () => {
  const taken = [];
  for (;;) {
    try { taken.push(passwordHash.takePlace()); held.push(taken.at(-1)); } catch (err) { expect(err.code).toBe('PASSWORDS_BUSY'); return taken; }
  }
};
const free = (taken) => taken.forEach((p) => p.give());

beforeEach(async () => {
  globalCache.clear();
  mockSendEmail.mockClear();
  mockCost.PASSWORD_COST = 4;
  fake.reset({
    users: [
      { id: ADMIN, email: 'admin@e2e.test', role: 'admin', is_active: true },
      ...Array.from({ length: 40 }, (_, i) => ({ id: uuid(i + 1), email: email(i + 1), password_hash: HASH, role: 'client', is_active: true })),
    ],
    psychologists: [101, 102].map((i) => ({ id: uuid(i), email: email(i), password_hash: HASH, first_name: 'Test', last_name: 'T', private_note_password_hash: HASH })),
    clients: [],
  });
});

/** A database that takes a moment to count a try, as a real one does. */
const slowly = () => {
  const { rpc } = supabaseAdmin;
  jest.spyOn(supabaseAdmin, 'rpc').mockImplementation(async (name, ...a) => {
    if (name === 'sign_in_try') await settle(300);
    return rpc.call(supabaseAdmin, name, ...a);
  });
};
afterEach(() => { jest.restoreAllMocks(); free(held.splice(0)); });

describe('120 sign-ins at once with the right password', () => {
  test.each([['40 people, three times each', 40], ['one person', 1]])('%s: some are told to come again, nobody is locked', async (_, people) => {
    mockCost.PASSWORD_COST = 10; // slow enough for the line to fill
    slowly();
    const all = await Promise.all(Array.from({ length: 120 }, (_x, i) => login((i % people) + 1)));
    const kinds = all.map((r) => r.status);
    expect(kinds.filter((s) => s === 200).length).toBeGreaterThan(0);
    expect(kinds.filter((s) => s === 503).length).toBeGreaterThan(20);
    if (people > 1) expect(kinds.filter((s) => s !== 200 && s !== 503)).toEqual([]);
    all.filter((r) => r.status === 503).forEach((r) => expect(r.body).toMatchObject({ success: false, code: 'PASSWORDS_BUSY', message: expect.any(String) }));
    if (people > 1) expect(counted()).toBe(0);
    for (let who = 1; who <= people; who += 1) expect((await login(who)).status).toBe(200); // eslint-disable-line no-await-in-loop
  }, 60_000);
});

const code = (address) => ({
  id: `code-${address}`, email: address, verification_type: 'password_reset', is_verified: false, attempts: 0, created_at: new Date().toISOString(),
  expires_at: new Date(Date.now() + 600000).toISOString(), otp_hash: require('../utils/emailVerificationService').hashOTP(address, '123456'),
});
const link = (token, who) => ({
  token_hash: require('crypto').createHmac('sha256', `${process.env.JWT_SECRET}:password-link`).update(token).digest('hex'),
  account_table: 'users', account_id: uuid(who), expires_at: new Date(Date.now() + 600000).toISOString(),
});

/** Each asked for person 1 and person 2 (101 and 102: therapists). `held`: what may not be used up. */
const ASK = {
  'sign-in': { ask: (i) => login(i) },
  'password change': { ask: (i) => send('put', '/api/auth/change-password', { currentPassword: OWN, newPassword: NEXT }, journey.tokenFor(uuid(i), 'client')) },
  'reset by code': { ask: (i) => send('post', '/api/auth/reset-password', { email: email(i), otp: '123456', newPassword: NEXT }) },
  'reset by link': { ask: (i) => send('post', '/api/auth/reset-password', { token: LINKS[i - 1], newPassword: NEXT }) },
  'notes password, by the login password': { therapist: true, ask: (i) => send('post', '/api/psychologists/private-notes/reset', { loginPassword: OWN, newPassword: NEXT }, journey.tokenFor(uuid(i), 'psychologist')) },
  'staff: new password for a client': { ask: (i) => send('post', `/api/admin/users/${uuid(i)}/new-password`, {}, journey.tokenFor(ADMIN, 'admin')) },
  'staff: new password for a therapist': { therapist: true, ask: (i) => send('post', `/api/admin/psychologists/${uuid(i)}/new-password`, {}, journey.tokenFor(ADMIN, 'admin')) },
  'staff: email and password of a client': { ask: (i) => send('put', `/api/admin/users/${uuid(i)}`, { email: `moved${i}@e2e.test`, password: NEXT }, journey.tokenFor(ADMIN, 'admin')) },
  'staff: email and password of a therapist': { therapist: true, ask: (i) => send('put', `/api/admin/psychologists/${uuid(i)}`, { email: `moved${i}@e2e.test`, password: NEXT }, journey.tokenFor(ADMIN, 'admin')) },
};
const usable = () => fake.reset({
  ...Object.fromEntries(['users', 'psychologists', 'clients'].map((t) => [t, fake.rows(t)])),
  email_verifications: [1, 2].map((i) => code(email(i))), password_links: LINKS.map((t, i) => link(t, i + 1)),
});
const stateOf = (i) => ({
  row: { ...row(i) }, code: fake.rows('email_verifications').find((r) => r.email === email(i)), counted: counted(),
  link: fake.rows('password_links').find((r) => r.account_id === uuid(i)), ended: fake.rows('revoked_users').filter((r) => r.user_id === uuid(i)).length,
});

describe('one free place, two people at the same moment', () => {
  test.each(Object.entries(ASK))('%s: one is served, the other loses nothing and is served a moment later', async (_, { ask, therapist }) => {
    usable();
    const both = therapist ? [101, 102] : [1, 2];
    const before = JSON.parse(JSON.stringify(Object.fromEntries(both.map((i) => [i, stateOf(i)]))));
    const taken = fill();
    expect(taken).toHaveLength(PLACES);
    taken.pop().give();
    mockCost.PASSWORD_COST = 12; // as in production, 0.3 s: the second one asks while the first is being served
    slowly();
    const out = await Promise.all(both.map((i) => ask(i)));
    expect(out.map((r) => r.status).sort()).toEqual([200, 503]);
    const later = both[out.findIndex((r) => r.status === 503)];
    await settle();
    expect(JSON.parse(JSON.stringify(stateOf(later)))).toEqual({ ...before[later], counted: 0 });
    free(taken);
    expect((await ask(later)).status).toBe(200);
  });
});

describe('the place is given back', () => {
  const wrong = {
    'a wrong password': [401, () => login(1, 'Not-The-Words-13!')],
    'an email without an account': [401, () => login(777)],
    'a wrong code': [400, () => send('post', '/api/auth/reset-password', { email: email(1), otp: '000000', newPassword: NEXT })],
    'a wrong password at a change': [400, () => send('put', '/api/auth/change-password', { currentPassword: 'Not-The-Words-13!', newPassword: NEXT }, journey.tokenFor(uuid(1), 'client'))],
    'an email that is taken': [400, () => send('put', `/api/admin/users/${uuid(1)}`, { email: email(2), password: NEXT }, journey.tokenFor(ADMIN, 'admin'))],
  };
  test.each(Object.entries(wrong))('after %s', async (_, [status, ask]) => {
    expect((await ask()).status).toBe(status);
    await settle();
    const taken = fill();
    free(taken);
    expect(taken).toHaveLength(PLACES);
  });

  test('after a try that the limit refuses, without any work', async () => {
    for (let i = 0; i < 6; i += 1) await login(1, 'Not-The-Words-13!'); // eslint-disable-line no-await-in-loop
    const work = jest.spyOn(passwordHash, 'check');
    expect((await login(1)).status).toBe(429);
    expect(work).not.toHaveBeenCalled();
    await settle();
    const taken = fill();
    free(taken);
    expect(taken).toHaveLength(PLACES);
  });
});

/** The place ran out (15 seconds without work: a very slow database), and the line is full by then. */
test.each([
  ['code', 'use_reset_code', () => ASK['reset by code'].ask(1)],
  ['link', null, () => ASK['reset by link'].ask(1)],
])('a place that ran out after the %s was looked at: 503, and it still works', async (_, name, ask) => {
  usable();
  let taken = [];
  const timers = jest.spyOn(global, 'setTimeout');
  const { rpc, from } = supabaseAdmin;
  const runOut = () => {
    if (taken.length) return;
    const ends = timers.mock.calls.filter(([, ms]) => ms === 15000);
    expect(ends).toHaveLength(1);
    ends[0][0](); // the 15 seconds are over
    taken = fill();
  };
  if (name) jest.spyOn(supabaseAdmin, 'rpc').mockImplementation(async (fn, ...a) => { const out = await rpc.call(supabaseAdmin, fn, ...a); if (fn === name) runOut(); return out; });
  else jest.spyOn(supabaseAdmin, 'from').mockImplementation((t) => { if (t === 'psychologists' && timers.mock.calls.some(([, ms]) => ms === 15000)) runOut(); return from.call(supabaseAdmin, t); });
  const res = await ask();
  expect([res.status, res.body.code]).toEqual([503, 'PASSWORDS_BUSY']);
  expect(taken).toHaveLength(PLACES);
  jest.restoreAllMocks();
  free(taken);
  expect(row(1).password_hash).toBe(HASH);
  expect((await ask()).status).toBe(200);
  expect((await login(1, NEXT)).status).toBe(200);
});
