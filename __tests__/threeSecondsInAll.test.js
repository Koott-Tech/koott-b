/**
 * Story 7.3: a client who has just paid waits 3 seconds for Razorpay in all, not for each question, and one
 * address may look at several payments. Here each second of Razorpay is a real one.
 *
 * Written down before the first run:
 *   staff booked by hand since the order   asked three times one after another: 3 seconds in all, to staff
 *   the time was taken, silent             409 in 3 seconds; nothing is sent; refund-check sends it, once,
 *     from the start, or at the list       also with the notice and the browser again
 *   the page asks, and finds it paid       the 2 seconds of that question count too
 *   a refund being sent                    is not cut off
 *   the client cancels a session           waits for Razorpay as long as before, and is refunded at once
 *   what goes on after the answer          has the ordinary limits again
 *   the page after paying                  11 visits in full (27 questions each) from one address; then 429. Another address: its own
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const mockRzp = {
  orders: { create: jest.fn(), fetch: jest.fn(), fetchPayments: jest.fn() },
  payments: { all: jest.fn(), fetch: jest.fn(), refund: jest.fn(), fetchMultipleRefund: jest.fn() },
};
jest.mock('razorpay', () => jest.fn(() => mockRzp));
jest.mock('../utils/sessionSlots', () => ({ ...jest.requireActual('../utils/sessionSlots'), checkSlotBookable: jest.fn(async () => ({ ok: true })) }));
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
['emailService', 'whatsapp', 'meetLinkService', 'userInteractionLogger', 'leads', 'auditLogger'].forEach((m) => jest.doMock(`../utils/${m}`, () => stub()));
['sessionReminderService', 'receiptService'].forEach((m) => jest.doMock(`../services/${m}`, () => stub()));

const path = require('path');
const journey = require('./support/journeyApp.cjs');

journey.setTestEnv();
const request = require('supertest');
const fake = require('./support/fakeSupabase.cjs');
const { checkOpenRefunds } = require('../utils/razorpayRefunds');
const { forWhoHasPaid, whileTheyWait, ifTheyPaid } = require('../utils/razorpayRecovery');
const { IDS } = journey;

const quiet = jest.spyOn(console, 'log').mockImplementation(() => {});
const app = journey.buildApp({
  '/api/payment': require('../routes/payment'),
  '/api/clients': journey.requireWithoutBabel(path.join(__dirname, '../routes/clients.js'), require, [path.join(__dirname, '../controllers/clientController.js')]),
});
quiet.mockRestore();
const [ORDER, PAY] = ['order_THREE000000001', 'pay_THREE000000001'];
const id = (n) => `0e2e0000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ago = (minutes) => new Date(Date.now() - minutes * 60e3).toISOString();
const never = () => new Promise(() => {});
const after = (ms, answer) => () => new Promise((r) => { setTimeout(() => r(answer), ms); });
const paid = (more) => ({ id: PAY, order_id: ORDER, amount: 150000, amount_refunded: 0, currency: 'INR', status: 'captured', created_at: Math.floor(Date.now() / 1000), ...more });
const NONE = { items: [] };

let address = 0; // the site's limits count each one
const from = (r) => r.set('X-Forwarded-For', `10.8.0.${address += 1}`);
const asClient = (r) => r.set('Authorization', `Bearer ${journey.tokenFor(IDS.user, 'client')}`);
const browser = () => from(request(app).post('/api/payment/success')).send({ razorpay_order_id: ORDER, razorpay_payment_id: PAY, razorpay_signature: journey.checkoutSignature(ORDER, PAY) });
const page = () => from(request(app).get(`/api/payment/booking-status/${ORDER}`));
const notice = () => {
  const raw = JSON.stringify({ entity: 'event', event: 'payment.captured', payload: { payment: { entity: paid() } } });
  return request(app).post('/api/payment/webhook').set('Content-Type', 'application/json').set('x-razorpay-event-id', 'evt_1').set('x-razorpay-signature', journey.webhookSignature(raw)).send(raw);
};
const timed = async (call) => { const begun = Date.now(); const res = await call(); return [res, Date.now() - begun]; };
const threeSeconds = (ms) => { expect(ms).toBeGreaterThan(2900); expect(ms).toBeLessThan(4500); };

const order = async () => {
  const res = await asClient(request(app).post('/api/payment/create-order')).send({
    psychologistId: IDS.therapist, amount: 1500, packageId: 'individual', sessionType: 'Individual Session', clientName: 'Test Client', clientEmail: 'client@e2e.test',
    clientPhone: '+919999999999', scheduledDate: journey.istDate(5), scheduledTime: '10:00:00',
  });
  expect(res.status).toBe(200);
  Object.assign(fake.table('payments')[0], { created_at: ago(1) });
};
/** Its hold is over and somebody else has the time. */
const taken = async () => {
  await order();
  Object.assign(fake.table('slot_locks')[0], { slot_expires_at: ago(1) });
  fake.table('sessions').push({ id: id(140), client_id: id(141), psychologist_id: IDS.therapist, scheduled_date: journey.istDate(5), scheduled_time: '10:00:00', status: 'booked', session_type: 'individual', created_at: ago(5) });
};
const refunds = () => [fake.rows('refund_requests').map((r) => r.status), mockRzp.payments.refund.mock.calls.length];
const job = async () => { Object.assign(fake.table('refund_requests')[0], { created_at: ago(3), updated_at: ago(3) }); return checkOpenRefunds(); };

beforeEach(() => {
  fake.reset({ ...journey.seedPeople(), tasks: [], refund_requests: [], teams: [{ id: id(130), name: 'Finance' }, { id: id(131), name: 'Operations' }] });
  Object.values(mockRzp).forEach((part) => Object.values(part).forEach((f) => f.mockReset()));
  mockRzp.orders.create.mockImplementation(async (o) => ({ id: ORDER, amount: o.amount, currency: 'INR' }));
  mockRzp.payments.fetchMultipleRefund.mockResolvedValue(NONE);
  mockRzp.payments.refund.mockImplementation(async (_id, b) => ({ id: 'rfnd_1', amount: b.amount, status: 'processed', notes: b.notes }));
  ['log', 'warn', 'error'].forEach((k) => jest.spyOn(console, k).mockImplementation(() => {}));
});
afterEach(async () => { await journey.settle(); jest.restoreAllMocks(); });

it('staff booked by hand since the order: 3 seconds in all, and to staff', async () => {
  await order();
  fake.table('sessions').push({ id: id(152), client_id: IDS.client, psychologist_id: IDS.therapist, status: 'booked', payment_id: null, scheduled_date: journey.istDate(6), scheduled_time: '12:00:00', created_at: new Date(Date.now() + 1000).toISOString() });
  mockRzp.payments.fetch.mockImplementation(never);
  const [res, ms] = await timed(browser);
  threeSeconds(ms);
  expect([res.status, fake.rows('sessions').length, fake.rows('tasks').map((t) => t.auto_key), mockRzp.payments.fetch.mock.calls.length]).toEqual([500, 1, [`paid-nothing:${fake.rows('payments')[0].id}`], 1]);
}, 15000);

describe('the time was taken', () => {
  it.each([
    ['from the first question on', () => mockRzp.payments.fetch.mockImplementation(never)],
    ['when asked for the refunds there are', () => { mockRzp.payments.fetch.mockResolvedValue(paid()); mockRzp.payments.fetchMultipleRefund.mockImplementation(never); }],
  ])('Razorpay is silent %s: nothing is sent, refund-check sends it, and only once', async (_what, silent) => {
    await taken();
    silent();
    const [res, ms] = await timed(browser);
    threeSeconds(ms);
    expect([res.status, res.body.code, res.body.refunded]).toEqual([409, 'SLOT_ALREADY_BOOKED', false]);
    expect(refunds()).toEqual([['pending'], 0]);
    mockRzp.payments.fetch.mockResolvedValue(paid());
    mockRzp.payments.fetchMultipleRefund.mockResolvedValue(NONE);
    await job();
    expect(refunds()).toEqual([['refunded'], 1]);
    await job();
    await notice();
    await browser();
    expect([refunds(), fake.rows('sessions').length]).toEqual([[['refunded'], 1], 1]);
  }, 15000);
  it('the job, the notice and the browser all at once, after such a silence: one refund', async () => {
    await taken();
    mockRzp.payments.fetch.mockImplementation(never);
    await browser();
    mockRzp.payments.fetch.mockResolvedValue(paid());
    await Promise.all([job(), notice(), browser()]);
    expect(refunds()).toEqual([['refunded'], 1]);
  }, 15000);
  it('the page asks and finds it paid after 2 seconds: one more second for the rest', async () => {
    await taken();
    Object.assign(fake.table('slot_locks')[0], { status: 'SLOT_HELD' });
    mockRzp.orders.fetchPayments.mockImplementation(after(2000, { items: [paid()] }));
    mockRzp.payments.fetch.mockImplementation(never);
    const [res, ms] = await timed(page);
    threeSeconds(ms);
    expect([res.status, refunds()]).toEqual([200, [['pending'], 0]]);
  }, 15000);
  it('a refund that takes 4 seconds to send is waited for', async () => {
    await taken();
    mockRzp.payments.fetch.mockResolvedValue(paid());
    mockRzp.payments.refund.mockImplementation((_id, b) => after(4000, { id: 'rfnd_1', amount: b.amount, status: 'processed', notes: b.notes })());
    const [res, ms] = await timed(browser);
    expect(ms).toBeGreaterThan(3900);
    expect([res.status, res.body.refunded, refunds()]).toEqual([409, true, [['refunded'], 1]]);
  }, 15000);
});

it.each([['payments.fetch', 'fetch', () => paid()], ['the list of refunds', 'fetchMultipleRefund', () => NONE]])('a client cancels, and Razorpay needs 4 seconds for %s: refunded at once, as before', async (_what, call, answer) => {
  const [session, payment] = [id(160), id(161)];
  fake.table('sessions').push({ id: session, client_id: IDS.client, psychologist_id: IDS.therapist, payment_id: payment, status: 'booked', scheduled_date: journey.istDate(5), scheduled_time: '10:00:00', price: 1500, session_type: 'Individual Session' });
  fake.table('payments').push({ id: payment, session_id: session, client_id: IDS.client, psychologist_id: IDS.therapist, amount: 1500, currency: 'INR', status: 'success', razorpay_order_id: ORDER, razorpay_payment_id: PAY });
  mockRzp.payments.fetch.mockResolvedValue(paid());
  mockRzp.payments[call].mockImplementationOnce(after(4000, answer()));
  const [res, ms] = await timed(() => asClient(from(request(app).put(`/api/clients/sessions/${session}/cancel`))).send({}));
  expect(ms).toBeGreaterThan(3900);
  expect([res.status, res.body.data.refund, refunds()]).toEqual([200, { status: 'sent', amount: 1500 }, [['refunded'], 1]]);
}, 15000);

it('what goes on after the answer has the ordinary limits, and two requests do not share', async () => {
  let later;
  const slow = after(300, 'answer');
  await forWhoHasPaid(async () => {
    await expect(whileTheyWait(never)).rejects.toThrow('no answer in time');
    const asked = jest.fn(slow);
    await expect(ifTheyPaid(asked)).rejects.toThrow('no answer in time');
    expect(asked).not.toHaveBeenCalled();
    await forWhoHasPaid(async () => { expect(await ifTheyPaid(slow)).toBe('answer'); })({}, {}); // another request
    later = new Promise((r) => { setTimeout(r, 50); }).then(() => Promise.all([ifTheyPaid(slow), whileTheyWait(slow)]));
  })({}, {});
  expect(await later).toEqual(['answer', 'answer']);
}, 15000);

it('the page after paying: 11 visits in full from one address, and then no more; another address has its own', async () => {
  await order();
  Object.assign(fake.table('payments')[0], { created_at: new Date().toISOString() });
  const ask = (ip) => request(app).get(`/api/payment/booking-status/${ORDER}`).set('X-Forwarded-For', ip);
  const seen = [];
  for (let i = 0; i < 300; i += 1) seen.push((await ask('10.9.0.1')).status);
  expect(new Set(seen)).toEqual(new Set([200]));
  expect([(await ask('10.9.0.1')).status, (await ask('10.9.0.2')).status]).toEqual([429, 200]);
}, 30000);
