/**
 * Story 5.8, criteria 1 to 7: one cancelled session of a package, through HTTP.
 *
 * Made-up people. Ravi pays ₹3,900 for a package of 3 (A1, A2, A3; A2 and A3 have no price or
 * payment of their own); Meera pays ₹4,000 for 3 after a coupon of ₹500; Sara's ₹1,500 single
 * session is in moneyRefunds.test.js. No network: Supabase is in memory, Razorpay is a stand-in.
 * The database functions themselves are proved on Postgres (deploy/local-aws/guardsProof.js).
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const mockRzp = { orders: { create: jest.fn() }, payments: { fetch: jest.fn(), refund: jest.fn(), fetchMultipleRefund: jest.fn() } };
jest.mock('razorpay', () => jest.fn(() => mockRzp));
const mockEmail = { sendEmail: jest.fn(async () => ({})), sendCancellationNotification: jest.fn(async () => ({})) };
jest.mock('../utils/emailService', () => mockEmail);
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/whatsapp', () => stub());
jest.mock('../utils/meetLinkService', () => stub());
jest.mock('../utils/userInteractionLogger', () => stub());
jest.mock('../services/sessionReminderService', () => stub());
jest.mock('../services/receiptService', () => stub());
jest.mock('../analytics/analytics.service', () => stub());
jest.mock('../utils/leads', () => stub());
jest.mock('../utils/auditLogger', () => stub());

const path = require('path');
const journey = require('./support/journeyApp.cjs');

journey.setTestEnv();
process.env.REFUND_EMAILS = 'on';

const request = require('supertest');
const fake = require('./support/fakeSupabase.cjs');

const { IDS } = journey;
const quiet = jest.spyOn(console, 'log').mockImplementation(() => {});
const app = journey.buildApp({
  '/api/payment': require('../routes/payment'),
  '/api/clients': journey.requireWithoutBabel(path.join(__dirname, '../routes/clients.js'), require, [path.join(__dirname, '../controllers/clientController.js')]),
  '/api/refunds': require('../routes/refunds'),
  '/api/admin': require('../routes/admin'),
});
quiet.mockRestore();
const { shareOf, packageOf } = require('../utils/packageRefunds');
const packageService = require('../services/packageService');

const as = (id, role) => (r) => r.set('Authorization', `Bearer ${journey.tokenFor(id, role)}`);
const asClient = as(IDS.user, 'client');
const asOps = as(IDS.ops, 'operations');
const ADMIN = '0e2e0000-0000-4000-8000-0000000000ad';
const asAdmin = as(ADMIN, 'admin');

const id = (n) => `0e2e0000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [A1, A2, A3] = [id(101), id(102), id(103)];
const [PAY, PACKAGE, PURCHASE] = [id(110), id(111), id(112)];
const RZP_PAY = 'pay_RAVI000000001';

/** Razorpay's side: what it holds of each refund, so a second one sees the first. */
let atRazorpay;
const seed = ({ paid = 3900, count = 3, hours = 120, status = 'booked', extra = {} } = {}) => {
  const at = (h) => new Date(Date.now() + 330 * 60000 + h * 3600000).toISOString();
  const when = (h) => ({ scheduled_date: at(h).slice(0, 10), scheduled_time: `${at(h).slice(11, 13)}:00:00` });
  atRazorpay = [];
  fake.reset({
    ...journey.seedPeople(),
    users: [...journey.seedPeople().users, { id: ADMIN, email: 'admin@e2e.test', role: 'admin', is_active: true }],
    packages: [{ id: PACKAGE, psychologist_id: IDS.therapist, package_type: 'package_3', session_count: 4, price: 9999, name: 'Pack' }], // changed since
    client_packages: [{ id: PURCHASE, client_id: IDS.client, psychologist_id: IDS.therapist, package_id: PACKAGE, package_type: 'package_3', total_sessions: count, session_count: count, remaining_sessions: 0, amount_paid: 4500, status: 'active', first_session_id: A1, purchased_at: '2026-12-01T00:00:00Z', created_at: '2026-12-01T00:00:00Z' }],
    sessions: [A1, A2, A3].map((sid, i) => ({
      id: sid, client_id: IDS.client, psychologist_id: IDS.therapist, package_id: PACKAGE, package_group_id: PURCHASE, package_session_number: i + 1, session_count: 4, // what the package is today
      status, ...when(hours + i * 24), price: i ? 0 : paid, payment_id: i ? null : PAY, session_type: 'Package Session', created_at: `2026-12-01T00:00:0${i}Z`,
    })),
    payments: [{ id: PAY, session_id: A1, client_id: IDS.client, psychologist_id: IDS.therapist, package_id: PACKAGE, amount: paid, currency: 'INR', status: 'success', payment_method: 'card', razorpay_order_id: 'order_RAVI1', razorpay_payment_id: RZP_PAY, created_at: '2026-12-01T00:00:00Z' }],
    refund_requests: [], slot_locks: [], ...extra,
  });
  mockRzp.payments.fetch.mockImplementation(async () => ({ id: RZP_PAY, status: 'captured', amount: paid * 100, amount_refunded: atRazorpay.reduce((n, r) => n + r.amount, 0) }));
  mockRzp.payments.fetchMultipleRefund.mockImplementation(async (_p, { skip = 0, count: n = 10 } = {}) => ({ items: atRazorpay.slice(skip, skip + n) }));
  mockRzp.payments.refund.mockImplementation(async (_p, o) => {
    const r = { id: `rfnd_${atRazorpay.length + 1}`, status: 'processed', amount: o.amount, notes: o.notes };
    atRazorpay.push(r);
    return r;
  });
};
const requests = () => fake.rows('refund_requests');
const session = (sid) => fake.rows('sessions').find((s) => s.id === sid);
const cancel = (sid) => asClient(request(app).put(`/api/clients/sessions/${sid}/cancel`)).send({});
const staffCancel = (sid) => asAdmin(request(app).patch(`/api/admin/sessions/${sid}/cancel-refund`)).send({});
const left = async () => (await asClient(request(app).get('/api/clients/packages'))).body.data.clientPackages[0].remaining_sessions_for_booking;
const nextNumber = async () => (await asClient(request(app).get('/api/clients/packages'))).body.data.clientPackages[0].next_session_number;
const update = (table, rid, values) => require('../config/supabase').supabaseAdmin.from(table).update(values).eq('id', rid);
/** What the site is told before the client confirms. */
const told = async (sid) => (await asClient(request(app).get(`/api/clients/sessions/${sid}/refund`))).body.data?.refund;
/** Both lists of the client's Refunds page. */
const bothLists = async () => (await asClient(request(app).get('/api/clients/refunds'))).body.data;
const refund = (rid, amount) => asOps(request(app).post(`/api/refunds/${rid}/refund`)).send({ amount });
const byHand = (rid, amount) => asOps(request(app).post(`/api/refunds/${rid}/manual`)).send({ amount, note: 'bank transfer' });
const reject = (rid) => asOps(request(app).post(`/api/refunds/${rid}/reject`)).send({ note: 'late' });
const clientRefunds = async () => (await asClient(request(app).get('/api/clients/refunds'))).body.data.refunds;
const clientPayment = async () => (await asClient(request(app).get('/api/clients/payments'))).body.data.payments[0];

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.PACKAGE_SESSION_REFUND;
  ['log', 'warn', 'error'].forEach((k) => jest.spyOn(console, k).mockImplementation(() => {}));
});
afterEach(async () => { await journey.settle(); jest.restoreAllMocks(); });

describe('criterion 1: `staff`, the default, never sends money by itself', () => {
  const each = [['A1', A1], ['A2', A2], ['A3', A3]];
  it.each(each)('the client cancels %s: one request of ₹1,300 of ₹3,900, Razorpay not asked for anything', async (_n, sid) => {
    seed();
    const res = await cancel(sid);
    expect(res.status).toBe(200);
    expect(res.body.message).toBe('Your session is cancelled. Once your cancellation is verified, your refund is made automatically.');
    expect(res.body.data).toEqual({ outcome: 'cancelled', refund: null, sessionId: sid });
    expect(session(sid).status).toBe('canceled');
    expect(requests()).toEqual([expect.objectContaining({ session_id: sid, payment_id: PAY, razorpay_payment_id: RZP_PAY, client_id: IDS.client, status: 'pending', amount_suggested: 1300, amount_paid: 3900, source: 'client' })]);
    Object.values(mockRzp.payments).forEach((f) => expect(f).not.toHaveBeenCalled());
  });
  it('paid in cash or by transfer: a refund is said, but not one that is made by itself', async () => {
    seed();
    await update('payments', PAY, { razorpay_payment_id: null });
    expect(await told(A2)).toBe('by_hand');
    expect((await cancel(A1)).body.message).toBe("Your session is cancelled. Once your cancellation is verified, we'll refund you.");
    expect(requests()).toHaveLength(1);
  });
  it('no payment is known, or all of it went back: nothing is promised', async () => {
    seed();
    await update('payments', PAY, { status: 'refunded' });
    expect(await told(A1)).toBeNull();
    expect((await cancel(A1)).body.message).toBe('Your session is cancelled.');
    seed();
    fake.table('payments').length = 0;
    expect(await told(A1)).toBeNull();
    expect((await cancel(A1)).body.message).toBe('Your session is cancelled.');
  });
  it.each(each)('staff press "Cancel & refund" on %s: the same, and the Refund button sends ₹1,300', async (_n, sid) => {
    seed();
    const res = await staffCancel(sid);
    expect(res.status).toBe(200);
    expect(session(sid).status).toBe('cancelled');
    expect(requests()).toEqual([expect.objectContaining({ session_id: sid, payment_id: PAY, status: 'pending', amount_suggested: 1300, amount_paid: 3900 })]);
    Object.values(mockRzp.payments).forEach((f) => expect(f).not.toHaveBeenCalled());
    expect((await refund(requests()[0].id, 1300)).status).toBe(200);
    expect(mockRzp.payments.refund).toHaveBeenCalledWith(RZP_PAY, expect.objectContaining({ amount: 130000 }));
    // Pressed again on a session that was refunded: nothing more.
    expect((await staffCancel(sid)).status).toBe(409);
    expect(requests()).toHaveLength(1);
    expect(session(sid).status).toBe('refunded');
  });
  it('pressed twice, there is one request', async () => {
    seed();
    await staffCancel(A2);
    await staffCancel(A2);
    expect(requests()).toHaveLength(1);
  });
  it('the 15-minute check finds a package session cancelled another way, once', async () => {
    seed();
    const { refundRequests } = require('../services/autoTasksService');
    await require('../config/supabase').supabaseAdmin.from('sessions').update({ status: 'canceled', updated_at: new Date().toISOString() }).eq('id', A2);
    expect(await refundRequests({ id: 'finance' })).toBe(1);
    expect(await refundRequests({ id: 'finance' })).toBe(0);
    expect(requests()).toEqual([expect.objectContaining({ session_id: A2, payment_id: PAY, amount_suggested: 1300, source: 'system' })]);
    expect(mockRzp.payments.refund).not.toHaveBeenCalled();
  });
  it('the check opens nothing for a session whose place was booked again', async () => {
    seed();
    await require('../config/supabase').supabaseAdmin.from('sessions').update({ status: 'canceled', updated_at: new Date().toISOString() }).eq('id', A2);
    await require('../config/supabase').supabaseAdmin.from('sessions').insert({ id: id(104), client_id: IDS.client, package_id: PACKAGE, package_group_id: PURCHASE, status: 'booked' });
    expect(await require('../services/autoTasksService').refundRequests({ id: 'finance' })).toBe(0);
    expect(requests()).toHaveLength(0);
  });
});

describe('criterion 2: shares add up to what was paid', () => {
  const shares = (paid, n) => Array.from({ length: n }, (_, i) => shareOf(paid, n, i + 1));
  it.each([
    [3900, 3, [1300, 1300, 1300]],
    [4000, 3, [1333.33, 1333.33, 1333.34]],
    [1000, 3, [333.33, 333.33, 333.34]],
    [100, 6, [16.66, 16.66, 16.67, 16.67, 16.67, 16.67]],
    [100, 8, [12.5, 12.5, 12.5, 12.5, 12.5, 12.5, 12.5, 12.5]],
  ])('₹%d by %d', (paid, n, expected) => {
    expect(shares(paid, n)).toEqual(expected);
    expect(shares(paid, n).reduce((a, b) => a + Math.round(b * 100), 0)).toBe(paid * 100);
  });
  it("Meera's ₹4,000: from the payment, not today's price (₹9,999) or size (4), the same whatever else is cancelled", async () => {
    seed({ paid: 4000 });
    await cancel(A3);
    await cancel(A1);
    await staffCancel(A2);
    expect(Object.fromEntries(requests().map((r) => [r.session_id, r.amount_suggested]))).toEqual({ [A1]: 1333.33, [A2]: 1333.33, [A3]: 1333.34 });
    expect((await packageOf(session(A3))).share).toBe(1333.34);
  });
  it.each([
    ['the payment', (s) => { s.payments = []; }, /payment of this package was not found/],
    ['an unpaid payment', (s) => { s.payments[0].status = 'pending'; }, /payment of this package was not found/],
    ['the number of sessions', (s) => { s.client_packages = []; s.sessions.forEach((x) => { x.package_group_id = null; x.session_count = null; }); }, /number of sessions bought was not found/],
  ])('%s cannot be found: ₹0 suggested, and why', async (_n, change, why) => {
    seed();
    const tables = Object.fromEntries(['users', 'clients', 'psychologists', 'packages', 'client_packages', 'sessions', 'payments'].map((t) => [t, fake.rows(t)]));
    change(tables);
    fake.reset(tables);
    const res = await cancel(A1);
    expect(res.status).toBe(200);
    expect(requests()).toEqual([expect.objectContaining({ session_id: A1, amount_suggested: 0, reason: expect.stringMatching(why) })]);
  });
});

describe('criterion 3: never more than was paid', () => {
  it('by the button, by hand and in the dashboard together: the one that passes the amount is refused', async () => {
    seed();
    for (const s of [A1, A2, A3]) await cancel(s);
    const [r1, r2, r3] = requests();
    expect((await refund(r1.id, 1300)).status).toBe(200);
    expect((await byHand(r2.id, 1300)).status).toBe(200);
    expect(fake.rows('payments')[0].status).toBe('success'); // ₹2,600 of ₹3,900
    atRazorpay.push({ id: 'rfnd_dashboard', status: 'processed', amount: 60000, notes: {} });
    for (const send of [refund, byHand]) {
      const res = await send(r3.id, 1300);
      expect(res.status).toBe(400);
      expect(res.body.message).toBe('Only ₹700 of this payment is left to refund.');
    }
    expect(mockRzp.payments.refund).toHaveBeenCalledTimes(1);
    expect((await refund(r3.id, 700)).status).toBe(200);
    expect(fake.rows('payments')[0].status).toBe('refunded');
  });
  it('one that is still on its way counts; one that failed at Razorpay does not', async () => {
    seed();
    for (const s of [A1, A2]) await cancel(s);
    const [r1, r2] = requests();
    mockRzp.payments.refund.mockImplementation(async (_p, o) => { const r = { id: 'rfnd_slow', status: 'pending', amount: o.amount, notes: o.notes }; atRazorpay.push(r); return r; });
    expect((await refund(r1.id, 3000)).status).toBe(200);
    expect((await byHand(r2.id, 1300)).body.message).toBe('Only ₹900 of this payment is left to refund.');
    const event = { event: 'refund.failed', payload: { refund: { entity: { id: 'rfnd_slow', payment_id: RZP_PAY, amount: 300000, notes: { refund_request_id: r1.id } } } } };
    const raw = JSON.stringify(event);
    atRazorpay[0].status = 'failed';
    await request(app).post('/api/payment/webhook').set('Content-Type', 'application/json').set('x-razorpay-signature', journey.webhookSignature(raw)).send(raw);
    expect(requests()[0]).toMatchObject({ status: 'failed', amount_refunded: null });
    expect(session(A1).status).toBe('canceled');
    expect((await byHand(r2.id, 1300)).status).toBe(200);
  });
  it('a payment is "refunded" once Razorpay has taken the last part, and paid again when that refund fails', async () => {
    seed();
    for (const s of [A1, A2]) await cancel(s);
    const [r1, r2] = requests();
    mockRzp.payments.refund.mockImplementationOnce(async (_p, o) => { const r = { id: 'rfnd_slow', status: 'pending', amount: o.amount, notes: o.notes }; atRazorpay.push(r); return r; });
    await refund(r1.id, 1300);
    expect(fake.rows('payments')[0].status).toBe('success');
    await byHand(r2.id, 2600);
    expect(fake.rows('payments')[0].status).toBe('refunded');
    const raw = JSON.stringify({ event: 'refund.failed', payload: { refund: { entity: { id: 'rfnd_slow', payment_id: RZP_PAY, amount: 130000, notes: {} } } } });
    await request(app).post('/api/payment/webhook').set('Content-Type', 'application/json').set('x-razorpay-signature', journey.webhookSignature(raw)).send(raw);
    expect(fake.rows('payments')[0].status).toBe('success');
  });
  it('a part refund in the dashboard marks neither the payment nor the session', async () => {
    seed();
    const raw = JSON.stringify({ event: 'refund.processed', payload: { refund: { entity: { id: 'rfnd_d', payment_id: RZP_PAY, amount: 130000, notes: {} } }, payment: { entity: { id: RZP_PAY, amount: 390000, amount_refunded: 130000 } } } });
    await request(app).post('/api/payment/webhook').set('Content-Type', 'application/json').set('x-razorpay-signature', journey.webhookSignature(raw)).send(raw);
    expect(fake.rows('payments')[0].status).toBe('success');
    expect(session(A1).status).toBe('booked');
  });
  it("when Razorpay's list cannot be read, nothing is sent", async () => {
    seed();
    await cancel(A1);
    mockRzp.payments.fetchMultipleRefund.mockRejectedValue(new Error('timeout'));
    expect((await refund(requests()[0].id, 1300)).status).toBe(502);
    expect((await byHand(requests()[0].id, 1300)).status).toBe(502);
    expect(mockRzp.payments.refund).not.toHaveBeenCalled();
  });
});

describe('criterion 4: refunded or bookable, not both', () => {
  const next = () => asAdmin(request(app).post('/api/admin/bookings/book-package-next-session')).send({ client_id: IDS.client, package_id: PACKAGE, package_group_id: PURCHASE, scheduled_date: journey.istDate(20), scheduled_time: '11:00' });
  const again = () => asClient(request(app).post('/api/clients/book-remaining-session')).send({ package_id: PURCHASE, scheduled_date: journey.istDate(20), scheduled_time: '11:00:00' });
  const refused = async () => {
    expect(await left()).toBe(0);
    for (const book of [next, again]) expect((await book()).status).toBe(400);
    expect(fake.rows('sessions')).toHaveLength(3);
  };
  it('request open, then share refunded: nothing to book, for the client and for staff', async () => {
    seed();
    await cancel(A2);
    await refused();
    await refund(requests()[0].id, 1300);
    await refused();
  });
  it('staff refuse the refund: it can be booked again, and takes the free number', async () => {
    seed();
    await cancel(A2);
    await reject(requests()[0].id);
    expect([await left(), await nextNumber()]).toEqual([1, 2]);
    expect((await next()).status).toBe(200);
    expect(fake.rows('sessions').at(-1)).toMatchObject({ package_group_id: PURCHASE, package_session_number: 2, status: 'booked' });
    expect([await left(), await nextNumber()]).toEqual([0, null]);
  });
  it('an older session that names no purchase: no number is told', async () => {
    seed();
    await cancel(A2);
    await reject(requests()[0].id);
    await update('sessions', A1, { package_group_id: null, package_session_number: null });
    expect([await left(), await nextNumber()]).toEqual([1, null]);
  });
  it('`give_back`: it can be booked again', async () => {
    process.env.PACKAGE_SESSION_REFUND = 'give_back';
    seed();
    await cancel(A2);
    expect(await left()).toBe(1);
  });
  it('staff put the session back to booked: its open request is withdrawn; once refunded they cannot', async () => {
    seed();
    await cancel(A2);
    const back = () => asAdmin(request(app).put(`/api/admin/sessions/${A2}`)).send({ status: 'booked' });
    expect((await back()).status).toBe(200);
    expect(requests()[0].status).toBe('rejected');
    expect((await refund(requests()[0].id, 1300)).status).toBe(409);
    await staffCancel(A2);
    await refund(requests()[1].id, 1300);
    expect((await back()).status).toBe(409);
    expect(session(A2).status).toBe('refunded');
  });
  it('put back in the moment its refund is sent: the refund stands and the session stays cancelled', async () => {
    seed();
    await cancel(A2);
    const { supabaseAdmin } = require('../config/supabase');
    const rpc = supabaseAdmin.rpc.bind(supabaseAdmin);
    const spy = jest.spyOn(supabaseAdmin, 'rpc').mockImplementation(async (fn, args) => {
      if (fn === 'claim_therapist_time') { // just before the session is written, the Refund button takes it
        const taken = await rpc('claim_refund', { p_request_id: requests()[0].id, p_amount: 1300, p_by_hand: false, p_outside: [], p_decided_by: IDS.ops, p_note: null });
        expect(taken.data.ok).toBe(true);
      }
      return rpc(fn, args);
    });
    expect((await asAdmin(request(app).put(`/api/admin/sessions/${A2}`)).send({ status: 'booked' })).status).toBe(409);
    spy.mockRestore();
    expect([requests()[0].status, session(A2).status]).toEqual(['processing', 'canceled']);
  });
  it('a client whose bought session was refunded can buy the same one again', async () => {
    seed({ count: 1 });
    fake.reset({ ...journey.seedPeople(),
      sessions: [{ id: A1, client_id: IDS.client, package_id: PACKAGE, status: 'refunded', payment_id: PAY }],
      payments: [{ id: PAY, client_id: IDS.client, package_id: PACKAGE, status: 'refunded', session_id: A1, amount: 1500 }, { id: id(120), client_id: IDS.client, package_id: PACKAGE, status: 'success', amount: 1500 }] });
    const db = require('../config/supabase').supabaseAdmin;
    expect(await packageService.assertClientPackageHasAvailableSlot(db, IDS.client, { id: PACKAGE, session_count: 1 }, { purchasePaymentId: id(120) })).toMatchObject({ ok: true, used: 1, limit: 2 });
  });
});

describe('criterion 5: `share` and `give_back`', () => {
  it('`share` sends ₹1,300 for each, once, by the client and by staff', async () => {
    process.env.PACKAGE_SESSION_REFUND = 'share';
    seed();
    const one = await cancel(A1);
    expect(one.body.data.refund).toEqual({ status: 'sent', amount: 1300 });
    expect((await staffCancel(A2)).status).toBe(200);
    expect(mockRzp.payments.refund.mock.calls.map(([, o]) => o.amount)).toEqual([130000, 130000]);
    expect(requests().map((r) => [r.session_id, r.status, r.amount_refunded])).toEqual([[A1, 'refunded', 1300], [A2, 'refunded', 1300]]);
    expect((await cancel(A1)).status).toBe(400);
    expect(mockRzp.payments.refund).toHaveBeenCalledTimes(2);
    expect(await left()).toBe(0);
  });
  it('`share`, and Razorpay refuses: a request is left for staff, and pressing again sends nothing by itself', async () => {
    process.env.PACKAGE_SESSION_REFUND = 'share';
    seed();
    mockRzp.payments.refund.mockRejectedValue({ statusCode: 400, error: { description: 'Not now (test)' } });
    expect((await cancel(A1)).body.data.refund.status).toBe('with_team');
    await staffCancel(A2);
    await staffCancel(A2);
    expect(requests().map((r) => r.status)).toEqual(['failed', 'failed']);
    expect(mockRzp.payments.refund).toHaveBeenCalledTimes(2);
  });
  it('`give_back` sends nothing and opens nothing, and a later change of the setting does not open it', async () => {
    process.env.PACKAGE_SESSION_REFUND = 'give_back';
    seed();
    expect((await cancel(A1)).body.message).toBe('Your session is cancelled.');
    expect((await staffCancel(A2)).status).toBe(200);
    process.env.PACKAGE_SESSION_REFUND = 'staff';
    expect(await require('../services/autoTasksService').refundRequests({ id: 'finance' })).toBe(0);
    expect(requests()).toHaveLength(0);
    Object.values(mockRzp.payments).forEach((f) => expect(f).not.toHaveBeenCalled());
    await cancel(A3);
    expect(requests().map((r) => r.session_id)).toEqual([A3]);
  });
  it('an unknown value stops the start and names the setting', () => {
    process.env.PACKAGE_SESSION_REFUND = 'all of it';
    expect(require('../config/env').check()).toContainEqual(expect.objectContaining({ name: 'PACKAGE_SESSION_REFUND' }));
    delete process.env.PACKAGE_SESSION_REFUND;
    expect(require('../config/env').PACKAGE_SESSION_REFUND).toBe('staff');
  });
  it('less than 24 hours ahead staff decide, whatever the setting', async () => {
    process.env.PACKAGE_SESSION_REFUND = 'share';
    seed({ hours: 12 });
    expect((await cancel(A1)).body.code).toBe('WITHIN_24H');
    await staffCancel(A1);
    expect(requests()).toEqual([expect.objectContaining({ status: 'pending', amount_suggested: 1300 })]);
    expect(mockRzp.payments.refund).not.toHaveBeenCalled();
  });
});

it('criterion 6: a session of a plan goes back to its plan with no request', async () => {
  seed({ extra: { client_packages: [{ id: PURCHASE, plan_id: id(130), client_id: IDS.client, total_sessions: 3, session_count: 3, payment_id: PAY }] } });
  await require('../config/supabase').supabaseAdmin.from('sessions').update({ package_id: null }).eq('package_group_id', PURCHASE);
  expect(await told(A2)).toBe('plan');
  expect((await cancel(A2)).body.message).toBe('Your session is cancelled.');
  await staffCancel(A3);
  expect(requests()).toHaveLength(0);
  expect(await left()).toBe(2);
});

describe('criterion 7: the client is told only what is true', () => {
  it('nothing in his lists until staff start the refund, then the email with the amount sent', async () => {
    seed();
    await cancel(A1);
    expect(await clientRefunds()).toEqual([]);
    expect(await clientPayment()).toMatchObject({ state: 'paid', refund_pending: false, refunded: 0 });
    await refund(requests()[0].id, 1250.5);
    expect(await clientRefunds()).toEqual([expect.objectContaining({ session_id: A1, status: 'refunded', amount_refunded: 1250.5 })]);
    expect(await clientPayment()).toMatchObject({ state: 'part_refunded', refunded: 1250.5 });
    const mail = mockEmail.sendEmail.mock.calls.map(([m]) => m);
    expect(mail).toEqual([expect.objectContaining({ subject: 'Your Koott refund is on its way', html: expect.stringContaining('We have refunded ₹1,250.5 for your cancelled session.') })]);
  });
  it('on its way: listed, and the payment says so', async () => {
    seed();
    await cancel(A1);
    mockRzp.payments.refund.mockImplementation(async (_p, o) => ({ id: 'rfnd_slow', status: 'pending', amount: o.amount, notes: o.notes }));
    await refund(requests()[0].id, 1300);
    expect(await clientRefunds()).toEqual([expect.objectContaining({ status: 'processing' })]);
    expect((await clientPayment()).state).toBe('refund_pending');
  });
  it('refused by staff, or refused by Razorpay at once: it never appears', async () => {
    seed();
    await cancel(A1);
    mockRzp.payments.refund.mockRejectedValue({ statusCode: 400, error: { description: 'no' } });
    await refund(requests()[0].id, 1300);
    expect(await clientRefunds()).toEqual([]);
    await reject(requests()[0].id);
    expect(await clientRefunds()).toEqual([]);
    expect((await clientPayment()).state).toBe('paid');
  });
});

const bookAgain = () => asAdmin(request(app).post('/api/admin/bookings/book-package-next-session')).send({ client_id: IDS.client, package_id: PACKAGE, package_group_id: PURCHASE, scheduled_date: journey.istDate(9), scheduled_time: '15:00' });
describe('undo and cancel-only go through the same guard', () => {
  const undo = (sid, from, to) => {
    const log = { id: id(140), user_id: ADMIN, resource: 'session', resource_id: sid, action: 'RECORD_CHANGED', timestamp: new Date().toISOString(), details: { field: 'status', from, to, undoable: true } };
    return require('../config/supabase').supabaseAdmin.from('audit_logs').insert([log])
      .then(() => asAdmin(request(app).post(`/api/admin/sessions/${sid}/revert`)).send({ field: 'status', to: from }));
  };
  const cancelOnly = (sid) => asAdmin(request(app).patch(`/api/admin/sessions/${sid}/cancel-only`)).send({});
  it('undo, its request open: back to booked and the request withdrawn with it', async () => {
    seed();
    await staffCancel(A2);
    const { status } = session(A2);
    expect((await undo(A2, 'booked', status)).status).toBe(200);
    expect([session(A2).status, requests()[0].status, await left()]).toEqual(['booked', 'rejected', 0]);
  });
  it.each([['sent', () => refund(requests()[0].id, 1300)], ['by hand', () => byHand(requests()[0].id, 1300)]])('undo and cancel-only, its money went back (%s): refused, for a package and a single session', async (_n, give) => {
    for (const single of [false, true]) {
      if (single) seed({ count: 1, paid: 1300 }); else seed();
      const sid = single ? A1 : A2;
      if (single) {
        fake.reset({ ...journey.seedPeople(), users: [...journey.seedPeople().users, { id: ADMIN, email: 'admin@e2e.test', role: 'admin', is_active: true }], audit_logs: [], refund_requests: [], packages: [], client_packages: [],
          sessions: [{ id: A1, client_id: IDS.client, psychologist_id: IDS.therapist, status: 'booked', session_type: 'Individual Session', price: 1300, payment_id: PAY, scheduled_date: journey.istDate(5), scheduled_time: '10:00:00' }],
          payments: [{ id: PAY, session_id: A1, client_id: IDS.client, amount: 1300, currency: 'INR', status: 'success', razorpay_payment_id: RZP_PAY }] });
      }
      await staffCancel(sid);
      const status = session(sid).status;
      expect((await give()).status).toBe(200);
      const now = session(sid).status;
      for (const res of [await undo(sid, 'booked', now), await cancelOnly(sid)]) expect([single, status, res.status]).toEqual([single, status, 409]);
      expect(session(sid).status).toBe(now);
    }
  });
  it('undo, its place booked again: refused, never four of three', async () => {
    seed();
    await staffCancel(A2);
    const { status } = session(A2);
    await reject(requests()[0].id);
    expect((await bookAgain()).status).toBe(200);
    expect((await undo(A2, 'booked', status)).status).toBe(409);
    expect(fake.rows('sessions').filter((s) => s.status === 'booked')).toHaveLength(3);
  });
});

describe('the shares of ₹1,000 for three, however the places are used again (13)', () => {
  it.each([[[A1, A2, A3]], [[A3, A2, A1]], [[A2, A1, A3]]])('cancelled in the order %#, one refused and booked again: ₹1,000.00, never a paisa more', async (order) => {
    seed({ paid: 1000 });
    for (const sid of order) await staffCancel(sid);
    await reject(requests()[0].id);
    const next = await bookAgain();
    expect(next.status).toBe(200);
    await staffCancel(fake.rows('sessions').at(-1).id);
    const open = requests().filter((r) => r.status === 'pending');
    expect(Math.round(open.reduce((n, r) => n + r.amount_suggested * 100, 0))).toBe(100000);
    for (const r of open) expect((await refund(r.id, r.amount_suggested)).status).toBe(200);
    expect(atRazorpay.reduce((n, r) => n + r.amount, 0)).toBe(100000);
  });
});

it('the shares of ₹1,000 for three: a session put back after its place, with the paisa left over, went to another (13)', async () => {
  seed({ paid: 1000 });
  const back = (sid) => asAdmin(request(app).put(`/api/admin/sessions/${sid}`)).send({ status: 'booked' });
  await staffCancel(A3); await reject(requests()[0].id); // place 3 is free
  await bookAgain(); // B takes it
  const B = fake.rows('sessions').at(-1).id;
  await staffCancel(B); // ₹333.34
  await staffCancel(A1); await reject(requests().at(-1).id);
  expect((await back(A3)).status).toBe(200); // now A3 is place 3 again
  await staffCancel(A3); await staffCancel(A2);
  const open = requests().filter((r) => r.status === 'pending');
  expect(open.map((r) => r.amount_suggested).sort()).toEqual([333.32, 333.34, 333.34]); // together exactly ₹1,000
  for (const r of open) expect((await refund(r.id, r.amount_suggested)).status).toBe(200);
  expect(atRazorpay.reduce((n, r) => n + r.amount, 0)).toBe(100000);
});

it('Superadmin’s clean-up leaves the sessions of packages, and those with a refund, where they are (14)', async () => {
  seed();
  const old = (n, more) => ({ id: id(n), client_id: IDS.client, psychologist_id: IDS.therapist, status: 'canceled', scheduled_date: '2024-01-05', scheduled_time: '10:00:00', session_type: 'Individual Session', ...more });
  const { supabaseAdmin } = require('../config/supabase');
  await supabaseAdmin.from('sessions').insert([old(151, {}), old(152, { package_group_id: PURCHASE }), old(153, { status: 'completed', session_count: 3 }), old(154, {}), old(155, { scheduled_date: journey.istDate(-20) })]);
  await supabaseAdmin.from('refund_requests').insert([{ id: id(160), session_id: id(154), payment_id: PAY, status: 'pending', amount_suggested: 100, amount_paid: 3900, created_at: new Date().toISOString() }]);
  const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
  await require('../controllers/superadminController').systemMaintenance({ user: { id: ADMIN, role: 'superadmin' }, body: { action: 'cleanup_old_sessions', confirm: true }, headers: {} }, res);
  expect(res.statusCode).toBe(200);
  expect(fake.rows('sessions').map((s) => s.id)).toEqual([A1, A2, A3, id(152), id(153), id(154), id(155)]);
});

describe('how the money comes back is known before the client confirms', () => {
  it('a pack by the setting, a plan, and a single session; nothing is written', async () => {
    seed();
    expect(await told(A1)).toBe('after_check');
    process.env.PACKAGE_SESSION_REFUND = 'share';
    expect(await told(A1)).toBe('automatic');
    process.env.PACKAGE_SESSION_REFUND = 'give_back';
    expect(await told(A1)).toBe('package');
    delete process.env.PACKAGE_SESSION_REFUND;
    fake.table('client_packages').length = 0;
    fake.table('sessions').forEach((s) => Object.assign(s, { package_id: null, package_group_id: null, session_count: 1 }));
    expect(await told(A1)).toBe('automatic');
    await update('payments', PAY, { razorpay_payment_id: null });
    expect(await told(A1)).toBe('by_hand');
    expect(await told(A2)).toBeNull(); // free
    expect(requests()).toHaveLength(0);
    expect(session(A1).status).toBe('booked');
  });
  it('a single session paid by hand: the same words after the click', async () => {
    seed();
    fake.table('client_packages').length = 0;
    fake.table('sessions').forEach((s) => Object.assign(s, { package_id: null, package_group_id: null, session_count: 1 }));
    await update('payments', PAY, { razorpay_payment_id: null });
    const res = await cancel(A1);
    expect(res.body.message).toBe("Your session is cancelled. Once your cancellation is verified, we'll refund you.");
    expect(res.body.data.refund).toEqual({ status: 'with_team' });
    expect(requests()).toEqual([expect.objectContaining({ status: 'pending', razorpay_payment_id: null })]);
  });
  it('another client\'s session and no id at all: not found', async () => {
    seed();
    await update('sessions', A1, { client_id: id(199) });
    const ask = (sid) => asClient(request(app).get(`/api/clients/sessions/${sid}/refund`));
    expect((await ask(A1)).status).toBe(404);
    expect((await ask('x')).status).toBe(404);
  });
});

describe('a refund that is being verified has a list of its own', () => {
  const shown = async () => { const b = await bothLists(); return [b.refunds.length, b.verifying.length]; };
  it('after the client cancels: the session, the day and which words, and nothing about money or who decides', async () => {
    seed();
    expect(await bothLists()).toEqual({ refunds: [], verifying: [] });
    await cancel(A2);
    const { refunds, verifying } = await bothLists();
    expect(refunds).toEqual([]);
    expect(verifying).toEqual([{
      id: requests()[0].id, session_id: A2, created_at: requests()[0].created_at, refund: 'after_check',
    }]);
  });
  it('paid by hand: the other words', async () => {
    seed();
    await update('payments', PAY, { razorpay_payment_id: null });
    await cancel(A1);
    expect((await bothLists()).verifying).toEqual([expect.objectContaining({ session_id: A1, refund: 'by_hand' })]);
  });
  it('sent, by Razorpay or by hand: it moves to the refunds', async () => {
    seed();
    await cancel(A1);
    await cancel(A2);
    expect(await shown()).toEqual([0, 2]);
    await refund(requests()[0].id, 1300);
    expect(await shown()).toEqual([1, 1]);
    await byHand(requests()[1].id, 1300);
    expect(await shown()).toEqual([2, 0]);
  });
  it('refused: it is gone', async () => {
    seed();
    await cancel(A1);
    await reject(requests()[0].id);
    expect(await shown()).toEqual([0, 0]);
  });
  it('the session is booked again: it is gone', async () => {
    seed();
    await cancel(A1);
    await update('sessions', A1, { status: 'booked' });
    expect(await shown()).toEqual([0, 0]);
  });
  it('Razorpay did not take it: the client still waits', async () => {
    seed();
    await cancel(A1);
    await update('refund_requests', requests()[0].id, { status: 'failed' });
    expect(await shown()).toEqual([0, 1]);
  });
  it('nothing was promised: staff cancelled it, or no payment is known. And never another client\'s', async () => {
    seed();
    await staffCancel(A1);
    expect(await shown()).toEqual([0, 0]);
    seed();
    fake.table('payments').length = 0;
    await cancel(A1);
    expect(await shown()).toEqual([0, 0]);
    seed();
    await cancel(A1);
    await update('refund_requests', requests()[0].id, { client_id: id(199) });
    expect(await shown()).toEqual([0, 0]);
  });
});

describe('a single session paid by hand is being verified too', () => {
  const single = async () => {
    seed();
    fake.table('client_packages').length = 0;
    fake.table('sessions').forEach((s) => Object.assign(s, { package_id: null, package_group_id: null, session_count: 1 }));
    await update('payments', PAY, { razorpay_payment_id: null });
  };
  const queue = async () => (await asAdmin(request(app).get('/api/refunds'))).body.data.requests;
  const mails = () => mockEmail.sendEmail.mock.calls.map(([m]) => m.subject);
  it('cancelled by the client: no amount, and the payment reads "paid". Staff see all of it, as before', async () => {
    await single();
    await cancel(A1);
    const { refunds, verifying } = await bothLists();
    expect(refunds).toEqual([]);
    expect(verifying).toEqual([{ id: requests()[0].id, session_id: A1, created_at: requests()[0].created_at, refund: 'by_hand' }]);
    expect(await clientPayment()).toMatchObject({ state: 'paid', refund_pending: false, refunded: 0 });
    expect(await queue()).toEqual([expect.objectContaining({ id: requests()[0].id, status: 'pending', source: 'client', amount_suggested: requests()[0].amount_suggested })]);
    expect(requests()[0].amount_suggested).toBeGreaterThan(0);
    expect(mails()).toEqual([]);
  });
  it('paid back by hand: an ordinary refund with its amount, and the email', async () => {
    await single();
    await cancel(A1);
    expect((await byHand(requests()[0].id, 1000)).status).toBe(200);
    const { refunds, verifying } = await bothLists();
    expect(refunds).toEqual([expect.objectContaining({ session_id: A1, status: 'refunded', amount_refunded: 1000 })]);
    expect(verifying).toEqual([]);
    expect(mails()).toHaveLength(1);
  });
  it('refused: in neither list, and the client has the email', async () => {
    await single();
    await cancel(A1);
    await reject(requests()[0].id);
    expect(await bothLists()).toEqual({ refunds: [], verifying: [] });
    expect(mails()).toEqual(['About your Koott refund']);
  });
  it.each([
    ['found by the daily look', { source: 'system' }, [0, 1]],
    ['no payment known', { payment_id: null }, [0, 1]],
    ['made by staff, by hand', { source: 'staff' }, [0, 0]],
    ['made by staff, online', { source: 'staff', razorpay_payment_id: 'pay_single' }, [0, 0]],
    ['made by staff, Razorpay did not take it', { source: 'staff', razorpay_payment_id: 'pay_single', status: 'failed' }, [0, 0]],
    ['made by staff, refused', { source: 'staff', razorpay_payment_id: 'pay_single', status: 'rejected' }, [0, 0]],
    ['made by staff, Razorpay took it and could not finish', { source: 'staff', razorpay_payment_id: 'pay_single', status: 'failed', razorpay_refund_id: 'rfnd_1' }, [1, 0]],
    ['made by staff, on its way', { source: 'staff', razorpay_payment_id: 'pay_single', status: 'processing' }, [1, 0]],
    ['made by staff, paid back by hand', { source: 'staff', status: 'refunded' }, [1, 0]],
    ['a request to cancel, still booked', { source: 'client_request' }, [0, 0]],
    ['a request to cancel, still booked, online', { source: 'client_request', razorpay_payment_id: 'pay_single' }, [0, 0]],
    ['a request to cancel, sent', { source: 'client_request', razorpay_payment_id: 'pay_single', status: 'refunded' }, [1, 0]],
    ['paid through Razorpay', { razorpay_payment_id: 'pay_single' }, [1, 0]],
    ['paid through Razorpay, which refused', { razorpay_payment_id: 'pay_single', status: 'failed' }, [1, 0]],
  ])('an open request: %s', async (_what, fields, lists) => {
    await single();
    await cancel(A1);
    await update('refund_requests', requests()[0].id, fields);
    const b = await bothLists();
    expect([b.refunds.length, b.verifying.length]).toEqual(lists);
    expect((await clientPayment()).state === 'paid').toBe(!lists[0] || ['failed', 'refunded'].includes(requests()[0].status)); // no amount sent in these rows
    // Staff's own list knows nothing of this: every request that is not settled is in it.
    expect(await queue()).toHaveLength(['refunded', 'rejected'].includes(requests()[0].status) ? 0 : 1);
  });
});

