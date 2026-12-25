/**
 * Story 7.3: Razorpay's notices about payments koott-b has no row for. Koott's one Razorpay account
 * is used by other sites too. Through HTTP with real signatures; our payment begins with the site's own
 * order. On Postgres, with the times: deploy/local-aws/foreignPaymentsProof.js.
 *
 * Written down before the first run:
 *   not ours (another receipt, none, or no order)  200, nothing written, sent or asked of staff
 *   ours or not known, without a row               200, kept once, no task; booked once when the row comes;
 *                                                  after 2 hours (not known: a day) one task, never two
 *   the database gives no answer                   500, and nothing is kept
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const mockRzp = {
  orders: { create: jest.fn(), fetch: jest.fn(), fetchPayments: jest.fn() },
  payments: { fetch: jest.fn(), refund: jest.fn(), fetchMultipleRefund: jest.fn(async () => ({ items: [] })) },
};
jest.mock('razorpay', () => jest.fn(() => mockRzp));
jest.mock('../utils/sessionSlots', () => ({ ...jest.requireActual('../utils/sessionSlots'), checkSlotBookable: jest.fn(async () => ({ ok: true })) }));
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/emailService', () => stub());
jest.mock('../utils/whatsapp', () => stub());
jest.mock('../utils/meetLinkService', () => stub());
jest.mock('../utils/userInteractionLogger', () => stub());
jest.mock('../services/sessionReminderService', () => stub());
jest.mock('../services/receiptService', () => stub());
jest.mock('../analytics/analytics.service', () => stub());
jest.mock('../utils/leads', () => stub());
jest.mock('../utils/auditLogger', () => stub());

const journey = require('./support/journeyApp.cjs');

journey.setTestEnv();
const request = require('supertest');
const fake = require('./support/fakeSupabase.cjs');
const logger = require('../utils/logger');
const { generateTransactionId } = require('../config/razorpay');
const { whose, lookAgain } = require('../services/unknownPayments');
const { IDS } = journey;

const app = journey.buildApp({ '/api/payment': require('../routes/payment') });
const HOUR = 3600e3;
const [ORDER, PAY] = ['order_OURS0000000001', 'pay_OURS0000000001'];
const WIX = 'order_WIX00000000001';
const at = Math.floor(Date.now() / 1000);
let orders; // what Razorpay knows: id -> { id, receipt }
let said; // every line of the log

const entity = (id, order, more = {}) => ({ id, order_id: order, amount: 150000, currency: 'INR', status: 'captured', method: 'upi', created_at: at, email: 'person@example.test', contact: '+910000000001', notes: { name: 'Private Person' }, ...more });
const send = (event, payload) => {
  const raw = JSON.stringify({ entity: 'event', event, payload });
  return request(app).post('/api/payment/webhook').set('Content-Type', 'application/json').set('x-razorpay-event-id', 'evt_1').set('x-razorpay-signature', journey.webhookSignature(raw)).send(raw);
};
const captured = (id, order, more) => send('payment.captured', { payment: { entity: entity(id, order, more) } });
const order = async () => {
  const res = await request(app).post('/api/payment/create-order').set('Authorization', `Bearer ${journey.tokenFor(IDS.user, 'client')}`).send({
    psychologistId: IDS.therapist, amount: 1500, packageId: 'individual', sessionType: 'Individual Session', clientName: 'Test Client', clientEmail: 'client@e2e.test',
    clientPhone: '+919999999999', scheduledDate: journey.istDate(5), scheduledTime: '10:00:00',
  });
  expect(res.status).toBe(200);
};
/** The site's order, whose row is not here yet. → brings it, as the copy does */
const withoutRow = async () => { await order(); const [row] = fake.table('payments').splice(0); return () => fake.table('payments').push(row); };
const kept = () => fake.rows('unknown_payments');
const tasks = () => fake.rows('tasks').map((t) => t.auto_key);
const nothing = () => expect([kept(), tasks(), fake.rows('sessions'), fake.rows('payments'), fake.rows('refund_requests')]).toEqual([[], [], [], [], []]);

beforeEach(() => {
  fake.reset({ ...journey.seedPeople(), tasks: [], teams: [{ id: '0e2e0000-0000-4000-8000-000000000130', name: 'Finance' }] });
  jest.clearAllMocks();
  orders = new Map([[WIX, { id: WIX, receipt: 'wix-7f1c2d', notes: { clientName: 'Private Person' } }]]);
  mockRzp.orders.create.mockImplementation(async (o) => { orders.set(ORDER, { id: ORDER, receipt: o.receipt }); return { id: ORDER, amount: o.amount, currency: 'INR' }; });
  mockRzp.orders.fetch.mockImplementation(async (id) => { if (!orders.has(id)) throw Object.assign(new Error('no'), { statusCode: 400 }); return orders.get(id); });
  mockRzp.orders.fetchPayments.mockImplementation(async () => ({ items: [entity(PAY, ORDER)] }));
  mockRzp.payments.fetch.mockResolvedValue({ amount: 150000, amount_refunded: 0 });
  said = [];
  ['log', 'warn', 'error'].forEach((k) => jest.spyOn(console, k).mockImplementation((...a) => { said.push(JSON.stringify(a)); }));
  ['info', 'warn', 'error'].forEach((k) => jest.spyOn(logger, k).mockImplementation((...a) => { said.push(JSON.stringify(a)); }));
});
afterEach(async () => { await journey.settle(); jest.restoreAllMocks(); });

describe('whose a payment is', () => {
  it.each([
    ['ours', 'as koott-b and the old portal make it', () => generateTransactionId()], ['ours', 'as the old portal made it until February 2026', () => 'TXN_1765000000000_k3x9q2z1p'],
    ['foreign', 'neither form', () => 'TXN_1765000000000_k3x9q2z1p7'], ['foreign', 'no receipt', () => null], ['foreign', 'another', () => 'TXN_123'],
    ['foreign', 'ours with something behind it', () => `${generateTransactionId()}x`],
  ])('%s: %s', async (who, _what, receipt) => {
    orders.set('order_X', { id: 'order_X', receipt: receipt() });
    expect(await whose({ order_id: 'order_X' })).toBe(who);
  });
  it('one rule for the whole of koott-b, beside the function that makes the receipt', () => {
    const { OUR_RECEIPT } = require('../config/razorpay');
    expect(generateTransactionId()).toMatch(OUR_RECEIPT);
    ['', 'wix-0001', 'TXN_1_ab', `x${generateTransactionId()}`].forEach((r) => expect(r).not.toMatch(OUR_RECEIPT));
  });
  it('no order: foreign, and Razorpay is not asked', async () => {
    expect(await whose({ order_id: null })).toBe('foreign');
    expect(mockRzp.orders.fetch).not.toHaveBeenCalled();
  });
  it('Razorpay does not know the order, or does not answer: not known, within 2 seconds', async () => {
    expect(await whose({ order_id: 'order_NOBODY' })).toBeNull();
    mockRzp.orders.fetch.mockImplementation(() => new Promise(() => {}));
    const begun = Date.now();
    expect(await whose({ order_id: 'order_X' })).toBeNull();
    expect(Date.now() - begun).toBeLessThan(2500);
  });
});

describe('not ours: 200, one line, nothing else', () => {
  const refund = { entity: { id: 'rfnd_WIX1', payment_id: 'pay_WIX1', amount: 150000, status: 'processed', notes: { refund_request_id: IDS.client } } };
  it.each([
    ['payment.captured', () => ({ payment: { entity: entity('pay_WIX1', WIX) } })],
    ['payment.captured', () => ({ payment: { entity: entity('pay_WIX1', null) } })],
    ['payment.captured', () => ({})],
    ['order.paid', () => ({ payment: { entity: entity('pay_WIX1', WIX) }, order: { entity: orders.get(WIX) } })],
    ['payment.failed', () => ({ payment: { entity: entity('pay_WIX1', WIX, { status: 'failed' }) } })],
    ['payment.failed', () => ({ payment: { entity: entity('pay_WIX1', null, { status: 'failed' }) } })],
    ['refund.created', () => ({ refund, payment: { entity: entity('pay_WIX1', WIX) } })],
    ['refund.processed', () => ({ refund, payment: { entity: entity('pay_WIX1', WIX, { status: 'refunded', amount_refunded: 150000 }) } })],
    ['refund.processed', () => ({ refund, payment: { entity: entity('pay_WIX1', WIX, { amount_refunded: 50000 }) } })],
    ['refund.failed', () => ({ refund })],
  ])('%s, %#', async (event, payload) => {
    expect((await send(event, payload())).status).toBe(200);
    nothing();
    expect(mockRzp.payments.refund).not.toHaveBeenCalled();
    expect(said.join()).not.toMatch(/example\.test|910000000001|Private Person/);
    if (['payment.captured', 'order.paid'].includes(event)) expect(said.filter((l) => l.includes('razorpay.not-ours'))).toHaveLength(1);
  });
  it('order.paid brings its order: Razorpay is not asked', async () => {
    await send('order.paid', { payment: { entity: entity('pay_WIX1', WIX) }, order: { entity: orders.get(WIX) } });
    expect(mockRzp.orders.fetch).not.toHaveBeenCalled();
  });
});

describe('ours', () => {
  it.each([['payment.captured', 'order.paid'], ['order.paid', 'payment.captured'], ['order.paid', 'order.paid']])('%s, then %s: booked once', async (...events) => {
    await order();
    for (const event of events) expect((await send(event, { payment: { entity: entity(PAY, ORDER) } })).status).toBe(200);
    expect([fake.rows('sessions').length, kept(), tasks(), mockRzp.orders.fetch.mock.calls.length]).toEqual([1, [], [], 0]);
  });
  it('order.paid of a payment that is not captured books nothing', async () => {
    await order();
    expect((await send('order.paid', { payment: { entity: entity(PAY, ORDER, { status: 'authorized' }) } })).status).toBe(200);
    expect([fake.rows('sessions'), kept()]).toEqual([[], []]);
  });
  it('its row comes later: kept once, booked once, no task', async () => {
    const bring = await withoutRow();
    for (let i = 0; i < 2; i += 1) expect((await captured(PAY, ORDER)).status).toBe(200);
    expect(kept()).toMatchObject([{ razorpay_payment_id: PAY, razorpay_order_id: ORDER, amount_paise: 150000, is_ours: true, ended: null }]);
    expect(JSON.stringify(kept())).not.toMatch(/example\.test|Private/);
    expect(await lookAgain()).toEqual({ open: 1, handled: 0, foreign: 0, tasks: 0 });
    bring();
    expect(await lookAgain()).toEqual({ open: 1, handled: 1, foreign: 0, tasks: 0 });
    expect((await captured(PAY, ORDER)).status).toBe(200);
    expect(await lookAgain()).toEqual({ open: 0, handled: 0, foreign: 0, tasks: 0 });
    expect([fake.rows('sessions').length, kept()[0].ended, tasks()]).toEqual([1, 'handled', []]);
  });
  it('the job booking-recovery looks again', async () => {
    const bring = await withoutRow();
    await captured(PAY, ORDER);
    bring();
    await require('../jobs/recoveryJob').runRecoveryJob();
    expect([fake.rows('sessions').length, kept()[0].ended]).toEqual([1, 'handled']);
  });
  it('no row after 2 hours: one task, and no second one', async () => {
    await withoutRow();
    await captured(PAY, ORDER);
    expect((await lookAgain(Date.now() + 2 * HOUR - 60e3)).tasks).toBe(0);
    expect((await lookAgain(Date.now() + 2 * HOUR + 60e3)).tasks).toBe(1);
    await captured(PAY, ORDER);
    expect((await lookAgain(Date.now() + 9 * HOUR)).open).toBe(0);
    expect([tasks(), kept()[0].ended]).toEqual([[`paid-unknown:${PAY}`], 'told']);
  });
  it('the task could not be written: tried again', async () => {
    await withoutRow();
    await captured(PAY, ORDER);
    ['insert', 'upsert'].forEach((op) => fake.failNext('tasks', op, { message: 'away' }));
    expect((await lookAgain(Date.now() + 3 * HOUR)).tasks).toBe(0);
    expect(kept()[0].ended).toBeNull();
    for (let i = 0; i < 2; i += 1) await lookAgain(Date.now() + 3 * HOUR);
    expect([tasks().length, kept()[0].ended]).toEqual([1, 'told']);
  });
  /** Lines before ours whose rows are here and about which Razorpay does not answer. */
  const silentOnes = (n) => {
    const [row] = fake.rows('payments');
    Array.from({ length: n }, (_, i) => `B${i}`).forEach((k, i) => {
      fake.table('payments').push({ ...row, id: `0e2e0000-0000-4000-8000-00000000aaa${i}`, razorpay_order_id: `order_${k}` });
      fake.table('unknown_payments').push({ razorpay_payment_id: `pay_${k}`, razorpay_order_id: `order_${k}`, amount_paise: 150000, is_ours: true, first_seen_at: new Date().toISOString(), last_seen_at: new Date(i).toISOString(), ended_at: null, ended: null });
    });
    mockRzp.orders.fetchPayments.mockImplementation(async (id) => { if (id !== ORDER) throw new Error('no answer'); return { items: [entity(PAY, ORDER)] }; });
  };
  it('Razorpay does not answer about another one first: ours is booked all the same, and the other waits a day for its task', async () => {
    const bring = await withoutRow();
    await captured(PAY, ORDER); bring(); silentOnes(1);
    expect(await lookAgain(Date.now() + 3 * HOUR)).toEqual({ open: 2, handled: 1, foreign: 0, tasks: 0 });
    expect([fake.rows('sessions').length, tasks()]).toEqual([1, []]);
    expect((await lookAgain(Date.now() + 25 * HOUR)).tasks).toBe(1);
    expect(tasks()).toEqual(['paid-unknown:pay_B0']);
  });
  it('three times no answer: the rest is not asked about in this run, nothing is said of it, and it comes first in the next', async () => {
    const bring = await withoutRow();
    await captured(PAY, ORDER); bring(); silentOnes(4);
    expect(await lookAgain(Date.now() + 3 * HOUR)).toEqual({ open: 5, handled: 0, foreign: 0, tasks: 0 });
    expect(mockRzp.orders.fetchPayments).toHaveBeenCalledTimes(3);
    expect((await lookAgain(Date.now() + 3 * HOUR)).handled).toBe(1);
    expect([fake.rows('sessions').length, tasks()]).toEqual([1, []]);
  });
  it('all of it was sent back in Razorpay meanwhile: no task', async () => {
    await withoutRow();
    await captured(PAY, ORDER);
    mockRzp.payments.fetch.mockResolvedValue({ amount: 150000, amount_refunded: 150000 });
    await lookAgain(Date.now() + 3 * HOUR);
    expect([tasks(), kept()[0].ended]).toEqual([[], 'sent back']);
  });
});

describe('not known whose', () => {
  const silent = () => mockRzp.orders.fetch.mockRejectedValue(new Error('no answer'));
  it('kept; then Razorpay says it is not ours: ended, no task', async () => {
    silent();
    expect((await captured('pay_WIX1', WIX)).status).toBe(200);
    expect(kept()).toMatchObject([{ is_ours: null }]);
    mockRzp.orders.fetch.mockResolvedValue(orders.get(WIX));
    expect(await lookAgain(Date.now() + 9 * HOUR)).toEqual({ open: 1, handled: 0, foreign: 1, tasks: 0 });
    expect(tasks()).toEqual([]);
  });
  it('never an answer: one task after a day, not after 2 hours', async () => {
    silent();
    await captured('pay_WIX1', WIX);
    expect((await lookAgain(Date.now() + 3 * HOUR)).tasks).toBe(0);
    expect((await lookAgain(Date.now() + 25 * HOUR)).tasks).toBe(1);
  });
});

describe('the database gives no answer: 500, Razorpay repeats it', () => {
  it('while the row is looked for: not taken for a payment without a row', async () => {
    await order();
    for (let i = 0; i < 3; i += 1) fake.failNext('payments', 'select', { code: '57P01', message: 'away' }); // each of its three lookups
    expect((await captured(PAY, ORDER)).status).toBe(500);
    expect(kept()).toEqual([]);
  });
  it('while it is kept', async () => {
    await withoutRow();
    fake.failNext('unknown_payments', 'upsert', { code: '57P01', message: 'away' });
    expect((await captured(PAY, ORDER)).status).toBe(500);
    expect((await captured(PAY, ORDER)).status).toBe(200);
    expect(kept()).toHaveLength(1);
  });
});

it('a mixed day: ours booked once, the others leave nothing', async () => {
  await order();
  const all = await Promise.all([
    captured(PAY, ORDER), captured('pay_WIX1', WIX), captured('pay_LINK', null), captured(PAY, ORDER),
    send('payment.failed', { payment: { entity: entity('pay_WIX2', WIX, { status: 'failed' }) } }),
    send('order.paid', { payment: { entity: entity('pay_WIX1', WIX) }, order: { entity: orders.get(WIX) } }),
  ]);
  expect(all.map((r) => r.status)).toEqual([200, 200, 200, 200, 200, 200]);
  expect([fake.rows('sessions').length, kept(), tasks()]).toEqual([1, [], []]);
});
