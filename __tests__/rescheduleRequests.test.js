/**
 * Admin answers to reschedule requests (controllers/rescheduleRequestsController.js):
 * PUT /admin/reschedule-requests/:id { action, reason } and
 * PUT /admin/reschedule-requests/assessment/:id/approve, plus the Operations route gate.
 */
// The dates here are fixed, so the clock is too: only Date, timers run as they are.
jest.useFakeTimers({ now: new Date('2026-12-05T06:00:00Z'), doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'queueMicrotask', 'performance', 'hrtime'] });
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
  ['select', 'eq', 'neq', 'in', 'update', 'insert', 'single', 'maybeSingle'].forEach((m) => {
    q[m] = (...args) => { rec.calls.push([m, ...args]); return q; };
  });
  q.then = (resolve, reject) => Promise.resolve(answer()).then(resolve, reject);
  return q;
};
jest.mock('../config/supabase', () => ({ supabaseAdmin: { from: (t) => chain(t), rpc: (...a) => require('./support/rpcAsWrites.cjs')(chain)(...a) }, supabase: {} }));
jest.mock('../utils/auditLogger', () => ({ logAction: jest.fn(async () => ({ success: true })) }));
jest.mock('../utils/sessionSlots', () => ({ ...jest.requireActual('../utils/sessionSlots'), readBusy: jest.fn(async () => []), busyLabel: () => '10:00 AM' }));
jest.mock('../utils/availabilityCalendarService', () => ({ restoreAvailabilitySlot: jest.fn(async () => true) }));
jest.mock('../utils/emailService', () => ({ sendEmail: jest.fn(async () => ({ success: true })) }));
jest.mock('../controllers/adminController', () => ({ updateSession: jest.fn() }));

const auditLogger = require('../utils/auditLogger');
const { readBusy } = require('../utils/sessionSlots');
const emailService = require('../utils/emailService');
const adminController = require('../controllers/adminController');
const c = require('../controllers/rescheduleRequestsController');
const { adminRouteGate } = require('../utils/staffRoles');

const res = () => {
  const r = { statusCode: 200, body: null, locals: {} };
  r.status = (code) => { r.statusCode = code; return r; };
  r.json = (b) => { r.body = b; return r; };
  return r;
};
const OPS = { id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', email: 'ops@koott.test', role: 'operations' };
const NID = '44444444-4444-4444-4444-444444444444';
const SID = '11111111-1111-1111-1111-111111111111';
const AID = '55555555-5555-5555-5555-555555555555';
const T1 = '22222222-2222-2222-2222-222222222222';
const request = (extra = {}) => ({
  id: NID, user_id: 'admin-1', type: 'warning', title: 'Reschedule Request (Within 24 Hours)', related_type: 'session', related_id: SID, is_read: false,
  message: `A client has requested to reschedule their session from 2026-12-08 at 10:00:00 to 2026-12-09 at 4:30 PM. This requires admin approval as it's within 24 hours. Session ID: ${SID}`,
  ...extra,
});
const session = (extra = {}) => ({ id: SID, status: 'reschedule_requested', psychologist_id: T1, client_id: 'c1', session_type: 'individual', scheduled_date: '2026-12-08', scheduled_time: '10:00:00', reschedule_count: 1, ...extra });
const isUpdate = (rec) => rec.calls.some((x) => x[0] === 'update');
const isInsert = (rec) => rec.calls.some((x) => x[0] === 'insert');
const updatesOf = (table) => queries.filter((q) => q.table === table && isUpdate(q));
const insertsOf = (table) => queries.filter((q) => q.table === table && isInsert(q));
const arg = (rec, m) => rec.calls.find((x) => x[0] === m)[1];

const setup = ({ n = request(), s = session() } = {}) => {
  respond.notifications = (rec) => (isUpdate(rec) || isInsert(rec) ? {} : { data: n });
  respond.sessions = (rec) => (isUpdate(rec) ? { data: { ...s, status: 'booked' } } : { data: s });
  respond.clients = { data: { user_id: 'client-user', first_name: 'A', user: { email: 'client@example.test' } } };
  respond.psychologists = { data: { user_id: 'psych-user' } };
};
const call = async (body, user = OPS) => {
  const r = res();
  await c.handleRescheduleRequest({ user, params: { notificationId: NID }, body, originalUrl: `/api/admin/reschedule-requests/${NID}`, method: 'PUT', headers: {} }, r);
  return r;
};

beforeEach(() => { queries = []; respond = {}; jest.clearAllMocks(); });

describe('parsing the request message', () => {
  it('reads 24-hour and 12-hour times', () => {
    expect(c.parseRequestMessage(request().message)).toEqual({ fromDate: '2026-12-08', fromTime: '10:00:00', toDate: '2026-12-09', toTime: '16:30:00' });
    expect(c.parseRequestMessage('from 2026-12-08 at 09:00 to 2026-12-10 at 12:15 AM')).toEqual(expect.objectContaining({ fromTime: '09:00:00', toTime: '00:15:00' }));
    expect(c.parseRequestMessage('Session moved to 2026-12-09 at 16:30')).toBeNull();
  });
});

describe('PUT /admin/reschedule-requests/:id', () => {
  it('rejects an unknown action', async () => {
    const r = await call({ action: 'maybe' });
    expect(r.statusCode).toBe(400);
    expect(queries).toHaveLength(0);
  });

  it('404s an unknown request', async () => {
    respond.notifications = { data: null };
    expect((await call({ action: 'approve' })).statusCode).toBe(404);
  });

  it('refuses a request already handled', async () => {
    setup({ n: request({ is_read: true }) });
    const r = await call({ action: 'approve' });
    expect(r.statusCode).toBe(409);
    expect(r.body.code).toBe('already_handled');
    expect(adminController.updateSession).not.toHaveBeenCalled();
  });

  it('approve moves the session through the session edit, then counts, notifies and marks only this copy read', async () => {
    setup();
    adminController.updateSession.mockImplementation(async (req, r) => {
      expect(req.params).toEqual({ sessionId: SID });
      expect(req.body).toEqual({ scheduled_date: '2026-12-09', scheduled_time: '16:30:00', status: 'rescheduled' });
      expect(req.auditVia).toBe('reschedule-request');
      expect(req.user).toBe(OPS);
      return r.json({ success: true, data: session({ status: 'rescheduled', scheduled_date: '2026-12-09', scheduled_time: '16:30:00' }) });
    });
    const r = await call({ action: 'approve', reason: '' });
    expect(r.statusCode).toBe(200);
    expect(r.body.data).toEqual(expect.objectContaining({ id: SID, status: 'rescheduled', scheduled_date: '2026-12-09', reschedule_count: 2 }));
    expect(adminController.updateSession).toHaveBeenCalledTimes(1);
    expect(arg(updatesOf('sessions')[0], 'update')).toEqual({ reschedule_count: 2 });
    // Only the handler's copy: the update is by this notification id
    const marked = updatesOf('notifications');
    expect(marked).toHaveLength(1);
    expect(marked[0].calls).toContainEqual(['eq', 'id', NID]);
    expect(arg(marked[0], 'update')).toEqual(expect.objectContaining({ is_read: true, status: 'approved', is_approved: true }));
    const sent = arg(insertsOf('notifications')[0], 'insert');
    expect(sent.map((n) => [n.user_id, n.title])).toEqual([['client-user', 'Reschedule Approved'], ['psych-user', 'Reschedule Approved by Admin']]);
  });

  it('passes a slot conflict from the session edit through and leaves the request pending', async () => {
    setup();
    adminController.updateSession.mockImplementation(async (_req, r) => r.status(409).json({ success: false, message: 'Slot taken', error: { conflicting_session_ids: ['x'] } }));
    const r = await call({ action: 'approve' });
    expect(r.statusCode).toBe(409);
    expect(r.body.message).toBe('Slot taken');
    expect(updatesOf('notifications')).toHaveLength(0);
    expect(updatesOf('sessions')).toHaveLength(0);
  });

  it('only marks the copy read when another admin already moved the session there', async () => {
    setup({ s: session({ status: 'rescheduled', scheduled_date: '2026-12-09', scheduled_time: '16:30:00' }) });
    const r = await call({ action: 'approve' });
    expect(r.statusCode).toBe(200);
    expect(adminController.updateSession).not.toHaveBeenCalled();
    expect(updatesOf('notifications')).toHaveLength(1);
    expect(insertsOf('notifications')).toHaveLength(0);
  });

  it('refuses to approve for a session that is closed', async () => {
    setup({ s: session({ status: 'cancelled' }) });
    const r = await call({ action: 'approve' });
    expect(r.statusCode).toBe(409);
    expect(r.body.code).toBe('session_closed');
  });

  it('marks the copy read without status / is_approved where those columns do not exist', async () => {
    setup({ s: session({ status: 'rescheduled', scheduled_date: '2026-12-09', scheduled_time: '16:30:00' }) });
    let first = true;
    respond.notifications = (rec) => {
      if (!isUpdate(rec)) return { data: request() };
      if (first) { first = false; return { error: { code: 'PGRST204', message: "Could not find the 'status' column" } }; }
      return {};
    };
    const r = await call({ action: 'approve' });
    expect(r.statusCode).toBe(200);
    const marked = updatesOf('notifications');
    expect(marked).toHaveLength(2);
    expect(arg(marked[1], 'update')).toEqual({ is_read: true });
  });

  it('reject puts the session back to booked, logs it, tells client and therapist and emails the client', async () => {
    setup();
    const r = await call({ action: 'reject', reason: 'Therapist <unavailable>' });
    expect(r.statusCode).toBe(200);
    expect(r.body.message).toBe('Reschedule request rejected');
    const up = updatesOf('sessions')[0];
    expect(arg(up, 'update')).toEqual(expect.objectContaining({ status: 'booked' }));
    expect(up.calls).toContainEqual(['eq', 'status', 'reschedule_requested']);
    expect(auditLogger.logAction).toHaveBeenCalledWith(expect.objectContaining({
      action: 'RECORD_CHANGED', resource: 'session', resourceId: SID, userEmail: OPS.email,
      details: { field: 'status', from: 'reschedule_requested', to: 'booked', via: 'reschedule-request-declined' },
    }));
    expect(arg(updatesOf('notifications')[0], 'update')).toEqual(expect.objectContaining({ is_read: true, status: 'rejected', is_approved: false }));
    const sent = arg(insertsOf('notifications')[0], 'insert');
    expect(sent[0]).toEqual(expect.objectContaining({ user_id: 'client-user', title: 'Reschedule Request Declined' }));
    expect(sent[0].message).toContain('Reason: Therapist <unavailable>.');
    expect(sent[1]).toEqual(expect.objectContaining({ user_id: 'psych-user' }));
    await new Promise((r2) => setImmediate(r2));
    expect(emailService.sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: 'client@example.test', subject: 'Reschedule Request Declined' }));
    expect(emailService.sendEmail.mock.calls[0][0].html).toContain('Therapist &lt;unavailable&gt;');
    expect(adminController.updateSession).not.toHaveBeenCalled();
  });

  it('reject leaves a session that has moved on alone and tells no one', async () => {
    setup({ s: session({ status: 'completed' }) });
    const r = await call({ action: 'reject' });
    expect(r.statusCode).toBe(200);
    expect(updatesOf('sessions')).toHaveLength(0);
    expect(updatesOf('notifications')).toHaveLength(1);
    expect(insertsOf('notifications')).toHaveLength(0);
  });
});

describe('PUT /admin/reschedule-requests/assessment/:id/approve', () => {
  const aRequest = (extra = {}) => ({ id: NID, type: 'assessment_reschedule_request', assessment_session_id: AID, psychologist_id: T1, is_read: false, metadata: { new_date: '2026-12-10', new_time: '11:00' }, ...extra });
  const assessment = (extra = {}) => ({ id: AID, status: 'reschedule_requested', psychologist_id: T1, scheduled_date: '2026-12-08', scheduled_time: '10:00:00', reschedule_count: 0, ...extra });
  const callA = async (body = {}) => {
    const r = res();
    await c.approveAssessmentRescheduleRequest({ user: OPS, params: { notificationId: NID }, body, originalUrl: '/x', method: 'PUT', headers: {} }, r);
    return r;
  };
  const setupA = (n = aRequest(), a = assessment()) => {
    respond.notifications = (rec) => (isUpdate(rec) ? {} : { data: n });
    respond.assessment_sessions = (rec) => (isUpdate(rec) ? { data: { ...a, ...arg(rec, 'update') } } : { data: a });
  };

  it("moves the assessment session to the request's time, marks it read and logs it", async () => {
    setupA();
    const r = await callA();
    expect(r.statusCode).toBe(200);
    expect(readBusy).toHaveBeenCalledWith(T1, '2026-12-09', '2026-12-11');
    expect(arg(updatesOf('assessment_sessions')[0], 'update')).toEqual(expect.objectContaining({
      scheduled_date: '2026-12-10', scheduled_time: '11:00:00', status: 'rescheduled', reschedule_count: 1,
    }));
    expect(updatesOf('notifications')[0].calls).toContainEqual(['eq', 'id', NID]);
    const fields = auditLogger.logAction.mock.calls.map((x) => x[0].details.field);
    expect(fields).toEqual(['scheduled_date', 'scheduled_time', 'status']);
    expect(auditLogger.logAction.mock.calls[0][0]).toEqual(expect.objectContaining({ resource: 'assessment_session', resourceId: AID }));
  });

  it('takes a date and time from the body over the request', async () => {
    setupA();
    await callA({ new_date: '2026-12-11', new_time: '15:00' });
    expect(arg(updatesOf('assessment_sessions')[0], 'update')).toEqual(expect.objectContaining({ scheduled_date: '2026-12-11', scheduled_time: '15:00:00' }));
  });

  it('refuses a taken slot', async () => {
    setupA();
    readBusy.mockResolvedValueOnce([{ date: '2026-12-10', start: 660, minutes: 50, source: 'session', id: 's9', key: 's|s9' }]);
    const r = await callA();
    expect(r.statusCode).toBe(409);
    expect(r.body).toMatchObject({ code: 'SLOT_TAKEN', conflicting_session_ids: ['s9'] });
    expect(updatesOf('assessment_sessions')).toHaveLength(0);
    expect(updatesOf('notifications')).toHaveLength(0);
  });

  it('refuses a handled request and a bad date', async () => {
    setupA(aRequest({ is_read: true }));
    expect((await callA()).statusCode).toBe(409);
    setupA(aRequest({ metadata: {} }));
    expect((await callA({ new_date: '10/12/2026', new_time: '11:00' })).statusCode).toBe(400);
  });
});

describe('route gate', () => {
  const gate = (role, method, path) => {
    const r = res();
    let passed = false;
    adminRouteGate({ user: { role }, method, path }, r, () => { passed = true; });
    return passed;
  };
  it('lets Operations answer requests like it reads them, and no other staff role', () => {
    expect(gate('operations', 'GET', '/reschedule-requests')).toBe(true);
    expect(gate('operations', 'PUT', `/reschedule-requests/${NID}`)).toBe(true);
    expect(gate('operations', 'PUT', `/reschedule-requests/assessment/${NID}/approve`)).toBe(true);
    expect(gate('operations', 'DELETE', `/reschedule-requests/${NID}`)).toBe(false);
    expect(gate('hr', 'PUT', `/reschedule-requests/${NID}`)).toBe(false);
    expect(gate('marketing', 'PUT', `/reschedule-requests/assessment/${NID}/approve`)).toBe(false);
    expect(gate('admin', 'PUT', `/reschedule-requests/${NID}`)).toBe(true);
  });
});
