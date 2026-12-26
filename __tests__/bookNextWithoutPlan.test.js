/**
 * Story 5.3, follow-up: Book next for a package that staff sold without a plan (a size the therapist
 * does not offer), from the session's id. And: a record of a coming session is not over yet; a payment
 * without a type; the clash check for a past date. The races are proved on Postgres
 * (deploy/local-aws/dailyToolsProof.js). Made-up people; nothing leaves the test.
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
jest.mock('razorpay', () => jest.fn(() => ({ orders: { create: jest.fn() }, payments: { fetch: jest.fn() } })));
jest.mock('../utils/emailService', () => require('./support/staffApp.cjs').told('email'));
jest.mock('../utils/whatsapp', () => require('./support/staffApp.cjs').told('whatsapp'));
jest.mock('../utils/meetLinkService', () => require('./support/staffApp.cjs').told('meet'));
jest.mock('../services/sessionReminderService', () => require('./support/staffApp.cjs').told('reminder'));
jest.mock('../utils/auditLogger', () => ({ logAction: jest.fn(async () => {}), logRequest: jest.fn(async () => {}) }));

const staff = require('./support/staffApp.cjs');
staff.start(require);
const { fake, IDS, T2, post, get, settle, sent, calls, day } = staff;

const id = (n) => `0e2e0000-0000-4000-8000-0000000079${String(n).padStart(2, '0')}`;
const URL = '/api/admin/bookings/book-package-next-session';
const next = (session_id, date, time = '11:00', more = {}) => post(URL, { session_id, scheduled_date: date, scheduled_time: time, ...more });
const sell = async (type, date, more = {}) => (await post('/api/admin/bookings/manual', {
  client_id: IDS.client, psychologist_id: IDS.therapist, session_type: type, scheduled_date: date, scheduled_time: '11:00', amount: 7000, payment_received_date: day(-1), payment_method: 'upi', ...more,
})).body.data.id;
const row = (sid) => fake.rows('sessions').find((s) => s.id === sid);
const newest = () => fake.rows('sessions').at(-1);
const old = (n, more = {}) => ({ id: id(n), client_id: IDS.client, psychologist_id: IDS.therapist, package_id: null, session_type: 'package', session_count: 3, status: 'completed', scheduled_date: day(-30 + n), scheduled_time: '10:00:00', price: n === 1 ? 3000 : 0, created_at: `2026-11-0${n}T00:00:00Z`, ...more });
const list = async () => (await get('/api/admin/bookings/packages-with-remaining')).body.data.packages;

beforeEach(() => staff.seed());
afterEach(settle);

describe('Book next with the session\'s id', () => {
  it('a package of 7 without a plan: the first session gets its group, the second is booked, and everybody is told', async () => {
    const first = await sell('package_7', day(5));
    await settle();
    expect(row(first)).toMatchObject({ package_id: null, session_count: 7, package_session_number: 1 });
    expect(row(first).package_group_id ?? null).toBeNull();
    global.__staffTold.calls.length = 0;
    const res = await next(first, day(8), '11:00', { client_id: id(99), psychologist_id: T2, session_type: 'couple', session_count: 40, price: 9 });
    await settle();
    expect(res.status).toBe(200);
    expect(res.body.data.packageInfo).toEqual({ totalSessions: 7, completedSessions: 0, remainingSessions: 5 });
    expect(row(first)).toMatchObject({ package_group_id: first, package_session_number: 1, price: 7000 });
    expect(newest()).toMatchObject({ client_id: IDS.client, psychologist_id: IDS.therapist, package_id: null, session_type: 'package', session_count: 7, package_group_id: first, package_session_number: 2, price: 0, status: 'booked', booked_by: 'staff' });
    expect([calls('generateSessionMeetLink').length, calls('sendSessionConfirmation').length, calls('sendBookingConfirmation').length, calls('sendSessionNotificationPsychologist').length]).toEqual([1, 1, 1, 1]);
    // From the second one as well: the third.
    expect((await next(newest().id, day(9))).status).toBe(200);
    expect(newest()).toMatchObject({ package_group_id: first, package_session_number: 3 });
  });

  it('a couple\'s package stays one: 80 minutes in the clash check and the event', async () => {
    const first = await sell('couple_package_5', day(5));
    fake.table('sessions').push(old(9, { client_id: id(98), session_count: 1, session_type: 'individual', status: 'booked', scheduled_date: day(8), scheduled_time: '12:10:00' }));
    global.__staffTold.calls.length = 0;
    expect((await next(first, day(8))).body.code).toBe('SLOT_TAKEN');
    expect(row(first).package_group_id ?? null).toBeNull();
    expect((await next(first, day(9))).status).toBe(200);
    await settle();
    expect(newest()).toMatchObject({ session_type: 'couple', session_count: 5, package_session_number: 2 });
    const [event] = calls('generateSessionMeetLink').at(-1);
    expect([event.startTime, event.endTime].map((t) => String(t).slice(0, 5))).toEqual(['11:00', '12:20']);
  });

  it('two at the same moment: one group, places 2 and 3', async () => {
    const first = await sell('package_7', day(5));
    const both = await Promise.all([next(first, day(8)), next(first, day(9))]);
    expect(both.map((r) => r.status)).toEqual([200, 200]);
    expect(new Set(fake.rows('sessions').map((s) => s.package_group_id))).toEqual(new Set([first]));
    expect(fake.rows('sessions').map((s) => s.package_session_number).sort()).toEqual([1, 2, 3]);
  });

  it('another program took the place after the read: read again, and the next place is given', async () => {
    fake.table('sessions').push(old(1, { package_group_id: id(1), package_session_number: 1 }));
    let n = 0;
    const { supabaseAdmin } = require('../config/supabase');
    const rpc = supabaseAdmin.rpc;
    const spy = jest.spyOn(supabaseAdmin, 'rpc').mockImplementation((fn, args) => {
      if (fn === 'claim_next_session' && n++ === 0) fake.table('sessions').push(old(2, { package_group_id: id(1), package_session_number: 2 }));
      return rpc(fn, args);
    });
    expect((await next(id(1), day(8))).status).toBe(200);
    expect(n).toBe(2);
    expect(newest().package_session_number).toBe(3);
    spy.mockRestore();
  });

  it('full: refused as with a plan', async () => {
    fake.table('sessions').push(...[1, 2, 3].map((n) => old(n, { package_group_id: id(1), package_session_number: n })));
    const res = await next(id(2), day(8));
    expect([res.status, res.body.message || res.body.error]).toEqual([400, 'No remaining sessions in this package']);
    expect(fake.rows('sessions')).toHaveLength(3);
  });

  it('an old group without numbers: they get theirs by date, a place given back is used again', async () => {
    fake.table('sessions').push(
      old(1, { package_group_id: id(1), session_count: 5 }), old(2, { package_group_id: id(1), session_count: null }),
      old(3, { package_group_id: id(1), status: 'cancelled' }), old(4, { package_group_id: id(1), package_session_number: 1 }));
    expect((await next(id(3), day(8))).status).toBe(200);
    expect([1, 2, 3, 4].map((n) => row(id(n)).package_session_number ?? null)).toEqual([2, 3, null, 1]);
    expect(newest()).toMatchObject({ package_session_number: 4, session_count: 5 });
  });

  it('a cancelled session whose refund is open keeps its place', async () => {
    fake.table('sessions').push(old(1, { package_group_id: id(1), package_session_number: 1 }), old(2, { package_group_id: id(1), package_session_number: 2, status: 'cancelled' }), old(3, { package_group_id: id(1), package_session_number: 3 }));
    fake.table('refund_requests').push({ id: id(60), session_id: id(2), status: 'pending' });
    expect((await next(id(1), day(8))).status).toBe(400);
    fake.table('refund_requests')[0].status = 'rejected';
    expect((await next(id(1), day(8))).status).toBe(200);
    expect(newest().package_session_number).toBe(2);
  });

  it.each([['on the session', { payment_id: id(70) }, null], ['only on the payment', {}, id(1)]])('all of the money went back (%s): refused, and nothing is written', async (_n, more, sessionId) => {
    fake.table('sessions').push(old(1, more));
    fake.table('payments').push({ id: id(70), client_id: IDS.client, amount: 3000, status: 'refunded', session_id: sessionId });
    expect((await next(id(1), day(8))).body.code).toBe('PACKAGE_REFUNDED');
    expect(row(id(1)).package_group_id ?? null).toBeNull();
  });

  it('a second purchase of the same size stays apart, in Book next and in both lists', async () => {
    const [a, b] = [await sell('package_7', day(5)), await sell('package_7', day(6))];
    expect((await list()).map((l) => l.maybe_split)).toEqual([true, true]);
    await next(a, day(8), '11:00', { separate_package: true });
    await next(b, day(9));
    await next(a, day(10));
    const of = (g) => fake.rows('sessions').filter((s) => s.package_group_id === g).map((s) => s.package_session_number);
    expect([of(a), of(b)]).toEqual([[1, 2, 3], [1, 2]]);
    const lines = await list();
    expect(lines.map((l) => [l.package_group_id, l.package.remaining_sessions, l.package.can_book_next, l.package_id]).sort()).toEqual([[a, 4, true, null], [b, 5, true, null]].sort());
    for (const l of lines) expect((await next(l.session_id, day(20 + lines.indexOf(l)))).status).toBe(200);
    expect([of(a), of(b)].map((x) => x.length)).toEqual([4, 3]);
  });

  it('a session with a plan is booked its own way', async () => {
    fake.table('packages').push({ id: id(80), psychologist_id: IDS.therapist, package_type: 'package_3', session_count: 3 });
    fake.table('client_packages').push({ id: id(81), client_id: IDS.client, package_id: id(80), session_count: 3, remaining_sessions: 2, status: 'active', created_at: '2026-11-01', package: { id: id(80), package_type: 'package_3', session_count: 3, psychologist_id: IDS.therapist } });
    fake.table('sessions').push(old(1, { package_id: id(80), package_group_id: id(81), package_session_number: 1 }));
    expect((await next(id(1), day(8))).status).toBe(200);
    expect(newest()).toMatchObject({ package_id: id(80), package_group_id: id(81), package_session_number: 2 });
    expect(fake.rows('client_packages')[0].remaining_sessions).toBe(1);
  });

  it('refused: no such session, a single one, one of a plan bought on the site, and nothing named', async () => {
    fake.table('sessions').push(old(1, { session_count: 1 }), old(2, { package_group_id: id(82), session_type: 'Individual Session' }));
    fake.table('client_packages').push({ id: id(82), client_id: IDS.client, plan_id: id(83), session_count: 3 });
    expect((await next('x', day(8))).status).toBe(404);
    expect((await next(id(50), day(8))).status).toBe(404);
    expect((await next(id(1), day(8))).body.code).toBe('NOT_A_PACKAGE');
    expect((await next(id(2), day(8))).body.code).toBe('NOT_A_PACKAGE');
    expect((await post(URL, { scheduled_date: day(8), scheduled_time: '11:00' })).status).toBe(400);
    expect(await list()).toEqual([]);
  });

  it('the length of the next one is on the session, and empty when none is left', async () => {
    const { nextMinutesFor } = require('../services/packageService');
    const three = [1, 2].map((n) => old(n, { package_group_id: id(1), package_session_number: n, session_type: 'couple' }));
    fake.table('sessions').push(...three);
    expect(await nextMinutesFor(row(id(1)))).toBe(80);
    fake.table('sessions').push(old(3, { package_group_id: id(1), package_session_number: 3 }));
    expect(await nextMinutesFor(row(id(1)))).toBeNull();
    expect(await nextMinutesFor(old(4, { session_count: 1 }))).toBeNull();
  });
});

describe('sessions in no group that may be one package', () => {
  const audit = () => require('../utils/auditLogger').logRequest.mock.calls.filter(([, action]) => action === 'PACKAGE_CONFIRMED_SEPARATE');
  beforeEach(() => require('../utils/auditLogger').logRequest.mockClear());
  const flags = async () => [
    Object.fromEntries((await list()).map((l) => [l.session_id, l.maybe_split])),
    Object.fromEntries((await get(`/api/admin/clients/${IDS.client}/summary`)).body.data.packages.map((p) => [p.sessionId, p.maybeSplit])),
  ];

  it('two pieces: nothing is booked, the other one is named, and both lists say so', async () => {
    fake.table('sessions').push(old(1), old(2, { status: 'cancelled' }));
    for (const more of [{}, { separate_package: 'true' }]) {
      const res = await next(id(1), day(8), '11:00', more);
      expect([res.status, res.body.code]).toEqual([409, 'PACKAGE_MAYBE_SPLIT']);
      expect(res.body.message).toMatch(/check what the client bought/);
      expect(res.body.other_sessions).toEqual([{ session_id: id(2), scheduled_date: day(-28), scheduled_time: '10:00:00', status: 'cancelled' }]);
    }
    expect(fake.rows('sessions').map((s) => s.package_group_id ?? null)).toEqual([null, null]);
    expect(await flags()).toEqual([{ [id(1)]: true, [id(2)]: true }, { [id(1)]: true, [id(2)]: true }]);
    expect(audit()).toEqual([]);
  });

  it('staff say once that it is a package of its own: booked, noted with who, and neither asks again', async () => {
    fake.table('sessions').push(old(1), old(2));
    expect((await next(id(1), day(8), '11:00', { separate_package: true })).status).toBe(200);
    expect(row(id(1)).package_group_id).toBe(id(1));
    expect(audit()).toHaveLength(1);
    expect(audit()[0][0].user.id).toBe(IDS.ops);
    expect(audit()[0].slice(1)).toEqual(['PACKAGE_CONFIRMED_SEPARATE', 'session', id(1), { other_sessions: [id(2)], booked: newest().id }]);
    expect((await next(id(1), day(9))).status).toBe(200);
    expect((await next(id(2), day(10))).status).toBe(200);
    expect(audit()).toHaveLength(1);
    expect((await flags())[0]).toEqual(expect.not.objectContaining({ [id(2)]: true }));
  });

  it('three pieces: the two that are left still ask', async () => {
    fake.table('sessions').push(old(1), old(2), old(3));
    expect((await next(id(1), day(8), '11:00', { separate_package: true })).status).toBe(200);
    const res = await next(id(2), day(9));
    expect([res.body.code, res.body.other_sessions.map((s) => s.session_id)]).toEqual(['PACKAGE_MAYBE_SPLIT', [id(3)]]);
  });

  it.each([
    ['size', { session_count: 4 }], ['therapist', { psychologist_id: T2 }], ['client', { client_id: id(98) }], ['kind', { session_type: 'couple' }],
    ['group', { package_group_id: id(2) }], ['plan', { package_id: id(80) }], ['length: a single session', { session_count: 1 }],
  ])('another %s is no piece of it', async (_, more) => {
    fake.table('sessions').push(old(1), old(2, more));
    expect((await next(id(1), day(8))).status).toBe(200);
    expect(audit()).toEqual([]);
  });
});

describe('the client books a place that staff gave back, in a package booked all at once without a plan', () => {
  const again = (date, time = '15:00', more = {}, as = 'client') => post('/api/clients/book-remaining-session', { package_id: id(1), scheduled_date: date, scheduled_time: time, ...more }, as);
  const packages = async () => (await get('/api/clients/packages', undefined, 'client')).body.data.clientPackages;
  const seedPack = (more = {}, sessions = {}) => {
    const hours = ['11:00 AM', '12:00 PM', '1:00 PM', '2:00 PM', '3:00 PM', '4:00 PM', '5:00 PM'];
    fake.table('availability').push(...[IDS.therapist, T2].flatMap((t, i) => [0, 6, 7].map((d) => ({ id: id(30 + i * 10 + d), psychologist_id: t, date: day(d), time_slots: hours, is_available: true }))));
    fake.table('client_packages').push({ id: id(1), client_id: IDS.client, psychologist_id: IDS.therapist, package_id: null, package_type: 'package_3', session_count: 3, total_sessions: 3, remaining_sessions: 0, status: 'active', created_at: '2026-11-01', package: null, ...more });
    fake.table('sessions').push(...[1, 2, 3].map((n) => old(n, { package_group_id: id(1), package_session_number: n, created_at: '2026-11-01', ...(n === 2 ? { status: 'cancelled' } : {}), ...sessions })));
  };

  it('free, in its group, with the number that was free, and the account shows none left', async () => {
    seedPack();
    expect((await packages())[0]).toMatchObject({ remaining_sessions_for_booking: 1, next_session_number: 2, completed_sessions: 2, session_minutes: 50 });
    const res = await again(day(6), '15:00', { psychologist_id: T2 });
    await settle();
    expect([res.status, res.body.data?.packageInfo]).toEqual([200, { totalSessions: 3, completedSessions: 2, remainingSessions: 0 }]);
    expect(newest()).toMatchObject({ client_id: IDS.client, psychologist_id: IDS.therapist, package_id: null, session_type: 'package', session_count: 3, package_group_id: id(1), package_session_number: 2, price: 0, status: 'booked' });
    expect((await packages())[0].remaining_sessions_for_booking).toBe(0);
    // Also at a time that is taken: that no session is left is said first.
    expect([(await again(day(7))).status, (await again(day(6))).status]).toEqual([400, 400]);
  });

  it('a couple\'s stays one, and with the therapist staff moved it to', async () => {
    seedPack({}, { session_type: 'couple', psychologist_id: T2 });
    expect((await packages())[0]).toMatchObject({ session_minutes: 80, psychologist: { id: T2 } });
    expect((await again(day(6), '11:00')).status).toBe(200);
    expect(newest()).toMatchObject({ session_type: 'couple', psychologist_id: T2 });
  });

  it('two at once for the last place: one is booked', async () => {
    seedPack();
    const both = await Promise.all([again(day(6)), again(day(7))]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 400]);
    expect(fake.rows('sessions')).toHaveLength(4);
  });

  it('a therapist who is switched off takes no new session', async () => {
    seedPack();
    Object.assign(fake.table('psychologists').find((p) => p.id === IDS.therapist), { is_active: false, active: false });
    const res = await again(day(6));
    expect([res.status, res.body.code]).toEqual([409, 'THERAPIST_NO_LONGER_AVAILABLE']);
    expect(fake.rows('sessions')).toHaveLength(3);
  });

  it('another client\'s package: not found, and nothing is written', async () => {
    seedPack({ client_id: id(98) }, { client_id: id(98) });
    expect((await again(day(6))).status).toBe(404);
    expect(fake.rows('sessions')).toHaveLength(3);
  });

  it('its money went back, a start within the time clients may not book, no session left to go by: each is refused in words', async () => {
    seedPack();
    expect((await again(day(0), '00:10')).status).toBe(409);
    fake.table('payments').push({ id: id(70), client_id: IDS.client, amount: 3000, status: 'refunded', session_id: id(1) });
    expect((await again(day(6))).body.code).toBe('PACKAGE_REFUNDED');
    expect(fake.rows('sessions')).toHaveLength(3);
    fake.table('sessions').length = 0;
    const none = await again(day(6));
    expect([none.status, none.body.code, none.body.message]).toEqual([409, 'PACKAGE_NEEDS_TEAM', 'Please contact our team to book the next session of this package.']);
  });
});

describe('a past date', () => {
  it('is saved in silence, and a taken time is refused before anything is written', async () => {
    fake.table('sessions').push(old(1), old(5, { client_id: id(98), session_count: 1, status: 'completed', scheduled_date: day(-2), scheduled_time: '11:00:00' }), old(6, { client_id: id(98), session_count: 1, status: 'booked', scheduled_date: day(-3), scheduled_time: '11:30:00' }));
    const taken = await next(id(1), day(-3));
    // By the first check, which names what is there; the one at the write only says that it was just booked.
    expect([taken.body.code, taken.body.message]).toEqual(['SLOT_TAKEN', expect.not.stringMatching(/just booked/)]);
    global.__staffTold.calls.length = 0;
    expect((await next(id(1), day(-4))).status).toBe(200);
    await settle();
    expect(newest()).toMatchObject({ package_session_number: 2, reminder_sent: true, google_meet_link: null });
    expect(sent()).toEqual([]);
  });
});

describe('a past date, checked again at the write', () => {
  const at = () => ({ client_id: IDS.client, psychologist_id: IDS.therapist, session_type: 'individual', status: 'booked', scheduled_date: day(-3), scheduled_time: '11:00' });
  beforeEach(() => fake.table('sessions').push(old(6, { client_id: id(98), session_count: 1, status: 'booked', scheduled_date: day(-3), scheduled_time: '11:30:00' })));
  it('Book next and the other single writes', async () => {
    const out = await require('../services/sessionCreationService').insertSessionRow(at(), { bookedBy: 'staff' });
    expect([out.data, out.error.conflicts.length]).toEqual([null, 1]);
  });
  it('the booking forms of staff', async () => {
    const out = await require('../services/staffBookings').book({ user: { id: id(97) } }, { kind: 'manual', payment: { id: id(70), amount: 1500 }, sessions: [{ id: id(7), ...at() }] });
    expect([out.ok, out.conflicts.length]).toEqual([false, 1]);
    expect(fake.rows('payments')).toEqual([]);
  });
});

describe('a single record', () => {
  const record = (status, date, time = '11:00') => post('/api/admin/bookings/record-only', { client_id: IDS.client, psychologist_id: IDS.therapist, session_type: 'individual', scheduled_date: date, scheduled_time: time, status, amount: 1500, payment_received_date: day(-1), payment_method: 'cash', meet_link: 'https://meet.example.com/a' });
  it.each(['completed', 'Completed', 'no_show', 'noshow', 'no-show', 'No Show'])('of a coming day is not %s yet', async (status) => {
    const res = await record(status, day(3));
    expect([res.status, res.body.message]).toEqual([400, 'This session has not happened yet. Choose Booked, or pick the day it took place.']);
    expect([fake.rows('sessions'), fake.rows('payments')]).toEqual([[], []]);
  });
  it('that took place is taken', async () => { expect((await record('completed', day(-3))).status).toBe(201); });
  it('of a coming day as Booked: kept with its link, nobody is told now, and its time is taken', async () => {
    expect((await record('booked', day(3))).status).toBe(201);
    await settle();
    expect(newest()).toMatchObject({ status: 'booked', google_meet_link: 'https://meet.example.com/a', booked_by: 'record' });
    expect(newest().reminder_sent ?? false).toBe(false);
    expect(sent()).toEqual([]);
    expect((await record('booked', day(3), '11:30')).status).toBe(409);
    // The free times offered to clients are worked out from the same busy times.
    const { readBusy, overlapsIn } = require('../utils/sessionSlots');
    expect(overlapsIn(await readBusy(IDS.therapist, day(2), day(4)), { date: day(3), time: '11:30', minutes: 50 })).toHaveLength(1);
  });
});

describe('a payment without a type', () => {
  const { typeOfPaidSession } = require('../services/sessionCreationService');
  it.each([
    [null, 'Individual Session'], [{ package_type: 'individual', session_count: 1 }, 'Individual Session'], [{ package_type: 'package_3', session_count: 3 }, 'Package Session'],
    [{ package_type: 'couple', session_count: 1 }, 'couple'], [{ package_type: 'couple_package_3', session_count: 3 }, 'couple'], ['gone', 'Package Session'],
  ])('%j: %s', async (plan, type) => {
    if (plan && plan !== 'gone') fake.table('packages').push({ id: id(80), ...plan });
    expect(await typeOfPaidSession(plan ? id(80) : null)).toBe(type);
  });
  it('a one-session plan pays the therapist the rate, not the whole price', () => {
    const { computeSessionDoctorWallet } = require('../utils/sessionCommission');
    const rates = { doctor_commission_first_session: 300, doctor_commission_followup: 300 };
    const of = (session_type) => computeSessionDoctorWallet({ session_type, package_id: id(80), session_count: 1, price: 1500 }, rates, null, { isFirstSession: true });
    expect([of('Individual Session'), of('Package Session')]).toEqual([300, 0]); // a package's rate is not entered: its payout waits
  });
});
