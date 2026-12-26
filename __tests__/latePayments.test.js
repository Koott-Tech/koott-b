/**
 * Story 7.3: a payment that neither the browser nor Razorpay's notice told koott-b of, and one with
 * another amount than was ordered. Each begins with the site's own order; the jobs close it as they do.
 * On Postgres: deploy/local-aws/guardsOrders.js ("paid after koott-b had closed the order").
 *
 * Written down before the first run:
 *   closed as failed, then paid, nobody tells   booked once; its time taken: sent back once
 *   another amount than ordered                 nothing booked, one task for Finance, 200, however often told
 *   not finished for 2 hours                    one task, and no job touches it again
 *   the database gives no answer                nothing changes, 500, and the next time it works
 *   Razorpay gives no answer                    the job fails, nothing changes
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const mockRzp = {
  orders: { create: jest.fn(), fetch: jest.fn(), fetchPayments: jest.fn() },
  payments: { all: jest.fn(), fetch: jest.fn(), refund: jest.fn(), fetchMultipleRefund: jest.fn(async () => ({ items: [] })) },
};
jest.mock('razorpay', () => jest.fn(() => mockRzp));
jest.mock('../utils/sessionSlots', () => ({ ...jest.requireActual('../utils/sessionSlots'), checkSlotBookable: jest.fn(async () => ({ ok: true })) }));
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
['emailService', 'whatsapp', 'meetLinkService', 'userInteractionLogger', 'leads', 'auditLogger'].forEach((m) => jest.doMock(`../utils/${m}`, () => stub()));
['sessionReminderService', 'receiptService'].forEach((m) => jest.doMock(`../services/${m}`, () => stub()));

const journey = require('./support/journeyApp.cjs');

journey.setTestEnv();
const request = require('supertest');
const fake = require('./support/fakeSupabase.cjs');
const { askForPayments } = require('../services/latePayments');
const { releaseExpiredSlots } = require('../services/slotLockService');
const { IDS } = journey;

const app = journey.buildApp({ '/api/payment': require('../routes/payment') });
const MINUTE = 60e3;
const [ORDER, PAY] = ['order_LATE0000000001', 'pay_LATE0000000001'];
let paid; // what Razorpay lists

const entity = (minutesAgo = 10, more = {}) => ({ id: PAY, order_id: ORDER, amount: 150000, currency: 'INR', status: 'captured', method: 'upi', fee: 3540, created_at: Math.floor((Date.now() - minutesAgo * MINUTE) / 1000), ...more });
const notice = (p) => {
  const raw = JSON.stringify({ entity: 'event', event: 'payment.captured', payload: { payment: { entity: p } } });
  return request(app).post('/api/payment/webhook').set('Content-Type', 'application/json').set('x-razorpay-event-id', 'evt_1').set('x-razorpay-signature', journey.webhookSignature(raw)).send(raw);
};
const order = async () => {
  const res = await request(app).post('/api/payment/create-order').set('Authorization', `Bearer ${journey.tokenFor(IDS.user, 'client')}`).send({
    psychologistId: IDS.therapist, amount: 1500, packageId: 'individual', sessionType: 'Individual Session', clientName: 'Test Client', clientEmail: 'client@e2e.test',
    clientPhone: '+919999999999', scheduledDate: journey.istDate(5), scheduledTime: '10:00:00',
  });
  expect(res.status).toBe(200);
};
/** The hold runs out, Razorpay says "not paid", and slot-lock-cleanup closes the order. */
const closed = async () => {
  await order();
  Object.assign(fake.table('slot_locks')[0], { slot_expires_at: new Date(Date.now() - MINUTE).toISOString() });
  Object.assign(fake.table('payments')[0], { created_at: new Date(Date.now() - 30 * MINUTE).toISOString() });
  await releaseExpiredSlots();
  expect([fake.rows('payments')[0].status, fake.rows('slot_locks')[0].status]).toEqual(['failed', 'EXPIRED']);
};
const state = () => [fake.rows('payments')[0].status, fake.rows('sessions').length, fake.rows('refund_requests').length, fake.rows('tasks').map((t) => t.auto_key)];
const taskKey = () => `paid-nothing:${fake.rows('payments')[0].id}`;

beforeEach(() => {
  fake.reset({ ...journey.seedPeople(), tasks: [], refund_requests: [], unknown_payments: [], teams: [{ id: '0e2e0000-0000-4000-8000-000000000130', name: 'Finance' }] });
  jest.clearAllMocks();
  paid = [];
  mockRzp.orders.create.mockImplementation(async (o) => ({ id: ORDER, amount: o.amount, currency: 'INR' }));
  mockRzp.orders.fetchPayments.mockImplementation(async () => ({ items: [] }));
  mockRzp.orders.fetch.mockImplementation(async (id) => ({ id, receipt: 'wix-1' }));
  mockRzp.payments.fetch.mockResolvedValue({ amount: 150000, amount_refunded: 0 });
  mockRzp.payments.all.mockImplementation(async ({ from, to, count, skip }) => ({ items: paid.filter((p) => p.created_at >= from && p.created_at <= to).slice(skip, skip + count) }));
  ['log', 'warn', 'error'].forEach((k) => jest.spyOn(console, k).mockImplementation(() => {}));
});
afterEach(async () => { await journey.settle(); jest.restoreAllMocks(); });

describe('nobody told koott-b', () => {
  it('closed as failed, then paid: booked once, with its fee', async () => {
    await closed();
    paid = [entity()];
    expect(await askForPayments()).toEqual({ seen: 1, settled: 1, tasks: 0, errors: 0 });
    await askForPayments();
    await notice(paid[0]);
    expect(state()).toEqual(['success', 1, 0, []]);
    expect(fake.rows('payments')[0]).toMatchObject({ session_id: fake.rows('sessions')[0].id, razorpay_payment_id: PAY, gateway_fee: 35.4 });
  });
  it('the job booking-recovery does it', async () => {
    await closed();
    paid = [entity()];
    await require('../jobs/recoveryJob').runRecoveryJob();
    expect(state()).toEqual(['success', 1, 0, []]);
  });
  it('no address of the site is set, or no keys: the job needs the first for nothing, and without the second it asks nothing', async () => {
    const { FRONTEND_URL, RAZORPAY_TEST_KEY_ID } = process.env;
    const alone = (keys) => { // read at load
      let config;
      jest.isolateModules(() => { delete process.env.FRONTEND_URL; if (!keys) delete process.env.RAZORPAY_TEST_KEY_ID; config = require('../config/razorpay'); });
      return config;
    };
    try {
      expect(alone(true).getRazorpayInstance()).toBe(mockRzp);
      expect(() => alone(true).getRazorpayConfig()).toThrow('Production URL not configured');
      expect(alone(false).razorpayKeys().keyId).toBe('');
      Object.assign(process.env, { FRONTEND_URL, RAZORPAY_TEST_KEY_ID });
      await closed();
      delete process.env.FRONTEND_URL;
      paid = [entity()];
      expect((await askForPayments()).settled).toBe(1);
    } finally { Object.assign(process.env, { FRONTEND_URL, RAZORPAY_TEST_KEY_ID }); }
  });
  it('one of the last 5 minutes, of yesterday, refunded or not captured: left alone', async () => {
    await closed();
    for (const p of [entity(3), entity(25 * 60), entity(10, { status: 'refunded' }), entity(10, { status: 'authorized' }), entity(10, { status: 'failed' })]) {
      paid = [p];
      expect((await askForPayments()).seen).toBe(0);
    }
    expect(state()).toEqual(['failed', 0, 0, []]);
  });
  it('the second page is read as well', async () => {
    await closed();
    paid = [...Array.from({ length: 100 }, (_, i) => entity(10, { id: `pay_X${i}`, order_id: null })), entity()];
    expect((await askForPayments()).settled).toBe(1);
    expect(mockRzp.payments.all.mock.calls.map(([o]) => o.skip)).toEqual([0, 100]);
  });
  it('what cannot be finished gets one task after 2 hours, and is closed', async () => {
    await closed();
    paid = [entity(30)];
    const insert = () => fake.failNext('sessions', 'select', { code: '57P01', message: 'away' });
    insert();
    expect(await askForPayments()).toEqual({ seen: 1, settled: 0, tasks: 0, errors: 0 });
    expect(state()).toEqual(['failed', 0, 0, []]);
    paid = [entity(121)];
    insert();
    expect((await askForPayments()).tasks).toBe(1);
    await askForPayments();
    await notice(paid[0]);
    expect(state()).toEqual(['success', 0, 0, [taskKey()]]);
  });
  it('Razorpay gives no answer: the job says so, and nothing changes', async () => {
    await closed();
    mockRzp.payments.all.mockRejectedValue(new Error('no answer'));
    expect(await require('../jobs/recoveryJob').runRecoveryJob()).toMatchObject({ success: false });
    expect(state()).toEqual(['failed', 0, 0, []]);
  });
  it('without a row here: as a notice; not ours is asked about once. With test payments not at all', async () => {
    paid = [entity(10, { id: 'pay_WIX1', order_id: 'order_WIX1' })];
    await askForPayments();
    expect(mockRzp.orders.fetch).not.toHaveBeenCalled();
    for (let i = 0; i < 2; i += 1) await askForPayments(Date.now(), { withoutRow: true });
    expect([mockRzp.orders.fetch.mock.calls.length, fake.rows('unknown_payments')]).toEqual([1, []]);
    mockRzp.orders.fetch.mockResolvedValue({ id: 'order_OLD', receipt: 'TXN_1765000000000_0123456789abcdef' });
    paid = [entity(10, { id: 'pay_OLD', order_id: 'order_OLD' })];
    for (let i = 0; i < 2; i += 1) await askForPayments(Date.now(), { withoutRow: true });
    expect([mockRzp.orders.fetch.mock.calls.length, fake.rows('unknown_payments').length]).toEqual([2, 1]);
  });
});

describe('another amount than was ordered', () => {
  const wrong = () => entity(1, { amount: 100000 });
  it('told by the notice, three times: 200, one task with both amounts, nothing booked or sent back', async () => {
    await order();
    for (let i = 0; i < 3; i += 1) expect((await notice(wrong())).status).toBe(200);
    expect(state()).toEqual(['success', 0, 0, [taskKey()]]);
    expect(fake.rows('tasks')[0].details).toMatch(/₹1,500, but ₹1,000 was paid/);
    expect(mockRzp.payments.refund).not.toHaveBeenCalled();
  });
  it.each([
    ['another currency', { currency: 'USD' }, /₹1,500, but 1500 USD was paid/, /1500 USD$/],
    ['half of it sent back in the dashboard', { amount_refunded: 75000, refund_status: 'partial' }, /A part of it was sent back in Razorpay/, /₹1,500$/],
  ])('%s: the same, with and without a held time, for an assessment and a plan', async (_n, more, text, title) => {
    for (const change of [() => {}, () => fake.table('slot_locks').splice(0), () => { fake.table('payments')[0].razorpay_params.notes.assessmentType = 'assessment'; }, () => { fake.table('payments')[0].plan_id = IDS.client; }]) {
      ['payments', 'slot_locks', 'tasks'].forEach((t) => fake.table(t).splice(0));
      await order();
      change();
      for (let i = 0; i < 2; i += 1) expect((await notice(entity(1, more))).status).toBe(200);
      expect([state(), fake.rows('client_packages')]).toEqual([['success', 0, 0, [taskKey()]], []]);
      expect(fake.rows('tasks')[0]).toMatchObject({ title: expect.stringMatching(title), details: expect.stringMatching(text) });
    }
    expect(mockRzp.payments.refund).not.toHaveBeenCalled();
  });
  it('a part sent back after it was booked changes nothing, also when its session is not on the payment yet', async () => {
    await order();
    await notice(entity(1));
    fake.table('payments')[0].session_id = null;
    for (let i = 0; i < 2; i += 1) expect((await notice(entity(1, { amount_refunded: 75000 }))).status).toBe(200);
    expect(state()).toEqual(['success', 1, 0, []]);
    expect(fake.rows('payments')[0].session_id).toBe(fake.rows('sessions')[0].id);
  });
  it('an order without a held time', async () => {
    await order();
    fake.table('slot_locks').splice(0);
    expect((await notice(wrong())).status).toBe(200);
    expect(state()).toEqual(['success', 0, 0, [taskKey()]]);
  });
  it('an assessment', async () => {
    await order();
    fake.table('payments')[0].razorpay_params.notes.assessmentType = 'assessment';
    expect((await notice(wrong())).status).toBe(200);
    expect(state()).toEqual(['success', 0, 0, [taskKey()]]);
  });
  it('a plan, and it is not granted after that', async () => {
    await order();
    fake.table('payments')[0].plan_id = IDS.client;
    for (const p of [wrong(), entity(1)]) expect((await notice(p)).status).toBe(200);
    expect([state(), fake.rows('client_packages')]).toEqual([['success', 0, 0, [taskKey()]], []]);
  });
  it('the task could not be written: 500, and the repeated notice writes it', async () => {
    await order();
    ['insert', 'upsert'].forEach((op) => fake.failNext('tasks', op, { message: 'away' }));
    expect((await notice(wrong())).status).toBe(500);
    expect((await notice(wrong())).status).toBe(200);
    expect(state()).toEqual(['success', 0, 0, [taskKey()]]);
  });
});

describe('the database gives no answer', () => {
  /** The next question about this column of this table gets no answer. */
  const failsAt = (table, column) => {
    const { supabaseAdmin } = require('../config/supabase');
    const real = supabaseAdmin.from.bind(supabaseAdmin);
    return jest.spyOn(supabaseAdmin, 'from').mockImplementation((name) => {
      const asked = real(name);
      if (name !== table) return asked;
      const eq = asked.eq.bind(asked);
      asked.eq = (c, v) => { const q = eq(c, v); if (c === column) q.maybeSingle = async () => ({ data: null, error: { code: '57P01', message: 'away' } }); return q; };
      return asked;
    });
  };
  it.each([['payments', 'razorpay_order_id'], ['payments', 'razorpay_payment_id'], ['sessions', 'id']])('%s by %s, of a payment that is booked: 500, not taken for "no row"', async (table, column) => {
    await order();
    expect((await notice(entity(1))).status).toBe(200);
    const spy = failsAt(table, column);
    expect((await notice(entity(1))).status).toBe(500);
    spy.mockRestore();
    expect((await notice(entity(1))).status).toBe(200);
    expect(state()).toEqual(['success', 1, 0, []]);
  });
});
