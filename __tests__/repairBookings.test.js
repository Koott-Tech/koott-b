/**
 * Bookings that stayed half done (story 7.3, criterion 7): scripts/repair-bookings.js, and the task that
 * missing-links-crawler makes for Operations. In-memory database; Google is a stand-in that counts events
 * and invitations. The same on real Postgres: deploy/local-aws/repairProof.js.
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
let mockGoogle;
jest.mock('googleapis', () => ({ google: {
  auth: { OAuth2: class { setCredentials() {} on() {} }, GoogleAuth: class {} },
  calendar: () => ({ events: {
    list: async () => { if (mockGoogle.unreadable) throw new Error('timeout'); return { data: { items: mockGoogle.old } }; },
    get: async ({ eventId }) => ({ data: mockGoogle.events.get(eventId) }),
    delete: async ({ eventId, sendUpdates }) => { mockGoogle.deleted.push([eventId, sendUpdates]); return {}; },
    insert: async ({ requestBody, resource, sendUpdates }) => {
      const event = requestBody || resource;
      if (sendUpdates !== 'none') mockGoogle.invited += 1;
      if (mockGoogle.fails) throw Object.assign(new Error('no answer for someone@person.test'), { code: 500 });
      const data = { ...event, id: event.id || 'evt', hangoutLink: `https://meet.google.com/made-${mockGoogle.events.size}`, organizer: { email: 'x@e2e.test' } };
      mockGoogle.events.set(data.id, data);
      await mockGoogle.meanwhile?.();
      return { data };
    },
  } }),
} }));
const mockMail = jest.fn(async () => ({ success: true }));
jest.mock('../utils/emailService', () => new Proxy({}, { get: () => mockMail }));
const mockWhatsapp = jest.fn(async () => ({ success: true }));
jest.mock('../utils/whatsapp', () => new Proxy({}, { get: () => mockWhatsapp }));
const mockTask = jest.fn();
jest.mock('../controllers/tasksController', () => ({ createTask: (...a) => mockTask(...a) }));
jest.mock('../utils/people', () => ({ teamByName: async (name) => ({ id: `team-${name}` }) }));

const fake = require('./support/fakeSupabase.cjs');
const settings = require('../config/env');
const { run } = require('../scripts/repair-bookings');
const { tellOperations } = require('../services/halfDoneBookings');

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const HOUR = 3600e3;
const ago = (ms) => new Date(Date.now() - ms).toISOString();
const day = (n) => new Date(Date.now() + 330 * 60000 + n * 24 * HOUR).toISOString().slice(0, 10);
const LINK = 'https://meet.google.com/abc-defg-hij';
const [ONE, PACK, CLIENT, USER, THERAPIST, LINKLESS] = [101, 102, 1, 2, 3, 4].map(id);

/** A booking that is whole; `over` takes away what a test wants missing. */
const booking = (n, over = {}) => ({
  id: id(n), client_id: CLIENT, psychologist_id: THERAPIST, payment_id: id(n + 500), status: 'booked', source: null, session_type: 'individual', package_id: ONE,
  scheduled_date: day(5), scheduled_time: `${String(8 + (n % 12)).padStart(2, '0')}:00:00`, package_group_id: null, google_meet_link: LINK, google_calendar_event_id: `evt${n}`,
  notified_at: null, email_sent_at: ago(HOUR), whatsapp_sent_at: ago(HOUR), created_at: ago(2 * HOUR), ...over,
});
const payment = (n, over = {}) => ({
  id: id(n + 500), status: 'success', session_id: id(n), package_id: ONE, plan_id: null, amount: 1500, client_id: CLIENT, psychologist_id: THERAPIST,
  razorpay_order_id: `order_${n}`, razorpay_payment_id: `pay_${n}`, razorpay_params: {}, completed_at: ago(2 * HOUR), created_at: ago(2 * HOUR), ...over,
});
const line = (n, over = {}) => ({ id: id(n + 700), session_id: id(n), kind: 'booked', name: `booked:${id(n)}`, details: {}, steps: {}, tries: 0, work_by: null, work_until: null, tried_at: null, created_at: ago(2 * HOUR), finished_at: null, ended: null, ...over });

function seed({ sessions = [], payments = [], work = [], ...more } = {}) {
  fake.reset({
    sessions, payments, session_work: work, tasks: [], whatsapp_messages: [], slot_locks: [], refund_requests: [], client_packages: [], assessment_sessions: [],
    packages: [{ id: ONE, session_count: 1, psychologist_id: THERAPIST, price: 1500, name: 'One' }, { id: PACK, session_count: 5, psychologist_id: THERAPIST, price: 6000, name: 'Five' }],
    clients: [{ id: CLIENT, user_id: USER, first_name: 'Test', last_name: 'Client', phone_number: '+910000000000' }],
    users: [{ id: USER, email: 'client@e2e.test' }],
    psychologists: [{ id: THERAPIST, first_name: 'Test', last_name: 'Therapist', email: 'therapist@e2e.test', google_calendar_credentials: { access_token: 'a', refresh_token: 'r', expiry_date: Date.now() + HOUR } },
      { id: LINKLESS, first_name: 'Other', last_name: 'Therapist', email: 'other@e2e.test', google_calendar_credentials: null }],
    google_oauth_tokens: [], old_system_handover: [], ...more,
  });
}
async function command(...argv) {
  const lines = [];
  const code = await run({ argv, out: (l) => lines.push(l) });
  return { code, text: lines.join('\n') };
}
const session = (n) => fake.rows('sessions').find((s) => s.id === id(n));
const nobodyTold = () => { expect(mockGoogle.invited).toBe(0); expect(mockMail).not.toHaveBeenCalled(); expect(mockWhatsapp).not.toHaveBeenCalled(); };
const everything = () => JSON.stringify(['sessions', 'payments', 'client_packages', 'session_work'].map(fake.rows));

const was = { ...process.env };
beforeAll(() => ['log', 'info', 'warn', 'error'].forEach((m) => jest.spyOn(console, m).mockImplementation(() => {})));
beforeEach(() => {
  mockGoogle = { events: new Map(), old: [], invited: 0, deleted: [], fails: false, meanwhile: null };
  [mockMail, mockWhatsapp, mockTask].forEach((m) => m.mockClear());
  Object.assign(process.env, { LIVE_JOBS: 'on', KOOTT_ENV: 'demo' });
});
afterEach(() => { process.env = { ...was }; });

describe('the list', () => {
  test('nothing half done: 0, and the last line says so', async () => {
    seed({ sessions: [booking(11)], payments: [payment(11)] });
    const { code, text } = await command();
    expect(code).toBe(0);
    expect(text).toMatch(/End of the list: nothing\.$/);
  });

  test('each reason by its id, also without a line in session_work, and nothing is written', async () => {
    seed({
      sessions: [
        booking(11, { google_meet_link: null, google_calendar_event_id: null }),
        booking(12, { google_calendar_event_id: null }),
        booking(13, { email_sent_at: null, whatsapp_sent_at: null }),
        booking(14), booking(15, { package_id: PACK }), booking(16),
        booking(17, { google_meet_link: null, google_calendar_event_id: null, email_sent_at: null, whatsapp_sent_at: null }),
      ],
      payments: [payment(11), payment(12), payment(13), payment(14, { session_id: null }), payment(15, { package_id: PACK }), payment(16, { status: 'pending' }), payment(17), payment(18, { session_id: null })],
      work: [line(17)],
    });
    const before = everything();
    const { code, text } = await command();
    expect(code).toBe(1);
    const wants = Object.fromEntries(text.split(/\n {2}session /).slice(1).map((part) => [part.slice(0, 36), [...part.split('\nPayments')[0].matchAll(/\n {6}(\w+)/g)].map((m) => m[1])]));
    expect(wants).toEqual({ [id(11)]: ['link'], [id(12)]: ['entry'], [id(13)]: ['told'], [id(14)]: ['payment'], [id(15)]: ['purchase'], [id(16)]: ['unpaid'], [id(17)]: ['work', 'link'] });
    expect(text).toContain(`payment ${id(518)}`);
    expect(everything()).toBe(before);
    expect(text).not.toMatch(/Test|Client|Therapist|@|\+91|meet\.google/); // ids only
  });

  test('left alone: past, cancelled, added records, copied rows, and what is still being made', async () => {
    const bare = { google_meet_link: null, google_calendar_event_id: null, email_sent_at: null, whatsapp_sent_at: null };
    seed({
      sessions: [
        booking(11, { ...bare, scheduled_date: day(-1) }), booking(12, { ...bare, status: 'cancelled' }), booking(13, { ...bare, source: 'admin_manual' }),
        booking(14, { ...bare, created_at: ago(49 * HOUR) }), booking(15, { ...bare, created_at: ago(60e3) }), booking(16, bare), booking(17, { ...bare, status: 'completed' }),
        booking(18, { ...bare, scheduled_date: day(0), scheduled_time: '00:00:00' }), // begun today
      ],
      payments: [payment(19, { session_id: null, completed_at: ago(49 * HOUR) })],
      work: [line(16, { created_at: ago(20 * 60e3) })],
      old_system_handover: [{ opened_at: ago(48 * HOUR), razorpay_held: 0 }],
    });
    const before = everything();
    expect((await command()).code).toBe(0);
    expect((await command('--apply')).code).toBe(0);
    expect(everything()).toBe(before);
    expect(mockGoogle.events.size).toBe(0);
  });

  test('a booked assessment without its link is listed, and not repaired', async () => {
    const one = (n, over = {}) => ({ id: id(n), status: 'booked', scheduled_date: day(3), scheduled_time: '10:00:00', google_meet_link: null, created_at: ago(2 * HOUR), updated_at: ago(2 * HOUR), ...over });
    seed({
      assessment_sessions: [one(31), one(32, { google_meet_link: 'https://meet.google.com/new?hs=122&authuser=0' }), one(33, { google_meet_link: LINK }), one(34, { status: 'reserved' }), one(35, { status: 'cancelled' }), one(36, { scheduled_date: day(-1) }), one(37, { created_at: ago(49 * HOUR) }), one(38, { updated_at: ago(60e3) })],
      old_system_handover: [{ opened_at: ago(48 * HOUR), razorpay_held: 0 }],
    });
    const before = JSON.stringify(fake.rows('assessment_sessions'));
    const { code, text } = await command('--apply');
    expect([code, [...text.split('Looking again')[1].matchAll(/assessment (\S{36})/g)].map((m) => m[1])]).toEqual([1, [id(31), id(32)]]);
    expect([JSON.stringify(fake.rows('assessment_sessions')), mockGoogle.events.size]).toEqual([before, 0]);
  });

  test('a message that was sent again by hand counts as told', async () => {
    seed({ sessions: [booking(11, { email_sent_at: null, whatsapp_sent_at: null })], payments: [payment(11)], whatsapp_messages: [{ id: id(900), subject: `session:${id(11)}`, state: 'accepted' }] });
    expect((await command()).code).toBe(0);
  });

  test('a database that gives no answer: 2, never an empty list, and none of its words', async () => {
    seed({ sessions: [booking(11)] });
    fake.failNext('sessions', 'select', { code: '57014', message: 'secret of the row' });
    const { code, text } = await command();
    expect(code).toBe(2);
    expect(text).toMatch(/57014/);
    expect(text).not.toMatch(/secret|End of the list/);
  });
});

describe('--apply', () => {
  test('payment, package, link and entry; nobody is told; the second run changes nothing', async () => {
    seed({
      sessions: [booking(11, { package_id: PACK, google_meet_link: null, google_calendar_event_id: null })],
      payments: [payment(11, { package_id: PACK, session_id: null }), payment(18, { session_id: null })],
    });
    const first = await command('--apply');
    expect(first.code).toBe(1); // the payment without a session is left
    expect(session(11)).toMatchObject({ google_meet_link: expect.stringContaining('meet.google.com/made'), google_calendar_event_id: expect.any(String), package_group_id: id(11) });
    expect(fake.rows('client_packages')).toHaveLength(1);
    expect(fake.rows('payments').map((p) => p.session_id)).toEqual([id(11), null]);
    expect(fake.rows('sessions')).toHaveLength(1);
    const after = everything();
    const second = await command('--apply');
    expect(second.text).toContain('Repairing 0.');
    expect(second.text).toContain('0 booking(s) changed');
    expect(everything()).toBe(after);
    expect(mockGoogle.events.size).toBe(1);
    nobodyTold();
  });

  test('a package that cannot be recorded: the payment stays open, so booking-recovery finds it too', async () => {
    seed({ sessions: [booking(11, { package_id: PACK, google_meet_link: null, google_calendar_event_id: null })], payments: [payment(11, { package_id: PACK, session_id: null })] });
    fake.failNext('client_packages', 'insert', { code: '57014', message: 'x' });
    const { code } = await command('--apply');
    expect(code).toBe(1);
    expect(fake.rows('payments')[0].session_id).toBeNull();
    expect(mockGoogle.events.size).toBe(0);
  });

  test('a link people may hold is never exchanged, and open work is left to its job', async () => {
    seed({
      sessions: [booking(11, { google_calendar_event_id: null }), booking(12, { google_meet_link: null, google_calendar_event_id: null })],
      payments: [payment(11), payment(12)], work: [line(12)],
    });
    const before = everything();
    expect((await command('--apply')).code).toBe(1);
    // Begun since the list was made
    expect(await require('../services/halfDoneBookings').repair({ id: id(12) })).toEqual({ done: [], notDone: ['koott-b works on it now'] });
    expect(everything()).toBe(before);
    expect(mockGoogle.events.size).toBe(0);
  });

  test('cancelled while Google makes the entry: the entry goes again, in silence', async () => {
    seed({ sessions: [booking(11, { google_meet_link: null, google_calendar_event_id: null })], payments: [payment(11)] });
    mockGoogle.meanwhile = () => { fake.table('sessions')[0].status = 'cancelled'; };
    const { text } = await command('--apply');
    expect(text).toContain('NOT done: no link: the session was changed meanwhile');
    expect(session(11).google_calendar_event_id).toBeNull();
    expect(mockGoogle.deleted).toEqual([[expect.any(String), 'none']]);
    nobodyTold();
  });

  // While Google works: [what happens, is the entry the session's, what the session has at the end]
  const at = (over) => Object.assign(fake.table('sessions')[0], over);
  const made = () => [...mockGoogle.events.keys()][0];
  test.each([
    ['the client asks for another time', () => at({ status: 'reschedule_requested' }), true, made],
    ['staff decline a wish to move', () => at({ status: 'booked' }), true, made, 'reschedule_requested'],
    ["the booking's own work saves the same entry", () => at({ status: 'reschedule_requested', google_calendar_event_id: made(), google_meet_link: LINK }), true, made],
    ['staff move it with that entry', () => at({ scheduled_time: '21:00:00', google_calendar_event_id: made(), google_meet_link: LINK }), true, made],
    ['another program gives it another entry', () => at({ google_calendar_event_id: 'theirs', google_meet_link: LINK }), false, () => 'theirs'],
    ['moved to another hour', () => at({ scheduled_time: '21:00:00' }), false, () => null],
    ['given to another therapist', () => at({ psychologist_id: LINKLESS }), false, () => null],
    ['completed', () => at({ status: 'completed' }), false, () => null],
  ])('%s while Google makes the entry', async (_, change, stays, has, status = 'booked') => {
    for (const quiet of [true, false]) {
      mockGoogle.events.clear();
      mockGoogle.deleted = [];
      seed({ sessions: [booking(11, { status, google_meet_link: null, google_calendar_event_id: null })], payments: [payment(11)] });
      mockGoogle.meanwhile = change;
      const out = await require('../services/sessionMeetRepairService').regenerateSessionMeet(id(11), { quiet });
      expect([out.success, mockGoogle.deleted.map(([, to]) => to), session(11).google_calendar_event_id]).toEqual([stays, stays ? [] : [quiet ? 'none' : 'all'], has()]);
    }
  });

  test('the session cannot be read again: its entry stays', async () => {
    seed({ sessions: [booking(11, { google_meet_link: null, google_calendar_event_id: null })], payments: [payment(11)] });
    mockGoogle.meanwhile = () => { at({ status: 'cancelled' }); fake.failNext('sessions', 'select', { code: '57014', message: 'x' }); };
    expect(await require('../services/sessionMeetRepairService').regenerateSessionMeet(id(11), { quiet: true })).toMatchObject({ success: false });
    expect(mockGoogle.deleted).toEqual([]);
  });

  test.each([['the therapist’s calendar', THERAPIST], ['the company’s calendar', LINKLESS]])('%s has an older entry without a link, or cannot be read: no second one is made', async (_, therapist) => {
    const links = require('../utils/meetLinkService');
    const company = jest.spyOn(links, 'companyCalendar').mockImplementation(async () => require('googleapis').google.calendar());
    const s = booking(11, { psychologist_id: therapist, google_meet_link: null, google_calendar_event_id: null });
    seed({ sessions: [s], payments: [payment(11)] });
    mockGoogle.old = [{ id: 'older', status: 'confirmed', summary: 'Koott - Test Client', start: { dateTime: `${s.scheduled_date}T${s.scheduled_time}+05:30` }, attendees: [{ email: 'client@e2e.test' }] }];
    const linkless = await command('--apply');
    mockGoogle.unreadable = true;
    const unread = await command('--apply');
    company.mockRestore();
    expect([linkless.code, unread.code, mockGoogle.events.size, session(11).google_calendar_event_id]).toEqual([1, 1, 0, null]);
    expect(linkless.text).toContain('NOT done: no link: it has a calendar entry without a Meet link');
    expect(unread.text).toContain('NOT done: no link: the calendar could not be read');
  });

  test('a door of the switch is shut: nothing is repaired, and looking and closing go on', async () => {
    const rows = { sessions: [booking(11, { google_meet_link: null, google_calendar_event_id: null })], payments: [payment(11)], work: [line(12)] };
    for (const shut of [{ bookings: 'open', jobs: 'shut' }, { bookings: 'shut', jobs: 'open' }]) {
      seed({ ...rows, switch_doors: [{ only_row: true, ...shut }] });
      const { code, text } = await command('--apply');
      expect([code, mockGoogle.events.size]).toEqual([2, 0]);
      expect(text).toContain('the doors of the switch are not open');
      expect([(await command()).code, (await command('work')).code, (await command('close', id(712))).code]).toEqual([1, 1, 0]);
    }
    seed({ ...rows, work: [], switch_doors: [{ only_row: true, bookings: 'open', jobs: 'open' }] });
    expect((await command('--apply')).code).toBe(0);
  });

  test('the door is shut while it repairs: no other booking is begun', async () => {
    seed({ sessions: [11, 12].map((n) => booking(n, { google_meet_link: null, google_calendar_event_id: null })), payments: [payment(11), payment(12)], switch_doors: [{ only_row: true, bookings: 'open', jobs: 'open' }] });
    mockGoogle.meanwhile = () => { fake.table('switch_doors')[0].jobs = 'shut'; };
    expect((await command('--apply')).code).toBe(2);
    expect(mockGoogle.events.size).toBe(1);
  });

  test('Google says no: listed as not done, without the text of the error', async () => {
    seed({ sessions: [booking(11, { google_meet_link: null, google_calendar_event_id: null })], payments: [payment(11)] });
    mockGoogle.fails = true;
    const { code, text } = await command('--apply');
    expect(code).toBe(1);
    expect(text).toContain('NOT done: no link');
    expect(text).not.toContain('person.test');
    expect(session(11).google_meet_link).toBeNull();
  });

  test("the night's check goes on sending Google's invitation: only the command is quiet", async () => {
    seed({ sessions: [booking(11, { google_meet_link: null, google_calendar_event_id: null })], payments: [payment(11)] });
    expect(await require('../services/sessionMeetRepairService').regenerateSessionMeet(id(11))).toMatchObject({ success: true });
    expect(mockGoogle.invited).toBe(1);
  });

  test('where the jobs are off nothing is made', async () => {
    process.env.LIVE_JOBS = 'off';
    seed({ sessions: [booking(11, { google_meet_link: null, google_calendar_event_id: null })], payments: [payment(11)] });
    const { code, text } = await command('--apply');
    expect(settings.LIVE_JOBS).toBe(false);
    expect(code).toBe(2);
    expect(text).toContain('LIVE_JOBS');
    expect(mockGoogle.events.size).toBe(0);
    expect((await command()).code).toBe(1); // looking is allowed
  });
});

describe('production', () => {
  test('only with --allow-production, and --apply only when the switch is noted', async () => {
    seed({ sessions: [booking(11)], payments: [payment(11)] });
    process.env.KOOTT_ENV = 'production';
    process.env.NODE_ENV = 'production';
    expect((await command()).code).toBe(2);
    expect((await command('work')).code).toBe(2);
    expect((await command('close', id(711))).code).toBe(2);
    expect((await command('--allow-production')).code).toBe(0);
    delete process.env.KOOTT_ENV; // nothing says what it is, and there are people in it
    process.env.NODE_ENV = 'test';
    expect((await command('--allow-production')).code).toBe(2);
    Object.assign(process.env, { KOOTT_ENV: 'production', NODE_ENV: 'production' });
    const { code, text } = await command('--apply', '--allow-production');
    expect(code).toBe(2);
    expect(text).toContain('old_system_handover');
  });
});

describe('the open work, for a way back', () => {
  const four = () => seed({ sessions: [11, 12, 13].map((n) => booking(n)), work: [line(11, { kind: 'moved' }), line(12, { kind: 'next' }), { ...line(12), id: id(720) }, line(13, { finished_at: ago(HOUR), ended: 'done' })] });
  const open = () => fake.rows('session_work').filter((w) => !w.finished_at).map((w) => w.id);

  test('lists them by id and kind; closes only those that are named; again is no fault', async () => {
    four();
    const list = await command('work');
    expect(list.code).toBe(1);
    expect(list.text).toMatch(new RegExp(`line ${id(711)}  moved +session ${id(11)}`));
    expect(list.text).toMatch(new RegExp(`line ${id(712)}  next `));
    expect(list.text).not.toContain(id(713));
    expect((await command('close', id(711))).code).toBe(0);
    expect(open()).toEqual([id(712), id(720)]);
    expect(fake.rows('session_work')[0]).toMatchObject({ ended: 'done', work_by: null });
    expect((await command('close', id(711))).code).toBe(0);
    expect((await command('close', id(720))).code).toBe(0);
    expect(open()).toEqual([id(712)]);
    expect((await command('close', id(712))).code).toBe(0);
    expect((await command('work')).code).toBe(0);
    nobodyTold();
  });

  test('not one a program works on, not one that is not there, and never without a name', async () => {
    four();
    Object.assign(fake.table('session_work')[0], { work_by: 'other', work_until: new Date(Date.now() + HOUR).toISOString() });
    const { code, text } = await command('close', id(711), id(799));
    expect(code).toBe(1);
    expect(text).toMatch(/koott-b works on it now[\s\S]*there is no such line/);
    expect((await command('close')).code).toBe(2);
    expect((await command('close', 'all')).code).toBe(2);
    expect(open()).toHaveLength(3);
  });
});

describe('the task for Operations', () => {
  const bare = { google_meet_link: null, google_calendar_event_id: null };
  test('one for each booking of the last days, always with the same key; none for a payment, none for older ones', async () => {
    seed({ sessions: [booking(11, bare), booking(12, bare), booking(13, { ...bare, created_at: ago(96 * HOUR) }), booking(14)], payments: [payment(18, { session_id: null })] });
    await tellOperations();
    expect(await tellOperations()).toMatchObject({ success: true, found: 2 });
    const keys = mockTask.mock.calls.map(([fields]) => fields.auto_key);
    expect(keys.slice(0, 2).sort()).toEqual([`booking_half_done:${id(11)}`, `booking_half_done:${id(12)}`]);
    expect(new Set(keys).size).toBe(2);
    expect(mockTask.mock.calls[0]).toEqual([expect.objectContaining({ assignee_id: 'team-Operations', priority: 'high' }), { type: 'system' }, { email: false }]);
    nobodyTold();
  });

  test('urgent when it starts within a day; one that cannot be written does not stop the next, and the job says so', async () => {
    seed({ sessions: [booking(11, { ...bare, scheduled_date: day(1), scheduled_time: '00:01:00' }), booking(12, bare)] });
    mockTask.mockRejectedValueOnce(new Error('no'));
    expect(await tellOperations()).toMatchObject({ success: false, reason: '1 of 2 tasks not written' });
    expect(mockTask.mock.calls[0][0]).toMatchObject({ priority: 'urgent' });
    expect(mockTask).toHaveBeenCalledTimes(2);
  });
});
