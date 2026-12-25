/**
 * Story 5.3, criteria 2, 9 and 12: the four staff booking calls, each form once.
 *
 * The same form sent twice, at the same moment or after a lost answer, makes one booking and one set
 * of messages, and both answers show it. A refusal keeps the form's key free. A try that failed, or a
 * program that stopped, leaves nothing half done. The races themselves are proved on Postgres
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
const { fake, IDS, post, settle, sent, calls, day } = staff;
const { finishLostWork } = require('../services/staffBookings');

const KEY = 'form-0123456789';
const DATES = [day(10), day(17), day(24)];
const FORMS = {
  manual: {
    url: '/api/admin/bookings/manual', status: 201, sessions: 1, messages: true,
    body: { client_id: IDS.client, psychologist_id: IDS.therapist, session_type: 'individual', scheduled_date: DATES[0], scheduled_time: '11:00', amount: 1500, payment_received_date: day(-1), payment_method: 'upi' },
    idOf: (b) => b.data.id,
  },
  'manual-package': {
    url: '/api/admin/bookings/manual-package', status: 200, sessions: 3, messages: true,
    body: { client_id: IDS.client, psychologist_id: IDS.therapist, session_type: 'package_3', schedules: DATES.map((date) => ({ date, time: '11:00' })), amount: 3000, payment_received_date: day(-1), payment_method: 'cash' },
    idOf: (b) => b.data.package_group_id,
  },
  'record-only': {
    url: '/api/admin/bookings/record-only', status: 201, sessions: 1, messages: false,
    body: { client_id: IDS.client, psychologist_id: IDS.therapist, session_type: 'individual', scheduled_date: day(-10), scheduled_time: '11:00', status: 'completed', amount: 1500, payment_received_date: day(-11), payment_method: 'cash' },
    idOf: (b) => b.data.id,
  },
  'record-only-package': {
    url: '/api/admin/bookings/record-only-package', status: 200, sessions: 3, messages: false,
    body: { client_id: IDS.client, psychologist_id: IDS.therapist, session_type: 'package', total_sessions: 3, total_amount: 3000, payment_received_date: day(-30), payment_method: 'cash', records: [-30, -20, -10].map((n) => ({ scheduled_date: day(n), scheduled_time: '10:00', status: 'completed' })) },
    idOf: (b) => b.data.package_group_id,
  },
};
const each = Object.keys(FORMS);
const send = (name, extra = {}) => post(FORMS[name].url, { ...FORMS[name].body, request_key: KEY, ...extra });
const kept = () => ['sessions', 'payments', 'client_packages', 'manual_booking_requests'].map((t) => fake.rows(t).length);
const count = (name) => calls(name).length;
/** One set of messages for each session, or none for a record. */
const expectOneSet = (name) => {
  const n = FORMS[name].messages ? FORMS[name].sessions : 0;
  calls('generateSessionMeetLink').forEach(([d]) => expect(d.eventId).toMatch(/^koott[0-9a-f]{40}$/)); // the session's own: a repeat finds the first
  expect([count('generateSessionMeetLink'), count('sendSessionConfirmation'), count('sendBookingConfirmation'), count('sendSessionNotificationPsychologist')]).toEqual([n, n, n, n]);
  if (!n) expect(sent()).toEqual([]);
  // Each names its session and therapist, so that the module sends one of each kind for it (story 7.1).
  const about = fake.rows('sessions').slice(0, n).map((s) => ({ session: s.id, therapist: s.psychologist_id }));
  ['sendBookingConfirmation', 'sendSessionNotificationPsychologist'].forEach((w) => expect(calls(w).map(([, details]) => details.event)).toEqual(expect.arrayContaining(about)));
};

beforeEach(() => staff.seed());
afterEach(settle);

describe.each(each)('%s', (name) => {
  const { status, sessions, idOf } = FORMS[name];
  const purchases = sessions > 1 ? 1 : 0;

  it('sent again after a lost answer: the first result, and nothing twice', async () => {
    const first = await send(name);
    expect([first.status, first.body.message]).toEqual([status, expect.any(String)]);
    await settle();
    const again = await send(name);
    await settle();
    expect(again.status).toBe(status);
    expect(again.body.duplicate_submission).toBe(true);
    expect(idOf(again.body)).toBe(idOf(first.body));
    expect(kept()).toEqual([sessions, 1, purchases, 1]);
    expectOneSet(name);
  });

  it('sent twice at the same moment: one booking, both answers show it', async () => {
    const [a, b] = await Promise.all([send(name), send(name)]);
    await settle();
    expect([a.status, b.status]).toEqual([status, status]);
    expect(idOf(a.body)).toBe(idOf(b.body));
    expect([a, b].filter((r) => r.body.duplicate_submission)).toHaveLength(1);
    expect(kept()).toEqual([sessions, 1, purchases, 1]);
    expectOneSet(name);
  });

  it('a refused form keeps its key: corrected, it books', async () => {
    expect((await send(name, { client_id: '0e2e0000-0000-4000-8000-00000000dead' })).status).toBe(404);
    expect(kept()).toEqual([0, 0, 0, 0]);
    const good = await send(name);
    expect(good.status).toBe(status);
    expect(good.body.duplicate_submission).toBeUndefined();
  });

  it.each(['payments', 'sessions'])('a failed write of %s leaves nothing, and the form can be sent again', async (table) => {
    fake.failNext(table, 'insert', { code: 'XX000', message: 'no answer' });
    expect((await send(name)).status).toBe(500);
    expect(kept()).toEqual([0, 0, 0, 0]);
    expect(sent()).toEqual([]);
    expect((await send(name)).status).toBe(status);
    await settle();
    expectOneSet(name);
  });

  it('a bad key is refused, and a form of another kind cannot use this one', async () => {
    expect((await send(name, { request_key: 'short' })).body).toMatchObject({ code: 'REQUEST_KEY_INVALID' });
    expect((await send(name)).status).toBe(status);
    const other = each.find((n) => n !== name);
    const res = await send(other);
    expect([res.status, res.body.code]).toEqual([409, 'REQUEST_ALREADY_USED']);
  });

  it('no key: books, unguarded', async () => {
    expect((await send(name, { request_key: undefined })).status).toBe(status);
    expect(fake.rows('manual_booking_requests')).toEqual([]);
  });

  it('says who booked it', async () => {
    await send(name);
    expect(new Set(fake.rows('sessions').map((s) => s.booked_by))).toEqual(new Set([FORMS[name].messages ? 'staff' : 'record']));
  });
});

describe('a program that stops half way', () => {
  const stopped = (steps) => {
    // As it is left behind: booked, some of the work noted, and nobody renews the lease.
    Object.assign(fake.table('manual_booking_requests')[0], { finished_at: null, steps, work_until: new Date(Date.now() - 1000).toISOString() });
  };

  it('before the messages: the job sends each once, and a second run none', async () => {
    staff.answer('sendSessionConfirmation', () => { throw new Error('stopped'); });
    await send('manual-package');
    await settle();
    const [a, b, c] = fake.rows('sessions').map((s) => s.id);
    stopped(['calendar', `email:${a}`, `whatsapp-client:${a}`, `whatsapp-therapist:${a}`, `email:${b}`]);
    global.__staffTold.calls.length = 0;
    global.__staffTold.answers = {};
    expect(await finishLostWork()).toBe(1);
    await settle();
    expect(calls('generateSessionMeetLink')).toEqual([]);
    expect(calls('sendSessionConfirmation').map(([m]) => m.sessionId)).toEqual([c]);
    expect(count('sendBookingConfirmation')).toBe(2);
    expect(await finishLostWork()).toBe(0);
  });

  it('while it still works, nobody else takes its booking', async () => {
    await send('manual');
    await settle();
    Object.assign(fake.table('manual_booking_requests')[0], { finished_at: null, steps: [], work_until: new Date(Date.now() + 60000).toISOString() });
    expect(await finishLostWork()).toBe(0);
  });

  it('two sweepers at the same moment: one takes it', async () => {
    await send('manual');
    await settle();
    stopped(['calendar']);
    expect((await Promise.all([finishLostWork(), finishLostWork()])).sort()).toEqual([0, 1]);
  });

  it('it had made the event already: that one is taken, no second is made', async () => {
    await send('manual');
    await settle();
    stopped([]);
    Object.assign(fake.table('sessions')[0], { google_calendar_event_id: null, google_meet_link: null });
    global.__staffTold.calls.length = 0;
    const found = jest.spyOn(require('../services/sessionMeetRepairService'), 'findExistingSessionEvent').mockResolvedValue({ eventId: 'evt_there', meetLink: 'https://meet.google.com/abc-there' });
    await finishLostWork();
    await settle();
    found.mockRestore();
    expect(calls('generateSessionMeetLink')).toEqual([]);
    expect(fake.rows('sessions')[0]).toMatchObject({ google_calendar_event_id: 'evt_there', google_meet_link: 'https://meet.google.com/abc-there' });
  });

  it('older than 2 days: nothing is sent, and the log says which sessions, once', async () => {
    const said = jest.spyOn(require('../utils/logger'), 'error').mockImplementation(() => {});
    await send('manual-package');
    await settle();
    stopped(['calendar']);
    fake.table('manual_booking_requests')[0].created_at = new Date(Date.now() - 49 * 36e5).toISOString();
    global.__staffTold.calls.length = 0;
    expect([await finishLostWork(), await finishLostWork()]).toEqual([0, 0]);
    await settle();
    const lines = said.mock.calls.map(([f]) => f).filter((f) => f.event === 'staff-booking.work-left');
    said.mockRestore();
    expect(lines).toEqual([{ event: 'staff-booking.work-left', count: 1, sessions: fake.rows('sessions').map((s) => s.id) }]);
    expect(sent()).toEqual([]);
  });

  it('a session cancelled meanwhile gets nothing', async () => {
    await send('manual');
    await settle();
    stopped([]);
    Object.assign(fake.table('sessions')[0], { status: 'cancelled', google_calendar_event_id: null });
    global.__staffTold.calls.length = 0;
    await finishLostWork();
    await settle();
    expect(sent()).toEqual([]);
  });
});

describe('the emergency contact', () => {
  const LINE = 'Emergency Contact Number : 98470 12345';
  const described = () => calls('generateSessionMeetLink').map(([d]) => d.description);

  it.each(['manual', 'manual-package'])('%s: in every calendar event, and stored', async (name) => {
    await send(name, { emergency_contact: '  98470 12345 ' });
    expect(described()).toHaveLength(FORMS[name].sessions);
    described().forEach((d) => expect(d).toContain(LINE));
    fake.rows('sessions').forEach((s) => expect(s.emergency_contact).toBe('98470 12345'));
  });

  it.each(['+91 99999 99999', '9999999999', '099999-99999'])("the client's own number, %s: no line", async (own) => {
    await send('manual', { emergency_contact: own });
    expect(described()[0]).not.toContain('Emergency');
    expect(described()[0]).toContain('9999999999');
  });

  it('without one: as today', async () => {
    await send('manual');
    expect(described()[0]).not.toContain('Emergency');
  });

  it.each(['manual', 'manual-package'])('%s: more than 40 characters is refused, by the field', async (name) => {
    const res = await send(name, { emergency_contact: '9'.repeat(41) });
    expect(res.status).toBe(400);
    expect(res.body.errors.emergency_contact).toMatch(/40 characters/);
    expect(kept()).toEqual([0, 0, 0, 0]);
  });

  it('is on the staff\'s single session, not in the list, not for finance and not in the file', async () => {
    await send('manual', { emergency_contact: '98470 12345' });
    const { id } = fake.rows('sessions')[0];
    expect((await staff.get(`/api/admin/sessions/${id}`)).body.data.session).toMatchObject({ emergency_contact: '98470 12345', booked_by: 'staff' });
    fake.log.length = 0;
    const others = [
      await staff.get('/api/admin/sessions/all'),
      await staff.get('/api/admin/sessions/all?format=csv'),
      await staff.get('/api/finance/sessions/all', undefined, 'finance'),
      await staff.get(`/api/finance/sessions/${id}`, undefined, 'finance'),
    ];
    // This database answers whole rows, so: none of them asks for the column.
    expect(others.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    expect(others[1].text).not.toContain('98470 12345');
    const asked = fake.log.filter((q) => q.table === 'sessions' && q.op === 'select').map((q) => q.select).filter((s) => s !== '*'); // '*': only counted
    expect(asked.length).toBeGreaterThan(4);
    expect(asked.filter((s) => /emergency_contact|\*/.test(s))).toEqual([]);
    // An edit reads the whole row, and leaves it out of its answer.
    const edit = await staff.put(`/api/finance/sessions/${id}`, { price: 1400 }, 'finance');
    expect([edit.status, edit.text.includes('98470 12345')]).toEqual([200, false]);
    expect(others[0].body.data.sessions[0].booked_by).toBe('staff');
  });

  it('is hidden in log lines', () => {
    const { redactValue } = require('../utils/redact');
    expect(JSON.stringify(redactValue({ session: { emergency_contact: 'Amma 12345' }, emergencyContact: 'Amma 12345' }))).not.toContain('Amma');
  });
});

it.each([['payment_used', 'PAYMENT_USED'], ['payment_refunding', 'PAYMENT_REFUNDING']])('the database refuses with %s: 409 %s', (reason, code) => {
  const res = { status: jest.fn(() => res), json: jest.fn(() => res) };
  expect(require('../services/staffBookings').refused(res, { ok: false, reason })).toBe(true);
  expect(res.status).toHaveBeenCalledWith(409);
  expect(res.json.mock.calls[0][0]).toMatchObject({ success: false, code });
});
