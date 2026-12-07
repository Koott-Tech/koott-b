/**
 * "Last active" (utils/lastActive.js): the auth middleware stamps users.last_active_at at most
 * once per person per 5 minutes, without waiting, and a failed write never affects the request.
 */
let mockUpdates = [];
let mockRows = [];
let mockMode = 'ok'; // ok | error | reject | throw
jest.mock('../config/supabase', () => {
  const from = (table) => {
    if (mockMode === 'throw') throw new Error('boom');
    const q = { table, calls: [] };
    ['select', 'eq', 'in', 'update'].forEach((m) => { q[m] = (...a) => { q.calls.push([m, ...a]); if (m === 'update') mockUpdates.push(q); return q; }; });
    q.then = (resolve, reject) => {
      if (mockMode === 'reject') return Promise.reject(new Error('network')).then(resolve, reject);
      if (mockMode === 'error') return Promise.resolve({ data: null, error: { code: '42703', message: 'column does not exist' } }).then(resolve, reject);
      return Promise.resolve({ data: mockRows, error: null }).then(resolve, reject);
    };
    return q;
  };
  return { supabaseAdmin: { from }, supabase: {} };
});


const { noteActivity, lastActiveAt, THROTTLE_MS, _reset } = require('../utils/lastActive');

const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const flush = () => new Promise((r) => setImmediate(r));

beforeEach(() => { mockUpdates = []; mockMode = 'ok'; mockRows = []; _reset(); });

describe('noteActivity', () => {
  it('writes once, then not again within 5 minutes, then again after', async () => {
    const u = { id: id(1), role: 'hr' };
    const t0 = 1_000_000;
    expect(noteActivity(u, t0)).toBe(true);
    expect(noteActivity(u, t0 + 1000)).toBe(false);
    expect(noteActivity(u, t0 + THROTTLE_MS - 1)).toBe(false);
    await flush();
    expect(mockUpdates).toHaveLength(1);
    expect(mockUpdates[0].table).toBe('users');
    expect(mockUpdates[0].calls).toEqual([
      ['update', { last_active_at: new Date(t0).toISOString() }],
      ['eq', 'id', id(1)],
    ]);
    expect(noteActivity(u, t0 + THROTTLE_MS)).toBe(true);
    await flush();
    expect(mockUpdates).toHaveLength(2);
  });

  it('throttles per person', async () => {
    expect(noteActivity({ id: id(1), role: 'admin' }, 5)).toBe(true);
    expect(noteActivity({ id: id(2), role: 'admin' }, 5)).toBe(true);
    await flush();
    expect(mockUpdates).toHaveLength(2);
  });

  it('records staff only: not clients, therapists or anonymous requests', async () => {
    expect(noteActivity({ id: id(1), role: 'client' })).toBe(false);
    expect(noteActivity({ id: id(2), role: 'psychologist' })).toBe(false);
    expect(noteActivity(null)).toBe(false);
    expect(noteActivity({ role: 'hr' })).toBe(false);
    await flush();
    expect(mockUpdates).toHaveLength(0);
  });

  it.each(['error', 'reject', 'throw'])('never throws when the write fails (%s), warns once without personal data', async (m) => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    mockMode = m;
    expect(() => noteActivity({ id: id(1), role: 'hr', email: 'hr@example.com', name: 'Hari' }, 1)).not.toThrow();
    expect(() => noteActivity({ id: id(2), role: 'hr', email: 'x@example.com' }, 1)).not.toThrow();
    await flush();
    await flush();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/@|Hari|0000-0000/);
    warn.mockRestore();
  });
});

describe('lastActiveAt', () => {
  it('maps ids to last_active_at, skipping nulls', async () => {
    mockRows = [{ id: id(1), last_active_at: '2026-12-07T10:00:00Z' }, { id: id(2), last_active_at: null }];
    expect(await lastActiveAt([id(1), id(2)])).toEqual({ [id(1)]: '2026-12-07T10:00:00Z' });
  });

  it('answers {} when the column is missing (0040 not applied)', async () => {
    mockMode = 'error';
    expect(await lastActiveAt([id(1)])).toEqual({});
    expect(await lastActiveAt([])).toEqual({});
  });
});

describe('authenticateToken records activity without blocking', () => {
  const STAFF = { id: id(7), role: 'operations', email: 'ops@example.com', is_active: true };
  let auth;
  beforeAll(() => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
    jest.doMock('../utils/tokenRevocation', () => ({
      isTokenRevoked: () => Promise.resolve(false),
      isUserRevoked: () => Promise.resolve(false),
      hashToken: (t) => t,
    }));
    jest.doMock('../utils/cache', () => ({ globalCache: { get: () => ({ ...STAFF }), set: () => {}, delete: () => {} } }));
    jest.isolateModules(() => { auth = require('../middleware/auth'); });
  });

  const call = async () => {
    const token = require('jsonwebtoken').sign({ userId: STAFF.id }, process.env.JWT_SECRET, { algorithm: 'HS256' });
    const req = { headers: { authorization: `Bearer ${token}` } };
    const res = { status: jest.fn(() => res), json: jest.fn(() => res) };
    const next = jest.fn();
    await auth.authenticateToken(req, res, next);
    return { req, res, next };
  };

  it('calls next once and writes last_active_at once across repeated requests', async () => {
    // isolateModules loaded its own utils/lastActive: its throttle map starts empty
    const a = await call();
    const b = await call();
    await flush();
    expect(a.next).toHaveBeenCalledTimes(1);
    expect(a.next).toHaveBeenCalledWith();
    expect(b.next).toHaveBeenCalledTimes(1);
    expect(a.res.status).not.toHaveBeenCalled();
    expect(mockUpdates.filter((q) => q.table === 'users')).toHaveLength(1);
  });

  it('still calls next when the database write throws', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    mockMode = 'throw';
    let out;
    jest.isolateModules(() => { auth = require('../middleware/auth'); }); // fresh throttle map
    out = await call();
    await flush();
    expect(out.next).toHaveBeenCalledTimes(1);
    expect(out.res.status).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});
