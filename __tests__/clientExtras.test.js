/**
 * The Koott 2.0 Payments list only shows money that was actually taken (a failed
 * attempt used to show up as "Paid"), and it says what was bought and from whom.
 * A session rating saves with a single star tap: the written feedback is optional
 * (utils/sessionFeedback.js, used by clientController.submitSessionFeedback).
 */

// Answers lookups from per-table fixtures.
let tables = {};
const chain = (table) => {
  const result = () => ({ data: tables[table] ?? null, error: null });
  const q = {
    select: () => q,
    eq: () => q,
    in: () => q,
    not: () => q,
    order: () => q,
    limit: () => q,
    single: async () => result(),
    maybeSingle: async () => result(),
    then: (resolve) => resolve(result()),
  };
  return q;
};
jest.mock('../config/supabase', () => ({ supabaseAdmin: { from: (t) => chain(t) }, supabase: {} }));

const { wasPaid, planLabelOf, shapePayment, getPayments, cleanNote } = require('../controllers/clientExtrasController');
const { parseSessionFeedback } = require('../utils/sessionFeedback');

const res = () => {
  const r = { statusCode: 200, body: null };
  r.status = (c) => { r.statusCode = c; return r; };
  r.json = (b) => { r.body = b; return r; };
  return r;
};

beforeEach(() => { tables = {}; });

describe('payments filter and state', () => {
  it('drops pending and failed rows, keeps paid ones', () => {
    expect(wasPaid({ status: 'pending' })).toBe(false);
    expect(wasPaid({ status: 'failed' })).toBe(false);
    expect(wasPaid({ status: 'failure' })).toBe(false);
    expect(wasPaid({ status: 'success' })).toBe(true);
    expect(wasPaid({ status: 'refunded' })).toBe(true);
    expect(wasPaid({ status: 'cash' })).toBe(true);
  });

  it('labels the plan from the package, else the payment row', () => {
    expect(planLabelOf({}, { session_count: 3, package_type: 'package' })).toBe('3 session pack');
    expect(planLabelOf({}, { session_count: 3, package_type: 'couple_package_3' })).toBe('3 session couple pack');
    expect(planLabelOf({ session_type: 'individual' }, null)).toBe('1 session');
    expect(planLabelOf({ session_type: 'couple' }, null)).toBe('1 couple session');
  });

  it('maps refunds to a state', () => {
    const p = { id: 'P1', amount: 1000, status: 'success' };
    expect(shapePayment(p, []).state).toBe('paid');
    expect(shapePayment(p, [{ status: 'pending', amount_refunded: 0 }]).state).toBe('refund_pending');
    expect(shapePayment(p, [{ status: 'completed', amount_refunded: 1000 }]).state).toBe('refunded');
    expect(shapePayment(p, [{ status: 'completed', amount_refunded: 400 }]).state).toBe('part_refunded');
    expect(shapePayment({ ...p, status: 'refunded' }, []).state).toBe('refunded');
  });

  it('lists only the successful payment, with plan and therapist', async () => {
    tables = {
      payments: [
        { id: 'P1', status: 'success', amount: 2400, razorpay_order_id: 'order_A', session_id: 'S1', package_id: 'K1', psychologist_id: 'T1', created_at: '2026-12-01' },
        { id: 'P2', status: 'failed', amount: 2400, razorpay_order_id: 'order_B', psychologist_id: 'T1', created_at: '2026-12-01' },
      ],
      refund_requests: [],
      packages: [{ id: 'K1', session_count: 3, package_type: 'package' }],
      psychologists: [{ id: 'T1', first_name: 'Irene', last_name: 'Cherian' }],
    };
    const r = res();
    await getPayments({ user: { client_id: 'C1' } }, r);
    expect(r.statusCode).toBe(200);
    const list = r.body.data.payments;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      id: 'P1', amount: 2400, state: 'paid', order_id: 'order_A',
      plan_label: '3 session pack', therapist_name: 'Irene Cherian', session_id: 'S1',
    });
  });
});

describe('session rating rule', () => {
  it('accepts a rating with no written feedback', () => {
    expect(parseSessionFeedback({ rating: 4 })).toEqual({ rating: 4, feedback: null });
    expect(parseSessionFeedback({ rating: '4', feedback: '  ' })).toEqual({ rating: 4, feedback: null });
  });
  it('keeps the words when given', () => {
    expect(parseSessionFeedback({ rating: 5, feedback: ' Felt heard ' })).toEqual({ rating: 5, feedback: 'Felt heard' });
  });
  it('still requires a rating', () => {
    expect(parseSessionFeedback({ feedback: 'Good' }).error).toBeTruthy();
    expect(parseSessionFeedback({}).error).toBeTruthy();
  });
  it('rejects a rating outside 1-5', () => {
    expect(parseSessionFeedback({ rating: 6 }).error).toBeTruthy();
    expect(parseSessionFeedback({ rating: 0 }).error).toBeTruthy();
    expect(parseSessionFeedback({ rating: 2.5 }).error).toBeTruthy();
  });
});

describe('client note before a session', () => {
  it('trims the note', () => {
    expect(cleanNote('  Feeling low  ')).toEqual({ ok: true, value: 'Feeling low' });
  });
  it('clears on empty or whitespace', () => {
    expect(cleanNote('')).toEqual({ ok: true, value: null });
    expect(cleanNote('   \n ')).toEqual({ ok: true, value: null });
  });
  it('takes 1000 characters and refuses 1001', () => {
    expect(cleanNote('a'.repeat(1000))).toEqual({ ok: true, value: 'a'.repeat(1000) });
    expect(cleanNote('a'.repeat(1001))).toMatchObject({ ok: false, status: 400 });
  });
  it('counts length after trimming', () => {
    expect(cleanNote(`  ${'a'.repeat(1000)}  `).ok).toBe(true);
  });
  it('refuses anything that is not text', () => {
    expect(cleanNote(5)).toMatchObject({ ok: false, status: 400 });
    expect(cleanNote(undefined)).toMatchObject({ ok: false, status: 400 });
    expect(cleanNote(null)).toMatchObject({ ok: false, status: 400 });
  });
});
