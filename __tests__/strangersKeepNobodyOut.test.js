/**
 * Story 5.10, R15: whoever signs up, books or leaves a lead with somebody else's email, in any
 * spelling, does not keep that person out: their password still opens their own account, and "Forgot
 * password" still is about it. Made-up people; Gmail allows no underscore, so these are nobody's.
 * The database is the in-memory fake: one login per email at the same moment is proven on Postgres
 * (deploy/local-aws/passwordsFlow.js, newLogins).
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
jest.mock('../utils/passwordCost', () => ({ PASSWORD_COST: 4 }));
jest.mock('../utils/auditLogger', () => ({ logAction: async () => {}, logRequest: async () => {} }));
const mockSendEmail = jest.fn(async () => true);
jest.mock('../utils/emailService', () => ({ sendEmail: (...a) => mockSendEmail(...a), sendNewUserRegistrationNotification: async () => true }));
jest.mock('../utils/leads', () => require('./support/fakeSupabase.cjs').stubModule());
jest.mock('../analytics/analytics.service', () => require('./support/fakeSupabase.cjs').stubModule());

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const journey = require('./support/journeyApp.cjs');
const fake = require('./support/fakeSupabase.cjs');

journey.setTestEnv();
process.env.KNOWN_PASSWORD_RULES = '["example:{email}"]';
const { supabaseAdmin } = require('../config/supabase');
const { globalCache } = require('../utils/cache');
const passwords = require('../services/accountPasswords');

const app = journey.buildApp({
  '/api/auth': require('../routes/auth'),
  '/api/admin': require('../routes/admin'),
  '/api/leads': require('../routes/leads'),
  '/api/phone-verification': require('../routes/phoneVerification'),
});

const OWN = 'My-Own-Words-42!';
const THEIRS = 'A-Strangers-Own-9?';
const uuid = (n) => `0e515000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
const HASH = bcrypt.hashSync(OWN, 4);
const OLD = '2025-01-01T00:00:00.000Z';
const OWNERS = {
  client: { table: 'users', row: { role: 'client' } },
  therapist: { table: 'psychologists', row: { first_name: 'Test', last_name: 'T' } },
  superadmin: { table: 'users', row: { role: 'superadmin' } },
  'old client': { table: 'clients', row: { user_id: null, first_name: 'Test' } },
};
const STAFF = uuid(90);
const LEAD = uuid(91);
let n = 0;
const send = (method, url, body, token) => {
  n += 1;
  const r = request(app)[method](url).set('X-Forwarded-For', `198.51.${100 + (n >> 8)}.${n & 255}`);
  if (token) r.set('Authorization', `Bearer ${token}`);
  return r.send(body);
};
const phoneToken = () => jwt.sign({ phone: `+9198100${String(n).padStart(5, '0')}`, purpose: 'phone_verified' },
  crypto.createHash('sha256').update(`${process.env.JWT_SECRET}:phone-verification`).digest('hex'), { expiresIn: '1h' });

const WAYS = {
  'sign-up': (email) => send('post', '/api/auth/register/client', { email, password: THEIRS, first_name: 'S', phone_number: '+919800000072' }),
  booking: (email) => send('post', '/api/phone-verification/create-account', { phoneToken: phoneToken(), name: 'Some Stranger', email, age: 30 }),
  'manual booking': (email) => send('post', '/api/admin/users', { email, password: THEIRS, first_name: 'S', last_name: 'S' }, journey.tokenFor(STAFF, 'admin')),
  lead: (email) => {
    fake.reset({ ...tables(), leads: [{ id: LEAD, name: 'S', email, phone: '+919800000071', stage: 'contacted', updated_at: '2026-12-01T00:00:00.000Z', client_id: null, meta: {} }] });
    return send('post', `/api/leads/${LEAD}/convert`, {}, journey.tokenFor(STAFF, 'admin'));
  },
};
const TABLES = ['users', 'psychologists', 'clients', 'leads', 'revoked_users', 'email_verifications', 'password_links', 'password_reset_sent', 'sign_in_limits'];
const tables = () => Object.fromEntries(TABLES.map((t) => [t, fake.rows(t)]));
const ownerWith = (kind, email, more = {}) => {
  const { table, row } = OWNERS[kind];
  const mine = { id: uuid(1), email, password_hash: HASH, is_active: true, created_at: OLD, ...row };
  const all = { users: [{ id: STAFF, email: 'staff@e2e.test', role: 'admin', is_active: true, created_at: OLD }], psychologists: [], clients: [] };
  all[table].push(mine);
  Object.entries(more).forEach(([t, rows]) => all[t].unshift(...rows));
  fake.reset(all);
};
const login = (email, password) => send('post', '/api/auth/login', { email, password });
const settle = () => new Promise((r) => { setTimeout(r, 40); });

beforeEach(() => { globalCache.clear(); mockSendEmail.mockClear(); });

/** The owner's stored email, what the stranger writes. */
const SPELLINGS = {
  'Gmail without a dot': ['o.wner_a@gmail.com', 'owner_a@gmail.com'],
  'Gmail with a dot': ['owner_e@gmail.com', 'o.wner_e@gmail.com'],
  'Gmail, a dot in the middle': ['ow.ner_f@gmail.com', 'owner_f@gmail.com'],
  'capitals in the stored one': ['Owner_B@e2e.test', 'owner_b@e2e.test'],
  'Gmail dots and capitals': ['O.wner_c@gmail.com', 'owner_c@gmail.com'],
  'the same': ['owner_d@e2e.test', 'owner_d@e2e.test'],
};
const CASES = Object.keys(OWNERS).flatMap((kind) => Object.keys(WAYS).map((way) => [kind, way]));

describe.each(CASES)('%s, a stranger comes by %s', (kind, way) => {
  test.each(Object.entries(SPELLINGS))('%s: the owner gets in, and the reset is for the owner\'s account', async (_, [stored, written]) => {
    ownerWith(kind, stored);
    // What opened the account before the stranger came (koott-b does not look for a dot in the middle).
    const typedToday = [];
    for (const typed of new Set([stored, stored.toLowerCase(), stored.toUpperCase(), written])) if (await passwords.findSignInAccount(typed)) typedToday.push(typed); // eslint-disable-line no-await-in-loop
    expect(typedToday).toContain(stored);
    const came = await WAYS[way](written);
    expect(came.status).toBeLessThan(500);
    expect(came.status).not.toBe(429);
    for (const typed of typedToday) {
      const res = await login(typed, OWN); // eslint-disable-line no-await-in-loop
      expect([typed, res.status, res.body.data?.user?.id]).toEqual([typed, 200, uuid(1)]);
      expect((await passwords.findSignInAccount(typed)).row.id).toBe(uuid(1)); // eslint-disable-line no-await-in-loop
    }
    expect((await login(written, THEIRS)).status).toBe(401);
    await send('post', '/api/auth/forgot-password', { email: typedToday.at(-1) });
    await settle();
    expect(fake.rows('password_reset_sent').map((r) => r.account)).toEqual([`${OWNERS[kind].table}:${uuid(1)}`]);
  });
});

test('an old client row counts as a sign-in only with a password and without a login of its own', async () => {
  const email = 'owner_o@e2e.test';
  const only = async (more) => { fake.reset({ users: [], psychologists: [], clients: [{ id: uuid(1), email, first_name: 'Test', user_id: null, password_hash: HASH, created_at: OLD, ...more }] }); return passwords.findSignInAccount(email); };
  expect((await only()).row.id).toBe(uuid(1));
  expect(await only({ password_hash: null })).toBeNull();
  expect(await only({ user_id: uuid(2) })).toBeNull();
  expect((await login(email, OWN)).status).toBe(401);
});

describe('a stranger with a client login under a therapist\'s email', () => {
  test.each(['sign-up', 'booking', 'lead'])('by %s: made as before, and it opens nothing of the therapist\'s', async (way) => {
    ownerWith('therapist', 'owner_t@e2e.test');
    expect((await WAYS[way]('owner_t@e2e.test')).status).toBeLessThan(300);
    expect(fake.rows('users').filter((u) => u.email === 'owner_t@e2e.test')).toHaveLength(1);
    expect((await login('owner_t@e2e.test', THEIRS)).status).toBe(401);
    expect((await login('owner_t@e2e.test', OWN)).body.data.user.id).toBe(uuid(1));
  });

  // Story 5.3: staff who add a client are told that the email is in use; nothing is made.
  test('by manual booking: refused, and nothing is made', async () => {
    ownerWith('therapist', 'owner_t@e2e.test');
    const res = await WAYS['manual booking']('owner_t@e2e.test');
    expect([res.status, res.body.code, res.body.existing_clients]).toEqual([409, 'CLIENT_EXISTS', []]);
    expect(fake.rows('users').filter((u) => u.email === 'owner_t@e2e.test')).toEqual([]);
    expect((await login('owner_t@e2e.test', OWN)).body.data.user.id).toBe(uuid(1));
  });

  test('a password change there asks for the therapist\'s own password, so it changes nothing', async () => {
    ownerWith('therapist', 'owner_t@e2e.test');
    await WAYS['sign-up']('owner_t@e2e.test');
    const theirs = fake.rows('users').find((u) => u.email === 'owner_t@e2e.test');
    await send('post', '/api/auth/forgot-password', { email: 'owner_t@e2e.test' });
    await settle();
    const res = await send('put', '/api/auth/change-password', { currentPassword: THEIRS, newPassword: 'Another-Of-Theirs-8?' }, journey.tokenFor(theirs.id, 'client'));
    expect([res.status, res.body.message]).toEqual([400, 'Current password is incorrect']);
    expect((await login('owner_t@e2e.test', OWN)).body.data?.user?.id).toBe(uuid(1));
    expect(fake.rows('revoked_users').map((r) => r.user_id)).toEqual([]);
    expect(fake.rows('email_verifications')).toHaveLength(1);
  });
});

/** R17: signs that a search reads as "anything" find nobody else, and give no tries of their own. */
describe('signs in a typed email', () => {
  const guesses = ['person_a@e2e.test', 'person%@e2e.test', 'person*@e2e.test', 'person-*@e2e.test', '*', '%', '*@e2e.test', 'person\\-a@e2e.test', '_erson-a@e2e.test'];

  test.each(Object.keys(OWNERS))('%s: none of them finds the account, by sign-in, "Forgot password" or a reset', async (kind) => {
    ownerWith(kind, 'person-a@e2e.test');
    await send('post', '/api/auth/forgot-password', { email: 'person-a@e2e.test' });
    await settle();
    for (const typed of guesses) {
      expect([typed, await passwords.findSignInAccount(typed)]).toEqual([typed, null]); // eslint-disable-line no-await-in-loop
      expect([400, 401]).toContain((await login(typed, OWN)).status); // eslint-disable-line no-await-in-loop
      await send('post', '/api/auth/forgot-password', { email: typed }); // eslint-disable-line no-await-in-loop
      expect((await send('post', '/api/auth/reset-password', { email: typed, otp: '000000', newPassword: THEIRS })).status).toBe(400); // eslint-disable-line no-await-in-loop
    }
    await settle();
    expect(fake.rows('password_reset_sent')).toHaveLength(1);
    expect(fake.rows('email_verifications').map((r) => r.attempts)).toEqual([0]);
    expect((await login('PERSON-A@e2e.test', OWN)).body.data?.user?.id).toBe(uuid(1));
  });

  test('somebody whose own email has such a sign gets in, beside 30 people it would match', async () => {
    const more = Array.from({ length: 30 }, (_, i) => ({ id: uuid(20 + i), email: `odd${i}name@e2e.test`, role: 'client', password_hash: HASH, is_active: true }));
    for (const own of ['odd*name@e2e.test', 'odd%name@e2e.test', 'odd_name@e2e.test']) {
      ownerWith('client', own, { users: more });
      expect((await passwords.findSignInAccount(own.toUpperCase())).row.id).toBe(uuid(1)); // eslint-disable-line no-await-in-loop
    }
  });

  test.each([
    ['capitals', 'person-b@e2e.test', ['Person-b@e2e.test', 'PERSON-B@e2e.test', 'person-b@E2E.test', 'person-b@e2e.TEST', 'person-B@e2e.test']],
    ['Gmail dots', 'person_b@gmail.com', ['p.erson_b@gmail.com', 'person_.b@gmail.com', 'P.erson_b@gmail.com', 'person_b@GMAIL.com', 'per.son_b@gmail.com']],
  ])('%s: five spellings are five tries of one count', async (_, stored, spellings) => {
    ownerWith('client', stored);
    for (const typed of spellings) expect((await login(typed, THEIRS)).status).toBe(401); // eslint-disable-line no-await-in-loop
    for (const typed of [stored, ...spellings]) expect([typed, (await login(typed, OWN)).status]).toEqual([typed, 429]); // eslint-disable-line no-await-in-loop
  });
});

/** Two accounts from before this rule: the owner's and a later one in another spelling. */
describe('two accounts that are there already', () => {
  const later = { id: uuid(2), password_hash: bcrypt.hashSync(THEIRS, 4), is_active: true, created_at: '2026-01-01T00:00:00.000Z' };
  const both = (kind, email, otherKind, otherEmail) => {
    ownerWith(kind, email, { [OWNERS[otherKind].table]: [{ ...later, ...OWNERS[otherKind].row, email: otherEmail }] });
  };
  const pairs = Object.keys(OWNERS).flatMap((a) => Object.keys(OWNERS).map((b) => [a, b]));

  test.each(pairs)('%s beside a later %s with other Gmail dots: each opens with its own email', async (kind, other) => {
    both(kind, 'o.wner_g@gmail.com', other, 'owner_g@gmail.com');
    expect((await login('o.wner_g@gmail.com', OWN)).body.data?.user?.id).toBe(uuid(1));
    expect((await login('O.Wner_g@gmail.com', OWN)).body.data?.user?.id).toBe(uuid(1));
    const second = await login('owner_g@gmail.com', THEIRS);
    expect([second.status, second.body.message, second.body.data?.user?.id]).toEqual([200, 'Login successful', uuid(2)]);
    await send('post', '/api/auth/forgot-password', { email: 'o.wner_g@gmail.com' });
    await settle();
    expect(fake.rows('password_reset_sent').map((r) => r.account)).toEqual([`${OWNERS[kind].table}:${uuid(1)}`]);
  });

  test.each(['client', 'superadmin'])('%s beside a later login in other capitals: the first one opens, the later one gets the usual 401', async (kind) => {
    both(kind, 'Owner_h@e2e.test', 'client', 'owner_h@e2e.test');
    expect((await login('owner_h@e2e.test', OWN)).body.data?.user?.id).toBe(uuid(1));
    const refused = await login('owner_h@e2e.test', THEIRS);
    fake.reset({ users: [] });
    const nobody = await login('nobody_h@e2e.test', THEIRS);
    expect([refused.status, refused.body]).toEqual([401, nobody.body]);
  });

  test('no account, one or two: the database is asked the same questions', async () => {
    const asked = async (fill) => {
      fill();
      const spy = jest.spyOn(supabaseAdmin, 'from');
      await passwords.findSignInAccount('owner_k@gmail.com');
      const seen = spy.mock.calls.map(([t]) => t);
      spy.mockRestore();
      return seen;
    };
    const none = await asked(() => fake.reset({}));
    expect(none.length).toBeGreaterThan(3);
    for (const kind of Object.keys(OWNERS)) {
      expect(await asked(() => ownerWith(kind, 'owner_k@gmail.com'))).toEqual(none); // eslint-disable-line no-await-in-loop
      expect(await asked(() => both(kind, 'owner_k@gmail.com', 'therapist', 'o.wner_k@gmail.com'))).toEqual(none); // eslint-disable-line no-await-in-loop
    }
  });
});
