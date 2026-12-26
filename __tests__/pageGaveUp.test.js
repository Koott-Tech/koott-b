/**
 * Story 7.3, the whole way of a client who paid while Razorpay is silent: the page after paying asks until
 * it gives up (koott-f, booking/paymentResult/pollBookingStatus.js: 21 questions), and the booking is made
 * later, when Razorpay answers again. Neither the browser's own call nor the notice arrived before.
 *
 * Written down before the first run:
 *   every answer to the page      200 and SLOT_HELD: never 5xx ("koott-b is away" there), an error or "failed"
 *   the page has given up         nothing booked, marked or sent; the jobs, Razorpay still silent, change nothing
 *   then the notice, or a job     one session, one calendar entry, 3 emails, 2 WhatsApp messages
 *   the others after it           nothing more
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const mockRzp = {
  orders: { create: jest.fn(), fetch: jest.fn(), fetchPayments: jest.fn() },
  payments: { all: jest.fn(), fetch: jest.fn(), refund: jest.fn(), fetchMultipleRefund: jest.fn() },
};
jest.mock('razorpay', () => jest.fn(() => mockRzp));
const mockSent = { links: 0, mails: [], whatsapps: [] };
jest.mock('../utils/meetLinkService', () => ({
  generateSessionMeetLink: async (d) => { mockSent.links += 1; return { success: true, meetLink: 'https://meet.example.test/a', eventId: d.eventId }; },
  deleteCalendarEvent: async () => ({ success: true }),
}));
jest.mock('../utils/whatsapp/senders/interakt', () => ({
  missing: () => null,
  send: async (m) => { mockSent.whatsapps.push(m.type); return { outcome: 'accepted', id: `m-${mockSent.whatsapps.length}`, answer: { result: true } }; },
}));
jest.mock('../utils/sessionSlots', () => ({ ...jest.requireActual('../utils/sessionSlots'), checkSlotBookable: jest.fn(async () => ({ ok: true })) }));
['userInteractionLogger', 'leads', 'auditLogger'].forEach((m) => jest.doMock(`../utils/${m}`, () => require('./support/fakeSupabase.cjs').stubModule()));
jest.mock('../services/receiptService', () => ({ generateAndStoreReceipt: jest.fn(async () => null) }));

const journey = require('./support/journeyApp.cjs');

journey.setTestEnv();
Object.assign(process.env, { EMAILS_OFF: 'false', COMPANY_ADMIN_EMAIL: 'staff@example.test' });
const request = require('supertest');
const fake = require('./support/fakeSupabase.cjs');
const emailService = require('../utils/emailService');
const { sweepUnfinishedBookings, bookingQueue } = require('../services/sessionCreationService');
const { runRecoveryJob } = require('../jobs/recoveryJob');
const { byName } = require('../jobs/registry');
const { IDS } = journey;

const app = journey.buildApp({ '/api/payment': require('../routes/payment') });
const MINUTE = 60e3;
const [ORDER, PAY] = ['order_GAVEUP00000001', 'pay_GAVEUP00000001'];
const paid = () => ({ id: PAY, order_id: ORDER, amount: 150000, currency: 'INR', status: 'captured', method: 'upi', fee: 3540, created_at: Math.floor((Date.now() - 10 * MINUTE) / 1000) });
const silent = () => new Promise(() => {});
/** What the library does itself after 30 seconds: no answer, and no statusCode. */
const cutOff = async () => { throw new Error('timeout of 30000ms exceeded'); };

const notice = async () => {
  const raw = JSON.stringify({ entity: 'event', event: 'payment.captured', payload: { payment: { entity: paid() } } });
  const res = await request(app).post('/api/payment/webhook').set('Content-Type', 'application/json').set('x-razorpay-event-id', 'evt_1').set('x-razorpay-signature', journey.webhookSignature(raw)).send(raw);
  expect(res.status).toBe(200);
};
const cleanup = () => byName('slot-lock-cleanup').handler();
const LATER = { 'Razorpay’s notice': notice, 'the job slot-lock-cleanup': cleanup, 'the job booking-recovery': runRecoveryJob };

const sent = () => [fake.rows('sessions').length, mockSent.links, mockSent.mails.length, mockSent.whatsapps.length];
const money = () => JSON.stringify(['payments', 'slot_locks', 'sessions', 'tasks', 'refund_requests'].map((t) => fake.rows(t)));
const quiet = async () => { do await new Promise((r) => { setTimeout(r, 20); }); while (bookingQueue.running || bookingQueue.queue.length); };

let real;
beforeEach(() => {
  const people = journey.seedPeople();
  people.psychologists[0].phone = '+919000000002';
  fake.reset({ ...people, tasks: [], refund_requests: [], unknown_payments: [], teams: [{ id: '0e2e0000-0000-4000-8000-000000000130', name: 'Finance' }] });
  Object.assign(mockSent, { links: 0, mails: [], whatsapps: [] });
  ['log', 'warn', 'error'].forEach((k) => jest.spyOn(console, k).mockImplementation(() => {}));
  // The 3 seconds of each question are 30 ms here: 21 of them in full would be over a minute
  real = global.setTimeout;
  jest.spyOn(global, 'setTimeout').mockImplementation((fn, ms, ...a) => real(fn, ms === 3000 ? 30 : ms, ...a));
  emailService.transporter = {};
  jest.spyOn(emailService, 'post').mockImplementation(async (mail) => { mockSent.mails.push(mail.to); return { accepted: [mail.to] }; });
  mockRzp.orders.create.mockImplementation(async (o) => ({ id: ORDER, amount: o.amount, currency: 'INR' }));
});
afterEach(async () => { await quiet(); jest.restoreAllMocks(); });

it.each(Object.keys(LATER))('the page gives up, then %s: one booking, one set of messages', async (first) => {
  const made = await request(app).post('/api/payment/create-order').set('Authorization', `Bearer ${journey.tokenFor(IDS.user, 'client')}`).send({
    psychologistId: IDS.therapist, amount: 1500, packageId: 'individual', sessionType: 'Individual Session', clientName: 'Test Client', clientEmail: 'client@e2e.test',
    clientPhone: '+919999999999', scheduledDate: journey.istDate(5), scheduledTime: '10:00:00',
  });
  expect(made.status).toBe(200);
  fake.table('payments')[0].created_at = new Date(Date.now() - MINUTE).toISOString();
  const before = money();

  mockRzp.orders.fetchPayments.mockImplementation(silent);
  const asked = mockRzp.orders.fetchPayments.mock.calls.length;
  const from = `10.7.0.${Object.keys(LATER).indexOf(first) + 1}`; // the site's limit counts each address
  for (let attempt = 0; attempt <= 20; attempt += 1) {
    const res = await request(app).get(`/api/payment/booking-status/${ORDER}`).set('X-Forwarded-For', from);
    expect([res.status, res.body.success, res.body.data?.status, res.body.data?.payment?.status]).toEqual([200, true, 'SLOT_HELD', 'pending']);
  }
  expect(mockRzp.orders.fetchPayments.mock.calls.length - asked).toBe(21);
  expect([money(), sent()]).toEqual([before, [0, 0, 0, 0]]);

  // Fifteen minutes later the hold is over. Razorpay is still silent: the jobs leave everything as it is
  Object.assign(fake.table('slot_locks')[0], { slot_expires_at: new Date(Date.now() - MINUTE).toISOString() });
  Object.assign(fake.table('payments')[0], { created_at: new Date(Date.now() - 16 * MINUTE).toISOString() });
  mockRzp.orders.fetchPayments.mockImplementation(cutOff);
  mockRzp.payments.fetch.mockImplementation(cutOff);
  mockRzp.payments.all.mockImplementation(cutOff);
  await cleanup();
  await runRecoveryJob();
  expect([fake.rows('payments')[0].status, fake.rows('slot_locks')[0].status, fake.rows('tasks'), sent()]).toEqual(['pending', 'SLOT_HELD', [], [0, 0, 0, 0]]);

  // It answers again
  mockRzp.orders.fetchPayments.mockImplementation(async () => ({ items: [paid()] }));
  mockRzp.payments.fetch.mockImplementation(async () => paid());
  mockRzp.payments.all.mockImplementation(async ({ skip }) => ({ items: skip ? [] : [paid()] }));
  await LATER[first]();
  await quiet();
  const once = [1, 1, 3, 2];
  expect([sent(), fake.rows('payments')[0]]).toEqual([once, expect.objectContaining({ status: 'success', razorpay_payment_id: PAY, session_id: fake.rows('sessions')[0].id })]);
  expect([new Set(mockSent.mails).size, new Set(mockSent.whatsapps).size]).toEqual([3, 2]);

  for (const again of Object.values(LATER)) { await again(); await quiet(); }
  await sweepUnfinishedBookings({ againMs: 1, leaveMs: 0 });
  await quiet();
  expect([sent(), fake.rows('tasks'), fake.rows('refund_requests')]).toEqual([once, [], []]);
  const res = await request(app).get(`/api/payment/booking-status/${ORDER}`).set('X-Forwarded-For', from);
  expect(res.body.data).toMatchObject({ status: 'COMPLETED', payment: { status: 'success' } });
}, 30000);
