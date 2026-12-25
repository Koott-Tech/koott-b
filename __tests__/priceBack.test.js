/**
 * Story 5.8, criterion 15: when a reopened session gets its price back and, above all, when not.
 * "Not known" is never taken for "nothing was refunded". From a real order over HTTP, on Postgres,
 * the same rules are in deploy/local-aws/guardsPrice.js; here is what cannot be made to happen there.
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const mockRazorpay = jest.fn();
jest.mock('razorpay', () => mockRazorpay);
const mockSchema = { ready: false };
jest.mock('../utils/schemaReady', () => ({ schemaReady: async () => mockSchema.ready }));
jest.mock('../utils/auditLogger', () => ({ logAction: jest.fn(async () => ({ success: true })), logRequest: jest.fn(async () => {}) }));

require('./support/journeyApp.cjs').setTestEnv();
process.env.RAZORPAY_TEST_WEBHOOK_SECRET = 'webhook-test-only';
const fake = require('./support/fakeSupabase.cjs');
const auditLogger = require('../utils/auditLogger');
const { priceOnReturn, priceBefore, noteOutsideRefunds } = require('../utils/priceBack');

const ago = (days) => new Date(Date.now() - days * 864e5).toISOString();
const [S, PAY, OTHER] = ['5e550000-0000-4000-8000-000000000001', '5e550000-0000-4000-8000-000000000002', '5e550000-0000-4000-8000-000000000003'];
const session = (more = {}) => ({ id: S, client_id: 'c1', package_id: null, package_group_id: null, status: 'cancelled', price: 0, payment_id: PAY, updated_at: ago(1), ...more });
const entry = (changes, more = {}) => ({ id: 'log-1', action: 'SESSION_UPDATED', resource: 'session', resource_id: S, timestamp: ago(1), details: { changes, via: 'edit' }, ...more });
const CANCELLED = entry({ price: { from: 1000, to: 0 }, status: { from: 'booked', to: 'cancelled' } });
const PAID = { id: PAY, session_id: S, amount: 1000, status: 'success', payment_method: 'razorpay', razorpay_payment_id: 'pay_1', razorpay_order_id: 'order_1', created_at: ago(5), notes: null };
const request = (more) => ({ id: 'r1', session_id: S, payment_id: PAY, razorpay_payment_id: 'pay_1', status: 'pending', razorpay_status: null, ...more });
const outside = (id, state) => ({ id: `o-${id}-${state}`, action: 'REFUND_OUTSIDE_SEEN', resource: 'payment', resource_id: 'pay_1', timestamp: ago(1), details: { refund_id: id, state } });
const seed = ({ log = [CANCELLED], payment = {}, requests = [], ...more } = {}) => fake.reset({ sessions: [session()], audit_logs: log, payments: payment ? [{ ...PAID, ...payment }] : [], refund_requests: requests, client_packages: [], ...more });
const ask = async (patch = { status: 'booked' }, s = session()) => { const r = await priceOnReturn(s, patch); return r && (r.patch.price ?? r.answer?.code ?? r.details.code); };

beforeEach(() => { mockSchema.ready = false; jest.clearAllMocks(); jest.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => { expect(mockRazorpay).not.toHaveBeenCalled(); });

it('the price the change log has, saved only on the row as it was read', async () => {
  seed();
  const r = await priceOnReturn(session({ updated_at: 'X' }), { status: 'booked' });
  expect(r).toEqual({
    patch: { price: 1000 }, was: { status: 'cancelled', updated_at: 'X' }, details: { restored: true, price: 1000, recorded_in: 'log-1' },
    answer: { restored: true, price: 1000, message: expect.stringContaining('₹1,000') },
  });
});

it.each([
  ['the session\'s own open request, which coming back withdraws', { requests: [request()] }, 1000],
  ['one that Razorpay refused', { requests: [request({ status: 'failed', razorpay_status: 'refused' })] }, 1000],
  ['one that was closed without a refund', { requests: [request({ status: 'rejected' })] }, 1000],
  ['a payment in cash', { payment: { payment_method: 'cash', razorpay_payment_id: null, razorpay_order_id: null } }, 1000],
  ['a dashboard refund that failed, whatever came first', { log: [CANCELLED, outside('x', 'failed'), outside('x', 'created')] }, 1000],
  ['refunded', { requests: [request({ status: 'refunded' })] }, 'REFUNDED'],
  ['the payment reads refunded', { payment: { status: 'refunded' } }, 'REFUNDED'],
  ['a dashboard refund', { log: [CANCELLED, outside('x', 'created'), outside('x', 'processed')] }, 'REFUNDED'],
  ['a dashboard refund on its way beside a failed one', { log: [CANCELLED, outside('x', 'failed'), outside('y', 'created')] }, 'REFUND_UNDER_WAY'],
  ['on its way', { requests: [request({ status: 'processing' })] }, 'REFUND_UNDER_WAY'],
  ['another session of the same payment has an open request', { requests: [request({ session_id: OTHER })] }, 'REFUND_UNDER_WAY'],
  ['a try whose outcome is not known', { requests: [request({ status: 'failed', razorpay_status: 'unknown' })] }, 'REFUND_NOT_KNOWN'],
  ['a person did not find it at Razorpay', { requests: [request({ razorpay_status: 'not_sent' })] }, 'REFUND_NOT_KNOWN'],
  ['a state nobody knows here', { requests: [request({ status: 'something new' })] }, 'REFUND_NOT_KNOWN'],
  ['no payment is found', { payment: null }, 'REFUND_NOT_KNOWN'],
  ['the payment never came through', { payment: { status: 'pending' } }, 'REFUND_NOT_KNOWN'],
  ['a Razorpay payment without its number', { payment: { razorpay_payment_id: null } }, 'REFUND_NOT_KNOWN'],
  ['a payment older than the change log is kept', { payment: { created_at: ago(366) } }, 'REFUND_NOT_KNOWN'],
  ['only a no-show fee was paid', { payment: { notes: 'No-show reschedule fee', payment_method: 'cash' } }, 'REFUND_NOT_KNOWN'],
  ['the ₹0 is not recorded, but it was paid for', { log: [] }, 'NO_RECORD'],
  ['finance typed an amount after it', { log: [CANCELLED, entry(undefined, { id: 'f', action: 'SESSION_COMMISSION_UPDATED', timestamp: ago(0), details: { session_amount: 0 } })] }, 'NO_RECORD'],
  ['it went to another client since', { log: [CANCELLED, entry({ client_id: { from: 'c0', to: 'c1' } }, { id: 'm', timestamp: ago(0) })] }, 'MOVED'],
  ['neither recorded nor paid: it was free', { log: [], payment: null }, null],
  ['₹0 typed for itself', { log: [entry({ price: { from: 1000, to: 0 } })] }, null],
  ['₹0 typed while putting back', { log: [CANCELLED, { ...entry({ status: { from: 'cancelled', to: 'booked' } }, { id: 't', timestamp: ago(0) }), details: { changes: {}, price_back: { code: 'TYPED' } } }] }, null],
])('%s', async (_name, given, want) => { seed(given); expect(await ask()).toBe(want); });

it.each([
  ['the price it had', {}, 1000],
  ['its own open request, which a no-show withdraws too', { requests: [request()] }, 1000],
  ['refunded', { requests: [request({ status: 'refunded' })] }, 'REFUNDED'],
  ['not known', { requests: [request({ status: 'failed', razorpay_status: 'unknown' })] }, 'REFUND_NOT_KNOWN'],
  ['it was free', { log: [], payment: null }, null],
])('set to a no-show: %s', async (_name, given, want) => { seed(given); expect(await ask({ status: 'no_show' })).toBe(want); });

it.each(['audit_logs', 'client_packages', 'payments', 'refund_requests'])('when %s cannot be read, the price stays ₹0 and staff read why', async (table) => {
  seed();
  fake.failNext(table, 'select', { code: 'XX000', message: 'boom' });
  const s = session({ package_group_id: 'g1' });
  const r = await priceOnReturn(s, { status: 'booked' });
  expect(r.patch).toEqual({});
  expect(r.answer).toEqual({ restored: false, code: 'REFUND_NOT_KNOWN', message: expect.stringMatching(/stays ₹0.*not certain/) });
});

it('Razorpay tells nothing without the secret of its notices', async () => {
  seed();
  const config = require('../config/razorpay');
  const real = config.getRazorpayConfig;
  config.getRazorpayConfig = () => ({ ...real(), webhookSecret: '' });
  try { expect(await ask()).toBe('REFUND_NOT_KNOWN'); } finally { config.getRazorpayConfig = real; }
});

it('what the old system set to ₹0, or was paid through it, is never put right here', async () => {
  mockSchema.ready = true;
  seed({ old_system_handover: [{ opened_at: ago(0.5) }] });
  expect(await ask()).toBe('NO_RECORD');
  seed({ old_system_handover: [{ opened_at: ago(3) }] });
  expect(await ask()).toBe('REFUND_NOT_KNOWN');
  seed({ old_system_handover: [{ opened_at: ago(9) }] });
  expect(await ask()).toBe(1000);
});

it('only on the way back, without a price in the edit, from a price of ₹0', async () => {
  seed();
  expect(await ask({ status: 'no_show' }, session({ status: 'booked' }))).toBeNull();
  expect(await ask({ status: 'no_show' }, session({ status: 'no_show' }))).toBeNull();
  expect(await ask({ notes: 'x' })).toBeNull();
  expect(await ask({ status: 'booked', price: 700 })).toBeNull();
  expect(await ask({ status: 'booked', price: 0 })).toBe('TYPED');
  expect(await ask({ status: 'booked' }, session({ price: 700 }))).toBeNull();
  expect(await ask({ status: 'rescheduled' }, session({ status: 'booked' }))).toBeNull();
  expect(await ask({ status: 'booked', client_id: 'c2' })).toBe('MOVED');
});

it('an undo takes back only the price that came back by itself', () => {
  const row = { details: { price_back: 1000 } };
  expect(priceBefore(session({ status: 'booked', price: 1000 }), row).patch).toEqual({ price: 0 });
  expect(priceBefore(session({ status: 'booked', price: 700 }), row)).toBeNull();
  expect(priceBefore(session({ status: 'booked', price: 1000 }), { details: {} })).toBeNull();
});

it('a refund from outside is written down once for each state, and Razorpay hears when it was not', async () => {
  seed({ log: [outside('x', 'created')] });
  await noteOutsideRefunds('pay_1', [{ id: 'x', status: 'created', amount: 400 }]);
  expect(auditLogger.logAction).not.toHaveBeenCalled();
  await noteOutsideRefunds('pay_1', [{ id: 'x', status: 'processed', amount: 400 }]);
  expect(auditLogger.logAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'REFUND_OUTSIDE_SEEN', resourceId: 'pay_1', details: { refund_id: 'x', amount: 400, state: 'processed' } }));
  auditLogger.logAction.mockResolvedValueOnce({ success: false });
  await expect(noteOutsideRefunds('pay_1', [{ id: 'z', status: 'processed' }])).rejects.toThrow(/could not be written down/);
});
