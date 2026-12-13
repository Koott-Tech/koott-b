/**
 * Story 10.3, requirement 5 (E10; epic Decision 2026-12-11, the 13.4 finding): the request's
 * signed-in user (`req.user`, built by middleware/auth.js) never carries `password_hash`.
 *
 * Before, the users lookup listed `password_hash` among its columns and the login seeded the
 * 60 s signed-in cache with the whole users row, so every staff route (and every client
 * route) held the bcrypt hash on req.user.
 *
 *   - a signed-in admin, every other users-table staff role and a client: no password_hash,
 *     whether req.user comes from the database lookup or from the cache the login fills;
 *   - PUT /api/auth/change-password still checks the current password (it reads the hash
 *     itself): a wrong one is 400, the right one 200.
 *
 * Supabase is the in-memory fake (it returns whole rows, like select('*')); no network.
 * This file was committed failing, before the fix.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/auditLogger', () => stub());
jest.mock('../utils/emailService', () => stub());

const request = require('supertest');
const bcrypt = require('bcryptjs');
const journey = require('./support/journeyApp.cjs');
const fake = require('./support/fakeSupabase.cjs');

journey.setTestEnv();

const { globalCache } = require('../utils/cache');
const auth = require('../middleware/auth');

const PASSWORD = 'Old-Secret-Pass-1';
const HASH = bcrypt.hashSync(PASSWORD, 4);
const ID = '0e2e0000-0000-4000-8000-0000000000b1';
const CLIENT_ROW = '0e2e0000-0000-4000-8000-0000000000b2';
const EMAIL = 'staff-hash@e2e.test';

function seed(role) {
  const tables = { users: [{ id: ID, email: EMAIL, role, password_hash: HASH, is_active: true, name: 'Test Person' }] };
  if (role === 'client') tables.clients = [{ id: CLIENT_ROW, user_id: ID, first_name: 'Test', last_name: 'Person', email: EMAIL }];
  fake.reset(tables);
}

async function reqUserFor(token) {
  const req = { headers: { authorization: `Bearer ${token}` }, method: 'GET', path: '/x', url: '/x' };
  const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
  let passed = false;
  await auth.authenticateToken(req, res, (...a) => { passed = a.length === 0; });
  return { passed, user: req.user, res };
}

beforeEach(() => globalCache.clear());

describe('req.user carries no password hash', () => {
  test.each(['admin', 'superadmin', 'finance', 'hr', 'operations', 'marketing', 'staff', 'client'])(
    '%s, from the database lookup',
    async (role) => {
      seed(role);
      const { passed, user } = await reqUserFor(journey.tokenFor(ID, role));
      expect(passed).toBe(true);
      expect(user).toMatchObject({ id: ID, email: EMAIL, role });
      expect(user).not.toHaveProperty('password_hash');
    },
  );

  test('admin, from the signed-in cache the login fills', async () => {
    seed('admin');
    const token = journey.tokenFor(ID, 'admin');
    // What the email login passes: the users row it read, hash included.
    auth.rememberSignedIn(token, { id: ID, email: EMAIL, role: 'admin', password_hash: HASH, name: 'Test Person' });
    const { passed, user } = await reqUserFor(token);
    expect(passed).toBe(true);
    expect(user).toMatchObject({ id: ID, role: 'admin' });
    expect(user).not.toHaveProperty('password_hash');
  });

  test('admin, through a real login and the next request', async () => {
    seed('admin');
    const app = journey.buildApp({ '/api/auth': require('../routes/auth') });
    const res = await request(app).post('/api/auth/login').set('X-Forwarded-For', '198.51.100.31').send({ email: EMAIL, password: PASSWORD });
    expect(res.status).toBe(200);
    const { passed, user } = await reqUserFor(journey.sessionFrom(res));
    expect(passed).toBe(true);
    expect(user).not.toHaveProperty('password_hash');
  });
});

describe('PUT /api/auth/change-password still checks the current password', () => {
  const app = journey.buildApp({ '/api/auth': require('../routes/auth') });
  const change = (token, currentPassword) => request(app).put('/api/auth/change-password')
    .set('Authorization', `Bearer ${token}`)
    .send({ currentPassword, newPassword: 'New-Secret-Pass-2!' });

  test('a wrong current password is 400 and nothing changes', async () => {
    seed('admin');
    const res = await change(journey.tokenFor(ID, 'admin'), 'not-the-password');
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Current password is incorrect');
    expect(fake.rows('users')[0].password_hash).toBe(HASH);
  });

  // The change stores the new password through utils/helpers.hashPassword at the production
  // cost 12 (bcryptjs, pure JS): fine idle, but it can pass Jest's 5 s default under a loaded coverage
  // run (npm run test:money). 30 s, as the suite's other slow tests; nothing checked is weakened.
  test('the right current password changes it', async () => {
    seed('admin');
    const res = await change(journey.tokenFor(ID, 'admin'), PASSWORD);
    expect(res.status).toBe(200);
    expect(fake.rows('users')[0].password_hash).not.toBe(HASH);
  }, 30_000);
});
