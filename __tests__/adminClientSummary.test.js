/**
 * The admin client drawer (controllers/adminClientSummaryController.js, admin redesign S3.2):
 * one bundle per client, the access record, and who may call it (utils/staffRoles.js).
 */

let queries = [];
let respond = {};
const chain = (table) => {
  const rec = { table, calls: [] };
  queries.push(rec);
  const answer = () => {
    const fn = respond[table];
    const out = typeof fn === 'function' ? fn(rec) : fn;
    return { data: null, error: null, count: null, ...(out || {}) };
  };
  const q = {};
  ['select', 'eq', 'neq', 'in', 'not', 'or', 'ilike', 'gte', 'lte', 'lt', 'order', 'limit', 'range'].forEach((m) => {
    q[m] = (...args) => { rec.calls.push([m, ...args]); return q; };
  });
  q.maybeSingle = () => { rec.calls.push(['maybeSingle']); return Promise.resolve(answer()); };
  q.then = (resolve, reject) => Promise.resolve(answer()).then(resolve, reject);
  return q;
};
jest.mock('../config/supabase', () => ({ supabaseAdmin: { from: (t) => chain(t) }, supabase: {} }));
jest.mock('../utils/attribution', () => ({
  attributionsFor: jest.fn(async () => ({ byClient: new Map(), byPhone: new Map() })),
  pick: jest.fn(() => ({ label: 'Instagram', first: 'Instagram', firstChannel: 'organic_social', from: 'booking' })),
  last10: (p) => String(p || '').replace(/\D/g, '').slice(-10),
}));
jest.mock('../utils/accessLog', () => ({ logAccess: jest.fn(() => Promise.resolve()), logOnSuccess: () => (q, r, n) => n() }));

const { clientSummary } = require('../controllers/adminClientSummaryController');
const { logAccess } = require('../utils/accessLog');
const { adminRouteGate, clientsOnly } = require('../utils/staffRoles');

const res = () => {
  const r = { statusCode: 200, body: null, locals: {} };
  r.status = (code) => { r.statusCode = code; return r; };
  r.json = (b) => { r.body = b; return r; };
  return r;
};
const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const CLIENT_ID = id(1);
const USER_ID = id(2);
const PKG = id(50);
const OPS = { id: id(99), role: 'operations' };

const day = (offset) => new Date(Date.now() + offset * 86400000 + 330 * 60000).toISOString().slice(0, 10);
const psych = { first_name: 'Anu', last_name: 'R' };

const setup = () => {
  respond = {
    clients: (rec) => (rec.calls.some((c) => c[0] === 'eq' && c[1] === 'user_id')
      ? { data: { id: CLIENT_ID, user_id: USER_ID, first_name: 'Asha', last_name: 'K', email: 'a@x.in', phone_number: '+919800000000', created_at: '2026-01-02T00:00:00Z' } }
      : { data: null }),
    leads: { data: [
      { id: id(70), source: 'booking', stage: 'converted', notes: 'Prefers evenings', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-03T00:00:00Z' },
      { id: id(71), source: 'contact', stage: 'lost', notes: null, created_at: '2025-12-01T00:00:00Z' },
    ] },
    sessions: { data: [
      { id: id(10), scheduled_date: day(10), scheduled_time: '11:00:00', status: 'booked', session_type: 'individual', package_group_id: PKG, psychologist: psych },
      { id: id(11), scheduled_date: day(3), scheduled_time: '09:00:00', status: 'rescheduled', session_type: 'individual', package_group_id: PKG, psychologist: psych },
      { id: id(12), scheduled_date: day(-5), scheduled_time: '10:00:00', status: 'completed', session_type: 'individual', package_group_id: PKG, psychologist: [psych] },
      { id: id(13), scheduled_date: day(-9), scheduled_time: '10:00:00', status: 'no_show', session_type: 'individual', package_group_id: PKG, psychologist: psych },
      { id: id(14), scheduled_date: day(-20), scheduled_time: '10:00:00', status: 'cancelled', session_type: 'couple', psychologist: null },
    ] },
    payments: { data: [
      { id: id(20), amount: 4500, status: 'success', created_at: '2026-11-01T00:00:00Z', session_type: 'package_3' },
      { id: id(21), amount: '800', status: 'failed', created_at: '2026-10-01T00:00:00Z', session_type: 'individual' },
      { id: id(22), amount: 1000, status: 'cash', created_at: '2026-09-01T00:00:00Z' },
    ] },
    tasks: { data: [{ id: id(30), title: 'Call back', status: 'open', created_at: '2026-11-02T00:00:00Z' }] },
    client_packages: { data: [
      { id: PKG, package_id: id(60), package_type: 'package_3', session_count: 3, status: 'active', purchased_at: '2026-11-01T00:00:00Z', package: { name: '3-session pack', package_type: 'package_3' }, psychologist: psych },
    ] },
  };
};

beforeEach(() => { queries = []; respond = {}; logAccess.mockClear(); });

describe('GET /admin/clients/:id/summary', () => {
  it('packages that staff sold without a plan: a line each, with the session that Book next takes', async () => {
    setup();
    const own = (n, more = {}) => ({ id: id(n), package_id: null, package_group_id: null, session_count: 7, session_type: 'package', status: 'booked', scheduled_date: day(n - 200), scheduled_time: '10:00:00', created_at: `2026-11-0${n - 200}T00:00:00Z`, psychologist: psych, ...more });
    respond.sessions = { data: [own(203, { package_group_id: id(201) }), own(202), own(201, { package_group_id: id(201) }), own(204, { session_count: 1 }), own(205, { package_group_id: id(60) }), own(206, { package_group_id: id(61) })] };
    respond.client_packages = { data: [{ id: id(60), package_id: null, plan_id: id(62), session_count: 7, status: 'active', purchased_at: '2026-11-05' }, { id: id(61), package_id: null, plan_id: null, session_count: 7, status: 'active', purchased_at: '2026-11-06' }] };
    const r = res();
    await clientSummary({ params: { id: USER_ID }, user: OPS }, r);
    expect(r.body.data.packages.map((p) => [p.id, p.used, p.total, p.sessionId ?? null])).toEqual([
      [id(61), 1, 7, id(206)], [id(60), 1, 7, null], [id(202), 1, 7, id(202)], [id(201), 2, 7, id(203)],
    ]);
    expect(r.body.data.packages[3]).toMatchObject({ name: 'Package (7 sessions)', therapistName: 'Anu R', status: 'active' });
  });

  it('returns the whole drawer bundle for a users.id', async () => {
    setup();
    const r = res();
    await clientSummary({ params: { id: USER_ID }, user: OPS, query: {} }, r);
    expect(r.statusCode).toBe(200);
    const d = r.body.data;
    expect(Object.keys(d).sort()).toEqual(['client', 'leadSource', 'nextSession', 'notes', 'packages', 'payments', 'recentSessions', 'stats', 'timeline']);
    expect(d.client).toEqual({ id: CLIENT_ID, userId: USER_ID, name: 'Asha K', phone: '+919800000000', email: 'a@x.in', createdAt: '2026-01-02T00:00:00Z' });
    expect(d.stats).toEqual({ sessions: 5, completed: 1, paid: 2, paidAmount: 5500, noShows: 1, cancelled: 1 });
    expect(d.nextSession).toEqual({ id: id(11), scheduledAt: `${day(3)}T09:00:00+05:30`, status: 'rescheduled', therapistName: 'Anu R', sessionType: 'individual' });
    // 3 of the pack used: booked, rescheduled, completed (the no-show does not use a slot)
    expect(d.packages).toEqual([{ id: PKG, name: '3-session pack', used: 3, total: 3, therapistName: 'Anu R', status: 'active', purchasedAt: '2026-11-01T00:00:00Z' }]);
    expect(d.recentSessions.map((s) => s.id)).toEqual([id(10), id(11), id(12), id(13), id(14)]);
    expect(d.recentSessions[2].therapistName).toBe('Anu R');
    expect(d.recentSessions[4]).toEqual({ id: id(14), scheduledAt: `${day(-20)}T10:00:00+05:30`, status: 'cancelled', therapistName: null, sessionType: 'couple' });
    expect(d.payments[0]).toEqual({ id: id(20), amount: 4500, status: 'success', createdAt: '2026-11-01T00:00:00Z', sessionType: 'package_3' });
    expect(d.payments[1].amount).toBe(800);
    expect(d.notes).toEqual([{ leadId: id(70), text: 'Prefers evenings', at: '2026-01-03T00:00:00Z' }]);
    expect(d.leadSource).toMatchObject({ label: 'Instagram', firstChannel: 'organic_social' });
    expect(d.leadSource.leadSource).toBeDefined(); // the CameFromBox "As a lead" line
    expect(d.timeline.map((e) => e.kind)).toEqual(expect.arrayContaining(['lead', 'session', 'payment', 'task', 'account']));
    expect(new Date(d.timeline[0].at) >= new Date(d.timeline[d.timeline.length - 1].at)).toBe(true);
  });

  it('logs one viewed client access, under the users.id', async () => {
    setup();
    await clientSummary({ params: { id: CLIENT_ID }, user: OPS, query: {} }, res());
    expect(logAccess).toHaveBeenCalledTimes(1);
    expect(logAccess.mock.calls[0][1]).toEqual({ action: 'viewed', resource: 'client', resourceId: USER_ID, details: { view: 'drawer' } });
  });

  it('reads the client\'s own rows only', async () => {
    setup();
    await clientSummary({ params: { id: USER_ID }, user: OPS, query: {} }, res());
    ['sessions', 'payments', 'leads', 'client_packages'].forEach((t) => {
      expect(queries.find((q) => q.table === t).calls).toEqual(expect.arrayContaining([['eq', 'client_id', CLIENT_ID]]));
    });
  });

  it('404 for an unknown or malformed id, and nothing is logged', async () => {
    respond = { clients: { data: null } };
    const r = res();
    await clientSummary({ params: { id: id(5) }, user: OPS, query: {} }, r);
    expect(r.statusCode).toBe(404);
    const r2 = res();
    await clientSummary({ params: { id: 'not-a-uuid' }, user: OPS, query: {} }, r2);
    expect(r2.statusCode).toBe(404);
    expect(logAccess).not.toHaveBeenCalled();
  });

  it('a purchase copied from the old system: the therapist of its package', async () => {
    setup();
    const [bought] = respond.client_packages.data;
    respond.client_packages = { data: [{ ...bought, psychologist: null, package: { ...bought.package, psychologist: psych } }] };
    const r = res();
    await clientSummary({ params: { id: USER_ID }, user: OPS, query: {} }, r);
    expect(r.body.data.packages[0].therapistName).toBe('Anu R');
    const asked = queries.find((q) => q.table === 'client_packages').calls.find((c) => c[0] === 'select')[1];
    expect(asked).toMatch(/package:packages\([^()]*psychologist:psychologists\(first_name, last_name\)\)/);
  });

  it('nextSession is null when nothing is coming up', async () => {
    setup();
    respond.sessions = { data: [{ id: id(12), scheduled_date: day(-5), scheduled_time: '10:00:00', status: 'completed', psychologist: psych }] };
    const r = res();
    await clientSummary({ params: { id: USER_ID }, user: OPS, query: {} }, r);
    expect(r.body.data.nextSession).toBeNull();
  });
});

describe('who may call it', () => {
  const gate = (role, path, method = 'GET') => {
    const r = res();
    let passed = false;
    adminRouteGate({ user: { role }, path, method }, r, () => { passed = true; });
    return passed;
  };

  it('admins and Operations; not HR, Marketing or Finance', () => {
    const p = `/clients/${CLIENT_ID}/summary`;
    expect(gate('admin', p)).toBe(true);
    expect(gate('superadmin', p)).toBe(true);
    expect(gate('operations', p)).toBe(true);
    ['hr', 'marketing', 'finance', 'staff', 'client'].forEach((role) => expect(gate(role, p)).toBe(false));
  });

  it('metrics are admins only', () => {
    expect(gate('admin', '/metrics')).toBe(true);
    expect(gate('operations', '/metrics')).toBe(false);
  });

  it('Operations get client records only (clientsOnly)', async () => {
    const run = async (id2) => {
      const r = res();
      let passed = false;
      await clientsOnly({ user: OPS, method: 'GET', path: `/clients/${id2}/summary` }, r, () => { passed = true; });
      return { passed, status: r.statusCode };
    };
    respond = { users: { data: { role: 'admin' } }, clients: { data: null } };
    expect(await run(id(7))).toEqual({ passed: false, status: 403 });
    respond = { users: { data: null }, clients: { data: { id: CLIENT_ID } } };
    expect(await run(CLIENT_ID)).toEqual({ passed: true, status: 200 });
    respond = { users: { data: { role: 'client' } }, clients: { data: null } };
    expect(await run(USER_ID)).toEqual({ passed: true, status: 200 });
    expect(await run('nope')).toEqual({ passed: false, status: 404 });
  });
});
