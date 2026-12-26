/**
 * Story 3.14 (R3; A3, B2, B4; INV-6), the money path through HTTP as the browser and Razorpay
 * drive it:
 *
 *   requirement 6  POST /api/payment/create-order charges the GST GST_MODE asks for: the coupon
 *                  against the list price as before (PRICE_MISMATCH unchanged), the subtotal is
 *                  the amount after it, taxFor(subtotal) gives the total; Razorpay's amount is the
 *                  total in paise; the payments row stores amount = total plus tax_amount /
 *                  tax_rate / tax_mode; the answer adds subtotal, taxAmount, taxRatePercent,
 *                  taxMode. Under `added` the session gets the subtotal as its price.
 *                  Under `off` (the default) the Razorpay call and the payments row are
 *                  byte-identical to before: the golden values below were recorded on the code
 *                  before this story (d34e4b8) and are compared as JSON text, key order included.
 *   requirement 4  bookingFor { name, relationship, age } saved on the payment as booking_for and
 *                  copied to the session on every paid online insert path; an invalid one answers
 *                  400 BOOKING_FOR_INVALID before any coupon, Razorpay order, slot lock or payment
 *                  row; never in Razorpay's notes, never in a log line.
 *   requirement 2  a pack bought through the booking copies the package's validity_days and gets
 *                  valid_until = purchase time + that many days (both absent when it has none).
 *
 * No network: Supabase is in memory (support/fakeSupabase.cjs), Razorpay's SDK is mocked.
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const mockRzp = {
  orders: { create: jest.fn(), cancel: jest.fn(async () => ({})) },
  payments: { fetch: jest.fn(), refund: jest.fn(), fetchMultipleRefund: jest.fn(async () => ({ items: [] })) },
};
jest.mock('razorpay', () => jest.fn(() => mockRzp));
jest.mock('../utils/sessionSlots', () => ({
  ...jest.requireActual('../utils/sessionSlots'),
  checkSlotBookable: jest.fn(async () => ({ ok: true })),
}));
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
jest.mock('../utils/availabilityCalendarService', () => ({
  ...jest.requireActual('../utils/availabilityCalendarService'),
  isTimeSlotAvailable: jest.fn(async () => true),
}));

const journey = require('./support/journeyApp.cjs');

journey.setTestEnv();

const request = require('supertest');
const fake = require('./support/fakeSupabase.cjs');
const logger = require('../utils/logger');
const { IDS } = journey;

const path = require('path');

const quiet = jest.spyOn(console, 'log').mockImplementation(() => {});
const app = journey.buildApp({
  '/api/payment': require('../routes/payment'),
  '/api/clients': journey.requireWithoutBabel(path.join(__dirname, '../routes/clients.js'), require, [path.join(__dirname, '../controllers/clientController.js')]),
});
quiet.mockRestore();
const clientToken = () => journey.tokenFor(IDS.user, 'client');

const DATE = journey.istDate(6);
const TIME = '11:00:00';
const ORDER = 'order_E2EGST000001';
const PAY = 'pay_E2EGST000001';
const PKG = { valid: '0e2e3140-0000-4000-8000-000000000001', none: '0e2e3140-0000-4000-8000-000000000002' };
const COUPON = '0e2e3140-0000-4000-8000-0000000000c1';
const FOR = { name: 'Amma Test', relationship: 'Mother', age: 58 };

const seed = () => fake.reset({
  ...journey.seedPeople(),
  packages: [
    { id: PKG.valid, psychologist_id: IDS.therapist, package_type: 'package_3', session_count: 3, price: 4000, name: '3 sessions', validity_days: 90 },
    { id: PKG.none, psychologist_id: IDS.therapist, package_type: 'package_4', session_count: 4, price: 5000, name: '4 sessions', validity_days: null },
  ],
  coupons: [{ id: COUPON, code: 'TENOFF', discount_type: 'percentage', discount_value: 10, is_active: true }],
  coupon_redemptions: [],
});

const orderBody = (extra = {}) => ({
  psychologistId: IDS.therapist,
  amount: 1500,
  packageId: 'individual',
  sessionType: 'Individual Session',
  sessionMode: 'video',
  sessionPlace: 'online',
  clientName: 'Test Client',
  clientEmail: 'client@e2e.test',
  clientPhone: '+919999999999',
  scheduledDate: DATE,
  scheduledTime: TIME,
  ...extra,
});
const packageBody = (pkg, price, extra = {}) => orderBody({ packageId: pkg, amount: price, sessionType: 'Package Session', ...extra });

const createOrder = (body = orderBody()) => request(app)
  .post('/api/payment/create-order').set('Authorization', `Bearer ${clientToken()}`).send(body);

const sendWebhook = (amount, event = 'evt_gst_1') => {
  const raw = JSON.stringify({
    entity: 'event',
    event: 'payment.captured',
    payload: { payment: { entity: { id: PAY, order_id: ORDER, amount, currency: 'INR', status: 'captured', method: 'upi' } } },
  });
  return request(app).post('/api/payment/webhook').set('Content-Type', 'application/json')
    .set('x-razorpay-event-id', event).set('x-razorpay-signature', journey.webhookSignature(raw)).send(raw);
};
const paymentSuccess = () => request(app).post('/api/payment/success')
  .send({ razorpay_order_id: ORDER, razorpay_payment_id: PAY, razorpay_signature: journey.checkoutSignature(ORDER, PAY) });

const setGst = (mode, rate) => {
  if (mode === undefined) delete process.env.GST_MODE; else process.env.GST_MODE = mode;
  if (rate === undefined) delete process.env.GST_RATE_PERCENT; else process.env.GST_RATE_PERCENT = String(rate);
};

/** The payments insert the order made, as sent (key order kept). */
const paymentInsert = () => fake.log.filter((l) => l.table === 'payments' && l.op === 'insert').map((l) => l.payload[0]);
const rzpCall = () => mockRzp.orders.create.mock.calls[0][0];

/** The values that change from run to run, replaced in place so key order is kept. */
function normalise(obj) {
  const txn = obj.transaction_id || obj.receipt;
  return JSON.parse(JSON.stringify(obj, (k, v) => {
    if (v === txn && (k === 'transaction_id' || k === 'receipt')) return '<txnid>';
    if (k === 'created_at') return '<now>';
    return v;
  }));
}

let consoleCalls;
beforeEach(() => {
  seed();
  setGst(undefined, undefined);
  jest.clearAllMocks();
  mockRzp.orders.create.mockImplementation(async (opts) => ({ id: ORDER, amount: opts.amount, currency: 'INR', receipt: opts.receipt, status: 'created' }));
  consoleCalls = [];
  ['log', 'warn', 'error', 'info'].forEach((m) => jest.spyOn(console, m).mockImplementation((...a) => consoleCalls.push(a)));
});
afterEach(async () => {
  await journey.settle();
  jest.restoreAllMocks();
  setGst(undefined, undefined);
});

// ── Golden values recorded on d34e4b8 (before this story) ──────────────────────────────────
const NOTES = (extra = {}) => ({
  scheduledDate: DATE,
  psychologistId: IDS.therapist,
  clientId: IDS.client,
  packageId: 'individual',
  scheduledTime: TIME,
  assessmentSessionId: '',
  assessmentType: '',
  sessionType: 'Individual Session',
  clientName: 'Test Client',
  clientEmail: 'client@e2e.test',
  couponCode: '',
  clientTimeZone: '',
  sessionMode: 'video',
  sessionPlace: 'online',
  ...extra,
});
const GOLDEN = {
  plain: {
    razorpay: { amount: 150000, currency: 'INR', receipt: '<txnid>', payment_capture: 1, notes: NOTES() },
    payment: {
      transaction_id: '<txnid>', razorpay_order_id: ORDER, session_id: null, psychologist_id: IDS.therapist, client_id: IDS.client,
      package_id: null, amount: 1500, session_type: 'Individual Session', status: 'pending',
      razorpay_params: { orderId: ORDER, amount: 150000, currency: 'INR', receipt: '<txnid>', notes: NOTES() },
      created_at: '<now>',
    },
  },
  coupon: {
    razorpay: { amount: 135000, currency: 'INR', receipt: '<txnid>', payment_capture: 1, notes: NOTES({ couponCode: 'TENOFF' }) },
    payment: {
      transaction_id: '<txnid>', razorpay_order_id: ORDER, session_id: null, psychologist_id: IDS.therapist, client_id: IDS.client,
      package_id: null, amount: 1350, session_type: 'Individual Session', status: 'pending',
      razorpay_params: { orderId: ORDER, amount: 135000, currency: 'INR', receipt: '<txnid>', notes: NOTES({ couponCode: 'TENOFF' }) },
      created_at: '<now>',
      coupon_id: COUPON, coupon_code: 'TENOFF', discount_amount: 150, original_amount: 1500,
    },
  },
  package: {
    razorpay: { amount: 400000, currency: 'INR', receipt: '<txnid>', payment_capture: 1, notes: NOTES({ packageId: PKG.valid, sessionType: 'Package Session' }) },
    payment: {
      transaction_id: '<txnid>', razorpay_order_id: ORDER, session_id: null, psychologist_id: IDS.therapist, client_id: IDS.client,
      package_id: PKG.valid, amount: 4000, session_type: 'Package Session', status: 'pending',
      razorpay_params: { orderId: ORDER, amount: 400000, currency: 'INR', receipt: '<txnid>', notes: NOTES({ packageId: PKG.valid, sessionType: 'Package Session' }),
        // Since story 5.8: the plan as it was ordered (orderedPlan.test.js)
        ordered_plan: { id: PKG.valid, name: '3 sessions', package_type: 'package_3', session_count: 3, validity_days: 90 } },
      created_at: '<now>',
    },
  },
};
const CASES = {
  plain: () => orderBody(),
  coupon: () => orderBody({ couponCode: 'TENOFF' }),
  package: () => packageBody(PKG.valid, 4000),
};

describe('requirement 6: GST_MODE=off (the default) — every amount, row and Razorpay call as before', () => {
  describe.each([
    ['unset', undefined, undefined],
    ['off', 'off', undefined],
    ['off at 28%', 'off', 28],
  ])('GST_MODE %s', (_label, mode, rate) => {
    it.each(Object.keys(CASES))('%s order: the Razorpay call and the payments row are byte-identical', async (name) => {
      setGst(mode, rate);
      const res = await createOrder(CASES[name]());
      expect(res.status).toBe(200);
      expect(mockRzp.orders.create).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(normalise(rzpCall()))).toBe(JSON.stringify(GOLDEN[name].razorpay));
      expect(paymentInsert()).toHaveLength(1);
      expect(JSON.stringify(normalise(paymentInsert()[0]))).toBe(JSON.stringify(GOLDEN[name].payment));
      const [stored] = fake.rows('payments');
      ['tax_amount', 'tax_rate', 'tax_mode', 'booking_for'].forEach((k) => expect(stored).not.toHaveProperty(k));
    });
  });

  it('the answer keeps every key and amount it had, and adds the GST keys (none charged)', async () => {
    const res = await createOrder(orderBody({ couponCode: 'TENOFF' }));
    expect(res.body.data).toMatchObject({
      orderId: ORDER, amount: 1350, amountInPaise: 135000, originalAmount: 1500, discountAmount: 150, couponCode: 'TENOFF', currency: 'INR',
      subtotal: 1350, taxAmount: 0, taxRatePercent: 0, taxMode: 'off',
    });
    expect(Object.keys(res.body.data)).toEqual([
      'paymentId', 'transactionId', 'orderId', 'amount', 'amountInPaise', 'originalAmount', 'discountAmount', 'couponCode',
      'subtotal', 'taxAmount', 'taxRatePercent', 'taxMode',
      'currency', 'keyId', 'name', 'description', 'prefill', 'notes', 'slotHeldUntil', 'theme',
    ]);
  });

  it('the session written after payment carries the price as before', async () => {
    await createOrder(orderBody({ couponCode: 'TENOFF' }));
    const hook = await sendWebhook(135000);
    expect(hook.status).toBe(200);
    expect(fake.rows('sessions')[0]).toMatchObject({ price: 1350 });
    expect(fake.rows('sessions')[0]).not.toHaveProperty('booking_for');
  });
});

describe('requirement 6: GST_MODE=added', () => {
  beforeEach(() => setGst('added', 18));

  it('adds 18% on top: Razorpay is charged the total, the row stores the GST', async () => {
    const res = await createOrder();
    expect(res.status).toBe(200);
    expect(rzpCall().amount).toBe(177000);
    expect(JSON.stringify(normalise(rzpCall()).notes)).toBe(JSON.stringify(NOTES())); // notes as before
    expect(res.body.data).toMatchObject({
      amount: 1770, amountInPaise: 177000, originalAmount: 1500, discountAmount: 0, couponCode: null,
      subtotal: 1500, taxAmount: 270, taxRatePercent: 18, taxMode: 'added',
    });
    expect(fake.rows('payments')[0]).toMatchObject({ amount: 1770, tax_amount: 270, tax_rate: 18, tax_mode: 'added', razorpay_params: { amount: 177000 } });
  });

  it('applies the coupon to the list price first, then the GST to what is left', async () => {
    const res = await createOrder(orderBody({ couponCode: 'TENOFF' }));
    expect(rzpCall().amount).toBe(159300); // (1500 − 150) × 1.18
    expect(res.body.data).toMatchObject({ amount: 1593, subtotal: 1350, taxAmount: 243, originalAmount: 1500, discountAmount: 150 });
    expect(fake.rows('payments')[0]).toMatchObject({ amount: 1593, tax_amount: 243, discount_amount: 150, original_amount: 1500 });
    // The redemption records the coupon's own amounts, as before (no GST in them).
    expect(fake.rows('coupon_redemptions')[0]).toMatchObject({ original_amount: 1500, discount_amount: 150, final_amount: 1350 });
  });

  it('rounds the GST half up to the paisa', async () => {
    const people = journey.seedPeople();
    fake.reset({
      ...people,
      psychologists: people.psychologists.map((x) => ({ ...x, individual_session_price: 749 })),
      coupons: [{ id: COUPON, code: 'TENOFF', discount_type: 'percentage', discount_value: 15, is_active: true }],
    });
    const res = await createOrder(orderBody({ amount: 749, couponCode: 'TENOFF' }));
    // 749 − 112.35 = 636.65; 18% = 114.597 → 114.60; total 751.25
    expect(res.body.data).toMatchObject({ subtotal: 636.65, taxAmount: 114.6, amount: 751.25, amountInPaise: 75125 });
    expect(rzpCall().amount).toBe(75125);
  });

  it('still checks the browser amount against the list price (PRICE_MISMATCH unchanged)', async () => {
    const res = await createOrder(orderBody({ amount: 1770 }));
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('PRICE_MISMATCH');
    expect(res.body.expectedPrice).toBe(1500);
    expect(mockRzp.orders.create).not.toHaveBeenCalled();
  });

  it('the session gets the subtotal as its price: webhook through the slot lock', async () => {
    await createOrder(orderBody({ couponCode: 'TENOFF' }));
    const hook = await sendWebhook(159300);
    expect(hook.status).toBe(200);
    expect(fake.rows('sessions')).toHaveLength(1);
    expect(fake.rows('sessions')[0]).toMatchObject({ price: 1350, status: 'booked' });
    expect(fake.rows('payments')[0]).toMatchObject({ status: 'success', amount: 1593 });
  });

  it('the session gets the subtotal as its price: the webhook\'s direct path (no slot lock)', async () => {
    await createOrder();
    fake.reset({ ...journey.seedPeople(), payments: fake.rows('payments') }); // no slot lock (legacy order)
    const hook = await sendWebhook(177000);
    expect(hook.status).toBe(200);
    expect(hook.body.message).toMatch(/legacy/);
    expect(fake.rows('sessions')[0]).toMatchObject({ price: 1500 });
  });

  it('the session gets the subtotal as its price: the success handler\'s own insert', async () => {
    await createOrder();
    // The slot-lock path fails on its insert (not a duplicate): the success handler writes the session itself.
    fake.failNext('sessions', 'insert', { code: 'XX000', message: 'boom' });
    const res = await paymentSuccess();
    expect(res.status).toBe(200);
    const sessions = fake.rows('sessions');
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({ price: 1500, session_mode: 'video' });
  });

  it('a wrong captured amount (the subtotal without the GST) books nothing: one task for Finance, however often told', async () => {
    await createOrder();
    for (const event of ['evt_gst_1', 'evt_gst_2']) { // the second notice with an id of its own, so that it is not passed over as known
      expect((await sendWebhook(150000, event)).status).toBe(200);
      expect(fake.rows('sessions')).toHaveLength(0);
      const tasks = fake.rows('tasks').filter((t) => t.auto_key === `paid-nothing:${fake.rows('payments')[0].id}`);
      expect(tasks).toHaveLength(1);
      expect(fake.rows('tasks')).toHaveLength(1);
      expect(tasks[0].details).toContain('The order was for ₹1,770, but ₹1,500 was paid, so nothing was booked.');
    }
  });
});

describe('requirement 6: GST_MODE=included', () => {
  it('charges the price as before; the row says how much of it is GST', async () => {
    setGst('included', 18);
    const res = await createOrder(orderBody({ couponCode: 'TENOFF' }));
    expect(rzpCall().amount).toBe(135000);
    expect(res.body.data).toMatchObject({ amount: 1350, amountInPaise: 135000, subtotal: 1350, taxAmount: 205.93, taxRatePercent: 18, taxMode: 'included' });
    expect(fake.rows('payments')[0]).toMatchObject({ amount: 1350, tax_amount: 205.93, tax_rate: 18, tax_mode: 'included' });
    await sendWebhook(135000);
    expect(fake.rows('sessions')[0]).toMatchObject({ price: 1350 }); // held: commission counts the whole amount, as today
  });
});

describe('staff change a price while the order is open (5.8): the order, its GST and what was bought keep the old one', () => {
  const change = () => { fake.table('psychologists').find((p) => p.id === IDS.therapist).individual_session_price = 1800; fake.table('packages')[0].price = 4500; };

  it.each([['off', 0, 1500], ['added', 270, 1770], ['included', 228.81, 1500]])('one session, GST %s', async (mode, tax, total) => {
    setGst(mode, 18);
    await createOrder();
    change();
    expect((await sendWebhook(total * 100)).status).toBe(200);
    expect(fake.rows('payments')[0]).toMatchObject({ status: 'success', amount: total, ...(tax && { tax_amount: tax }) });
    expect(fake.rows('sessions')[0].price).toBe(1500);
    // The next order: the old price is refused, the new one has its own GST.
    expect((await createOrder(orderBody({ scheduledTime: '15:00:00' }))).body.expectedPrice).toBe(1800);
  });

  it.each([['off', {}, 4000], ['added', {}, 4720], ['off', { couponCode: 'TENOFF' }, 3600]])('a package, GST %s %j: the purchase has the price it was ordered at', async (mode, more, total) => {
    setGst(mode, 18);
    await createOrder(packageBody(PKG.valid, 4000, more));
    change();
    expect((await sendWebhook(total * 100)).status).toBe(200);
    await journey.settle();
    expect(fake.rows('payments')[0].amount).toBe(total);
    expect(fake.rows('client_packages').map((p) => [p.total_amount, p.amount_paid])).toEqual([[4000, 4000]]);
  });
});

describe('requirement 4: booking for someone else', () => {
  it('saves a valid bookingFor on the payment (trimmed), never in Razorpay\'s notes', async () => {
    const res = await createOrder(orderBody({ bookingFor: { name: '  Amma Test ', relationship: ' Mother ', age: '58', extra: 'dropped' } }));
    expect(res.status).toBe(200);
    expect(fake.rows('payments')[0].booking_for).toEqual(FOR);
    expect(JSON.stringify(mockRzp.orders.create.mock.calls)).not.toMatch(/Amma|Mother|bookingFor|booking_for/);
    expect(JSON.stringify(res.body)).not.toMatch(/Amma/);
    // Otherwise the row is as before (only booking_for added, at the end).
    const sent = normalise(paymentInsert()[0]);
    const { booking_for: bf, ...rest } = sent;
    expect(bf).toEqual(FOR);
    expect(JSON.stringify(rest)).toBe(JSON.stringify(GOLDEN.plain.payment));
  });

  it('with no bookingFor ("Myself") or bookingFor null, nothing is stored', async () => {
    await createOrder(orderBody({ bookingFor: null }));
    expect(paymentInsert()[0]).not.toHaveProperty('booking_for');
    await sendWebhook(150000);
    expect(fake.rows('sessions')[0]).not.toHaveProperty('booking_for');
  });

  it.each([
    ['an empty name', { ...FOR, name: '   ' }],
    ['a name over 80 characters', { ...FOR, name: 'A'.repeat(81) }],
    ['a relationship over 40 characters', { ...FOR, relationship: 'R'.repeat(41) }],
    ['no relationship', { name: 'Amma', age: 58 }],
    ['an age below 0', { ...FOR, age: -1 }],
    ['an age over 120', { ...FOR, age: 121 }],
    ['an age that is not whole', { ...FOR, age: 12.5 }],
    ['an age in words', { ...FOR, age: 'fifty' }],
    ['a name that is not text', { ...FOR, name: 42 }],
    ['text instead of an object', 'Amma'],
    ['a list', [FOR]],
  ])('refuses %s with 400 BOOKING_FOR_INVALID before any coupon, order, hold or payment', async (_label, bookingFor) => {
    const res = await createOrder(orderBody({ couponCode: 'TENOFF', bookingFor }));
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ success: false, code: 'BOOKING_FOR_INVALID', message: 'Check the name, relationship and age, then try again.' });
    expect(mockRzp.orders.create).not.toHaveBeenCalled();
    expect(fake.rows('slot_locks')).toHaveLength(0);
    expect(fake.rows('payments')).toHaveLength(0);
    expect(fake.rows('coupon_redemptions')).toHaveLength(0);
    expect(fake.log.some((l) => l.table === 'coupons')).toBe(false);
  });

  it('accepts the edges: 80 and 40 characters (Malayalam counted by character), ages 0 and 120', async () => {
    const name = 'അ'.repeat(80);
    expect((await createOrder(orderBody({ bookingFor: { name, relationship: 'R'.repeat(40), age: 0 } }))).status).toBe(200);
    seed();
    expect((await createOrder(orderBody({ bookingFor: { ...FOR, age: 120 } }))).status).toBe(200);
  });

  it('copies it to the session: webhook through the slot lock', async () => {
    await createOrder(orderBody({ bookingFor: FOR }));
    await sendWebhook(150000);
    expect(fake.rows('sessions')[0].booking_for).toEqual(FOR);
  });

  it('copies it to the session: the webhook\'s direct path (no slot lock)', async () => {
    await createOrder(orderBody({ bookingFor: FOR }));
    fake.reset({ ...journey.seedPeople(), payments: fake.rows('payments') });
    await sendWebhook(150000);
    expect(fake.rows('sessions')[0].booking_for).toEqual(FOR);
  });

  it('copies it to the session: the success handler (through the slot lock)', async () => {
    await createOrder(orderBody({ bookingFor: FOR }));
    const res = await paymentSuccess();
    expect(res.status).toBe(200);
    expect(fake.rows('sessions')[0].booking_for).toEqual(FOR);
  });

  it('copies it to the session: the success handler\'s own insert, and its retry without session mode', async () => {
    await createOrder(orderBody({ bookingFor: FOR }));
    fake.failNext('sessions', 'insert', { code: 'XX000', message: 'boom' }); // the slot-lock path
    fake.failNext('sessions', 'insert', { code: '42703', message: 'column "session_mode" of relation "sessions" does not exist' });
    const res = await paymentSuccess();
    expect(res.status).toBe(200);
    const inserts = fake.log.filter((l) => l.table === 'sessions' && l.op === 'insert').map((l) => l.payload[0]);
    expect(inserts).toHaveLength(3);
    inserts.forEach((row) => expect(row.booking_for).toEqual(FOR));
    expect(inserts[2]).not.toHaveProperty('session_mode');
    expect(fake.rows('sessions')[0].booking_for).toEqual(FOR);
  });

  it('never writes the name, relationship or age to a log line', async () => {
    const cap = logger.capture();
    try {
      fake.failNext('payments', 'insert', { code: 'XX000', message: 'boom' }); // the error path logs the row it tried
      await createOrder(orderBody({ bookingFor: FOR }));
      await createOrder(orderBody({ bookingFor: FOR }));
      fake.failNext('sessions', 'insert', { code: 'XX000', message: 'boom' });
      await paymentSuccess();
      await journey.settle();
    } finally {
      cap.restore();
    }
    const text = JSON.stringify(consoleCalls) + cap.text();
    expect(text).not.toMatch(/Amma|Mother/);
  });

  it('before 0049 on that database: the order goes through without booking_for (a warning, no name)', async () => {
    fake.failNext('payments', 'insert', { code: '42703', message: 'column "booking_for" of relation "payments" does not exist' });
    const cap = logger.capture();
    let res;
    try { res = await createOrder(orderBody({ bookingFor: FOR })); } finally { cap.restore(); }
    expect(res.status).toBe(200);
    expect(fake.rows('payments')).toHaveLength(1);
    expect(fake.rows('payments')[0]).not.toHaveProperty('booking_for');
    expect(cap.text()).toMatch(/0049/);
    expect(cap.text()).not.toMatch(/Amma/);
  });
});

describe('requirement 2: a pack bought through the booking copies its validity', () => {
  const DAY = 24 * 60 * 60 * 1000;

  it('validity_days 90 → client_packages.validity_days 90 and valid_until = purchase + 90 days (webhook)', async () => {
    await createOrder(packageBody(PKG.valid, 4000));
    const before = Date.now();
    await sendWebhook(400000);
    await journey.settle();
    const [cp] = fake.rows('client_packages');
    expect(cp).toMatchObject({ package_id: PKG.valid, validity_days: 90 });
    const until = Date.parse(cp.valid_until);
    expect(until - Date.parse(cp.purchased_at)).toBe(90 * DAY);
    expect(Math.abs(until - (before + 90 * DAY))).toBeLessThan(5000);
  });

  it('a package with no validity → neither column written (null), the row as before', async () => {
    await createOrder(packageBody(PKG.none, 5000));
    await sendWebhook(500000);
    await journey.settle();
    const [cp] = fake.rows('client_packages');
    expect(cp.package_id).toBe(PKG.none);
    expect(cp).not.toHaveProperty('validity_days');
    expect(cp).not.toHaveProperty('valid_until');
  });

  it('the success handler\'s own path copies it too', async () => {
    await createOrder(packageBody(PKG.valid, 4000));
    fake.failNext('sessions', 'insert', { code: 'XX000', message: 'boom' });
    expect((await paymentSuccess()).status).toBe(200);
    // The success handler records the purchase in the background (not awaited): wait for it.
    for (let i = 0; i < 50 && !fake.rows('client_packages').length; i += 1) await journey.settle();
    const rows = fake.rows('client_packages');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ validity_days: 90 });
    expect(Date.parse(rows[0].valid_until) - Date.parse(rows[0].purchased_at)).toBe(90 * DAY);
  });
});

describe('the credit booking (a paid order that lost its slot, booked again) takes the same fields', () => {
  const credit = (extra = {}) => ({
    id: '0e2e3140-0000-4000-8000-0000000000d1', transaction_id: 'TXN_CREDIT_GST', client_id: IDS.client, psychologist_id: IDS.therapist,
    status: 'pending', razorpay_payment_id: 'pay_credit_gst', session_id: null, amount: 1500, ...extra,
  });
  const book = () => request(app).post('/api/clients/book-session-with-credit').set('Authorization', `Bearer ${clientToken()}`)
    .send({ psychologist_id: IDS.therapist, scheduled_date: DATE, scheduled_time: TIME, transaction_id: 'TXN_CREDIT_GST' });

  it('as before with no GST and no booking_for', async () => {
    fake.reset({ ...journey.seedPeople(), payments: [credit()] });
    const res = await book();
    expect(res.status).toBe(200);
    const insert = fake.log.find((l) => l.table === 'sessions' && l.op === 'insert').payload[0];
    expect(insert.price).toBe(1500);
    expect(insert).not.toHaveProperty('booking_for');
  });

  it('the subtotal and who it is for, from an added-GST payment', async () => {
    fake.reset({ ...journey.seedPeople(), payments: [credit({ amount: 1770, tax_amount: 270, tax_rate: 18, tax_mode: 'added', booking_for: FOR })] });
    const res = await book();
    expect(res.status).toBe(200);
    expect(fake.rows('sessions')[0]).toMatchObject({ price: 1500, booking_for: FOR });
  });
});
