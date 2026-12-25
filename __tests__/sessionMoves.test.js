/**
 * Story 5.8, criteria 8, 9, 10, 13 and 14 through HTTP: moving, freeing and taking a therapist's time.
 *
 * Made-up people, Supabase in memory (its claim_therapist_time decides as 0063's does), Razorpay a
 * stand-in. The same moment on a real Postgres is deploy/local-aws/guardsProof.js.
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const mockRzp = { orders: { create: jest.fn(), fetchPayments: jest.fn() }, payments: { fetch: jest.fn(), refund: jest.fn(), fetchMultipleRefund: jest.fn(async () => ({ items: [] })) } };
jest.mock('razorpay', () => jest.fn(() => mockRzp));
const stub = (more) => require('./support/fakeSupabase.cjs').stubModule(more);
jest.mock('../utils/emailService', () => stub({
  sendRescheduleNotification: async (mail) => { for (const who of mail.sendOnly || []) if (await mail.begin(who)) await mail.ended(who, 'sent'); return true; },
}));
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
const request = require('supertest');
const fake = require('./support/fakeSupabase.cjs');

const { IDS } = journey;
const quiet = jest.spyOn(console, 'log').mockImplementation(() => {});
const app = journey.buildApp({
  '/api/payment': require('../routes/payment'),
  '/api/clients': journey.requireWithoutBabel(path.join(__dirname, '../routes/clients.js'), require, [path.join(__dirname, '../controllers/clientController.js')]),
  '/api/availability': require('../routes/availability'),
  '/api/admin': require('../routes/admin'),
  '/api/finance': require('../routes/finance'),
  '/api/psychologists': require('../routes/psychologists'),
});
quiet.mockRestore();

const id = (n) => `0e2e0000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [ADMIN, USER2, CLIENT2, T2, S1, S2] = [id(201), id(202), id(203), id(204), id(210), id(211)];
let asked = 0; // each request from its own address: the rate limits are not what is tested here
const as = (uid, role) => (r) => { asked += 1; return r.set('Authorization', `Bearer ${journey.tokenFor(uid, role)}`).set('X-Forwarded-For', `10.0.${asked >> 8}.${asked & 255}`); };
const asClient = as(IDS.user, 'client');
const asClient2 = as(USER2, 'client');
const asAdmin = as(ADMIN, 'admin');
const asTherapist = as(IDS.therapist, 'psychologist');

const DAY = journey.istDate(6);
const NEXT = journey.istDate(7);
const KINDS = {
  psychiatry_15: 15, psychiatry_30: 30, individual: 50, cs_fu_basic_parent: 60, couple: 80, cs_init_child: 90, cs_init_family: 120,
};
const packageId = (type, therapist = IDS.therapist) => id(300 + Object.keys(KINDS).concat('package_3').indexOf(type) + (therapist === T2 ? 50 : 0));
const label = (h, m = 0) => `${h % 12 === 0 ? 12 : h % 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
const HOURS = Array.from({ length: 12 }, (_, i) => label(8 + i)); // 8:00 AM to 8:00 PM
const at = (min) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}:00`;
const minutes = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));

const booked = (sid, type, time, more = {}) => ({
  id: sid, client_id: IDS.client, psychologist_id: IDS.therapist, package_id: type === 'individual' ? null : packageId(type), session_type: 'Individual Session',
  status: 'booked', scheduled_date: DAY, scheduled_time: time, price: 1500, reschedule_count: 0, created_at: '2026-12-01T00:00:00Z', ...more,
});
const seed = (tables = {}) => {
  const people = journey.seedPeople();
  fake.reset({
    ...people,
    users: [...people.users, { id: ADMIN, email: 'admin@e2e.test', role: 'admin', is_active: true }, { id: USER2, email: 'meera@e2e.test', role: 'client', is_active: true }],
    clients: [...people.clients, { id: CLIENT2, user_id: USER2, first_name: 'Meera', last_name: 'Test', email: 'meera@e2e.test', phone_number: '+919999999998' }],
    psychologists: [...people.psychologists, { id: T2, first_name: 'Other', last_name: 'Therapist', email: 'other@e2e.test', individual_session_price: 1500, is_active: true, shown_on_site: true }],
    packages: [IDS.therapist, T2].flatMap((t) => [...Object.keys(KINDS), 'package_3'].map((type) => ({ id: packageId(type, t), psychologist_id: t, package_type: type, session_count: type === 'package_3' ? 3 : 1, price: type === 'package_3' ? 3900 : 1500, name: type, is_active: null }))),
    availability: [IDS.therapist, T2].flatMap((t, i) => [DAY, NEXT].map((date, j) => ({ id: id(400 + i * 10 + j), psychologist_id: t, date, time_slots: HOURS, is_available: true }))),
    sessions: [], slot_locks: [], payments: [], refund_requests: [], assessment_sessions: [], client_packages: [], psychologist_recurring_blocks: [], ...tables,
  });
};
let orders = 0;
const order = (who, body) => who(request(app).post('/api/payment/create-order')).send({
  psychologistId: IDS.therapist, amount: 1500, packageId: 'individual', sessionType: 'Individual Session', clientName: 'Test', clientEmail: 'a@e2e.test', clientPhone: '+919999999999',
  scheduledDate: DAY, scheduledTime: '11:00:00', ...body,
});
const pay = async (orderId, amount = 150000) => {
  const raw = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { id: `pay_${orderId}`, order_id: orderId, amount, currency: 'INR', status: 'captured', method: 'card', fee: 3540 } } } });
  return request(app).post('/api/payment/webhook').set('Content-Type', 'application/json').set('x-razorpay-signature', journey.webhookSignature(raw)).send(raw);
};
const freeTimes = async (type, { therapist = IDS.therapist, who = asClient2, from = DAY, to = DAY } = {}) => {
  const res = await who(request(app).get(`/api/availability/public/psychologist/${therapist}/slots?startDate=${from}&endDate=${to}${type ? `&type=${type}` : ''}`));
  expect(res.status).toBe(200);
  return { ...res.body.data, times: res.body.data.days.flatMap((d) => d.slots.map((s) => s.time)) };
};
const move = (sid, time, { who = asClient, date = DAY } = {}) => who(request(app).put(`/api/clients/sessions/${sid}/reschedule`)).send({ new_date: date, new_time: time, psychologist_id: IDS.therapist });
const staffMove = (sid, time, date = DAY) => asAdmin(request(app).put(`/api/admin/sessions/${sid}`)).send({ scheduled_date: date, scheduled_time: time });
const session = (sid) => fake.rows('sessions').find((s) => s.id === sid);

beforeEach(() => {
  jest.clearAllMocks();
  mockRzp.orders.create.mockImplementation(async (o) => { orders += 1; return { id: `order_MOVES${String(orders).padStart(6, '0')}`, amount: o.amount, currency: 'INR', receipt: o.receipt, status: 'created' }; });
  mockRzp.payments.fetch.mockImplementation(async (p) => ({ id: p, status: 'captured', amount: 150000, amount_refunded: 0 }));
  mockRzp.payments.refund.mockImplementation(async (_p, o) => ({ id: 'rfnd_1', status: 'processed', amount: o.amount }));
  ['log', 'warn', 'error'].forEach((k) => jest.spyOn(console, k).mockImplementation(() => {}));
});
afterEach(async () => { await journey.settle(); jest.restoreAllMocks(); });

describe('criterion 9: a freed time is free at once', () => {
  const book = async (who, time = '11:00:00') => { const r = await order(who, { scheduledTime: time }); expect(r.status).toBe(200); const o = r.body.data.orderId; expect((await pay(o)).status).toBe(200); return o; };
  it.each([
    ['moved', (sid) => move(sid, '15:00:00')],
    ['cancelled', (sid) => asClient(request(app).put(`/api/clients/sessions/${sid}/cancel`)).send({})],
  ])('%s: offered, held and paid by someone else straight away', async (_n, free) => {
    seed();
    await book(asClient);
    expect((await freeTimes('individual')).times).not.toContain('11:00:00');
    expect((await order(asClient2, {})).status).toBe(409);
    expect((await free(fake.rows('sessions')[0].id)).status).toBe(200);
    expect((await freeTimes('individual')).times).toContain('11:00:00');
    await book(asClient2);
    expect(fake.rows('sessions').filter((s) => s.scheduled_time === '11:00:00' && s.status === 'booked')).toEqual([expect.objectContaining({ client_id: CLIENT2 })]);
    expect(mockRzp.payments.refund).toHaveBeenCalledTimes(_n === 'cancelled' ? 1 : 0);
  });
  it.each(['SLOT_HELD', 'PAYMENT_PENDING', 'PAYMENT_SUCCESS'])('a hold that is %s blocks until it runs out, as today', async (status) => {
    const lock = (ms) => ({ id: id(500), psychologist_id: IDS.therapist, client_id: IDS.client, scheduled_date: DAY, scheduled_time: '11:00:00', order_id: 'order_OTHER1', status, session_minutes: 50, slot_expires_at: new Date(Date.now() + ms).toISOString() });
    seed({ slot_locks: [lock(600000)] });
    expect((await freeTimes('individual')).times).not.toContain('11:00:00');
    expect((await order(asClient2, {})).status).toBe(409);
    seed({ slot_locks: [lock(-1000)] });
    expect((await order(asClient2, {})).status).toBe(200);
  });
});

describe('criteria 9 and 14: moving leaves the therapist’s working hours alone', () => {
  const hours = () => fake.rows('availability').find((a) => a.id === id(400)).time_slots;
  it('two consultations moved away from 8:25 and 8:40: the day still has its times', async () => {
    seed({ sessions: [booked(S1, 'psychiatry_15', '08:25:00'), booked(id(311), 'psychiatry_15', '08:50:00')] });
    const before = (await freeTimes('couple')).times.length;
    for (const [sid, time] of [[S1, '15:05:00'], [id(311), '14:15:00']]) expect((await move(sid, time)).status).toBe(200); // eslint-disable-line no-await-in-loop
    expect(hours()).toEqual(HOURS);
    expect((await freeTimes('couple')).times.length).toBeGreaterThanOrEqual(before);
  });
  it('moved to 15:00, then cancelled: 15:00 is offered again', async () => {
    seed({ sessions: [booked(S1, 'individual', '11:00:00')] });
    await move(S1, '15:00:00');
    expect((await freeTimes('individual')).times).not.toContain('15:00:00');
    await asClient(request(app).put(`/api/clients/sessions/${S1}/cancel`)).send({});
    expect((await freeTimes('individual')).times).toContain('15:00:00');
  });
  it('an hour an older booking took out comes back when that session moves', async () => {
    seed({ sessions: [booked(S1, 'individual', '11:00:00')], availability: [{ id: id(400), psychologist_id: IDS.therapist, date: DAY, time_slots: HOURS.filter((h) => h !== label(11)), is_available: true }] });
    expect((await move(S1, '15:00:00')).status).toBe(200);
    expect((await freeTimes('individual')).times).toContain('11:00:00');
  });
});

describe('criterion 10: one client per time', () => {
  it('two orders together, same or overlapping: one is held, the other told before paying', async () => {
    for (const other of [{}, { packageId: packageId('couple'), scheduledTime: '11:00:00' }]) {
      seed({ availability: [{ id: id(400), psychologist_id: IDS.therapist, date: DAY, time_slots: [label(11), label(12)], is_available: true }] });
      // eslint-disable-next-line no-await-in-loop
      const [a, b] = await Promise.all([order(asClient, {}), order(asClient2, other)]);
      expect([a.status, b.status].sort()).toEqual([200, 409]);
      expect(fake.rows('slot_locks')).toHaveLength(1);
      expect(fake.rows('payments')).toHaveLength(1);
    }
  });
  it('the hold cannot be written: no payment is started', async () => {
    seed();
    fake.failNext('rpc:claim_therapist_time', 'rpc', { code: 'PGRST202', message: 'no such function' });
    const res = await order(asClient, {});
    expect([res.status, res.body.message]).toEqual([500, 'Failed to reserve slot after multiple attempts. Please try again.']);
    expect(fake.rows('payments')).toHaveLength(0);
  });
  it('the hold is as long as the session it becomes: an older couple package is typed `package`', async () => {
    await seedWith({});
    expect((await order(asClient, { packageId: id(390), amount: 6000, sessionType: 'Couple Session', scheduledTime: '09:30:00' })).status).toBe(200);
    expect(fake.rows('slot_locks')[0].session_minutes).toBe(80);
    expect((await order(asClient2, { scheduledTime: '10:30:00' })).status).toBe(409);
  });
  it('a move onto a held time is refused, by client and by staff', async () => {
    seed({ sessions: [booked(S1, 'individual', '09:00:00')] });
    expect((await order(asClient2, {})).status).toBe(200);
    expect((await move(S1, '11:00:00')).body.code).toBe('SLOT_TAKEN');
    expect((await staffMove(S1, '11:30:00')).status).toBe(409);
    expect(session(S1).scheduled_time).toBe('09:00:00');
  });
  it('paid after the hold ran out and the time was taken: refunded in full, one session', async () => {
    seed();
    const late = (await order(asClient, {})).body.data.orderId;
    await require('../config/supabase').supabaseAdmin.from('slot_locks').update({ slot_expires_at: new Date(Date.now() - 1000).toISOString() }).eq('order_id', late);
    const theirs = (await order(asClient2, {})).body.data.orderId;
    await pay(theirs);
    await pay(late);
    expect(fake.rows('sessions')).toEqual([expect.objectContaining({ client_id: CLIENT2 })]);
    expect(mockRzp.payments.refund).toHaveBeenCalledWith(`pay_${late}`, expect.objectContaining({ amount: 150000 }));
  });
  it('a paid order the recovery job finds, whose time was taken: refunded too', async () => {
    seed({
      sessions: [booked(S1, 'individual', '11:30:00', { client_id: CLIENT2 })],
      slot_locks: [{ id: id(500), psychologist_id: IDS.therapist, client_id: IDS.client, scheduled_date: DAY, scheduled_time: '11:00:00', order_id: 'order_CRASH1', status: 'PAYMENT_SUCCESS', session_minutes: 50, updated_at: new Date().toISOString(), slot_expires_at: new Date(Date.now() - 1000).toISOString() }],
      payments: [{ id: id(501), client_id: IDS.client, psychologist_id: IDS.therapist, amount: 1500, status: 'success', razorpay_order_id: 'order_CRASH1', razorpay_payment_id: 'pay_CRASH1', razorpay_params: { notes: {} } }],
    });
    await require('../jobs/recoveryJob').runRecoveryJob();
    expect(mockRzp.payments.refund).toHaveBeenCalledWith('pay_CRASH1', expect.objectContaining({ amount: 150000 }));
    expect(fake.rows('payments')[0].status).toBe('refunded');
    expect(fake.rows('sessions')).toHaveLength(1);
  });
  it('two bookings at once from a package with one session left: one', async () => {
    const PURCHASE = id(600);
    seed({
      client_packages: [{ id: PURCHASE, client_id: IDS.client, psychologist_id: IDS.therapist, package_id: packageId('package_3'), package_type: 'package_3', total_sessions: 3, session_count: 3, remaining_sessions: 1, status: 'active', first_session_id: S1 }],
      sessions: [S1, S2].map((sid, i) => booked(sid, 'package_3', at(480 + i * 60), { package_group_id: PURCHASE, session_count: 3, package_session_number: i + 1 })),
    });
    const go = (time) => asClient(request(app).post('/api/clients/book-remaining-session')).send({ package_id: PURCHASE, scheduled_date: DAY, scheduled_time: time });
    const both = await Promise.all([go('13:00:00'), go('15:00:00')]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 400]);
    expect(fake.rows('sessions')).toHaveLength(3);
    expect(fake.rows('sessions')[2]).toMatchObject({ package_group_id: PURCHASE });
  });
});

describe('criterion 13: a switched-off package cannot be bought', () => {
  const PACK = packageId('package_3');
  const buy = () => order(asClient, { packageId: PACK, amount: 3900, sessionType: 'Package Session' });
  const set = (value) => { fake.rows('packages'); return require('../config/supabase').supabaseAdmin.from('packages').update({ is_active: value }).eq('id', PACK); };
  it('false: "Invalid package selected", and no order, hold or payment', async () => {
    seed();
    await set(false);
    const res = await buy();
    expect([res.status, res.body.message]).toEqual([400, 'Invalid package selected']);
    expect(mockRzp.orders.create).not.toHaveBeenCalled();
    expect([fake.rows('slot_locks'), fake.rows('payments')]).toEqual([[], []]);
    const reserve = await asClient(request(app).post('/api/clients/reserve-slot')).send({ psychologist_id: IDS.therapist, scheduled_date: DAY, scheduled_time: '11:00:00', package_id: PACK });
    expect([reserve.status, reserve.body.message]).toEqual([400, 'Invalid package selected']);
  });
  it.each([null, true])('%s counts as on', async (value) => {
    seed();
    await set(value);
    expect((await buy()).status).toBe(200);
  });
  it('already started: it is finished, or tried again with a new order', async () => {
    seed();
    const first = (await buy()).body.data.orderId;
    await set(false);
    const again = await buy();
    expect(again.status).toBe(200);
    expect(fake.rows('payments').map((p) => [p.razorpay_order_id === first, p.status])).toEqual([[true, 'failed'], [false, 'pending']]);
    expect((await pay(again.body.data.orderId, 390000)).status).toBe(200);
    expect(fake.rows('sessions')).toEqual([expect.objectContaining({ package_id: PACK, status: 'booked' })]);
    // And the sessions left of it can still be booked.
    await journey.settle();
    const cp = fake.rows('client_packages')[0];
    expect(cp.remaining_sessions).toBe(2);
    const more = await asClient(request(app).post('/api/clients/book-remaining-session')).send({ package_id: cp.id, scheduled_date: DAY, scheduled_time: '15:00:00' });
    expect(more.status).toBe(200);
    // Bought: another one is a new sale, and refused.
    expect((await order(asClient, { packageId: PACK, amount: 3900, scheduledTime: '17:00:00' })).status).toBe(400);
  });
  it('started more than an hour ago, or by somebody else: refused', async () => {
    const row = (more) => ({ id: id(700), client_id: IDS.client, psychologist_id: IDS.therapist, package_id: PACK, amount: 3900, status: 'failed', razorpay_order_id: 'order_OLD1', created_at: new Date().toISOString(), ...more });
    for (const more of [{ created_at: new Date(Date.now() - 61 * 60000).toISOString() }, { client_id: CLIENT2 }]) {
      seed({ payments: [row(more)] });
      // eslint-disable-next-line no-await-in-loop
      await set(false);
      // eslint-disable-next-line no-await-in-loop
      expect((await buy()).status).toBe(400);
    }
  });
});

describe('criterion 14: a session is moved to times cut for its own length', () => {
  const each = Object.entries(KINDS);
  it.each(each)('%s: the free times say %d minutes, and every one of them is accepted from client and staff', async (type, length) => {
    // Beside a 50-minute session of someone else, and a couple's hold.
    const rows = () => ({
      sessions: [booked(S1, type, '08:00:00'), booked(S2, 'individual', '12:00:00', { client_id: CLIENT2 })],
      slot_locks: [{ id: id(500), psychologist_id: IDS.therapist, client_id: CLIENT2, scheduled_date: DAY, scheduled_time: '15:00:00', order_id: 'order_COUPLE1', status: 'SLOT_HELD', session_minutes: 80, slot_expires_at: new Date(Date.now() + 600000).toISOString() }],
    });
    seed(rows());
    const offered = await freeTimes(type, { who: asClient });
    expect(offered).toMatchObject({ type, sessionMinutes: length, breakMinutes: 10 });
    expect(offered.times.length).toBeGreaterThan(0);
    // None of them crowds what is there, measured with each one's own length (their own old time counts too).
    [[480, length], [720, 50], [900, 80]].forEach(([start, len]) => offered.times.forEach((t) => {
      const s = minutes(t);
      expect(s >= start + len + 10 || s + length + 10 <= start).toBe(true);
    }));
    for (const time of offered.times) {
      seed(rows());
      // eslint-disable-next-line no-await-in-loop
      expect([time, (await move(S1, time)).status]).toEqual([time, 200]);
      seed(rows());
      // eslint-disable-next-line no-await-in-loop
      expect([time, (await staffMove(S1, time)).status]).toEqual([time, 200]);
      expect(session(S1)).toMatchObject({ scheduled_time: time, status: 'rescheduled' });
    }
  });
  it.each(each.flatMap(([a, la]) => each.map(([b, lb]) => [a, b, la, lb])))('a %s beside a %s keeps 10 minutes, and not a minute less', async (a, b, la, lb) => {
    const rows = () => ({ sessions: [booked(S1, a, '08:00:00', { scheduled_date: NEXT }), booked(S2, b, '12:00:00', { client_id: CLIENT2 })] });
    for (const [start, status] of [[720 + lb + 10, 200], [720 + lb + 9, 409], [720 - la - 10, 200], [720 - la - 9, 409]]) {
      seed(rows());
      // eslint-disable-next-line no-await-in-loop
      expect([start, (await staffMove(S1, at(start))).status]).toEqual([start, status]);
    }
  });
  it('a length staff typed, and a couple booked without a package, count as booked', async () => {
    for (const [more, length] of [[{ duration_minutes: 100 }, 100], [{ session_type: 'Couple Session' }, 80]]) {
      seed({ sessions: [booked(S1, 'individual', '08:00:00', { scheduled_date: NEXT }), booked(S2, 'individual', '12:00:00', { client_id: CLIENT2, ...more })] });
      // eslint-disable-next-line no-await-in-loop
      expect((await staffMove(S1, at(720 + length + 9))).status).toBe(409);
      // eslint-disable-next-line no-await-in-loop
      expect((await staffMove(S1, at(720 + length + 10))).status).toBe(200);
    }
  });
  it('a consultation with a therapist whose packages changed since is still 15 minutes', async () => {
    seed({ sessions: [booked(S1, 'psychiatry_15', '08:00:00')] });
    await require('../config/supabase').supabaseAdmin.from('packages').update({ is_active: false }).eq('id', packageId('psychiatry_15'));
    const { times } = await freeTimes('psychiatry_15', { who: asClient });
    expect(times).toContain('10:05:00');
    expect((await move(S1, '10:05:00')).status).toBe(200);
  });
  it('child specialist: a start off their own grid that fits the working hours is taken; one that runs past them is not', async () => {
    seed({ sessions: [booked(S1, 'cs_init_family', '08:00:00', { scheduled_date: NEXT })] });
    expect((await move(S1, '15:00:00')).status).toBe(200); // 15:00 to 17:00
    seed({ sessions: [booked(S1, 'cs_init_family', '08:00:00', { scheduled_date: NEXT })] });
    expect((await move(S1, '19:00:00')).status).toBe(409); // to 21:00; hours end at 20:00
  });
  it.each(each)('changing therapist: %s is taken at any time offered for it by the new one', async (type, length) => {
    seed({ sessions: [booked(S1, type, '08:00:00')] });
    const { times } = await freeTimes(type, { therapist: T2 });
    const time = times[times.length - 1];
    const res = await asClient(request(app).post(`/api/clients/sessions/${S1}/switch-therapist`)).send({ psychologist_id: T2, new_date: DAY, new_time: time });
    expect([res.status, res.body.message]).toEqual([200, expect.stringContaining('Your session is now with')]);
    expect(session(S1)).toMatchObject({ psychologist_id: T2, scheduled_time: time });
    // It takes its own length at the new therapist.
    expect((await freeTimes('psychiatry_15', { therapist: T2 })).times.some((t) => minutes(t) < minutes(time) + length + 10 && minutes(t) + 25 > minutes(time))).toBe(false);
  });
  it('changing therapist: a consultation is taken at a 50-minute start too, as the site offers today', async () => {
    seed({ sessions: [booked(S1, 'psychiatry_15', '08:00:00')] });
    const res = await asClient(request(app).post(`/api/clients/sessions/${S1}/switch-therapist`)).send({ psychologist_id: T2, new_date: DAY, new_time: '10:00:00' });
    expect(res.status).toBe(200);
  });
  it('no type, or one nobody has, is an individual session', async () => {
    seed();
    expect(await freeTimes('')).toMatchObject({ type: 'individual', sessionMinutes: 50 });
    expect(await freeTimes('massage')).toMatchObject({ type: 'individual', sessionMinutes: 50 });
    expect(await freeTimes('couple_package_6')).toMatchObject({ type: 'couple', sessionMinutes: 80 });
  });
});

/** Every way a client or staff move a session, or change its therapist. */
const WAYS = {
  'client reschedule': { go: (time) => move(S1, time), to: IDS.therapist },
  'client changes therapist': { go: (time) => asClient(request(app).post(`/api/clients/sessions/${S1}/switch-therapist`)).send({ psychologist_id: T2, new_date: DAY, new_time: time }), to: T2 },
  'staff edit': { go: (time) => staffMove(S1, time), to: IDS.therapist },
  'finance edit': { go: (time) => asAdmin(request(app).put(`/api/finance/sessions/${S1}`)).send({ scheduled_date: DAY, scheduled_time: time }), to: IDS.therapist },
  'staff edit, other therapist': { go: (time) => asAdmin(request(app).put(`/api/admin/sessions/${S1}`)).send({ psychologist_id: T2, scheduled_date: DAY, scheduled_time: time }), to: T2 },
  'staff transfer': { go: (time) => asAdmin(request(app).post(`/api/admin/sessions/${S1}/transfer`)).send({ new_psychologist_id: T2, new_date: DAY, new_time: time }), to: T2 },
};
const ways = Object.entries(WAYS).map(([name, way]) => [name, way]);
/** What a couple session looks like: bought online, in an older package, or booked by hand. */
const COUPLES = {
  'bought online': { package_id: packageId('couple'), session_type: 'Individual Session' },
  'in an older package (`package`)': { package_id: id(390), session_type: 'couple' },
  'in an older package (`grouped`)': { package_id: id(391), session_type: 'Couple Session' },
  'without a package': { package_id: null, session_type: 'Couple Session' },
};
const older = ['package', 'grouped'].map((package_type, i) => ({ id: id(390 + i), psychologist_id: IDS.therapist, package_type, session_count: 3, price: 6000, name: 'Older', is_active: null }));
const seedWith = (tables, more = []) => {
  seed(tables);
  return require('../config/supabase').supabaseAdmin.from('packages').insert([...older, ...more]);
};

describe('a client’s move leaves one calendar event (story 7.3)', () => {
  const google = require('../utils/meetLinkService');
  const { eventIdOf } = require('../utils/calendarEventId');
  const gone = () => google.deleteCalendarEvent.mock.calls.map(([event, , opts]) => [event, opts]);
  const until = async (ready) => { for (let i = 0; i < 200 && !ready(); i += 1) await new Promise((r) => { setTimeout(r, 5); }); };
  const first = eventIdOf(booked(S1, 'individual', '08:00:00'));
  const made = { success: true, meetLink: 'https://meet.google.com/new-abcd-efg', eventId: 'newevent1' };
  beforeEach(() => { google.deleteCalendarEvent.mockReset().mockResolvedValue({ success: true }); google.generateSessionMeetLink.mockReset().mockResolvedValue(made); });
  afterEach(() => { google.deleteCalendarEvent.mockReset().mockResolvedValue({ success: true }); google.generateSessionMeetLink.mockReset().mockResolvedValue({ success: true }); });

  it.each([
    ['the one saved on the session', { google_calendar_event_id: 'old1, old2' }, ['old1', 'old2', first]],
    ['one the booking made and had not saved', {}, [first]],
  ])('%s goes once the new one is saved, and Google tells nobody', async (_n, more, expected) => {
    seed({ sessions: [booked(S1, 'individual', '08:00:00', more)] });
    google.deleteCalendarEvent.mockImplementation(async () => { expect(session(S1).google_calendar_event_id).toBe('newevent1'); return { success: true }; });
    expect((await move(S1, '11:00:00')).status).toBe(200);
    await until(() => gone().length >= expected.length);
    expect(gone()).toEqual(expected.map((e) => [e, { quiet: true, only: expect.any(Function) }]));
    expect(session(S1)).toMatchObject({ scheduled_time: '11:00:00', google_calendar_event_id: 'newevent1' });
    expect(google.generateSessionMeetLink.mock.calls[0][0].eventId).toBe(eventIdOf(session(S1))); // the booking's work asks for the same one
  });

  it('no new event: the old one stays, because its link is still the session’s', async () => {
    seed({ sessions: [booked(S1, 'individual', '08:00:00', { google_calendar_event_id: 'old1' })] });
    google.generateSessionMeetLink.mockResolvedValue({ success: false, error: 'made up' });
    expect((await move(S1, '11:00:00')).status).toBe(200);
    await until(() => google.generateSessionMeetLink.mock.calls.length);
    await new Promise((r) => { setTimeout(r, 50); });
    expect(gone()).toEqual([]);
    expect(session(S1).google_calendar_event_id).toBe('old1');
  });

  it('cancelled while the new one was made: the new one goes, by its own id only', async () => {
    seed({ sessions: [booked(S1, 'individual', '08:00:00', { google_calendar_event_id: 'old1' })] });
    google.generateSessionMeetLink.mockImplementation(async () => { fake.table('sessions').find((s) => s.id === S1).status = 'cancelled'; return made; });
    expect((await move(S1, '11:00:00')).status).toBe(200);
    await until(() => gone().length);
    await new Promise((r) => { setTimeout(r, 50); });
    // With it what may be there unsaved at the old and the new time; the one saved on the session is the cancellation's
    expect(gone().map(([e]) => e)).toEqual(['newevent1', first, eventIdOf(session(S1))]);
  });
});

describe('each length, on every way to move (koott-f’s review, f1, f3, f4, f6)', () => {
  it.each(ways)('%s: a child’s 90 minutes do not go to 11:00 with another at 12:00, and do to 10:20', async (_n, { go, to }) => {
    const rows = () => ({ sessions: [booked(S1, 'cs_init_child', '08:00:00', { scheduled_date: NEXT }), booked(S2, 'individual', '12:00:00', { client_id: CLIENT2, psychologist_id: to })] });
    seed(rows());
    const refused = await go('11:00:00');
    expect([refused.status, refused.body.code, session(S1).scheduled_date]).toEqual([409, 'SLOT_TAKEN', NEXT]);
    seed(rows());
    expect((await go('10:20:00')).status).toBe(200);
  });
  const couples = Object.entries(COUPLES).flatMap(([kind, row]) => ways.map(([name, way]) => [kind, name, row, way]));
  it.each(couples)('a couple %s, %s: 80 minutes', async (_k, _n, row, { go, to }) => {
    const rows = () => ({ sessions: [booked(S1, 'individual', '08:00:00', { ...row, price: 1500, scheduled_date: NEXT }), booked(S2, 'individual', '12:00:00', { client_id: CLIENT2, psychologist_id: to })] });
    await seedWith(rows());
    expect((await go('11:00:00')).status).toBe(409); // 50 minutes would just fit before 12:00
    await seedWith(rows());
    expect((await go('09:30:00')).status).toBe(200);
    expect(session(S1).scheduled_time).toBe('09:30:00');
  });
  it.each(['bought online', 'without a package'])('a couple %s: the price of the new therapist that is compared is the couple’s', async (kind) => {
    for (const [price, status] of [[1500, 200], [99999, 409]]) {
      seed({ sessions: [booked(S1, 'individual', '08:00:00', COUPLES[kind])] });
      await require('../config/supabase').supabaseAdmin.from('packages').update({ price }).eq('id', packageId('couple', T2)); // eslint-disable-line no-await-in-loop
      const res = await WAYS['client changes therapist'].go('10:30:00'); // eslint-disable-line no-await-in-loop
      expect([price, res.status, session(S1).psychologist_id]).toEqual([price, status, status === 200 ? T2 : IDS.therapist]);
    }
  });
  it('transfer without a length keeps the 100 minutes staff typed', async () => {
    const rows = (time) => ({ sessions: [booked(S1, 'individual', '08:00:00', { duration_minutes: 100, scheduled_date: NEXT }), booked(S2, 'individual', time, { client_id: CLIENT2, psychologist_id: T2 })] });
    seed(rows('11:49:00'));
    expect((await WAYS['staff transfer'].go('10:00:00')).status).toBe(409);
    seed(rows('11:50:00'));
    expect((await WAYS['staff transfer'].go('10:00:00')).status).toBe(200);
    expect(session(S1).duration_minutes).toBe(100);
  });
});

describe('a clash that only the unique index sees is 409 SLOT_TAKEN (f5)', () => {
  const clash = { code: '23505', message: 'duplicate key value violates unique constraint "sessions_no_double_booking"' };
  it.each(ways)('%s', async (_n, { go }) => {
    seed({ sessions: [booked(S1, 'individual', '08:00:00')] });
    fake.failNext('rpc:claim_therapist_time', 'rpc', clash);
    const res = await go('15:00:00');
    expect([res.status, res.body.code]).toEqual([409, 'SLOT_TAKEN']);
    expect(session(S1)).toMatchObject({ scheduled_time: '08:00:00', psychologist_id: IDS.therapist, status: 'booked' });
  });
  it.each([
    ['a client’s next session of a package', () => asClient(request(app).post('/api/clients/book-remaining-session')).send({ package_id: id(600), scheduled_date: DAY, scheduled_time: '15:00:00' })],
    ['staff book the next session of a package', () => asAdmin(request(app).post('/api/admin/bookings/book-package-next-session')).send({ client_id: IDS.client, package_id: packageId('package_3'), client_package_id: id(600), package_group_id: id(600), scheduled_date: DAY, scheduled_time: '15:00:00' })],
  ])('%s', async (_n, go) => {
    seed({
      client_packages: [{ id: id(600), client_id: IDS.client, psychologist_id: IDS.therapist, package_id: packageId('package_3'), package_type: 'package_3', total_sessions: 3, session_count: 3, remaining_sessions: 2, status: 'active', first_session_id: S1 }],
      sessions: [booked(S1, 'package_3', '08:00:00', { package_group_id: id(600), session_count: 3, package_session_number: 1 })],
    });
    fake.failNext('rpc:claim_therapist_time', 'rpc', clash);
    const res = await go();
    expect([res.status, res.body.code]).toEqual([409, 'SLOT_TAKEN']);
    expect(fake.rows('sessions')).toHaveLength(1);
  });
});

describe('a client reads today’s sentences (15)', () => {
  it('a time taken in the last moment', async () => {
    seed({ sessions: [booked(S1, 'individual', '08:00:00'), booked(S2, 'individual', '15:00:00', { client_id: CLIENT2 })] });
    const res = await move(S1, '15:00:00');
    expect([res.status, res.body.message]).toEqual([409, 'That time is no longer available for this session. Please pick another slot.']);
  });
});

describe('session_minutes on every list and detail', () => {
  const LENGTHS = { [S1]: 80, [S2]: 15, [id(312)]: 100, [id(313)]: 50 };
  beforeEach(() => seedWith({
    sessions: [booked(S1, 'couple', '08:00:00'), booked(S2, 'psychiatry_15', '10:00:00'), booked(id(312), 'individual', '12:00:00', { duration_minutes: 100 }), booked(id(313), 'individual', '16:00:00')],
  }));
  it.each([
    ['client list', () => asClient(request(app).get('/api/clients/sessions?limit=50'))],
    ['therapist list', () => asTherapist(request(app).get('/api/psychologists/sessions?limit=50'))],
    ['staff list', () => asAdmin(request(app).get('/api/admin/sessions/all?limit=50'))],
    ['finance list', () => asAdmin(request(app).get('/api/finance/sessions?limit=50'))],
  ])('%s', async (_n, get) => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(Object.fromEntries(res.body.data.sessions.map((s) => [s.id, s.session_minutes]))).toEqual(LENGTHS);
  });
  it.each([
    ['client detail', (sid) => asClient(request(app).get(`/api/clients/sessions/${sid}`))],
    ['staff detail', (sid) => asAdmin(request(app).get(`/api/admin/sessions/${sid}`))],
    ['finance detail', (sid) => asAdmin(request(app).get(`/api/finance/sessions/${sid}`))],
  ])('%s', async (_n, get) => {
    for (const [sid, minutes_] of Object.entries(LENGTHS)) {
      const { body } = await get(sid); // eslint-disable-line no-await-in-loop
      expect([sid, (body.data.session || body.data).session_minutes]).toEqual([sid, minutes_]);
    }
  });
});

describe('koott-f’s second list (g1 to g4)', () => {
  const PURCHASE = id(600);
  const bought = (session_type, more = {}) => ({
    client_packages: [{ id: PURCHASE, client_id: IDS.client, psychologist_id: IDS.therapist, package_id: packageId('package_3'), package_type: 'package_3', total_sessions: 3, session_count: 3, remaining_sessions: 2, status: 'active', first_session_id: S1 }],
    sessions: [booked(S1, 'package_3', '08:00:00', { session_type, package_group_id: PURCHASE, session_count: 3, package_session_number: 1, scheduled_date: NEXT, ...more })],
  });
  const staffTimes = async (type) => {
    const res = await asAdmin(request(app).get(`/api/admin/psychologists/${IDS.therapist}/availability?startDate=${DAY}&endDate=${DAY}&type=${type}`));
    expect(res.status).toBe(200);
    return res.body.data;
  };
  it.each(Object.entries(KINDS))('g1: staff’s free times say the length: %s, %i minutes', async (type, length) => {
    seed();
    const data = await staffTimes(type);
    expect([data.type, data.sessionMinutes]).toEqual([type, length]);
    expect(data.availability[0].available_slots).toHaveLength((await freeTimes(type)).times.length);
  });
  it.each([['Package Session', {}, 50], ['couple', {}, 80], ['Package Session', { duration_minutes: 100 }, 50]])('g2: a package with a session typed %s %j: the next one is %i minutes', async (kind, more, length) => {
    seed(bought(kind, more));
    const res = await asAdmin(request(app).get('/api/admin/bookings/packages-with-remaining'));
    expect(res.status).toBe(200);
    expect(res.body.data.packages.map((p) => [p.package_id, p.session_minutes])).toEqual([[packageId('package_3'), length]]);
  });
  it.each([
    ['another session is in the way', [booked(S2, 'individual', '12:00:00', { client_id: CLIENT2 })], '11:00:00'],
    ['the working day ends first', [], '19:00:00'],
  ])('g3: a client’s move whose typed 100 minutes do not fit, %s: 409 SLOT_TAKEN', async (_n, others, time) => {
    seed({ sessions: [booked(S1, 'individual', '08:00:00', { duration_minutes: 100, scheduled_date: NEXT }), ...others] });
    const res = await move(S1, time);
    expect([res.status, res.body.code, session(S1).scheduled_time]).toEqual([409, 'SLOT_TAKEN', '08:00:00']);
    seed({ sessions: [booked(S1, 'individual', '08:00:00', { scheduled_date: NEXT }), ...others] });
    expect((await move(S1, time)).status).toBe(200); // the 50 minutes of an untyped one do
  });
  it('g3: the time is taken between the look and the write: 409 SLOT_TAKEN too', async () => {
    seed({ sessions: [booked(S1, 'individual', '08:00:00', { duration_minutes: 100, scheduled_date: NEXT })] });
    const { supabaseAdmin } = require('../config/supabase');
    const rpc = supabaseAdmin.rpc.bind(supabaseAdmin);
    const spy = jest.spyOn(supabaseAdmin, 'rpc').mockImplementationOnce(async (...a) => {
      await supabaseAdmin.from('sessions').insert([booked(S2, 'individual', '12:00:00', { client_id: CLIENT2 })]);
      return rpc(...a);
    });
    const res = await move(S1, '11:00:00');
    expect(spy).toHaveBeenCalled();
    expect([res.status, res.body.code, session(S1).scheduled_time]).toEqual([409, 'SLOT_TAKEN', '08:00:00']);
  });
  it('g4: a couple’s `package_3`: every couple’s start is taken, for 80 minutes, booking the next one and moving one', async () => {
    seed(bought('couple'));
    const { times } = await freeTimes('couple');
    expect(times.slice(0, 3)).toEqual(['08:00:00', '09:30:00', '11:00:00']);
    const book = (time) => asClient(request(app).post('/api/clients/book-remaining-session')).send({ package_id: PURCHASE, scheduled_date: DAY, scheduled_time: time });
    for (const time of times) {
      seed(bought('couple'));
      expect([time, (await book(time)).status]).toEqual([time, 200]); // eslint-disable-line no-await-in-loop
      const next = fake.rows('sessions').find((s) => s.id !== S1);
      expect(next.session_type).toBe('couple');
      expect((await freeTimes('individual')).times.filter((t) => Math.abs(minutes(t) - minutes(time)) < 60)).toEqual([]); // eslint-disable-line no-await-in-loop
      seed(bought('couple'));
      expect([time, (await move(S1, time)).status, session(S1).scheduled_time]).toEqual([time, 200, time]); // eslint-disable-line no-await-in-loop
    }
    const alone = (await freeTimes('individual')).times.find((t) => !times.includes(t));
    seed(bought('couple'));
    expect([(await book(alone)).status, (await move(S1, alone)).status]).toEqual([409, 409]); // a 50-minute start is not theirs
  });
});

describe('the staff edit and the fee for moving a no-show', () => {
  const FEE = { id: id(502), client_id: IDS.client, session_id: S1, amount: 300, status: 'success', payment_method: 'upi', notes: 'No-show reschedule fee', created_at: '2026-12-02T00:00:00Z' };
  const OWN = { id: id(501), client_id: IDS.client, session_id: S1, amount: 1500, status: 'success', payment_method: 'card', transaction_id: 'T1', razorpay_payment_id: 'pay_OWN1', created_at: '2026-12-01T00:00:00Z' };
  const payments = () => Object.fromEntries(fake.rows('payments').map((p) => [p.id, [p.payment_method, p.transaction_id]]));
  it.each([[[OWN, FEE]], [[FEE, OWN]]])('a payment’s method and number go to the session’s own payment', async (rows) => {
    seed({ sessions: [booked(S1, 'individual', '08:00:00')], payments: rows.map((r) => ({ ...r })) });
    const res = await asAdmin(request(app).put(`/api/admin/sessions/${S1}`)).send({ payment_method: 'cash', transaction_id: 'T2' });
    expect(res.status).toBe(200);
    expect(payments()).toEqual({ [OWN.id]: ['cash', 'T2'], [FEE.id]: ['upi', undefined] });
  });
  it('no payment of its own: 409, and nothing was saved', async () => {
    seed({ sessions: [booked(S1, 'individual', '08:00:00')], payments: [{ ...FEE }] });
    const res = await asAdmin(request(app).put(`/api/admin/sessions/${S1}`)).send({ transaction_id: 'T2' });
    expect(payments()).toEqual({ [FEE.id]: ['upi', undefined] });
    expect([res.status, res.body.code]).toEqual([409, 'NO_OWN_PAYMENT']);
  });
  it('a cancel gives back the session’s payment, never the fee', async () => {
    seed({ sessions: [booked(S1, 'individual', '08:00:00')], payments: [{ ...FEE, razorpay_payment_id: 'pay_FEE1' }, { ...OWN }] });
    expect((await asClient(request(app).put(`/api/clients/sessions/${S1}/cancel`)).send({})).status).toBe(200);
    expect(mockRzp.payments.refund).toHaveBeenCalledTimes(1);
    expect(mockRzp.payments.refund).toHaveBeenCalledWith('pay_OWN1', expect.objectContaining({ amount: 150000 }));
  });
});
