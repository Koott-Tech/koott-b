/**
 * DELETE /api/admin/users/:userId for a client. The login goes last, after the client's rows:
 *   - no client record: it once answered 500 (utils/processLogger never existed); now it warns
 *     and goes on with the user id, the client id of the old system;
 *   - the record could not be read, or this user has two: 500 and nothing is deleted. Taken for
 *     "no record", the login would go while payments and sessions stay behind with no client;
 *   - a record with this id that belongs to another user stays, with that client's rows;
 *   - a staff role with a client record too: 409 and nothing is deleted, here and in DELETE
 *     /api/superadmin/users/:userId. The record would go with the login while the sessions and
 *     payments stay with no client;
 *   - a superadmin: 403, whoever asks;
 *   - a staff table that could not be emptied: 500, and the login stays, so it can be tried again.
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
jest.mock('razorpay', () => jest.fn(() => ({ orders: { create: jest.fn() }, payments: { fetch: jest.fn() } })));

const journey = require('./support/journeyApp.cjs');

journey.setTestEnv();

const fake = require('./support/fakeSupabase.cjs');
const logger = require('../utils/logger');

const quiet = ['log', 'error'].map((m) => jest.spyOn(console, m).mockImplementation(() => {}));
const { deleteUser } = require('../controllers/adminController');
const superadmin = require('../controllers/superadminController');
afterAll(() => quiet.forEach((q) => q.mockRestore()));

const ADMIN = '0e2e1215-0000-4000-8000-0000000000a1';
const USER = '0e2e1215-0000-4000-8000-0000000000a2';
const OTHER = '0e2e1215-0000-4000-8000-0000000000a3';

async function remove(clients, fail = () => {}, { role = 'client', by = 'admin', handler = deleteUser } = {}) {
  fake.reset({
    users: [{ id: ADMIN, role: by }, { id: USER, role }, { id: OTHER, role: 'client' }],
    clients: [{ id: 'client-other', user_id: OTHER }, ...clients],
    payments: [{ id: 'p-user', client_id: USER }, { id: 'p-client', client_id: 'client-1' }, { id: 'p-other', client_id: 'client-other' }],
    team_members: [{ id: 't-user', person_type: 'user', person_id: USER }],
  });
  fail();
  const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
  const cap = logger.capture();
  try {
    await handler({ params: { userId: USER }, user: { id: ADMIN, role: by }, headers: {} }, res);
  } finally {
    cap.restore();
  }
  return { res, warned: cap.lines.filter((l) => l.event === 'user.delete.no-client-record') };
}
const ids = (table) => fake.rows(table).map((r) => r.id).sort();
const all = () => ['users', 'clients', 'payments', 'team_members'].map((t) => [t, ids(t)]);
const EVERYTHING = [
  ['users', [ADMIN, USER, OTHER]],
  ['clients', ['client-other']],
  ['payments', ['p-client', 'p-other', 'p-user']],
  ['team_members', ['t-user']],
];

it('no client record: warns once, deletes the user and rows kept under the user id, no one else', async () => {
  const { res, warned } = await remove([]);
  expect(res.statusCode).toBe(200);
  expect(warned).toHaveLength(1);
  expect(warned[0]).toMatchObject({ level: 'warn', userId: USER, othersRecord: false });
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

it('an old record with the user\'s own id and no user_id goes too', async () => {
  const { res } = await remove([{ id: USER, user_id: null }]);
  expect(res.statusCode).toBe(200);
  expect(ids('clients')).toEqual(['client-other']);
  expect(ids('payments')).toEqual(['p-client', 'p-other']);
});

it.each([
  ['the client record could not be read', [], () => fake.failNext('clients', 'select', { code: '57014', message: 'canceling statement due to statement timeout' })],
  ['two client records for this user', [{ id: 'client-1', user_id: USER }, { id: 'client-2', user_id: USER }], () => {}],
])('%s: 500, and nothing is deleted', async (_, clients, fail) => {
  const { res, warned } = await remove(clients, fail);
  expect(res.statusCode).toBe(500);
  expect(res.body.success).toBe(false);
  expect(warned).toEqual([]);
  expect(all()).toEqual(EVERYTHING.map(([t, rows]) => [t, t === 'clients' ? [...clients.map((c) => c.id), ...rows].sort() : rows]));
});

it('the second look, for an old record, could not be made: 500, and nothing is deleted', async () => {
  const db = require('../config/supabase').supabaseAdmin;
  const { from } = db;
  let reads = 0;
  db.from = (table) => {
    if (table === 'clients') reads += 1;
    if (table === 'clients' && reads === 2) fake.failNext('clients', 'select', { message: 'timeout' });
    return from(table);
  };
  const { res } = await remove([]).finally(() => { db.from = from; });
  expect(reads).toBe(2);
  expect(res.statusCode).toBe(500);
  expect(all()).toEqual(EVERYTHING);
});

it('a record with this user\'s id that belongs to another user stays, with its rows', async () => {
  const { res, warned } = await remove([{ id: USER, user_id: OTHER }]);
  expect(res.statusCode).toBe(200);
  expect(warned[0]).toMatchObject({ othersRecord: true });
  expect(ids('users')).toEqual([ADMIN, OTHER]);
  expect(ids('clients')).toEqual([USER, 'client-other'].sort());
  expect(ids('payments')).toEqual(['p-client', 'p-other', 'p-user']);
});

it.each(['team_members', 'staff_profiles', 'task_notifications'])('%s could not be emptied: 500, and the login stays', async (table) => {
  const { res } = await remove([], () => fake.failNext(table, 'delete', { message: 'timeout' }));
  expect(res.statusCode).toBe(500);
  expect(ids('users')).toEqual([ADMIN, USER, OTHER]);
});

const ROUTES = [['admin', { by: 'admin', handler: deleteUser }], ['superadmin', { by: 'superadmin', handler: superadmin.deleteUser }]];
const STAFF = ['finance', 'admin', 'psychologist', 'hr', 'marketing'];

describe.each(ROUTES)('a login with a staff role, deleted through the %s route', (_, how) => {
  it.each(STAFF)('%s with a client record: 409, and nothing is deleted', async (role) => {
    const { res } = await remove([{ id: 'client-1', user_id: USER }], undefined, { ...how, role });
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ success: false, code: 'HAS_CLIENT_RECORD' });
    expect(res.body.message).toBe('Nothing was deleted. This person has a staff role and also a client record, which may hold sessions and payments. Decide what happens to those first.');
    expect(all()).toEqual(EVERYTHING.map(([t, rows]) => [t, t === 'clients' ? ['client-1', ...rows] : rows]));
  });

  it.each([
    ['an old record with the user\'s own id', [{ id: USER, user_id: null }]],
    ['two records', [{ id: 'client-1', user_id: USER }, { id: 'client-2', user_id: USER }]],
  ])('%s counts too', async (__, clients) => {
    const { res } = await remove(clients, undefined, { ...how, role: 'finance' });
    expect(res.statusCode).toBe(409);
    expect(ids('users')).toEqual([ADMIN, USER, OTHER]);
    expect(ids('clients')).toHaveLength(clients.length + 1);
  });

  it('the client record could not be read: 500, and nothing is deleted', async () => {
    const { res } = await remove([], () => fake.failNext('clients', 'select', { message: 'timeout' }), { ...how, role: 'finance' });
    expect(res.statusCode).toBe(500);
    expect(all()).toEqual(EVERYTHING);
  });

  it.each([['no client record', []], ['another user\'s record with this id', [{ id: USER, user_id: OTHER }]]])('%s: the login goes, no client row does', async (__, clients) => {
    const { res } = await remove(clients, undefined, { ...how, role: 'finance' });
    expect(res.statusCode).toBe(200);
    expect(ids('users')).toEqual([ADMIN, OTHER]);
    expect(ids('clients')).toHaveLength(clients.length + 1);
    expect(ids('payments')).toEqual(['p-client', 'p-other', 'p-user']);
  });

  it('a superadmin: 403, and nothing is deleted', async () => {
    const { res } = await remove([{ id: 'client-1', user_id: USER }], undefined, { ...how, role: 'superadmin' });
    expect(res.statusCode).toBe(403);
    expect(res.body.message).toBe('Cannot delete superadmin user');
    expect(ids('users')).toEqual([ADMIN, USER, OTHER]);
    expect(ids('clients')).toEqual(['client-1', 'client-other']);
  });
});

it('a superadmin asking through the admin route cannot delete a superadmin either', async () => {
  const { res } = await remove([], undefined, { role: 'superadmin', by: 'superadmin' });
  expect(res.statusCode).toBe(403);
  expect(ids('users')).toEqual([ADMIN, USER, OTHER]);
});
