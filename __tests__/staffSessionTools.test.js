/**
 * Story 5.3, criteria 2, 7, 8, 10 and 11: Reschedule, Transfer, Book next, Undo and Edit by staff.
 *
 * A start before now (India time) is saved, still checked for a clash, and nobody hears of it: no
 * email, WhatsApp, calendar event or reminder, now or later. An old event goes without telling its
 * guests. A client is refused. Made-up people; nothing leaves the test.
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
const { fake, IDS, T2, post, put, settle, sent, calls, day } = staff;

const id = (n) => `0e2e0000-0000-4000-8000-0000000053${String(n).padStart(2, '0')}`;
const [S1, S2, PKG, BUY] = [id(1), id(2), id(3), id(4)];
const CONTACT = 'Amma 98470 12345';
const LINE = `Emergency Contact Number : ${CONTACT}`;
const session = (over = {}) => ({
  id: S1, client_id: IDS.client, psychologist_id: IDS.therapist, session_type: 'individual', status: 'booked', scheduled_date: day(5), scheduled_time: '10:00:00', price: 1500,
  google_calendar_event_id: 'evt_old', google_meet_link: 'https://meet.google.com/abc-old', reminder_sent: false, notified_at: '2026-12-01T00:00:00Z', created_at: '2026-12-01T00:00:00Z', emergency_contact: CONTACT, ...over,
});
const pack = (type = 'package_3', sessions = [session({ status: 'completed', scheduled_date: day(-7), package_id: PKG, package_group_id: BUY, package_session_number: 1, session_count: 3, session_type: 'package' })]) => ({
  packages: [{ id: PKG, psychologist_id: IDS.therapist, package_type: type, session_count: 3, price: 3000 }],
  client_packages: [{ id: BUY, client_id: IDS.client, package_id: PKG, status: 'active', remaining_sessions: 2, created_at: '2026-12-01T00:00:00Z' }],
  sessions,
});
const row = (sid = S1) => fake.rows('sessions').find((s) => s.id === sid);
const newest = () => fake.rows('sessions').at(-1);
const reschedule = (date, time, extra = {}) => put(`/api/admin/sessions/${S1}`, { scheduled_date: date, scheduled_time: time, status: 'rescheduled', ...extra });
const bookNext = (date, time, extra = {}) => post('/api/admin/bookings/book-package-next-session', { client_id: IDS.client, package_id: PKG, package_group_id: BUY, scheduled_date: date, scheduled_time: time, ...extra });
const removed = () => calls('deleteCalendarEvent').map(([event, , opts]) => [event, opts]);

beforeEach(() => staff.seed());
afterEach(settle);

describe('a past date', () => {
  it('reschedule to yesterday: saved, nobody is told, the old event goes quietly', async () => {
    staff.seed({ sessions: [session()] });
    const res = await reschedule(day(-1), '15:30');
    await settle();
    expect(res.status).toBe(200);
    expect(row()).toMatchObject({ status: 'rescheduled', scheduled_date: day(-1), scheduled_time: '15:30:00', reminder_sent: true, google_calendar_event_id: null, google_meet_link: null });
    expect(sent()).toEqual(['meet deleteCalendarEvent']);
    expect(removed()).toEqual([['evt_old', { quiet: true }]]);
  });

  it('Google refuses to delete: the session keeps the event\'s id', async () => {
    staff.seed({ sessions: [session()] });
    staff.answer('deleteCalendarEvent', () => ({ success: false, error: 'no answer' }));
    expect((await reschedule(day(-1), '15:30')).status).toBe(200);
    await settle();
    expect(row()).toMatchObject({ google_calendar_event_id: 'evt_old', reminder_sent: true });
  });

  it('a clash is still refused', async () => {
    staff.seed({ sessions: [session(), session({ id: S2, client_id: id(9), scheduled_date: day(-1), scheduled_time: '15:00:00' })] });
    const res = await reschedule(day(-1), '15:30');
    expect([res.status, row().scheduled_date]).toEqual([409, day(5)]);
    expect(sent()).toEqual([]);
  });

  it('back to a coming date: told and with an event again', async () => {
    staff.seed({ sessions: [session()] });
    await reschedule(day(-1), '15:30');
    await settle();
    global.__staffTold.calls.length = 0;
    expect((await reschedule(day(6), '12:00')).status).toBe(200);
    await settle();
    expect(row()).toMatchObject({ scheduled_date: day(6), reminder_sent: false, google_calendar_event_id: expect.stringMatching(/^evt_/) });
    expect(sent().some((n) => n.startsWith('email'))).toBe(true);
    expect(calls('generateSessionMeetLink')[0][0].description).toContain(LINE);
  });

  it('Book next yesterday: saved with its place, nobody is told; a clash is refused', async () => {
    staff.seed(pack());
    const res = await bookNext(day(-1), '15:30');
    await settle();
    expect(res.status).toBe(200);
    expect(newest()).toMatchObject({ scheduled_date: day(-1), package_session_number: 2, reminder_sent: true, google_meet_link: null, google_calendar_event_id: null, booked_by: 'staff' });
    expect(newest().notified_at).toBeTruthy();
    expect(sent()).toEqual([]);
    expect((await bookNext(day(-1), '15:45')).status).toBe(409);
  });

  it('transfer of a session that is over: moved, nobody is told', async () => {
    staff.seed({ sessions: [session({ scheduled_date: day(-1) })] });
    const res = await post(`/api/admin/sessions/${S1}/transfer`, { new_psychologist_id: T2, scheduled_date: day(-1), scheduled_time: '15:30' });
    await settle();
    expect([res.status, row().psychologist_id]).toEqual([200, T2]);
    expect(sent()).toEqual(['meet deleteCalendarEvent']);
    expect(removed()).toEqual([['evt_old', { quiet: true }]]);
    expect(row().reminder_sent).toBe(true);
  });

  it('a new booking with a past start: no messages, no event', async () => {
    const res = await post('/api/admin/bookings/manual', { client_id: IDS.client, psychologist_id: IDS.therapist, session_type: 'individual', scheduled_date: day(-1), scheduled_time: '11:00', amount: 1500, payment_received_date: day(-1), request_key: 'form-0123456789' });
    await settle();
    expect(res.status).toBe(201);
    expect(sent()).toEqual([]);
    expect(newest()).toMatchObject({ reminder_sent: true, notified_at: expect.any(String) });
  });

  it('a repair makes no event for a time that has passed', async () => {
    staff.seed({ sessions: [session({ scheduled_date: day(-1), google_calendar_event_id: null, google_meet_link: null })] });
    const out = await require('../services/sessionMeetRepairService').regenerateSessionMeet(S1);
    expect([out.success, sent()]).toEqual([false, []]);
  });

  it('a client is refused, with their own session and with a remaining one', async () => {
    staff.seed({ ...pack(), sessions: [session({ package_id: PKG, package_group_id: BUY, package_session_number: 1, session_count: 3, session_type: 'package' }), session({ id: S2, scheduled_date: day(6) })] });
    const answers = [
      await put(`/api/clients/sessions/${S2}/reschedule`, { new_date: day(-1), new_time: '15:00:00', psychologist_id: IDS.therapist }, 'client'),
      await post(`/api/clients/sessions/${S2}/switch-therapist`, { psychologist_id: T2, new_date: day(-1), new_time: '15:00:00' }, 'client'),
      await post('/api/clients/book-remaining-session', { package_id: BUY, scheduled_date: day(-1), scheduled_time: '15:00:00' }, 'client'),
      await put(`/api/admin/sessions/${S2}`, { scheduled_date: day(-1), scheduled_time: '16:00' }, 'client'),
    ];
    const gone = 'That time is no longer available for this session. Please pick another slot.';
    expect(answers.map((r) => [r.status, r.body.message])).toEqual([[400, 'New session date and time must be in the future'], [409, gone], [409, gone], [403, 'Insufficient permissions']]);
    expect(fake.rows('sessions').map((s) => s.scheduled_date)).toEqual([day(5), day(6)]);
  });

  it('a wish of a client whose time has passed is not approved', async () => {
    const request = { id: id(20), type: 'warning', related_type: 'session', related_id: S1, is_read: false, user_id: IDS.ops, title: 'Reschedule Request', message: `A client has requested to reschedule their session from ${day(5)} at 10:00:00 to ${day(-1)} at 4:30 PM. This requires admin approval as it is within 24 hours of the session.`, created_at: '2026-12-01T00:00:00Z' };
    staff.seed({ sessions: [session({ status: 'reschedule_requested' })], notifications: [request] });
    const res = await put(`/api/admin/reschedule-requests/${request.id}`, { action: 'approve' });
    expect([res.status, res.body.code]).toEqual([409, 'TIME_HAS_PASSED']);
    expect(row().scheduled_date).toBe(day(5));
  });
});

describe('the emergency contact stays in the event', () => {
  it('rescheduled', async () => {
    staff.seed({ sessions: [session()] });
    await reschedule(day(6), '12:00');
    await settle();
    const [[, data]] = calls('updateCalendarEvent');
    expect(JSON.stringify(data)).toContain(LINE);
  });
  it('another therapist, by edit and by transfer', async () => {
    staff.seed({ sessions: [session()] });
    await put(`/api/admin/sessions/${S1}`, { psychologist_id: T2 });
    await settle();
    staff.fake.table('sessions')[0].psychologist_id = T2;
    await post(`/api/admin/sessions/${S1}/transfer`, { new_psychologist_id: IDS.therapist, scheduled_date: day(6), scheduled_time: '15:30' });
    await settle();
    const made = calls('generateSessionMeetLink').map(([d]) => d.description);
    expect(made).toHaveLength(2);
    made.forEach((d) => expect(d).toContain(LINE));
  });
  it('repaired', async () => {
    staff.seed({ sessions: [session({ google_calendar_event_id: null, google_meet_link: null })] });
    await require('../services/sessionMeetRepairService').regenerateSessionMeet(S1);
    expect(calls('generateSessionMeetLink')[0][0].description).toContain(LINE);
  });
  it('Finance saves an edit: the answer leaves it out, the session keeps it', async () => {
    const path = `/api/finance/sessions/${S1}`;
    staff.seed({ sessions: [session()] });
    const res = await put(path, { price: 1600 }, 'finance');
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toMatch(/emergency_contact|98470 12345/);
    expect(row().emergency_contact).toBe(CONTACT);
  });
  it('put back after a cancellation', async () => {
    staff.seed({
      sessions: [session({ status: 'on_hold', google_calendar_event_id: null, google_meet_link: null })],
      audit_logs: [{ id: id(30), action: 'RECORD_CHANGED', user_id: IDS.ops, resource: 'session', resource_id: S1, timestamp: new Date().toISOString(), details: { field: 'status', from: 'booked', to: 'on_hold', undoable: true, via: 'cancel-only' } }],
    });
    const res = await post(`/api/admin/sessions/${S1}/revert`, { field: 'status', to: 'booked' });
    expect(res.status).toBe(200);
    expect(calls('generateSessionMeetLink')[0][0].description).toContain(LINE);
  });
  it('put back after its time has passed: no event, nobody invited', async () => {
    staff.seed({
      sessions: [session({ status: 'on_hold', scheduled_date: day(-1), google_calendar_event_id: null, google_meet_link: null })],
      audit_logs: [{ id: id(30), action: 'RECORD_CHANGED', user_id: IDS.ops, resource: 'session', resource_id: S1, timestamp: new Date().toISOString(), details: { field: 'status', from: 'booked', to: 'on_hold', undoable: true, via: 'cancel-only' } }],
    });
    expect((await post(`/api/admin/sessions/${S1}/revert`, { field: 'status', to: 'booked' })).status).toBe(200);
    await settle();
    expect([row().status, sent()]).toEqual(['booked', []]);
  });
  it('a website booking: the contact the client gave', async () => {
    const { emergencyContactFor } = require('../utils/emergencyContact');
    const client = { emergency_contact: '98470 54321' };
    expect(emergencyContactFor({ booked_by: 'website' }, client)).toBe('98470 54321');
    expect(emergencyContactFor({ booked_by: 'staff' }, client)).toBeNull();
    expect(emergencyContactFor({ booked_by: null }, client)).toBeNull();
  });
});

describe('Book next with a picked length', () => {
  const eventMinutes = () => { const [d] = calls('generateSessionMeetLink')[0]; const m = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5)); return m(d.endTime) - m(d.startTime); };

  it('80 minutes: in the clash check, the event, the email and later; price and rate as before', async () => {
    const next = session({ id: S2, client_id: id(9), scheduled_date: day(8), scheduled_time: '12:10:00' });
    staff.seed({ ...pack(), sessions: [...pack().sessions, next] });
    expect((await bookNext(day(8), '11:00', { duration_minutes: 80 })).status).toBe(409); // 11:00 to 12:20
    fake.table('sessions').pop();
    expect((await bookNext(day(8), '11:00', { duration_minutes: 80 })).status).toBe(200);
    await settle();
    expect(newest()).toMatchObject({ duration_minutes: 80, price: 0, session_type: 'package' });
    expect(eventMinutes()).toBe(80);
    expect(calls('sendSessionConfirmation')[0][0]).toMatchObject({ durationMinutes: 80 });
    // Another booking beside it, a move and a repair still count 80.
    const { minutesOf } = require('../utils/bookingGuard');
    expect(await minutesOf(newest())).toBe(80);
    fake.table('sessions').push(next);
    const sid = fake.rows('sessions').at(-2).id;
    expect((await put(`/api/admin/sessions/${sid}`, { scheduled_time: '10:55', status: 'rescheduled' })).status).toBe(409);
  });

  it.each([[undefined, 50], [14, 50], [241, 50], ['abc', 50], [60.5, 50], [15, 15], [240, 240]])('%p picked: %p minutes', async (picked, minutes) => {
    staff.seed(pack());
    expect((await bookNext(day(8), '11:00', { duration_minutes: picked })).status).toBe(200);
    await settle();
    expect(eventMinutes()).toBe(minutes);
    expect(newest().duration_minutes ?? null).toBe(minutes === 50 ? null : minutes);
  });
});

describe('where a booking came from', () => {
  const { bookedByOf } = require('../utils/bookedBy');
  const pay = (notes, over = {}) => ({ id: 'p', session_id: 's', razorpay_params: { notes }, ...over });
  it.each([
    ['stored', { booked_by: 'staff', source: 'website' }, null, 'staff'],
    ['an old record', { source: 'admin_manual' }, null, 'record'],
    ['the client\'s own call', { source: 'website' }, null, 'website'],
    ['an old staff booking', { id: 's' }, pay({ admin_created: true }), 'staff'],
    ['an old online payment', { id: 's' }, pay({}, { razorpay_order_id: 'o' }), 'website'],
    ['another session of an online package', { id: 't' }, pay({}, { razorpay_order_id: 'o' }), null],
    ['the first session of an old package record', { id: 's' }, pay({ record_only: true, admin_created: true }), 'record'],
    ['another session on that payment', { id: 't' }, pay({ record_only: true, admin_created: true }), null],
    ['nothing known', { id: 's' }, null, null],
    ['a payment that says nothing', { id: 's' }, pay(undefined), null],
  ])('%s', (_, s, p, expected) => expect(bookedByOf(s, p)).toBe(expected));

  it('in a package of three records and three bookings only the records say so', async () => {
    staff.seed({ sessions: [1, 2, 3, 4, 5, 6].map((n) => session({ id: id(40 + n), package_group_id: BUY, booked_by: n < 4 ? 'record' : 'staff', source: n < 4 ? 'admin_manual' : null, scheduled_date: day(n) })) });
    const list = (await staff.get('/api/admin/sessions/all')).body.data.sessions;
    expect(list.filter((s) => s.booked_by === 'record').map((s) => s.id).sort()).toEqual([41, 42, 43].map(id));
    expect(list.filter((s) => s.booked_by === 'staff')).toHaveLength(3);
  });

  it('an old row: null in the list and in the single session, not a guess', async () => {
    staff.seed({ sessions: [session({ emergency_contact: null })] });
    expect((await staff.get('/api/admin/sessions/all')).body.data.sessions[0].booked_by).toBeNull();
    expect((await staff.get(`/api/admin/sessions/${S1}`)).body.data.session.booked_by).toBeNull();
  });
});
