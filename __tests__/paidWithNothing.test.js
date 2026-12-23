/**
 * Story 5.8: a payment is never `success` without a session, a refund request or a task. The
 * stops at every write, on Postgres with real programs, are in deploy/local-aws/guardsStops.js.
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const mockRecover = jest.fn();
jest.mock('../utils/razorpayRecovery', () => ({ recoverIfPaid: mockRecover }));
const mockFetch = jest.fn();
jest.mock('../config/razorpay', () => ({ ...jest.requireActual('../config/razorpay'), getRazorpayInstance: () => ({ payments: { fetch: mockFetch } }) }));

const fake = require('./support/fakeSupabase.cjs');
const { runRecoveryJob } = require('../jobs/recoveryJob');

const minutesAgo = (n) => new Date(Date.now() - n * 60e3).toISOString();
const day = (n) => new Date(Date.now() + 330 * 60e3 + n * 864e5).toISOString().slice(0, 10);
const PAY = '0e2e0000-0000-4000-8000-000000000110';
const seed = ({ payment = {}, lock = {}, ...tables } = {}) => fake.reset({
  payments: [{ id: PAY, status: 'success', session_id: null, plan_id: null, amount: 1500, razorpay_order_id: 'order_1', razorpay_payment_id: 'pay_1', completed_at: minutesAgo(10), ...payment }],
  slot_locks: lock ? [{ id: 'l1', order_id: 'order_1', status: 'EXPIRED', scheduled_date: day(3), scheduled_time: '11:00:00', updated_at: minutesAgo(10), ...lock }] : [],
  sessions: [], refund_requests: [], client_packages: [], assessment_sessions: [], tasks: [], teams: [{ id: '0e2e0000-0000-4000-8000-000000000130', name: 'Finance' }], ...tables,
});
const tasks = () => fake.rows('tasks').map((t) => [t.title, t.auto_key]);
const ONE_TASK = [['Paid, but nothing was booked or refunded: ₹1,500', `paid-nothing:${PAY}`]];

beforeEach(() => {
  mockRecover.mockReset().mockResolvedValue({ state: 'captured' });
  mockFetch.mockReset().mockResolvedValue({ amount: 150000, amount_refunded: 0 });
  ['log', 'warn', 'error'].forEach((k) => jest.spyOn(console, k).mockImplementation(() => {}));
});
afterEach(() => jest.restoreAllMocks());

it.each(['SLOT_HELD', 'PAYMENT_PENDING', 'EXPIRED', 'FAILED', 'RECOVERY_FAILED'])('paid ten minutes ago with nothing, its hold %s: once more through the notice’s own path, no task', async (status) => {
  seed({ lock: { status } });
  expect(await runRecoveryJob()).toMatchObject({ success: true });
  expect(mockRecover.mock.calls).toEqual([['order_1']]);
  expect(tasks()).toEqual([]);
});

it.each([
  ['older than two hours', { payment: { completed_at: minutesAgo(125) } }],
  ['no held time', { lock: null }],
  ['a time that has passed', { lock: { scheduled_date: day(-1) } }],
  ['an assessment that is still only reserved', { payment: { razorpay_params: { notes: { assessmentSessionId: 'a1' } } }, assessment_sessions: [{ id: 'a1', status: 'reserved', payment_id: null }] }],
])('%s: one task for Finance, once, and nothing by itself', async (_n, state) => {
  seed(state);
  await runRecoveryJob();
  await runRecoveryJob();
  expect(tasks()).toEqual(ONE_TASK);
  expect(mockRecover).not.toHaveBeenCalled();
});

it.each([
  ['an assessment of the old system: booked, linked nowhere', { payment: { razorpay_params: { notes: { assessmentSessionId: 'a1' } } }, assessment_sessions: [{ id: 'a1', status: 'booked', payment_id: null }] }],
  ['an assessment that koott-b does not have', { payment: { razorpay_params: { notes: { assessmentSessionId: 'a1' } } } }],
  ['an assessment that is not named', { payment: { razorpay_params: { notes: { assessmentType: 'assessment' } } } }],
  ['it has a refund request', { refund_requests: [{ id: 'r1', payment_id: PAY, status: 'rejected' }] }],
  ['it has a purchase', { client_packages: [{ id: 'c1', payment_id: PAY }] }],
  ['it has an assessment', { assessment_sessions: [{ id: 'a1', payment_id: PAY }] }],
  ['its session was deleted by staff', { lock: { status: 'SESSION_CREATED' } }],
  ['it is a minute old', { payment: { completed_at: minutesAgo(1) } }],
  ['it is over a week old', { payment: { completed_at: minutesAgo(8 * 1440) } }],
  ['it bought a plan', { payment: { plan_id: 'plan' } }],
  ['it was entered by staff', { payment: { razorpay_order_id: null } }],
  ['it was refunded', { payment: { status: 'refunded' } }],
  ['booking-recovery is still trying', { lock: { status: 'PAYMENT_SUCCESS', updated_at: minutesAgo(1441) } }],
])('left alone: %s', async (_n, state) => {
  seed(state);
  await runRecoveryJob();
  expect(tasks()).toEqual([]);
  expect(mockRecover).not.toHaveBeenCalled();
});

it.each([
  ['its hold EXPIRED', {}],
  ['its hold SESSION_CREATED', { lock: { status: 'SESSION_CREATED' } }],
  ['without a hold', { lock: null }],
  ['its time passed', { lock: { scheduled_date: day(-3) } }],
  ['its session cancelled', {}, 'canceled'],
  ['more than two hours ago', { payment: { completed_at: minutesAgo(125) } }],
])('its session is there and not yet written on it, %s: finished by the same path, no task', async (_n, state, status = 'booked') => {
  seed({ ...state, sessions: [{ id: 's1', payment_id: PAY, status }] });
  mockRecover.mockImplementation(async () => { fake.table('payments')[0].session_id = 's1'; });
  await runRecoveryJob();
  expect(mockRecover.mock.calls).toEqual([['order_1']]);
  expect(tasks()).toEqual([]);
});

it('its session is there and it still cannot be finished after two hours: tried again, and one task', async () => {
  seed({ payment: { completed_at: minutesAgo(125) }, sessions: [{ id: 's1', payment_id: PAY, status: 'booked' }] });
  await runRecoveryJob();
  await runRecoveryJob();
  expect(mockRecover).toHaveBeenCalledTimes(2);
  expect(tasks()).toEqual([['Paid and booked, but not finished: ₹1,500', `paid-nothing:${PAY}`]]);
});

it.each([
  ['nothing', 0, 'Paid, but nothing was booked or refunded: ₹1,500', /no session and no refund/],
  ['a part', 50000, 'Paid, but nothing was booked: ₹1,500', /₹500 of it was already sent back/],
  ['the whole', 150000, 'Paid and sent back, nothing was booked: ₹1,500', /whole payment was already sent back/],
])('%s was sent back in the dashboard: the task says so', async (_n, back, title, details) => {
  seed({ payment: { completed_at: minutesAgo(125) } });
  mockFetch.mockResolvedValue({ amount: 150000, amount_refunded: back });
  await runRecoveryJob();
  expect(fake.rows('tasks')).toEqual([expect.objectContaining({ title, details: expect.stringMatching(details) })]);
  if (back) expect(fake.rows('tasks')[0].details).not.toMatch(/no refund/);
});

it('Razorpay cannot be asked: the next run tries again', async () => {
  seed();
  mockRecover.mockRejectedValue(new Error('no answer'));
  expect(await runRecoveryJob()).toMatchObject({ success: true });
  await runRecoveryJob();
  expect(mockRecover).toHaveBeenCalledTimes(2);
  expect(tasks()).toEqual([]);
});

it('the payments cannot be read: the run says it failed', async () => {
  seed();
  fake.failNext('payments', 'select', { code: '57014', message: 'timeout' });
  expect(await runRecoveryJob()).toMatchObject({ success: false, errors: 1 });
});

/** The jobs repair a stop in between, but only while they run: the order itself leaves it to be found. */
describe('what follows the session: its package, then its payment, and the hold last', () => {
  const finish = () => {
    const at = { client_id: 'c', psychologist_id: 'p', scheduled_date: day(3), scheduled_time: '11:00:00' };
    seed({
      payment: { ...at, package_id: 'pack', session_type: 'Package Session' }, lock: { ...at, status: 'PAYMENT_SUCCESS' },
      sessions: [{ id: 's1', payment_id: PAY, status: 'booked', package_id: 'pack', ...at }],
      packages: [{ id: 'pack', package_type: 'package_3', session_count: 3, price: 1500 }],
    });
    return () => require('../services/sessionCreationService').createSessionFromSlotLock(fake.rows('slot_locks')[0]);
  };
  const wrote = (table) => fake.log.findIndex((l) => l.table === table && ['insert', 'update', 'upsert'].includes(l.op));

  it('in this order', async () => {
    expect(await finish()()).toMatchObject({ success: true, alreadyExists: true });
    expect(wrote('client_packages')).toBeGreaterThan(-1);
    expect(wrote('payments')).toBeGreaterThan(wrote('client_packages'));
    expect(wrote('slot_locks')).toBeGreaterThan(wrote('payments'));
    expect([fake.rows('payments')[0].session_id, fake.rows('slot_locks')[0].status]).toEqual(['s1', 'SESSION_CREATED']);
  });

  it('a payment that could not be written leaves the hold for booking-recovery', async () => {
    const run = finish();
    fake.failNext('payments', 'update', { code: '57014', message: 'timeout' });
    await run();
    expect(fake.rows('slot_locks')[0].status).toBe('PAYMENT_SUCCESS');
  });

  it.each([['client_packages', 'insert'], ['packages', 'select'], ['sessions', 'update']])('a purchase that could not be recorded (%s %s) stops before the payment', async (table, op) => {
    const run = finish();
    fake.failNext(table, op, { code: '57014', message: 'timeout' });
    expect(await run()).toMatchObject({ success: true });
    expect([fake.rows('payments')[0].session_id, fake.rows('slot_locks')[0].status]).toEqual([null, 'PAYMENT_SUCCESS']);
    expect(await run()).toMatchObject({ success: true });
    expect([fake.rows('payments')[0].session_id, fake.rows('slot_locks')[0].status]).toEqual(['s1', 'SESSION_CREATED']);
    expect(fake.rows('client_packages')).toHaveLength(1);
    expect(fake.rows('sessions')[0].package_group_id).toBe(fake.rows('client_packages')[0].id);
  });
});
