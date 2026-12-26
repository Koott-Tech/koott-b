/**
 * What follows a client's move, the next session of a package, and a booking whose payment was not
 * written yet (story 7.3, criteria 1, 2 and 5). The queue, the sweeper and 7.1's record are the real
 * ones; Supabase is in memory, and Google, the mail server and Interakt are stand-ins that count. Real
 * processes and a real Postgres: deploy/local-aws/sessionWorkPaths.js.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const mockGoogle = { make: null, move: null };
jest.mock('../utils/meetLinkService', () => ({
  generateSessionMeetLink: (...a) => mockGoogle.make(...a),
  deleteCalendarEvent: async () => ({ success: true }),
  updateCalendarEvent: (...a) => mockGoogle.move(...a),
}));
const mockDrop = { ids: [] };
jest.mock('../utils/pastStart', () => ({
  ...jest.requireActual('../utils/pastStart'),
  dropOldEvent: jest.fn(async (ids, _therapist, { only } = {}) => { mockDrop.ids.push(...ids.split(',').map((x) => [x, typeof only])); return true; }),
}));
const mockInterakt = { got: [] };
jest.mock('../utils/whatsapp/senders/interakt', () => ({
  missing: () => null,
  send: async (m) => { mockInterakt.got.push(JSON.stringify(m)); await mockInterakt.answer?.(); return { outcome: 'accepted', id: `m-${mockInterakt.got.length}`, answer: { result: true } }; },
}));
jest.mock('../utils/userInteractionLogger', () => require('./support/fakeSupabase.cjs').stubModule());
jest.mock('../services/receiptService', () => ({ generateAndStoreReceipt: jest.fn(async () => null) }));
const mockReminder = jest.fn(async () => {});
jest.mock('../services/sessionReminderService', () => ({ checkAndSendReminderForSessionId: mockReminder }));

const journey = require('./support/journeyApp.cjs');

journey.setTestEnv();
Object.assign(process.env, { EMAILS_OFF: 'false', COMPANY_ADMIN_EMAIL: 'staff@example.test' });

const fake = require('./support/fakeSupabase.cjs');
const { sweepUnfinishedBookings, startWork, insertSessionRow } = require('../services/sessionCreationService');
const { workOfMove } = require('../services/sessionMoveWork');
const { moveSession } = require('../utils/bookingGuard');
const { eventIdOf } = require('../utils/calendarEventId');
const emailService = require('../utils/emailService');

const id = (n) => `0e2e0785-0000-4000-8000-${String(n).padStart(12, '0')}`;
const OLD_LINK = 'https://meet.example.test/old';
const NEW_LINK = 'https://meet.example.test/new';
const ago = (ms) => new Date(Date.now() - ms).toISOString();

let sent;
let answers;
beforeEach(() => {
  sent = [];
  answers = {};
  mockInterakt.got = [];
  mockInterakt.answer = null;
  mockDrop.ids = [];
  mockReminder.mockClear();
  require('../services/receiptService').generateAndStoreReceipt.mockClear();
  mockGoogle.make = jest.fn(async (data) => ({ success: true, meetLink: NEW_LINK, eventId: data.eventId }));
  mockGoogle.move = jest.fn(async () => ({ success: true }));
  ['log', 'warn', 'error'].forEach((m) => jest.spyOn(console, m).mockImplementation(() => {}));
  const real = global.setTimeout;
  jest.spyOn(global, 'setTimeout').mockImplementation((fn, ms, ...a) => real(fn, ms > 100 ? 0 : ms, ...a));
  emailService.transporter = {};
  jest.spyOn(emailService, 'post').mockImplementation(async (mail) => {
    sent.push([mail.to, mail.html.includes(NEW_LINK) ? 'new link' : mail.html.includes(OLD_LINK) ? 'old link' : 'no link']);
    if (answers[mail.to]) await answers[mail.to]();
    return { accepted: [mail.to] };
  });
  fake.reset({
    sessions: [{
      id: id(1), client_id: id(2), psychologist_id: id(3), payment_id: id(4), source: 'website', status: 'booked', notified_at: ago(1e6), session_type: 'individual',
      scheduled_date: journey.istDate(5), scheduled_time: '16:00:00', google_meet_link: OLD_LINK, google_calendar_event_id: 'old-event',
      email_sent_at: ago(1e6), email_error: null, whatsapp_sent_at: ago(1e6), created_at: ago(2e6), updated_at: ago(1e6),
    }],
    clients: [{ id: id(2), first_name: 'Meera', last_name: 'Test', phone_number: '+919000000001', user_id: id(5) }],
    users: [{ id: id(5), email: 'meera@example.test', role: 'client' }, { id: id(6), email: 'anil@example.test', role: 'psychologist' }],
    psychologists: [{ id: id(3), user_id: id(6), first_name: 'Anil', last_name: 'Test', email: 'anil@example.test', phone: '+919000000002' }],
    payments: [{ id: id(4), amount: 1500, razorpay_params: {}, razorpay_order_id: 'order_1', client_id: id(2), psychologist_id: id(3), status: 'success', session_id: id(1) }],
    receipts: [{ id: id(20), session_id: id(1), receipt_details: { session_date: 'before' } }],
    session_work: [],
    teams: [{ id: id(9), name: 'Operations' }],
  });
});
afterEach(() => jest.restoreAllMocks());

const session = () => fake.rows('sessions')[0];
const lines = () => fake.rows('session_work');
const sweep = () => sweepUnfinishedBookings({ againMs: 1, leaveMs: -1000 });
const quiet = async () => { for (let i = 0; i < 120; i += 1) await new Promise((r) => { setImmediate(r); }); };
const counts = () => [mockGoogle.make.mock.calls.length, sent.length, mockInterakt.got.length, fake.rows('notifications').length];
let clock = 0;
/** The write of a client's move, as rescheduleSession makes it. */
async function move(day, time) {
  const before = session();
  clock += 1;
  const patch = { scheduled_date: journey.istDate(day), scheduled_time: time, status: 'rescheduled', updated_at: new Date(Date.now() + clock).toISOString() };
  const work = workOfMove(before, patch);
  const out = await moveSession(before, patch, { work });
  expect(out.ok).toBe(true);
  return { row: out.row, work };
}
const MOVED = [1, 2, 2, 1]; // one event; an email and a WhatsApp each to client and therapist; one notice

describe('a client\'s move', () => {
  it('its work is saved in the same step, and whoever does it does it once', async () => {
    const { row, work } = await move(6, '10:00:00');
    expect(lines()).toMatchObject([{ session_id: id(1), kind: 'moved', finished_at: null, details: { entries: ['old-event', expect.any(String)] } }]);
    expect(JSON.stringify(lines()[0].details)).not.toMatch(/Meera|Anil|example|\+91|https/);
    startWork(row, work);
    await Promise.all([sweep(), sweep(), quiet()]);
    await sweep();
    expect(counts()).toEqual(MOVED);
    expect(sent.map(([, link]) => link)).toEqual(['new link', 'new link']);
    expect(session()).toMatchObject({ google_meet_link: NEW_LINK, google_calendar_event_id: eventIdOf(session()) });
    expect(mockDrop.ids.map(([e]) => e)).toEqual(['old-event', eventIdOf({ ...session(), scheduled_date: journey.istDate(5), scheduled_time: '16:00:00' })]);
    expect(mockDrop.ids.every(([, only]) => only === 'function')).toBe(true); // never without the careful look
    expect(fake.rows('receipts')[0].receipt_details).toMatchObject({ session_date: journey.istDate(6), session_time: '10:00:00' });
    expect(lines()).toMatchObject([{ ended: 'done' }]);
    expect(mockReminder).toHaveBeenCalledTimes(1);
  });

  it('the program stopped right after the answer: the sweeper does all of it', async () => {
    await move(6, '10:00:00');
    expect(await sweep()).toMatchObject({ success: true, found: 1 });
    expect(counts()).toEqual(MOVED);
  });

  it('moved away and back within seconds: the session keeps an entry that is there, and people hear once', async () => {
    fake.table('sessions')[0].google_calendar_event_id = eventIdOf(session());
    const own = session().google_calendar_event_id;
    await move(6, '10:00:00');
    await move(5, '16:00:00');
    await sweep();
    expect(session()).toMatchObject({ google_meet_link: NEW_LINK, google_calendar_event_id: own });
    expect(mockDrop.ids.map(([e]) => e)).not.toContain(own);
    expect(mockDrop.ids.map(([e]) => e)).toContain(eventIdOf({ ...session(), scheduled_date: journey.istDate(6), scheduled_time: '10:00:00' }));
    expect(counts()).toEqual(MOVED);
    expect(lines().map((l) => l.ended)).toEqual(['done', 'done']);
  });

  it('moved back at the moment its old entry is about to go: it stays', async () => {
    const { removeMovedEntries } = require('../utils/calendarEntry');
    const own = eventIdOf(session());
    fake.table('sessions')[0].google_calendar_event_id = 'new-event'; // moved back, its entry not saved yet
    await removeMovedEntries(session(), [own, 'new-event', 'stray']);
    expect(mockDrop.ids.map(([e]) => e)).toEqual(['stray']);
  });

  it('Google gives no clear answer: nobody is told yet and the old entry stays; the next run repairs the link', async () => {
    mockGoogle.make = jest.fn(async () => ({ success: false, unclear: true }));
    await move(6, '10:00:00');
    expect(await sweep()).toMatchObject({ success: false, notDone: 1 });
    expect([sent.length, mockInterakt.got.length, mockDrop.ids.length, session().google_meet_link]).toEqual([0, 0, 0, OLD_LINK]);
    mockGoogle.make = jest.fn(async (data) => ({ success: true, meetLink: NEW_LINK, eventId: data.eventId }));
    await sweep();
    expect(counts()).toEqual(MOVED);
    expect(session().google_meet_link).toBe(NEW_LINK);
  });

  it('the new link could not be saved: nobody is told of the old one, and the next run does all of it', async () => {
    await move(6, '10:00:00');
    fake.failNext('sessions', 'update', { code: '57P01', message: 'away' });
    await sweep();
    expect([sent.length, mockInterakt.got.length]).toEqual([0, 0]);
    await sweep();
    expect([sent, mockInterakt.got.length, lines()[0].ended]).toEqual([[['meera@example.test', 'new link'], ['anil@example.test', 'new link']], 2, 'done']);
  });

  /**
   * Once a message went out with the old link, that link stays the session's: its entry goes along to the
   * new time. Written down before the first run: nobody ever has another link than the session's, the old
   * entry is never removed, one entry is left, and staff hear at most once.
   */
  describe('told with the link they have', () => {
    let entry; // Google's, with the old link
    const at = (day, time) => `${journey.istDate(day)}T${time}:00+05:30`;
    const works = () => {
      mockGoogle.make = jest.fn(async (data) => ({ success: true, meetLink: NEW_LINK, eventId: data.eventId }));
      mockGoogle.move = jest.fn(async (which, to, _auth, { only }) => {
        if (which !== entry.id) return { success: false, notFound: true };
        if (!only(entry)) return { success: false, stays: true };
        Object.assign(entry, { start: { dateTime: `${to.startDate}T${to.startTime}:00+05:30` }, end: { dateTime: `${to.startDate}T${to.endTime.slice(0, 5)}:00+05:30` } });
        return { success: true };
      });
    };
    const refuses = (more = {}) => {
      mockGoogle.make = jest.fn(async () => ({ success: false, ...more }));
      mockGoogle.move = jest.fn(async () => ({ success: false, error: 'refused' }));
    };
    const oneRoom = () => {
      expect(session().google_meet_link).toBe(OLD_LINK);
      expect(sent.map(([, link]) => link)).toEqual(sent.map(() => 'old link'));
      expect(mockInterakt.got.join()).not.toContain('/new');
      expect(mockDrop.ids.map(([e]) => e)).not.toContain('old-event');
    };
    const age = (minutes) => { fake.table('session_work').forEach((l) => { l.created_at = ago(minutes * 60e3); }); };
    beforeEach(() => {
      entry = {
        id: 'old-event', status: 'confirmed', organizer: { self: true }, summary: 'Koott - Meera Test with Anil Test',
        description: 'Online therapy session between Meera Test and Anil Test.\nClient phone: +919000000001', start: { dateTime: at(5, '16:00') }, end: { dateTime: at(5, '16:50') },
      };
      refuses();
    });

    it('Google refuses, then works', async () => {
      await move(6, '10:00:00');
      await sweep();
      expect([sent.length, mockInterakt.got.length, lines()[0].ended]).toEqual([2, 2, null]);
      works();
      await sweep();
      await sweep();
      oneRoom();
      expect([sent.length, mockInterakt.got.length, entry.start.dateTime, lines()[0].ended, fake.rows('tasks'), mockGoogle.make.mock.calls.length]).toEqual([2, 2, at(6, '10:00'), 'done', [], 0]);
    });

    it('no clear answer for 30 minutes, then works; the entry made after all goes', async () => {
      refuses({ unclear: true });
      await move(6, '10:00:00');
      age(31);
      await sweep();
      works();
      await sweep();
      oneRoom();
      expect(mockDrop.ids.map(([e]) => e)).toContain(eventIdOf(session()));
      expect([sent.length, entry.start.dateTime, lines()[0].ended, fake.rows('tasks')]).toEqual([2, at(6, '10:00'), 'done', []]);
    });

    it('the one made after all cannot be removed: the old one waits, or there would be two', async () => {
      const { dropOldEvent } = require('../utils/pastStart');
      await move(6, '10:00:00');
      await sweep();
      works();
      dropOldEvent.mockImplementationOnce(async () => false);
      await sweep();
      expect([entry.start.dateTime, lines()[0].ended]).toEqual([at(5, '16:00'), null]);
      await sweep();
      expect([entry.start.dateTime, lines()[0].ended]).toEqual([at(6, '10:00'), 'done']);
      oneRoom();
    });

    it('one message is out and one is not: the second has the same link', async () => {
      answers['anil@example.test'] = async () => { throw Object.assign(new Error('no'), { code: 'ECONNREFUSED' }); };
      await move(6, '10:00:00');
      await sweep();
      answers = {};
      works();
      await sweep();
      await sweep();
      oneRoom();
      expect([new Set(sent.map(([to]) => to)).size, entry.start.dateTime, lines()[0].ended]).toEqual([2, at(6, '10:00'), 'done']);
    });

    it('stopped in the middle of the first message: the link stays all the same', async () => {
      await move(6, '10:00:00');
      Object.assign(fake.table('session_work')[0], { steps: { entry: 'kept', 'email:client': 'begun:x' } });
      works();
      await sweep();
      oneRoom();
      expect([sent.map(([to]) => to), lines()[0].ended]).toEqual([['anil@example.test'], 'done']);
    });

    it('moved again after that: an ordinary move, everybody hears of the new time with one new link', async () => {
      await move(6, '10:00:00');
      await sweep();
      sent = [];
      works();
      await move(7, '11:00:00');
      await sweep();
      await sweep();
      expect(sent.map(([, link]) => link)).toEqual(['new link', 'new link']);
      expect(session()).toMatchObject({ google_meet_link: NEW_LINK, google_calendar_event_id: eventIdOf(session()) });
      expect(mockDrop.ids.map(([e]) => e)).toContain('old-event');
      expect([lines().map((l) => l.ended), fake.rows('tasks')]).toEqual([['done', 'done'], []]);
    });

    it('moved again, and refused again: the entry goes to the last time', async () => {
      await move(6, '10:00:00');
      await sweep();
      await move(7, '11:00:00');
      await sweep();
      works();
      await sweep();
      await sweep();
      oneRoom();
      expect([sent.length, entry.start.dateTime, lines().map((l) => l.ended), fake.rows('tasks')]).toEqual([4, at(7, '11:00'), ['done', 'done'], []]);
    });

    it('cancelled after that: no more messages, and the cancellation has the entry', async () => {
      await move(6, '10:00:00');
      await sweep();
      fake.table('sessions')[0].status = 'cancelled';
      works();
      await sweep();
      oneRoom();
      expect([sent.length, entry.start.dateTime, lines()[0].ended, mockGoogle.make.mock.calls.length]).toEqual([2, at(5, '16:00'), 'cancelled', 0]);
    });

    it.each([
      ['Google refuses for two hours', () => age(121)],
      ['the therapist changed the entry', () => { works(); entry.summary = 'Mine'; }],
      ['the entry is gone', () => { works(); entry.id = 'x'; }],
    ])('%s: one task for Operations, once, and no new link', async (_what, happens) => {
      await move(6, '10:00:00');
      await sweep();
      expect(fake.rows('tasks')).toEqual([]);
      happens();
      await sweep();
      await sweep();
      oneRoom();
      expect(fake.rows('tasks')).toMatchObject([{ title: 'Please move the calendar entry of a session by hand' }]);
      expect(fake.rows('tasks')[0].details).not.toMatch(/Meera|Anil|https/);
      expect([sent.length, lines()[0].ended]).toEqual([2, 'done']);
    });
  });

  /**
   * Staff take the entry along when they move a session, so it keeps the id made from its first time. The
   * client's move back to exactly that time finds it. Written down before the first run: the one entry ends at
   * the session's time with the session's link, nothing is made or removed, and each person hears once.
   */
  describe('moved away by staff, and exactly back by the client', () => {
    let entry;
    const at = (time) => `${journey.istDate(5)}T${time}:00+05:30`;
    beforeEach(() => {
      const own = eventIdOf(session()); // of 16:00
      entry = {
        id: own, status: 'confirmed', organizer: { self: true }, summary: 'Koott - Meera Test with Anil Test',
        description: 'Online therapy session between Meera Test and Anil Test.\nClient phone: +919000000001', start: { dateTime: at('18:00') }, end: { dateTime: at('18:50') },
      };
      Object.assign(fake.table('sessions')[0], { google_calendar_event_id: own, scheduled_time: '18:00:00' }); // as staff leave it
      // Google has the id, so the entry that is there is given back (insertEvent)
      mockGoogle.make = jest.fn(async (data) => ({ success: true, meetLink: data.eventId === entry.id ? OLD_LINK : NEW_LINK, eventId: data.eventId }));
      mockGoogle.move = jest.fn(async (which, to, _auth, { only }) => {
        if (which !== entry.id) return { success: false, notFound: true };
        if (!only(entry)) return { success: false, stays: true };
        Object.assign(entry, { start: { dateTime: `${to.startDate}T${to.startTime}:00+05:30` }, end: { dateTime: `${to.startDate}T${to.endTime.slice(0, 5)}:00+05:30` } });
        return { success: true };
      });
    });
    const told = () => [sent.length, mockInterakt.got.length, fake.rows('notifications').length, lines()[0].ended];
    const ownEntry = () => {
      expect(session()).toMatchObject({ google_meet_link: OLD_LINK, google_calendar_event_id: entry.id });
      expect(mockDrop.ids.map(([e]) => e)).not.toContain(entry.id);
      expect(sent.map(([, link]) => link)).toEqual(['old link', 'old link']);
    };

    it('its entry goes along to the hour the session has', async () => {
      const { row, work } = await move(5, '16:00:00');
      startWork(row, work);
      await quiet();
      await sweep();
      ownEntry();
      expect([entry.start.dateTime, entry.end.dateTime]).toEqual([at('16:00'), at('16:50')]);
      expect([told(), fake.rows('tasks')]).toEqual([[2, 2, 1, 'done'], []]);
    });

    it.each([
      ['before the link is saved', () => fake.failNext('sessions', 'update', { code: '57P01', message: 'away' })],
      ['before the entry is moved', () => { mockGoogle.move.mockImplementationOnce(async () => ({ success: false, error: 'no answer' })); }],
    ])('stopped %s: the next run does the rest', async (_when, stops) => {
      await move(5, '16:00:00');
      stops();
      await sweep();
      expect([entry.start.dateTime, lines()[0].ended]).toEqual([at('18:00'), null]);
      await sweep();
      await sweep();
      ownEntry();
      expect([entry.start.dateTime, told(), fake.rows('tasks')]).toEqual([at('16:00'), [2, 2, 1, 'done'], []]);
    });

    it('the therapist changed the entry: it stays as it is, and Operations gets one task', async () => {
      entry.summary = 'Mine';
      await move(5, '16:00:00');
      await sweep();
      await sweep();
      ownEntry();
      expect([entry.start.dateTime, told()]).toEqual([at('18:00'), [2, 2, 1, 'done']]);
      expect(fake.rows('tasks')).toMatchObject([{ title: 'Please move the calendar entry of a session by hand' }]);
    });

    it('away and back by the client alone: a new entry, as before, and none is moved', async () => {
      Object.assign(fake.table('sessions')[0], { google_calendar_event_id: 'of-the-other-time' });
      entry.id = 'gone';
      await move(5, '16:00:00');
      await sweep();
      expect(session()).toMatchObject({ google_meet_link: NEW_LINK, google_calendar_event_id: eventIdOf(session()) });
      expect([mockGoogle.move.mock.calls.length, told(), fake.rows('tasks')]).toEqual([0, [2, 2, 1, 'done'], []]);
      expect(mockDrop.ids.map(([e]) => e)).toContain('of-the-other-time');
    });
  });

  it('staff approve another time while the work is open, with the same entry: it ends, and the entry stays', async () => {
    mockGoogle.make = jest.fn(async () => ({ success: false, unclear: true }));
    await move(6, '10:00:00');
    await sweep();
    fake.table('sessions')[0].scheduled_date = journey.istDate(8);
    expect(await sweep()).toMatchObject({ success: true });
    expect([lines()[0].ended, sent.length, mockDrop.ids.map(([e]) => e).includes('old-event')]).toEqual(['done', 0, false]);
  });

  it('a booking still at work when the client moves it: both messages, one event, at the new time', async () => {
    Object.assign(fake.table('sessions')[0], { notified_at: null, email_sent_at: null, whatsapp_sent_at: null, google_meet_link: null, google_calendar_event_id: null });
    fake.table('session_work').push({ id: id(7), session_id: id(1), kind: 'booked', name: `booked:${id(1)}`, steps: {}, details: {}, tries: 0, created_at: ago(5e3), finished_at: null });
    await move(6, '10:00:00');
    await sweep();
    expect(mockGoogle.make).toHaveBeenCalledTimes(1);
    expect([sent.length, mockInterakt.got.length, sent.filter(([, link]) => link !== 'new link').map(([to]) => to)]).toEqual([5, 4, ['staff@example.test']]); // the staff copy has no link
    expect(lines().map((l) => l.ended)).toEqual(['done', 'done']);
  });

  it('cancelled before the work began: no message, and the old entries go', async () => {
    await move(6, '10:00:00');
    fake.table('sessions')[0].status = 'cancelled';
    await sweep();
    expect(counts()).toEqual([0, 0, 0, 0]);
    expect(lines()[0].ended).toBe('cancelled');
  });

  it('stopped while an email went out: not sent again, one task for staff, the others go', async () => {
    await move(6, '10:00:00');
    fake.table('session_work')[0].steps = { 'email:client': 'begun:x' };
    await sweep();
    expect(sent.map(([to]) => to)).toEqual(['anil@example.test']);
    expect(fake.rows('tasks')).toMatchObject([{ title: 'Please check: did this reschedule email arrive?' }]);
    expect(lines()[0].ended).toBe('done');
  });

  it('the session has begun and nobody was told: one urgent task, due now', async () => {
    await move(6, '10:00:00');
    Object.assign(fake.table('sessions')[0], { scheduled_date: journey.istDate(-1) });
    fake.table('session_work')[0].details.to.date = journey.istDate(-1);
    await sweep();
    expect(sent).toEqual([]);
    const [task] = fake.rows('tasks');
    expect(task).toMatchObject({ priority: 'urgent' });
    expect(Math.abs(Date.parse(task.deadline) - Date.now())).toBeLessThan(60e3);
    expect(lines()[0].ended).toBe('past');
  });

  it('a session moved before the upgrade has no line: nothing is made or sent', async () => {
    fake.table('sessions')[0].status = 'rescheduled';
    expect(await sweep()).toMatchObject({ found: 0 });
    expect(counts()).toEqual([0, 0, 0, 0]);
  });

  it('a database without the migrations: moved, linked and told as before', async () => {
    const missing = { code: 'PGRST202', message: 'Could not find the function public.x in the schema cache' };
    fake.failNext('rpc:claim_therapist_time', 'rpc', missing);
    fake.failNext('rpc:take_session_work', 'rpc', missing);
    const { row, work } = await move(6, '10:00:00');
    expect(lines()).toEqual([]);
    startWork(row, work);
    await quiet();
    expect(counts()).toEqual(MOVED);
  });
});

describe('other bookings', () => {
  it('the next session of a package: no payment, no receipt, the numbers in the email, both WhatsApp', async () => {
    const { data } = await insertSessionRow({ client_id: id(2), psychologist_id: id(3), scheduled_date: journey.istDate(7), scheduled_time: '11:00:00', status: 'booked', session_type: 'package' }, {
      source: 'bookRemainingSession', work: { kind: 'next', details: { by: 'client', soon: true, package: { totalSessions: 3, completedSessions: 1, remainingSessions: 1, packageType: 'individual' } } },
    });
    expect(lines()).toMatchObject([{ session_id: data.id, kind: 'next' }]);
    expect(await sweep()).toMatchObject({ success: true, found: 1 });
    expect(counts()).toEqual([1, 3, 2, 0]);
    expect(require('../services/receiptService').generateAndStoreReceipt).not.toHaveBeenCalled();
    expect(mockReminder).toHaveBeenCalledWith(data.id);
    expect(lines()[0].ended).toBe('done');
  });

  it('booked, and stopped before the payment was written: the job writes it, then tells', async () => {
    Object.assign(fake.table('payments')[0], { status: 'pending', session_id: null });
    Object.assign(fake.table('sessions')[0], { notified_at: null, email_sent_at: null, whatsapp_sent_at: null, google_meet_link: null, google_calendar_event_id: null });
    fake.table('session_work').push({ id: id(7), session_id: id(1), kind: 'booked', name: `booked:${id(1)}`, steps: {}, details: { paid: 'pay_1' }, tries: 0, created_at: ago(5e3), finished_at: null });
    await sweep();
    expect(fake.rows('payments')[0]).toMatchObject({ status: 'success', razorpay_payment_id: 'pay_1', session_id: id(1) });
    expect(counts()).toEqual([1, 3, 2, 0]);
  });
});
