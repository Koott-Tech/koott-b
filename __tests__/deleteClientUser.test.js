/**
 * DELETE /api/admin/users/:userId for a client user with no client record. The code that warns
 * about it required utils/processLogger, which never existed, so the request answered 500 and
 * nothing was deleted. It now warns through utils/logger and goes on with the user id, as written.
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
jest.mock('razorpay', () => jest.fn(() => ({ orders: { create: jest.fn() }, payments: { fetch: jest.fn() } })));

const journey = require('./support/journeyApp.cjs');

journey.setTestEnv();

const fake = require('./support/fakeSupabase.cjs');
const logger = require('../utils/logger');

const quiet = jest.spyOn(console, 'log').mockImplementation(() => {});
const { deleteUser } = require('../controllers/adminController');
afterAll(() => quiet.mockRestore());

const ADMIN = '0e2e1215-0000-4000-8000-0000000000a1';
const USER = '0e2e1215-0000-4000-8000-0000000000a2';
const OTHER = '0e2e1215-0000-4000-8000-0000000000a3';

async function remove(clients) {
  fake.reset({
    users: [{ id: ADMIN, role: 'admin' }, { id: USER, role: 'client' }, { id: OTHER, role: 'client' }],
    clients: [{ id: 'client-other', user_id: OTHER }, ...clients],
    payments: [{ id: 'p-user', client_id: USER }, { id: 'p-client', client_id: 'client-1' }, { id: 'p-other', client_id: 'client-other' }],
  });
  const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
  const cap = logger.capture();
  try {
    await deleteUser({ params: { userId: USER }, user: { id: ADMIN, role: 'admin' } }, res);
  } finally {
    cap.restore();
  }
  return { res, warned: cap.lines.filter((l) => l.event === 'user.delete.no-client-record') };
}
const ids = (table) => fake.rows(table).map((r) => r.id).sort();

it('no client record: warns once, deletes the user and rows kept under the user id, no one else', async () => {
  const { res, warned } = await remove([]);
  expect(res.statusCode).toBe(200);
  expect(warned).toHaveLength(1);
  expect(warned[0]).toMatchObject({ level: 'warn', userId: USER });
  expect(ids('users')).toEqual([ADMIN, OTHER]);
  expect(ids('payments')).toEqual(['p-client', 'p-other']);
  expect(ids('clients')).toEqual(['client-other']);
});

it('with a client record: no warning, and the rows under the client id go', async () => {
  const { res, warned } = await remove([{ id: 'client-1', user_id: USER }]);
  expect(res.statusCode).toBe(200);
  expect(warned).toEqual([]);
  expect(ids('payments')).toEqual(['p-other', 'p-user']);
  expect(ids('clients')).toEqual(['client-other']);
});
