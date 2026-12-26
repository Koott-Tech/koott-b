/**
 * Roles and access (controllers/staffRolesController.js, admin redesign Phase 4): the staff list,
 * role changes and their guards, the audit row, and the read-only "what each role can open".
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
  ['select', 'eq', 'in', 'order', 'insert', 'update', 'delete', 'single', 'maybeSingle', 'limit'].forEach((m) => {
    q[m] = (...args) => { rec.calls.push([m, ...args]); return q; };
  });
  q.then = (resolve, reject) => Promise.resolve(answer()).then(resolve, reject);
  return q;
};
jest.mock('../config/supabase', () => ({ supabaseAdmin: { from: (t) => chain(t) }, supabase: {} }));
const mockLogAction = jest.fn(() => Promise.resolve());
jest.mock('../utils/auditLogger', () => ({ logAction: (...a) => mockLogAction(...a) }));
const mockCacheDelete = jest.fn();
jest.mock('../utils/cache', () => ({ globalCache: { delete: (...a) => mockCacheDelete(...a) } }));

const c = require('../controllers/staffRolesController');
const { roleAccess, adminAreas, ADMIN_ROUTE_RULES, STAFF_USER_ROLES } = require('../utils/staffRoles');

const res = () => {
  const r = { statusCode: 200, body: null, locals: {} };
  r.status = (code) => { r.statusCode = code; return r; };
  r.json = (b) => { r.body = b; return r; };
  return r;
};
const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const ME = { id: id(1), role: 'superadmin', email: 'me@example.com' };
const user = (n, role, extra = {}) => ({ id: id(n), name: `Person ${n}`, email: `p${n}@example.com`, role, is_active: true, created_at: '2026-01-01T00:00:00Z', ...extra });
const has = (rec, m) => rec.calls.filter((x) => x[0] === m);
const isUpdate = (rec) => has(rec, 'update').length > 0;
const eqVal = (rec, col) => (has(rec, 'eq').find((x) => x[1] === col) || [])[2];

beforeEach(() => { queries = []; respond = {}; mockLogAction.mockClear(); mockCacheDelete.mockClear(); });

describe('GET /superadmin/staff', () => {
  it('lists staff users only, with labels, last sign-in and self flag', async () => {
    respond.users = { data: [user(3, 'hr'), user(1, 'superadmin'), user(2, 'operations', { is_active: false }), user(4, 'admin', { name: null })] };
    respond.user_sessions = (rec) => (eqVal(rec, 'user_id') === id(3)
      ? { data: [{ last_activity: '2026-12-01T10:00:00Z', created_at: '2026-12-01T10:00:00Z' }] } : { data: [] });
    const r = res();
    await c.listStaff({ user: ME }, r);
    expect(r.statusCode).toBe(200);
    const usersQ = queries.find((q) => q.table === 'users');
    expect(has(usersQ, 'in')[0]).toEqual(['in', 'role', STAFF_USER_ROLES]);
    const { staff, roles } = r.body.data;
    // active first, then by role order (superadmin, admin, …, hr), inactive last
    expect(staff.map((s) => s.id)).toEqual([id(1), id(4), id(3), id(2)]);
    expect(staff[0]).toEqual({
      id: id(1), name: 'Person 1', email: 'p1@example.com', role: 'superadmin', roleLabel: 'Superadmin',
      isActive: true, lastActive: null, createdAt: '2026-01-01T00:00:00Z', isSelf: true,
    });
    expect(staff[2]).toEqual(expect.objectContaining({ roleLabel: 'HR', lastActive: '2026-12-01T10:00:00Z', isSelf: false }));
    expect(staff[3].isActive).toBe(false);
    expect(roles.map((x) => x.role)).toEqual(STAFF_USER_ROLES);
    expect(roles.find((x) => x.role === 'hr').label).toBe('HR');
  });

  it('lastActive is the later of the last request (users.last_active_at) and the last sign-in', async () => {
    const lastReq = (rec) => has(rec, 'select').some((x) => x[1] === 'id, last_active_at');
    respond.users = (rec) => (lastReq(rec)
      ? { data: [{ id: id(2), last_active_at: '2026-12-07T09:00:00Z' }, { id: id(3), last_active_at: '2026-11-01T09:00:00Z' }, { id: id(4), last_active_at: null }] }
      : { data: [user(2, 'hr'), user(3, 'finance'), user(4, 'staff'), user(5, 'staff')] });
    respond.user_sessions = (rec) => (eqVal(rec, 'user_id') === id(3) || eqVal(rec, 'user_id') === id(4)
      ? { data: [{ last_activity: '2026-12-01T10:00:00Z', created_at: '2026-12-01T10:00:00Z' }] } : { data: [] });
    const r = res();
    await c.listStaff({ user: ME }, r);
    const by = Object.fromEntries(r.body.data.staff.map((s) => [s.id, s.lastActive]));
    expect(by[id(2)]).toBe('2026-12-07T09:00:00Z'); // request only
    expect(by[id(3)]).toBe('2026-12-01T10:00:00Z'); // sign-in is later than the last request
    expect(by[id(4)]).toBe('2026-12-01T10:00:00Z'); // no request yet: sign-in
    expect(by[id(5)]).toBeNull();
  });

  it('falls back to sign-ins when last_active_at is missing (migration 0040 not applied)', async () => {
    const lastReq = (rec) => has(rec, 'select').some((x) => x[1] === 'id, last_active_at');
    respond.users = (rec) => (lastReq(rec) ? { error: { code: '42703', message: 'column users.last_active_at does not exist' } } : { data: [user(3, 'hr')] });
    respond.user_sessions = { data: [{ last_activity: '2026-12-01T10:00:00Z', created_at: '2026-12-01T10:00:00Z' }] };
    const r = res();
    await c.listStaff({ user: ME }, r);
    expect(r.statusCode).toBe(200);
    expect(r.body.data.staff[0].lastActive).toBe('2026-12-01T10:00:00Z');
  });

  it('answers 500 without detail when the users query fails', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    respond.users = { error: { code: 'XX000' } };
    const r = res();
    await c.listStaff({ user: ME }, r);
    expect(r.statusCode).toBe(500);
    expect(r.body.success).toBe(false);
    console.error.mockRestore();
  });
});

describe('PATCH /superadmin/staff/:id/role', () => {
  const patch = async (targetId, body, me = ME) => {
    const r = res();
    await c.updateStaffRole({ user: me, params: { id: targetId }, body, originalUrl: `/api/superadmin/staff/${targetId}/role`, method: 'PATCH', headers: {} }, r);
    return r;
  };

  it.each([
    ['no role', {}],
    ['unknown role', { role: 'god' }],
    ['therapist role', { role: 'psychologist' }],
    ['client role', { role: 'client' }],
    ['non-string role', { role: ['admin'] }],
  ])('rejects %s with 400 UNKNOWN_ROLE', async (_l, body) => {
    const r = await patch(id(2), body);
    expect(r.statusCode).toBe(400);
    expect(r.body.code).toBe('UNKNOWN_ROLE');
    expect(queries).toHaveLength(0);
  });

  it('answers 404 NOT_STAFF for a bad id, a missing user and a client', async () => {
    expect((await patch('nope', { role: 'hr' })).body.code).toBe('NOT_STAFF');
    respond.users = { data: null };
    const missing = await patch(id(2), { role: 'hr' });
    expect(missing.statusCode).toBe(404);
    expect(missing.body.code).toBe('NOT_STAFF');
    respond.users = { data: user(2, 'client') };
    const client = await patch(id(2), { role: 'hr' });
    expect(client.statusCode).toBe(404);
    expect(client.body.code).toBe('NOT_STAFF');
    expect(queries.some(isUpdate)).toBe(false);
  });

  it('refuses my own role with 409 OWN_ROLE', async () => {
    const r = await patch(ME.id, { role: 'admin' });
    expect(r.statusCode).toBe(409);
    expect(r.body.code).toBe('OWN_ROLE');
    expect(queries).toHaveLength(0);
  });

  it('refuses to demote the last active superadmin with 409 LAST_SUPERADMIN', async () => {
    respond.users = (rec) => (has(rec, 'maybeSingle').length
      ? { data: user(2, 'superadmin') }
      : { data: [{ id: id(2), is_active: true }, { id: id(9), is_active: false }] });
    const r = await patch(id(2), { role: 'admin' });
    expect(r.statusCode).toBe(409);
    expect(r.body.code).toBe('LAST_SUPERADMIN');
    expect(queries.some(isUpdate)).toBe(false);
    expect(mockLogAction).not.toHaveBeenCalled();
  });

  it('demotes a superadmin when another active one remains', async () => {
    respond.users = (rec) => {
      if (isUpdate(rec)) return { data: user(2, 'admin') };
      if (has(rec, 'maybeSingle').length) return { data: user(2, 'superadmin') };
      return { data: [{ id: id(1), is_active: true }, { id: id(2), is_active: true }] };
    };
    const r = await patch(id(2), { role: 'admin' });
    expect(r.statusCode).toBe(200);
    expect(r.body.data.changed).toBe(true);
    expect(r.body.data.staff.role).toBe('admin');
  });

  it('is a no-op when the role is unchanged', async () => {
    respond.users = { data: user(2, 'hr') };
    const r = await patch(id(2), { role: 'hr' });
    expect(r.statusCode).toBe(200);
    expect(r.body.data).toEqual({ changed: false, staff: expect.objectContaining({ id: id(2), role: 'hr', roleLabel: 'HR' }) });
    expect(queries.some(isUpdate)).toBe(false);
    expect(mockLogAction).not.toHaveBeenCalled();
  });

  it('changes the role, drops the auth cache and writes the audit row', async () => {
    respond.users = (rec) => (isUpdate(rec) ? { data: user(2, 'finance') } : { data: user(2, 'hr') });
    respond.user_sessions = { data: [{ last_activity: '2026-12-02T09:00:00Z', created_at: '2026-12-02T09:00:00Z' }] };
    const r = await patch(id(2), { role: 'finance' });
    expect(r.statusCode).toBe(200);
    expect(r.body.data).toEqual({
      changed: true,
      staff: {
        id: id(2), name: 'Person 2', email: 'p2@example.com', role: 'finance', roleLabel: 'Finance',
        isActive: true, lastActive: '2026-12-02T09:00:00Z', createdAt: '2026-01-01T00:00:00Z', isSelf: false,
      },
    });
    const upd = queries.find(isUpdate);
    expect(has(upd, 'update')[0][1]).toEqual(expect.objectContaining({ role: 'finance' }));
    expect(eqVal(upd, 'id')).toBe(id(2));
    expect(eqVal(upd, 'role')).toBe('hr'); // guarded against a concurrent change
    expect(mockCacheDelete).toHaveBeenCalledWith(`auth_user:${id(2)}`);
    expect(mockLogAction).toHaveBeenCalledTimes(1);
    expect(mockLogAction.mock.calls[0][0]).toEqual(expect.objectContaining({
      action: 'RECORD_CHANGED', resource: 'staff', resourceId: id(2), userId: ME.id,
      details: { field: 'role', from: 'hr', to: 'finance' },
    }));
  });

  it('answers 409 CHANGED_MEANWHILE when the row changed under us', async () => {
    respond.users = (rec) => (isUpdate(rec) ? { data: null } : { data: user(2, 'hr') });
    const r = await patch(id(2), { role: 'finance' });
    expect(r.statusCode).toBe(409);
    expect(r.body.code).toBe('CHANGED_MEANWHILE');
    expect(mockLogAction).not.toHaveBeenCalled();
  });

  it('answers 409 ROLE_KEPT once, in plain words, when the database keeps the role for the way back', async () => {
    respond.users = (rec) => (isUpdate(rec) ? { error: { code: 'KB023', message: 'internal words' } } : { data: user(2, 'finance') });
    const r = await patch(id(2), { role: 'hr' });
    expect([r.statusCode, r.body.code]).toEqual([409, 'ROLE_KEPT']);
    expect(r.body.message).toMatch(/keeps its role for now/);
    expect(JSON.stringify(r.body)).not.toMatch(/internal words|KB023/);
    expect(mockLogAction).not.toHaveBeenCalled();
    expect(mockCacheDelete).not.toHaveBeenCalled();
  });

  it('any other failure of the same update stays a 500', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    respond.users = (rec) => (isUpdate(rec) ? { error: { code: 'XX000', message: 'boom' } } : { data: user(2, 'finance') });
    const r = await patch(id(2), { role: 'hr' });
    expect(r.statusCode).toBe(500);
    console.error.mockRestore();
  });
});

describe('GET /superadmin/roles', () => {
  it('answers every staff role with its label, dashboard and admin areas', () => {
    const r = res();
    c.listRoles({ user: ME }, r);
    expect(r.statusCode).toBe(200);
    const { roles, areas } = r.body.data;
    expect(roles.map((x) => x.role)).toEqual(STAFF_USER_ROLES);
    expect(areas).toEqual(adminAreas());
  });
});

describe('roleAccess()', () => {
  const byRole = Object.fromEntries(roleAccess().map((x) => [x.role, x]));
  const area = (role, name) => byRole[role].areas.find((a) => a.area === name);

  it('every rule names an area', () => {
    ADMIN_ROUTE_RULES.forEach((r) => expect(typeof r.area).toBe('string'));
  });

  it('admins reach every area', () => {
    ['superadmin', 'admin'].forEach((role) => {
      expect(byRole[role].allAdminAreas).toBe(true);
      expect(byRole[role].areas.map((a) => a.area)).toEqual(adminAreas());
    });
  });

  it('derives view / change per area from the route rules', () => {
    expect(byRole.operations).toEqual(expect.objectContaining({ label: 'Operations', dashboard: '/operations', allAdminAreas: false }));
    expect(area('operations', 'Bookings')).toEqual(expect.objectContaining({ view: true, change: true }));
    expect(area('operations', 'Rescheduling')).toEqual(expect.objectContaining({ view: true, change: true }));
    expect(area('operations', 'Assessment sessions')).toEqual(expect.objectContaining({ view: false, change: true }));
    expect(area('marketing', 'Booking leads')).toEqual(expect.objectContaining({ view: true, change: false }));
    expect(area('marketing', 'Bookings')).toBeUndefined();
    expect(area('hr', 'Therapist groups').rules[0]).toEqual({ methods: null, path: expect.stringContaining('therapist-groups') });
    expect(byRole.staff.areas).toEqual([]);
    expect(byRole.finance.areas.map((a) => a.area)).toEqual(['Saved views', 'Therapist free times']);
    expect(area('finance', 'Therapist free times')).toEqual({ area: 'Therapist free times', view: true, change: false, rules: [{ methods: ['GET'], path: expect.stringContaining('availability') }] });
  });
});
