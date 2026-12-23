/**
 * POST /api/admin/sessions/:id/complete logs the completion as an undoable change carrying
 * what the Undo needs (controllers/sessionController.completeSession, redesign S2.6).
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
  ['select', 'eq', 'in', 'order', 'limit', 'update', 'insert', 'delete', 'single', 'maybeSingle'].forEach((m) => {
    q[m] = (...args) => { rec.calls.push([m, ...args]); return q; };
  });
  q.then = (resolve, reject) => Promise.resolve(answer()).then(resolve, reject);
  return q;
};
jest.mock('../config/supabase', () => ({ supabaseAdmin: { from: (t) => chain(t), rpc: (...a) => require('./support/rpcAsWrites.cjs')(chain)(...a) }, supabase: {} }));
jest.mock('../utils/auditLogger', () => ({ logAction: jest.fn(async () => ({ success: true })) }));
jest.mock('../services/commissionCalculationService', () => ({ calculateAndRecordCommission: jest.fn(async () => ({ id: 'ch-new' })) }));

const auditLogger = require('../utils/auditLogger');
const commissionService = require('../services/commissionCalculationService');
const { completeSession } = require('../controllers/sessionController');

const ADMIN = { id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', email: 'admin@koott.test', role: 'admin', first_name: 'Ad' };
const SID = '11111111-1111-1111-1111-111111111111';
const res = () => {
  const r = { statusCode: 200, body: null, locals: {} };
  r.status = (code) => { r.statusCode = code; return r; };
  r.json = (b) => { r.body = b; return r; };
  return r;
};
const before = (extra = {}) => ({
  id: SID, status: 'booked', session_type: 'individual', scheduled_date: '2026-12-07', completion_date: null,
  psychologist_id: 'p1', client: { id: 'c1', user_id: 'u1' }, ...extra,
});
const isUpdate = (rec) => rec.calls.some((x) => x[0] === 'update');
const setup = ({ s = before(), paid = true, existingCommission = [], faStatus = 'booked' } = {}) => {
  let stored = s;
  respond.sessions = (rec) => {
    if (isUpdate(rec)) stored = { ...s, status: 'completed', payment_status: paid ? 'paid' : 'pending' };
    return { data: stored };
  };
  respond.commission_history = { data: existingCommission };
  respond.notifications = { data: [{ id: 'n-1' }] };
  respond.free_assessments = (rec) => (isUpdate(rec) ? {} : { data: [{ status: faStatus }] });
};
const call = async (body = {}) => {
  const r = res();
  await completeSession({ user: ADMIN, params: { sessionId: SID }, body, originalUrl: `/api/admin/sessions/${SID}/complete`, method: 'POST', headers: {} }, r);
  return r;
};
const loggedDetails = () => auditLogger.logAction.mock.calls.map((c) => c[0]).filter((a) => a.action === 'RECORD_CHANGED').map((a) => a.details);

beforeEach(() => { queries = []; respond = {}; jest.clearAllMocks(); jest.spyOn(console, 'log').mockImplementation(() => {}); });
afterEach(() => { console.log.mockRestore(); });

describe('POST /admin/sessions/:id/complete — undoable change', () => {
  it('logs the previous status with the commission and notification it created', async () => {
    setup();
    const r = await call({ summary: 'Went well' });
    expect(r.statusCode).toBe(200);
    expect(commissionService.calculateAndRecordCommission).toHaveBeenCalled();
    expect(loggedDetails()).toEqual([{
      field: 'status', from: 'booked', to: 'completed', via: 'complete', undoable: true,
      prev_completion_date: null, commission_id: 'ch-new', notification_id: 'n-1',
    }]);
    // No text from the completion form goes to the audit trail
    expect(JSON.stringify(loggedDetails())).not.toMatch(/Went well/);
  });

  it('does not claim a commission row that was already there', async () => {
    setup({ existingCommission: [{ id: 'ch-old' }] });
    await call();
    expect(loggedDetails()[0].commission_id).toBeNull();
  });

  it('records no commission when the session is unpaid', async () => {
    setup({ paid: false });
    await call();
    expect(commissionService.calculateAndRecordCommission).not.toHaveBeenCalled();
    expect(loggedDetails()[0].commission_id).toBeNull();
  });

  it('keeps the free-assessment status it replaced', async () => {
    setup({ s: before({ session_type: 'free_assessment', completion_date: '2026-12-01' }), paid: false, faStatus: 'booked' });
    await call();
    expect(loggedDetails()[0]).toEqual(expect.objectContaining({ prev_free_assessment_status: 'booked', prev_completion_date: '2026-12-01' }));
  });

  it('logs nothing when the session is already completed', async () => {
    setup({ s: before({ status: 'completed' }) });
    const r = await call();
    expect(r.statusCode).toBe(400);
    expect(loggedDetails()).toHaveLength(0);
  });
});
