/**
 * Story 7.3, criteria 6 and 10: a client paid after the time was taken. Begins with the site's own order,
 * whose notes hold a made-up address. The mail server and Razorpay are stand-ins that count.
 *
 * Written down before the first run:
 *   refunded              one email to staff, one to the client's own address, however often it is told
 *   refund refused        the same, and one task "Refund by hand" with the payment and the amount
 *   no name in the record  the one from the order
 *   no real address       nothing to it, nor to one that is only in the order; one task to contact the client, with the two ids
 *   stopped               before an email: the job sends it. While it was out: not again, one task
 *   Razorpay away         nobody is told until the refund went, or for half an hour
 *   from before 0088      the job sends nothing
 *   what comes next       refunded, by itself, by staff, or only that we are checking: the page and the answer after
 *                         paying say the same (utils/takenSlotWords.js), and the email fits them
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const mockRzp = {
  orders: { create: jest.fn(), fetch: jest.fn(), fetchPayments: jest.fn(async () => ({ items: [] })) },
  payments: { all: jest.fn(async () => ({ items: [] })), fetch: jest.fn(), refund: jest.fn(), fetchMultipleRefund: jest.fn(async () => ({ items: [] })) },
};
jest.mock('razorpay', () => jest.fn(() => mockRzp));
jest.mock('../utils/sessionSlots', () => ({ ...jest.requireActual('../utils/sessionSlots'), checkSlotBookable: jest.fn(async () => ({ ok: true })) }));
const mockSend = jest.fn();
jest.mock('../utils/emailService', () => ({ sendEmail: (...a) => mockSend(...a) }));
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
['whatsapp', 'meetLinkService', 'userInteractionLogger', 'leads', 'auditLogger'].forEach((m) => jest.doMock(`../utils/${m}`, () => stub()));
['sessionReminderService', 'receiptService'].forEach((m) => jest.doMock(`../services/${m}`, () => stub()));

const journey = require('./support/journeyApp.cjs');

journey.setTestEnv();
Object.assign(process.env, { COMPANY_ADMIN_EMAIL: 'staff@e2e.test' });
const request = require('supertest');
const fake = require('./support/fakeSupabase.cjs');
const { checkOpenRefunds } = require('../utils/razorpayRefunds');
const { tellTakenSlot, isReal } = require('../services/takenSlotEmails');
const { IDS } = journey;

const app = journey.buildApp({ '/api/payment': require('../routes/payment') });
const [ORDER, PAY] = ['order_TAKEN000000001', 'pay_TAKEN000000001'];
const id = (n) => `0e2e0000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ago = (minutes) => new Date(Date.now() - minutes * 60e3).toISOString();
const quiet = async () => { for (let i = 0; i < 60; i += 1) await new Promise((r) => { setImmediate(r); }); };

const notice = async (amount = 150000) => {
  const raw = JSON.stringify({ entity: 'event', event: 'payment.captured', payload: { payment: { entity: { id: PAY, order_id: ORDER, amount, currency: 'INR', status: 'captured', created_at: Math.floor(Date.now() / 1000) } } } });
  const res = await request(app).post('/api/payment/webhook').set('Content-Type', 'application/json').set('x-razorpay-event-id', 'evt_1').set('x-razorpay-signature', journey.webhookSignature(raw)).send(raw);
  await quiet();
  return res.status;
};
/** The site's order; its hold is over and somebody else has the time. */
const taken = async () => {
  const res = await request(app).post('/api/payment/create-order').set('Authorization', `Bearer ${journey.tokenFor(IDS.user, 'client')}`).send({
    psychologistId: IDS.therapist, amount: 1500, packageId: 'individual', sessionType: 'Individual Session', clientName: 'Notes Name', clientEmail: 'client@placeholder.com',
    clientPhone: '+919999999999', scheduledDate: journey.istDate(5), scheduledTime: '10:00:00',
  });
  expect(res.status).toBe(200);
  Object.assign(fake.table('slot_locks')[0], { slot_expires_at: ago(1) });
  fake.table('sessions').push({ id: id(140), client_id: id(141), psychologist_id: IDS.therapist, scheduled_date: journey.istDate(5), scheduled_time: '10:00:00', status: 'booked', session_type: 'individual', created_at: ago(5) });
};
const refuses = () => mockRzp.payments.refund.mockRejectedValue(Object.assign(new Error('no'), { statusCode: 400, error: { description: 'The balance is too low' } }));
const to = () => mockSend.mock.calls.map(([m]) => m.to);
const BOTH = ['staff@e2e.test', 'own@e2e.test'];
const row = () => fake.rows('refund_requests')[0];
const marks = () => [row().taken_email_staff, row().taken_email_client];
const tasks = () => fake.rows('tasks').map((t) => t.auto_key.replace(row().id, 'R'));
/** Minutes pass, then refund-check runs. */
const job = async (minutes = 3) => { Object.assign(fake.table('refund_requests')[0], { created_at: ago(minutes), updated_at: ago(minutes) }); return checkOpenRefunds(); };

beforeEach(() => {
  const people = journey.seedPeople();
  fake.reset({ ...people, users: people.users.map((u) => (u.id === IDS.user ? { ...u, email: 'own@e2e.test' } : u)), tasks: [], refund_requests: [], teams: [{ id: id(130), name: 'Finance' }, { id: id(131), name: 'Operations' }] });
  jest.clearAllMocks();
  mockSend.mockReset().mockResolvedValue({ messageId: 'm' });
  mockRzp.orders.create.mockImplementation(async (o) => ({ id: ORDER, amount: o.amount, currency: 'INR' }));
  mockRzp.payments.fetch.mockReset().mockResolvedValue({ status: 'captured', amount: 150000, amount_refunded: 0 });
  mockRzp.payments.refund.mockReset().mockImplementation(async (_id, b) => ({ id: 'rfnd_1', amount: b.amount, status: 'processed', notes: b.notes }));
  ['log', 'warn', 'error'].forEach((k) => jest.spyOn(console, k).mockImplementation(() => {}));
});
afterEach(async () => { await journey.settle(); jest.restoreAllMocks(); });

it('refunded: each is told once, the client at their own address and by their own name', async () => {
  await taken();
  for (let i = 0; i < 3; i += 1) expect(await notice()).toBe(200);
  await job();
  expect([to(), marks(), tasks()]).toEqual([BOTH, ['sent', 'sent'], []]);
  const all = JSON.stringify(mockSend.mock.calls);
  expect(all).not.toMatch(/placeholder|Notes Name/);
  expect(mockSend.mock.calls[1][0]).toMatchObject({ subject: 'Your Koott booking could not be completed', html: expect.stringContaining('We have refunded the full amount') });
});

it.each([['sent back', () => {}, { refunded: true, refundId: 'rfnd_1' }], ['refused', refuses, { refundError: 'Razorpay did not refund: The balance is too low' }]])('the two texts are those that scripts/make-emails.js shows: %s', async (_n, how, more) => {
  how();
  await taken();
  await notice();
  const { takenSlotStaffMail, takenSlotClientMail } = require('../controllers/razorpayWebhookController');
  const said = {
    refunded: false, unknown: false, refundId: null, refundError: null, amountInr: 1500, whenIst: `${journey.istDate(5)} 10:00 IST`, clashes: [{ source: 'session', id: id(140) }], orderId: ORDER, paymentId: PAY,
    notes: { clientName: mockSend.mock.calls[0][0].html.match(/Client: (.+?) \(/)[1], clientEmail: 'own@e2e.test' }, slotLock: { psychologist_id: IDS.therapist }, ...more,
  };
  expect(mockSend.mock.calls.map(([m]) => ({ subject: m.subject, html: m.html }))).toEqual([takenSlotStaffMail(said), takenSlotClientMail(said)]);
});

it('the refund is refused: one task with the payment and the amount, each told once; done by staff, the task closes', async () => {
  refuses();
  await taken();
  for (let i = 0; i < 3; i += 1) await notice();
  await job(); await job();
  expect([to(), tasks()]).toEqual([BOTH, ['refund-failed:R:by-hand']]);
  expect(fake.rows('tasks')[0]).toMatchObject({ title: expect.stringMatching(/^Refund by hand: ₹1,500/), details: expect.stringContaining(PAY), assignee_id: id(131) });
  expect(mockSend.mock.calls[0][0].html).toContain('<li>Refund: Razorpay did not refund: The balance is too low</li>');
  mockRzp.payments.refund.mockImplementation(async (_id, b) => ({ id: 'rfnd_2', amount: b.amount, status: 'processed', notes: b.notes }));
  await require('../controllers/refundsController').executeRefund(row(), { amount: 1500, decidedBy: IDS.ops });
  await job();
  expect([fake.rows('tasks')[0].status, to().length]).toEqual(['done', 2]);
});

it.each([['none', null], ['a made-up one', 'x1@people.koott.invalid'], ['a placeholder', 'client@placeholder.com']])('the record has no real address (%s): nothing to it, one task with both ids', async (_what, email) => {
  Object.assign(fake.table('users').find((u) => u.id === IDS.user), { email });
  Object.assign(fake.table('clients').find((c) => c.id === IDS.client), { email });
  await taken();
  for (let i = 0; i < 2; i += 1) await notice();
  await job();
  expect([to(), marks(), tasks()]).toEqual([['staff@e2e.test'], ['sent', 'no address'], ['taken-no-address:R']]);
  expect(fake.rows('tasks')[0].details).toMatch(new RegExp(`${IDS.client}.*${fake.rows('payments')[0].id}`));
});

it('a client registered without a name: the name from the order, never `Pending`', async () => {
  Object.assign(fake.table('clients').find((c) => c.id === IDS.client), { first_name: 'Pending', last_name: '' });
  await taken();
  await notice();
  expect(mockSend.mock.calls[1][0]).toMatchObject({ to: 'own@e2e.test', html: expect.stringContaining('Notes Name') });
  expect(JSON.stringify(mockSend.mock.calls)).not.toMatch(/Hi Pending|Client: Pending/);
});

it('a real address that stands only in the order was typed in and never checked: not used, the task says where it is', async () => {
  Object.assign(fake.table('users').find((u) => u.id === IDS.user), { email: null });
  Object.assign(fake.table('clients').find((c) => c.id === IDS.client), { email: null });
  await taken();
  fake.table('payments')[0].razorpay_params.notes.clientEmail = 'typed@e2e.test';
  await notice();
  expect([to(), tasks()]).toEqual([['staff@e2e.test'], ['taken-no-address:R']]);
  expect(fake.rows('tasks')[0].details).toContain('never checked: please ask the client before you use it');
  expect(fake.rows('tasks')[0].details).not.toContain('typed@e2e.test');
});

describe('stopped', () => {
  it.each([['before anything was told', 0], ['between the two', 1]])('%s: the job tells the rest, once', async (_when, sent) => {
    refuses();
    await taken();
    await notice();
    mockSend.mockClear();
    fake.table('tasks').splice(0);
    Object.assign(fake.table('refund_requests')[0], { taken_email_client: 'to send', ...(!sent && { taken_email_staff: 'to send' }) });
    await job(); await job();
    expect([to(), marks(), tasks()]).toEqual([BOTH.slice(sent), ['sent', 'sent'], ['refund-failed:R:by-hand']]);
  });
  it('while an email was out: not sent again, one task; one that began a minute ago is left alone', async () => {
    await taken();
    await notice();
    mockSend.mockClear();
    fake.table('refund_requests')[0].taken_email_client = `sending ${ago(1)}`;
    await job();
    expect(tasks()).toEqual([]);
    fake.table('refund_requests')[0].taken_email_client = `sending ${ago(6)}`;
    await job(); await job();
    expect([to(), marks()[1], tasks()]).toEqual([[], 'may have arrived', ['taken-email:R:taken_email_client']]);
  });
  it('the mark cannot be written: nothing leaves; the job does it', async () => {
    await taken();
    const { supabaseAdmin } = require('../config/supabase');
    const real = supabaseAdmin.from.bind(supabaseAdmin);
    const spy = jest.spyOn(supabaseAdmin, 'from').mockImplementation((name) => {
      const asked = real(name);
      const update = asked.update?.bind(asked);
      if (name === 'refund_requests') asked.update = (v) => { if ('taken_email_staff' in v || 'taken_email_client' in v) throw new Error('away'); return update(v); };
      return asked;
    });
    await notice();
    spy.mockRestore();
    expect([to(), marks()]).toEqual([[], ['to send', 'to send']]);
    await job();
    expect([to(), marks()]).toEqual([BOTH, ['sent', 'sent']]);
  });
});

it('the mail server is away: it goes with the next run; no clear answer: never again', async () => {
  mockSend.mockRejectedValueOnce(Object.assign(new Error('x'), { notSent: true })).mockRejectedValueOnce(Object.assign(new Error('x'), { mayHaveLeft: true }));
  await taken();
  await notice();
  expect(marks()).toEqual(['to send', 'may have arrived']);
  await job(); await job();
  expect([to(), marks()]).toEqual([[...BOTH, 'staff@e2e.test'], ['sent', 'may have arrived']]);
});

it('two programs at once: each email once', async () => {
  await taken();
  mockSend.mockRejectedValue(Object.assign(new Error('x'), { notSent: true }));
  await notice();
  mockSend.mockReset().mockResolvedValue({ messageId: 'm' });
  await Promise.all([1, 2, 3].map(() => tellTakenSlot(row().id)));
  expect(to().sort()).toEqual([...BOTH].sort());
});

it('Razorpay is away: nobody is told yet; then it is refunded, and they read that', async () => {
  mockRzp.payments.fetch.mockRejectedValue(new Error('no answer'));
  await taken();
  await notice();
  expect([to(), tasks(), row().status]).toEqual([[], [], 'pending']);
  mockRzp.payments.fetch.mockResolvedValue({ status: 'captured', amount: 150000, amount_refunded: 0 });
  await job();
  expect([to(), row().status]).toEqual([BOTH, 'refunded']);
  expect(mockSend.mock.calls[1][0].html).toContain('We have refunded the full amount');
});

it('Razorpay stays away for half an hour: they are told, and Operations have the task', async () => {
  mockRzp.payments.fetch.mockRejectedValue(new Error('no answer'));
  await taken();
  await notice();
  await job(31);
  expect([to(), tasks()]).toEqual([BOTH, ['refund-failed:R:by-hand']]);
});

it('a request from before 0088: the job sends nothing. Without its columns: told at once, as before it', async () => {
  await taken();
  await notice();
  mockSend.mockClear();
  Object.assign(fake.table('refund_requests')[0], { taken_email_staff: null, taken_email_client: null });
  await job();
  expect(to()).toEqual([]);
  ['taken_email_staff', 'taken_email_client'].forEach((c) => { delete fake.table('refund_requests')[0][c]; });
  await job();
  expect(to()).toEqual([]);
  await tellTakenSlot(row().id, { unmarked: true });
  expect(to()).toEqual(BOTH);
});

describe('no session for this payment: the page, the answer right after paying and the email say what comes next', () => {
  const TAKEN = 'The time you picked was booked by someone else before your payment came through.';
  const SAYS = {
    back: `${TAKEN} We have refunded the full amount; it usually reaches your account in 5–7 working days. Our team will contact you to find another time.`,
    itself: `${TAKEN} Once your payment is verified, we will refund it automatically.`,
    staff: `${TAKEN} We will refund the full amount.`,
    checking: 'This time could not be booked. We are checking your payment.',
  };
  const MAIL = { back: '<p>We have refunded the full amount. Refunds usually reach your account in 5–7 working days.</p>', itself: '<p>Once your payment is verified, we will refund the full amount automatically.</p>', staff: '<p>We will refund the full amount.</p>' };
  const NEXT = '<p>Our team will contact you to find another time.';
  const page = async () => { const { data } = (await request(app).get(`/api/payment/booking-status/${ORDER}`).set('Authorization', `Bearer ${journey.tokenFor(IDS.user, 'client')}`)).body; return [data.status, data.message]; };
  /** The browser, right after paying. */
  const paid = async () => { const { body } = await request(app).post('/api/payment/success').send({ razorpay_order_id: ORDER, razorpay_payment_id: PAY, razorpay_signature: journey.checkoutSignature(ORDER, PAY) }); await quiet(); return [body.code, body.message]; };
  const both = async () => [await paid(), await page()];
  const say = (who) => [['SLOT_ALREADY_BOOKED', SAYS[who]], ['SLOT_TAKEN', SAYS[who]]];
  const mail = () => mockSend.mock.calls.map(([m]) => m).find((m) => m.to === 'own@e2e.test')?.html;
  const away = () => mockRzp.payments.refund.mockClear() && mockRzp.payments.fetch.mockRejectedValue(new Error('no answer'));
  const silent = () => mockRzp.payments.refund.mockRejectedValue(new Error('no answer'));
  const change = (values) => Object.assign(fake.table('refund_requests')[0], values);

  it.each([
    ['it went back', () => {}, 'refunded', 'back'],
    ['Razorpay cannot be reached, so it is not sent yet', away, 'pending', 'itself'],
    ['sent without an answer: nothing sends it again', silent, 'processing', 'staff'],
    ['Razorpay refused it', refuses, 'failed', 'staff'],
  ])('%s', async (_n, how, status, who) => {
    how();
    await taken();
    expect(await both()).toEqual(say(who));
    expect(row().status).toBe(status);
    if (status === 'pending') await job(31); // until then nobody is written to
    expect(mail()).toContain(MAIL[who]);
    expect(mail()).toContain(NEXT);
    expect(mail()).not.toMatch(/has been told|be in touch/);
  });

  // Only the request says it: the payment is marked refunded a moment later, or not at all
  it.each([
    ['Razorpay has taken it', { status: 'processing', razorpay_refund_id: 'rfnd_1', amount_refunded: 1500 }, 'back'],
    ['refunded', { status: 'refunded', razorpay_refund_id: 'rfnd_1', amount_refunded: 1500 }, 'back'],
    ['only a part went back', { status: 'refunded', razorpay_refund_id: 'rfnd_1', amount_refunded: 500 }, 'checking'],
    ['a part went back in Razorpay, staff decide about the rest', { status: 'failed', amount_suggested: 1000 }, 'checking'],
    ['closed by staff without a refund', { status: 'rejected' }, 'checking'],
  ])('the request: %s', async (_n, values, who) => {
    refuses();
    await taken();
    await notice();
    change(values);
    expect(await both()).toEqual(say(who));
  });

  it.each([
    ['another amount was paid, the time is free', 100000, (sessions) => sessions.pop()],
    ['it is for a session that the client has already', 150000, (sessions) => { sessions.at(-1).client_id = IDS.client; }],
  ])('no request, as only staff can tell: %s. No promise, and not "someone else"', async (_n, amount, change) => {
    await taken();
    change(fake.table('sessions'));
    await notice(amount);
    expect([fake.rows('refund_requests'), fake.rows('payments')[0].status, fake.rows('slot_locks')[0].status]).toEqual([[], 'success', 'FAILED']);
    expect(await page()).toEqual(['SLOT_TAKEN', SAYS.checking]);
  });

  it('the request cannot be read: nothing is promised', async () => {
    refuses();
    await taken();
    await notice();
    fake.failNext('refund_requests', 'select', { code: '57014', message: 'made up' });
    expect(await page()).toEqual(['SLOT_TAKEN', SAYS.checking]);
  });

  it('refused later: the page changes from the one to the other, the email is not sent again', async () => {
    away();
    await taken();
    await notice();
    expect(await page()).toEqual(['SLOT_TAKEN', SAYS.itself]);
    mockRzp.payments.fetch.mockResolvedValue({ status: 'captured', amount: 150000, amount_refunded: 0 });
    refuses();
    await job();
    expect([row().status, await page()]).toEqual(['failed', ['SLOT_TAKEN', SAYS.staff]]);
    expect(to().filter((x) => x === 'own@e2e.test')).toHaveLength(1);
  });
});

it('what counts as an address', () => {
  expect(['a@e2e.test', ' a@e2e.test '].map(isReal)).toEqual([true, true]);
  expect([null, '', 'a', 'client@placeholder.com', 'placeholder@koott.in', 'x@demo.koott.invalid'].map(isReal)).toEqual(Array(6).fill(false));
});
