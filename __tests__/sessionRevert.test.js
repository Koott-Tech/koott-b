/**
 * Undo for session actions (controllers/sessionRevertController.js, S2.6) and the change
 * details in the access log (utils/accessLog.js, leadsController.accessLog, S2.7).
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
  ['select', 'eq', 'in', 'like', 'ilike', 'gte', 'order', 'limit', 'update', 'insert', 'single', 'maybeSingle'].forEach((m) => {
    q[m] = (...args) => { rec.calls.push([m, ...args]); return q; };
  });
  q.then = (resolve, reject) => Promise.resolve(answer()).then(resolve, reject);
  return q;
};
jest.mock('../config/supabase', () => ({ supabaseAdmin: { from: (t) => chain(t) }, supabase: {} }));
jest.mock('../utils/auditLogger', () => ({ logAction: jest.fn(async () => ({ success: true })) }));
jest.mock('../utils/sessionSlots', () => ({ findOverlaps: jest.fn(async () => []), busyLabel: () => '10:00 AM' }));
jest.mock('../utils/slotEvents', () => ({ recordSlotBooking: jest.fn(async () => ({ recorded: 1 })) }));
jest.mock('../utils/meetLinkService', () => ({ generateSessionMeetLink: jest.fn(async () => ({ success: true, meetLink: 'https://meet.example/abc', eventId: 'ev1' })) }));
jest.mock('../controllers/adminController', () => ({ updateSession: jest.fn() }));

const auditLogger = require('../utils/auditLogger');
const { findOverlaps } = require('../utils/sessionSlots');
const adminController = require('../controllers/adminController');
const { revertSession } = require('../controllers/sessionRevertController');
const { logOnSuccess } = require('../utils/accessLog');

const res = () => {
  const r = { statusCode: 200, body: null, locals: {} };
  r.status = (code) => { r.statusCode = code; return r; };
  r.json = (b) => { r.body = b; return r; };
  return r;
};
const ADMIN = { id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', email: 'admin@koott.test', role: 'admin' };
const OPS = { id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', email: 'ops@koott.test', role: 'operations' };
const SID = '11111111-1111-1111-1111-111111111111';
const T1 = '22222222-2222-2222-2222-222222222222';
const T2 = '33333333-3333-3333-3333-333333333333';
const session = (extra = {}) => ({ id: SID, status: 'no_show', psychologist_id: T1, client_id: 'c1', package_id: null, session_type: 'individual', scheduled_date: '2026-12-08', scheduled_time: '10:00:00', ...extra });
const logRow = (details, extra = {}) => ({ id: 'log-1', user_id: OPS.id, timestamp: new Date().toISOString(), details, ...extra });
const call = async (user, body) => {
  const r = res();
  await revertSession({ user, params: { sessionId: SID }, body, originalUrl: `/api/admin/sessions/${SID}/revert`, method: 'POST', headers: {} }, r);
  return r;
};
const updatesOf = (table) => queries.filter((q) => q.table === table && q.calls.some((x) => x[0] === 'update'));
const lastAudit = () => auditLogger.logAction.mock.calls.at(-1)?.[0];

beforeEach(() => { queries = []; respond = {}; jest.clearAllMocks(); });

const setup = (row, s = session()) => {
  respond.audit_logs = { data: row ? [row] : [] };
  respond.sessions = (rec) => (rec.calls.some((x) => x[0] === 'update') ? {} : { data: s });
};

describe('POST /admin/sessions/:id/revert', () => {
  it('undoes a no-show back to the recorded status and logs the undo', async () => {
    setup(logRow({ field: 'status', from: 'booked', to: 'no_show', undoable: true, via: 'no-show', prev_no_show_by: null }));
    const r = await call(OPS, { field: 'status', to: 'booked' });
    expect(r.statusCode).toBe(200);
    expect(r.body.data).toEqual({
      session: { id: SID, status: 'booked', psychologist_id: T1 },
      reverted: { field: 'status', from: 'no_show', to: 'booked', change_id: 'log-1' },
    });
    const up = updatesOf('sessions')[0];
    expect(up.calls.find((x) => x[0] === 'update')[1]).toEqual(expect.objectContaining({ status: 'booked', no_show_by: null }));
    expect(up.calls).toContainEqual(['eq', 'status', 'no_show']); // only if still no_show
    // The latest change is looked up by record and field
    const look = queries.find((q) => q.table === 'audit_logs');
    expect(look.calls).toContainEqual(['eq', 'details->>field', 'status']);
    expect(look.calls).toContainEqual(['eq', 'resource_id', SID]);
    expect(lastAudit()).toEqual(expect.objectContaining({
      action: 'RECORD_CHANGED', resource: 'session', resourceId: SID, userEmail: OPS.email,
      details: { field: 'status', from: 'no_show', to: 'booked', via: 'revert', revert_of: 'log-1' },
    }));
  });

  it.each([
    ['no change logged', null, 'nothing_to_undo'],
    ['not undoable', logRow({ field: 'status', from: 'booked', to: 'no_show' }), 'not_undoable'],
    ['already undone', logRow({ field: 'status', from: 'no_show', to: 'booked', revert_of: 'log-0' }), 'already_undone'],
    ['too late', logRow({ field: 'status', from: 'booked', to: 'no_show', undoable: true }, { timestamp: new Date(Date.now() - 5 * 60 * 1000).toISOString() }), 'too_late'],
  ])('refuses when %s', async (_l, row, code) => {
    setup(row);
    const r = await call(ADMIN, { field: 'status', to: 'booked' });
    expect(r.statusCode).toBe(409);
    expect(r.body.code).toBe(code);
    expect(updatesOf('sessions')).toHaveLength(0);
  });

  it('only reverts to the recorded previous value', async () => {
    setup(logRow({ field: 'status', from: 'booked', to: 'no_show', undoable: true }));
    const r = await call(ADMIN, { field: 'status', to: 'completed' });
    expect(r.statusCode).toBe(409);
    expect(r.body.code).toBe('not_previous_value');
  });

  it('refuses when the session has moved on since', async () => {
    setup(logRow({ field: 'status', from: 'booked', to: 'no_show', undoable: true }), session({ status: 'completed' }));
    const r = await call(ADMIN, { field: 'status', to: 'booked' });
    expect(r.body.code).toBe('changed_since');
  });

  it("lets non-admin staff undo only their own change", async () => {
    setup(logRow({ field: 'status', from: 'booked', to: 'no_show', undoable: true }, { user_id: ADMIN.id }));
    const r = await call(OPS, { field: 'status', to: 'booked' });
    expect(r.statusCode).toBe(403);
    expect(updatesOf('sessions')).toHaveLength(0);
  });

  it.each([
    [{ field: 'notes', to: 'x' }],
    [{ field: 'status' }],
    [{ field: 'status', to: 'Booked; drop' }],
    [{ field: 'psychologist_id', to: 'not-a-uuid' }],
  ])('validates the body %j', async (body) => {
    const r = await call(ADMIN, body);
    expect(r.statusCode).toBe(400);
    expect(queries).toHaveLength(0);
  });

  it('puts a cancel-only session back and makes a new Meet link', async () => {
    setup(logRow({ field: 'status', from: 'booked', to: 'on_hold', undoable: true, via: 'cancel-only' }), session({ status: 'on_hold' }));
    respond.psychologists = { data: { id: T1, first_name: 'A', last_name: 'B', email: 't@x.test' } };
    respond.clients = { data: { id: 'c1', first_name: 'C', user: { email: 'c@x.test' } } };
    const r = await call(ADMIN, { field: 'status', to: 'booked' });
    expect(r.statusCode).toBe(200);
    expect(r.body.data.meetLinkRecreated).toBe(true);
    const ups = updatesOf('sessions').map((q) => q.calls.find((x) => x[0] === 'update')[1]);
    expect(ups[0]).toEqual(expect.objectContaining({ status: 'booked' }));
    expect(ups[1]).toEqual(expect.objectContaining({ google_meet_link: 'https://meet.example/abc', google_calendar_event_id: 'ev1' }));
  });

  it('will not put a cancel-only session back onto a slot taken since', async () => {
    setup(logRow({ field: 'status', from: 'booked', to: 'on_hold', undoable: true }), session({ status: 'on_hold' }));
    findOverlaps.mockResolvedValueOnce([{ id: 'other', start: 600 }]);
    const r = await call(ADMIN, { field: 'status', to: 'booked' });
    expect(r.statusCode).toBe(409);
    expect(r.body.code).toBe('slot_taken');
    expect(updatesOf('sessions')).toHaveLength(0);
  });

  it('reassigns the therapist back through the session edit, marked as an undo', async () => {
    setup(logRow({ field: 'psychologist_id', from: T1, to: T2, undoable: true, via: 'edit' }), session({ status: 'booked', psychologist_id: T2 }));
    adminController.updateSession.mockImplementation(async (req, r) => r.json({ success: true, data: { id: SID, status: 'booked', psychologist_id: req.body.psychologist_id, revertOf: req.revertOf } }));
    const r = await call(ADMIN, { field: 'psychologist_id', to: T1 });
    expect(r.statusCode).toBe(200);
    const innerReq = adminController.updateSession.mock.calls[0][0];
    expect(innerReq.body).toEqual({ psychologist_id: T1 });
    expect(innerReq.revertOf).toBe('log-1');
    expect(innerReq.params.sessionId).toBe(SID);
    expect(r.body.data).toEqual({
      session: { id: SID, status: 'booked', psychologist_id: T1 },
      reverted: { field: 'psychologist_id', from: T2, to: T1, change_id: 'log-1' },
    });
  });

  it('passes on the session edit refusing (e.g. a slot conflict)', async () => {
    setup(logRow({ field: 'psychologist_id', from: T1, to: T2, undoable: true }), session({ status: 'booked', psychologist_id: T2 }));
    adminController.updateSession.mockImplementation(async (req, r) => r.status(409).json({ success: false, message: 'overlap' }));
    const r = await call(ADMIN, { field: 'psychologist_id', to: T1 });
    expect(r.statusCode).toBe(409);
    expect(r.body.message).toBe('overlap');
  });
});

describe('logOnSuccess', () => {
  it('does not add a second row when the controller logged the change with details', () => {
    const handlers = {};
    const r = { statusCode: 200, locals: { accessLogged: true }, on: (ev, fn) => { handlers[ev] = fn; } };
    logOnSuccess('changed', 'session', () => SID)({ user: ADMIN, headers: {} }, r, () => {});
    handlers.finish();
    expect(auditLogger.logAction).not.toHaveBeenCalled();
  });
});

describe('GET /leads/access-log?record=', () => {
  it('returns details, the actor and the time for each change', async () => {
    const { accessLog } = require('../controllers/leadsController');
    respond.audit_logs = { data: [{
      id: 'log-2', user_id: OPS.id, user_email: OPS.email, user_role: 'operations', action: 'RECORD_CHANGED',
      resource: 'session', resource_id: SID, timestamp: '2026-12-03T04:32:00Z',
      details: { field: 'psychologist_id', from: T1, to: T2, via: 'edit', undoable: true },
    }] };
    respond.sessions = { data: [{ id: SID, scheduled_date: '2026-12-03', scheduled_time: '10:00:00' }] };
    respond.users = { data: [{ id: OPS.id, name: 'Ops Person', email: OPS.email }] };
    respond.psychologists = { data: [{ id: T1, first_name: 'Ann', last_name: 'One' }, { id: T2, first_name: 'Ben', last_name: 'Two' }] };
    const r = res();
    await accessLog({ user: ADMIN, query: { record: SID } }, r);
    expect(r.statusCode).toBe(200);
    const select = queries.find((q) => q.table === 'audit_logs').calls.find((x) => x[0] === 'select')[1];
    expect(select).toMatch(/details/);
    const e = r.body.data.entries[0];
    expect(e).toEqual(expect.objectContaining({
      details: { field: 'psychologist_id', from: T1, to: T2, via: 'edit', undoable: true },
      at: '2026-12-03T04:32:00Z',
      actor: { id: OPS.id, email: OPS.email, name: 'Ops Person', role: 'operations' },
      labels: { from: 'Ann One', to: 'Ben Two' },
      verb: 'changed',
      record: 'Session 2026-12-03 10:00',
    }));
  });
});
