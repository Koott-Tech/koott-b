/**
 * Story 5.8, second review: what staff decided stays decided, and what the refund window reads.
 *
 * Made-up people. Ravi paid ₹3,900 for a package of 3 (A1, A2, A3). Database and Razorpay are
 * stand-ins; the same rules on Postgres, with two programs, are in deploy/local-aws/guardsDecisions.js.
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const mockRzp = { orders: { create: jest.fn(), fetchPayments: jest.fn() }, payments: { fetch: jest.fn(), refund: jest.fn(), fetchMultipleRefund: jest.fn() }, refunds: { fetch: jest.fn() } };
jest.mock('razorpay', () => jest.fn(() => mockRzp));
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
const mockCalendar = { deleteCalendarEvent: jest.fn(async () => ({ success: true })), generateSessionMeetLink: jest.fn(async () => ({ success: false })) };
const mockEmail = { sendEmail: jest.fn(async () => ({})), sendCancellationNotification: jest.fn(async () => ({})) };
jest.mock('../utils/emailService', () => mockEmail);
jest.mock('../utils/whatsapp', () => stub());
jest.mock('../utils/meetLinkService', () => mockCalendar);
jest.mock('../utils/userInteractionLogger', () => stub());
jest.mock('../services/sessionReminderService', () => stub());
jest.mock('../services/receiptService', () => stub());
jest.mock('../analytics/analytics.service', () => stub());
jest.mock('../utils/leads', () => stub());
jest.mock('../utils/auditLogger', () => stub());

const path = require('path');
const crypto = require('crypto');
const journey = require('./support/journeyApp.cjs');

journey.setTestEnv();
process.env.RAZORPAY_TEST_WEBHOOK_SECRET = 'webhook-test-only';

const request = require('supertest');
const fake = require('./support/fakeSupabase.cjs');

const { IDS } = journey;
const quiet = jest.spyOn(console, 'log').mockImplementation(() => {});
const app = journey.buildApp({
  '/api/clients': journey.requireWithoutBabel(path.join(__dirname, '../routes/clients.js'), require, [path.join(__dirname, '../controllers/clientController.js')]),
  '/api/refunds': require('../routes/refunds'),
  '/api/admin': require('../routes/admin'),
});
quiet.mockRestore();
const { handleRazorpayWebhook } = require('../controllers/razorpayWebhookController');
const { executeRefund } = require('../controllers/refundsController');
const { checkOpenRefunds } = require('../utils/razorpayRefunds');

const as = (id, role) => (r) => r.set('Authorization', `Bearer ${journey.tokenFor(id, role)}`);
const ADMIN = '0e2e0000-0000-4000-8000-0000000000ad';
const [asClient, asOps, asAdmin] = [as(IDS.user, 'client'), as(IDS.ops, 'operations'), as(ADMIN, 'admin')];
const id = (n) => `0e2e0000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [A1, A2, A3] = [id(101), id(102), id(103)];
const [PAY, PACKAGE, PURCHASE, REQUEST] = [id(110), id(111), id(112), id(120)];
const [RZP_PAY, ORDER] = ['pay_RAVI000000001', 'order_RAVI1'];
const ago = (hours) => new Date(Date.now() - hours * 3600000).toISOString();

let atRazorpay;
const seed = ({ type = 'package_3', booked = 3, kind = 'Package Session', requests = [], extra = {} } = {}) => {
  const day = (n) => new Date(Date.now() + 330 * 60000 + n * 864e5).toISOString().slice(0, 10);
  atRazorpay = [];
  fake.reset({
    ...journey.seedPeople(),
    users: [...journey.seedPeople().users, { id: ADMIN, email: 'admin@e2e.test', role: 'admin', is_active: true }],
    packages: [{ id: PACKAGE, psychologist_id: IDS.therapist, package_type: type, session_count: 3, price: 3900, name: 'Pack' }],
    client_packages: [{ id: PURCHASE, client_id: IDS.client, psychologist_id: IDS.therapist, package_id: PACKAGE, package_type: type, total_sessions: 3, session_count: 3, remaining_sessions: 0, status: 'active', first_session_id: A1, purchased_at: '2026-12-01T00:00:00Z', created_at: '2026-12-01T00:00:00Z' }],
    sessions: [A1, A2, A3].slice(0, booked).map((sid, i) => ({
      id: sid, client_id: IDS.client, psychologist_id: IDS.therapist, package_id: PACKAGE, package_group_id: PURCHASE, package_session_number: i + 1, session_count: 3,
      status: 'booked', scheduled_date: day(5 + i), scheduled_time: '10:00:00', price: i ? 0 : 3900, payment_id: i ? null : PAY, session_type: kind, created_at: `2026-12-01T00:00:0${i}Z`, updated_at: ago(48),
    })),
    payments: [{ id: PAY, session_id: A1, client_id: IDS.client, psychologist_id: IDS.therapist, package_id: PACKAGE, amount: 3900, currency: 'INR', status: 'success', payment_method: 'card', razorpay_order_id: ORDER, razorpay_payment_id: RZP_PAY, created_at: '2026-12-01T00:00:00Z' }],
    refund_requests: requests, slot_locks: [], teams: [{ id: id(130), name: 'Finance' }], tasks: [], ...extra,
  });
  mockRzp.payments.fetch.mockImplementation(async () => ({ id: RZP_PAY, status: 'captured', amount: 390000, amount_refunded: atRazorpay.reduce((n, r) => n + r.amount, 0) }));
  mockRzp.payments.fetchMultipleRefund.mockImplementation(async (_p, { skip = 0, count: n = 10 } = {}) => ({ items: atRazorpay.slice(skip, skip + n) }));
  mockRzp.payments.refund.mockImplementation(async (_p, o) => { const r = { id: `rfnd_${atRazorpay.length + 1}`, status: 'processed', amount: o.amount, notes: o.notes }; atRazorpay.push(r); return r; });
};
const stateOf = () => fake.rows('refund_requests')[0]?.status;
const asked = (fn) => fake.log.filter((l) => l.table === `rpc:${fn}`).length;
const row = (more = {}) => ({
  id: REQUEST, session_id: A1, payment_id: PAY, client_id: IDS.client, psychologist_id: IDS.therapist, razorpay_payment_id: RZP_PAY, currency: 'INR', amount_paid: 3900, amount_suggested: 1300,
  amount_refunded: null, source: 'staff', requested_by_type: 'user', status: 'pending', razorpay_refund_id: null, razorpay_status: null, created_at: ago(30), updated_at: ago(30), decided_at: null, ...more,
});
const waiting = (hours) => row({ status: 'processing', razorpay_status: 'unknown', amount_refunded: 1300, refund_key: 'key-of-first-try', decided_at: ago(hours) });
const cancelled = () => Object.assign(session(A1), { status: 'canceled' });
const session = (sid) => fake.table('sessions').find((s) => s.id === sid);
const stored = () => fake.table('refund_requests').find((r) => r.id === REQUEST);
const post = (what, body = {}) => asOps(request(app).post(`/api/refunds/${REQUEST}/${what}`)).send(body);
const list = async (status = 'open') => (await asOps(request(app).get(`/api/refunds?status=${status}`))).body.data.requests;
const refused = (description, statusCode = 400) => Object.assign(new Error(description), { statusCode, error: { description } });
const noAnswer = () => new TypeError("Cannot read properties of undefined (reading 'status')");
const notice = async (event, payload) => {
  const body = { event, payload };
  const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
  await handleRazorpayWebhook({ body, headers: { 'x-razorpay-signature': crypto.createHmac('sha256', 'webhook-test-only').update(JSON.stringify(body)).digest('hex') } }, res);
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  ['log', 'warn', 'error'].forEach((k) => jest.spyOn(console, k).mockImplementation(() => {}));
});
afterEach(async () => { await journey.settle(); jest.restoreAllMocks(); });

describe('under `staff` nothing but a person sends money for a package session (j1)', () => {
  it.each([
    ['its session is gone', { session_id: null, source: 'system', requested_by_type: 'system' }],
    ['no session and no payment', { session_id: null, payment_id: null, source: 'system', requested_by_type: 'system' }],
    ['asked for under staff', { package_rule: 'staff' }],
    ['asked for under share, before the setting changed', { package_rule: 'share' }],
    ['from before the release, without a rule', {}],
  ])('an old request, %s: not by the job, and not by any code without a person', async (_n, more) => {
    seed({ requests: [row(more)] }); cancelled();
    await checkOpenRefunds();
    expect(asked('open_payment_refund')).toBe(0); // the job does not even take it up
    expect(await executeRefund(stored(), { amount: 1300 })).toEqual(expect.objectContaining({ ok: false, status: 409 }));
    expect(mockRzp.payments.refund).not.toHaveBeenCalled();
    expect(stored().status).toBe('pending');
    expect((await post('refund', { amount: 1300 })).status).toBe(200); // staff press Refund
    expect(mockRzp.payments.refund).toHaveBeenCalledTimes(1);
  });
});

it('the database refuses it as well, whatever the code thinks', async () => {
  const claim = async (more, by = null) => {
    seed({ requests: [row(more)] }); cancelled();
    return (await require('../config/supabase').supabaseAdmin.rpc('claim_refund', { p_request_id: REQUEST, p_amount: 1300, p_by_hand: false, p_outside: [], p_decided_by: by, p_note: null })).data;
  };
  expect(await claim({ package_rule: 'staff' })).toEqual(expect.objectContaining({ ok: false, reason: 'needs_staff' }));
  expect(await claim({ session_id: null, source: 'system', requested_by_type: 'system' })).toEqual(expect.objectContaining({ ok: false, reason: 'needs_staff' }));
  expect((await claim({ package_rule: 'staff' }, IDS.ops)).ok).toBe(true);
  expect((await claim({ session_id: null, slot_taken: true })).ok).toBe(true);
});

describe('a payment whose time was taken (j2)', () => {
  const paidLate = (requests = []) => seed({ requests, extra: {
    client_packages: [], sessions: [{ id: id(140), client_id: id(141), psychologist_id: IDS.therapist, scheduled_date: '2030-01-07', scheduled_time: '11:00:00', status: 'booked', session_type: 'Individual Session' }],
    payments: [{ id: PAY, session_id: null, client_id: IDS.client, psychologist_id: IDS.therapist, package_id: null, amount: 3900, currency: 'INR', status: 'success', razorpay_order_id: ORDER, razorpay_payment_id: RZP_PAY, razorpay_params: { notes: {} } }],
    slot_locks: [{ id: id(142), order_id: ORDER, psychologist_id: IDS.therapist, client_id: IDS.client, scheduled_date: '2030-01-07', scheduled_time: '11:00:00', status: 'FAILED', slot_expires_at: ago(1) }],
  } });
  const captured = { payment: { entity: { id: RZP_PAY, order_id: ORDER, amount: 390000, currency: 'INR', status: 'captured' } } };
  const slot = (more) => row({ session_id: null, source: 'system', requested_by_type: 'system', slot_taken: true, amount_suggested: 3900, ...more });

  it('opens one marked request and sends it', async () => {
    paidLate();
    expect((await notice('payment.captured', captured)).statusCode).toBe(200);
    expect(fake.rows('refund_requests')).toEqual([expect.objectContaining({ slot_taken: true, status: 'refunded', amount_refunded: 3900 })]);
  });
  it.each([['the time still taken', false], ['the time free again', true]])('closed by staff, %s: 200, no request, no refund, no booking', async (_n, free) => {
    paidLate([slot({ status: 'rejected', decision_note: 'Booked by hand' })]);
    if (free) fake.table('sessions').length = 0;
    expect((await notice('payment.captured', captured)).statusCode).toBe(200);
    await checkOpenRefunds();
    expect(fake.rows('refund_requests')).toHaveLength(1);
    expect(asked('claim_therapist_time')).toBe(0); // no booking is even tried
    expect(mockRzp.payments.refund).not.toHaveBeenCalled();
    expect(fake.rows('sessions').filter((s) => s.client_id === IDS.client)).toEqual([]);
  });
  it('stopped before its request is there: the payment is not finished, so the sweeper still finds it', async () => {
    paidLate();
    fake.table('payments')[0].status = 'pending';
    fake.failNext('rpc:open_payment_refund', 'rpc', { message: 'connection lost' });
    expect((await notice('payment.captured', captured)).statusCode).toBe(500);
    expect([fake.rows('refund_requests'), fake.rows('payments')[0].status]).toEqual([[], 'pending']);
    expect((await notice('payment.captured', captured)).statusCode).toBe(200);
    expect([stateOf(), mockRzp.payments.refund.mock.calls.length]).toEqual(['refunded', 1]);
  });
  it('stopped before it was sent: the job sends it, once; with Razorpay away the client hears nothing twice', async () => {
    paidLate([slot()]);
    mockRzp.payments.fetch.mockRejectedValueOnce(noAnswer());
    await checkOpenRefunds();
    expect(stored().status).toBe('pending');
    expect(mockEmail.sendEmail).not.toHaveBeenCalled();
    await checkOpenRefunds(); await checkOpenRefunds();
    expect(stored().status).toBe('refunded');
    expect(mockRzp.payments.refund).toHaveBeenCalledTimes(1);
  });
  it('the browser asks again after that: 409 and no booking, not "already processed"', async () => {
    paidLate([slot({ status: 'rejected' })]);
    const pay = journey.requireWithoutBabel(path.join(__dirname, '../controllers/paymentController.js'), require, []);
    const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
    await pay.handlePaymentSuccess({ body: { razorpay_order_id: ORDER, razorpay_payment_id: RZP_PAY, razorpay_signature: journey.checkoutSignature(ORDER, RZP_PAY) }, headers: {}, query: {} }, res);
    expect([res.statusCode, res.body.code, res.body.refunded]).toEqual([409, 'SLOT_ALREADY_BOOKED', false]);
  });
  it('a payment that had its session once is never sent back by a notice', async () => {
    paidLate();
    fake.table('slot_locks')[0].status = 'SESSION_CREATED';
    const { refundTakenSlot } = require('../controllers/razorpayWebhookController');
    const out = await refundTakenSlot({ paymentRecord: fake.rows('payments')[0], paymentId: RZP_PAY, amount: 390000, clashes: [], slotLock: fake.rows('slot_locks')[0] });
    expect(out).toEqual(expect.objectContaining({ success: false, refunded: false, closed: true }));
    expect(fake.rows('refund_requests')).toEqual([]);
    expect(mockRzp.payments.refund).not.toHaveBeenCalled();
  });

  /* One payment leads to one thing (deploy/local-aws/guardsCredit.js has the same on Postgres). */
  const own = (more = {}) => { paidLate(); Object.assign(fake.table('sessions')[0], { client_id: IDS.client, created_at: ago(48), ...more }); };
  const tasksOf = () => fake.rows('tasks').filter((t) => t.auto_key === `paid-nothing:${PAY}`);
  const leftToStaff = async () => {
    for (let i = 0; i < 2; i += 1) expect((await notice('payment.captured', captured)).statusCode).toBe(200);
    expect([mockRzp.payments.refund.mock.calls.length, fake.rows('refund_requests').length, tasksOf().length]).toEqual([0, 0, 1]);
    expect(fake.rows('payments')[0]).toMatchObject({ status: 'success', session_id: null, razorpay_payment_id: RZP_PAY });
  };
  it.each(['booked', 'rescheduled'])('the client has that time already, %s, unpaid online: nothing sent, one task', async (status) => {
    own({ status });
    await leftToStaff();
    expect(fake.rows('sessions')).toHaveLength(1);
  });
  it.each([['named by the session', true], ['named by the payment', false]])('that session was paid by another Razorpay payment (%s): this one goes back', async (_n, bySession) => {
    own({ payment_id: bySession ? id(150) : null });
    fake.table('payments').push({ id: id(150), client_id: IDS.client, status: 'success', razorpay_order_id: 'order_other', razorpay_payment_id: 'pay_other', session_id: bySession ? null : id(140), amount: 3900 });
    expect((await notice('payment.captured', captured)).statusCode).toBe(200);
    expect([stateOf(), tasksOf().length]).toEqual(['refunded', 0]);
  });
  it.each(['manual', 'refunded'])('that session has a payment, but no Razorpay money behind it (%s): staff', async (kind) => {
    own({ payment_id: id(150) });
    fake.table('payments').push({ id: id(150), client_id: IDS.client, status: kind === 'manual' ? 'success' : 'refunded', razorpay_order_id: kind === 'manual' ? null : 'order_other', session_id: null, amount: 3900 });
    await leftToStaff();
  });
  it('staff booked another time by hand after the payment: not booked a second time', async () => {
    own({ scheduled_time: '15:00:00', created_at: ago(0) });
    fake.table('payments')[0].created_at = ago(1);
    await leftToStaff();
    expect(fake.rows('sessions')).toHaveLength(1);
  });
  it.each([['its time was taken', true], ['its time is still free', false]])('staff booked it with another therapist after the payment, %s: neither a second session nor a refund', async (_n, wasTaken) => {
    own({ psychologist_id: id(154), scheduled_time: '15:00:00', created_at: ago(0) });
    if (wasTaken) fake.table('sessions').push({ ...fake.rows('sessions')[0], id: id(155), client_id: id(141), psychologist_id: IDS.therapist, scheduled_time: '11:00:00' });
    fake.table('payments')[0].created_at = ago(1);
    const before = fake.rows('sessions').length;
    await leftToStaff();
    expect([fake.rows('sessions').length, mockRzp.payments.refund.mock.calls.length]).toEqual([before, 0]);
    expect(tasksOf()[0].details).not.toContain('this therapist');
  });
  it('a task that cannot be written: 500, the payment is not finished, and Razorpay tells it again', async () => {
    own();
    fake.table('payments')[0].status = 'pending';
    fake.failNext('tasks', 'upsert', { message: 'connection lost' });
    expect((await notice('payment.captured', captured)).statusCode).toBe(500);
    expect(fake.rows('payments')[0].status).toBe('pending');
    await leftToStaff();
  });
  it('the browser hears that the team looks at it, and nothing is booked beside it', async () => {
    own();
    fake.table('payments')[0].status = 'pending';
    const pay = journey.requireWithoutBabel(path.join(__dirname, '../controllers/paymentController.js'), require, []);
    const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
    await pay.handlePaymentSuccess({ body: { razorpay_order_id: ORDER, razorpay_payment_id: RZP_PAY, razorpay_signature: journey.checkoutSignature(ORDER, RZP_PAY) }, headers: {}, query: {} }, res);
    expect([res.statusCode, res.body.message]).toEqual([500, 'Failed to create session after payment. Our team has been notified and will resolve this shortly.']);
    expect([fake.rows('sessions').length, tasksOf().length]).toEqual([1, 1]);
  });
  it.each([['without a hold', false], ['its hold ran out', true]])('its time has passed, %s: not booked, one task', async (_n, hold) => {
    paidLate();
    fake.table('sessions').length = 0;
    if (hold) fake.table('slot_locks')[0].scheduled_date = '2025-01-07'; else fake.table('slot_locks').length = 0;
    fake.table('payments')[0].razorpay_params = { notes: { scheduledDate: '2025-01-07', scheduledTime: '11:00:00' } };
    await leftToStaff();
    expect(fake.rows('sessions')).toEqual([]);
  });
  /* What counts as booked by hand after the payment, and when that was (guardsOrders.js, on Postgres). */
  const payPage = async () => {
    const pay = journey.requireWithoutBabel(path.join(__dirname, '../controllers/paymentController.js'), require, []);
    const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
    await pay.handlePaymentSuccess({ body: { razorpay_order_id: ORDER, razorpay_payment_id: RZP_PAY, razorpay_signature: journey.checkoutSignature(ORDER, RZP_PAY) }, headers: {}, query: {} }, res);
    return res;
  };
  const paidWhile = (more = {}, minutes = 5) => {
    own({ scheduled_time: '15:00:00', payment_id: null, created_at: ago(minutes / 60), ...more });
    Object.assign(fake.table('payments')[0], { status: 'pending', created_at: ago(10 / 60) });
  };
  const bookedForIt = () => fake.rows('sessions').filter((s) => s.payment_id === PAY).length;
  it.each(['notice', 'browser'])('“Book next” of a package between the order and the payment is no booking by hand (%s)', async (by) => {
    paidWhile({ package_group_id: PURCHASE });
    if (by === 'notice') await notice('payment.captured', captured); else await payPage();
    expect([bookedForIt(), tasksOf().length, mockRzp.payments.refund.mock.calls.length]).toEqual([1, 0, 0]);
  });
  it.each([
    ['before the client paid: both stand', 1, 1, 0],
    ['after the client paid: one task', 9, 0, 1],
  ])('staff booked by hand %s, although the browser does not know when', async (_n, paidMinutesAgo, booked, tasks) => {
    paidWhile();
    mockRzp.payments.fetch.mockResolvedValue({ id: RZP_PAY, status: 'captured', amount: 390000, amount_refunded: 0, created_at: Math.floor(Date.now() / 1000) - paidMinutesAgo * 60 });
    await payPage();
    expect([bookedForIt(), tasksOf().length]).toEqual([booked, tasks]);
  });
  it('Razorpay cannot say when: staff look at it', async () => {
    paidWhile();
    mockRzp.payments.fetch.mockRejectedValue(noAnswer());
    await payPage();
    expect([bookedForIt(), tasksOf().length]).toEqual([0, 1]);
  });
  it.each([['the client’s own second tab', true], ['somebody else’s order', false]])('%s holds the time of a payment whose hold is over', async (_n, mine) => {
    paidLate();
    fake.table('sessions').length = 0;
    fake.table('slot_locks').push({ ...fake.rows('slot_locks')[0], id: id(143), order_id: 'order_tab2', client_id: mine ? IDS.client : id(141), status: 'SLOT_HELD', slot_expires_at: ago(-0.2) });
    expect((await notice('payment.captured', captured)).statusCode).toBe(200);
    expect([bookedForIt(), mockRzp.payments.refund.mock.calls.length, tasksOf().length]).toEqual(mine ? [1, 0, 0] : [0, 1, 0]);
  });
  it('Razorpay is asked once for the payment, and not again when nothing was booked in between', async () => {
    paidWhile({ created_at: ago(48) });
    await payPage();
    expect([bookedForIt(), mockRzp.payments.fetch.mock.calls.length]).toEqual([1, 1]);
  });

  describe('an assessment, with the hold that its order makes', () => {
    const [TEST, OTHER_PAY] = [id(151), id(152)];
    const assessment = (more = {}, hold = {}) => {
      paidLate();
      fake.table('sessions').length = 0;
      const at = { scheduled_date: '2030-01-07', scheduled_time: '11:00:00' };
      Object.assign(fake.table('payments')[0], { status: 'pending', razorpay_params: { notes: { scheduledDate: at.scheduled_date, scheduledTime: at.scheduled_time, assessmentSessionId: TEST, assessmentType: 'assessment' } } });
      Object.assign(fake.table('slot_locks')[0], { status: 'SLOT_HELD', slot_expires_at: ago(-0.2), ...at, ...hold });
      fake.table('assessments').push({ id: id(153), assessment_price: 5000 });
      if (more) fake.table('assessment_sessions').push({ id: TEST, assessment_id: id(153), client_id: IDS.client, psychologist_id: IDS.therapist, status: 'reserved', payment_id: null, amount: 5000, ...at, ...more });
    };
    const tests = () => fake.rows('assessment_sessions').filter((x) => x.payment_id === PAY).map((x) => x.status).sort();
    const nothingSent = () => expect([fake.rows('sessions').length, fake.rows('refund_requests').length, mockRzp.payments.refund.mock.calls.length]).toEqual([0, 0, 0]);
    const BOOKED = ['booked', 'pending', 'pending'];

    it.each([
      ['notice', 'browser'], ['browser', 'notice'], ['notice', 'notice'], ['browser', 'browser'],
    ])('%s, then %s: booked once, with two to schedule', async (...calls) => {
      assessment();
      for (const by of calls) expect((by === 'notice' ? await notice('payment.captured', captured) : await payPage()).statusCode).toBe(200);
      expect(tests()).toEqual(BOOKED);
      nothingSent();
      expect([fake.rows('payments')[0], fake.rows('slot_locks')[0].status, tasksOf().length]).toEqual([expect.objectContaining({ status: 'success', razorpay_payment_id: RZP_PAY }), 'SESSION_CREATED', 0]);
      expect(mockCalendar.generateSessionMeetLink).toHaveBeenCalledTimes(1);
    });
    it('both at the same moment: one is first, the other finishes nothing twice', async () => {
      assessment();
      await Promise.all([notice('payment.captured', captured), payPage()]);
      expect(tests()).toEqual(BOOKED);
      expect(mockCalendar.generateSessionMeetLink).toHaveBeenCalledTimes(1);
    });
    it('both have read it as reserved: only one of them books it, and only that one sends the link and the messages', async () => {
      assessment();
      const { bookPaidAssessment } = require('../services/assessmentSessionService');
      const now = { payment: { ...fake.rows('payments')[0] }, razorpayPaymentId: RZP_PAY, held: true };
      const both = await Promise.all([bookPaidAssessment(now), bookPaidAssessment(now)]);
      expect([both.map((x) => x.first).sort(), both.map((x) => x.session.id), tests()]).toEqual([[false, true], [TEST, TEST], BOOKED]);
    });
    it('the hold ran out, its time is still to come: booked', async () => {
      assessment({}, { status: 'EXPIRED', slot_expires_at: ago(1) });
      await notice('payment.captured', captured);
      expect(tests()).toEqual(BOOKED);
    });
    it('stopped after the time was booked: the next one finishes it', async () => {
      assessment({ status: 'booked', payment_id: PAY });
      await notice('payment.captured', captured);
      expect(tests()).toEqual(BOOKED);
      expect(fake.rows('payments')[0].status).toBe('success');
    });
    it('the browser tells the site which assessment it is', async () => {
      assessment();
      expect((await payPage()).body.data).toMatchObject({ assessmentSessionId: TEST, session: { id: TEST } });
    });
    it.each([
      ['cancelled', { status: 'cancelled' }], ['deleted', null], ['settled in cash', { status: 'booked', payment_id: OTHER_PAY }],
      ['its time passed without a hold', { scheduled_date: '2025-01-07' }, { status: 'EXPIRED' }],
    ])('%s before the payment came: one task, nothing sent', async (_n, more, hold = {}) => {
      assessment(more, hold);
      fake.table('payments').push({ id: OTHER_PAY, status: 'cash', razorpay_order_id: null });
      expect((await notice('payment.captured', captured)).statusCode).toBe(200);
      const res = await payPage();
      await notice('payment.captured', captured);
      expect([res.statusCode, tests(), tasksOf().length]).toEqual([200, [], 1]);
      nothingSent();
    });
    it('the browser is told when it could not be booked', async () => {
      assessment({ status: 'cancelled' });
      const res = await payPage();
      expect([res.statusCode, res.body.message, tasksOf().length]).toEqual([500, 'Failed to update assessment session after payment', 1]);
    });
    it('paid in two tabs: the second payment goes back, once', async () => {
      assessment({ status: 'booked', payment_id: OTHER_PAY });
      fake.table('payments').push({ id: OTHER_PAY, status: 'success', razorpay_order_id: 'order_other', razorpay_payment_id: 'pay_other', amount: 3900 });
      const res = await payPage();
      await notice('payment.captured', captured);
      expect([res.statusCode, res.body.code, stateOf(), mockRzp.payments.refund.mock.calls.length, tasksOf().length]).toEqual([409, 'SLOT_ALREADY_BOOKED', 'refunded', 1, 0]);
    });
    it('a hold that says it was paid: booking-recovery books the assessment, not a session', async () => {
      assessment({}, { status: 'PAYMENT_SUCCESS', updated_at: ago(0.1) });
      Object.assign(fake.table('payments')[0], { status: 'success', razorpay_payment_id: RZP_PAY });
      await require('../jobs/recoveryJob').runRecoveryJob();
      expect(tests()).toEqual(BOOKED);
      nothingSent();
    });
    it('deleted by staff: the open order stays, so that a payment for it is not lost', async () => {
      assessment();
      const rows = fake.table('payments');
      rows[0].assessment_session_id = TEST;
      rows.push({ id: OTHER_PAY, status: 'cash', razorpay_order_id: null, assessment_session_id: TEST });
      expect((await asAdmin(request(app).delete(`/api/admin/assessment-sessions/${TEST}`))).status).toBe(200);
      expect(fake.rows('payments').map((p) => p.id)).toEqual([PAY, OTHER_PAY]);
      await notice('payment.captured', captured);
      expect(tasksOf()).toHaveLength(1);
    });
    it('deleted by staff after it was paid: the payment stays, online or cash; an unpaid entry without an order goes', async () => {
      assessment();
      const rows = fake.table('payments');
      Object.assign(rows[0], { assessment_session_id: TEST, status: 'success', razorpay_payment_id: RZP_PAY });
      const entry = (n, status) => ({ id: id(n), status, razorpay_order_id: null, assessment_session_id: TEST });
      rows.push(entry(153, 'cash'), entry(154, 'success'), entry(155, 'pending'));
      expect((await asAdmin(request(app).delete(`/api/admin/assessment-sessions/${TEST}`))).status).toBe(200);
      expect(fake.rows('payments').map((p) => p.id)).toEqual([PAY, id(153), id(154)]);
    });
  });
  it('a part went back in the dashboard: staff see what is left, and nothing tries again', async () => {
    paidLate();
    mockRzp.payments.fetch.mockResolvedValue({ id: RZP_PAY, status: 'captured', amount: 390000, amount_refunded: 100000 });
    for (let i = 0; i < 2; i += 1) { expect((await notice('payment.captured', captured)).statusCode).toBe(200); await checkOpenRefunds(); }
    expect(fake.rows('refund_requests')).toEqual([expect.objectContaining({ status: 'failed', amount_suggested: 2900, failure_reason: expect.stringMatching(/₹1,000.*already sent back.*₹2,900 is left/) })]);
    expect(mockRzp.payments.refund).not.toHaveBeenCalled();
    expect((await asOps(request(app).post(`/api/refunds/${fake.rows('refund_requests')[0].id}/refund`)).send({ amount: 2900 })).status).toBe(200);
    expect(mockRzp.payments.refund.mock.calls[0][1].amount).toBe(290000);
  });
  it('the whole went back in the dashboard: closed, the payment refunded, nobody is told a second time', async () => {
    paidLate();
    mockRzp.payments.fetch.mockResolvedValue({ id: RZP_PAY, status: 'refunded', amount: 390000, amount_refunded: 390000 });
    expect((await notice('payment.captured', captured)).statusCode).toBe(200);
    await checkOpenRefunds();
    expect([stateOf(), fake.rows('payments')[0].status, mockRzp.payments.refund.mock.calls.length, mockEmail.sendEmail.mock.calls.length]).toEqual(['rejected', 'refunded', 0, 0]);
  });
});

describe('a refund by hand of a request to cancel (j3, h8)', () => {
  it('the refund and the session in one call to the database; then calendar and emails', async () => {
    seed({ requests: [row({ source: 'client_request', requested_by_type: 'client' })] });
    Object.assign(session(A1), { google_calendar_event_id: 'event-1' });
    const seen = [];
    mockCalendar.deleteCalendarEvent.mockImplementation(async () => { seen.push([stored().status, session(A1).status]); return { success: true }; });
    expect((await post('manual', { amount: 1300, note: 'bank transfer' })).status).toBe(200);
    expect(seen).toEqual([['refunded', 'refunded']]);
    expect(session(A1).status).toBe('refunded');
    await journey.settle();
    expect(mockEmail.sendCancellationNotification).toHaveBeenCalled();
  });
  it('through Razorpay the session of a package ends as refunded too', async () => {
    seed({ requests: [row({ package_rule: 'staff' })] }); cancelled();
    expect((await post('refund', { amount: 1300 })).status).toBe(200);
    expect(session(A1).status).toBe('refunded');
  });
  it('left half done by the code of before: the job cancels it; changed since, staff get one task', async () => {
    seed({ requests: [row({ source: 'client_request', status: 'refunded', amount_refunded: 1300, decided_at: ago(1) }), row({ id: id(121), session_id: A2, source: 'client_request', status: 'refunded', amount_refunded: 1300, decided_at: ago(1) })] });
    session(A2).updated_at = ago(0);
    await checkOpenRefunds(); await checkOpenRefunds();
    expect([session(A1).status, session(A2).status, session(A3).status]).toEqual(['refunded', 'booked', 'booked']);
    expect(fake.rows('tasks').filter((t) => t.auto_key === `refund-booked:${id(121)}`)).toHaveLength(1);
  });
});

describe('Razorpay took a refund and could not complete it later: Operations get one task per refund number', () => {
  // Another person of the staff: the routes allow each 30 money requests in 10 minutes.
  const post = (what, body = {}) => asAdmin(request(app).post(`/api/refunds/${REQUEST}/${what}`)).send(body);
  const tasks = (status = 'todo') => fake.rows('tasks').filter((t) => String(t.auto_key).startsWith(`refund-failed:${REQUEST}:`) && t.status === status);
  const told = (event, refundId = 'rfnd_1', amount = 130000) => notice(event, { refund: { entity: { id: refundId, payment_id: RZP_PAY, amount, status: 'x', notes: { refund_request_id: REQUEST, refund_key: stored().refund_key } } }, payment: { entity: { id: RZP_PAY, amount: 390000, amount_refunded: 0 } } });
  const sent = async (amount = 1300) => {
    seed({ requests: [row()], extra: { teams: [{ id: id(130), name: 'Finance' }, { id: id(131), name: 'Operations' }] } }); cancelled();
    expect((await post('refund', { amount })).status).toBe(200);
  };
  const failNow = (refundId) => { atRazorpay.find((r) => r.id === refundId).status = 'failed'; };

  it('told twice: one task, with the client’s code and the amount that was sent', async () => {
    await sent(1000);
    for (let i = 0; i < 2; i += 1) await told('refund.failed', 'rfnd_1', 100000);
    expect(stateOf()).toBe('failed');
    expect(tasks()).toEqual([expect.objectContaining({ assignee_type: 'team', assignee_id: id(131), priority: 'high', link_url: `/admin/bookings?refund=${REQUEST}`, title: expect.stringMatching(/^A refund failed: send it again and write to the client \(K-[0-9A-F]{6}\), ₹1,000$/) })]);
  });
  it('sent again and failed again: a second task; refunded at last: both are closed', async () => {
    await sent();
    await told('refund.failed'); failNow('rfnd_1');
    expect((await post('refund', { amount: 1300 })).status).toBe(200);
    expect(stored().razorpay_refund_id).toBe('rfnd_2');
    await told('refund.failed', 'rfnd_2'); failNow('rfnd_2');
    expect(new Set(fake.rows('tasks').map((t) => t.auto_key))).toEqual(new Set([`refund-failed:${REQUEST}:rfnd_1`, `refund-failed:${REQUEST}:rfnd_2`]));
    expect((await post('refund', { amount: 1300 })).status).toBe(200);
    expect([stateOf(), tasks().length, tasks('done').length]).toEqual(['refunded', 0, 2]);
  });
  it.each([['manual', { amount: 1300, note: 'bank transfer' }], ['reject', { note: 'agreed with the client' }]])('settled by staff (%s): closed', async (what, body) => {
    await sent();
    await told('refund.failed'); failNow('rfnd_1');
    expect(tasks()).toHaveLength(1);
    expect((await post(what, body)).status).toBe(200);
    expect([tasks().length, tasks('done').length]).toEqual([0, 1]);
  });
  it('the task could not be written: the job makes it, once, and not again after staff closed it', async () => {
    await sent();
    fake.failNext('tasks', 'upsert', { message: 'connection lost' });
    await told('refund.failed'); failNow('rfnd_1');
    expect([stateOf(), tasks().length]).toEqual(['failed', 0]);
    await checkOpenRefunds(); await checkOpenRefunds();
    expect(tasks()).toHaveLength(1);
    fake.table('tasks').forEach((t) => { t.status = 'done'; });
    await checkOpenRefunds();
    expect([tasks().length, tasks('done').length]).toEqual([0, 1]);
  });
  it('refused at once, while staff look at it: no task', async () => {
    seed({ requests: [row()] }); cancelled();
    mockRzp.payments.refund.mockRejectedValue(refused('Your account balance is low'));
    expect((await post('refund', { amount: 1300 })).status).toBe(502);
    await checkOpenRefunds();
    expect([stateOf(), fake.rows('tasks').length]).toEqual(['failed', 0]);
  });
});

describe('sent back in Razorpay’s dashboard (j4)', () => {
  const sentBack = (amount) => ({ refund: { entity: { id: 'rfnd_dash', payment_id: RZP_PAY, amount, status: 'processed', notes: {} } }, payment: { entity: { id: RZP_PAY, amount: 390000, amount_refunded: amount } } });
  const next = () => asAdmin(request(app).post('/api/admin/bookings/book-package-next-session')).send({ client_id: IDS.client, package_id: PACKAGE, package_group_id: PURCHASE, scheduled_date: '2030-01-07', scheduled_time: '15:00' });
  it('the whole: live sessions stay, one task names them, and nothing new is booked', async () => {
    seed({ booked: 2 });
    for (let i = 0; i < 2; i += 1) expect((await notice('refund.processed', sentBack(390000))).statusCode).toBe(200);
    expect([session(A1).status, session(A2).status]).toEqual(['booked', 'booked']);
    const tasks = fake.rows('tasks');
    expect(tasks).toHaveLength(1);
    expect(tasks[0].details).toContain(A1);
    expect(tasks[0].details).toContain(A2);
    const { insertSessionRow } = require('../services/sessionCreationService');
    const { error } = await insertSessionRow({ client_id: IDS.client, psychologist_id: IDS.therapist, package_id: PACKAGE, package_group_id: PURCHASE, scheduled_date: '2030-01-07', scheduled_time: '15:00:00', status: 'booked' }, { place: { group: PURCHASE, total: 3 } });
    expect(error.code).toBe('PACKAGE_REFUNDED');
    const res = await next();
    expect([res.status, res.body.code]).toEqual([409, 'PACKAGE_REFUNDED']);
  });
  it('a part: one task, and the payment and its sessions as they were', async () => {
    seed({ booked: 2 });
    for (let i = 0; i < 2; i += 1) await notice('refund.processed', sentBack(50000));
    expect(fake.rows('tasks').map((t) => t.auto_key)).toEqual(['refund-dashboard:rfnd_dash']);
    expect(fake.rows('payments')[0].status).toBe('success');
    expect(session(A1).status).toBe('booked');
  });
  // So that a session it paid for does not get its price back (criterion 15, utils/priceBack.js).
  it.each([
    ['refund.created', 'rfnd_dash', 'created'], ['refund.processed', 'rfnd_dash', 'processed'], ['refund.failed', 'rfnd_dash', 'failed'],
    ['payment.refunded', `${RZP_PAY}:50000`, 'processed'],
  ])('%s of a part is written down in the change log; if it cannot be, Razorpay tells it again', async (event, refundId, state) => {
    const { logAction } = require('../utils/auditLogger');
    const told = () => { const p = sentBack(50000); p.refund.entity.status = state; if (event === 'payment.refunded') delete p.refund; return notice(event, p); };
    seed({ booked: 2 });
    logAction.mockClear();
    expect((await told()).statusCode).toBe(200);
    expect(logAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'REFUND_OUTSIDE_SEEN', resource: 'payment', resourceId: RZP_PAY, details: { refund_id: refundId, amount: 500, state } }));
    logAction.mockResolvedValueOnce({ success: false });
    expect((await told()).statusCode).toBe(500);
  });
});

describe('staff edit a session (j5, j6)', () => {
  const edit = (sid, body) => asAdmin(request(app).put(`/api/admin/sessions/${sid}`)).send(body);
  const loose = (more = {}) => fake.table('sessions').push({ id: id(150), client_id: IDS.client, psychologist_id: IDS.therapist, scheduled_date: '2030-01-07', scheduled_time: '11:00:00', status: 'booked', session_type: 'Individual Session', price: 1500, ...more });
  it.each([['its group', { package_group_id: PURCHASE }], ['its plan', { package_id: PACKAGE }]])('into a full package by %s: 409 NO_PLACE; with a place left it is saved', async (_n, body) => {
    seed(); loose();
    const res = await edit(id(150), body);
    expect([res.status, res.body.code]).toEqual([409, 'NO_PLACE']);
    expect(session(id(150)).package_group_id ?? session(id(150)).package_id ?? null).toBeNull();
    seed({ booked: 2 }); loose();
    expect((await edit(id(150), body)).status).toBe(200);
  });
  it('a couple’s 80 minutes over the next session: 409 SLOT_TAKEN; shorter or free: saved', async () => {
    seed(); loose();
    fake.table('sessions').push({ id: id(151), client_id: id(141), psychologist_id: IDS.therapist, scheduled_date: '2030-01-07', scheduled_time: '12:00:00', status: 'booked', session_type: 'Individual Session' });
    const res = await edit(id(150), { session_type: 'Couple Session' });
    expect([res.status, res.body.code]).toEqual([409, 'SLOT_TAKEN']);
    expect(session(id(150)).session_type).toBe('Individual Session');
    expect((await edit(id(151), { session_type: 'Couple Session' })).status).toBe(200);
    expect((await edit(id(151), { session_type: 'Individual Session' })).status).toBe(200);
  });
});

describe('what the refund window reads (h1, h2, h3, h6, j7, j8)', () => {
  it('every row has razorpay_refund_id, status, unclear, notSentFrom and fixedAmount', async () => {
    const [sending, unclear, sent, notSent] = [
      row({ id: id(121), session_id: A1, status: 'processing', razorpay_status: 'sending', amount_refunded: 1300, decided_at: ago(0), updated_at: ago(0) }),
      { ...waiting(5), id: id(122), session_id: A2 },
      row({ id: id(123), session_id: A3, status: 'processing', razorpay_status: 'pending', razorpay_refund_id: 'rfnd_9', amount_refunded: 1300, decided_at: ago(5) }),
      row({ id: id(124), session_id: null, status: 'failed', razorpay_status: 'not_sent', amount_refunded: 1300, decided_at: ago(30) }),
    ];
    seed({ requests: [sending, unclear, sent, notSent].map((r) => ({ ...r })) });
    delete fake.table('refund_requests')[0].razorpay_refund_id;
    const rows = await list();
    const pick = (rid) => { const r = rows.find((x) => x.id === rid); return ['status', 'razorpay_refund_id', 'unclear', 'canRefund', 'notSentFrom', 'fixedAmount'].map((k) => r[k]); };
    expect(pick(id(121))).toEqual(['processing', null, false, false, null, null]);
    expect(pick(id(122))).toEqual(['processing', null, true, false, new Date(Date.parse(unclear.decided_at) + 24 * 3600000).toISOString(), null]);
    expect(pick(id(123))).toEqual(['processing', 'rfnd_9', false, false, null, null]);
    expect(pick(id(124))).toEqual(['failed', null, false, true, null, 1300]);
  });
  it('notSent is accepted from exactly that time; then another amount is 400 SAME_AMOUNT', async () => {
    seed({ requests: [waiting(23.99)] }); cancelled();
    expect((await post('check', { notSent: true, note: 'looked' })).body.code).toBe('TOO_EARLY');
    stored().decided_at = (await list())[0].notSentFrom && ago(24.001);
    expect(new Date((await list())[0].notSentFrom).getTime()).toBeLessThanOrEqual(Date.now());
    expect((await post('check', { notSent: true, note: 'looked' })).status).toBe(200);
    expect((await list())[0].fixedAmount).toBe(1300);
    const other = await post('refund', { amount: 1000 });
    expect([other.status, other.body.code]).toEqual([400, 'SAME_AMOUNT']);
    expect(mockRzp.payments.refund).not.toHaveBeenCalled();
  });
  it('sent again and clearly refused: failed, with Razorpay’s reason; key and amount stay', async () => {
    seed({ requests: [row({ status: 'failed', razorpay_status: 'not_sent', amount_refunded: 1300, refund_key: 'key-of-first-try', decided_at: ago(30) })] }); cancelled();
    mockRzp.payments.refund.mockRejectedValueOnce(refused('Your account has not enough balance'));
    const res = await post('refund', { amount: 1300 });
    expect(res.status).toBe(502);
    expect(res.body.message).toContain('not enough balance');
    expect(stored()).toEqual(expect.objectContaining({ status: 'failed', razorpay_status: 'not_sent', amount_refunded: 1300, refund_key: 'key-of-first-try', failure_reason: expect.stringContaining('not enough balance') }));
    expect((await post('refund', { amount: 1300 })).status).toBe(200);
    expect(mockRzp.payments.refund.mock.calls.map(([, o]) => o.notes.refund_key)).toEqual(['key-of-first-try', 'key-of-first-try']);
  });
  it.each([
    ['no answer', noAnswer, 'RAZORPAY_NOT_REACHED', /did not answer/],
    ['an error of theirs', () => refused('We are facing some trouble', 500), 'RAZORPAY_NOT_REACHED', /did not answer/],
    ['not known there', () => refused('The id provided does not exist'), 'INTERNAL_ERROR', /could not find this payment: The id provided does not exist/],
  ])('Razorpay’s list, %s: the same sentence and code for Refund, by hand and Check', async (_n, error, code, words) => {
    for (const [what, body, request_] of [['refund', { amount: 1300 }, row()], ['manual', { amount: 1300, note: 'x' }, row()], ['check', {}, waiting(30)], ['check', { notSent: true, note: 'x' }, waiting(30)]]) {
      seed({ requests: [request_] }); cancelled();
      const before = JSON.stringify(stored());
      mockRzp.payments.fetchMultipleRefund.mockRejectedValue(error());
      const res = await post(what, body);
      expect([what, res.status, res.body.code]).toEqual([what, 502, code]);
      expect(res.body.message).toMatch(words);
      expect(res.body.data).toBeUndefined();
      if (code === 'RAZORPAY_NOT_REACHED') expect(JSON.stringify(stored())).toBe(before);
    }
    expect(mockRzp.payments.refund).not.toHaveBeenCalled();
  });
  it('the lost refund is listed as failed: Check settles it as failed, and one of an earlier try changes nothing', async () => {
    seed({ requests: [waiting(1)] }); cancelled();
    atRazorpay.push({ id: 'rfnd_old', status: 'failed', amount: 130000, notes: { refund_request_id: REQUEST, refund_key: 'another-key' } });
    expect((await post('check')).body.data.found).toBe(false);
    atRazorpay.push({ id: 'rfnd_lost', status: 'failed', amount: 130000, notes: { refund_request_id: REQUEST, refund_key: 'key-of-first-try' } });
    const res = await post('check');
    expect([res.body.data.found, res.body.data.request.status]).toEqual([true, 'failed']);
    expect((await post('refund', { amount: 1300 })).status).toBe(200);
  });
});

describe('an older refund of this request failed, from before refunds had a key', () => {
  const old = { id: 'rfnd_old', payment_id: RZP_PAY, status: 'failed', amount: 130000, notes: { refund_request_id: REQUEST } };
  it('is no answer to the try that is out now: not in the list, and not told again', async () => {
    seed({ requests: [waiting(1)] }); cancelled();
    atRazorpay.push(old);
    expect((await post('check')).body.data.found).toBe(false);
    await notice('refund.failed', { refund: { entity: old }, payment: { entity: { id: RZP_PAY, amount: 390000 } } });
    expect(stored()).toEqual(expect.objectContaining({ status: 'processing', refund_key: 'key-of-first-try' }));
    expect((await post('refund', { amount: 1300 })).status).toBe(409);
    expect(mockRzp.payments.refund).not.toHaveBeenCalled();
  });
  it('a try of its own time, without a key, is still settled by it', async () => {
    seed({ requests: [{ ...waiting(1), refund_key: null }] }); cancelled();
    atRazorpay.push(old);
    expect((await post('check')).body.data.request.status).toBe('failed');
  });
});

describe('the length of a package’s next session (h4, h7)', () => {
  const mine = async () => (await asClient(request(app).get('/api/clients/packages')));
  const detail = async (sid) => (await asAdmin(request(app).get(`/api/admin/sessions/${sid}`))).body.data.session;
  it.each([['package_3', 'Couple Session', 80], ['package', 'couple', 80], ['grouped', 'CPL', 80], ['package_3', 'Package Session', 50], ['couple_package_3', 'Package Session', 80], ['cs_init_parent', 'Package Session', 60]])('%s with "%s" sessions: %i for the client and for staff', async (type, kind, minutes) => {
    seed({ type, kind, booked: 2 });
    fake.table('sessions').push({ ...session(A2), id: A3, session_type: 'package', status: 'canceled', package_cancel_rule: 'give_back' }); // says nothing about couples
    expect((await mine()).body.data.clientPackages[0].session_minutes).toBe(minutes);
    expect((await detail(A3)).next_session_minutes).toBe(minutes);
    session(A3).status = 'booked';
    expect((await detail(A3)).next_session_minutes).toBeNull(); // none left
  });
  it('null for a session of no package, and older sessions without a group count too', async () => {
    seed({ booked: 2, kind: 'Couple Session' });
    fake.table('sessions').forEach((s) => { s.package_group_id = null; });
    expect((await mine()).body.data.clientPackages[0].session_minutes).toBe(80);
    expect((await detail(A1)).next_session_minutes).toBe(80);
    Object.assign(session(A1), { package_id: null, package_group_id: null, session_count: 1 });
    expect((await detail(A1)).next_session_minutes).toBeNull();
  });
  it('the sessions cannot be read: the request fails, never a row without a length', async () => {
    seed();
    const { supabaseAdmin } = require('../config/supabase');
    const from = supabaseAdmin.from.bind(supabaseAdmin);
    const range = jest.fn(async () => ({ data: null, error: { message: 'down' } }));
    const down = { eq: () => down, not: () => down, order: () => down, range };
    jest.spyOn(supabaseAdmin, 'from').mockImplementation((table) => {
      const q = from(table);
      if (table !== 'sessions') return q;
      const select = q.select.bind(q);
      q.select = (columns, ...rest) => (/session_type/.test(columns) ? down : select(columns, ...rest));
      return q;
    });
    expect((await mine()).status).toBe(500);
    expect(range).toHaveBeenCalled();
  });
});

describe('the client who waits for a refund hears how it ended, once', () => {
  const mails = () => mockEmail.sendEmail.mock.calls.map(([m]) => m);
  const sentText = () => mails().map((m) => m.html).join('\n');
  const TOLD = { told: true };
  const notTold = (part) => ({ told: false, message: expect.stringMatching(new RegExp(`${part}.*Please tell the client yourself\\.$`)) });
  const start = (more = {}, status = 'canceled') => { seed({ requests: [row(more)] }); session(A1).status = status; };
  const before = process.env.REFUND_EMAILS;
  beforeAll(() => { process.env.REFUND_EMAILS = 'on'; });
  afterAll(() => { if (before === undefined) delete process.env.REFUND_EMAILS; else process.env.REFUND_EMAILS = before; });

  it('refused: the answer, without a word about who decides; the reason only when staff wrote it for the client', async () => {
    start({ package_rule: 'staff' });
    const res = await post('reject', { note: 'she called twice', noteForClient: 'yes' }); // not true: today's window sends nothing here
    expect([res.status, res.body.data.client]).toEqual([200, TOLD]);
    expect(mails()).toEqual([expect.objectContaining({ to: expect.stringContaining('@'), subject: 'About your Koott refund' })]);
    expect(sentText()).toContain('Your session is cancelled. We are not refunding this session.');
    expect(sentText()).not.toMatch(/she called|approv|decid|review|our team/i);
    jest.clearAllMocks(); start();
    await post('reject', { note: 'Cancelled <late>', noteForClient: true });
    expect(sentText()).toContain('<p>Cancelled &lt;late&gt;</p>');
  });
  it.each([
    ['no_show', {}, /<p>We are not refunding this session\./],
    ['canceled', { session_id: null }, /<p>We are not refunding this payment\./],
  ])('refused, session %s %j: nothing that is not so', async (status, more, text) => {
    start(more, status);
    expect((await post('reject', { note: 'n' })).body.data.client).toEqual(TOLD);
    expect(sentText()).toMatch(text);
  });
  it.each([['booked'], ['completed']])('closed because the session is %s: no email, and staff read why', async (status) => {
    start({}, status);
    const res = await post('reject', { note: 'n' });
    expect([res.status, stateOf(), res.body.data.client]).toEqual([200, 'rejected', notTold('booked again or has taken place')]);
    expect(mails()).toEqual([]);
  });
  it('a second request for a session that was refunded: no email that says the opposite', async () => {
    seed({ requests: [row(), row({ id: id(777), status: 'refunded', amount_refunded: 1300 })] }); session(A1).status = 'refunded';
    expect((await post('reject', { note: 'twice' })).body.data.client).toEqual(notTold('another refund'));
    expect(mails()).toEqual([]);
  });
  it('paid back by hand: the amount, and not how', async () => {
    start();
    const res = await post('manual', { amount: 1300, note: 'NEFT to her brother' });
    expect([res.status, res.body.data.client]).toEqual([200, TOLD]);
    expect(mails()).toEqual([expect.objectContaining({ subject: 'Your Koott refund' })]);
    expect(sentText()).toContain('We have refunded ₹1,300 for your cancelled session.');
    expect(sentText()).not.toMatch(/NEFT|brother/);
  });
  it.each([['reject', { note: 'n' }], ['manual', { amount: 1300, note: 'n' }]])('%s pressed by two at once, and again later: one email', async (what, body) => {
    start();
    const codes = (await Promise.all([post(what, body), post(what, body)])).map((x) => x.status).sort();
    expect(codes).toEqual([200, 409]);
    expect((await post(what, body)).status).toBe(409);
    expect(mails()).toHaveLength(1);
  });
  describe.each([['reject', { note: 'n' }, 'rejected'], ['manual', { amount: 1300, note: 'n' }, 'refunded']])('%s, and the client is not reached: it is done all the same, and staff read it', (what, body, end) => {
    const reach = async (prepare, why) => {
      start(); await prepare();
      const res = await post(what, body);
      expect([res.status, stateOf(), res.body.data.client]).toEqual([200, end, notTold(why)]);
    };
    const address = (email) => () => { fake.table('clients').forEach((c) => { c.email = email; }); fake.table('users').forEach((u) => { if (u.role === 'client') u.email = email; }); };
    it('no email address', () => reach(address(null), 'no email address'));
    it('a made-up address', () => reach(address('phone@clients.invalid'), 'no email address'));
    it('the mail server says no', () => reach(() => mockEmail.sendEmail.mockRejectedValueOnce(new Error('no')), 'could not be sent'));
    it('the mail server gives no answer', () => reach(() => mockEmail.sendEmail.mockRejectedValueOnce(Object.assign(new Error('no'), { mayHaveLeft: true })), 'not certain'));
    it('refund emails are off', async () => {
      process.env.REFUND_EMAILS = 'off';
      try { await reach(() => {}, 'switched off'); expect(mails()).toEqual([]); } finally { process.env.REFUND_EMAILS = 'on'; }
    });
  });
});
