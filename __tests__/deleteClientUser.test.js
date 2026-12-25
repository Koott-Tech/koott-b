/**
 * DELETE /api/admin/users/:userId and /api/superadmin/users/:userId, for a client and for staff
 * (story 5.8). A client is deleted by the database in one step (erase_client, 0080; proved in
 * deploy/local-aws/deleteClientProof.js). Here: what it is asked, and what the staff member hears.
 *   - no client record: a warning, and the step is asked without one;
 *   - the record could not be read, or this user has two: 500 and nothing is asked;
 *   - refused: 409 with every reason in words, and nothing else is written;
 *   - a staff role with a client record too: 409 and nothing is deleted. The record would go with the
 *     login while the sessions and payments stay with no client;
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

const db = require('../config/supabase').supabaseAdmin;
const { rpc } = db;
let asked = [];
/** What erase_client answers: a value, or a list of answers one after the other. */
let answers = [];
const DELETED = { data: { ok: true, client_id: 'client-1', record_kept: true, outside: 2, names_left: 3 }, error: null };
beforeAll(() => { db.rpc = async (name, args) => (name === 'erase_client' ? (asked.push(args), answers.length > 1 ? answers.shift() : answers[0]) : rpc(name, args)); });
afterAll(() => { db.rpc = rpc; });
beforeEach(() => { asked = []; answers = [DELETED]; });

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

const NEW = { p_user: USER, p_by: ADMIN, p_nothing_due: [] };

describe.each([['admin', undefined], ['superadmin', { by: 'superadmin', handler: superadmin.deleteUser }]])('a client, through the %s route', (_, how) => {
  it('is deleted by the database, and the answer says what stays', async () => {
    const { res, warned } = await remove([{ id: 'client-1', user_id: USER }], undefined, how);
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ success: true, message: 'The client was deleted. Payments and receipts stay, without the person.', data: { recordKept: true, outside: 2, namesLeft: 3 } });
    expect(asked).toEqual([{ ...NEW, p_client: 'client-1' }]);
    expect(warned).toEqual([]);
    // Only the database deletes: here everything still stands.
    expect(ids('users')).toEqual([ADMIN, USER, OTHER]);
    expect(ids('payments')).toEqual(['p-client', 'p-other', 'p-user']);
  });

  it('the audit entry says who and which account, never the email', async () => {
    await remove([{ id: 'client-1', user_id: USER }], () => { fake.table('users')[1].email = 'somebody@example.test'; }, how);
    await new Promise((r) => { setTimeout(r, 20); });
    const entries = fake.rows('audit_logs').filter((r) => r.action === 'DELETE_USER');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ user_id: ADMIN, resource_id: USER, details: { target_user_role: 'client', client_id: 'client-1' } });
    expect(JSON.stringify(entries)).not.toContain('somebody@');
  });

  it('refused: every reason in words, the first one\'s code', async () => {
    answers = [{ data: { ok: false, reasons: [{ code: 'SESSIONS_LEFT', count: 2 }, { code: 'THERAPIST_NOT_PAID', count: 1 }] }, error: null }];
    const { res } = await remove([{ id: 'client-1', user_id: USER }], undefined, how);
    expect(res.statusCode).toBe(409);
    expect(res.body).toEqual({
      success: false, code: 'SESSIONS_LEFT',
      message: 'Nothing was deleted. 2 paid sessions are left. Hold them or refund them first. The therapist was not yet paid for 1 session of this client. Mark the payout as paid first (Payouts).',
      reasons: [
        { code: 'SESSIONS_LEFT', count: 2, message: '2 paid sessions are left. Hold them or refund them first.' },
        { code: 'THERAPIST_NOT_PAID', count: 1, message: 'The therapist was not yet paid for 1 session of this client. Mark the payout as paid first (Payouts).' },
      ],
    });
    expect(all()).toEqual(EVERYTHING.map(([t, rows]) => [t, t === 'clients' ? ['client-1', ...rows] : rows]));
  });

  it('somebody else deleted the client a moment before: 404', async () => {
    answers = [{ data: { ok: false, reasons: [{ code: 'GONE', count: 1 }] }, error: null }];
    expect((await remove([{ id: 'client-1', user_id: USER }], undefined, how)).res.statusCode).toBe(404);
  });

  it('locked out by a booking in the same moment: asked once more', async () => {
    answers = [{ data: null, error: { code: '40P01', message: 'deadlock detected' } }, DELETED];
    expect((await remove([{ id: 'client-1', user_id: USER }], undefined, how)).res.statusCode).toBe(200);
    expect(asked).toHaveLength(2);
  });

  it.each([[{ code: 'PGRST202', message: 'no function' }], [{ code: '57014', message: 'timeout' }]])('the database could not do it (%o): 500, and nothing goes piece by piece', async (error) => {
    answers = [{ data: null, error }];
    const { res } = await remove([{ id: 'client-1', user_id: USER }], undefined, how);
    expect(res.statusCode).toBe(500);
    expect(res.body.message).not.toContain(error.message);
    expect(all()).toEqual(EVERYTHING.map(([t, rows]) => [t, t === 'clients' ? ['client-1', ...rows] : rows]));
  });
});

it('no client record: warns once, and the database is asked without one', async () => {
  const { res, warned } = await remove([]);
  expect(res.statusCode).toBe(200);
  expect(warned).toHaveLength(1);
  expect(warned[0]).toMatchObject({ level: 'warn', userId: USER, othersRecord: false });
  expect(asked).toEqual([{ ...NEW, p_client: null }]);
});

it('an old record with the user\'s own id and no user_id counts', async () => {
  await remove([{ id: USER, user_id: null }]);
  expect(asked).toEqual([{ ...NEW, p_client: USER }]);
});

it('held sessions whose therapist gets nothing are named to the database, others are not', async () => {
  const held = { client_id: 'client-1', psychologist_id: 'therapist-1', status: 'completed', session_type: 'Individual Session', session_count: 1, scheduled_date: '2026-10-01', created_at: '2026-10-01T09:00:00Z' };
  await remove([{ id: 'client-1', user_id: USER }], () => {
    fake.table('doctor_commissions').push({ id: 'rate', psychologist_id: 'therapist-1', is_active: true, doctor_commission_first_session: 600, doctor_commission_followup: 600 });
    fake.table('sessions').push({ ...held, id: 's-paid-for', price: 1000 }, { ...held, id: 's-typed-0', price: 1000, therapist_commission: 0 }, { ...held, id: 's-cancelled', price: 0, status: 'cancelled' });
    fake.table('commission_history').push({ id: 'h', session_id: 's-typed-0', psychologist_id: 'therapist-1', session_amount: 1000, commission_amount: 1000, payment_status: 'pending', notes: 'MANUAL_COMMISSION_EDIT' });
  });
  expect(asked[0].p_nothing_due).toEqual(['s-typed-0']);
});

it('₹0 because no rate was found is not nothing: the session stands in the way, and staff read what to do', async () => {
  const held = { client_id: 'client-1', psychologist_id: 'therapist-1', status: 'completed', session_type: 'Individual Session', session_count: 1, scheduled_date: '2026-10-01', created_at: '2026-10-01T09:00:00Z' };
  answers = [{ data: { ok: false, reasons: [{ code: 'THERAPIST_NOT_PAID', count: 1 }] }, error: null }];
  const { res } = await remove([{ id: 'client-1', user_id: USER }], () => {
    // A package of three without any rate, and a session that cost nothing.
    fake.table('payments').push({ id: 'pay-3', client_id: 'client-1', amount: 3000, status: 'success' });
    fake.table('sessions').push({ ...held, id: 's-no-rate', session_type: 'package_3', session_count: 3, package_group_id: 'g', package_session_number: 1, price: 3000, payment_id: 'pay-3' }, { ...held, id: 's-free', price: 0 });
  });
  expect(asked[0].p_nothing_due).toEqual(['s-free']);
  expect(res.statusCode).toBe(409);
  expect(res.body.message).toContain('For 1 of them no rate was found: add the rate or set the share on the session first, also when it is ₹0.');
});

it.each([
  ['the client record could not be read', [], () => fake.failNext('clients', 'select', { code: '57014', message: 'canceling statement due to statement timeout' })],
  ['two client records for this user', [{ id: 'client-1', user_id: USER }, { id: 'client-2', user_id: USER }], () => {}],
])('%s: 500, and nothing is deleted', async (_, clients, fail) => {
  const { res, warned } = await remove(clients, fail);
  expect(res.statusCode).toBe(500);
  expect(res.body.success).toBe(false);
  expect(warned).toEqual([]);
  expect(asked).toEqual([]);
  expect(all()).toEqual(EVERYTHING.map(([t, rows]) => [t, t === 'clients' ? [...clients.map((c) => c.id), ...rows].sort() : rows]));
});

it('the second look, for an old record, could not be made: 500, and nothing is deleted', async () => {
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

it('a record with this user\'s id that belongs to another user is not named to the database', async () => {
  const { warned } = await remove([{ id: USER, user_id: OTHER }]);
  expect(warned[0]).toMatchObject({ othersRecord: true });
  expect(asked).toEqual([{ ...NEW, p_client: null }]);
});

it.each(['team_members', 'staff_profiles', 'task_notifications'])('%s could not be emptied: 500, and the login stays', async (table) => {
  const { res } = await remove([], () => fake.failNext(table, 'delete', { message: 'timeout' }), { role: 'finance' });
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
