/**
 * Role changes made outside Roles and access are audited like PATCH /api/superadmin/staff/:id/role:
 * one audit_logs row, resource 'staff', details { field: 'role', from, to }.
 *   - HR's People screen: PUT /api/people/:type/:id (peopleController.updatePerson)
 *   - Admin's users list: PUT /api/admin/users/:userId/role (adminController.updateUserRole)
 */
let queries = [];
let respond = {};
const chain = (table) => {
  const rec = { table, calls: [] };
  queries.push(rec);
  const answer = () => {
    const fn = respond[table];
    const out = typeof fn === 'function' ? fn(rec) : fn;
    return { data: null, error: null, ...(out || {}) };
  };
  const q = {};
  ['select', 'eq', 'in', 'order', 'insert', 'update', 'upsert', 'delete', 'single', 'maybeSingle', 'limit'].forEach((m) => {
    q[m] = (...args) => { rec.calls.push([m, ...args]); return q; };
  });
  q.then = (resolve, reject) => Promise.resolve(answer()).then(resolve, reject);
  return q;
};
jest.mock('../config/supabase', () => ({ supabaseAdmin: { from: (t) => chain(t) }, supabase: {} }));
const mockLogAction = jest.fn(() => Promise.resolve());
jest.mock('../utils/auditLogger', () => ({
  logAction: (...a) => mockLogAction(...a),
  logRequest: jest.fn(() => Promise.resolve()),
}));
jest.mock('../utils/cache', () => ({ globalCache: { delete: jest.fn(), get: jest.fn(), set: jest.fn() } }));
jest.mock('../utils/people', () => ({
  ...jest.requireActual('../utils/people'),
  listPeople: jest.fn(() => Promise.resolve([])),
  forgetTeams: jest.fn(),
}));
jest.mock('../utils/tokenRevocation', () => ({ revokeUserTokens: jest.fn(() => Promise.resolve()) }));

const people = require('../controllers/peopleController');

const res = () => {
  const r = { statusCode: 200, body: null, locals: {} };
  r.status = (code) => { r.statusCode = code; return r; };
  r.json = (b) => { r.body = b; return r; };
  return r;
};
const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const has = (rec, m) => rec.calls.filter((x) => x[0] === m);
const isUpdate = (rec) => has(rec, 'update').length > 0;
const staffRows = () => mockLogAction.mock.calls.map((c) => c[0]).filter((r) => r.resource === 'staff');

beforeEach(() => { queries = []; respond = {}; mockLogAction.mockClear(); });

describe('HR People screen: updatePerson', () => {
  const HR = { id: id(1), role: 'hr', email: 'hr@example.com' };
  const put = async (body, me = HR) => {
    const r = res();
    await people.updatePerson({
      user: me, params: { type: 'user', id: id(2) }, body,
      originalUrl: `/api/people/user/${id(2)}`, method: 'PUT', headers: {},
    }, r);
    return r;
  };

  it('writes one staff audit row when the role changes', async () => {
    respond.users = { data: { role: 'operations' } };
    const r = await put({ role: 'marketing' });
    expect(r.statusCode).toBe(200);
    expect(queries.some((q) => q.table === 'users' && isUpdate(q))).toBe(true);
    const rows = staffRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual(expect.objectContaining({
      action: 'RECORD_CHANGED', resource: 'staff', resourceId: id(2), userId: HR.id,
      details: { field: 'role', from: 'operations', to: 'marketing' },
    }));
    expect(JSON.stringify(rows[0].details)).not.toMatch(/@/); // no emails in the change
  });

  it('writes no audit row when the role is unchanged or not sent', async () => {
    respond.users = { data: { role: 'operations' } };
    await put({ role: 'operations' });
    await put({ job_title: 'Lead' });
    expect(staffRows()).toHaveLength(0);
    expect(queries.some((q) => q.table === 'users' && isUpdate(q))).toBe(false);
  });

  it('writes no audit row when the change is refused', async () => {
    respond.users = { data: { role: 'admin' } };
    const r = await put({ role: 'hr' });
    expect(r.statusCode).toBe(403);
    expect(staffRows()).toHaveLength(0);
  });

  it('writes no audit row and answers 500 when the role update fails', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    respond.users = (rec) => (isUpdate(rec) ? { error: { code: 'XX000', message: 'boom' } } : { data: { role: 'operations' } });
    const r = await put({ role: 'marketing' });
    expect(r.statusCode).toBe(500);
    expect(staffRows()).toHaveLength(0);
    console.error.mockRestore();
  });

  it('answers 409 ROLE_KEPT and writes no audit row when the database keeps the role for the way back', async () => {
    respond.users = (rec) => (isUpdate(rec) ? { error: { code: 'KB023', message: 'internal words' } } : { data: { role: 'finance' } });
    const r = await put({ role: 'marketing' });
    expect([r.statusCode, r.body.code]).toEqual([409, 'ROLE_KEPT']);
    expect(staffRows()).toHaveLength(0);
  });
});

describe('Admin users list: updateUserRole', () => {
  const admin = require('../controllers/adminController');
  const ADMIN = { id: id(1), role: 'admin', email: 'admin@example.com' };
  // callerRole: since story 11.1 (SB-13) only a superadmin grants admin or superadmin.
  const put = async (targetRole, newRole, callerRole = 'admin', error = null) => {
    respond.users = (rec) => {
      if (isUpdate(rec) && error) return { error };
      if (isUpdate(rec)) return { data: { id: id(2), role: newRole } };
      if (has(rec, 'eq').some((x) => x[2] === ADMIN.id)) return { data: { role: callerRole } };
      return { data: { role: targetRole, email: 'p2@example.com' } };
    };
    const r = res();
    await admin.updateUserRole({
      user: { ...ADMIN, role: callerRole }, params: { userId: id(2) }, body: { new_role: newRole },
      originalUrl: `/api/admin/users/${id(2)}/role`, method: 'PUT', headers: {},
    }, r);
    return r;
  };

  it('audits a staff role change as resource staff', async () => {
    const r = await put('finance', 'admin', 'superadmin');
    expect(r.statusCode).toBe(200);
    const rows = staffRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual(expect.objectContaining({ resourceId: id(2), details: { field: 'role', from: 'finance', to: 'admin' } }));
  });

  it('audits a client made staff, but not a client-only or unchanged role', async () => {
    await put('client', 'finance');
    expect(staffRows()).toHaveLength(1);
    mockLogAction.mockClear();
    await put('client', 'psychologist');
    await put('finance', 'finance');
    expect(staffRows()).toHaveLength(0);
  });

  it('answers 409 ROLE_KEPT and writes no audit row when the database keeps the role for the way back', async () => {
    const r = await put('client', 'finance', 'superadmin', { code: 'KB023', message: 'internal words' });
    expect([r.statusCode, r.body.code]).toEqual([409, 'ROLE_KEPT']);
    expect(staffRows()).toHaveLength(0);
  });
});
