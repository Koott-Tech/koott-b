/**
 * A failed Razorpay attempt must not end the order: the client can retry on the
 * same order, and a successful retry has to become a booking. Before this, the
 * first failed attempt marked the payment failed and released the slot, so the
 * retry took the money and booked nothing.
 */

// Records every write the handler makes, and answers the one payment lookup.
const writes = [];
let paymentRow;
const chain = (table) => {
  const q = {
    _table: table,
    select: () => q,
    eq: () => q,
    in: () => q,
    single: async () => ({ data: paymentRow, error: paymentRow ? null : { code: 'PGRST116' } }),
    maybeSingle: async () => ({ data: paymentRow, error: null }),
    update: (data) => { writes.push({ table, data }); return q; },
    then: (resolve) => resolve({ data: null, error: null }),
  };
  return q;
};

jest.mock('../config/supabase', () => ({ supabaseAdmin: { from: (t) => chain(t) }, supabase: {} }));
const mockRelease = jest.fn(async () => ({ success: true, released: true }));
jest.mock('../services/slotLockService', () => ({
  ...jest.requireActual('../services/slotLockService'),
  releaseSlotLock: (...a) => mockRelease(...a),
}));
jest.mock('../utils/emailService', () => ({ sendEmail: jest.fn(async () => ({})) }));

const { classifyFailedAttempt } = require('../utils/paymentAttempts');
const { handlePaymentFailure } = require('../controllers/paymentController');

const res = () => {
  const r = { statusCode: 200, body: null };
  r.status = (c) => { r.statusCode = c; return r; };
  r.json = (b) => { r.body = b; return r; };
  return r;
};
const attempt = (paymentId) => ({
  razorpay_order_id: 'order_TEST',
  error: { code: 'BAD_REQUEST_ERROR', description: 'Payment cancelled', metadata: { payment_id: paymentId, order_id: 'order_TEST' } },
});

beforeEach(() => { writes.length = 0; mockRelease.mockClear(); });

// The payer, signed in (story 12.2: the route needs a login, and only the payer's order is theirs).
const payer = { id: 'u1', role: 'client', client_id: 'c1' };

describe('classifyFailedAttempt', () => {
  it('records a failed attempt on a pending payment', () => {
    expect(classifyFailedAttempt({ status: 'pending' }, attempt('pay_1'))).toBe('record');
  });
  it('treats the same attempt twice as a duplicate', () => {
    const row = { status: 'pending', razorpay_response: attempt('pay_1') };
    expect(classifyFailedAttempt(row, attempt('pay_1'))).toBe('duplicate');
  });
  it('records a second, different attempt on the same order', () => {
    const row = { status: 'pending', razorpay_response: attempt('pay_1') };
    expect(classifyFailedAttempt(row, attempt('pay_2'))).toBe('record');
  });
  it('leaves a paid payment alone (a late failure callback cannot undo it)', () => {
    expect(classifyFailedAttempt({ status: 'success' }, attempt('pay_1'))).toBe('final');
  });
  it('leaves an already-failed payment alone', () => {
    expect(classifyFailedAttempt({ status: 'failed' }, attempt('pay_1'))).toBe('final');
  });
  it('handles a missing record', () => {
    expect(classifyFailedAttempt(null, attempt('pay_1'))).toBe('final');
  });
});

describe('POST /payment/failure', () => {
  it('keeps the payment pending and the slot held after a failed attempt', async () => {
    paymentRow = { id: 'p1', client_id: 'c1', status: 'pending', transaction_id: 'TXN_1', razorpay_response: null };
    const r = res();
    await handlePaymentFailure({ body: attempt('pay_1'), user: payer }, r);

    expect(mockRelease).not.toHaveBeenCalled();
    const paymentWrites = writes.filter((w) => w.table === 'payments');
    expect(paymentWrites).toHaveLength(1);
    expect(paymentWrites[0].data).toEqual({ razorpay_response: attempt('pay_1') });
    expect(paymentWrites[0].data.status).toBeUndefined();
    expect(writes.some((w) => w.table === 'sessions')).toBe(false);
  });

  it('does not touch a payment that already succeeded', async () => {
    paymentRow = { id: 'p1', client_id: 'c1', status: 'success', transaction_id: 'TXN_1' };
    const r = res();
    await handlePaymentFailure({ body: attempt('pay_9'), user: payer }, r);

    expect(writes).toHaveLength(0);
    expect(mockRelease).not.toHaveBeenCalled();
    expect(r.body.duplicate).toBe(true);
  });

  it('ignores the same attempt posted twice', async () => {
    paymentRow = { id: 'p1', client_id: 'c1', status: 'pending', transaction_id: 'TXN_1', razorpay_response: attempt('pay_1') };
    const r = res();
    await handlePaymentFailure({ body: attempt('pay_1'), user: payer }, r);

    expect(writes).toHaveLength(0);
    expect(r.body.duplicate).toBe(true);
  });
});
